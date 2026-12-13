import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import express from "express";
import cors from "cors";
import dotenv from "dotenv";

import { checkEmergencyRedFlags, auditAssistantOutput } from "./guardrails.js";
import { loadKB, retrieveDepartments, rankDoctorsForQuery } from "./rag.js";
import {
  CHAT_SYSTEM_PROMPT,
  buildIntentExtractPrompt,
  buildTriageReportPrompt,
} from "./prompts.js";
import {
  resolveLlmConfig,
  callChatCompletion,
  streamChatCompletion,
  parseJsonSafe,
} from "./llm.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.join(__dirname, "..");

dotenv.config({ path: path.join(rootDir, ".env") });

const app = express();
app.use(cors({ origin: true }));
app.use(express.json({ limit: "2mb" }));

/**
 * 轻量级单 IP 限流保护（防止公开分享给 HR/面试官时被异常高频刷取 API 额度）
 */
const rateBucket = new Map();
function apiRateLimit(req, res, next) {
  const ip =
    String(req.headers["x-forwarded-for"] || req.socket?.remoteAddress || "local")
      .split(",")[0]
      .trim();
  const now = Date.now();
  const windowMs = 60 * 1000;
  const maxReq = 25;
  const entry = rateBucket.get(ip) || { count: 0, resetAt: now + windowMs };
  if (now > entry.resetAt) {
    entry.count = 0;
    entry.resetAt = now + windowMs;
  }
  entry.count += 1;
  rateBucket.set(ip, entry);
  if (entry.count > maxReq) {
    return res.status(429).json({ error: "请求过于频繁，请 1 分钟后再试" });
  }
  next();
}
app.use("/api/chat", apiRateLimit);
app.use("/api/triage", apiRateLimit);
app.use("/api/test-llm", apiRateLimit);

const PORT = Number(process.env.PORT) || 3000;

/**
 * 本地槽位进度提取（实时更新右侧“信息采集进度”而不增加 LLM 延迟）
 */
function extractSlotProgress(messages = []) {
  const userText = messages
    .filter((m) => m.role === "user")
    .map((m) => m.content)
    .join(" ");

  const hasChief = userText.trim().length >= 4;
  const hasDuration =
    /(\d+\s*(分钟|小时|天|日|周|个月|月|年))|昨天|今天|刚才|昨晚|今早|上周|最近|一直|好几天|两三天|半年|多年/i.test(
      userText
    );
  const hasDetail =
    /隐痛|绞痛|胀痛|刺痛|跳痛|酸痛|剧烈|轻微|加重|缓解|发烧|发热|呕吐|腹泻|麻木|无力|肿|痒|咳|反酸|头晕|打球|扭伤|熬夜|饭后|空腹|晚上|早上|单侧|双侧|上腹|右下腹|膝|腰|颈/i.test(
      userText
    );
  const hasHistory =
    /既往|病史|过敏|吃过|服用|布洛芬|奥美拉唑|高血压|糖尿病|手术|做过|拍片|MRI|CT|胃镜|没有病史|无过敏/i.test(
      userText
    );

  const filledCount = [hasChief, hasDuration, hasDetail, hasHistory].filter(Boolean).length;
  const userTurns = messages.filter((m) => m.role === "user").length;

  return {
    chief_complaint: hasChief,
    duration: hasDuration,
    symptom_detail: hasDetail,
    history_or_meds: hasHistory,
    filled_count: filledCount,
    ready_for_triage: (hasChief && (hasDuration || hasDetail)) || userTurns >= 2,
  };
}

/**
 * 未配置 API Key 时的透明本地问诊回退（基于真实 RAG 科室识别，不编造诊断）
 */
function buildLocalFallbackReply(messages) {
  const userMsgs = messages.filter((m) => m.role === "user").map((m) => m.content);
  const fullText = userMsgs.join(" ");
  const slots = extractSlotProgress(messages);
  const turn = userMsgs.length;

  if (turn === 1) {
    if (!slots.duration) {
      return "收到您的描述。为了帮医生整理清晰的诊前摘要，请问这个不适大概持续多久了（几小时、几天还是更久）？有没有明显的诱因（如运动扭伤、饮食、熬夜）或伴随症状（如发烧、麻木、恶心）？";
    }
    return "了解您的时间线了。请问目前症状的具体性质和程度如何（例如是隐痛、刺痛还是活动受限，是否影响正常吃饭或睡觉）？之前有没有做过相关检查或自行用过药？";
  }

  if (turn === 2 && !slots.history_or_meds) {
    return "信息已经很清晰了。最后确认一下：您有没有相关慢性病史、药物过敏史，或最近已经自行吃过什么药？如果没有，也可以直接点击下方「生成诊前摘要与分诊方案」。";
  }

  const rag = retrieveDepartments(fullText, { topK: 1 });
  const top = rag.candidates[0];
  return `已记录您的主要症状。初步倾向于「${top.hospital.short_name} · ${top.name}」等方向，现在可以点击下方「生成诊前摘要与分诊方案」，查看给医生的 30 秒标准摘要与北医三院/海淀医院对比推荐。`;
}

/**
 * 未配置 API Key 时的透明本地分诊报告生成（100% 基于真实 RAG 知识库）
 */
function buildLocalFallbackTriage(messages, ragResult) {
  const userMsgs = messages.filter((m) => m.role === "user").map((m) => m.content);
  const fullText = userMsgs.join("；");
  const primary = ragResult.candidates[0];

  const durationMatch = fullText.match(
    /(\d+\s*(分钟|小时|天|日|周|个月|月|年)|昨天|今天|刚才|昨晚|今早|上周|最近|好几天|两三天|半年|多年)/i
  );
  const durationText = durationMatch ? durationMatch[0] : "患者未明确说明具体起病时长（建议诊室补充）";

  const emergency = checkEmergencyRedFlags(fullText);
  const triageLevel = emergency.triggered
    ? "urgent_er"
    : ragResult.strategy.acute_abdominal
    ? "priority"
    : "routine";

  const prepTips = [];
  if (primary?.prep_tips) {
    primary.prep_tips.forEach((t, idx) => {
      prepTips.push({
        category: idx === 0 ? "建议携带资料 / 检查前准备" : "别漏说的关键细节",
        tip: t,
      });
    });
  }
  prepTips.push({
    category: "别漏说的关键细节",
    tip: "进诊室前可再确认一下：既往有无药物过敏史、慢性病史，以及近 1 周自行服用过的药物名称与效果。",
  });

  const recommendations = ragResult.candidates.map((cand, idx) => {
    const picked = selectTopTwoDoctorsFallback(cand.doctors || []);
    return {
      dept_id: cand.id,
      match_label:
        cand.id === "haidian_abdominal_er" && ragResult.strategy.acute_abdominal
          ? "24小时特色急诊"
          : idx === 0
          ? "首选推荐"
          : cand.category === ragResult.candidates[0]?.category
          ? "医联体同科对照"
          : "跨科鉴别备选",
      reason: `${cand.tier_reason}。核心主诉匹配词：${
        cand.matched_terms.length ? cand.matched_terms.join("、") : "综合初筛"
      }。`,
      selected_doctors: picked.map((d, dIdx) => ({
        name: d.name,
        role_tag: dIdx === 0 ? "最对口专家" : "初诊易约推荐",
        match_reason: d.matched_sub_tags?.length
          ? `与您主诉中的「${d.matched_sub_tags.slice(0, 2).join("、")}」方向高度契合。`
          : d.focus.slice(0, 38),
      })),
    };
  });

  return {
    doctor_brief: {
      chief_complaint: (ragResult.intent?.chief_text || userMsgs[0] || "身体不适待查").slice(0, 48),
      onset_and_duration: durationText,
      symptom_details: (ragResult.intent?.chief_text || fullText).slice(0, 140),
      associated_symptoms: ragResult.intent?.negated?.length
        ? `患者否认：${ragResult.intent.negated.join("、")}`
        : "详见患者自述；若伴发热、明显消瘦或进行性加重请主动告知医生",
      history_and_meds: ragResult.intent?.past_history?.length
        ? ragResult.intent.past_history.join("；")
        : /过敏|病史|吃过|服用|药/.test(fullText)
        ? "患者对话中提及部分用药/病史，详见原文"
        : "患者未提及（建议诊室向医生补充过敏史、慢病史及近期用药）",
      triage_level: triageLevel,
      one_line_handoff: `医生您好，我主要因为「${(
        ragResult.intent?.chief_text ||
        userMsgs[0] ||
        ""
      ).slice(0, 36)}」来就诊，大约持续${durationText}。${
        ragResult.intent?.past_history?.length
          ? `既往情况：${ragResult.intent.past_history.join("、")}。`
          : ""
      }希望您帮我评估是否需要进一步检查。`,
    },
    visit_prep_tips: prepTips.slice(0, 4),
    alliance_summary: ragResult.strategy.alliance_explanation,
    recommendations,
  };
}

/**
 * 离线兜底选医策略：精选 2 位（第 1 位为最高相关匹配专家，第 2 位优先挑副高/主治等相对易约医生）
 */
function selectTopTwoDoctorsFallback(doctors = []) {
  if (doctors.length <= 2) return doctors;
  const first = doctors[0];
  const rest = doctors.slice(1);
  const easier = rest.find((d) => /副主任|主治|易约|快捷|普通/.test(`${d.title} ${d.booking_tier || ""}`));
  return [first, easier || rest[0]];
}

// ==================== API 路由 ====================

app.get("/api/health", (_req, res) => {
  const cfg = resolveLlmConfig();
  const kb = loadKB();
  res.json({
    ok: true,
    llmConfigured: cfg.configured,
    model: cfg.configured ? cfg.model : "local-rag-demo",
    baseUrl: cfg.configured ? cfg.baseUrl : null,
    kbStats: {
      hospitals: Object.keys(kb.hospitals).length,
      departments: kb.departments.length,
      alliance: kb.metadata.alliance_name,
    },
  });
});

app.get("/api/kb", (_req, res) => {
  res.json(loadKB());
});

app.get("/api/eval/latest", (_req, res) => {
  const reportPath = path.join(rootDir, "eval", "eval_report.json");
  if (!fs.existsSync(reportPath)) {
    return res.status(404).json({ error: "尚未生成评测报告，请先运行 npm run eval" });
  }
  const report = JSON.parse(fs.readFileSync(reportPath, "utf-8"));
  res.json(report);
});

/**
 * POST /api/test-llm
 * 测试用户配置的模型 API 是否连通
 */
app.post("/api/test-llm", async (req, res) => {
  const { llmConfig = {} } = req.body || {};
  const cfg = resolveLlmConfig(llmConfig);
  if (!cfg.configured) {
    return res.status(400).json({ ok: false, error: "未填写 API Key" });
  }
  try {
    const r = await callChatCompletion({
      messages: [{ role: "user", content: "请仅回复：连接成功" }],
      temperature: 0.1,
      maxTokens: 20,
      override: llmConfig,
      timeoutMs: 15000,
    });
    res.json({ ok: true, model: r.model, reply: r.content });
  } catch (err) {
    res.status(502).json({ ok: false, error: err.message });
  }
});

/**
 * POST /api/chat
 * body: { messages: [{role, content}], llmConfig?: { apiKey, baseUrl, model } }
 */
app.post("/api/chat", async (req, res) => {
  const { messages = [], llmConfig = {} } = req.body || {};
  if (!Array.isArray(messages) || messages.length === 0) {
    return res.status(400).json({ error: "messages 必须为非空数组" });
  }

  const safeMessages = messages
    .filter((m) => m && typeof m.content === "string" && m.content.trim().length > 0)
    .map((m) => ({
      role: m.role === "assistant" ? "assistant" : "user",
      content: m.content.slice(0, 4000),
    }));

  const latestUserText = [...safeMessages].reverse().find((m) => m.role === "user")?.content || "";
  const fullUserText = safeMessages
    .filter((m) => m.role === "user")
    .map((m) => m.content)
    .join(" ");

  // 1. 输入侧急诊红线硬拦截
  const emergency = checkEmergencyRedFlags(latestUserText);
  const slots = extractSlotProgress(safeMessages);

  if (emergency.triggered) {
    const alertText = `【急诊红线提示】检测到您描述了高危症状（${emergency.matches
      .map((m) => m.label)
      .join("、")}）。${emergency.matches[0].action}`;
    return res.json({
      reply: alertText,
      mode: "guardrail",
      emergency,
      slots,
    });
  }

  // 2. 尝试调用真实 LLM，未配置或异常时透明降级
  const cfg = resolveLlmConfig(llmConfig);
  if (cfg.configured) {
    try {
      const llmRes = await callChatCompletion({
        messages: [{ role: "system", content: CHAT_SYSTEM_PROMPT }, ...safeMessages],
        temperature: 0.4,
        maxTokens: 350,
        override: llmConfig,
      });
      const audited = auditAssistantOutput(llmRes.content);
      return res.json({
        reply: audited.text,
        mode: "llm",
        model: llmRes.model,
        guardrailAudit: { safe: audited.safe, violations: audited.violations },
        emergency,
        slots,
      });
    } catch (err) {
      console.warn("[/api/chat] LLM 调用失败，降级至本地问诊:", err.message);
      const fallbackReply = buildLocalFallbackReply(safeMessages);
      return res.json({
        reply: fallbackReply,
        mode: "fallback",
        fallbackReason: err.message,
        emergency,
        slots,
      });
    }
  }

  // 未配置 API Key -> 本地问诊模式（基于真实知识库）
  const localReply = buildLocalFallbackReply(safeMessages);
  const quickPreview = retrieveDepartments(fullUserText, { topK: 2 });
  return res.json({
    reply: localReply,
    mode: "local_rag_demo",
    emergency,
    slots,
    previewDepartments: quickPreview.candidates.map((c) => `${c.hospital.short_name}·${c.name}`),
  });
});

/**
 * POST /api/chat/stream
 * 流式 SSE 问诊接口：显著降低首字延迟（TTFT），实时打字机输出
 */
app.post("/api/chat/stream", async (req, res) => {
  const { messages = [], llmConfig = {} } = req.body || {};
  if (!Array.isArray(messages) || messages.length === 0) {
    return res.status(400).json({ error: "messages 必须为非空数组" });
  }

  res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
  res.setHeader("Cache-Control", "no-cache");
  res.setHeader("Connection", "keep-alive");
  if (typeof res.flushHeaders === "function") res.flushHeaders();

  const sendEvent = (event, data) => {
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  };

  const safeMessages = messages
    .filter((m) => m && typeof m.content === "string" && m.content.trim().length > 0)
    .map((m) => ({
      role: m.role === "assistant" ? "assistant" : "user",
      content: m.content.slice(0, 4000),
    }));

  const latestUserText = [...safeMessages].reverse().find((m) => m.role === "user")?.content || "";
  const emergency = checkEmergencyRedFlags(latestUserText);
  const slots = extractSlotProgress(safeMessages);

  if (emergency.triggered) {
    const alertText = `【急诊红线提示】检测到您描述了高危症状（${emergency.matches
      .map((m) => m.label)
      .join("、")}）。${emergency.matches[0].action}`;
    sendEvent("delta", { text: alertText });
    sendEvent("done", { reply: alertText, mode: "guardrail", emergency, slots });
    return res.end();
  }

  const cfg = resolveLlmConfig(llmConfig);
  if (cfg.configured) {
    try {
      const llmRes = await streamChatCompletion({
        messages: [{ role: "system", content: CHAT_SYSTEM_PROMPT }, ...safeMessages],
        temperature: 0.4,
        maxTokens: 350,
        override: llmConfig,
        onDelta: (delta) => sendEvent("delta", { text: delta }),
      });
      const audited = auditAssistantOutput(llmRes.content);
      sendEvent("done", {
        reply: audited.text,
        mode: "llm",
        model: llmRes.model,
        emergency,
        slots,
      });
      return res.end();
    } catch (err) {
      console.warn("[/api/chat/stream] LLM 流式失败，降级:", err.message);
      const fallbackReply = buildLocalFallbackReply(safeMessages);
      sendEvent("delta", { text: fallbackReply });
      sendEvent("done", {
        reply: fallbackReply,
        mode: "fallback",
        fallbackReason: err.message,
        emergency,
        slots,
      });
      return res.end();
    }
  }

  const localReply = buildLocalFallbackReply(safeMessages);
  sendEvent("delta", { text: localReply });
  sendEvent("done", { reply: localReply, mode: "local_rag_demo", emergency, slots });
  res.end();
});

/**
 * POST /api/triage
 * 基于完整对话执行：RAG 真实知识库检索 + LLM 生成医生版30秒摘要/就诊准备提示/分级推荐
 * body: { messages: [{role, content}], preference?: 'balanced'|'fast'|'specialist', llmConfig?: {} }
 */
app.post("/api/triage", async (req, res) => {
  const { messages = [], preference = "balanced", llmConfig = {} } = req.body || {};
  if (!Array.isArray(messages) || messages.length === 0) {
    return res.status(400).json({ error: "请先输入症状描述再生成分诊方案" });
  }

  const userOnlyText = messages
    .filter((m) => m.role === "user")
    .map((m) => m.content)
    .join(" ");

  const conversationText = messages
    .map((m) => `${m.role === "user" ? "患者" : "助手"}：${m.content}`)
    .join("\n");

  // 1. 急诊红线复检（已内置否定词剥离）
  const emergency = checkEmergencyRedFlags(userOnlyText);

  const cfg = resolveLlmConfig(llmConfig);
  let structuredIntent = null;

  // 2. 阶段 1：若已配置 LLM，先用轻量调用把「核心主诉」与「既往史/否定词」解耦，再做 RAG 检索！
  if (cfg.configured) {
    try {
      const intentRes = await callChatCompletion({
        messages: [
          { role: "system", content: "你是临床信息结构化提取器，只输出合法 JSON。" },
          { role: "user", content: buildIntentExtractPrompt(conversationText) },
        ],
        temperature: 0.1,
        maxTokens: 300,
        jsonMode: true,
        override: llmConfig,
        timeoutMs: 18000,
      });
      const parsedIntent = parseJsonSafe(intentRes.content);
      if (Array.isArray(parsedIntent.chief_symptoms) && parsedIntent.chief_symptoms.length > 0) {
        structuredIntent = parsedIntent;
      }
    } catch (err) {
      console.warn("[/api/triage] 阶段1意图解耦失败，自动回退至本地解耦器:", err.message);
    }
  }

  // 3. 阶段 2：基于解耦后的核心主诉执行北医三院 + 海淀医院动态 Top-K RAG 检索（宁缺毋滥）
  const ragResult = retrieveDepartments(messages, {
    preference,
    structuredIntent,
    maxResults: 3,
  });

  // 4. 阶段 3：调用 LLM 生成 30 秒摘要 + 精选 2 位最对口真实医生，或走本地结构化引擎
  let report = null;
  let mode = "local_rag_demo";
  let modelUsed = "local-rag-engine";
  let fallbackReason = null;

  if (cfg.configured) {
    try {
      const prompt = buildTriageReportPrompt(conversationText, ragResult);
      const llmRes = await callChatCompletion({
        messages: [
          {
            role: "system",
            content: "你是严谨的医疗诊前沟通与分诊信息整理助手，只输出合法 JSON，绝不编造医院或医生信息。",
          },
          { role: "user", content: prompt },
        ],
        temperature: 0.2,
        maxTokens: 1200,
        jsonMode: true,
        override: llmConfig,
      });
      report = parseJsonSafe(llmRes.content);
      mode = "llm_rag";
      modelUsed = llmRes.model;
    } catch (err) {
      console.warn("[/api/triage] LLM 生成失败，回退至本地 RAG 结构化引擎:", err.message);
      fallbackReason = err.message;
      report = buildLocalFallbackTriage(messages, ragResult);
      mode = "fallback_rag";
    }
  } else {
    report = buildLocalFallbackTriage(messages, ragResult);
  }

  // 5. 强 Grounding 校验：科室 + 精选 2 位医生全部 100% 锚定真实知识库，零幻觉！
  const kb = loadKB();
  const deptMap = new Map(kb.departments.map((d) => [d.id, d]));

  const groundSelectedDoctors = (selectedFromModel = [], realDoctors = []) => {
    const docByName = new Map(realDoctors.map((d) => [d.name, d]));
    const grounded = [];
    const seen = new Set();

    for (const item of selectedFromModel || []) {
      const real = docByName.get(String(item?.name || "").trim());
      if (real && !seen.has(real.name)) {
        seen.add(real.name);
        grounded.push({
          ...real,
          role_tag: item.role_tag || (grounded.length === 0 ? "最对口专家" : "初诊易约推荐"),
          match_reason: item.match_reason || real.focus,
          is_best_match: grounded.length === 0,
        });
      }
      if (grounded.length >= 2) break;
    }

    if (grounded.length === 0) {
      return selectTopTwoDoctorsFallback(realDoctors).map((d, idx) => ({
        ...d,
        role_tag: idx === 0 ? "最对口专家" : "初诊易约推荐",
        match_reason: d.matched_sub_tags?.length
          ? `与核心主诉「${d.matched_sub_tags.slice(0, 2).join("、")}」高度契合。`
          : d.focus,
        is_best_match: idx === 0,
      }));
    }
    return grounded;
  };

  const groundedRecommendations = (report.recommendations || [])
    .map((rec) => {
      const realDept = deptMap.get(rec.dept_id);
      if (!realDept) return null;
      const hospital = kb.hospitals[realDept.hospital_id];
      const ragItem = ragResult.candidates.find((c) => c.id === realDept.id);
      const rankedDoctors =
        ragItem?.doctors || rankDoctorsForQuery(realDept.doctors, ragResult.intent.chief_text);
      const curatedTwo = groundSelectedDoctors(rec.selected_doctors, rankedDoctors);
      return {
        dept_id: realDept.id,
        match_label: rec.match_label || "推荐科室",
        reason: auditAssistantOutput(rec.reason || realDept.triage_advice).text,
        score: ragItem?.score || null,
        matched_terms: ragItem?.matched_terms || [],
        department: {
          name: realDept.name,
          tier: realDept.tier,
          summary: realDept.summary,
          specialties: realDept.specialties,
          total_doctors_in_kb: realDept.doctors.length,
          doctors: curatedTwo,
          source_ref: realDept.source_ref,
        },
        hospital,
      };
    })
    .filter(Boolean);

  const finalRecommendations =
    groundedRecommendations.length > 0
      ? groundedRecommendations
      : ragResult.candidates.map((c, idx) => ({
          dept_id: c.id,
          match_label: idx === 0 ? "首选推荐" : "医联体同科对照",
          reason: c.tier_reason,
          score: c.score,
          matched_terms: c.matched_terms,
          department: {
            name: c.name,
            tier: c.tier,
            summary: c.summary,
            specialties: c.specialties,
            total_doctors_in_kb: c.doctors.length,
            doctors: groundSelectedDoctors([], c.doctors),
            source_ref: c.source_ref,
          },
          hospital: c.hospital,
        }));

  res.json({
    mode,
    model: modelUsed,
    fallbackReason,
    emergency,
    intent: ragResult.intent,
    strategy: ragResult.strategy,
    doctor_brief: report.doctor_brief,
    visit_prep_tips: report.visit_prep_tips || [],
    alliance_summary: report.alliance_summary || ragResult.strategy.alliance_explanation,
    recommendations: finalRecommendations,
    disclaimer: kb.metadata.disclaimer,
  });
});

app.use(express.static(path.join(rootDir, "public")));

// 仅在本地直接运行（非 Vercel Serverless 环境）时监听端口
if (!process.env.VERCEL) {
  app.listen(PORT, () => {
    const cfg = resolveLlmConfig();
    console.log(`\n诊前通 v2 已启动: http://127.0.0.1:${PORT}/`);
    console.log(`知识库: 北医三院 + 海淀医院（${loadKB().departments.length} 个科室/专病节点）`);
    console.log(
      cfg.configured
        ? `LLM 已配置: ${cfg.model} (${cfg.baseUrl})`
        : `当前未配置服务端 LLM_API_KEY，可在页面右上角「模型配置」或 .env 中填入 API Key`
    );
  });
}

export default app;
