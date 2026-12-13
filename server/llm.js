/**
 * OpenAI 兼容协议 LLM 客户端封装（支持流式 SSE 输出 + 智谱 GLM-5.3-Flash 低延迟适配）
 */

export function resolveLlmConfig(override = {}) {
  const apiKey = (override.apiKey || process.env.LLM_API_KEY || process.env.OPENAI_API_KEY || "").trim();
  const baseUrl = (
    override.baseUrl ||
    process.env.LLM_BASE_URL ||
    process.env.OPENAI_BASE_URL ||
    "https://api.deepseek.com/v1"
  )
    .trim()
    .replace(/\/$/, "");
  const model = (
    override.model ||
    process.env.LLM_MODEL ||
    process.env.OPENAI_MODEL ||
    "deepseek-chat"
  ).trim();

  return {
    configured: Boolean(apiKey),
    apiKey,
    baseUrl,
    model,
  };
}

/**
 * 智能规范化 Chat Completions 完整请求地址（防止重复拼接或遗漏路径导致 Nginx 405）
 */
export function buildChatEndpoint(baseUrl = "") {
  let url = String(baseUrl || "").trim().replace(/\/+$/, "");
  if (!url) return "";
  if (/\/chat\/completions$/i.test(url)) {
    return url;
  }
  if (/^https?:\/\/open\.bigmodel\.cn$/i.test(url)) {
    return `${url}/api/paas/v4/chat/completions`;
  }
  if (/^https?:\/\/api\.deepseek\.com$/i.test(url)) {
    return `${url}/v1/chat/completions`;
  }
  if (/^https?:\/\/dashscope\.aliyuncs\.com$/i.test(url)) {
    return `${url}/compatible-mode/v1/chat/completions`;
  }
  return `${url}/chat/completions`;
}

function buildPayload(cfg, { messages, temperature, maxTokens, jsonMode, stream }) {
  const endpoint = buildChatEndpoint(cfg.baseUrl);
  const normalizedModel =
    /open\.bigmodel\.cn/i.test(endpoint) && /^glm-/i.test(cfg.model)
      ? cfg.model.toLowerCase()
      : cfg.model;

  const isZhipuThinkingModel = /glm-5|glm-4\.5/i.test(normalizedModel);

  const payload = {
    model: normalizedModel,
    messages,
    temperature,
    max_tokens: isZhipuThinkingModel ? Math.max(maxTokens, 900) : maxTokens,
    stream: Boolean(stream),
  };

  if (jsonMode && !stream) {
    payload.response_format = { type: "json_object" };
  }

  // 针对 GLM-5.3-Flash 等内置深度思考的模型显式关闭思考，大幅降低 TTFT 与总耗时
  if (isZhipuThinkingModel) {
    payload.thinking = { type: "disabled" };
  }

  return { endpoint, normalizedModel, isZhipuThinkingModel, payload };
}

/**
 * 非流式调用（用于结构化 JSON 分诊报告与连接测试）
 */
export async function callChatCompletion({
  messages,
  temperature = 0.3,
  maxTokens = 1000,
  jsonMode = false,
  override = {},
  timeoutMs = 35000,
}) {
  const cfg = resolveLlmConfig(override);
  if (!cfg.configured) {
    throw new Error("LLM_NOT_CONFIGURED");
  }

  const { endpoint, normalizedModel, isZhipuThinkingModel, payload } = buildPayload(cfg, {
    messages,
    temperature,
    maxTokens,
    jsonMode,
    stream: false,
  });

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    let res = await fetch(endpoint, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${cfg.apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(payload),
      signal: controller.signal,
    });

    let rawText = await res.text();
    if (!res.ok && isZhipuThinkingModel && res.status === 400 && payload.thinking) {
      delete payload.thinking;
      res = await fetch(endpoint, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${cfg.apiKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(payload),
        signal: controller.signal,
      });
      rawText = await res.text();
    }

    if (!res.ok) {
      throw new Error(`接口 ${endpoint} 返回 ${res.status}: ${rawText.slice(0, 180)}`);
    }

    const data = JSON.parse(rawText);
    const msg = data?.choices?.[0]?.message || {};
    const content = (msg.content || "").trim();
    if (!content) {
      throw new Error("模型返回内容为空");
    }
    return {
      content,
      model: normalizedModel,
      usage: data.usage || null,
    };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 流式调用（用于多轮问诊打字机实时输出，大幅降低用户等待体感）
 */
export async function streamChatCompletion({
  messages,
  temperature = 0.4,
  maxTokens = 500,
  override = {},
  timeoutMs = 35000,
  onDelta,
}) {
  const cfg = resolveLlmConfig(override);
  if (!cfg.configured) {
    throw new Error("LLM_NOT_CONFIGURED");
  }

  const { endpoint, normalizedModel, isZhipuThinkingModel, payload } = buildPayload(cfg, {
    messages,
    temperature,
    maxTokens,
    jsonMode: false,
    stream: true,
  });

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    let res = await fetch(endpoint, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${cfg.apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(payload),
      signal: controller.signal,
    });

    if (!res.ok && isZhipuThinkingModel && res.status === 400 && payload.thinking) {
      delete payload.thinking;
      res = await fetch(endpoint, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${cfg.apiKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(payload),
        signal: controller.signal,
      });
    }

    if (!res.ok) {
      const errText = await res.text();
      throw new Error(`接口 ${endpoint} 返回 ${res.status}: ${errText.slice(0, 180)}`);
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder("utf-8");
    let buffer = "";
    let fullContent = "";

    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });

      const lines = buffer.split("\n");
      buffer = lines.pop() || "";

      for (const rawLine of lines) {
        const line = rawLine.trim();
        if (!line || !line.startsWith("data:")) continue;
        const dataStr = line.slice(5).trim();
        if (dataStr === "[DONE]") continue;
        try {
          const parsed = JSON.parse(dataStr);
          const delta = parsed?.choices?.[0]?.delta?.content || "";
          if (delta) {
            fullContent += delta;
            if (onDelta) onDelta(delta);
          }
        } catch {
          // 忽略非标准片段
        }
      }
    }

    if (!fullContent.trim()) {
      throw new Error("流式返回内容为空");
    }
    return { content: fullContent.trim(), model: normalizedModel };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 容错解析模型输出的 JSON（剥离 ```json 代码块）
 */
export function parseJsonSafe(rawText) {
  const cleaned = String(rawText || "")
    .trim()
    .replace(/^```json\s*/i, "")
    .replace(/^```\s*/i, "")
    .replace(/\s*```$/i, "")
    .trim();
  try {
    return JSON.parse(cleaned);
  } catch {
    const start = cleaned.indexOf("{");
    const end = cleaned.lastIndexOf("}");
    if (start !== -1 && end > start) {
      return JSON.parse(cleaned.slice(start, end + 1));
    }
    throw new Error("无法解析模型 JSON 输出");
  }
}
