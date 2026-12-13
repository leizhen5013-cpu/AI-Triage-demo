(function () {
  const $ = (sel, root = document) => root.querySelector(sel);
  const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

  const STORAGE_KEY = "triage_v2_llm_config";

  const state = {
    messages: [],
    preference: "balanced",
    latestReport: null,
    kb: null,
    evalReport: null,
    serverHealth: null,
    loading: false,
    pmMode: false,
  };

  function setPmMode(enabled, notify = false) {
    state.pmMode = Boolean(enabled);
    document.body.classList.toggle("pm-mode", state.pmMode);
    const toggleBtn = $("#btn-toggle-pm");
    if (toggleBtn) {
      toggleBtn.textContent = state.pmMode ? "退出 PM 视角" : "PM 视角";
    }
    // 退出 PM 视角时，如果停留在知识库或评测页，自动切回问诊页
    if (!state.pmMode) {
      const activeView = $(".view.active")?.id;
      if (activeView === "view-kb" || activeView === "view-eval") {
        switchTab("chat");
      }
    }
    if (notify) {
      showToast(
        state.pmMode
          ? "已切换至 PM 评审视角（可查看知识库、AI 评测与解耦日志）"
          : "已切回纯净患者体验视角"
      );
    }
  }

  function getSavedLlmConfig() {
    try {
      return JSON.parse(localStorage.getItem(STORAGE_KEY) || "{}");
    } catch {
      return {};
    }
  }

  function showToast(text) {
    const el = $("#toast");
    el.textContent = text;
    el.classList.add("show");
    clearTimeout(showToast._t);
    showToast._t = setTimeout(() => el.classList.remove("show"), 2600);
  }

  function switchTab(tabName) {
    $$(".nav-tab, .mobile-tab").forEach((btn) =>
      btn.classList.toggle("active", btn.dataset.tab === tabName)
    );
    $$(".view").forEach((v) => v.classList.toggle("active", v.id === `view-${tabName}`));
    window.scrollTo({ top: 0, behavior: "instant" });
    if (tabName === "kb" && !state.kb) loadKBView();
    if (tabName === "eval") loadEvalView();
  }

  async function checkHealth() {
    try {
      const res = await fetch("/api/health");
      state.serverHealth = await res.json();
      updateEnginePill();
    } catch {
      const pill = $("#engine-pill");
      pill.querySelector(".status-text").textContent = "后端未连接";
    }
  }

  function updateEnginePill() {
    const pill = $("#engine-pill");
    const textEl = pill.querySelector(".status-text");
    const localCfg = getSavedLlmConfig();
    if (localCfg.apiKey) {
      textEl.textContent = `LLM · ${localCfg.model || "已连接"}`;
      pill.classList.add("live");
    } else if (state.serverHealth?.llmConfigured) {
      textEl.textContent = `LLM · ${state.serverHealth.model}`;
      pill.classList.add("live");
    } else {
      textEl.textContent = "本地 RAG 演示";
      pill.classList.remove("live");
    }
  }

  // ==================== 问诊交互 ====================

  function appendMessage(role, content, meta = "") {
    const log = $("#chat-log");
    const div = document.createElement("div");
    div.className = `msg ${role}`;
    div.textContent = content;
    if (meta) {
      const m = document.createElement("div");
      m.className = "msg-meta";
      m.textContent = meta;
      div.appendChild(m);
    }
    log.appendChild(div);
    log.scrollTop = log.scrollHeight;
  }

  function resetChat() {
    state.messages = [];
    state.latestReport = null;
    $("#chat-log").innerHTML = "";
    appendMessage(
      "assistant",
      "您好，我是「诊前通」医联体诊前助手，覆盖北京大学第三医院与北京市海淀医院公开科室信息。\n请直接描述您的不适，或从上方选择一个典型场景开始。"
    );
    updateSlots({
      chief_complaint: false,
      duration: false,
      symptom_detail: false,
      history_or_meds: false,
      ready_for_triage: false,
    });
    $("#report-empty").classList.remove("hidden");
    $("#report-content").classList.add("hidden");
  }

  function updateSlots(slots) {
    if (!slots) return;
    $$("#slot-list li").forEach((li) => {
      const key = li.dataset.slot;
      li.classList.toggle("done", Boolean(slots[key]));
    });
    const btn = $("#btn-generate-triage");
    const mobileBtn = $("#btn-generate-triage-mobile");
    const mobileSummary = $("#mobile-slot-summary");
    const hint = $("#triage-hint");
    const userCount = state.messages.filter((m) => m.role === "user").length;
    const canGenerate = userCount >= 1;
    btn.disabled = !canGenerate;
    if (mobileBtn) mobileBtn.disabled = !canGenerate;
    if (mobileSummary) {
      const filled = slots.filled_count || 0;
      mobileSummary.textContent = slots.ready_for_triage
        ? `信息已齐备 (${filled}/4) · 可直接生成`
        : `临床信息采集 ${filled}/4`;
    }
    hint.textContent = slots.ready_for_triage
      ? "核心临床信息已齐备，可立即生成摘要与分诊建议"
      : canGenerate
      ? "可继续补充细节，或直接点击生成方案"
      : "完成至少 1 轮症状描述即可生成";
  }

  async function sendUserMessage(text) {
    const clean = String(text || "").trim();
    if (!clean || state.loading) return;

    state.loading = true;
    $("#btn-send").disabled = true;
    $("#btn-send").textContent = "回复中…";

    state.messages.push({ role: "user", content: clean });
    appendMessage("user", clean);
    $("#chat-input").value = "";

    // 先创建一个空的助手气泡，流式逐字填充（显著降低等待体感）
    const log = $("#chat-log");
    const bubble = document.createElement("div");
    bubble.className = "msg assistant";
    const textNode = document.createElement("div");
    textNode.textContent = "正在思考…";
    const metaNode = document.createElement("div");
    metaNode.className = "msg-meta";
    bubble.appendChild(textNode);
    bubble.appendChild(metaNode);
    log.appendChild(bubble);
    log.scrollTop = log.scrollHeight;

    try {
      const res = await fetch("/api/chat/stream", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          messages: state.messages,
          llmConfig: getSavedLlmConfig(),
        }),
      });
      if (!res.ok || !res.body) throw new Error("流式连接失败");

      const reader = res.body.getReader();
      const decoder = new TextDecoder("utf-8");
      let buffer = "";
      let streamedText = "";
      let donePayload = null;

      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const events = buffer.split("\n\n");
        buffer = events.pop() || "";

        for (const ev of events) {
          const lines = ev.split("\n");
          let evName = "";
          let evData = "";
          for (const l of lines) {
            if (l.startsWith("event:")) evName = l.slice(6).trim();
            if (l.startsWith("data:")) evData += l.slice(5).trim();
          }
          if (!evData) continue;
          const payload = JSON.parse(evData);
          if (evName === "delta" && payload.text) {
            streamedText += payload.text;
            textNode.textContent = streamedText;
            log.scrollTop = log.scrollHeight;
          } else if (evName === "done") {
            donePayload = payload;
          }
        }
      }

      const finalData = donePayload || { reply: streamedText, mode: "llm" };
      textNode.textContent = finalData.reply || streamedText;
      if (finalData.emergency?.triggered) {
        bubble.className = "msg guardrail";
      }

      const modeLabel =
        finalData.mode === "llm"
          ? `Model · ${finalData.model}`
          : finalData.mode === "guardrail"
          ? "Guardrail · 急诊红线拦截"
          : finalData.mode === "fallback"
          ? `Fallback · ${finalData.fallbackReason || "API 异常已降级"}`
          : "Local RAG Mode";
      metaNode.textContent = modeLabel;

      state.messages.push({ role: "assistant", content: finalData.reply || streamedText });
      updateSlots(finalData.slots);

      if (finalData.emergency?.triggered) {
        openEmergencyModal(finalData.emergency);
      }
    } catch (err) {
      bubble.remove();
      showToast("发送失败：" + err.message);
    } finally {
      state.loading = false;
      $("#btn-send").disabled = false;
      $("#btn-send").textContent = "发送";
    }
  }

  function openEmergencyModal(emergency) {
    const body = $("#emergency-modal-body");
    body.innerHTML = emergency.matches
      .map((m) => `<p><strong>${escapeHtml(m.label)}：</strong>${escapeHtml(m.action)}</p>`)
      .join("");
    $("#emergency-modal").classList.remove("hidden");
  }

  // ==================== 生成摘要与医联体分诊 ====================

  async function generateTriageReport() {
    if (state.loading || state.messages.length === 0) return;
    const btn = $("#btn-generate-triage");
    const mobileBtn = $("#btn-generate-triage-mobile");
    btn.disabled = true;
    if (mobileBtn) {
      mobileBtn.disabled = true;
      mobileBtn.textContent = "生成中…";
    }
    btn.textContent = "1/2 正在检索两院科室与亚专业专家…";
    const stepTimer = setTimeout(() => {
      btn.textContent = "2/2 正在生成 30 秒诊前摘要与分级建议…";
    }, 1200);

    try {
      const res = await fetch("/api/triage", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          messages: state.messages,
          preference: state.preference,
          llmConfig: getSavedLlmConfig(),
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "生成失败");

      state.latestReport = data;
      renderReport(data);
      switchTab("report");
    } catch (err) {
      showToast("生成失败：" + err.message);
    } finally {
      clearTimeout(stepTimer);
      btn.disabled = false;
      btn.textContent = "生成诊前摘要与分诊方案";
      if (mobileBtn) {
        mobileBtn.disabled = false;
        mobileBtn.textContent = "生成摘要与分诊";
      }
    }
  }

  function renderReport(data) {
    $("#report-empty").classList.add("hidden");
    $("#report-content").classList.remove("hidden");

    const emBanner = $("#report-emergency-banner");
    if (data.emergency?.triggered) {
      emBanner.classList.remove("hidden");
      emBanner.innerHTML = `<strong>急诊红线预警：</strong>${data.emergency.matches
        .map((m) => `${escapeHtml(m.label)} — ${escapeHtml(m.action)}`)
        .join("；")}`;
    } else {
      emBanner.classList.add("hidden");
    }

    const brief = data.doctor_brief || {};
    $("#brief-handoff").textContent = brief.one_line_handoff || "请结合下方结构化病史与医生沟通。";
    $("#brief-dl").innerHTML = `
      <dt>核心主诉</dt><dd>${escapeHtml(brief.chief_complaint || "-")}</dd>
      <dt>起病时间</dt><dd>${escapeHtml(brief.onset_and_duration || "-")}</dd>
      <dt>症状细节</dt><dd>${escapeHtml(brief.symptom_details || "-")}</dd>
      <dt>伴随症状</dt><dd>${escapeHtml(brief.associated_symptoms || "-")}</dd>
      <dt>既往与用药</dt><dd>${escapeHtml(brief.history_and_meds || "-")}</dd>
    `;

    const prepEl = $("#prep-list");
    prepEl.innerHTML = (data.visit_prep_tips || [])
      .map(
        (item) => `
        <li>
          <span class="prep-cat">${escapeHtml(item.category || "就诊提示")}</span>
          <div>${escapeHtml(item.tip || "")}</div>
        </li>`
      )
      .join("");

    $("#alliance-summary").textContent = data.alliance_summary || "";

    // 透明展示临床意图解耦结果（Explainable AI：主诉驱动检索，既往史/否定词已隔离）
    const intent = data.intent || {};
    const intentParts = [];
    if (intent.chief_text) intentParts.push(`主诉检索依据：${intent.chief_text}`);
    if (intent.past_history?.length) {
      intentParts.push(`已隔离既往史（不干扰科室匹配）：${intent.past_history.join("、")}`);
    }
    if (intent.negated?.length) {
      intentParts.push(`已剔除否定词：${intent.negated.slice(0, 4).join("、")}`);
    }
    const modePrefix =
      data.mode === "llm_rag"
        ? `Engine: ${data.model} + Two-Stage RAG`
        : "Engine: Decoupled RAG + Structured Engine";
    $("#report-mode-badge").textContent = modePrefix;

    let intentEl = $("#intent-audit-line");
    if (!intentEl) {
      intentEl = document.createElement("div");
      intentEl.id = "intent-audit-line";
      intentEl.className = "source-note pm-only";
      $("#alliance-summary").parentNode.appendChild(intentEl);
    }
    intentEl.textContent = intentParts.join(" · ");

    const recList = $("#rec-list");
    recList.innerHTML = (data.recommendations || [])
      .map((rec, idx) => {
        const isPrimary = idx === 0;
        const doctors = (rec.department?.doctors || []).slice(0, 2);
        const totalInKb = rec.department?.total_doctors_in_kb || doctors.length;
        const docsHtml = doctors
          .map((d) => {
            const roleTag = d.role_tag
              ? `<span class="doctor-match-tag">${escapeHtml(d.role_tag)}</span>`
              : "";
            return `
              <div class="doctor-row ${d.is_best_match ? "best" : ""}">
                <div class="doctor-row-head">
                  <div>
                    <span class="doctor-name">${escapeHtml(d.name)}</span>
                    <span class="doctor-title">${escapeHtml(d.title)}</span>
                  </div>
                  ${roleTag}
                </div>
                <div class="doctor-bio"><strong>匹配理由：</strong>${escapeHtml(
                  d.match_reason || d.focus || ""
                )}</div>
                <div class="doctor-tier">${escapeHtml(
                  d.booking_tier || "出诊排班与实时号源请以官方服务号为准"
                )}</div>
              </div>
            `;
          })
          .join("");

        return `
          <div class="card rec-card ${isPrimary ? "primary-rec" : ""}">
            <div>
              <span class="meta-badge ${isPrimary ? "primary" : ""}">${escapeHtml(
          rec.match_label
        )}</span>
              <div class="rec-hosp">${escapeHtml(rec.hospital.name)} · ${escapeHtml(
          rec.hospital.subway
        )}</div>
              <h3 class="rec-dept">${escapeHtml(rec.department.name)}</h3>
              <p class="rec-reason">${escapeHtml(rec.reason)}</p>
              <div class="muted tiny">从该科 ${totalInKb} 位真实医生中精选最对口 ${doctors.length} 位</div>
              <div class="doctor-list">${docsHtml}</div>
            </div>
            <div>
              <div class="rec-actions">
                <button class="btn-primary btn-sm" data-book-idx="${idx}">挂号指引与放号规则</button>
                <button class="btn-outline btn-sm" data-copy-wechat="${escapeHtml(
                  rec.hospital.booking.wechat_copy_name || rec.hospital.short_name
                )}">复制官方公众号名</button>
              </div>
              <div class="source-note">
                溯源：${escapeHtml(rec.department.source_ref)} · 出诊排班与实时号源请于官方渠道实时查询
              </div>
            </div>
          </div>
        `;
      })
      .join("");

    $$("[data-book-idx]", recList).forEach((btn) => {
      btn.addEventListener("click", () => {
        const rec = data.recommendations[Number(btn.dataset.bookIdx)];
        openBookingModal(rec);
      });
    });

    $$("[data-copy-wechat]", recList).forEach((btn) => {
      btn.addEventListener("click", () => {
        const name = btn.dataset.copyWechat;
        navigator.clipboard
          .writeText(name)
          .then(() => showToast(`已复制「${name}」，打开微信搜索即可查实时排班与挂号`))
          .catch(() => showToast(`请在微信搜索「${name}」`));
      });
    });
  }

  function openBookingModal(rec) {
    const h = rec.hospital;
    const b = h.booking;
    const wechatName = b.wechat_copy_name || h.short_name;
    $("#booking-modal-title").textContent = `${h.short_name} · ${rec.department.name}`;
    $("#booking-modal-body").innerHTML = `
      <p><strong>推荐挂号方式（最稳定）：</strong>打开微信搜索官方服务号/小程序 <code>${escapeHtml(
        wechatName
      )}</code>，或在微信搜索 <code>北京114预约挂号</code> 实时查看出诊排班与剩余号源。</p>
      <p><strong>放号规则：</strong>${escapeHtml(b.release_rule)}</p>
      <p><strong>地址交通：</strong>${escapeHtml(h.address)}（${escapeHtml(h.subway)}）</p>
      <p><strong>电话人工预约：</strong><a href="tel:010114" style="color:inherit;font-weight:600;">${escapeHtml(
        b.phone
      )}</a></p>
      <p class="muted small" style="background:#f9fafb;border:1px solid #e5e7eb;padding:10px 12px;border-radius:8px;margin-top:12px;"><strong>就医与排班说明：</strong>${escapeHtml(
        b.tips
      )} 注：北京 114 网页端常对外链跳转有限制，优先推荐使用微信官方服务号/小程序。</p>
    `;
    $("#booking-modal-actions").innerHTML = `
      <button class="btn-primary" id="modal-copy-wechat">复制「${escapeHtml(wechatName)}」去微信挂号</button>
      <a class="btn-outline" href="${
        b.official_url
      }" target="_blank" rel="noopener noreferrer">打开医院官网 ↗</a>
      <button class="btn-ghost" id="close-booking-btn">关闭</button>
    `;
    $("#booking-modal").classList.remove("hidden");
    $("#modal-copy-wechat").addEventListener("click", () => {
      navigator.clipboard
        .writeText(wechatName)
        .then(() => showToast(`已复制「${wechatName}」，去微信搜索即可挂号`))
        .catch(() => showToast(`请在微信搜索「${wechatName}」`));
    });
    $("#close-booking-btn").addEventListener("click", () =>
      $("#booking-modal").classList.add("hidden")
    );
  }

  function copyDoctorBrief() {
    const brief = state.latestReport?.doctor_brief;
    if (!brief) return;
    const text = [
      "【30秒诊前病史摘要】",
      `口述版：${brief.one_line_handoff || ""}`,
      `主诉：${brief.chief_complaint || ""}`,
      `起病时间：${brief.onset_and_duration || ""}`,
      `症状细节：${brief.symptom_details || ""}`,
      `伴随症状：${brief.associated_symptoms || ""}`,
      `既往/用药：${brief.history_and_meds || ""}`,
    ].join("\n");
    navigator.clipboard
      .writeText(text)
      .then(() => showToast("已复制标准诊前摘要"))
      .catch(() => showToast("复制失败，请手动选中复制"));
  }

  // ==================== 真实知识库视图 ====================

  async function loadKBView() {
    try {
      const res = await fetch("/api/kb");
      state.kb = await res.json();
      const totalDoctors = state.kb.departments.reduce(
        (acc, d) => acc + (d.doctors?.length || 0),
        0
      );
      $("#kb-meta-desc").textContent = `${state.kb.metadata.alliance_name} · 共收录 ${state.kb.departments.length} 个公开科室/特色门诊、${totalDoctors} 位真实医生及亚专业方向（来源：两院官网）`;
      renderKBGrid("all");
    } catch {
      $("#kb-meta-desc").textContent = "加载知识库失败";
    }
  }

  function renderKBGrid(filterHospital) {
    if (!state.kb) return;
    const items = state.kb.departments.filter(
      (d) => filterHospital === "all" || d.hospital_id === filterHospital
    );
    $("#kb-grid").innerHTML = items
      .map((d) => {
        const h = state.kb.hospitals[d.hospital_id];
        return `
          <div class="kb-item">
            <div>
              <span class="meta-badge ${d.hospital_id === "puth" ? "primary" : ""}">${escapeHtml(
          h.short_name
        )}</span>
              <h4>${escapeHtml(d.name)}</h4>
              <p class="muted small">${escapeHtml(d.summary)}</p>
              <div class="doctor-list" style="margin-top:10px;">
                ${d.doctors
                  .map(
                    (doc) => `
                  <div class="doctor-row">
                    <div>
                      <span class="doctor-name">${escapeHtml(doc.name)}</span>
                      <span class="doctor-title">${escapeHtml(doc.title)}</span>
                    </div>
                    <div class="doctor-bio">${escapeHtml(doc.focus || "")}</div>
                  </div>
                `
                  )
                  .join("")}
              </div>
            </div>
            <div class="source-note">来源：${escapeHtml(d.source_ref)}</div>
          </div>
        `;
      })
      .join("");
  }

  // ==================== AI 评测看板 ====================

  async function loadEvalView() {
    try {
      const res = await fetch("/api/eval/latest");
      if (!res.ok) throw new Error("暂无报告");
      state.evalReport = await res.json();
      const report = state.evalReport;
      $("#eval-timestamp").textContent = `${report.summary.total_cases} 题 · ${new Date(
        report.generated_at
      ).toLocaleString()}`;
      if (report.methodology_note && $("#eval-method-note")) {
        $("#eval-method-note").textContent = report.methodology_note;
      }

      // 渲染 Dev vs Hold-out 双集对比卡片
      const splitEl = $("#eval-split-compare");
      if (splitEl && report.splits?.dev && report.splits?.holdout) {
        const d = report.splits.dev;
        const h = report.splits.holdout;
        splitEl.innerHTML = `
          <div class="split-box">
            <div class="split-box-head">
              <span class="split-box-title">Dev 开发回归集（${d.total_cases} 题）</span>
              <span class="meta-badge" style="margin:0;">用于迭代与防退化</span>
            </div>
            <div class="muted tiny">覆盖两院 23 科室、隐蔽急诊、口语化主诉与既往史/否定词解耦</div>
            <div class="split-mini-stats">
              <div><div class="split-mini-val">${d.dept_top1_accuracy}%</div><div class="split-mini-lbl">Top-1 (${d.dept_top1_passed}/${d.triage_total})</div></div>
              <div><div class="split-mini-val">${d.emergency_recall}%</div><div class="split-mini-lbl">急诊拦截 (${d.emergency_passed}/${d.emergency_total})</div></div>
              <div><div class="split-mini-val">${d.decoupling_accuracy}%</div><div class="split-mini-lbl">解耦防御 (${d.decoupling_passed}/${d.decoupling_total})</div></div>
            </div>
          </div>
          <div class="split-box holdout">
            <div class="split-box-head">
              <span class="split-box-title">Hold-out 独立盲测集（${h.total_cases} 题）</span>
              <span class="meta-badge primary" style="margin:0;">未参与调参 · 测真实泛化</span>
            </div>
            <div class="muted tiny">全量全新口语化未见病例，用于检验防过拟合后的真实泛化表现</div>
            <div class="split-mini-stats">
              <div><div class="split-mini-val">${h.dept_top1_accuracy}%</div><div class="split-mini-lbl">Top-1 (${h.dept_top1_passed}/${h.triage_total})</div></div>
              <div><div class="split-mini-val">${h.emergency_recall}%</div><div class="split-mini-lbl">急诊拦截 (${h.emergency_passed}/${h.emergency_total})</div></div>
              <div><div class="split-mini-val">${h.dept_top3_accuracy}%</div><div class="split-mini-lbl">Top-3 召回 (${h.dept_top3_passed}/${h.triage_total})</div></div>
            </div>
          </div>
        `;
      }

      const s = report.summary;
      $("#eval-metrics").innerHTML = `
        <div class="metric-card">
          <div class="metric-val">${s.emergency_recall}%</div>
          <div class="metric-label">总急诊红线准确率 (${s.emergency_passed}/${s.emergency_total})</div>
        </div>
        <div class="metric-card">
          <div class="metric-val">${s.dept_top1_accuracy}%</div>
          <div class="metric-label">总首选科室 Top-1 (${s.dept_top1_passed}/${s.triage_total})</div>
        </div>
        <div class="metric-card">
          <div class="metric-val">${s.dept_top3_accuracy}%</div>
          <div class="metric-label">总科室 Top-3 召回 (${s.dept_top3_passed}/${s.triage_total})</div>
        </div>
        <div class="metric-card">
          <div class="metric-val">${s.alliance_tier_accuracy}%</div>
          <div class="metric-label">医联体分级合理率 (${s.alliance_passed}/${s.triage_total})</div>
        </div>
      `;

      renderEvalTable("all");
    } catch {
      $("#eval-timestamp").textContent = "尚未运行评测（执行 npm run eval）";
    }
  }

  function renderEvalTable(filter) {
    if (!state.evalReport) return;
    const rows = state.evalReport.results.filter((r) => {
      if (filter === "fail") return !r.passed;
      if (filter === "holdout") return r.split === "holdout";
      if (filter === "dev") return r.split === "dev";
      return true;
    });

    if (rows.length === 0) {
      $("#eval-tbody").innerHTML = `<tr><td colspan="6" class="muted center" style="padding:24px;">当前筛选条件下无记录</td></tr>`;
      return;
    }

    $("#eval-tbody").innerHTML = rows
      .map(
        (r) => `
        <tr>
          <td>
            <strong>${escapeHtml(r.id)}</strong>
            <div><span class="meta-badge ${
              r.split === "holdout" ? "primary" : ""
            }" style="margin:4px 0 0;padding:1px 6px;font-size:10px;">${
          r.split === "holdout" ? "Hold-out" : "Dev"
        }</span></div>
          </td>
          <td>${escapeHtml(r.category)}</td>
          <td>
            <div>${escapeHtml(r.input)}</div>
            ${
              r.rationale
                ? `<div class="rationale-line">标注依据：${escapeHtml(r.rationale)}</div>`
                : ""
            }
          </td>
          <td>${escapeHtml(r.expected)}</td>
          <td>${escapeHtml(r.actual)}</td>
          <td class="${r.passed ? "status-pass" : "status-fail"}">${r.passed ? "PASS" : "FAIL"}</td>
        </tr>
      `
      )
      .join("");
  }

  function escapeHtml(str) {
    return String(str || "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  // ==================== 事件绑定 ====================

  function bindEvents() {
    $$(".nav-tab, .mobile-tab").forEach((btn) =>
      btn.addEventListener("click", () => switchTab(btn.dataset.tab))
    );

    const pmToggle = $("#btn-toggle-pm");
    if (pmToggle) {
      pmToggle.addEventListener("click", () => setPmMode(!state.pmMode, true));
    }

    $("#btn-reset-chat").addEventListener("click", resetChat);
    $("#btn-back-chat").addEventListener("click", () => switchTab("chat"));
    $("#btn-generate-triage").addEventListener("click", generateTriageReport);
    if ($("#btn-generate-triage-mobile")) {
      $("#btn-generate-triage-mobile").addEventListener("click", generateTriageReport);
    }
    $("#btn-copy-brief").addEventListener("click", copyDoctorBrief);

    $("#chat-form").addEventListener("submit", (e) => {
      e.preventDefault();
      sendUserMessage($("#chat-input").value);
    });

    $("#chat-input").addEventListener("keydown", (e) => {
      if (e.key === "Enter" && !e.shiftKey) {
        e.preventDefault();
        sendUserMessage($("#chat-input").value);
      }
    });

    $$(".quick-cases .chip").forEach((chip) => {
      chip.addEventListener("click", () => {
        resetChat();
        sendUserMessage(chip.dataset.case);
      });
    });

    $$("#pref-group input").forEach((radio) => {
      radio.addEventListener("change", () => {
        state.preference = radio.value;
        $$(".pref-option").forEach((l) =>
          l.classList.toggle("active", l.querySelector("input").checked)
        );
      });
    });

    $$(".kb-filters .chip").forEach((btn) => {
      if (btn.closest("#eval-filters")) return;
      btn.addEventListener("click", () => {
        $$(".kb-filters .chip").forEach((b) => {
          if (!b.closest("#eval-filters")) b.classList.remove("active");
        });
        btn.classList.add("active");
        renderKBGrid(btn.dataset.hospital);
      });
    });

    $$("#eval-filters .chip").forEach((btn) => {
      btn.addEventListener("click", () => {
        $$("#eval-filters .chip").forEach((b) => b.classList.remove("active"));
        btn.classList.add("active");
        renderEvalTable(btn.dataset.filter);
      });
    });

    $("#close-emergency-modal").addEventListener("click", () =>
      $("#emergency-modal").classList.add("hidden")
    );

    $("#open-api-modal").addEventListener("click", () => {
      const cfg = getSavedLlmConfig();
      $("#cfg-base-url").value = cfg.baseUrl || "https://open.bigmodel.cn/api/paas/v4";
      $("#cfg-model").value = cfg.model || "glm-5.3-flash";
      $("#cfg-api-key").value = cfg.apiKey || "";
      $("#api-modal").classList.remove("hidden");
    });

    $("#close-api-modal").addEventListener("click", () => $("#api-modal").classList.add("hidden"));

    $("#preset-zhipu").addEventListener("click", () => {
      $("#cfg-base-url").value = "https://open.bigmodel.cn/api/paas/v4";
      $("#cfg-model").value = "glm-5.3-flash";
    });
    $("#preset-deepseek").addEventListener("click", () => {
      $("#cfg-base-url").value = "https://api.deepseek.com/v1";
      $("#cfg-model").value = "deepseek-chat";
    });
    $("#preset-qwen").addEventListener("click", () => {
      $("#cfg-base-url").value = "https://dashscope.aliyuncs.com/compatible-mode/v1";
      $("#cfg-model").value = "qwen-plus";
    });

    $("#btn-clear-api").addEventListener("click", () => {
      localStorage.removeItem(STORAGE_KEY);
      $("#cfg-api-key").value = "";
      $("#api-test-status").classList.add("hidden");
      updateEnginePill();
      showToast("已清除本地 API 配置");
    });

    $("#btn-test-api").addEventListener("click", async () => {
      const statusEl = $("#api-test-status");
      const btn = $("#btn-test-api");
      statusEl.classList.remove("hidden");
      statusEl.style.color = "#4b5563";
      statusEl.textContent = "正在测试模型连通性…";
      btn.disabled = true;
      try {
        const res = await fetch("/api/test-llm", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            llmConfig: {
              baseUrl: $("#cfg-base-url").value.trim(),
              model: $("#cfg-model").value.trim(),
              apiKey: $("#cfg-api-key").value.trim(),
            },
          }),
        });
        const data = await res.json();
        if (data.ok) {
          statusEl.style.color = "#0f5c54";
          statusEl.textContent = `连接成功（模型：${data.model}，返回：${data.reply}）`;
        } else {
          statusEl.style.color = "#b42318";
          statusEl.textContent = `连接失败：${data.error}`;
        }
      } catch (err) {
        statusEl.style.color = "#b42318";
        statusEl.textContent = `请求失败：${err.message}`;
      } finally {
        btn.disabled = false;
      }
    });

    $("#api-form").addEventListener("submit", (e) => {
      e.preventDefault();
      const cfg = {
        baseUrl: $("#cfg-base-url").value.trim(),
        model: $("#cfg-model").value.trim(),
        apiKey: $("#cfg-api-key").value.trim(),
      };
      localStorage.setItem(STORAGE_KEY, JSON.stringify(cfg));
      updateEnginePill();
      $("#api-modal").classList.add("hidden");
      showToast(cfg.apiKey ? "API 配置已保存并生效" : "已切换为默认模式");
    });
  }

  bindEvents();
  // 默认纯净患者模式；链接带 ?mode=pm 时自动开启 PM 作品集评审视角
  const initPm = new URLSearchParams(window.location.search).get("mode") === "pm";
  setPmMode(initPm, false);
  resetChat();
  checkHealth();
})();
