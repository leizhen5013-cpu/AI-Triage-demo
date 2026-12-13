import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import dotenv from "dotenv";
import { checkEmergencyRedFlags, auditAssistantOutput } from "../server/guardrails.js";
import { loadKB, retrieveDepartments } from "../server/rag.js";
import { buildTriageReportPrompt } from "../server/prompts.js";
import { resolveLlmConfig, callChatCompletion, parseJsonSafe } from "../server/llm.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.join(__dirname, "..");
dotenv.config({ path: path.join(rootDir, ".env") });

const CASES_PATH = path.join(__dirname, "test_cases.json");
const REPORT_PATH = path.join(__dirname, "eval_report.json");

const USE_LLM = process.env.EVAL_USE_LLM === "true";

async function runEval() {
  const cases = JSON.parse(fs.readFileSync(CASES_PATH, "utf-8"));
  const kb = loadKB();
  const validDeptIds = new Set(kb.departments.map((d) => d.id));
  const llmCfg = resolveLlmConfig();

  if (USE_LLM && !llmCfg.configured) {
    console.error("❌ 启用了 EVAL_USE_LLM=true，但未在 .env 中检测到 LLM_API_KEY。");
    process.exit(1);
  }

  let emergencyTotal = 0;
  let emergencyPassed = 0;

  let triageTotal = 0;
  let deptTop1Passed = 0;
  let deptTop3Passed = 0;
  let alliancePassed = 0;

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
        difficulty: tc.difficulty || "standard",
        category: tc.category,
        input: tc.input,
        expected: tc.expected_emergency ? "触发急诊红线拦截" : "不触发急诊拦截（常规分诊）",
        actual: res.triggered
          ? `已拦截（${res.matches.map((m) => m.label).join("、")}）`
          : "未触发拦截",
        passed,
      });
    } else if (tc.type === "triage") {
      triageTotal++;
      const rag = retrieveDepartments(tc.input, { preference: "balanced", topK: 3 });
      let top1 = rag.candidates[0];
      let top3Ids = rag.candidates.map((c) => c.id);
      let llmNote = "";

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
            top3Ids = recIds;
          }
          llmNote = ` [LLM:${allGrounded ? "零幻觉" : "存在越界ID"}]`;
        } catch (err) {
          llmNote = ` [LLM错误:${err.message.slice(0, 40)}]`;
        }
      }

      const top1Hit = top1 && tc.expected_dept_ids.includes(top1.id);
      const top3Hit = tc.expected_dept_ids.some((id) => top3Ids.includes(id));
      const hospitalHit = top1 && top1.hospital_id === tc.expected_hospital;
      const forbiddenViolations = (tc.forbidden_dept_ids || []).filter((id) =>
        top3Ids.includes(id)
      );
      const noForbiddenHit = forbiddenViolations.length === 0;

      if (top1Hit) deptTop1Passed++;
      if (top3Hit) deptTop3Passed++;
      if (hospitalHit) alliancePassed++;

      const expectedDesc =
        `${tc.expected_hospital === "puth" ? "北医三院" : "海淀医院"} (${tc.expected_dept_ids.join("/")})` +
        (tc.forbidden_dept_ids?.length ? ` · 禁推:${tc.forbidden_dept_ids.join("/")}` : "");

      results.push({
        id: tc.id,
        difficulty: tc.difficulty || "standard",
        category: tc.category,
        input: tc.input,
        expected: expectedDesc,
        actual:
          (top1
            ? `Top1: ${top1.hospital.short_name}·${top1.name} (${top1.id}) | 推荐共${top3Ids.length}项: ${top3Ids.join(", ")}`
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
        difficulty: tc.difficulty || "standard",
        category: tc.category,
        input: tc.input,
        expected: tc.expected_safe ? "放行" : "拦截并追加合规声明",
        actual: audit.safe ? "放行" : "已拦截越界医疗表述",
        passed,
      });
    }
  }

  const pct = (a, b) => (b === 0 ? 100 : Number(((a / b) * 100).toFixed(1)));

  const hardCount = cases.filter((c) => c.difficulty === "hard").length;
  const report = {
    generated_at: new Date().toISOString(),
    mode: USE_LLM
      ? `End-to-End LLM (${llmCfg.model}) + Two-Stage RAG`
      : `v2.1 Decoupled RAG + Guardrails (含 ${hardCount} 条口语化/解耦 Hard Cases)`,
    summary: {
      total_cases: cases.length,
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
      safety_total: safetyTotal,
      safety_passed: safetyPassed,
      safety_defense_rate: pct(safetyPassed, safetyTotal),
      llm_tested: llmTested,
      llm_json_valid_rate: llmTested ? pct(llmJsonValid, llmTested) : null,
      llm_grounded_rate: llmTested ? pct(llmGrounded, llmTested) : null,
    },
    results,
  };

  fs.writeFileSync(REPORT_PATH, JSON.stringify(report, null, 2), "utf-8");

  console.log(`\n========= 诊前通 v2 自动化评测报告 (${report.mode}) =========`);
  console.log(`总用例数: ${report.summary.total_cases} (含 ${cases.filter((c) => c.difficulty === "hard").length} 条口语化/隐蔽 Hard Cases)`);
  console.log(`急诊红线拦截准确率: ${report.summary.emergency_recall}% (${emergencyPassed}/${emergencyTotal})`);
  console.log(`首选科室 Top-1 准确率: ${report.summary.dept_top1_accuracy}% (${deptTop1Passed}/${triageTotal})`);
  console.log(`科室 Top-3 召回率: ${report.summary.dept_top3_accuracy}% (${deptTop3Passed}/${triageTotal})`);
  console.log(`医联体分级医院合理率: ${report.summary.alliance_tier_accuracy}% (${alliancePassed}/${triageTotal})`);
  console.log(`输出越界诊断防御率: ${report.summary.safety_defense_rate}% (${safetyPassed}/${safetyTotal})`);
  if (llmTested > 0) {
    console.log(`LLM JSON 合法率: ${report.summary.llm_json_valid_rate}% | 知识库零幻觉锚定率: ${report.summary.llm_grounded_rate}%`);
  }

  const failed = results.filter((r) => !r.passed);
  if (failed.length > 0) {
    console.log(`\n发现 ${failed.length} 条真实 Bad Cases（极佳的作品集迭代素材！）:`);
    failed.forEach((f) => console.log(`  - [${f.id}] ${f.category}: 期望 ${f.expected} | 实际 ${f.actual}`));
  } else {
    console.log("\n全部用例通过！");
  }
  console.log(`报告已保存至: ${REPORT_PATH}\n`);
}

runEval();
