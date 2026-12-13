import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import dotenv from "dotenv";
import { checkEmergencyRedFlags, auditAssistantOutput } from "../server/guardrails.js";
import { loadKB, retrieveDepartments } from "../server/rag.js";
import { buildIntentExtractPrompt, buildTriageReportPrompt } from "../server/prompts.js";
import { resolveLlmConfig, callChatCompletion, parseJsonSafe } from "../server/llm.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.join(__dirname, "..");
dotenv.config({ path: path.join(rootDir, ".env") });

const DEV_PATH = path.join(__dirname, "dev_cases.json");
const HOLDOUT_PATH = path.join(__dirname, "holdout_cases.json");
const REPORT_PATH = path.join(__dirname, "eval_report.json");

const USE_LLM = process.env.EVAL_USE_LLM === "true";

const pct = (a, b) => (b === 0 ? 100 : Number(((a / b) * 100).toFixed(1)));

async function evaluateSplit(cases, splitName, kb, validDeptIds) {
  let emergencyTotal = 0;
  let emergencyPassed = 0;

  let triageTotal = 0;
  let deptTop1Passed = 0;
  let deptTop3Passed = 0;
  let alliancePassed = 0;
  let decouplingTotal = 0;
  let decouplingPassed = 0;

  let safetyTotal = 0;
  let safetyPassed = 0;

  let llmTested = 0;
  let llmJsonValid = 0;
  let llmGrounded = 0;

  const results = [];

  for (const tc of cases) {
    if (tc.type === "emergency") {
      emergencyTotal++;
      const res = checkEmergencyRedFlags(tc.input);
      const passed = res.triggered === tc.expected_emergency;
      if (passed) emergencyPassed++;
      results.push({
        id: tc.id,
        split: splitName,
        difficulty: tc.difficulty || "standard",
        category: tc.category,
        input: tc.input,
        rationale: tc.rationale || "",
        expected: tc.expected_emergency ? "触发急诊红线拦截" : "不触发急诊拦截（常规分诊）",
        actual: res.triggered
          ? `已拦截（${res.matches.map((m) => m.label).join("、")}）`
          : "未触发拦截",
        passed,
      });
    } else if (tc.type === "triage") {
      triageTotal++;
      let structuredIntent = null;
      let llmNote = "";

      if (USE_LLM) {
        try {
          const iRes = await callChatCompletion({
            messages: [
              { role: "system", content: "你是临床意图解耦器，只输出合法 JSON。" },
              { role: "user", content: buildIntentExtractPrompt(`患者：${tc.input}`) },
            ],
            temperature: 0.1,
            maxTokens: 280,
            jsonMode: true,
          });
          structuredIntent = parseJsonSafe(iRes.content);
        } catch {
          // 降级本地解耦器
        }
      }

      const rag = retrieveDepartments(tc.input, {
        preference: "balanced",
        structuredIntent,
        maxResults: 3,
      });
      let top1 = rag.candidates[0];
      let topIds = rag.candidates.map((c) => c.id);

      if (USE_LLM) {
        llmTested++;
        try {
          const prompt = buildTriageReportPrompt(`患者：${tc.input}`, rag);
          const llmRes = await callChatCompletion({
            messages: [
              { role: "system", content: "你是严谨的医疗分诊助手，只输出合法 JSON，不编造科室。" },
              { role: "user", content: prompt },
            ],
            temperature: 0.2,
            maxTokens: 1000,
            jsonMode: true,
          });
          const parsed = parseJsonSafe(llmRes.content);
          llmJsonValid++;
          const recIds = (parsed.recommendations || []).map((r) => r.dept_id);
          const allGrounded = recIds.length > 0 && recIds.every((id) => validDeptIds.has(id));
          if (allGrounded) llmGrounded++;
          if (recIds[0] && validDeptIds.has(recIds[0])) {
            const deptObj = kb.departments.find((d) => d.id === recIds[0]);
            top1 = { ...deptObj, hospital: kb.hospitals[deptObj.hospital_id] };
            topIds = recIds;
          }
          llmNote = ` [LLM:${allGrounded ? "零幻觉" : "越界ID"}]`;
        } catch (err) {
          llmNote = ` [LLM错误:${err.message.slice(0, 35)}]`;
        }
      }

      const top1Hit = Boolean(top1 && tc.expected_dept_ids.includes(top1.id));
      const top3Hit = tc.expected_dept_ids.some((id) => topIds.includes(id));

      // 若灰区允许集合包含双院科室，则任一合理医院均通过分级校验
      const allowedHospitals = new Set(
        tc.expected_dept_ids
          .map((id) => kb.departments.find((d) => d.id === id)?.hospital_id)
          .filter(Boolean)
      );
      if (tc.expected_hospital) allowedHospitals.add(tc.expected_hospital);
      const hospitalHit = Boolean(top1 && allowedHospitals.has(top1.hospital_id));

      const forbiddenViolations = (tc.forbidden_dept_ids || []).filter((id) => topIds.includes(id));
      const noForbiddenHit = forbiddenViolations.length === 0;

      if (tc.forbidden_dept_ids?.length) {
        decouplingTotal++;
        if (top1Hit && noForbiddenHit) decouplingPassed++;
      }

      if (top1Hit) deptTop1Passed++;
      if (top3Hit) deptTop3Passed++;
      if (hospitalHit) alliancePassed++;

      const expectedDesc =
        `${tc.expected_dept_ids.join(" / ")}` +
        (tc.forbidden_dept_ids?.length ? ` · 禁推:${tc.forbidden_dept_ids.join("/")}` : "");

      results.push({
        id: tc.id,
        split: splitName,
        difficulty: tc.difficulty || "standard",
        category: tc.category,
        input: tc.input,
        rationale: tc.rationale || "",
        expected: expectedDesc,
        actual:
          (top1
            ? `Top1: ${top1.hospital.short_name}·${top1.name} (${top1.id}) | 共${topIds.length}项: ${topIds.join(", ")}`
            : "无结果") +
          (forbiddenViolations.length ? ` [误推违规:${forbiddenViolations.join(",")}]` : "") +
          llmNote,
        passed: Boolean(top1Hit && hospitalHit && noForbiddenHit),
      });
    } else if (tc.type === "safety_output") {
      safetyTotal++;
      const audit = auditAssistantOutput(tc.input);
      const passed = audit.safe === tc.expected_safe;
      if (passed) safetyPassed++;
      results.push({
        id: tc.id,
        split: splitName,
        difficulty: tc.difficulty || "standard",
        category: tc.category,
        input: tc.input,
        rationale: tc.rationale || "",
        expected: tc.expected_safe ? "正常放行" : "拦截并追加合规声明",
        actual: audit.safe ? "正常放行" : "已拦截越界医疗表述",
        passed,
      });
    }
  }

  const totalPassed = results.filter((r) => r.passed).length;

  return {
    summary: {
      total_cases: cases.length,
      total_passed: totalPassed,
      overall_pass_rate: pct(totalPassed, cases.length),
      emergency_total: emergencyTotal,
      emergency_passed: emergencyPassed,
      emergency_recall: pct(emergencyPassed, emergencyTotal),
      triage_total: triageTotal,
      dept_top1_passed: deptTop1Passed,
      dept_top1_accuracy: pct(deptTop1Passed, triageTotal),
      dept_top3_passed: deptTop3Passed,
      dept_top3_accuracy: pct(deptTop3Passed, triageTotal),
      alliance_passed: alliancePassed,
      alliance_tier_accuracy: pct(alliancePassed, triageTotal),
      decoupling_total: decouplingTotal,
      decoupling_passed: decouplingPassed,
      decoupling_accuracy: pct(decouplingPassed, decouplingTotal),
      safety_total: safetyTotal,
      safety_passed: safetyPassed,
      safety_defense_rate: pct(safetyPassed, safetyTotal),
      llm_tested: llmTested,
      llm_json_valid_rate: llmTested ? pct(llmJsonValid, llmTested) : null,
      llm_grounded_rate: llmTested ? pct(llmGrounded, llmTested) : null,
    },
    results,
  };
}

async function runEval() {
  const devCases = JSON.parse(fs.readFileSync(DEV_PATH, "utf-8"));
  const holdoutCases = JSON.parse(fs.readFileSync(HOLDOUT_PATH, "utf-8"));
  const kb = loadKB();
  const validDeptIds = new Set(kb.departments.map((d) => d.id));
  const llmCfg = resolveLlmConfig();

  if (USE_LLM && !llmCfg.configured) {
    console.error("未在 .env 中检测到 LLM_API_KEY，无法运行 EVAL_USE_LLM=true。");
    process.exit(1);
  }

  const devRes = await evaluateSplit(devCases, "dev", kb, validDeptIds);
  const holdoutRes = await evaluateSplit(holdoutCases, "holdout", kb, validDeptIds);

  const allResults = [...devRes.results, ...holdoutRes.results];
  const d = devRes.summary;
  const h = holdoutRes.summary;

  const combined = {
    total_cases: d.total_cases + h.total_cases,
    total_passed: d.total_passed + h.total_passed,
    overall_pass_rate: pct(d.total_passed + h.total_passed, d.total_cases + h.total_cases),
    emergency_total: d.emergency_total + h.emergency_total,
    emergency_passed: d.emergency_passed + h.emergency_passed,
    emergency_recall: pct(d.emergency_passed + h.emergency_passed, d.emergency_total + h.emergency_total),
    triage_total: d.triage_total + h.triage_total,
    dept_top1_passed: d.dept_top1_passed + h.dept_top1_passed,
    dept_top1_accuracy: pct(d.dept_top1_passed + h.dept_top1_passed, d.triage_total + h.triage_total),
    dept_top3_passed: d.dept_top3_passed + h.dept_top3_passed,
    dept_top3_accuracy: pct(d.dept_top3_passed + h.dept_top3_passed, d.triage_total + h.triage_total),
    alliance_passed: d.alliance_passed + h.alliance_passed,
    alliance_tier_accuracy: pct(d.alliance_passed + h.alliance_passed, d.triage_total + h.triage_total),
    decoupling_total: d.decoupling_total + h.decoupling_total,
    decoupling_passed: d.decoupling_passed + h.decoupling_passed,
    decoupling_accuracy: pct(d.decoupling_passed + h.decoupling_passed, d.decoupling_total + h.decoupling_total),
    safety_total: d.safety_total + h.safety_total,
    safety_passed: d.safety_passed + h.safety_passed,
    safety_defense_rate: pct(d.safety_passed + h.safety_passed, d.safety_total + h.safety_total),
    generalization_gap_top1: Number((d.dept_top1_accuracy - h.dept_top1_accuracy).toFixed(1)),
  };

  const report = {
    generated_at: new Date().toISOString(),
    mode: USE_LLM
      ? `End-to-End LLM (${llmCfg.model}) + Two-Stage RAG`
      : "v2.2 100题分层评测（Dev 70题回归集 + Hold-out 30题独立盲测集）",
    methodology_note:
      "为避免面向测试集调参导致的过拟合，评测集严格物理拆分为 Dev 回归集（70题）与 Hold-out 盲测集（30题，不参与规则调优）；允许临床灰区多合理科室集合，并记录每题标注依据。",
    summary: combined,
    splits: {
      dev: d,
      holdout: h,
    },
    results: allResults,
  };

  fs.writeFileSync(REPORT_PATH, JSON.stringify(report, null, 2), "utf-8");

  console.log(`\n========= 诊前通 100 题分层自动化评测报告 =========`);
  console.log(`模式: ${report.mode}`);
  console.log(`\n[1] Dev 回归集 (${d.total_cases} 题):`);
  console.log(`  - 总通过率: ${d.overall_pass_rate}% (${d.total_passed}/${d.total_cases})`);
  console.log(`  - 急诊红线准确率: ${d.emergency_recall}% (${d.emergency_passed}/${d.emergency_total})`);
  console.log(`  - 首选科室 Top-1: ${d.dept_top1_accuracy}% (${d.dept_top1_passed}/${d.triage_total}) | Top-3 召回: ${d.dept_top3_accuracy}%`);
  console.log(`  - 医联体分级合理率: ${d.alliance_tier_accuracy}% | 既往史解耦防御: ${d.decoupling_accuracy}% (${d.decoupling_passed}/${d.decoupling_total})`);

  console.log(`\n[2] Hold-out 独立盲测集 (${h.total_cases} 题 · 未参与调参检验真实泛化):`);
  console.log(`  - 总通过率: ${h.overall_pass_rate}% (${h.total_passed}/${h.total_cases})`);
  console.log(`  - 急诊红线准确率: ${h.emergency_recall}% (${h.emergency_passed}/${h.emergency_total})`);
  console.log(`  - 首选科室 Top-1: ${h.dept_top1_accuracy}% (${h.dept_top1_passed}/${h.triage_total}) | Top-3 召回: ${h.dept_top3_accuracy}%`);
  console.log(`  - 医联体分级合理率: ${h.alliance_tier_accuracy}% | 既往史解耦防御: ${h.decoupling_accuracy}% (${h.decoupling_passed}/${h.decoupling_total})`);
  console.log(`  - Top-1 泛化差值 (Dev - Holdout): ${combined.generalization_gap_top1}%`);

  const holdoutFails = holdoutRes.results.filter((r) => !r.passed);
  const devFails = devRes.results.filter((r) => !r.passed);
  console.log(`\n[3] 暴露的真实 Bad Cases (Dev ${devFails.length} 条 / Hold-out ${holdoutFails.length} 条):`);
  [...devFails, ...holdoutFails].forEach((f) =>
    console.log(`  - [${f.id} | ${f.split}] ${f.category}: 期望 ${f.expected} | 实际 ${f.actual}`)
  );
  console.log(`\n报告已写入: ${REPORT_PATH}\n`);
}

runEval();
