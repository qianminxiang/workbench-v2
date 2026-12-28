/* v3.2.0 · 情报「项目进程」（同一项目阶段聚合展示）· 界面层轨道
 * ============================================================================
 * 依据：设计规格 v1.2（飞书文件 W238b0cSaowLWJxaANBcyV95nze）§1–§6，
 *      用户 2026-11-20 08:34 决策卡拍板「方案 A 主从双栏」。
 *
 * 本文件只做界面层，独立成模块，避免与并行数据接线轨（高级开发工程师）
 * 改动 app.js / lib.rs 时在 git 上硬冲突。挂载点两处，均为加法：
 *   1. index.html 在 app.js 之前引入本文件；
 *   2. app.js 的 viewIntel() 直接调本模块 IP.view()——v3.3.1 起公告清单页已删除，
 *      项目进程是情报舱唯一形态（源站状态/补贴导出已迁设置页）。
 *
 * ── 阶段口径（关键差异，必须看懂再改） ─────────────────────────────────────
 * 后端 crates/wb-core/src/intel_stage.rs 的 Stage 是 **5 段**：
 *   intent(意向) / review(评审) / contract(签约) / acceptance(验收) / operation(运维) + unknown
 * 规格 §2 要求的是 **6 段**：
 *   意向 → 采购公告 → 更正澄清 → 中标成交 → 合同验收 → 终止废标
 * 二者不是改名关系：后端把规格的「2 采购公告 + 3 更正澄清」并成 review，
 * 把「4 中标成交 + 5 合同验收」并成 contract，且**没有终止/废标段**。
 *
 * 因此本模块带一个 **界面层适配器** stage6Of()：在已有 stage code 之上，
 * 再用节点标题关键词把合并段拆回规格 6 段，并用标题关键词识别终止/废标侧状态。
 * 它不碰后端、不改库，只决定「这条公告画在哪一段」。
 * ⚠ 这是临时适配：后端若按规格直接产出 6 段（数据轨收口），
 *   本函数应降级为直读字段（见 stage6Of 内的 note6 分支），不要留着两套口径并存。
 * ========================================================================== */
"use strict";

(function () {
  const IP = {};

  // ── 六段定义（规格 §2 表格逐行）───────────────────────────────────────────
  // order 用于点条与轴的推进顺序；terminate 是侧状态，order = -1 表示不参与推进。
  IP.STAGES = [
    { key: "intent", label: "意向 / 需求", short: "意向", order: 0 },
    { key: "publish", label: "采购公告", short: "采购", order: 1 },
    { key: "correct", label: "更正 / 澄清", short: "更正", order: 2 },
    { key: "award", label: "中标成交", short: "中标", order: 3 },
    { key: "contract", label: "合同 / 验收", short: "合同", order: 4 },
    { key: "terminate", label: "终止 / 废标", short: "终止", order: -1, side: true },
  ];

  // 标题关键词 → 六段（顺序敏感：先判更正/终止这类"覆盖型"词，再判主类型）
  const KW = {
    terminate: ["终止公告", "终止", "废标", "流标", "废标公告", "采购失败"],
    correct: ["更正公告", "更正", "变更公告", "澄清", "答疑", "延期公告", "延期", "补遗"],
    intent: ["采购意向", "意向公开", "意向公告", "需求公示", "需求公告"],
    award: ["中标（成交）结果", "中标(成交)结果", "中标结果", "成交结果", "中选结果", "中标公告", "成交公告", "中选公告", "结果公告", "中标通知书"],
    contract: ["合同公告", "合同公示", "政府采购合同", "签约", "验收", "履约", "运维服务", "运维公告"],
    publish: ["招标公告", "采购公告", "公开招标", "邀请招标", "资格预审", "竞争性谈判", "竞争性磋商", "磋商公告", "谈判公告", "询价公告", "单一来源", "招标文件"],
  };

  const hasKw = (text, list) => {
    const t = String(text || "");
    return list.some((k) => t.includes(k));
  };

  /** 界面层适配：后端 5 段 + 标题关键词 → 规格 6 段 key。
   *  ctx 传 {stage, title, reason}。返回 {seg, why}：
   *   seg = "intent"|"publish"|"correct"|"award"|"contract"|"terminate"|null
   *   null = 判不出（阶段未知），不进点条也不进任何段，单列在轴末尾。
   */
  IP.stage6Of = function stage6Of(node) {
    const stage = String((node && node.stage) || "");
    const title = String((node && (node.title || "")) || "");
    const reason = String((node && node.stage_reason) || "");

    // ── 六段码表归一（跨轨一致的关键）────────────────────────────────────
    // 同一个仓里有两套阶段口径，命名还不一样：
    //   crates/wb-core/src/intel_segment.rs（六段 payload / CLI）: intent / tender / correction / award / contract / termination
    //   crates/wb-core/src/intel_stage.rs  （五段 / 现行 Tauri 命令）: intent / review / contract / acceptance / operation / unknown
    // 界面内部键沿用规格 §2 文案：intent / publish / correct / award / contract / terminate。
    // 若不做归一，数据轨把 Tauri 命令切到六段 payload 后，tender / correction / termination
    // 三个段会被静默判成「阶段未知」——界面照样能跑，只是那三段全空，最难看出来。
    const SIX_TO_UI = {
      intent: "intent", tender: "publish", correction: "correct",
      award: "award", contract: "contract", termination: "terminate",
      // 界面内部键也接受（幂等），便于将来直传
      publish: "publish", correct: "correct", terminate: "terminate",
    };

    // 路径 A：六段 payload 自带 segment 字段 → 语义无歧义，contract 在此只可能是「合同/验收」。
    const segField = String((node && (node.segment || node.segment_code)) || "");
    if (segField && SIX_TO_UI[segField]) {
      return { seg: SIX_TO_UI[segField], why: "六段 payload 的 segment 字段" };
    }

    // 路径 B：只有 stage 字段。**裸 contract 不能直采**：五段码 contract 并了规格 4+5，
    // 含「中标结果公告」这类多数派，直采会让「中标成交」段永久空 —— 必须留给下面的关键词拆分。
    const stageKey = SIX_TO_UI[stage];
    if (stageKey && stage !== "contract") {
      return { seg: stageKey, why: "后端直出六段口径" };
    }

    // 终止/废标：后端无此段，只能从标题判；命中即侧状态，不推进进程（规格 §2）。
    if (hasKw(title, KW.terminate)) return { seg: "terminate", why: "标题含终止/废标词" };

    if (stage === "review") {
      // 后端 review 并了规格 2+3：含更正类词归「更正 / 澄清」，否则归「采购公告」。
      return hasKw(title, KW.correct)
        ? { seg: "correct", why: "评审段内命中更正类词" }
        : { seg: "publish", why: "评审段内未命中更正类词" };
    }
    if (stage === "contract") {
      // 后端 contract 并了规格 4+5：合同/验收类词归「合同 / 验收」，否则归「中标成交」。
      return hasKw(title, KW.contract)
        ? { seg: "contract", why: "签约段内命中合同/验收类词" }
        : { seg: "award", why: "签约段内未命中合同/验收类词" };
    }
    if (stage === "intent") return { seg: "intent", why: "后端意向段" };
    if (stage === "acceptance" || stage === "operation") {
      // 六段最末实段是「合同 / 验收」；运维并入该段，节点 chip 仍显示后端原标签。
      return { seg: "contract", why: stage === "acceptance" ? "后端验收段" : "后端运维段并入合同/验收" };
    }
    if (hasKw(title, KW.intent)) return { seg: "intent", why: "阶段未知但标题含意向词" };
    if (hasKw(title, KW.award)) return { seg: "award", why: "阶段未知但标题含中标/成交词" };
    if (hasKw(title, KW.publish)) return { seg: "publish", why: "阶段未知但标题含采购公告词" };
    if (reason) return { seg: null, why: "阶段未知（改判记录：" + reason + "）" };
    return { seg: null, why: "阶段未知" };
  };

  /** 把一个 ProjectAggregate 折算成六段视图模型。
   *  返回 {segs:[{def, nodes:[]}×6], unknown:[节点], currentSeg, terminated, skipped:[段key]} */
  IP.projectView = function projectView(p) {
    const nodes = (p && p.nodes) || [];
    const segs = IP.STAGES.map((def) => ({ def, nodes: [] }));
    const unknown = [];
    const byKey = {};
    segs.forEach((s) => { byKey[s.def.key] = s; });

    nodes.forEach((n) => {
      const r = IP.stage6Of(n);
      if (r.seg) {
        byKey[r.seg].nodes.push(n);
      } else {
        unknown.push(n);
      }
    });

    // 段内排序：日期升序（同一天保持后端给定次序）
    segs.forEach((s) => {
      s.nodes.sort((a, b) => String(a.date || "").localeCompare(String(b.date || "")));
    });

    const terminated = byKey.terminate.nodes.length > 0;
    // 当前段 = 有公告的最靠后实段（终止不参与推进，规格 §2）
    let currentSeg = null;
    for (const s of segs) {
      if (s.def.side) continue;
      if (s.nodes.length) currentSeg = s.def.key;
    }
    // 跳过的段 = 位于 currentSeg 之前却没有任何公告的实段（画成"跳过"，不画成 0）
    const skipped = [];
    if (currentSeg) {
      const curOrder = IP.STAGES.find((d) => d.key === currentSeg).order;
      for (const s of segs) {
        if (s.def.side) continue;
        if (s.def.order < curOrder && !s.nodes.length) skipped.push(s.def.key);
      }
    }
    return { segs, unknown, currentSeg, terminated, skipped };
  };

  window.__IP = IP;
})();

/* ── 模块内工具与本地占位存储 ─────────────────────────────────────────────── */
(function () {
  const IP = window.__IP;

  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

  IP.esc = esc;

  /** 项目键归一化（规格 §2：剔除「（第 N 次）」「重新招标」「废标重招」等后缀与全半角差异）。
   *  只做规则化清洗，**不做模糊匹配**——近似命中阈值归引擎侧（口径见任务书）。 */
   IP.normKey = function normKey(org, name) {
    let n = String(name || "");
    n = n.replace(/[\uFF01-\uFF5E]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xFEE0)); // 全角→半角
    n = n.replace(/（/g, "(").replace(/）/g, ")").replace(/：/g, ":").replace(/／/g, "/");
    // 循环剥离迭代类后缀（可能叠加：重新招标 + （第二次））
    const SUFFIX = [/\s*\(第[一二三四五六七八九十\d]+次\)/g, /\s*第[一二三四五六七八九十\d]+次/g,
      /\s*\(重新招标\)/g, /\s*重新招标/g, /\s*\(废标重招\)/g, /\s*废标重招/g,
      /\s*\(二次\)/g, /\s*\(三次\)/g];
    for (let i = 0; i < 4; i++) {
      const before = n;
      SUFFIX.forEach((re) => { n = n.replace(re, ""); });
      if (n === before) break;
    }
    n = n.replace(/[\s\u3000]+/g, "").toLowerCase();
    const o = String(org || "").replace(/[\uFF01-\uFF5E]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xFEE0))
      .replace(/[\s\u3000]+/g, "").toLowerCase();
    return o + "|" + n;
  };

  /** 手动档案读取/写入：主路径走后端命令（`manual_project_list` / `manual_project_create`，
   *  落库与 wbd CLI 同一批 wb-core 实现，进引擎去重池）；localStorage 只在
   *  invoke 不可用（老后端 / 纯浏览器调试）时作降级兜底，不再是主路径。 */
   const LS_KEY = "wb.intel.manualProjects.v1";
   /** localStorage 读取：只作为降级兜底（后端命令不可用时），不再是主路径。
    *  挂在 IP 上是因为建档/对照合并的降级路径在别的 IIFE 里也要用。 */
   IP.loadManualLS = function loadManualLS() {
    try {
      const raw = window.localStorage.getItem(LS_KEY);
      const arr = raw ? JSON.parse(raw) : [];
      return Array.isArray(arr) ? arr : [];
    } catch (_) { return []; }
  };
   /** 手动档案读取（主路径 = 后端 `manual_project_list`，与 wbd CLI 同一落库实现）；
    *  invoke 不可用（老后端 / 纯浏览器调试）时降级 localStorage。
    *  已合并（merged_into 非空）的档案不再作为独立卡显示——公告侧聚合卡已在列表里。 */
   IP.loadManual = async function loadManual() {
    const t = window.__TAURI__ && window.__TAURI__.core;
    if (t && typeof t.invoke === "function") {
      try {
        const r = await t.invoke("manual_project_list", {});
        const arr = (r && r.manuals) || [];
        if (Array.isArray(arr)) return arr.filter((m) => !m.merged_into);
      } catch (_) { /* 命令不存在或后端异常：降级 localStorage */ }
    }
    return IP.loadManualLS().filter((m) => !m.merged_into && !m.merged_at);
  };
   IP.saveManual = function saveManual(arr) {
    try { window.localStorage.setItem(LS_KEY, JSON.stringify(arr)); return true; }
    catch (_) { return false; }   // 存储不可用：调用方据返回值如实提示，不静默成功
  };

  /** 转待办的节点键重建：`IntelItem.key` 的构造口径是 `site_id|url`
   *  （见 crates/wb-core/src/intel.rs：`key: format!("{}|{}", spec.id, link)`，
   *  而 ProjectNode 的 `url` 字段就取自同一条 `it.url`）。
   *  后端若改变该构造口径，改判会返回「条目不存在」——由调用方如实展示，不吞掉。 */
   IP.itemKeyOf = function itemKeyOf(n) { return String(n.source_id || "") + "|" + String(n.url || ""); };

  const fmtDate = (d) => String(d || "").slice(0, 10);
  IP.fmtDate = fmtDate;

  /** 「N 天前」：只按日历日差，空值返回空串（不写「0 天前」冒充新鲜）。 */
  IP.daysAgo = function daysAgo(dateStr) {
    if (!dateStr) return "";
    const d = new Date(String(dateStr).slice(0, 10) + "T00:00:00");
    if (Number.isNaN(d.getTime())) return "";
    const today = new Date();
    const t0 = Date.UTC(d.getFullYear(), d.getMonth(), d.getDate());
    const t1 = Date.UTC(today.getFullYear(), today.getMonth(), today.getDate());
    const n = Math.round((t1 - t0) / 86400000);
    if (n <= 0) return n === 0 ? "今天" : "";
    return n + " 天前";
  };
})();

/* ── 6 点阶段点条 StageDots（规格 §5） ─────────────────────────────────────── */
(function () {
  const IP = window.__IP;
  const esc = IP.esc;

  /** 画点条。view = IP.projectView() 结果。
   *  五态：已完成(done) / 当前(now) / 未达(future) / 跳过(skip) / 终止侧标。
   *  终止是侧状态：整条点条后加 6px 红方块，**不占第 6 个点**（第 6 段是侧段）。 */
  IP.dots = function dots(view, opts) {
    const o = opts || {};
    const real = IP.STAGES.filter((d) => !d.side);
    const curOrder = view.currentSeg
      ? IP.STAGES.find((d) => d.key === view.currentSeg).order
      : -1;
    const dots = real.map((d) => {
      const seg = view.segs.find((s) => s.def.key === d.key);
      let st;
      if (d.order < curOrder) {
        st = seg.nodes.length ? "done" : "skip";      // 无公告 → 跳过（斜线 + tooltip），不画成 0
      } else if (d.order === curOrder) {
        st = "now";
      } else {
        st = "future";
      }
      const tip = st === "skip" ? "此阶段无公告" : (seg.nodes.length ? d.label + "：" + seg.nodes.length + " 条公告" : d.label);
      const inner = `<span class="ip-dot ip-dot--${st}" title="${esc(tip)}" aria-hidden="true"></span>`;
      const wrap = st === "now"
        ? `<span class="ip-dotwrap ip-dotwrap--now" title="${esc(tip)}">${inner}</span>`
        : `<span class="ip-dotwrap" title="${esc(tip)}">${inner}</span>`;
      return wrap;
    });
    const joined = dots.map((d, i) => (i === 0 ? d : `<span class="ip-conn" aria-hidden="true"></span>` + d)).join("");
    const term = view.terminated ? `<span class="ip-term" title="该项目出现终止/废标公告（侧状态，不参与进程推进）" aria-hidden="true"></span>` : "";
    // 点条必须同时有文字（规格 §6 无障碍）：当前段 chip 写阶段名，不只靠颜色。
    const curLabel = view.currentSeg
      ? IP.STAGES.find((d) => d.key === view.currentSeg).label
      : "阶段未知";
    const labelHtml = o.hideLabel ? "" : `<span class="ip-chip${view.currentSeg ? " ip-chip--cur" : ""}">${esc(curLabel)}</span>`;
    return `<div class="ip-dots" role="img" aria-label="阶段进程：当前 ${esc(curLabel)}${view.terminated ? "，已终止" : ""}">${joined}${term}${labelHtml}</div>`;
  };

  /** 左栏项目聚合卡（规格 §4：项目名 2 行截断 / 采购人·地区·预算 / 点条 / 底部元信息）。 */
  IP.kcard = function kcard(p, opts) {
    const o = opts || {};
    const view = p.__view || IP.projectView(p);
    const manual = !!p.manual;
    const name = p.project_name || "(无项目名)";
    const org = p.org || "采购人缺失";
    const area = p.area || "地区缺失";
    const budget = p.budget || p.amount || "";
    const nodeCount = (p.nodes || []).length;
    const newest = p.last_date || "";
    const ago = IP.daysAgo(newest);
    const meta = manual
      ? "暂无公告 · 手动建档"
      : `${nodeCount} 条公告${newest ? " · 最新 " + (ago || fmtDateOrDash(newest)) : ""}`;
    const hit = (p.hit_words || []).slice(0, 2)
      .map((w) => `<span class="ip-chip ip-chip--hit">${esc(w)}</span>`).join("");
    return `<button class="ip-kcard" data-ip-key="${esc(p.project_key)}" aria-current="${o.selected ? "true" : "false"}">
      <div class="ip-kcard-head">
        <span class="ip-kname" title="${esc(name)}">${esc(name)}</span>
        ${manual ? '<span class="ip-chip ip-chip--manual">手动</span>' : ""}
      </div>
      <div class="ip-kmeta">${esc(org)} · ${esc(area)}${budget ? " · " + esc(budget) : ""}</div>
      ${IP.dots(view, { hideLabel: false })}
      <div class="ip-kfoot">${esc(meta)} ${hit}</div>
    </button>`;
  };

  function fmtDateOrDash(d) { return IP.fmtDate(d) || "日期缺失"; }
})();

/* ── 右栏：项目抬头 + 阶段导航 + 纵向六段进程轴（方案 A 焦点栏） ─────────────── */
(function () {
  const IP = window.__IP;
  const esc = IP.esc;

  const segByKey = (view, k) => view.segs.find((s) => s.def.key === k);

  /** 单条公告条目卡：日期 · 公告类型 chip · 标题 · 命中依据 · 原文链接（规格 §4）。 */
  IP.annRow = function annRow(n, segLabel) {
    const hit = String(n.stage_reason || "");
    const src = n.stage_source === "rule" ? "规则命中" : n.stage_source === "heuristic" ? "启发式兜底" : n.stage_source === "manual" ? "人工改判" : "阶段未知";
    return `<div class="ip-ann">
      <div class="ip-ann-title">${esc(n.title || "(无标题)")}</div>
      <div class="ip-ann-meta">
        <span>${esc(IP.fmtDate(n.date) || "日期缺失")}</span>
        <span class="ip-chip">${esc(segLabel)}</span>
        <span class="ip-chip${n.stage_source === "rule" ? "" : " ip-chip--warn"}">${esc(src)}</span>
        <span>来源：${esc(n.source_name || "—")}</span>
        <a class="ip-link" href="${esc(n.url || "#")}" target="_blank" rel="noopener">原文链接</a>
      </div>
      ${hit ? `<div class="ip-ann-hit">命中依据：${esc(hit)}</div>` : `<div class="ip-ann-hit">命中依据：未记录</div>`}
    </div>`;
  };

  /** 纵向进程轴：只画有公告的段 + 已跳过的段（跳过的段画成"跳过"，不画成 0 条）。 */
  IP.axis = function axis(p, view) {
    const FOLD_AT = 8;   // 单段超过 8 条折叠「展开其余 N 条」（规格 §5 极端项）
    const blocks = [];
    for (const s of view.segs) {
      if (!s.nodes.length) continue;
      const st = s.def.key === view.currentSeg ? "now" : (s.def.side ? "terminate" : "done");
      const foldHit = s.nodes.length > FOLD_AT;
      const shown = foldHit ? s.nodes.slice(0, FOLD_AT) : s.nodes;
      const rest = s.nodes.slice(FOLD_AT);
      blocks.push(`<section class="ip-seg" id="ip-seg-${esc(s.def.key)}" data-ceg-current="${st === "now" ? "true" : "false"}">
        <div class="ip-seg-head">
          <span class="ip-seg-node" data-st="${st}" aria-hidden="true"></span>
          <span class="ip-seg-title">${esc(s.def.label)}</span>
          <span class="ip-seg-count">${s.nodes.length} 条</span>
          ${s.def.side ? '<span class="ip-chip ip-chip--err">侧状态 · 不推进进程</span>' : ""}
          ${st === "now" ? '<span class="ip-chip ip-chip--cur">当前阶段</span>' : ""}
        </div>
        <div class="ip-seg-body">${shown.map((n) => IP.annRow(n, s.def.label)).join("")}
          ${foldHit ? `<div class="ip-ann" data-ip-fold="1" hidden>${rest.map((n) => IP.annRow(n, s.def.label)).join("")}</div>
          <button class="ip-btn--text ip-btn" data-ip-expand="${esc(s.def.key)}">展开其余 ${rest.length} 条</button>` : ""}
        </div>
      </section>`);
    }
    // 跳过段：显式写出来，避免「没发过公告」被读成「发了 0 条」（规格 §2 / §5）
    const skipBlocks = view.skipped.map((k) => {
      const def = IP.STAGES.find((d) => d.key === k);
      return `<section class="ip-seg" id="ip-seg-${esc(k)}" data-ceg-current="false">
        <div class="ip-seg-head">
          <span class="ip-seg-node" data-st="skip" aria-hidden="true"></span>
          <span class="ip-seg-title">${esc(def.label)}</span>
          <span class="ip-seg-count">此阶段无公告（已跳过）</span>
        </div>
      </section>`;
    }).join("");
    const unknown = view.unknown.length
      ? `<section class="ip-seg" id="ip-seg-unknown">
        <div class="ip-seg-head"><span class="ip-seg-node" data-st="skip" aria-hidden="true"></span>
          <span class="ip-seg-title">阶段未知</span><span class="ip-seg-count">${view.unknown.length} 条（判不出阶段，未计入进程）</span></div>
        <div class="ip-seg-body">${view.unknown.map((n) => IP.annRow(n, "阶段未知")).join("")}</div>
      </section>` : "";
    if (!blocks.length && !skipBlocks && !unknown) {
      return `<div class="ip-empty">该项目暂无公告。<br>引擎采集到该项目的第一条公告后，这里会出现进程轴。</div>`;
    }
    return `<div class="ip-axis">${blocks.join("")}${skipBlocks}${unknown}</div>`;
  };

  /** 阶段导航 chip：点击跳到该段锚点（无公告的段也能跳，落到跳过提示）。 */
  IP.navChips = function navChips(view) {
    return `<div class="ip-navchips" role="group" aria-label="阶段导航">${IP.STAGES.map((d) => {
      const seg = segByKey(view, d.key);
      const on = seg.nodes.length > 0;
      return `<button class="ip-navchip" data-ip-nav="${esc(d.key)}" aria-pressed="${d.key === view.currentSeg}">
        ${esc(d.label)}${on ? " · " + seg.nodes.length : ""}</button>`;
    }).join("")}</div>`;
  };

  /** 右侧抬头（项目名 / 采购人 / 地区 / 预算 / 聚合依据）。 */
  IP.headHtml = function headHtml(p, view) {
    const manual = !!p.manual;
    const name = p.project_name || "(无项目名)";
    const basis = manual
      ? "手动建档项目：无公告来源，阶段判定未启用"
      : `按「采购人 + 项目名归一化」聚合 ${(p.nodes || []).length} 条公告` +
        (p.skipped_stages ? ` · 跳段 ${p.skipped_stages}` : "");
    return `<div class="ip-head">
      <h2>${esc(name)}${manual ? ' <span class="ip-chip ip-chip--manual">手动</span>' : ""}${manual && p.tracked_project_id ? ` <button class="ip-chip ip-chip--tracked" data-ip-open-project="${esc(p.tracked_project_id)}" title="已转跟踪 · 点击打开跟踪详情">已转跟踪</button>` : ""}</h2>
      <div class="ip-head-meta">
        采购人：${esc(p.org || "缺失")} · 地区：${esc(p.area || "缺失")}${(p.budget || p.amount) ? " · 预算：" + esc(p.budget || p.amount) : ""}
      </div>
      <div class="ip-head-basis">${esc(basis)}</div>
      ${manual ? `<div class="ip-head-basis">录入：${esc(p.note || "（无备注）")}${p.budget ? " · 预算 " + esc(p.budget) : ""}</div>` : ""}
    </div>`;
  };
})();

/* ── 数据载入（只读既有命令，不新增后端接口） ────────────────────────────── */
(function () {
  const IP = window.__IP;

  IP.state = {
    loading: false,
    error: "",          // 非空 = 读失败，如实显示（不伪装成"没有新项目"）
    projects: null,     // null = 未加载；[] = 真的没有项目
    selected: "",       // 选中项目的 project_key
    selScroll: {},      // 各项目右栏滚动位置记忆（规格 §4 交互）
    stageFilter: "",    // 阶段筛选（六段 key；空 = 全部）
    sort: "",           // v3.5.20 排列口径："" 默认 / time 按时间 / pending 按未确认（用户「排队」按钮）
    page: 1,            // 分批 200 项目分页 20/页（规格 §5 极端项）
    flash: "",          // 底部工具条提示 {tone, text}
    // v3.5.2 · 线索区（原 app.js 旧「线索转待办」面板退役后并入本视图）
    leads: null,        // null = 未加载；[] = 真的没有线索
    leadsError: "",     // 非空 = 读失败，如实显示（不伪装成"没有线索"）
    leadsOpen: false,   // 折叠区展开态（默认收起：项目进程仍是主场，不破坏方案 A）
  };

  const LEAD_STATE_ZH = { discovered: "待确认", confirmed: "已确认", rejected: "已忽略", todoed: "已转待办" };
  IP.LEAD_STATE_ZH = LEAD_STATE_ZH;

  /** 读线索池。`intel_leads_get` 是既有命令（旧面板用的同一条），只读、不改数据层。
   *  读失败与「确实没有线索」严格分开措辞（同项目列表口径）。 */
  IP.loadLeads = async function loadLeads() {
    const st = IP.state;
    st.leadsError = "";
    try {
      const r = await window.__TAURI__.core.invoke("intel_leads_get");
      st.leads = (r && r.leads) || [];
    } catch (e) {
      st.leads = null;
      st.leadsError = String(e || "读取失败");
    }
    return st.leads;
  };

  /** 按线索键取当前状态。key 与项目键同口径（code:/fp:/body:），但**不是每个项目都有
   *  线索记录**（只有 Core 且带两级命中依据的公告才进池），所以取不到就是 null——
   *  调用方必须区分「没有线索记录」与「线索是待确认」。 */
  IP.leadOf = function leadOf(key) {
    const all = IP.state.leads || [];
    return all.find((l) => l.dedup_key === key) || null;
  };

  const PAGE_SIZE = 20;

  /** 读项目聚合列表。`intel_projects_get` 不传 stage 时返回全部；阶段筛选在前端做——
   *  原因：后端 Stage::parse_filter 只认它自己的 5 段码，喂不进规格的六段 key，
   *  传错会直接报错（"stage ..."），比前端筛一次更容易误判成"没有项目"。 */
  /** 列表排列口径（v3.5.20，2026-12-19 用户：「排队按钮没有任何作用，可以按时间和未手动确认
   *  方式调整项目排列顺序」）。三档：
   *   ""       —— 默认：沿用后端聚合序（不排序=稳定，手动建档卡也按既有次序排在后面）；
   *   "time"   —— 按时间：最新公告时间新→旧；没有时间的（手动建档）排最后，不让空值顶到前面；
   *   "pending"—— 按未确认：`pending_confirm_count`（阶段待确认条数）多的优先，
   *              同档再按时间新→旧——「要我人工看一眼的」排在前面。 */
  IP.sortList = function sortList(arr, mode) {
    const list = arr || [];
    if (!mode) return list;
    const byTime = (a, b) => String(b.latest_announcement_at || "").localeCompare(String(a.latest_announcement_at || ""));
    const out = list.slice();
    if (mode === "time") out.sort(byTime);
    else if (mode === "pending") {
      out.sort((a, b) => (b.pending_confirm_count || 0) - (a.pending_confirm_count || 0) || byTime(a, b));
    }
    return out;
  };

  IP.load = async function load() {
    const st = IP.state;
    st.loading = true;
    st.error = "";
    try {
      const r = await window.__TAURI__.core.invoke("intel_projects_get", { stage: "", limit: 0 });
      st.projects = (r && r.projects) || [];
    } catch (e) {
      st.projects = null;
      st.error = String(e || "读取失败");
    }
    // 手动档案并进列表（规格 A-6 口径 4：计入默认列表统计与计数，单独标「手动」chip）
    await IP.mergeManual();
    // 线索池同批加载：旧「线索转待办」面板退役后，线索区并进本视图，
    // 转待办入口的前置校验也要读它（读失败不阻塞项目列表，错误单独呈现）。
    await IP.loadLeads();
    st.loading = false;
    return st.projects;
  };

  /** 手动档案 → 与引擎项目同形的聚合对象，插到列表最前（最近建档在上）。 */
  IP.mergeManual = async function mergeManual() {
    const st = IP.state;
    const base = (st.projects || []).filter((p) => !p.manual);
    // v3.5.4 · A5：已转跟踪映射（manual_id → 跟踪项目 id）。读失败按「未转跟踪」呈现，
    // 不阻断列表（该命令只读本地库；失败时如实留空，不猜测已转）。
    let links = {};
    try {
      const t = window.__TAURI__ && window.__TAURI__.core;
      if (t && typeof t.invoke === "function") {
        const r = await t.invoke("manual_track_list", {});
        links = (r && r.links) || {};
      }
    } catch (_) { links = {}; }
    const man = (await IP.loadManual()).map((m) => ({
      project_key: m.project_key,
      manual_id: m.manual_id,       // 合并/忽略/重开的定位键（后端主路径）
      agg_key: m.agg_key,           // 疑似关联检测的公告侧匹配键
      project_name: m.project_name,
      org: m.org,
      area: m.area,
      budget: m.budget,
      note: m.note,
      // v3.5.4：需求①/⑤——档案里已有的两条来源字段，转跟踪带入 draft、详情展示要用
      lead_source: m.lead_source || "",
      expect_method: m.expect_method || "",
      tracked_project_id: links[m.manual_id] || "",   // A5：已转跟踪 → 跟踪项目 id
      dedup_layer: "manual",
      nodes: [],
      node_count: 0,
      first_date: "", last_date: "",
      manual: true,
      created_at: m.created_at,
    }));
    st.projects = [...man, ...base];
  };

  /** 选中项目（保持滚动位置记忆）。 */
  IP.select = function select(key) {
    const st = IP.state;
    st.selScroll[st.selected] = (document.querySelector(".ip-right") || {}).scrollTop || 0;
    st.selected = key;
    st.page = 1;
  };
})();

/* ── 主视图渲染（方案 A 主从双栏） ───────────────────────────────────────── */
(function () {
  const IP = window.__IP;
  const esc = IP.esc;
  const st = () => IP.state;

  function themed() {
    const dark = st().theme === "dark";
    return `<div class="ip-scope" data-ip-theme="${dark ? "dark" : "light"}">`;
  }

  /** 左栏工具行 + 卡列表（200 项目按 20/页分批，规格 §5 极端项）。 */
  function leftCol(projects) {
    const s = st();
    const total = projects.length;
    const pages = Math.max(1, Math.ceil(total / 20));
    const page = Math.min(s.page, pages);
    const shown = projects.slice((page - 1) * 20, page * 20);
    const manualCount = projects.filter((p) => p.manual).length;
    const cards = shown.length
      ? shown.map((p) => IP.kcard(p, { selected: p.project_key === s.selected })).join("")
      : `<div class="ip-empty" style="padding:24px">没有匹配的项目。</div>`;
    const pager = pages > 1
      ? `<div style="display:flex;gap:8px;justify-content:center;padding:8px 0;font-size:12px;color:var(--ip-text-muted)">
          <button class="ip-btn--secondary ip-btn" data-ip-page="${page - 1}" ${page <= 1 ? "disabled" : ""}>上一页</button>
          第 ${page} / ${pages} 页（共 ${total} 项）
          <button class="ip-btn--secondary ip-btn" data-ip-page="${page + 1}" ${page >= pages ? "disabled" : ""}>下一页</button>
        </div>` : "";
    return `<div class="ip-left">
      <div class="ip-left-tools">
        <b style="font-size:13px">项目 ${total}</b>
        <span style="font-size:12px;color:var(--ip-text-muted)">${manualCount ? `含手动 ${manualCount}` : "全部公告驱动"}</span>
        <span style="flex:1"></span>
        <select class="ip-btn--secondary ip-btn" id="ip-sort" aria-label="排队（排列顺序）"
                title="排队：按时间 / 按未确认调整项目排列"
                style="padding:5px 6px;font-size:12px">
          <option value=""${s.sort ? "" : " selected"}>排队：默认</option>
          <option value="time"${s.sort === "time" ? " selected" : ""}>排队：按时间</option>
          <option value="pending"${s.sort === "pending" ? " selected" : ""}>排队：按未确认</option>
        </select>
        <button class="ip-btn--secondary ip-btn" id="ip-excl" style="padding:6px 10px;font-size:12px" title="项目级排除列表（可恢复）">排除项</button>
        <button class="ip-btn--secondary ip-btn" id="ip-manual-new" style="padding:6px 10px;font-size:12px">＋ 手动建档</button>
      </div>
      <div class="ip-left-body">${cards}${pager}</div>
    </div>`;
  }

  /** 底部工具条：转跟踪（主）/ 标记无关（次）/ 导出该项目进程（文字）。
   * 2026-11-30 用户改版（决策卡拍板）：原「标记相关」改为「转跟踪」——点击后把项目
   *  条目标记为相关（沿用 data-ip-mark=core 链路），并把项目带入「跟踪」版块（原任务，
   *  data-view=project）建档显示；「标记无关」改为项目级消除（见 excluded 处理）。 */
  function toolbar(p, view) {
    const msg = st().flash;
    return `<div class="ip-toolbar">
      <button class="ip-btn" id="ip-to-todo">转待办</button>
      <button class="ip-btn--secondary ip-btn" data-ip-mark="core">转跟踪</button>
      <button class="ip-btn--secondary ip-btn" data-ip-mark="excluded">标记无关</button>
      <button class="ip-btn--text ip-btn" id="ip-export">导出该项目进程</button>
      <span class="ip-toolbar-msg" ${msg ? `data-tone="${msg.tone}"` : ""}>${esc(msg ? msg.text : "")}</span>
    </div>`;
  }

  /** 疑似关联提示条（规格 A-7：只画强命中——归一化键完全相等）。 */
  function hintBar(p) {
    const cands = IP.candidatesOf(p);
    if (!cands.length) return "";
    return `<div class="ip-hintbar">
      <span>检测到 ${cands.length} 条疑似关联公告，字段可能不一致</span>
      <button class="ip-btn--secondary ip-btn" data-ip-compare="${esc(cands[0].project_key)}" style="padding:5px 10px;font-size:12px">查看对照</button>
    </div>`;
  }

  /** 手动项目右栏：空态轴 + 录入摘要 + 等待公告说明（规格 A-7）。 */
  function manualAxis(p) {
    return `<div class="ip-axis">
      <div class="ip-empty">
        <div style="margin-bottom:10px;font-weight:600;color:var(--ip-text-primary)">暂无公告 · 手动建档</div>
        该项目尚未采集到任何公告，阶段判定未启用；六段全空心表示「还没有任何一段有过公告」，
        不是「每段 0 条」。引擎后续采集到公告并经你确认合并后，这里会接回公告驱动的阶段判定。
      </div>
    </div>`;
  }

  IP.render = function render() {
    const s = st();
    let inner;
    if (s.loading && !s.projects) {
      const sk = `<div class="ip-sk"><b></b><b></b><b></b></div>`;
      inner = `<div class="ip-wrap"><div class="ip-left"><div class="ip-left-body">${sk}${sk}${sk}</div></div><div class="ip-right">
        <div class="ip-sk"><b></b><b></b><b></b></div><div class="ip-sk"><b></b><b></b><b></b></div>
        <div class="ip-sk"><b></b><b></b><b></b></div></div></div>`;
    } else if (s.error) {
      // 错误与「确实无新增」严格分开措辞（规格 §5）
      inner = `<div class="ip-wrap"><div class="ip-right"><div class="ip-empty">
        <b style="color:var(--ip-error)">项目聚合数据读取失败</b><br>
        <span style="font-size:12px">${esc(s.error)}</span><br>
        这不是「没有新项目」——是本地库没能读出聚合结果，原因见上。
        <div style="margin-top:12px"><button class="ip-btn--secondary ip-btn" id="ip-reload">重试</button></div>
      </div></div></div>`;
    } else {
      const all = s.projects || [];
      // 阶段筛选：只保留「当前段 == 选中段」的项目（手动项目在筛选下仍显示，因为它没有阶段）
      const filtered = s.stageFilter
        ? all.filter((p) => p.manual || IP.projectView(p).currentSeg === s.stageFilter)
        : all;
      const list = IP.sortList(filtered, s.sort);
      let sel = list.find((p) => p.project_key === s.selected);
      if (!sel && list.length) { s.selected = list[0].project_key; sel = list[0]; }
      if (!sel) {
        inner = `<div class="ip-wrap">${leftCol(list)}<div class="ip-right"><div class="ip-empty">
          首次运行还没有聚合项目。引擎采集到公告后，同一采购人的同一项目会在这里聚成一张卡。
        </div></div></div>`;
      } else {
        const view = IP.projectView(sel);
        sel.__view = view;
        const axis = sel.manual ? manualAxis(sel) : IP.axis(sel, view);
        inner = `<div class="ip-wrap" data-ip-full="split">
          ${leftCol(list)}
          <div class="ip-right">
            ${IP.headHtml(sel, view)}
            ${hintBar(sel)}
            ${sel.manual ? "" : IP.navChips(view)}
            ${axis}
            ${toolbar(sel, view)}
          </div>
        </div>`;
      }
    }
    // v3.5.2：线索区挂在主从双栏下方（折叠区，默认收起）——旧「线索转待办」面板退役后的承接处。
    //  放在 .ip-wrap 之外：网格仍是 340px + 自适应两列，不因线索区被挤成三列（不破坏方案 A）。
    // v3.6.2：阶段筛选条由页面底部提升为**顶部通栏**——排在主从双栏之前、横跨整个版块，
    //  置顶吸附；原先夹在线索折叠区下方（滚到底才看得见），与「筛选决定看哪些项目」的用法不符。
    return themed() + filterBar() + inner + leadsSection() + `</div>`;
  };

  /** 顶部通栏：阶段筛选（全部 + 六段）+ 视图操作（切暗色 / 刷新）。 */
  function filterBar() {
    const s = st();
    return `<div class="ip-topbar" role="toolbar" aria-label="阶段筛选与视图操作">
      <span class="ip-topbar__label">阶段筛选</span>
      <div class="ip-topbar__chips" role="group" aria-label="阶段筛选">
        <button class="ip-navchip" data-ip-filter="" aria-pressed="${!s.stageFilter}">全部</button>
        ${IP.STAGES.map((d) => `<button class="ip-navchip" data-ip-filter="${esc(d.key)}" aria-pressed="${s.stageFilter === d.key}">${esc(d.short)}</button>`).join("")}
      </div>
      <span class="ip-topbar__spacer"></span>
      <button class="ip-navchip" id="ip-theme">${s.theme === "dark" ? "切浅色" : "切暗色"}</button>
      <button class="ip-navchip" id="ip-reload2">刷新</button>
    </div>`;
  };

  /* ── v3.5.2 · 线索区（旧「线索转待办」面板退役后并入本视图）──────────────────
   *  并法从轻：折叠区挂在方案 A 主从双栏**下方**，不塞主进程轴、不动 .ip-wrap 网格。
   *  承载旧面板的全部有价值能力：线索卡字段（标题/单位/地区/日期/金额/判重层/原文链接）、
   *  「确认 / 忽略 / 转待办」三动作、四态计数（待确认/已确认/已转待办/已忽略）。
   *
   *  **界面层不做去重隐藏**：线索池里同标题同日期的两条（数据层真重复）如实逐条渲染，
   *  渲染层不合并、不隐藏——去重是数据层的事，藏进界面代码等于把真实数据问题埋起来。
   *  —— 见 intel-projects.test.cjs 的线索区守卫断言。 */
  function leadCounts(leads) {
    const c = { discovered: 0, confirmed: 0, rejected: 0, todoed: 0 };
    leads.forEach((l) => { if (c[l.state] != null) c[l.state] += 1; });
    return c;
  }

  /** 单条线索卡：状态 chip + 四字段 + 判重层 + 原文链接 + 状态对应的动作。
   *  discovered → 「✓ 确认 / ✗ 忽略」；confirmed → 「→ 转待办 / ✗ 忽略」；
   *  todoed / rejected → 只显示状态（落地态/终态没有下一步动作）。 */
  function leadCard(l) {
    const zh = IP.LEAD_STATE_ZH[l.state] || l.state;
    const key = esc(l.dedup_key);
    const CHIP = { discovered: " ip-chip--warn", confirmed: " ip-chip--cur", todoed: " ip-chip--done", rejected: " ip-chip--hit" };
    const acts = l.state === "discovered"
      ? `<button class="ip-btn--secondary ip-btn" data-ip-lead-act="confirm" data-ip-lead-key="${key}">✓ 确认</button>
         <button class="ip-btn--text ip-btn" data-ip-lead-act="reject" data-ip-lead-key="${key}">✗ 忽略</button>`
      : l.state === "confirmed"
        ? `<button class="ip-btn" data-ip-lead-act="todo" data-ip-lead-key="${key}">→ 转待办</button>
           <button class="ip-btn--text ip-btn" data-ip-lead-act="reject" data-ip-lead-key="${key}">✗ 忽略</button>`
        : `<span class="ip-chip${CHIP[l.state] || ""}">${esc(zh)}</span>`;
    return `<div class="ip-lead" data-ip-lead="${key}">
      <div class="ip-lead-head">
        <span class="ip-lead-title">${esc(l.title)}</span>
        <span class="ip-chip${CHIP[l.state] || ""}">${esc(zh)}</span>
      </div>
      <div class="ip-lead-meta">${esc(l.org || "单位缺失")} · ${esc(l.area || "地区缺失")} · ${esc(l.date || "日期缺失")}${l.amount ? " · " + esc(l.amount) : ""}</div>
      <div class="ip-lead-meta">判重层：${esc(l.dedup_layer)}${l.needs_primary_confirm ? " · 辅源线索（须主源确认后才可派发）" : ""} · <a class="ip-link" href="${esc(l.url || "#")}" target="_blank" rel="noopener">原文链接</a></div>
      <div class="ip-lead-acts"><span class="ip-lead-state">状态：${esc(zh)}</span>${acts}</div>
    </div>`;
  }

  function leadsSection() {
    const s = st();
    const leads = s.leads || [];
    const c = leadCounts(leads);
    const open = !!s.leadsOpen;
    const head = `<button class="ip-leads-head" id="ip-leads-toggle" aria-expanded="${open}">
      <b>线索转待办</b>
      <span class="ip-leads-counts">待确认 ${c.discovered} · 已确认 ${c.confirmed} · 已转待办 ${c.todoed} · 已忽略 ${c.rejected}</span>
      <span style="flex:1"></span>
      <span class="ip-link">${open ? "收起" : "展开"}</span>
    </button>`;
    let body = "";
    if (open) {
      if (s.leadsError) {
        // 读失败与「确实没有线索」严格分开措辞（同项目列表口径，不伪装成空态）
        body = `<div class="ip-empty">
          <b style="color:var(--ip-error)">线索池读取失败</b><br>
          <span style="font-size:12px">${esc(s.leadsError)}</span><br>
          这不是「没有线索」——是本地库没能读出线索池。
          <div style="margin-top:12px"><button class="ip-btn--secondary ip-btn" data-ip-leads-retry="1">重试</button></div>
        </div>`;
      } else if (s.leads === null) {
        body = `<div class="ip-empty">线索池尚未加载。<button class="ip-btn--secondary ip-btn" data-ip-leads-retry="1" style="margin-left:8px">加载</button></div>`;
      } else {
        body = leads.length
          ? `<div class="ip-lead-list">${leads.map(leadCard).join("")}</div>`
          : `<div class="ip-empty">暂无线索——采集运行后按三层去重自动产生。</div>`;
      }
    }
    return `<section class="ip-leads" data-ip-leads-open="${open ? "true" : "false"}">
      ${head}${body}
    </section>`;
  }
  IP.leadsSection = leadsSection;

  /** 强命中候选（归一化键完全相等，口径：只画强命中）。排除已忽略与自身。 */
  IP.candidatesOf = function candidatesOf(p) {
    if (!p.manual) return [];
    const ignored = ignoredKeys();
    const key = IP.normKey(p.org, p.project_name);
    return (IP.state.projects || []).filter((q) => !q.manual
      && q.project_key !== p.project_key
      && !ignored.includes(q.project_key)
      && IP.normKey(q.org, q.project_name) === key);
  };

  function ignoredKeys() {
    try { return JSON.parse(window.localStorage.getItem("wb.intel.compareIgnored.v1") || "[]"); }
    catch (_) { return []; }
  }
  IP.ignoredKeys = ignoredKeys;
  IP.ignoreKey = function ignoreKey(k) {
    const arr = ignoredKeys().concat([k]);
    try { window.localStorage.setItem("wb.intel.compareIgnored.v1", JSON.stringify(arr)); } catch (_) { /* 存储不可用时本次会话内不再提示 */ }
    IP._sessionIgnored = (IP._sessionIgnored || []).concat([k]);
  };
})();

/* ── 轻量弹层：手动建档 / 转待办 / 并排对照（规格 A-1 / A-7，与转待办同一套视觉） ── */
(function () {
  const IP = window.__IP;
  const esc = IP.esc;

  IP.openModal = function openModal(html) {
    IP.closeModal();
    const mask = document.createElement("div");
    mask.className = "ip-modal-mask";
    mask.id = "ip-modal-mask";
    mask.innerHTML = `<div class="ip-modal" role="dialog" aria-modal="true">${html}</div>`;
    // v3.3.1 修复（弹窗全透明）：--ip-* 变量只定义在 .ip-scope 选择器下
    // （tokens.css L644 浅色 / L684 深色），挂到 document.body 会脱离 .ip-scope
    // 子树 → mask/modal/input/button 全部拿不到变量、背景变 rgba(0,0,0,0)。
    // 改挂当前 .ip-scope 容器内：mask 是 position:fixed 不受祖先布局影响，
    // 且自动继承 data-ip-theme 深浅切换（无 transform/filter 祖先，fixed 定位基准不变）。
    const host = document.querySelector(".ip-scope") || document.body;
    host.appendChild(mask);
    mask.addEventListener("click", (e) => { if (e.target === mask) IP.closeModal(); });
    document.addEventListener("keydown", IP._escHandler = (e) => { if (e.key === "Escape") IP.closeModal(); });
    const first = mask.querySelector("input, .ip-btn");
    if (first) first.focus();
    return mask;
  };

  IP.closeModal = function closeModal() {
    const m = document.getElementById("ip-modal-mask");
    if (m) m.remove();
    if (IP._escHandler) { document.removeEventListener("keydown", IP._escHandler); IP._escHandler = null; }
  };

  /** 手动建档面板（规格 A-7）：必填仅项目名 + 采购人；建档即查重，命中给两个出口。 */
  IP.manualPanel = function manualPanel() {
    return `<h3>手动建档</h3>
      <div class="ip-modal-sub">用于网上尚无痕迹、还没有任何公告的项目。必填两项：项目名 + 采购人；
        其余可后补。建档后该项目以「手动」标记出现在项目进程列表中。</div>
      <div class="ip-field"><span>项目名 <i class="ip-req" style="font-style:normal">*必填</i></span>
        <input class="ip-input" id="ip-m-name" maxlength="200" placeholder="如：某县植保无人机采购项目"></div>
      <div class="ip-field"><span>采购人 <i class="ip-req" style="font-style:normal">*必填</i></span>
        <input class="ip-input" id="ip-m-org" maxlength="120" placeholder="如：某县农业农村局"></div>
      <div class="ip-field"><span>地区（可选）</span><input class="ip-input" id="ip-m-area" maxlength="60"></div>
      <div class="ip-field"><span>预算（可选）</span><input class="ip-input" id="ip-m-budget" maxlength="60" placeholder="如：120 万元"></div>
      <div class="ip-field"><span>备注 / 线索来源（可选）</span><input class="ip-input" id="ip-m-note" maxlength="200"></div>
      <div id="ip-m-dup" hidden style="margin-top:8px"></div>
      <div id="ip-m-msg" style="font-size:12px;color:var(--ip-text-muted);margin-top:8px"></div>
      <div class="ip-modal-acts">
        <button class="ip-btn--text ip-btn" id="ip-m-cancel">取消</button>
        <button class="ip-btn" id="ip-m-save">建档</button>
      </div>`;
  };

  /** 转待办轻量确认面板（规格 A-1：不出第二个表单，只补三格）。
   *  v3.5.21：面板里先摆出「待办内容」，用户点生成前就知道这条待办会带哪些信息。 */
  IP.todoPanel = function todoPanel(p) {
    const lines = IP.todoPreviewLines(p || {});
    const preview = `<div class="ip-todo-preview"><b>待办内容（生成后原样写进这条待办）</b>
      <ul>${lines.map((l) => `<li>${esc(l)}</li>`).join("")}</ul></div>`;
    return `<h3>转待办</h3>
      <div class="ip-modal-sub">预填：项目名 + 当前阶段 + 公告原文，你只需补负责人 / 优先级 / 截止。</div>
      <div class="ip-field"><span>项目</span><input class="ip-input" value="${esc(p.project_name || "")}" readonly></div>
      ${preview}
      <div class="ip-field"><span>负责人（可空 = 未分配池）</span><input class="ip-input" id="ip-t-owner" placeholder="默认落未分配池"></div>
      <div class="ip-field"><span>优先级</span>
        <select class="ip-input" id="ip-t-pri"><option value="P0">P0 · 24h 催办</option><option value="P1" selected>P1 · 72h</option><option value="P2">P2 · 7d</option></select></div>
      <div class="ip-field"><span>截止（可空 = 持续类，不进临期/逾期规则）</span><input class="ip-input" id="ip-t-due" type="date"></div>
      <div id="ip-t-msg" style="font-size:12px;color:var(--ip-text-muted);margin-top:8px"></div>
      <div class="ip-modal-acts">
        <button class="ip-btn--text ip-btn" id="ip-t-cancel">取消</button>
        <button class="ip-btn" id="ip-t-go">生成待办</button>
      </div>`;
  };

  /** 待办内容预览（与后端 `CardSnapshot` 同口径；用户点生成前先看见会写进什么）。 */
  IP.todoPreviewLines = function todoPreviewLines(p) {
    const nodes = (p.nodes || []);
    const dash = (v) => (String(v || "").trim() ? String(v).trim() : "（公告未给）");
    const lines = [
      `项目：${dash(p.project_name)}`,
      `采购人：${dash(p.org)}`,
      `地区：${dash(p.area)}`,
      `预算：${dash(p.budget || p.amount)}`,
      `当前阶段：${dash(p.current_stage_label)}`,
      `最新公告：${dash(p.latest_announcement_at || p.last_date)}`,
    ];
    const hitw = (p.hit_words || []).filter(Boolean);
    if (hitw.length) lines.push(`命中词：${hitw.join("、")}`);
    lines.push(`公告 ${nodes.length} 条（逐条带原文链接）`);
    nodes.slice(0, 30).forEach((n) => {
      const d = String(n.date || "").trim() || "（日期缺）";
      const s = String(n.segment_label || n.stage_label || "").trim();
      lines.push(`　· ${d}${s ? " " + s : ""} · ${String(n.title || "").trim()}`);
    });
    if (!nodes.length) lines.push("（该项目暂无公告条目：待办里只带项目与阶段）");
    return lines;
  };

  /** 卡片快照（后端 `CardSnapshot` 的入参形态）：转待办与转跟踪共用。 */
  IP.todoCardOf = function todoCardOf(p, key) {
    const nodes = (p.nodes || []);
    const last = nodes.slice().sort((a, b) => String(b.date || "").localeCompare(String(a.date || "")))[0] || {};
    return {
      key: String(key || p.agg_key || p.project_key || "").trim(),
      title: String(p.project_name || "").trim(),
      org: String(p.org || p.buyer || "").trim(),
      area: String(p.area || "").trim(),
      budget: String(p.budget || p.amount || "").trim(),
      stage: String(p.current_stage_label || "").trim(),
      latest_date: String(p.latest_announcement_at || p.last_date || "").trim(),
      url: String(last.url || "").trim(),
      source: String(p.source_kind_label || "").trim(),
      hit_words: (p.hit_words || []).filter(Boolean),
      nodes: nodes.slice(0, 60).map((n) => ({
        title: String(n.title || "").trim(),
        date: String(n.date || "").trim(),
        stage: String(n.segment_label || n.stage_label || "").trim(),
        url: String(n.url || "").trim(),
        evidence: String(n.stage_reason || "").slice(0, 200),
      })),
    };
  };

  /** 并排对照视图（规格 A-7）：左手动档案 / 右公告聚合卡，字段差异高亮，二选一。 */
  IP.comparePanel = function comparePanel(manual, cand) {
    const fields = [
      ["项目名", manual.project_name, cand.project_name],
      ["采购人", manual.org, cand.org],
      ["地区", manual.area || "（未填）", cand.area || "（公告未给）"],
      ["预算", manual.budget || "（未填）", cand.budget || cand.amount || "（公告未给）"],
      ["公告数", "0（手动建档）", String((cand.nodes || []).length) + " 条"],
    ];
    const rows = fields.map(([k, l, r]) => {
      const same = String(l || "").trim() === String(r || "").trim();
      return { k, l, r, same };
    });
    const col = (side) => rows.map((r) => `<div class="ip-cmp-row" data-diff="${r.same ? "false" : "true"}">
        <span class="k">${esc(r.k)}</span><span class="v">${esc(r[side])}${r.same ? "" : " · 不一致"}</span></div>`).join("");
    const diffN = rows.filter((r) => !r.same).length;
    return `<h3>疑似关联公告 · 并排对照</h3>
      <div class="ip-modal-sub">左侧是你手动录入的档案，右侧是引擎聚合出的公告卡。
        共有 ${diffN} 个字段不一致（已高亮）。合并后采购人、项目名以公告为准，地区/预算等手动补充字段保留并标注「手动补充」。</div>
      <div class="ip-cmp">
        <div class="ip-cmp-col"><h4>手动档案</h4>${col("l")}</div>
        <div class="ip-cmp-col"><h4>公告聚合卡</h4>${col("r")}</div>
      </div>
      <div id="ip-c-msg" style="font-size:12px;color:var(--ip-text-muted);margin-top:10px"></div>
      <div class="ip-modal-acts">
        <button class="ip-btn--text ip-btn" id="ip-c-ignore">不是同一项目（忽略）</button>
        <button class="ip-btn" id="ip-c-merge">合并到该项目流程</button>
      </div>`;
  };
})();

/* ── 交互绑定（全部事件在渲染后重绑；节点级，不累积） ─────────────────────── */
(function () {
  const IP = window.__IP;
  const esc = IP.esc;
  const q = (s, r) => (r || document).querySelector(s);
  const qa = (s, r) => Array.from((r || document).querySelectorAll(s));

  /** 导出该项目进程：生成 CSV。
   *  ⚠ 本版没有新增后端写入命令（文件写盘通道属数据接线轨范围），因此导出走
   *  浏览器下载（WebView2 支持时直接落盘）；不支持时退化为复制到剪贴板并如实提示。 */
  function exportCsv(p, view) {
    const head = ["阶段", "日期", "标题", "判据来源", "命中依据", "来源站", "原文链接"];
    const rows = [];
    view.segs.forEach((s) => s.nodes.forEach((n) => rows.push([
      s.def.label, IP.fmtDate(n.date), n.title, n.stage_source, n.stage_reason, n.source_name, n.url,
    ])));
    view.unknown.forEach((n) => rows.push(["阶段未知", IP.fmtDate(n.date), n.title, n.stage_source, n.stage_reason, n.source_name, n.url]));
    const head5 = [["项目名", p.project_name], ["采购人", p.org], ["地区", p.area], ["预算", p.budget || p.amount || ""], ["手动建档", p.manual ? "是" : "否"]];
    const csv = head5.map((r) => r.map(q1).join(",")).join("\r\n") + "\r\n\r\n" + head.map(q1).join(",") + "\r\n" + rows.map((r) => r.map(q1).join(",")).join("\r\n");
    function q1(v) { const s = String(v ?? ""); return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; }
    return { csv, count: rows.length };
  }

  function setFlash(tone, text) {
    IP.state.flash = { tone, text };
    const el = q(".ip-toolbar-msg");
    if (el) { el.textContent = text; el.setAttribute("data-tone", tone); }
  }

  function rerender() {
    const main = q("#main");
    if (main && window.__ipRenderIntel) window.__ipRenderIntel("reflow");
  }

  /** 渲染后绑定：由 app.js 的 bindView() 在 intel 分支调用。 */
  IP.bind = function bind() {
    // 左栏选卡
    qa("[data-ip-key]").forEach((b) => b.addEventListener("click", () => {
      IP.select(b.dataset.ipKey);
      rerender();
      const right = q(".ip-right");
      if (right) right.scrollTop = IP.state.selScroll[b.dataset.ipKey] || 0;
    }));

    // 阶段导航 chip → 滚到该段
    qa("[data-ip-nav]").forEach((b) => b.addEventListener("click", () => {
      const el = q("#ip-seg-" + b.dataset.ipNav);
      if (el) el.scrollIntoView({ block: "nearest", behavior: "smooth" });
    }));

    // 分页
    qa("[data-ip-page]").forEach((b) => b.addEventListener("click", () => {
      const n = Number(b.dataset.ipPage);
      if (n > 0) { IP.state.page = n; rerender(); }
    }));

    // 阶段筛选
    qa("[data-ip-filter]").forEach((b) => b.addEventListener("click", () => {
      IP.state.stageFilter = b.dataset.ipFilter;
      IP.state.page = 1;
      rerender();
    }));

    // 展开折叠的段
    qa("[data-ip-expand]").forEach((b) => b.addEventListener("click", () => {
      const seg = q("#ip-seg-" + b.dataset.ipExpand);
      const fold = seg && q("[data-ip-fold]", seg);
      if (fold) { fold.hidden = !fold.hidden; b.textContent = fold.hidden ? "展开其余公告" : "收起"; }
    }));

    // 暗色 / 刷新
    q("#ip-theme")?.addEventListener("click", () => {
      IP.state.theme = IP.state.theme === "dark" ? "light" : "dark";
      rerender();
    });
    q("#ip-reload")?.addEventListener("click", reload);
    q("#ip-reload2")?.addEventListener("click", reload);

    async function reload() {
      await IP.load();
      rerender();
    }

    // ── 手动建档 ──
    q("#ip-manual-new")?.addEventListener("click", () => {
      IP.openModal(IP.manualPanel());
      const nameI = q("#ip-m-name"), orgI = q("#ip-m-org"), dup = q("#ip-m-dup");
      const check = () => {
        const name = nameI.value.trim(), org = orgI.value.trim();
        if (!name || !org) { dup.hidden = true; return; }
        const key = IP.normKey(org, name);
        const hit = (IP.state.projects || []).find((p) => IP.normKey(p.org, p.project_name) === key);
        if (!hit) { dup.hidden = true; return; }
        dup.hidden = false;
        dup.innerHTML = `<div class="ip-hintbar" style="margin:0">
          <span>已存在疑似同一项目：${esc(hit.project_name)}（${hit.manual ? "手动建档" : (hit.nodes || []).length + " 条公告"}）</span>
          <button class="ip-btn--secondary ip-btn" id="ip-dup-open" style="padding:4px 8px;font-size:12px">打开该聚合卡</button>
          <button class="ip-btn--text ip-btn" id="ip-dup-force" style="padding:4px 8px;font-size:12px">仍单独建档</button></div>`;
        q("#ip-dup-open", dup)?.addEventListener("click", () => {
          IP.select(hit.project_key); IP.closeModal(); rerender();
        });
        q("#ip-dup-force", dup)?.addEventListener("click", () => save(true));
      };
      nameI?.addEventListener("input", check);
      orgI?.addEventListener("input", check);
      q("#ip-m-cancel")?.addEventListener("click", IP.closeModal);

      async function save(force) {
        const name = nameI.value.trim(), org = orgI.value.trim();
        const msg = q("#ip-m-msg");
        if (!name || !org) { msg.textContent = "项目名与采购人均必填。"; msg.style.color = "var(--ip-error)"; return; }
        const key = IP.normKey(org, name);
        if (!force) {
          const hit = (IP.state.projects || []).find((p) => IP.normKey(p.org, p.project_name) === key);
          if (hit) { check(); msg.textContent = "命中已有项目，请先在上面二选一。"; msg.style.color = "var(--ip-warning)"; return; }
        }
        // 主路径：后端 manual_project_create（建档即查重、落库进引擎去重池，与 wbd CLI 同一实现）
        const t = window.__TAURI__ && window.__TAURI__.core;
        if (t && typeof t.invoke === "function") {
          try {
            const r = await t.invoke("manual_project_create", {
              // Tauri 2 运行时把后端 snake_case 参数名转为 camelCase 接收
              // （实测报错：missing required key projectName），与 add_item 的
              // planStartRaw 同一惯例；这里传 snake_case 会让后端永远收不到参数。
              projectName: name, buyer: org,
              area: q("#ip-m-area").value.trim() || null,
              budget: q("#ip-m-budget").value.trim() || null,
              note: q("#ip-m-note").value.trim() || null,
              force: !!force,
            });
            if (r && r.outcome === "created") {
              IP.select(r.agg_key); IP.closeModal(); IP.load().then(() => rerender()); return;
            }
            if (r && r.outcome === "duplicate") {
              // 「重复」（dup_kind=manual，同库同键）与「疑似关联」（dup_kind=announcement，公告侧聚合）分开出口
              msg.style.color = "var(--ip-warning)";
              const openHit = (aggKey, manualOnly) => {
                const cards = (IP.state.projects || []);
                const card = manualOnly
                  ? cards.find((p) => p.manual && p.agg_key === aggKey)
                  : cards.find((p) => !p.manual && p.agg_key === aggKey);
                if (!card) { msg.textContent = "命中的项目不在当前列表（可能被筛掉），请关闭后在列表里直接查找。"; return; }
                IP.select(card.project_key); IP.closeModal(); rerender();
              };
              const prompt = document.createElement("div");
              prompt.className = "ip-hintbar";
              prompt.style.margin = "0";
              prompt.innerHTML =
                `<span>${esc(r.prompt || "已存在疑似同一项目。")}</span>` +
                (r.manual_hit
                  ? `<button class="ip-btn ip-btn--secondary" data-dup="open" style="padding:4px 8px;font-size:12px">打开已有档案</button>`
                  : `<button class="ip-btn ip-btn--secondary" data-dup="open" style="padding:4px 8px;font-size:12px">打开疑似关联项目</button>`) +
                `<button class="ip-btn ip-btn--text" data-dup="force" style="padding:4px 8px;font-size:12px">仍单独建档</button>`;
              msg.textContent = "";
              msg.appendChild(prompt);
              const hitKey = r.manual_hit ? r.manual_hit.agg_key : r.agg_key;
              prompt.querySelector('[data-dup="open"]')?.addEventListener("click", () => openHit(hitKey, !!r.manual_hit));
              prompt.querySelector('[data-dup="force"]')?.addEventListener("click", () => save(true));
              return;
            }
            msg.textContent = "建档返回未知结果，未保存。"; msg.style.color = "var(--ip-error)"; return;
          } catch (e) {
            const es = String(e || "");
            if (!/not\s*found|unknown\s+command|unhandled\s+command|invalid\s+command/i.test(es)) {
              // 命令存在但被后端拒绝（必填校验等）——如实展示，不静默降级
              msg.textContent = "建档被拒：" + e; msg.style.color = "var(--ip-error)"; return;
            }
            // 命令不存在（老后端）：降级 localStorage 路径（下方）
          }
        }
        const rec = {
          project_key: (force ? "manual:x:" : "manual:") + key + ":" + Date.now(),
          project_name: name, org,
          area: q("#ip-m-area").value.trim(),
          budget: q("#ip-m-budget").value.trim(),
          note: q("#ip-m-note").value.trim(),
          created_at: new Date().toISOString().slice(0, 10),
        };
        const arr = IP.loadManualLS().concat([rec]);
        if (!IP.saveManual(arr)) { msg.textContent = "本地存储不可用，建档未保存（未静默成功）。"; msg.style.color = "var(--ip-error)"; return; }
        IP.select(rec.project_key);
        IP.closeModal();
        IP.load().then(() => rerender());
      }
      q("#ip-m-save")?.addEventListener("click", () => save(false));
    });

    // ── 底部工具条：转待办 / 标记相关·无关 / 导出 ──
    const sel = (IP.state.projects || []).find((p) => p.project_key === IP.state.selected);

    /* ── 转待办入口前置校验（v3.5.2 · 范围 5）───────────────────────────────
     *  后端的 `generate_todo` 在「待确认 / 已忽略 / 辅源未主源确认」三种情形一律拒单，
     *  但那是**填完整张表单点生成**之后才报错——用户白填一场（截图 2：五河县那条待确认，
     *  填完负责人/优先级/截止才被拦「未经用户确认，不进待办」）。
     *  这里在**打开弹窗之前**就先把不可能派发的情形判定清楚：
     *    ① 无线索行（项目未进线索池）→ **不拦**，改走卡片直转（v3.5.21）
     *    ② 已忽略（终态）→ 直接拦
     *    ③ 辅源须主源确认 → 开弹窗但只给说明，不给「生成待办」
     *    ④ 待确认 → 开弹窗，但先引导确认（一键确认后自动回到可派发表单）
     *  只有 ⑤「已确认 / 已转待办」才真正把表单打开给用户填。 */
    function todoGuard(key) {
      const lead = IP.leadOf(key);
      /* v3.5.21（用户 2026-12-19「这条信息需要转待办」）：**未进线索池不再等于不能转**。
       * 旧逻辑在这里硬拦——`generate_todo` 把「无线索行」映射成 NotConfirmed，所以非核心命中
       * （无两段证据）的项目永远派不出待办。现在改成「卡片直转」：用户点这一下就是确认动作，
       * 走后端 `todo_from_project`（把卡片本身写成线索行 + 待办行），内容带上项目与公告原文。
       * 只有真正被忽略的线索（终态）仍然拦——那是用户已经明确废弃的项目。 */
      if (!lead) {
        return {
          banner: `<div class="ip-hintbar" data-ip-todo-guard="card" style="margin:0 0 10px">
            <span>该项目未进线索池（非核心命中或无两段证据）——将按「卡片直转」生成待办，待办内容会带上项目、采购人、阶段与公告原文。</span></div>`,
          viaCard: true,
        };
      }
      if (lead.state === "rejected") {
        setFlash("err", "该线索已被忽略（终态），不再生成待办。需要的话请在数据层重采后再试。");
        return { blocked: true };
      }
      if (lead.needs_primary_confirm) {
        return {
          banner: `<div class="ip-hintbar" data-ip-todo-guard="aux" style="margin:0 0 10px">
            <span>该线索来自辅源（聚合站）：须先由主源落地确认，不单独派发待办。</span></div>`,
          disableGo: true,
        };
      }
      if (lead.state === "discovered") {
        return {
          banner: `<div class="ip-hintbar" data-ip-todo-guard="discovered" style="margin:0 0 10px">
            <span>线索状态为「待确认」——未经确认不进待办。请先点右侧「确认」再填表单。</span>
            <button class="ip-btn ip-btn--secondary" id="ip-t-confirm-first" style="padding:4px 10px;font-size:12px">确认该线索</button></div>`,
          disableGo: true,
        };
      }
      return {};
    }

    /** 唯一转待办入口：工具条「转待办」与线索卡「→ 转待办」都走这里。 */
    function openTodoFor(key, project) {
      if (!key) return;
      if (project && project.manual) {
        setFlash("err", "手动建档项目没有公告来源，转待办需先合并公告（对照合并后可用）。");
        return;
      }
      const g = todoGuard(key);
      if (g.blocked) return;
      const mask = IP.openModal(IP.todoPanel(project || { project_name: "" }));
      if (g.banner) {
        const sub = mask.querySelector(".ip-modal-sub");
        if (sub) sub.insertAdjacentHTML("afterend", g.banner);
        // 前置校验没通过时「生成待办」不可点：不给「填完才报错」留任何路径。
        const go = mask.querySelector("#ip-t-go");
        if (go && g.disableGo) { go.disabled = true; go.setAttribute("aria-disabled", "true"); }
      }
      q("#ip-t-cancel")?.addEventListener("click", IP.closeModal);
      q("#ip-t-confirm-first")?.addEventListener("click", async () => {
        try {
          await window.__TAURI__.core.invoke("intel_lead_act", { action: "confirm", key });
          await IP.loadLeads();
          IP.closeModal();
          setFlash("ok", "已确认该线索——请再填负责人 / 优先级 / 截止后生成待办");
          rerender();
          openTodoFor(key, project);   // 回到可派发表单（此时状态已是已确认）
        } catch (e) { setFlash("err", "确认失败：" + e); }
      });
      q("#ip-t-go")?.addEventListener("click", async () => {
        const msg = q("#ip-t-msg");
        const nodes = (project && project.nodes) || [];
        if (!nodes.length) { msg.textContent = "该项目没有公告节点，无法生成待办。"; msg.style.color = "var(--ip-error)"; return; }
        // 二次校验（防状态在弹窗开着时被别处改回）：仍然拦在提交前，不让后端那条错误成为第一条反馈。
        const recheck = todoGuard(key);
        if (recheck.blocked) { IP.closeModal(); return; }
        if (recheck.disableGo) { msg.textContent = "线索状态未满足派发条件，请先完成后置步骤（见上方提示）。"; msg.style.color = "var(--ip-warning)"; return; }
        // 走既有线索通道：intel_lead_act（key 必须是线索 dedup_key）。项目键与线索键同口径
        // （`code:` / `fp:` / `body:` 前缀，见 intel_store 注释），因此直接用 project_key。
        msg.textContent = "正在生成…";
        // 先把输入读出来：弹层一关输入框就没了，事后再 query 只会拿到 null。
        const ownerRaw = q("#ip-t-owner").value.trim();
        const pri = q("#ip-t-pri").value;
        const due = q("#ip-t-due").value;
        // v3.5.21：未进线索池的项目走「卡片直转」——键取聚合键（`k:采购人|项目名`），
        // 否则同一项目换个引擎键会再派出一条待办。卡片内容作为 `card` 一起交给后端落库。
        const viaCard = !IP.leadOf(key);
        const cardKey = String((project && (project.agg_key || project.project_key)) || key || "").trim();
        const card = viaCard ? IP.todoCardOf(project || {}, cardKey) : null;
        try {
          const r = await window.__TAURI__.core.invoke("intel_lead_act", {
            action: "todo", key: viaCard ? cardKey : key, owner: ownerRaw || null,
            due: due || null, priority: pri || null, card,
          });
          IP.closeModal();
          const tid = r && r.todo && r.todo.todo_id ? "：" + r.todo.todo_id : "";
          const how = viaCard || (r && r.via === "card") ? "（卡片直转，内容含项目与公告原文）" : "";
          setFlash("ok", `已生成待办${tid}${how}（优先级 ${pri}，负责人 ${ownerRaw || "未分配池"}${due ? "，截止 " + due : "，无截止"}）`);
          // 状态已变为「已转待办」：刷新线索池，让折叠区计数与卡片状态同步（不留旧态）
          IP.loadLeads().then(() => rerender());
        } catch (e) {
          msg.textContent = "生成失败：" + e;
          msg.style.color = "var(--ip-error)";
        }
      });
    }

    q("#ip-to-todo")?.addEventListener("click", () => {
      if (!sel) return;
      openTodoFor(sel.project_key, sel);
    });

    // v3.5.4 · A5：情报侧「已转跟踪」chip → 直接打开该项目详情抽屉（不切页签也能看）
    qa("[data-ip-open-project]").forEach((b) => b.addEventListener("click", (e) => {
      e.stopPropagation();
      const id = b.dataset.ipOpenProject;
      if (!id) return;
      const PV = window.__PV;
      if (PV && typeof PV.openProjectById === "function") PV.openProjectById(id);
      else setFlash("err", "跟踪版块未加载，无法打开详情");
    }));
    // v3.5.4 · A6：项目级排除面板（列表 + 恢复入口）
    q("#ip-excl")?.addEventListener("click", () => { if (IP.openExclusionPanel) IP.openExclusionPanel(); });
    // v3.5.20：排队切换——改口径后回到第 1 页再重渲染（否则停在第 3 页会看起来「点了没反应」）
    q("#ip-sort")?.addEventListener("change", (e) => {
      IP.state.sort = e.target.value || "";
      IP.state.page = 1;
      rerender();
    });

    /* ── 线索区绑定（v3.5.2）：折叠开关 / 确认·忽略·转待办 / 重试 ──────────────
     *  这是旧「线索转待办」面板（app.js viewLeads）退役后的唯一下落：
     *  动作一律走既有 `intel_lead_act`（数据层与命令口径不动，范围 4）。 */
    q("#ip-leads-toggle")?.addEventListener("click", () => {
      IP.state.leadsOpen = !IP.state.leadsOpen;
      rerender();
    });
    qa("[data-ip-leads-retry]").forEach((b) => b.addEventListener("click", async () => {
      await IP.loadLeads();
      rerender();
    }));
    qa("[data-ip-lead-act]").forEach((b) => b.addEventListener("click", async () => {
      const key = b.dataset.ipLeadKey;
      const act = b.dataset.ipLeadAct;
      if (!key) return;
      if (act === "todo") {
        // 线索卡转待办：与工具条同一个入口，同样走前置校验（待确认先引导确认）
        const proj = (IP.state.projects || []).find((p) => p.project_key === key) || null;
        openTodoFor(key, proj);
        return;
      }
      b.disabled = true;
      try {
        await window.__TAURI__.core.invoke("intel_lead_act", { action: act, key });
        await IP.loadLeads();
        setFlash("ok", act === "confirm" ? "已确认该线索（可转待办）" : "已忽略该线索（终态，不再出现在待办）");
        rerender();
      } catch (e) {
        b.disabled = false;
        setFlash("err", (act === "confirm" ? "确认失败：" : "忽略失败：") + e);
      }
    }));

    qa("[data-ip-mark]").forEach((b) => b.addEventListener("click", async () => {
      if (!sel) return;
      // ── v3.5.4：手动建档项目没有公告节点，条目级 intel_set_verdict 用不了
      //    （它要 IP.itemKeyOf(n)，nodes 为空）。改为项目级两条通道：
      //    转跟踪 → project_create_from_manual（档案字段带入 + 自动「手动建档」里程碑）；
      //    标记无关 → project_exclusion_record（写审计、可恢复）。
      if (sel.manual) {
        const verdict = b.dataset.ipMark;
        if (verdict === "core") {
          // v3.5.5：**不再凭 `sel.tracked_project_id` 早返回**。v3.5.4 的
          // 「建档 + 写里程碑」是两条独立语句，写库失败会留下「项目在、河流没
          // 记录」的半截状态，而早返回让这个状态永远补不回来（用户实测：点转
          // 跟踪后河流零记录）。现在一律走后端：幂等命中时后端先核对「手动建档」
          // 里程碑是否真的在，缺了就补写，并把 backfilled 如实带回。
          b.disabled = true;
          try {
            const r = await window.__TAURI__.core.invoke("project_create_from_manual", {
              // 财年显式取自界面同一来源（app.js 的 YEAR），避免壳层兜底与列表口径
              // 不一致——v3.5.4 用自然年兜底，建出的项目 fiscal_year=2026 而跟踪页
              // 按 2027 查询，项目在库里却永远不显示。
              year: (typeof YEAR === "number" ? YEAR : null),
              input: {
                manualId: sel.manual_id,
                projectName: sel.project_name || "",
                buyer: sel.org || "",
                area: sel.area || null,
                budget: sel.budget || null,
                note: sel.note || null,
                leadSource: sel.lead_source || null,
                expectMethod: sel.expect_method || null,
              },
            });
            sel.tracked_project_id = (r && r.project && r.project.id) || "";
            const nm = `「${sel.project_name || "该项目"}」`;
            if (r && r.already_tracked) {
              if (r.backfilled) {
                setFlash("ok", `${nm}此前已建档，本次补记了缺失的「手动建档」里程碑（已进河流）`);
              } else {
                setFlash("ok", `${nm}此前已建档，河流里已有建档里程碑，无需重复写入`);
              }
            } else if (r && r.note) {
              setFlash("ok", `已转跟踪：建档${nm}（阶段筹备中 · 财年 ${r.fiscal_year}），并自动记录一条「手动建档」里程碑`);
            } else {
              // 建档成功但里程碑没写进去：不谎报「已记录」，把事实摆出来。
              setFlash("err", `已建档${nm}，但「手动建档」里程碑未能写入河流（可到跟踪页对该项目手动补一条记录）`);
            }
            // 让跟踪页下次进入时重拉项目与河流：v3.5.4 只在首载 load()，
            // 转完跟踪再切过去看到的仍是旧空态（用户感知就是「河流没更新」）。
            if (window.__PV && typeof window.__PV.markDirty === "function") window.__PV.markDirty();
            rerender();
          } catch (e) {
            b.disabled = false;
            setFlash("err", `转跟踪失败：${e}`);
          }
          return;
        }
        // 标记无关：项目级排除。原因必填（审计要素），取消 = 不执行。
        let reason = null;
        try {
          reason = window.prompt ? window.prompt(`把「${sel.project_name || "该项目"}」标记为无关，请填原因（写入审计，可恢复）：`, "手动建档项目，暂不跟踪") : null;
        } catch (_) { reason = null; }
        if (reason === null) return;
        if (!String(reason).trim()) { setFlash("err", "标记无关需要填写原因（审计留痕）"); return; }
        b.disabled = true;
        try {
          await window.__TAURI__.core.invoke("project_exclusion_record", {
            projectKey: sel.manual_id, sourceType: "manual", reason: String(reason).trim(),
          });
          sel.tracked_project_id = "";
          IP.state.selected = "";
          await IP.load();
          setFlash("ok", `已标记无关并从列表移除：${sel.project_name || "该项目"}（可在「排除项」里恢复）`);
          rerender();
        } catch (e) {
          b.disabled = false;
          setFlash("err", `标记无关失败：${e}`);
        }
        return;
      }
      const nodes = (sel.nodes || []);
      if (!nodes.length) { setFlash("err", "该项目没有公告条目可标记。"); return; }
      const verdict = b.dataset.ipMark;
      let ok = 0, fail = 0;
      // v3.5.19（2026-12-19 用户：「标记无关后，这条从显示里直接移除，不再显示，
      // 二次抓取到也不再显示」）：标记无关不能只写判定位——三件事必须一起做完，
      // 少做一件用户看到的就是「点了没反应 / 过两天又回来了」：
      //   ① 逐条判定（既有条目级链路，留痕）；
      //   ② 卡片级登记：把**卡片聚合键**和该卡名下**全部公告 URL**（含转载副本）一起落库。
      //      聚合键挡「同项目后续新公告重新长出来这张卡」，URL 挡「同一公告换了引擎键
      //      （采购人缺失↔回填、项目名归一差异）后重抓复活」；
      //   ③ 立刻重载 + 重渲染并清空选中：不等用户手动点「刷新」，卡当轮就从列表消失。
      if (verdict === "excluded") {
        b.disabled = true;
        const urls = [];
        const pushUrl = (u) => { const t = String(u || "").trim(); if (t && !urls.includes(t)) urls.push(t); };
        for (const n of nodes) {
          pushUrl(n.url);
          for (const a of (n.alias_urls || [])) pushUrl(a);
        }
        for (const n of nodes) {
          try { await window.__TAURI__.core.invoke("intel_set_verdict", { key: IP.itemKeyOf(n), verdict }); ok++; }
          catch (_) { fail++; }
        }
        // 卡片身份必须用**聚合键**（`k:采购人|项目名`）：`project_key` 只是第一个引擎键的
        // 别名（见 lib.rs card_with_ui_aliases），换了引擎键（采购人缺失↔回填）就复活。
        const cardKey = String(sel.agg_key || sel.project_key || "").trim();
        if (!cardKey) {
          b.disabled = false;
          setFlash("err", "标记无关失败：这张卡没有可登记的项目键（界面数据异常），请刷新后重试");
          return;
        }
        try {
          // 卡片级登记（写审计、可恢复）：键 + 公告 URL 两层一起交后端。
          await window.__TAURI__.core.invoke("project_exclusion_record", {
            projectKey: cardKey,
            sourceType: "announcement",
            reason: `标记无关（卡片级 · ${nodes.length} 条公告）`,
            urls,
          });
        } catch (e) {
          // 登记失败也如实说：判定位已写成，但「不再显示」这一半没落地。
          b.disabled = false;
          setFlash("err", `标记无关登记失败：${e}（条目判定已写入 ${ok} 条，本次不会从列表移除）`);
          return;
        }
        IP.state.selected = "";
        await IP.load();
        setFlash("ok", `已标记无关并从列表移除，以后再次采集到也不会显示（可在「排除项」恢复）`);
        rerender();
        return;
      }
      for (const n of nodes) {
        try { await window.__TAURI__.core.invoke("intel_set_verdict", { key: IP.itemKeyOf(n), verdict }); ok++; }
        catch (_) { fail++; }
      }
      // 2026-11-30 改版：verdict=core 的按钮文案已改为「转跟踪」——标记相关成功后，
      // 再把项目带入「跟踪」版块（data-view=project）建档显示（决策卡拍板）。
      /* v3.5.21（用户 2026-12-19「转跟踪也不能正常新建，一并解决」）：有两处必须改。
       *  ① 建档不能再拿**自然年**兜底：`new Date().getFullYear()` 是 2026，而跟踪页按界面财年
       *    （`YEAR`，2027）查询——项目建出来却查不到，看起来就是「没建成」。统一用 `YEAR`。
       *  ② 建档不能再被 `ok > 0` 挡住：标记成功数取决于「节点是否还在当前招标快照里」，
       *    快照滚动后必然是 0，于是永远建不了档。逐条标记仍按尽力而为跑，建档单独走
       *    `project_create_from_card`——它自带幂等（同卡片再点一次只会补里程碑、不重复建档），
       *    并且会把旧版建在错财年的同名项目认领回来而不是另建一条。 */
      if (verdict === "core") {
        const cardKey = String(sel.agg_key || sel.project_key || "").trim();
        const card = IP.todoCardOf(sel, cardKey);
        try {
          const r = await window.__TAURI__.core.invoke("project_create_from_card", {
            card,
            year: Number(YEAR) || null,
            actor: null,
          });
          const pid = r && r.project && r.project.id ? "（编号 " + r.project.id.slice(0, 8) + "）" : "";
          const msgs = [];
          if (ok) msgs.push(`已标记相关 ${ok} 条`);
          if (r && r.already_tracked) msgs.push(`该项目已在跟踪里，已补齐里程碑${r.backfilled ? "与财年" : ""}`);
          else msgs.push(`已在「跟踪」版块建档「${sel.project_name}」${pid}（财年 ${r.fiscal_year}）`);
          if (r && r.fiscal_year_realigned) msgs.push(`原错财年的记录已改到 ${r.fiscal_year}`);
          setFlash("ok", `转跟踪：${msgs.join("；")}`);
          if (window.__PV && typeof window.__PV.markDirty === "function") window.__PV.markDirty();
        } catch (e) {
          const s = String(e && e.message ? e.message : e);
          // 已忽略（终态）与缺字段属于「用户可理解」的拒单，单独给话；其余按真实失败报。
          if (s.includes("已忽略")) setFlash("err", `转跟踪失败：${s}`);
          else if (s.includes("必填") || s.includes("空")) setFlash("err", `转跟踪失败：${s}`);
          else setFlash("err", `转跟踪失败：${s}${ok ? `（已标记相关 ${ok} 条）` : ""}`);
        }
        return;
      }
      // v3.5.19：excluded 已在上面提前返回，走到这里的只剩「转跟踪」（core）。
      setFlash(fail ? "err" : "ok",
        `转跟踪：成功 ${ok} 条${fail ? `，失败 ${fail} 条（条目不在当前招标快照，需先刷新采集）` : ""}`);
    }));

    q("#ip-export")?.addEventListener("click", () => {
      if (!sel) return;
      const { csv, count } = exportCsv(sel, sel.__view || IP.projectView(sel));
      const name = (sel.project_name || "项目").replace(/[\\/:*?"<>|]/g, "_") + "-进程.csv";
      try {
        const blob = new Blob(["\uFEFF" + csv], { type: "text/csv;charset=utf-8" });
        const a = document.createElement("a");
        a.href = URL.createObjectURL(blob); a.download = name;
        document.body.appendChild(a); a.click(); a.remove();
        setTimeout(() => URL.revokeObjectURL(a.href), 2000);
        setFlash("ok", `已导出 ${count} 条公告（CSV：${name}）；若浏览器未落盘，请用下方「复制到剪贴板」`);
      } catch (_) { copyFallback(); }
      function copyFallback() {
        navigator.clipboard.writeText(csv).then(
          () => setFlash("ok", `已复制 ${count} 条公告的 CSV 到剪贴板`),
          () => setFlash("err", "导出失败：当前环境既不能下载也不能访问剪贴板"),
        );
      }
    });

    // ── 并排对照（疑似关联） ──
    qa("[data-ip-compare]").forEach((b) => b.addEventListener("click", () => {
      const manual = sel;
      const cand = (IP.state.projects || []).find((p) => p.project_key === b.dataset.ipCompare);
      if (!manual || !cand) return;
      IP.openModal(IP.comparePanel(manual, cand));
      q("#ip-c-ignore")?.addEventListener("click", async () => {
        // 主路径：后端 ignore_link（写审计、置 ignored，同一对不再提示）
        const t = window.__TAURI__ && window.__TAURI__.core;
        if (t && typeof t.invoke === "function" && manual.manual_id && cand.agg_key) {
          try {
            await t.invoke("manual_project_ignore", {
              // 参数名走 Tauri 2 camelCase 惯例（同 manual_project_create 修复）
              manualId: manual.manual_id,
              targetProject: cand.agg_key,
              actor: "ui",
            });
            IP.closeModal(); IP.load().then(() => rerender());
            return;
          } catch (e) {
            if (!/not\s*found|unknown\s+command|unhandled\s+command/i.test(String(e || ""))) {
              setFlash("err", "忽略失败：" + e); return;   // 命令在但被拒：如实展示，不静默降级
            }
          }
        }
        IP.ignoreKey(cand.project_key);   // 降级兜底（老后端 / 无 manual_id）
        IP.closeModal(); rerender();
      });
      q("#ip-c-merge")?.addEventListener("click", async () => {
        // 合并方向按规格 A-7：采购人/项目名以公告为准，手动补充字段保留并标注。
        const t = window.__TAURI__ && window.__TAURI__.core;
        if (t && typeof t.invoke === "function" && manual.manual_id && cand.agg_key) {
          try {
            await t.invoke("manual_project_merge", {
              // 参数名走 Tauri 2 camelCase 惯例（同 manual_project_create 修复）
              manualId: manual.manual_id,
              targetProject: cand.agg_key,   // 公告聚合键（target 语义见 intel_manual::merge_into_announcement）
              name: cand.project_name,
              buyer: cand.org,
              actor: "ui",
            });
            IP.select(cand.project_key);
            IP.closeModal();
            IP.load().then(() => rerender());
            return;
          } catch (e) {
            if (!/not\s*found|unknown\s+command|unhandled\s+command/i.test(String(e || ""))) {
              setFlash("err", "合并失败：" + e); return;   // 命令在但被拒：如实展示，不静默降级
            }
          }
        }
        // 降级兜底（老后端 / 无 manual_id）：localStorage 旧路径
        const arr = IP.loadManualLS().filter((m) => m.project_key !== manual.project_key);
        arr.push({
          project_key: cand.project_key,
          project_name: cand.project_name, org: cand.org,
          area: manual.area, budget: manual.budget, note: manual.note,
          manual_note: "手动补充", merged_at: new Date().toISOString().slice(0, 10),
          manual: true,
        });
        IP.saveManual(arr);
        IP.select(cand.project_key);
        IP.closeModal();
        IP.load().then(() => rerender());
      });
    }));

  };
})();

/* ── v3.5.4 · 项目级排除面板（A6）：可查 + 可恢复 ────────────────────────
 *  存储侧判别位是 project_exclusion.source_type（'manual' | 'announcement'），
 *  不以「无目标键」当哨兵值；审计列 actor / created_at / reason / restore_* 全部落库。
 *  本面板只读列表 + 恢复，不提供删除（审计行不删，只置恢复位）。 */
(function () {
  const IP = window.__IP;
  const esc = IP.esc;
  const SRC_ZH = { manual: "手动建档", announcement: "公告聚合" };
  const qall = (s) => Array.from(document.querySelectorAll(s));

  function rowHtml(x) {
    const active = !x.restored_at;
    const restorable = active
      ? `<button class="ip-btn--secondary ip-btn" data-excl-restore="${esc(x.project_key)}" style="padding:4px 8px;font-size:12px">恢复</button>`
      : `<span style="font-size:12px;color:var(--ip-text-muted)">已于 ${esc(String(x.restored_at).slice(0, 10))} 恢复</span>`;
    return `<tr style="border-top:1px solid var(--ip-border,#e5e7eb)">
      <td style="padding:6px 8px;font-size:12px">${active ? "生效中" : "已恢复"}</td>
      <td style="padding:6px 8px;font-size:12px">${esc(SRC_ZH[x.source_type] || x.source_type)}</td>
      <td style="padding:6px 8px;font-size:12px;word-break:break-all">${esc(x.project_key)}</td>
      <td style="padding:6px 8px;font-size:12px">${esc(x.reason)}</td>
      <td style="padding:6px 8px;font-size:12px">${esc(x.actor)}<br><span style="color:var(--ip-text-muted)">${esc(String(x.created_at).slice(0, 19).replace("T", " "))}</span></td>
      <td style="padding:6px 8px;font-size:12px">${restorable}</td>
    </tr>`;
  }

  IP.openExclusionPanel = async function openExclusionPanel() {
    IP.openModal(`<h3>项目级排除</h3>
      <p style="font-size:12px;color:var(--ip-text-muted);margin:4px 0 10px">恢复只置恢复位，审计行不删；列表隐藏由排除登记驱动。</p>
      <div id="ip-excl-body"><div class="ip-empty" style="padding:16px">读取中…</div></div>
      <div style="display:flex;justify-content:flex-end;margin-top:12px">
        <button class="ip-btn--secondary ip-btn" id="ip-excl-close">关闭</button>
      </div>`);
    document.querySelector("#ip-excl-close")?.addEventListener("click", () => IP.closeModal());
    const load = async () => {
      const host = document.querySelector("#ip-excl-body");
      if (!host) return;
      let rows = [], err = "";
      try {
        const r = await window.__TAURI__.core.invoke("project_exclusion_list", { includeRestored: true });
        rows = (r && r.exclusions) || [];
      } catch (e) { err = String(e); }
      if (err) { host.innerHTML = `<div class="ip-empty" style="padding:16px">读取失败：${esc(err)}</div>`; return; }
      if (!rows.length) { host.innerHTML = `<div class="ip-empty" style="padding:16px">还没有任何项目级排除记录。</div>`; return; }
      host.innerHTML = `<table style="width:100%;border-collapse:collapse;font-size:12px">
        <thead><tr style="text-align:left;color:var(--ip-text-muted)">
          <th style="padding:4px 8px">状态</th><th style="padding:4px 8px">来源</th>
          <th style="padding:4px 8px">项目键</th><th style="padding:4px 8px">原因</th>
          <th style="padding:4px 8px">操作人 / 时间</th><th style="padding:4px 8px"></th>
        </tr></thead><tbody>${rows.map(rowHtml).join("")}</tbody></table>`;
      qall("[data-excl-restore]").forEach((b) => b.addEventListener("click", async () => {
        b.disabled = true;
        try {
          await window.__TAURI__.core.invoke("project_exclusion_restore", {
            projectKey: b.dataset.exclRestore, reason: "界面恢复",
          });
          await IP.load();
          if (window.__ipRenderIntel) window.__ipRenderIntel("reflow");
          await load();   // 面板自身刷新（恢复后该行变「已恢复」）
        } catch (e) {
          b.disabled = false;
          IP.state.flash = { tone: "err", text: "恢复失败：" + e };
        }
      }));
    };
    await load();
  };
})();

/* ── 对外入口（app.js 的 viewIntel 只调这里） ─────────────────────────────── */
(function () {
  const IP = window.__IP;
  IP.state.theme = "light";

  /** 供 app.js 调用的整块视图。v3.3.1：公告清单页已删除，项目进程是情报舱唯一形态。 */
  IP.view = function view() {
    return IP.render();
  };
})();
