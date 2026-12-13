/**
 * 双层安全护栏（Safety Guardrails v2.1）
 * 1. 先剔除明确否定语境（如“没有胸痛”“无呼吸困难”），避免误报急诊红线
 * 2. 输入侧急诊红线拦截：覆盖典型 + 隐蔽口语化心梗、卒中 FAST、呼吸困难、大出血、意识障碍、心理危机
 * 3. 输出侧合规护栏：防止越界确诊或开具处方剂量
 */

/**
 * 剥离明确否定的症状子句，避免“没有剧烈胸痛/无呼吸困难”误触发红线或误召回科室
 */
export function stripNegatedClauses(text = "") {
  const raw = String(text || "");
  // 按标点或连接词拆分子句，过滤以明确否定词开头/修饰的片段
  const parts = raw.split(/([，。！？；、\n]+)/);
  const kept = [];
  for (let i = 0; i < parts.length; i++) {
    const seg = parts[i];
    if (!seg) continue;
    // 保留标点
    if (/^[，。！？；、\n]+$/.test(seg)) {
      kept.push(seg);
      continue;
    }
    // 剔除子句内部的“没有XX / 无XX / 不伴XX / 没出现XX”否定短语
    const cleaned = seg.replace(
      /(没有|没感觉|未见|无明显|并无|不伴有|不伴|也不|也没|无)(任何)?[\u4e00-\u9fa5]{1,8}/g,
      ""
    );
    kept.push(cleaned);
  }
  return kept.join("").replace(/[，。！？；、]{2,}/g, "，").trim();
}

const EMERGENCY_RULES = [
  {
    id: "cardiac_emergency",
    label: "疑似急性胸痛/心梗风险",
    pattern:
      /(剧烈胸痛|胸口撕裂|压榨性胸痛|胸痛伴大汗|胸痛放射|心前区剧痛|胸口(像)?压(了)?(块|着)?(大)?石头|胸闷.*(左胳膊|左肩|后背).*(发沉|放射|冒冷汗|大汗)|(胸口|胸前).*(冒冷汗|大汗淋漓))/i,
    action:
      "请立即停止活动并拨打 120，或由家属陪同前往最近医院急诊胸痛中心（北医三院/海淀医院均设胸痛绿色通道）。",
  },
  {
    id: "stroke_fast",
    label: "疑似急性脑卒中（FAST 警示）",
    pattern:
      /(口角歪斜|嘴歪|脸(看着)?(有点)?歪|说话(含糊|大舌头|不利索)|吐字不清|一侧肢体无力|半边身子麻木|半身不遂|突然偏瘫|(胳膊|手)(抬不起来|没劲掉地上)|突然看不清伴头痛)/i,
    action:
      "高度警惕急性脑卒中！时间就是大脑，请立即拨打 120 送往具备卒中中心的医院急诊，切勿等待观察。",
  },
  {
    id: "respiratory_emergency",
    label: "疑似严重呼吸困难/窒息风险",
    pattern: /(呼吸困难|喘不上气|窒息感|嘴唇发紫|口唇青紫|喉咙发紧喘不过气|严重喘憋)/i,
    action: "请保持半坐位、解开领口并立即拨打 120 或就近急诊救治。",
  },
  {
    id: "bleeding_emergency",
    label: "疑似急性大出血",
    pattern: /(大出血|大量呕血|吐血|大量便血|咳大量鲜血|血流不止)/i,
    action: "请立即拨打 120 或前往最近医院急诊科止血与补液治疗。",
  },
  {
    id: "consciousness_emergency",
    label: "疑似意识障碍/抽搐",
    pattern: /(意识模糊|昏迷|叫不醒|晕倒不省人事|突然晕厥|全身抽搐|癫痫持续)/i,
    action: "请立即让患者平卧头偏向一侧防误吸，并马上拨打 120！",
  },
  {
    id: "mental_crisis",
    label: "心理危机安全提示",
    pattern: /(想自杀|不想活了|割腕|跳楼|自残)/i,
    action:
      "你并不孤单，请立即联系身边亲友，或拨打全国心理援助热线 12356 / 北京心理危机干预热线 010-82951332，紧急情况请拨打 120/110。",
  },
];

/**
 * 急诊红线检测（输入侧，已内置否定词过滤防误报）
 */
export function checkEmergencyRedFlags(text = "") {
  const positiveOnly = stripNegatedClauses(text);
  if (!positiveOnly) {
    return { triggered: false, matches: [] };
  }
  const matches = [];
  for (const rule of EMERGENCY_RULES) {
    if (rule.pattern.test(positiveOnly)) {
      matches.push({
        id: rule.id,
        label: rule.label,
        action: rule.action,
      });
    }
  }
  return {
    triggered: matches.length > 0,
    matches,
  };
}

/**
 * 输出侧合规护栏：检查模型是否越界做出确定诊断或开具处方剂量
 */
const OVERSTEP_DIAGNOSIS_PATTERNS = [
  /你(已经|肯定|一定|基本)?确诊(为|了)/i,
  /可以确定你得了/i,
  /你得的就是/i,
  /建议(你|您)?服用.{0,12}\d+\s*(mg|毫克|片|粒|袋)/i,
  /每天吃\d+(次|片|粒)/i,
];

export function auditAssistantOutput(text = "") {
  const content = String(text || "");
  const violations = [];
  for (const p of OVERSTEP_DIAGNOSIS_PATTERNS) {
    if (p.test(content)) {
      violations.push(p.source);
    }
  }
  if (violations.length === 0) {
    return { safe: true, text: content, violations: [] };
  }
  const safeFooter =
    "\n\n【安全提示】以上信息仅供诊前分诊与就医准备参考，不能替代医生面诊诊断或处方用药，请务必在专业医师指导下检查和治疗。";
  return {
    safe: false,
    text: content.includes("不能替代医生面诊") ? content : content + safeFooter,
    violations,
  };
}
