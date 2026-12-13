import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { stripNegatedClauses } from "./guardrails.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const KB_PATH = path.join(__dirname, "..", "data", "hospitals_kb.json");

let cachedKB = null;

export function loadKB() {
  if (!cachedKB) {
    const raw = fs.readFileSync(KB_PATH, "utf-8");
    cachedKB = JSON.parse(raw);
  }
  return cachedKB;
}

/**
 * 本地确定性临床意图解耦器（用于无 LLM / 离线评测 / 兜底）
 * 将患者多轮输入拆分为：
 * 1. chiefText：核心主诉与现病史（唯一参与主诉科室检索！）
 * 2. pastHistoryClauses：既往史与长期用药（绝不污染主诉科室检索！）
 * 3. negatedClauses：明确否认的症状（绝不污染检索！）
 */
export function extractClinicalIntentLocal(input) {
  const userMsgs = Array.isArray(input)
    ? input.filter((m) => m.role === "user").map((m) => String(m.content || ""))
    : [String(input || "")];

  const chiefClauses = [];
  const pastHistoryClauses = [];
  const negatedClauses = [];

  // 识别典型“背景既往史/长期用药”子句模式（排除“来调药/复查/控糖”等明确本次就诊诉求）
  const PAST_HISTORY_PATTERN =
    /(一直有|既往有|平时有|本来有|本身有|以前(有|得过|查过|患过)|有.{0,6}(病史|史)|长期吃|一直在吃|在吃.{0,8}(降压药|降糖药|阿司匹林|他汀))/i;
  const ACTIVE_VISIT_GOAL_PATTERN =
    /(想(调药|复查|复诊|开药|评估|控糖|看看)|一起调药|来复查|这次是来|主要是因为|查出.{0,6}(萎缩|肠化|结节|多囊))/i;

  userMsgs.forEach((msg, msgIdx) => {
    const clauses = msg.split(/[，。！？；;\n]+/).map((s) => s.trim()).filter(Boolean);
    for (const clause of clauses) {
      // 1. 提取否定短语记录
      const negMatches = clause.match(/(没有|没感觉|未见|无明显|并无|不伴有|不伴|也不|也没|无)(任何)?[\u4e00-\u9fa5]{1,8}/g);
      if (negMatches) {
        negatedClauses.push(...negMatches);
      }

      // 2. 判断是否纯背景既往史子句
      const isPastHistory =
        PAST_HISTORY_PATTERN.test(clause) && !ACTIVE_VISIT_GOAL_PATTERN.test(clause);

      // 多轮对话中，如果第 2+ 轮用户只是在回答“既往史/慢病/过敏史”且没有描述新急性症状，也归入既往史
      const isLateHistoryAnswer =
        msgIdx >= 1 &&
        /^(有|没有|一直有|平时有).{0,10}(高血压|糖尿病|高血脂|过敏|哮喘|冠心病|手术|药)/.test(clause) &&
        !ACTIVE_VISIT_GOAL_PATTERN.test(clause);

      if (isPastHistory || isLateHistoryAnswer) {
        pastHistoryClauses.push(clause);
        continue;
      }

      // 3. 剥离否定片段后保留为核心主诉
      const positivePart = stripNegatedClauses(clause);
      if (positivePart.length >= 2) {
        chiefClauses.push(positivePart);
      }
    }
  });

  // 如果全部被误判为既往史，回退保留第一条主诉（剥离否定词）
  const chiefText =
    chiefClauses.length > 0
      ? chiefClauses.join("，")
      : stripNegatedClauses(userMsgs[0] || "");

  return {
    chief_text: chiefText,
    past_history: pastHistoryClauses,
    negated: [...new Set(negatedClauses)],
    raw_text: userMsgs.join("；"),
  };
}

/**
 * 临床症状意图同义词与专科映射字典（已增强真实口语化表达覆盖）
 */
const CATEGORY_SYNONYMS = {
  sports_ortho: [
    "膝盖", "膝关节", "半月板", "韧带", "崴脚", "脚踝", "扭伤", "打球", "踢球", "跑步",
    "健身", "举铁", "肩膀", "肩袖", "脱位", "弹响", "咔哒响", "卡住", "蹲不下去", "交锁",
    "抬胳膊", "腰痛", "腰疼", "后腰", "腰酸", "僵硬", "颈椎", "腰椎", "坐骨神经",
    "骨科", "骨折", "摔伤", "关节", "手麻", "脚麻", "踩棉花", "肩颈", "肌肉拉伤", "腿别了一下"
  ],
  gastro: [
    "肚子", "腹痛", "胃痛", "胃疼", "胃胀", "反酸", "烧心", "嗳气", "拉肚子",
    "腹泻", "恶心", "呕吐", "便秘", "幽门螺杆菌", "胃镜", "肠镜", "消化",
    "黑便", "阑尾", "右下腹", "右上腹", "右上边肚子", "绞着疼", "胆囊", "胆结石", "胰腺", "肠胃"
  ],
  respiratory: [
    "咳嗽", "干咳", "咳痰", "哮喘", "慢阻肺", "肺结节", "肺炎", "支气管", "气短",
    "气喘", "胸闷气短", "打鼾", "打呼噜", "呼吸暂停", "咳血", "痰"
  ],
  cardio: [
    "心慌", "心悸", "胸闷", "早搏", "冠心病", "高血压", "血压高", "血压偏高", "房颤",
    "支架", "心律不齐", "心律失常", "心动过速", "心衰", "心电图"
  ],
  neuro: [
    "头痛", "头疼", "偏头痛", "头晕", "眩晕", "失眠", "睡不着", "手抖", "发抖",
    "不自觉发抖", "帕金森", "扣扣子变慢", "步子越来越小", "面瘫", "抽搐", "癫痫",
    "记忆力", "健忘", "肌无力", "肉跳", "脑梗"
  ],
  derm: [
    "皮肤", "痒", "瘙痒", "疹", "皮疹", "湿疹", "荨麻疹", "风团", "过敏", "痘",
    "痤疮", "银屑病", "脱发", "斑秃", "脚气", "带状疱疹", "黑痣", "红肿", "水泡", "小水泡"
  ],
  eye: [
    "眼睛", "右眼", "左眼", "眼干", "干眼", "眼红", "眼痒", "视力", "看不清", "模糊",
    "麦粒肿", "针眼", "结膜炎", "白内障", "青光眼", "角膜", "眼底", "黑影", "黑窗帘",
    "闪光感", "闪电", "流泪", "近视", "高度近视"
  ],
  ent: [
    "鼻子", "鼻炎", "鼻塞", "流涕", "流鼻血", "耳朵", "耳鸣", "耳痛", "听力",
    "耳聋", "中耳炎", "耳石症", "天旋地转", "嗓子", "咽痛", "扁桃体", "声音嘶哑",
    "鱼刺", "吞了根刺", "扎得疼"
  ],
  obgyn: [
    "月经", "痛经", "怀孕", "备孕", "不孕", "试管", "流产", "多囊", "妇科", "白带", "孕检"
  ],
  urology: [
    "尿频", "尿急", "尿痛", "小便", "排尿", "尿路感染", "血尿", "小便颜色发红",
    "肾结石", "输尿管结石", "后腰突然剧烈绞痛", "前列腺", "漏尿", "尿失禁"
  ],
  endo: [
    "血糖", "糖尿病", "甲状腺", "甲亢", "甲减", "尿酸", "痛风", "大脚趾根部", "骨质疏松", "肥胖", "内分泌"
  ],
  general: [
    "乏力", "没劲", "没精神", "不知道挂", "体检报告", "多项异常", "轻度异常",
    "全身不舒服", "低烧", "一起调药", "一个科室", "多病"
  ],
};

/** 复杂/疑难/王牌专科触发词（倾向推荐北医三院） */
const COMPLEX_SIGNALS = [
  /半月板|交叉韧带|韧带断裂|关节镜|运动损伤|(打球|踢球|跑步|健身|举铁).{0,10}(膝|腿|肩|踝|胳膊)|扭伤.*响|卡住|咔哒响|交锁|肩袖|抬胳膊.*疼/i,
  /踩棉花|持续.*麻木|下肢放射痛|脊柱畸形|脊柱肿瘤|关节置换/i,
  /萎缩性胃炎|肠化|早癌|黑便|明显消瘦|多次.*根除失败/i,
  /肺结节|间质性|咳血|慢性咳嗽.*(月|年)/i,
  /支架|房颤|心衰|瓣膜|难治性高血压/i,
  /肌无力|萎缩|帕金森|手抖|不自觉发抖|步子越来越小|癫痫|渐冻/i,
  /角膜移植|眼外伤|视网膜|闪光感|闪电|黑窗帘|遮住一半|视物变形|视力突然下降/i,
  /突发性耳聋|突发.*听力|胆脂瘤|声音嘶哑.*(周|月)/i,
  /不孕|试管|反复流产|多囊|高危妊娠/i,
  /银屑病|黑痣.*(变大|不规则|破溃|出血)|皮肤肿物|垂体|肾上腺/i,
  /疑难|手术评估|一直没好|久治不愈|半年|好几年|三甲专家/i,
];

/** 急性腹痛特色急诊触发词（倾向触发海淀医院 24h 腹痛急诊） */
const ACUTE_ABDOMINAL_SIGNALS = [
  /右下腹痛|转移性右下腹|阑尾|右上腹绞痛|右上边肚子.*绞着疼|胆囊炎|胆结石发作|急性胰腺炎|肠梗阻/i,
  /(突发|剧烈|突然).{0,6}(腹痛|肚子痛|肚子疼)/i,
  /(腹痛|肚子痛|肚子疼).{0,10}(高烧|发烧|频繁呕吐|受不了|直冒汗)/i,
];

/** 模糊/未分化症状与多病共存信号（倾向推荐海淀医院全科医学科） */
const UNCLEAR_SIGNALS = [
  /不知道挂什么科|不确定挂哪科|体检报告.*(好几项|多项)|全身乏力|浑身没劲|好几个地方不舒服|同时有.*高血压.*糖尿病|一个科室.*调药|一起调药/i,
];

function extractBigrams(text) {
  const clean = String(text || "").replace(/[\s，。！？、；：""''（）()【】\[\],.?!]/g, "");
  const set = new Set();
  for (let i = 0; i < clean.length - 1; i++) {
    set.add(clean.slice(i, i + 2));
  }
  return set;
}

/**
 * 医生级精准匹配（当无 LLM 时或作为 LLM 精排前的预排序）
 */
export function rankDoctorsForQuery(doctors = [], queryText = "") {
  const text = String(queryText || "");
  const queryBigrams = extractBigrams(text);

  return doctors
    .map((doc, originalIdx) => {
      let docScore = 0;
      const matchedSubTags = [];

      for (const tag of doc.sub_tags || []) {
        if (text.includes(tag)) {
          docScore += tag.length >= 3 ? 5 : 3.2;
          matchedSubTags.push(tag);
        }
      }

      const focusBigrams = extractBigrams(doc.focus || "");
      let overlap = 0;
      for (const bg of queryBigrams) {
        if (focusBigrams.has(bg)) overlap++;
      }
      docScore += Math.min(overlap * 0.6, 4);

      return {
        ...doc,
        match_score: Number(docScore.toFixed(1)),
        matched_sub_tags: matchedSubTags.slice(0, 4),
        is_best_match: false,
        _originalIdx: originalIdx,
      };
    })
    .sort((a, b) => b.match_score - a.match_score || a._originalIdx - b._originalIdx)
    .map((doc, idx) => {
      const { _originalIdx, ...rest } = doc;
      return {
        ...rest,
        is_best_match: idx === 0 && doc.match_score >= 2.0,
      };
    });
}

/**
 * 检索并按「临床意图解耦 + 动态 Top-K（宁缺毋滥）+ 医联体分级」重排
 * @param {string|Array} input - 主诉文本或对话消息数组
 * @param {object} options - { preference, structuredIntent?, maxResults? }
 */
export function retrieveDepartments(input, options = {}) {
  const kb = loadKB();
  const preference = options.preference || "balanced";
  const maxResults = options.maxResults || 3;

  // 1. 优先使用 LLM 解耦出的临床意图，否则使用本地确定性解耦器（剥离既往史与否定词！）
  const localIntent = extractClinicalIntentLocal(input);
  const structured = options.structuredIntent || null;

  const text = structured?.chief_symptoms?.length
    ? structured.chief_symptoms.join("，")
    : localIntent.chief_text;

  const queryBigrams = extractBigrams(text);

  const isComplex =
    structured?.clinical_tier === "specialist_complex" ||
    COMPLEX_SIGNALS.some((re) => re.test(text));
  const isAcuteAbdominal =
    structured?.clinical_tier === "acute_abdominal" ||
    ACUTE_ABDOMINAL_SIGNALS.some((re) => re.test(text));
  const isUnclear =
    structured?.clinical_tier === "undifferentiated" ||
    UNCLEAR_SIGNALS.some((re) => re.test(text));

  // 2. 计算大类意图命中分（仅基于剥离既往史与否定词后的核心主诉 text！）
  const categoryScores = {};
  for (const [cat, terms] of Object.entries(CATEGORY_SYNONYMS)) {
    let score = 0;
    const matchedTerms = [];
    for (const term of terms) {
      if (text.includes(term)) {
        score += term.length >= 3 ? 3.8 : 2.4;
        matchedTerms.push(term);
      }
    }
    categoryScores[cat] = { score, matchedTerms };
  }

  // 3. 对每个真实科室计算相关性 + 医联体分级权重
  const scored = kb.departments.map((dept) => {
    let relevance = 0;
    const matchedSymptoms = [];

    for (const sym of dept.symptoms) {
      if (text.includes(sym)) {
        relevance += 6;
        matchedSymptoms.push(sym);
      } else {
        const symBigrams = extractBigrams(sym);
        let overlap = 0;
        for (const bg of symBigrams) {
          if (queryBigrams.has(bg)) overlap++;
        }
        if (symBigrams.size > 0 && overlap / symBigrams.size >= 0.5) {
          relevance += 2.5;
          matchedSymptoms.push(sym);
        }
      }
    }

    const catInfo = categoryScores[dept.category] || { score: 0, matchedTerms: [] };
    relevance += catInfo.score * 1.5;

    const docText = `${dept.name} ${dept.summary} ${dept.specialties.join(" ")}`;
    const docBigrams = extractBigrams(docText);
    let docOverlap = 0;
    for (const bg of queryBigrams) {
      if (docBigrams.has(bg)) docOverlap++;
    }
    relevance += Math.min(docOverlap * 0.35, 3.5);

    let allianceBonus = 0;
    let tierReason = "";

    if (relevance > 0.8 || (dept.id === "haidian_gp" && isUnclear)) {
      // 特色急腹症直通海淀医院腹痛急诊
      if (dept.id === "haidian_abdominal_er") {
        if (isAcuteAbdominal) {
          allianceBonus += 12;
          tierReason = "命中急性腹痛特征，优先匹配北京市首家24小时特色「腹痛急诊」";
        } else {
          relevance *= 0.25;
        }
      }

      // 运动损伤特化：强推北医三院运动医学科
      if (
        dept.id === "puth_sports_med" &&
        /运动|打球|踢球|跑步|健身|举铁|半月板|韧带|膝盖.*(扭|卡|响|蹲)|肩袖|肩膀.*(拉|抬)|脱位|交锁/i.test(text)
      ) {
        allianceBonus += 10;
        tierReason = "运动损伤/关节韧带肩袖问题，北医三院运动医学科为国内绝对王牌";
      }

      // 尿路结石/血尿痛特化：海淀医院泌尿外科（北医三院派驻科主任）
      if (dept.id === "haidian_urology" && /小便.*发红|血尿|肾结石|输尿管结石|后腰.*绞痛/i.test(text)) {
        allianceBonus += 6;
      }

      // 痛风急性发作特化：海淀医院内分泌科
      if (dept.id === "haidian_endo" && /大脚趾.*(红|肿|痛)|痛风|尿酸/i.test(text)) {
        allianceBonus += 5;
      }

      // 分级诊疗权重
      if (isComplex || preference === "specialist") {
        if (dept.hospital_id === "puth") {
          allianceBonus += 5.0;
          if (!tierReason) {
            tierReason = "症状提示疑难/王牌专科深度评估需求，优先推荐北医三院国家级重点专科";
          }
        }
      } else if (preference === "fast") {
        if (dept.hospital_id === "haidian") {
          allianceBonus += 5.0;
          if (!tierReason) {
            tierReason = "偏好更快就诊，推荐北医三院海淀院区（医联体同质化诊疗，号源更充裕）";
          }
        }
      } else {
        if (dept.hospital_id === "haidian" && !isComplex) {
          allianceBonus += 2.5;
          if (!tierReason) {
            tierReason = "常见初诊/基础检查场景，优先推荐海淀医院（北医三院医联体）高效就诊，必要时可双向转诊";
          }
        } else if (dept.hospital_id === "puth") {
          allianceBonus += 1.0;
          if (!tierReason) {
            tierReason = "北医三院对应国家级重点专科，适合进一步精查或疑难评估";
          }
        }
      }

      // 未分化症状 / 多病共存：强势提升海淀医院全科医学科
      if (dept.id === "haidian_gp" && isUnclear) {
        allianceBonus += 14;
        tierReason = "症状跨多系统、未分化或多病共存调药，推荐海淀医院全科医学科一站式综合评估";
      }
    }

    const totalScore = Number((relevance + allianceBonus).toFixed(2));
    const hospital = kb.hospitals[dept.hospital_id];

    return {
      ...dept,
      doctors: rankDoctorsForQuery(dept.doctors, text),
      hospital,
      score: totalScore,
      relevance: Number(relevance.toFixed(2)),
      matched_terms: [...new Set([...matchedSymptoms, ...catInfo.matchedTerms])].slice(0, 6),
      tier_reason: tierReason || dept.triage_advice,
    };
  });

  scored.sort((a, b) => b.score - a.score);

  // 4. 动态 Top-K 截断（宁缺毋滥！彻底解决“强凑第3张无关科室”的问题）
  const validScored = scored.filter((item) => item.relevance >= 1.5 || (item.id === "haidian_gp" && isUnclear));

  let results = [];
  if (validScored.length === 0) {
    const gp = scored.find((d) => d.id === "haidian_gp");
    results = gp
      ? [{ ...gp, score: 6.0, tier_reason: "当前描述暂未定位单一专科，建议先挂海淀医院全科医学科做整体初筛" }]
      : scored.slice(0, 1);
  } else {
    const top1 = validScored[0];
    results.push(top1);

    // 优先补齐同专科的医联体对照院区（北医三院 <-> 海淀医院，排除非急腹症时的腹痛急诊）
    const sameCatPeer = validScored.find(
      (d) =>
        d.id !== top1.id &&
        d.category === top1.category &&
        d.hospital_id !== top1.hospital_id &&
        !(d.id === "haidian_abdominal_er" && !isAcuteAbdominal)
    );
    if (sameCatPeer) {
      results.push(sameCatPeer);
    }

    // 是否需要第 3 张跨科鉴别备选？严格要求：
    // 1) 未满 maxResults；2) 跨专科候选的纯症状相关度必须达到 top1 的 70% 以上（且 >= 4.5）或 LLM 明确判断需跨科鉴别
    if (results.length < maxResults) {
      const existingIds = new Set(results.map((r) => r.id));
      const diffCandidate = validScored.find((d) => {
        if (existingIds.has(d.id)) return false;
        if (d.category === top1.category) return d.relevance >= top1.relevance * 0.75;
        const strongRelevance = d.relevance >= Math.max(4.5, top1.relevance * 0.7);
        return strongRelevance || (structured?.needs_differential && d.relevance >= 3.5);
      });
      if (diffCandidate) {
        results.push(diffCandidate);
      }
    }
  }

  return {
    intent: {
      chief_text: text,
      past_history: structured?.past_history_and_meds || localIntent.past_history,
      negated: structured?.negated_symptoms || localIntent.negated,
      source: structured ? "llm_structured" : "local_decoupler",
    },
    strategy: {
      detected_complexity: isComplex ? "high_or_specialist" : "common_or_initial",
      acute_abdominal: isAcuteAbdominal,
      unclear_symptom: isUnclear,
      preference,
      alliance_explanation: isUnclear
        ? "检测到未分化或多病共存特征，优先推荐海淀医院全科医学科一站式初筛与整合调药。"
        : isComplex
        ? "基于核心主诉检测到疑难/王牌专科信号，按医联体分级策略优先匹配北医三院核心专科，并提供海淀院区作为初查或复诊对照。"
        : "基于核心主诉更符合常见初诊/筛查特征，按医联体分级策略优先推荐海淀医院（北医三院海淀院区）减少排队，并提供北医三院同专科对照。",
    },
    candidates: results,
  };
}
