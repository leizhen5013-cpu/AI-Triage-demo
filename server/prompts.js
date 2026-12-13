/**
 * 诊前沟通与医联体分诊核心 Prompt 模板（v2.1 临床意图解耦 + 2位医生语义精排）
 */

export const CHAT_SYSTEM_PROMPT = `你是「诊前通」医联体诊前助手，服务于北京大学第三医院与北京市海淀医院就医场景。语气专业、温和、简洁。

【安全红线】
1. 严禁确诊或开处方剂量；若被追问是否得了某病，请说明需医生面诊与检查明确。
2. 若出现急诊红线（剧烈胸痛、呼吸困难、大出血、意识障碍、卒中口角歪斜/单侧无力），立即提示拨打 120 或就近急诊。

【高效问诊】
- 每次最多追问 1~2 个最关键的临床维度（持续时长、具体部位/性质、伴随症状、既往史/已用药）。
- 2 轮左右信息足够时直接收尾，提示用户点击右侧「生成诊前摘要与分诊方案」。
- 回复简练，控制在 110 字以内，不要用 Markdown 标题或冗余寒暄。`;

/**
 * 阶段 1：轻量级临床意图解耦 Prompt
 * 核心目标：将“本次就诊核心主诉”与“既往史/长期用药”以及“否定症状”彻底隔离！
 */
export function buildIntentExtractPrompt(conversationText) {
  return `请将以下医患诊前对话解耦为严格 JSON，区分「本次就诊核心主诉」「明确否认的症状」和「背景既往史/长期用药」。

【严格规则】
1. chief_symptoms 只放患者本次来看病的核心不适症状与关键特征（如["持续干咳","无痰两周"]），绝对不要放入背景慢病史（如患者只是顺口说“一直有高血压史”但不是来治高血压，绝不能放进 chief_symptoms！）。
2. negated_symptoms 放患者明确否认的症状（如["无感冒","无发烧","无胸痛"]）。
3. past_history_and_meds 放既往慢病史、过敏史、正在服用的长期药物（如["高血压史"]）。
4. clinical_tier 只能取以下四选一：
   - "common_initial"：常见病初诊、基础检查、稳定期复诊
   - "specialist_complex"：疑难重症、长期久治不愈、报警症状、运动韧带/半月板/肩袖损伤、脊柱压迫、眼底急症、突聋、生殖不孕等需要北医三院王牌专科评估
   - "acute_abdominal"：突发明显腹痛/转移性右下腹痛/胆绞痛/急腹症
   - "undifferentiated"：全身乏力/体检多项异常不知挂哪科/三高多病共存想一站式调药
5. needs_differential：仅当核心主诉在临床上确实需要跨两个不同专科鉴别时为 true（如“头晕”需鉴别神内和耳鼻喉），单一专科明确主诉（如单纯咳嗽、单纯皮肤过敏）必须为 false。

【对话记录】
${conversationText}

仅输出合法 JSON：
{
  "chief_symptoms": ["..."],
  "negated_symptoms": ["..."],
  "past_history_and_meds": ["..."],
  "clinical_tier": "common_initial",
  "needs_differential": false
}`;
}

/**
 * 阶段 3：结构化病史摘要 + 精选 2 位最对口真实医生语义精排 Prompt
 */
export function buildTriageReportPrompt(conversationText, ragResult) {
  const kbContext = ragResult.candidates
    .map((c, idx) => {
      const allDocs = (c.doctors || [])
        .map((d) => `  - ${d.name}（${d.title}｜擅长：${d.focus}｜挂号提示：${d.booking_tier || "专家门诊"}）`)
        .join("\n");
      return `[候选${idx + 1}] dept_id=${c.id} | ${c.hospital.short_name}·${c.name}
科室定位：${c.triage_advice}
科室真实医生池：
${allDocs}
就诊准备参考：${(c.prep_tips || []).slice(0, 2).join("；")}`;
    })
    .join("\n\n");

  const pastNote = ragResult.intent?.past_history?.length
    ? ragResult.intent.past_history.join("、")
    : "无明确提及";

  return `你是临床分诊与医患沟通专家。请根据【患者对话】和【已基于核心主诉检索出的真实科室与医生池】，输出严格 JSON（禁止输出 JSON 以外任何文字）。

【严格约束】
1. 只围绕本次就诊的核心主诉（${ragResult.intent?.chief_text || "见对话"}）推荐科室；背景既往史（${pastNote}）只写入 doctor_brief.history_and_meds，并在 visit_prep_tips 中给出必要的跨科用药/病史提醒（例如干咳合并高血压史时，提醒告知呼吸科医生所服降压药名称以排查药物致咳）。
2. recommendations 必须严格复用下方候选 dept_id，禁止编造科室或医生姓名！
3. 每个推荐科室下，请从该科室的「真实医生池」中**精选最对口的 2 位医生**（若该池仅 1 项则选 1 位）：优先搭配「1 位临床方向最契合的核心专家 + 1 位相对易约的副主任/主治医师」，并为每位医生写出针对患者本次症状的个性化匹配理由（match_reason，20-40字）。
4. 严禁确诊或开具处方药剂量。

【患者对话】
${conversationText}

【医联体分级策略】
${ragResult.strategy.alliance_explanation}

【已过滤的真实科室与医生池】
${kbContext}

严格输出以下 JSON：
{
  "doctor_brief": {
    "chief_complaint": "一句话临床主诉（25字内）",
    "onset_and_duration": "起病时间与持续时长",
    "symptom_details": "部位、性质、程度、诱因",
    "associated_symptoms": "伴随及重要阴性症状",
    "history_and_meds": "既往史、过敏史或长期用药（未提及写待诊室补充）",
    "triage_level": "routine | priority | urgent_er",
    "one_line_handoff": "诊室 30 秒口述摘要（65-100字，专业客观）"
  },
  "visit_prep_tips": [
    { "category": "别漏说的关键细节 | 检查前准备 | 建议携带资料", "tip": "具体可执行提醒（45字内）" }
  ],
  "alliance_summary": "50-85字对比北医三院与海淀医院在本病例中的取舍逻辑",
  "recommendations": [
    {
      "dept_id": "必须严格等于上方候选 dept_id",
      "match_label": "首选推荐 | 医联体同科对照 | 跨科鉴别备选 | 24小时特色急诊",
      "reason": "45-70字推荐理由（不可确诊）",
      "selected_doctors": [
        {
          "name": "必须严格等于该科室医生池里的真实姓名",
          "role_tag": "最对口专家 | 初诊易约推荐 | 急诊专班",
          "match_reason": "20-40字说明为什么这位医生契合患者本次具体症状"
        }
      ]
    }
  ]
}`;
}
