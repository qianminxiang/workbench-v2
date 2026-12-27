/* v3.4.0 · 待办版块（W5）界面模块
 * ============================================================================
 * 依据：设计规格 v3.4.0 §3.2（待办版块）/ §2.3（穿透路径）/ §5.4（手动建档两处定点）/
 *      §6.1（空态铁律）/ §6.2（加载与错误态）。
 * 数据源：todo_list / todo_create / todo_backfill（lib.rs W5 命令）；
 *         闭环复用 update_item（status="已闭环"，from_zh 认 Done）。
 *
 * 挂载与 project-views.js 同一模式（纯加法，避免并行轨道 git 硬冲突）：
 *   1. index.html 在 app.js 之前引入本文件；
 *   2. app.js 的 viewTodo() 只调 TV.view()、bindView 的 todo 分支只调 TV.bind()；
 *   3. app.js 的 render() 顶部调 TV.sync(state.view)——切走视图时拆除本模块浮层。
 *
 * 空态铁律（§6.1）：不编造任何数据——徽标只认 ext.v34_source 的真实值，
 * 「舆情」「网点」徽标枚举保留但本期无产生路径，不造数据（§3.4.1 口径）。
 * ============================================================================
 */
"use strict";

(function () {
  const TV = {};
  window.__TV = TV;

  // ── 常量 ─────────────────────────────────────────────────────────────────
  /** 闭环口径 = is_closed（Done | Cancelled）：已完成 / 已闭环 / 已取消。 */
  const CLOSED = new Set(["已完成", "已闭环", "已取消"]);
  /** 来源徽标（§3.2 三类）：ext.v34_source 的真实值才显示；人工新建无此键不显示。 */
  const SRC_ZH = { intel: "招标导出", douyin: "舆情", dealer: "网点" };
  /** 状态筛选四档（§3.2：全部 / 待处理 / 今天到期 / 已闭环）。 */
  const FILTERS = [["all", "全部"], ["open", "待处理"], ["today", "今天到期"], ["closed", "已闭环"]];
  const WEEK = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"];

  // ── 状态 ─────────────────────────────────────────────────────────────────
  const st = {
    loaded: false, todos: null, error: "",
    filter: "all",            // all | open | today | closed
    detail: null,             // 待办 id | null（详情二级页）
    projects: null,           // 归属项目下拉缓存（project_list）
    detailData: null, detailErr: "",
    // v3.5.2 · 宿主（2026-12-01 用户拍板：待办版块并入跟踪版块）
    //   "view" = 独立版块（main 整页）；"tab" = 跟踪页「待办」页签（只换页签那一段）。
    host: "view",
  };

  // ── 工具（同 PV：app.js 全局在调用期已就绪） ──────────────────────────────
  const $all = (sel, root) => Array.from((root || document).querySelectorAll(sel));
  const todayStr = () => {
    const d = new Date();
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  };
  const isClosed = (t) => CLOSED.has(t.status || "");
  // toast / invoke / esc / YEAR / gotoView 均为 app.js 全局（执行期已就绪，同 PV 模式）

  // ── 数据加载 ─────────────────────────────────────────────────────────────
  async function load(force) {
    if (st.loaded && !force) return;
    st.error = "";
    try {
      const r = await invoke("todo_list", { year: YEAR });
      st.todos = r.todos || [];
      st.loaded = true;
    } catch (e) {
      // 错误态不降级（§6.1 铁律③）：读取失败 ≠ 待办池为空
      st.error = String(e);
    }
    refresh();
  }

  /** 重渲染当前宿主。v3.5.2：原判据是「导航待办项 aria-current 为真才刷新」——
   *  待办并入跟踪页、导航项删除后该判据恒假，筛选/闭环/新建后的刷新会静默失效
   *  （页面停在旧数据上）。改为按宿主动态取容器：页签只换 `#pv-todo-body` 那一段，
   *  不重排整页、不动分段控件与 Bento；独立版块仍换 main 整页。 */
  function refresh() {
    if (st.host === "tab") {
      const body = document.getElementById("pv-todo-body");
      // 页签宿主未就位（还没渲染到这一页签）：本次不刷，绝不回落到 main 整页覆盖
      if (!body) return;
      body.innerHTML = TV.view();
      TV.bind();
      return;
    }
    const main = document.getElementById("main");
    if (!main) return;
    main.innerHTML = TV.view();
    TV.bind();
  }

  // ── 行渲染 ───────────────────────────────────────────────────────────────
  /** 截止日呈现：逾期 danger / 今日 warn（§2.2 待办到期口径，互斥取更严重）。 */
  function dueBadge(t) {
    if (!t.dueDate) return `<span class="td-due td-due--none">无截止</span>`;
    const d = t.dueDate;
    const cls = !isClosed(t) && d < todayStr() ? "td-due--over"
      : !isClosed(t) && d === todayStr() ? "td-due--today" : "";
    return `<span class="td-due ${cls}">${esc(d.slice(5))}</span>`;
  }

  /** 第二行：来源徽标 + 项目名 › 当前环节（§3.2 穿透是核心）。 */
  function subLine(t) {
    const src = t.ext && t.ext.v34_source ? SRC_ZH[t.ext.v34_source] : "";
    const badge = src ? `<span class="td-src td-src--${esc(t.ext.v34_source)}">${esc(src)}</span>` : "";
    if (t.projectId && t.projectName && t.projectAlive) {
      return `${badge}<button class="td-link" data-pv-open="${esc(t.projectId)}">${esc(t.projectName)} › ${esc(t.projectStage || "")}</button>`;
    }
    if (t.projectId && !t.projectAlive) {
      // 数据缺失态（§3.2）：原项目已不存在 → 置灰显示，不隐藏该行，仍可闭环
      return `${badge}<span class="td-dead">原项目已不存在</span>`;
    }
    return badge ? badge : `<span class="td-nolink">未关联项目</span>`;
  }

  function rowHtml(t) {
    const pri = t.priority ? `<span class="td-pri td-pri--${esc(t.priority)}" title="优先级 ${esc(t.priority)}"></span>` : "";
    return `
    <li class="td-row${isClosed(t) ? " td-row--closed" : ""}">
      ${pri}
      <div class="td-main">
        <div class="td-title">${esc(t.title)}</div>
        <div class="td-sub">${subLine(t)}</div>
      </div>
      <div class="td-side">
        ${dueBadge(t)}
        <button class="btn btn--ghost btn--sm" data-td-detail="${esc(t.id)}">详情</button>
      </div>
    </li>`;
  }

  function listView() {
    if (!st.loaded && !st.error) {
      // 加载态（§3.2）：3 条骨架行，行高与真实一致
      return `<section class="td-wrap"><div class="td-head"><h2>待办</h2></div>
        <ul class="td-list">${'<li class="td-row td-skel"></li>'.repeat(3)}</ul></section>`;
    }
    if (st.error) {
      // 错误态（§3.2）：同任务版块错误卡，文案改「读取待办失败」
      return `<section class="td-wrap"><div class="pv-err">
        <h3>读取待办失败</h3>
        <p class="pv-err-code">${esc(st.error).slice(0, 200)}</p>
        <button class="btn" id="td-retry">重试</button>
        <button class="btn btn--ghost td-go-diag">查看诊断</button>
      </div></section>`;
    }
    const todos = st.todos || [];
    if (!todos.length) {
      // 空态（§3.2 实测文案逐字）：不显示示例待办
      return `<section class="td-wrap"><div class="pv-empty">
        <h3>待办池是空的</h3>
        <p>待办不会凭空出现：给跟踪填下次计划日期、把招标项目推进到停滞、或从舆情与网点转一条待办，这里就会实时长出来。</p>
        <div class="pv-empty-acts">
          <button class="btn" id="td-empty-create">手动建档</button>
          <button class="btn btn--ghost" id="td-empty-goto">去建跟踪</button>
        </div>
      </div></section>`;
    }
    const today = todayStr();
    const shown = todos.filter((t) =>
      st.filter === "closed" ? isClosed(t)
      : st.filter === "open" ? !isClosed(t)
      : st.filter === "today" ? !isClosed(t) && t.dueDate === today
      : true);
    return `<section class="td-wrap">
      <div class="td-head"><h2>待办</h2>
        <button class="btn" id="td-new">新建待办</button></div>
      <div class="td-filters">${FILTERS.map(([v, zh]) =>
        `<button class="td-f${st.filter === v ? " is-on" : ""}" data-td-f="${v}">${zh}</button>`).join("")}</div>
      <ul class="td-list">${shown.length ? shown.map(rowHtml).join("")
        : `<li class="td-none">该筛选下没有待办。</li>`}</ul>
    </section>`;
  }

  /** 内容段（v3.5.21）：情报卡转来的待办把「项目本身」写进 `ext.intel_card`——用户要的
   *  「在待办内容里显示」就是这一段：采购人 / 地区 / 预算 / 当前阶段 / 公告逐条带原文链接。
   *  人工新建的待办没有这个键，整段不出现（绝不编造内容）。 */
  function contentHtml(t) {
    const c = t.ext && t.ext.intel_card ? t.ext.intel_card : null;
    if (!c) return "";
    const nodes = Array.isArray(c.nodes) ? c.nodes : [];
    const row = (k, v) => (String(v == null ? "" : v).trim()
      ? `<dt>${esc(k)}</dt><dd>${esc(String(v).trim())}</dd>` : "");
    const link = String(c.url || "").trim();
    const hit = Array.isArray(c.hit_words) ? c.hit_words.filter(Boolean) : [];
    const nodeHtml = nodes.length
      ? `<ol class="td-c-nodes">${nodes.map((n) => {
        const d = String(n.date || "").trim();
        const s = String(n.stage || "").trim();
        const u = String(n.url || "").trim();
        const title = String(n.title || "").trim() || "（无标题）";
        const head = [d, s].filter(Boolean).join(" · ");
        const t2 = u ? `<a href="${esc(u)}" target="_blank" rel="noopener">${esc(title)}</a>` : esc(title);
        return `<li>${head ? `<span class="td-c-date">${esc(head)}</span>` : ""}${t2}</li>`;
      }).join("")}</ol>`
      : `<div class="td-c-empty">该项目暂无公告条目（内容只带项目与阶段）。</div>`;
    return `<section class="td-content">
      <div class="td-c-head">内容<span class="td-c-src">${esc(String(c.source || "").trim())}</span></div>
      ${String(c.origin_note || "").trim() ? `<div class="td-c-note">${esc(c.origin_note)}</div>` : ""}
      <dl class="td-kv td-c-kv">
        ${row("项目", c.title)}${row("采购人", c.org)}${row("地区", c.area)}${row("预算", c.budget)}
        ${row("当前阶段", c.stage)}${row("最新公告", c.latest_date)}
        ${row("命中词", hit.join("、"))}
        ${link ? `<dt>原文</dt><dd><a href="${esc(link)}" target="_blank" rel="noopener">打开最新公告</a></dd>` : ""}
      </dl>
      <div class="td-c-sub">公告 ${nodes.length} 条</div>
      ${nodeHtml}
    </section>`;
  }

  // ── 详情二级页（§2.1：返回条 + 标题行 + 内容三段式） ─────────────────────
  function detailView() {
    const t = st.detailData;
    if (!t) return listView();
    return `<section class="td-wrap td-detail">
      <div class="td-back"><button class="btn btn--ghost btn--sm" id="td-back">← 返回待办列表</button></div>
      <div class="td-head">
        <h2>${esc(t.title)}</h2>
        <!-- §5.4 第二处手动建档入口（两处定点，不做第三处） -->
        <button class="btn btn--ghost btn--sm" id="td-create">手动建档</button>
      </div>
      <div class="td-detail-body">
        <dl class="td-kv">
          <dt>状态</dt><dd>${isClosed(t) ? "已闭环" : "待处理"}</dd>
          <dt>截止日</dt><dd>${esc(t.dueDate || "—")}</dd>
          <dt>下一步</dt><dd>${esc(t.nextAction || "—")}</dd>
          <dt>负责人</dt><dd>${esc(t.owner || "—")}</dd>
          <dt>关联项目</dt><dd>${t.projectId && t.projectName && t.projectAlive
            ? `<button class="td-link" data-pv-open="${esc(t.projectId)}">${esc(t.projectName)} › ${esc(t.projectStage || "")}</button>`
            : t.projectId ? `<span class="td-dead">原项目已不存在</span>` : "—"}</dd>
          <dt>来源</dt><dd>${t.ext && t.ext.v34_source ? esc(SRC_ZH[t.ext.v34_source] || t.ext.v34_source) : "人工新建"}</dd>
        </dl>
        ${contentHtml(t)}
        ${isClosed(t) ? "" : `<button class="btn" id="td-close">标记闭环</button>`}
      </div>
    </section>`;
  }

  // ── 视图入口 ─────────────────────────────────────────────────────────────
  TV.view = function view() {
    if (!st.loaded && !st.error) load(); // 首载（异步，先出骨架）
    return st.detail ? detailView() : listView();
  };

  /** v3.5.2 · 页签入口（跟踪页「待办」页签调用）：与独立版块同一份状态、同一套渲染，
   *  只是重渲染的落点不同（页签正文段而非 main 整页）。宿主切换时清掉详情二级页——
   *  「详情」是整页形态，混进页签会盖掉分段控件；离开或回来都按列表态重进。 */
  TV.viewTab = function viewTab() {
    if (st.host !== "tab") { st.host = "tab"; st.detail = null; st.detailData = null; }
    if (!st.loaded && !st.error) load(); // 首载（异步，先出骨架）
    return st.detail ? detailView() : listView();
  };

  TV.bind = function bind() {
    $all("#td-retry").forEach((b) => b.addEventListener("click", () => load(true)));
    $all(".td-go-diag").forEach((b) => b.addEventListener("click", () => gotoView("settings")));
    $all("#td-empty-goto").forEach((b) => b.addEventListener("click", () => gotoView("project")));
    // 空态「手动建档」（§5.4 同一弹层 + afterCreate 自动生成指向该项目的待办）
    $all("#td-empty-create, #td-create").forEach((b) => b.addEventListener("click", () => {
      if (!window.__PV) return;
      window.__PV.openCreateModal({
        afterCreate: async (projectId, createdName) => {
          try {
            await invoke("todo_create", { title: `跟进：${createdName}`, dueDate: null, projectId, owner: null });
            toast("已建档并生成一条关联待办");
            st.loaded = false; st.detail = null; st.detailData = null;
            load(true);
          } catch (e) { toast("建档成功，但待办生成失败：" + e, 4000); }
        },
      });
    }));
    $all("[data-td-f]").forEach((b) => b.addEventListener("click", () => {
      st.filter = b.dataset.tdF; refresh();
    }));
    $all("[data-td-detail]").forEach((b) => b.addEventListener("click", () => openDetail(b.dataset.tdDetail)));
    $all("#td-back").forEach((b) => b.addEventListener("click", () => backToList()));
    $all("#td-close").forEach((b) => b.addEventListener("click", async (e) => {
      const btn = e.target; btn.disabled = true; btn.textContent = "闭环中…";
      try {
        await invoke("update_item", { itemId: st.detail, progressPct: null, status: "已闭环", note: null });
        toast("已闭环");
        backToList();          // 复位详情后按当前宿主重渲染（页签宿主回到列表态）
        st.loaded = false; load(true);
      } catch (err) {
        toast("闭环失败：" + err, 4000);
        btn.disabled = false; btn.textContent = "标记闭环";
      }
    }));
    // 穿透（§2.3）：待办 → 所属项目详情（PV 抽屉）；点击行内项目名即跳
    $all("[data-pv-open]").forEach((b) => b.addEventListener("click", () => {
      const id = b.dataset.pvOpen;
      if (window.__PV) window.__PV.openProjectById(id);
    }));
    $all("#td-new").forEach((b) => b.addEventListener("click", openNewModal));
  };

  /** 进详情二级页。v3.5.2：在跟踪页「待办」页签里，详情是整页形态（有返回条、无分段控件），
   *  只换 `#pv-todo-body` 会把返回条和标题挤在页签正文里、回不到分段控件上方——
   *  所以页签宿主改走整页重渲染（分段控件由 __PV 重新出，返回时仍回到待办页签）。
   *  独立版块宿主维持原行为（refresh 换 main 整页）。 */
  function openDetail(id) {
    const t = (st.todos || []).find((x) => x.id === id);
    if (!t) return;
    st.detail = id; st.detailData = t;
    if (st.host === "tab" && window.__PV && window.__PV.renderPage) window.__PV.renderPage("reflow");
    else refresh();
  }

  /** 关掉详情二级页（返回列表）。页签宿主同上去整页渲染，回到页签的列表态。 */
  function backToList() {
    st.detail = null; st.detailData = null;
    if (st.host === "tab" && window.__PV && window.__PV.renderPage) window.__PV.renderPage("reflow");
    else refresh();
  }

  /** app.js render() 每帧调用：切走待办时拆除本模块浮层。v3.5.2 起待办有两个宿主：
   *  ① 独立版块（state.view === "todo"）——视图变了要拆浮层并复位详情；
   *  ② 跟踪页「待办」页签（state.view === "project" 且分段控件当前页签就是待办）——
   *     这仍在本版块里，浮层与详情都要留着（切页签来回不该把正在填的弹层拆掉）。
   *  判据不能只看 state.view：页签宿主下它是 "project"，照旧判法会把弹层误拆。 */
  TV.sync = function sync(view) {
    if (view === "todo") return;
    if (view === "project" && window.__PV && window.__PV.inTodoTab && window.__PV.inTodoTab()) return;
    $all(".td-mask").forEach((m) => m.remove());
    st.detail = null; st.detailData = null;
  };

  // ── 新建待办弹层（§3.2 标题行「新建待办」） ───────────────────────────────
  async function openNewModal() {
    if (!st.projects) {
      try { const r = await invoke("project_list", { year: YEAR, includeArchived: false }); st.projects = r.projects || []; }
      catch { st.projects = []; }
    }
    const opts = st.projects
      .map((d) => `<option value="${esc(d.project.id)}">${esc(d.project.name)}</option>`).join("");
    const mask = document.createElement("div");
    mask.className = "pv-mask td-mask";
    mask.innerHTML = `
      <div class="pv-modal td-modal" role="dialog" aria-label="新建待办">
        <header class="pv-modal-head"><h3>新建待办</h3>
          <button class="pv-x" id="td-m-close" aria-label="关闭">×</button></header>
        <div class="pv-modal-body">
          <label class="pv-field"><span>待办标题</span>
            <input class="pv-input" id="td-m-title" type="text" maxlength="80"></label>
          <div class="pv-row2">
            <label class="pv-field"><span>截止日</span>
              <input class="pv-input" id="td-m-due" type="date"></label>
            <label class="pv-field"><span>归属项目（选填）</span>
              <select class="pv-input" id="td-m-proj"><option value="">不关联</option>${opts}</select></label>
          </div>
          <p class="pv-modal-note">人工新建的待办不显示来源徽标（§3.2）。</p>
          <p class="pv-form-err" id="td-m-err"></p>
        </div>
        <footer class="pv-modal-foot">
          <button class="btn btn--ghost" id="td-m-cancel">取消</button>
          <button class="btn" id="td-m-save">保存</button>
        </footer>
      </div>`;
    document.body.appendChild(mask);
    const $ = (s) => mask.querySelector(s);
    const close = () => mask.remove();
    $("#td-m-close").onclick = close;
    $("#td-m-cancel").onclick = close;
    $("#td-m-save").addEventListener("click", async () => {
      const title = $("#td-m-title").value.trim();
      const err = $("#td-m-err");
      if (!title) { err.textContent = "待办标题不能为空"; return; }
      const save = $("#td-m-save"); save.disabled = true; save.textContent = "保存中…";
      try {
        await invoke("todo_create", {
          title, dueDate: $("#td-m-due").value || null,
          projectId: $("#td-m-proj").value || null, owner: null,
        });
        close(); toast("已新建待办");
        st.loaded = false; load(true);
      } catch (e) {
        err.textContent = "保存失败：" + e;
        save.disabled = false; save.textContent = "保存";
      }
    });
  }
})();
