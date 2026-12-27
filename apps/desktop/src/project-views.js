/* v3.4.0 · 任务版块（项目跟踪过程）界面模块
 * ============================================================================
 * 依据：设计规格 v3.4.0 §3.1（任务版块）/ §5.1（录入弹层）/ §5.2（项目内时间线）/
 *      §5.4（手动建档两处定点）/ §6.1（空态铁律）。
 * 覆盖范围（工作项 W3）：项目列表 + 项目详情抽屉（560px）+ 过程记录录入弹层 +
 *      新建任务弹层 + 存量迁移向导（预览 → 确认，不自动执行）。
 * 覆盖范围（工作项 W4）：§3.1 三段式（Bento 摘要带 + 分段控件三视图）+
 *      §5.2 时间线视图（>200 条按月折叠）+ §5.3 全年总览纵向时间河流
 *      （月份节点 / 当月小结自动拼接 / 动作卡六要素 / 空态与加载、错误态）。
 *
 * 挂载三处均为加法（与 intel-projects.js 同一模式，避免与并行轨道 git 硬冲突）：
 *   1. index.html 在 app.js 之前引入本文件；
 *   2. app.js 的 viewProject() 只调 PV.view()、bindView 的 project 分支只调 PV.bind()；
 *   3. app.js 的 render() 顶部调 PV.sync(state.view)——切走视图时拆除本模块浮层。
 *
 * 空态铁律（§6.1，硬约束③）：本模块不编造任何数据——列表、徽标、计数、空态
 * 文案全部来自后端真实返回或规格原文；无数据的位置如实留白或按规格给下一步。
 * ============================================================================
 */
"use strict";

(function () {
  const PV = {};
  window.__PV = PV;

  // ── 常量 ─────────────────────────────────────────────────────────────────
  // 阶段文案与 wb-core::project::Stage::zh 逐字对齐（筹备中/推进中/收尾中/已结项/已归档）。
  const STAGES = [
    ["planned", "筹备中"], ["active", "推进中"], ["closing", "收尾中"],
    ["closed", "已结项"], ["archived", "已归档"],
  ];
  const STAGE_ZH = Object.fromEntries(STAGES);
  // Stage 枚举 derive(Serialize/Deserialize) 无 rename 属性（project.rs 实读核验），
  // serde 变体名是 PascalCase；DB 存的是 code() 小写码。展示/筛选用小写码，提交 draft.stage 用 serde 名。
  const STAGE_SERDE = { planned: "Planned", active: "Active", closing: "Closing", closed: "Closed", archived: "Archived" };
  const KIND_ZH = { note: "记录", visit: "拜访", bid: "投标", deliver: "交付", milestone: "里程碑" };
  const WEEK = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"];
  const IMG_EXTS = ["png", "jpg", "jpeg", "gif", "webp", "bmp"];
  // §5.1 定值：动作摘要 ≤500 字、图片 ≤9 张、附件 ≤5 个（计数器 / 角标如实呈现）。
  const BODY_MAX = 500, MAX_IMAGES = 9, MAX_FILES = 5;
  // §5.3 河流起点 2026-11（2026-11-24 用户指定）：不是过滤器，是「不预置、不回填」的语义锚点——
  // 月份节点一律由真实记录归月生长；补录发生日期早于此值的记录按真实日期归月、
  // 在起点之上生成对应月份节点，不裁剪也不虚构（§7.4 数据真实口径）。
  const RIVER_START = "2026-11";
  // §5.2 时间线折叠阈值：超过 200 条按月折叠（当月展开、往月折叠）。
  const TL_FOLD_LIMIT = 200;

  // ── 会话内状态（不落盘） ──────────────────────────────────────────────────
  const st = {
    loaded: false, loading: false, skeleton: false,
    projects: null,           // ProjectDigest[] | null（null = 尚未读到）
    error: null,              // 读取失败时的错误文本
    // v3.5.18（2026-12-19 用户「原列表内容取消，现时间线名称改为列表」）：原「列表」子视图
    // （项目行 + 筛选条）整体退役，分段控件只剩 river（默认）/ timeline / todo 三个页签；
    // 其中 timeline 的**显示名**改为「列表」（内部 key 仍叫 timeline，不改处理器与测试锚点）。
    sub: "river",               // 分段控件：river（默认）/ timeline（显示「列表」）/ todo
    river: { notes: null, error: null, loading: false, atts: {}, gen: 0 }, // 跨项目全量记录（河流/时间线/Bento 共用）
    tl: { projectId: null },    // 时间线视图选中的项目
    drawer: null,             // { id, project, notes, atts, err } | null
    wizardShown: false,       // 本次会话是否已检查过迁移预览
    wizardDismissed: false,   // 用户点过「暂不迁移」（仅本会话内不再弹）
    healed: false,            // 本次会话是否已跑过「手动建档里程碑」补记自愈
    noteIndex: new Map(),     // v3.5.8：渲染过的记录原文（id → ProjectNote），「编辑」按 id 回查，不把正文塞进 HTML 属性
  };

  // ── 工具（app.js 的全局绑定在调用期已就绪——本文件先于 app.js 加载，
  //    但所有引用都在函数体内，真正执行时两个文件都已求值） ──────────────────
  const $all = (sel, root) => Array.from((root || document).querySelectorAll(sel));
  const todayStr = () => {
    const d = new Date();
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  };
  /** occurred_at 是用户本地日期拼成（W2 口径），直接取前 10 位即真实日期，不做时区换算。 */
  const datePart = (iso) => String(iso || "").slice(0, 10);
  const dateZh = (iso) => {
    const d = datePart(iso);
    const t = Date.parse(`${d}T00:00:00`);
    return Number.isNaN(t) ? d : `${d} ${WEEK[new Date(t).getDay()]}`;
  };
  const timePart = (iso) => {
    const s = String(iso || "");
    if (s.length < 16) return "";
    const hhmm = s.slice(11, 16);
    // v3.5.8：没填「发生时刻」的记录，occurred_at 存的是占位 00:00:00Z
    // （occurred_at_from(date, None) 口径），直接切片就会在河流/时间线上
    // 渲染出一个假的「00:00」。零点且秒位也为 0 一律视为「未填时刻」，
    // 卡片不显示时刻（真录了 00:00 的记录无法与之区分，按未填处理）。
    if (hhmm === "00:00" && (s.length < 19 || s.slice(17, 19) === "00")) return "";
    return hhmm;
  };
  /** 逾期 / 临期（§3.1：互斥，取更严重者；已结项/已归档不再警示）。 */
  function endWarn(p) {
    if (!p.expect_end_date || p.stage === "closed" || p.stage === "archived") return "";
    const today = todayStr();
    if (p.expect_end_date < today) return "over";
    const diff = (Date.parse(`${p.expect_end_date}T00:00:00`) - Date.parse(`${today}T00:00:00`)) / 86400000;
    return diff <= 7 ? "due" : "";
  }
  const isImgExt = (ext) => IMG_EXTS.includes(String(ext || "").toLowerCase().replace(/^\./, ""));

  // ── v3.5.4 来源关联（A9）────────────────────────────────────────────────
  // 来源字段落在 project.ext_json（v7 起即有的列，本轮零迁移，0001–0007 不动）。
  // 解析失败一律返回空对象：不把脏 JSON 当成「无来源」静默吞掉，调用方据
  // source_type 缺失与否如实呈现（缺就整段不出，不编造）。
  function extOf(p) {
    const raw = p && p.ext_json;
    if (!raw) return {};
    try {
      const o = typeof raw === "string" ? JSON.parse(raw) : raw;
      return o && typeof o === "object" ? o : {};
    } catch { return {}; }
  }
  const SRC_ZH = { manual: "手动建档", announcement: "公告聚合" };
  const ORIGIN_KEYS = [["buyer", "采购人"], ["budget", "预算"], ["lead_source", "线索来源"], ["expect_method", "预计采购方式"]];

  /** 来源区块（需求⑤）：来源标注 + 采购人 / 预算 / 线索来源 / 预计采购方式。
   *  非来源项目（ext_json 无 source_type）整块不出——留白，不补假字段。 */
  function originRows(p) {
    const x = extOf(p);
    if (!x.source_type) return "";
    const fill = (k, v) => `<div class="pv-fld"><span>${k}</span><b>${v ? esc(v) : '<i class="pv-muted">（未填）</i>'}</b></div>`;
    return `<div class="pv-fld pv-fld--full"><span>来源标注</span><b>${esc(SRC_ZH[x.source_type] || x.source_type)}${x.manual_id ? ` · 档案 ${esc(x.manual_id)}` : ""}</b></div>`
      + ORIGIN_KEYS.map(([k, zh]) => fill(zh, x[k])).join("");
  }

  /** A10：导出 PNG —— 走 __PE（SVG → canvas → 后端落盘），不依赖浏览器下载通道，
   *  结束后把**绝对路径**回填到界面并可复制。错误按「错误码|文案」原样呈现。 */
  async function exportPngFor(projectId) {
    const PE = window.__PE;
    if (!PE) throw new Error("E_PE_MISSING|导出模块 project-export.js 未加载");
    return PE.exportProject(projectId, invoke, new Date());
  }

  function splitErr(e) {
    const s = String(e && e.message ? e.message : e);
    const i = s.indexOf("|");
    return i > 0 ? { code: s.slice(0, i), text: s.slice(i + 1) } : { code: "", text: s };
  }

  async function copyText(text) {
    try { await navigator.clipboard.writeText(text); return true; } catch { /* 降级 */ }
    try {
      const ta = document.createElement("textarea");
      ta.value = text; ta.style.position = "fixed"; ta.style.opacity = "0";
      document.body.appendChild(ta); ta.select();
      const ok = document.execCommand("copy");
      ta.remove();
      return ok;
    } catch { return false; }
  }

  /** v3.5.12：Windows 的 verbatim 路径前缀（`\\?\C:\…`）在资源管理器里不可用，
   *  粘进地址栏报「找不到」，用户会以为导出没成功（2026-12-19 用户截图就是这个）。
   *  后端已改为返回普通路径，这里再兜一层：老版本数据 / 别的来源带前缀时同样清理掉。 */
  function cleanPath(p) {
    const s = String(p == null ? "" : p);
    if (s.startsWith("\\\\?\\UNC\\")) return "\\\\" + s.slice(8);
    if (s.startsWith("\\\\?\\")) return s.slice(4);
    if (s.startsWith("\\??\\")) return s.slice(4);
    return s;
  }
  /** 用系统默认程序打开（图片 → 看图/浏览器；目录 → 资源管理器）。
   *  v3.5.17（2026-12-19 用户截图：两个打开按钮都报「Scoped command argument at position 0
   *  was found, but failed regex validation …」，只有「复制路径」可用）：此前走
   *  `plugin:shell|open`，而 shell 插件的 open 作用域默认只放行 mailto / tel / http(s)
   *  这类 URL 正则，本地 `C:\…` 路径必然被拒。改为调本应用的 `wb_open_path` 命令，
   *  不再经过插件作用域。 */
  async function shellOpen(p) {
    const target = cleanPath(p);
    if (!target) throw new Error("E_OPEN_EMPTY|没有可打开的路径");
    try {
      await invoke("wb_open_path", { path: target });
    } catch (e) {
      const msg = e && e.message ? e.message : String(e);
      throw new Error(`E_OPEN|${msg}`);
    }
  }
  const dirOf = (p) => {
    const s = cleanPath(p);
    const i = Math.max(s.lastIndexOf("\\"), s.lastIndexOf("/"));
    return i > 0 ? s.slice(0, i) : "";
  };
  /** 结果条按钮接线（复制路径 / 打开图片 / 打开文件夹）：两条导出通道共用，不多造一套。 */
  function wireExportNote(note, paths) {
    if (!note) return;
    const list = (Array.isArray(paths) ? paths : [paths]).map(cleanPath).filter(Boolean);
    note.querySelector("#pv-export-copy")?.addEventListener("click", async (e) => {
      const ok = await copyText(list.join("\n"));
      e.currentTarget.textContent = ok ? "已复制" : "复制失败";
      note.querySelectorAll(".pv-export-path").forEach((el) => el.select());
    });
    note.querySelector("#pv-export-open")?.addEventListener("click", async (e) => {
      const btn = e.currentTarget;
      if (btn.disabled) return;
      btn.disabled = true;
      try { await shellOpen(list[0]); btn.textContent = "已打开"; }
      catch (err) { btn.textContent = "打开失败：" + splitErr(err).text.slice(0, 40); }
      finally { btn.disabled = false; }
    });
    note.querySelector("#pv-export-reveal")?.addEventListener("click", async (e) => {
      const btn = e.currentTarget;
      if (btn.disabled) return;
      btn.disabled = true;
      try { await shellOpen(dirOf(list[0])); btn.textContent = "已打开文件夹"; }
      catch (err) { btn.textContent = "打开失败：" + splitErr(err).text.slice(0, 40); }
      finally { btn.disabled = false; }
    });
  }

  /** 导出结果条：条数 / 页数 / 字节 / 耗时 + 每页路径（可复制）+ 失败时的错误码。
   *  多页（A12：>200 条自动分页）时逐页列出，`#pv-export-path` 只挂在第 1 页输入框上（守卫测试按此取）。 */
  function exportResultHtml(r) {
    const pages = Math.max(1, Number(r.pages) || 1);
    const files = Array.isArray(r.files) && r.files.length
      ? r.files
      : [{ pageNo: 1, pageTotal: 1, path: r.path, fileName: r.fileName, bytes: r.bytes, notes: r.notes }];
    const ms = esc(String(Math.round(r.ms)));
    const head = pages > 1
      ? `已导出 ${esc(String(r.notes))} 条记录 · 分 ${esc(String(pages))} 页 · 合计 ${esc(String(r.bytes))} 字节 · 耗时 ${ms} ms`
      : `已导出 ${esc(String(r.notes))} 条记录 · ${esc(String(r.bytes))} 字节 · 耗时 ${ms} ms`;
    const rows = files.map((f, i) => {
      const tag = pages > 1
        ? `<span class="pv-export-pg">第 ${esc(String(f.pageNo))}/${esc(String(f.pageTotal))} 页 · 本页 ${esc(String(f.notes))} 条</span>`
        : "";
      return `<div class="pv-export-row">${tag}<input class="pv-export-path"${i === 0 ? ' id="pv-export-path"' : ""} readonly value="${esc(cleanPath(f.path))}" aria-label="导出文件路径"></div>`;
    }).join("");
    return `<span class="pv-export-ok">${head}</span>${rows}
      <div class="pv-export-acts">
        <button class="btn btn--sm btn--ghost" id="pv-export-copy">${pages > 1 ? "复制全部路径" : "复制路径"}</button>
        <button class="btn btn--sm btn--ghost" id="pv-export-open">打开图片</button>
        <button class="btn btn--sm btn--ghost" id="pv-export-reveal">打开文件夹</button>
      </div>`;
  }
  function exportErrorHtml(e) {
    const { code, text } = splitErr(e);
    return `<span class="pv-export-err">导出失败${code ? `（${esc(code)}）` : ""}：${esc(text)}</span>`;
  }

  /** 导出按钮公共绑定：禁用 → 生成 → 回填结果条（同一按钮可重复点，不并发）。 */
  function bindExportButton(btn, note, projectId) {
    if (!btn || !note) return;
    btn.addEventListener("click", async () => {
      if (btn.disabled) return;
      btn.disabled = true;
      note.hidden = false;
      note.innerHTML = `<span class="pv-export-ok">正在生成 PNG…</span>`;
      try {
        const r = await exportPngFor(projectId);
        note.innerHTML = exportResultHtml(r);
        wireExportNote(note, Array.isArray(r.paths) && r.paths.length ? r.paths : [r.path]);
      } catch (e) {
        note.innerHTML = exportErrorHtml(e);
      } finally {
        btn.disabled = false;
      }
    });
  }

  /** v3.5.11：全年河流导出 PNG（跨项目、按月）——复用单项目导出的排版/栅格/落盘通道，
   *  只把模型换成河流（无项目字段区，抬头是全局统计 + 月份节点）。 */
  async function exportRiverFor() {
    const PE = window.__PE;
    if (!PE) throw new Error("E_PE_MISSING|导出模块 project-export.js 未加载");
    return PE.exportRiver(st.river.notes, invoke, new Date());
  }

  /** 河流导出按钮绑定：禁用 → 生成 → 回填结果条（路径可复制），不并发、不改页签。 */
  function bindRiverExport(btn, note) {
    if (!btn || !note) return;
    btn.addEventListener("click", async () => {
      if (btn.disabled) return;
      btn.disabled = true;
      note.hidden = false;
      note.innerHTML = `<span class="pv-export-ok">正在生成 PNG…</span>`;
      try {
        const r = await exportRiverFor();
        note.innerHTML = exportResultHtml(r);
        wireExportNote(note, Array.isArray(r.paths) && r.paths.length ? r.paths : [r.path]);
      } catch (e) {
        note.innerHTML = exportErrorHtml(e);
      } finally {
        btn.disabled = false;
      }
    });
  }

  /** 本地文件 → webview 可显示的地址。asset 协议未开通（tauri.conf.json）时退化为占位块。 */
  const fileSrc = (p) => {
    try {
      const f = window.__TAURI__?.core?.convertFileSrc;
      return typeof f === "function" ? f(p) : null;
    } catch { return null; }
  };
  // 数据目录绝对路径（一次取、缓存）：storage_path 是相对数据目录的路径（架构 §3.2），
  // asset 协议只认绝对路径，与 lib.rs 的 data_dir_path 命令同源、不走 path 插件。
  let dataDirCache = null;
  async function ensureDataDir() {
    if (dataDirCache !== null) return dataDirCache;
    try { dataDirCache = await invoke("data_dir_path", {}); } catch { dataDirCache = ""; }
    return dataDirCache;
  }
  /** 附件行 → asset 地址。dataDir 未就绪 / 协议不可用时返回 null（渲染占位块）。 */
  const attSrc = (a, dataDir) => {
    if (!dataDir || !a?.storage_path) return null;
    const base = String(dataDir).replace(/[\\/]+$/, "");
    return fileSrc(`${base}/${String(a.storage_path).replace(/^[\\/]+/, "")}`);
  };

  // ── 列表数据 ─────────────────────────────────────────────────────────────
  async function load() {
    if (st.loading) return;
    st.loading = true; st.error = null;
    void ensureDataDir(); // 与 project_list 并行，不阻塞列表
    // §3.1 加载态：超过 2s 才出现骨架，之前保持上一帧（首帧无上一帧 = 留白）
    const skelTimer = setTimeout(() => {
      if (st.loading && !st.loaded) { st.skeleton = true; render("reflow"); }
    }, 2000);
    try {
      // v3.5.5 首载自愈：v3.5.4 的「建档 + 写里程碑」不是原子操作，可能留下
      // 「已转跟踪、但河流里没有任何记录」的手动项目。这里每次会话跑一次补记
      // （后端幂等：已有「手动建档」里程碑的项目直接跳过），补到就重读河流。
      if (!st.healed) {
        st.healed = true;
        try {
          const h = await invoke("project_heal_manual_milestones", {});
          const parts = [];
          if (h && h.realigned > 0) parts.push(`把 ${h.realigned} 个手动项目的财年归到本财年（原先按自然年建档，跟踪页查不到）`);
          if (h && h.healed > 0) parts.push(`补记 ${h.healed} 条缺失的「手动建档」里程碑`);
          if (parts.length > 0) toast(`已自愈：${parts.join("；")}`, 5000);
          if (h && h.failed > 0) {
            toast(`${h.failed} 个手动项目自愈未成功（项目仍在，可在项目里手动补一条记录）`, 5000);
          }
        } catch (_) {
          // 自愈失败不阻断列表加载：真实错误会在转跟踪 / 读记录时如实暴露。
        }
      }
      const r = await invoke("project_list", { year: YEAR, includeArchived: false });
      st.projects = r.projects || [];
      st.loaded = true;
      // W4：任务池重读后跨项目聚合随之作废重取（gen 递增使在途旧结果不落地）
      st.river.notes = null; st.river.error = null;
      clearTimeout(skelTimer);
      render("reflow");
      if (st.projects.length === 0) maybeOfferMigration();
      if (st.projects.length > 0) loadRiver(); else st.river.notes = [];
    } catch (e) {
      st.error = String(e);
      clearTimeout(skelTimer);
      render("reflow");
    } finally {
      st.loading = false;
    }
  }

  /** 首启动迁移向导：只在真零项目时检查预览；预览只读、执行必须经用户确认（§3.5）。 */
  async function maybeOfferMigration() {
    if (st.wizardShown || st.wizardDismissed) return;
    st.wizardShown = true;
    let plan;
    try {
      const r = await invoke("project_migration_preview");
      plan = r.plan;
    } catch { return; } // 预览读失败不打扰空态，下次启动再试
    if (!plan || !plan.pending_items) return;
    mountWizard(plan);
  }

  // ── 跨项目全量记录（W4：河流 / 时间线视图 / Bento 共用）────────────────
  // 零新增 Rust——W2 的 project_list + project_notes 已够用；后端 ProjectNote
  // 的 month_key() = occurred_at 前 7 位，前端同口径 slice(0, 7) 归月。
  // gen 计数防竞态：任务池重读作废在途结果，旧回包不落地、不渲染。
  async function loadRiver() {
    if (st.river.loading || !st.loaded || !st.projects || !st.projects.length) return;
    st.river.loading = true; st.river.error = null;
    const gen = ++st.river.gen;
    try {
      const lists = await Promise.all(st.projects.map((d) =>
        invoke("project_notes", { projectId: d.project.id })
          .then((r) => (r.notes || []).map((n) => ({ ...n, __p: d.project })))
          .catch(() => { throw new Error(`读取项目「${d.project.name}」的过程记录失败`); })
      ));
      if (gen !== st.river.gen) return;
      const notes = lists.flat()
        .sort((a, b) => String(a.occurred_at).localeCompare(String(b.occurred_at)));
      st.river.notes = notes;
      st.river.atts = {};
      render("reflow");
      // 附件缩略后台补齐：部分失败不阻断河流渲染（§6.2 部分失败不阻断）
      const need = notes.filter((n) => n.attachment_count > 0);
      if (need.length) {
        await Promise.all(need.map(async (n) => {
          try {
            const r = await invoke("project_attachments", { noteId: n.id });
            st.river.atts[n.id] = r.attachments || [];
          } catch { st.river.atts[n.id] = null; }
        }));
        if (gen !== st.river.gen) return;
        render("reflow");
      }
    } catch (e) {
      if (gen !== st.river.gen) return;
      st.river.error = String(e && e.message ? e.message : e);
      render("reflow");
    } finally {
      if (gen === st.river.gen) st.river.loading = false;
    }
  }

  // ── 视图（app.js 的 viewProject 只调这里） ──────────────────────────────
  PV.view = function view() {
    const head = `
      <div class="pv-head">
        <div class="pv-head-txt">
          <h2>跟踪</h2>
        </div>
        <span style="flex:1"></span>
        ${st.projects && st.projects.length ? '<button class="btn btn--ghost pv-record-top" id="pv-record-top">新增动作</button>' : ""}
        <button class="btn pv-new" id="pv-new">新建跟踪</button>
      </div>`;
    if (st.error) return head + errCard(st.error);
    if (st.projects === null) return head + (st.skeleton ? skeleton() : `<div class="pv-list" style="min-height:120px"></div>`);
    if (st.projects.length === 0) return head + emptyCard();
    // §3.1 三段式：标题行 → Bento 摘要带 → 分段控件三视图（全年河流默认）
    return head + bento() + segBar() + subBody();
  };

  /** 分段控件之后的视图主体：river（河流，默认）/ timeline（显示名「列表」）/
   *  todo（v3.5.2 待办页签：本体仍是 todo-views.js 的 __TV，只换承载位置）。
   *  v3.5.18：原 list 分支（筛选条 + 项目行）随「原列表内容取消」一并退役。
   *  页签正文包一层 `#pv-todo-body`：待办模块的刷新只换这一段，不重排整页。 */
  function subBody() {
    if (st.sub === "todo") return `<div id="pv-todo-body">${window.__TV ? window.__TV.viewTab() : todoMissing()}</div>`;
    if (st.sub === "timeline") return tlView();
    return riverView();
  }

  /** 待办模块缺失时的降级（与 app.js viewProject 的缺模块口径一致，不静默空白）。 */
  const todoMissing = () => `
    <div class="pv-empty">
      <h3>待办模块未加载</h3>
      <p>todo-views.js 缺失，待办页签取不到本体；其余页签不受影响。</p>
    </div>`;

  const errCard = (msg) => `
    <div class="pv-err">
      <h3>读取本地数据失败</h3>
      <p class="pv-err-code">${esc(msg).slice(0, 200)}</p>
      <div class="pv-err-acts">
        <button class="btn" id="pv-retry">重试</button>
        <button class="btn btn--ghost pv-go-diag">查看诊断</button>
      </div>
    </div>`;

  const skeleton = () => `
    <div class="pv-list" aria-busy="true">
      <div class="pv-skel"></div><div class="pv-skel"></div><div class="pv-skel"></div>
    </div>`;

  /** §3.1 真零空态（文案逐字取自规格；不显示示例项目、不显示 0 项统计卡）。
   *  W4 增补 §5.3「河流未起」三步引导与尾注——河流不预置任何月份节点，
   *  首笔真实记录落库后自动生长当月节点 + 动作卡。 */
  const emptyCard = () => `
    <div class="pv-empty">
      <h3>从零开始，先建一条跟踪</h3>
      <p>跟踪库为空。新建一条跟踪、记一次过程记录，全年河流、待办与提醒都会随真实操作长出来；网点与招标可在对应版块恢复采集快照。</p>
      <div class="pv-steps">
        <span class="pv-steps-title">河流未起</span>
        <div class="pv-step"><b>01</b><span><i>新建跟踪</i>给项目一个名字、阶段与计划日期</span></div>
        <div class="pv-step"><b>02</b><span><i>记录过程动作</i>时间、地点、内容、照片与附件</span></div>
        <div class="pv-step"><b>03</b><span><i>河流自动归月</i>月份节点、当月小结与卷首语同步更新</span></div>
      </div>
      <div class="pv-empty-acts">
        <button class="btn" id="pv-new">新建跟踪</button>
        <button class="btn btn--ghost" id="pv-go-intel">先建跟踪项目</button>
      </div>
      <p class="rv-note">每一次保存的过程记录，都会成为河上的一张卡片；没有照片就不显示照片位。</p>
    </div>`;

  // ── v3.5.18 退役：原「列表」子视图（筛选条 + 项目行）─────────────────────────
  //  2026-12-19 用户「原列表内容取消，现时间线名称改为列表」：分段控件不再保留原
  //  「列表」页签（跨项目项目行），改由原「时间线」承载、显示名改为「列表」。
  //  筛选条（状态 / 地区 / 关键词）与项目行（.pv-row / .pv-count）只服务那一个页签，
  //  一并退役，不留不可达的死入口。数据层不动：project_list 仍驱动列表页签的项目
  //  选择与记录计数，抽屉/河流/建档流程均不改口径（W8：只清入口、不清数据）。

  // ── Bento 摘要带（§3.1 三段式第二段；卷首语规格见 §5.3）──────────────────
  // 卷首语是叙述不是考核（§5.3「不要做成 KPI 墙」）：数字全部真实统计，
  // 无数据时不出现在句中（不写「0 次」，§5.3）。
  // 三栏口径取舍：§3.1 实测为网点/舆情/待办（跨版块数据源），§5.3 实测为
  // 动作数/活跃项目/带照片记录（本版块内聚合）。W4 采用 §5.3 口径——任务版块
  // Bento 不耦合监控/情报/待办的数据读取；§3.1 跨版块三栏待定夺，PR 说明有标注。
  function bento() {
    const rn = st.river.notes;
    if (rn === null) return `<div class="pv-bento"><div class="pv-skel pv-skel--lead"></div></div>`;
    // v3.5.20：概览条删除后 months / curMonth 不再有消费方，一并去掉（不留在渲染路径里当死变量）。
    const activeProjects = [...new Set(rn.map((n) => n.__p.id))].length;
    const withAtt = rn.filter((n) => n.attachment_count > 0);
    const attsPending = withAtt.some((n) => !Object.prototype.hasOwnProperty.call(st.river.atts, n.id));
    const photoCount = rn.filter((n) => (st.river.atts[n.id] || []).some((a) => isImgExt(a.ext))).length;
    // v3.5.20（2026-12-19 用户「框内内容删除」）：概览条整块下线，sentence / meta 一并去掉；
    // 下面三张统计卡（动作数 / 活跃项目 / 带照片记录）保留。
    const cards = rn.length ? `
      <div class="pv-bento-cards">
        <div class="pv-bento-card"><span>动作数</span><b>${rn.length}</b></div>
        <div class="pv-bento-card"><span>活跃项目</span><b>${activeProjects}</b></div>
        <div class="pv-bento-card"><span>带照片记录</span><b>${attsPending ? "…" : String(photoCount)}</b></div>
      </div>` : ""; // §6.1 铁律②：真零空态统计卡整块隐藏
    return `
      <div class="pv-bento">
        ${cards}
      </div>`;
  }

  // ── 分段控件（v3.5.18：全年河流（默认）/ 列表（原时间线）/ 待办）────────────────
  //    v3.5.18（2026-12-19 用户「原列表内容取消，现时间线名称改为列表」）：原「列表」
  //    页签（跨项目项目行）取消；原「时间线」页签改名「列表」。三页签并列、切换只改渲染面。
  function segBar() {
    const seg = (key, zh) => `<button class="pv-seg-btn${st.sub === key ? " is-on" : ""}" data-sub="${key}" role="tab" aria-selected="${st.sub === key}">${zh}</button>`;
    return `<div class="pv-seg" role="tablist">${seg("river", "全年河流")}${seg("timeline", "列表")}${seg("todo", "待办")}</div>`;
  }

  // ── 全年总览 · 纵向时间河流（§5.3 第 14 轮口径）────────────────────────
  // 三态不降级（§6.1 铁律③）：读取失败 ≠ 河流未起/等待——错误卡有重试与诊断，
  // 永远不把读取失败伪装成「还没有记录」。
  function riverView() {
    if (st.river.error) return `
      <div class="pv-err">
        <h3>读取全年记录失败</h3>
        <p class="pv-err-code">${esc(st.river.error).slice(0, 200)}</p>
        <div class="pv-err-acts">
          <button class="btn" id="pv-rv-retry">重试</button>
          <button class="btn btn--ghost pv-go-diag">查看诊断</button>
        </div>
      </div>`;
    const rn = st.river.notes;
    if (rn === null) return riverSkeleton();
    if (!rn.length) return riverWaitCard();
    return riverStream(rn);
  }

  // §5.3 加载态：河流主干骨架（竖向渐变灰带）+ 2 个月份节点骨架（卷首语灰条由 bento() 渲染）
  const riverSkeleton = () => `
    <div class="rv-skel" aria-busy="true">
      <span class="rv-skel-trunk" aria-hidden="true"></span>
      <div class="rv-skel-node"></div>
      <div class="rv-skel-node"></div>
    </div>`;

  // §5.3「有任务无记录」态（文案逐字）：不显示空月份节点；卷首语位置由 bento() 以真实统计呈现
  function riverWaitCard() {
    return `
      <div class="pv-empty">
        <h3>河流等待第一笔动作</h3>
        <p>已有 ${st.projects.length} 个项目建档，还没有过程动作。打开跟踪，记下本次联系、现场勘查或作业完成，河流会从那个月自然生长。</p>
        <div class="pv-empty-acts">
          <button class="btn" id="pv-river-record">打开跟踪记过程</button>
          <button class="btn btn--ghost" id="pv-new-again">再建一条跟踪</button>
        </div>
        <p class="rv-note">每一次保存的过程记录，都会成为河上的一张卡片；没有照片就不显示照片位。</p>
      </div>`;
  }

  /** 河流主体：月份一律由真实记录归月生长（§5.3 生长规则）——不预置、不铺满
   *  12 个月、不回填 RIVER_START 之前的空月份节点；补录更早日期的记录按真实
   *  归月自然出现在起点之上（§7.4 不裁剪不虚构）。 */
  function riverStream(rn) {
    const months = new Map();
    rn.forEach((n) => {
      const k = String(n.occurred_at).slice(0, 7);
      if (!months.has(k)) months.set(k, []);
      months.get(k).push(n);
    });
    const keys = [...months.keys()].sort(); // 时间正序：最早的月份在上
    // v3.5.11：河流页导出 PNG（用户要求「河流页面增加 PNG 导出功能」）。
    // 按钮只在有记录时出现（河流等待态的按钮在 riverWaitCard 里，不给空图）。
    return `
      <div class="rv-bar">
        <span class="rv-bar-txt">${rn.length} 个动作 · ${keys.length} 个月 · 按发生时间正序</span>
        <span class="rv-bar-acts">
          <button class="btn btn--ghost btn--sm" id="pv-river-editrec" data-pick="edit" data-scope="river">编辑记录</button>
          <button class="btn btn--ghost btn--sm" id="pv-river-delrec" data-pick="delete" data-scope="river">删除记录</button>
          <button class="btn btn--ghost btn--sm" id="pv-river-png">导出 PNG</button>
        </span>
      </div>
      <div class="pv-export-note" id="pv-river-export-note" hidden></div>
      <div class="rv-river">
        <span class="rv-trunk" aria-hidden="true"></span>
        ${keys.map((k) => riverMonth(k, months.get(k))).join("")}
      </div>`;
  }

  const monthZh = (k) => {
    const [y, m] = k.split("-");
    return `${Number(y)} 年 ${Number(m)} 月`;
  };

  /** 月份节点 + 当月小结。小结由系统按当月记录自动拼接（2026-11-24 拍板：
   *  不建子表），句式「N 个动作 · 活跃项目 P1 / P2 / P3（等 N 个）」（§5.3 实测）。 */
  function riverMonth(k, items) {
    const names = [...new Set(items.map((n) => n.__p.name))];
    const namesZh = names.length <= 3
      ? names.map((x) => esc(x)).join(" / ")
      : `${names.slice(0, 3).map((x) => esc(x)).join(" / ")}（等 ${names.length} 个）`;
    return `
      <section class="rv-month">
        <div class="rv-node">
          <span class="rv-dot" aria-hidden="true"></span>
          <div class="rv-node-txt">
            <b>${monthZh(k)}</b>
            <span>${items.length} 个动作 · 活跃项目 ${namesZh}</span>
          </div>
        </div>
        <div class="rv-cards">${items.map(riverCard).join("")}</div>
      </section>`;
  }

  /** 动作卡六要素（§5.3 实测）：日期 mono 宝蓝 / 项目名 13.5px·500（点击=
   *  项目详情）/ 摘要 ≤2 行截断 / meta 行（地点 · 照片 N · 附件 N 逐项有才显示）/
   *  整卡点击穿透到该记录的详情（§2.3 档③；记录详情=抽屉内滚到该记录）。
   *  v3.5.14（2026-12-19 用户反馈「在右侧默认显示 2 张图片，能大概看清照片内容，
   *  文字向左侧收缩一些」「删除也进行同样优化」）：卡片改成「左文字 + 右两图」两栏，
   *  缩略从 6 张 58×42 改成 2 张 76×57；每条上的「编辑 / 删除」撤掉，入口收到
   *  河流顶部工具条（.rv-bar-acts）一次点击 + 记录选择器。 */
  function riverCard(n) {
    const list = st.river.atts[n.id];
    const imgs = Array.isArray(list) ? list.filter((a) => isImgExt(a.ext)) : [];
    const files = Array.isArray(list) ? list.filter((a) => !isImgExt(a.ext)) : [];
    const t = timePart(n.occurred_at);
    const meta = [
      n.place ? esc(n.place) : "",
      n.people ? `对接：${esc(n.people)}` : "",
      imgs.length ? `照片 ${imgs.length}` : "",
      files.length ? `附件 ${files.length}` : "",
    ].filter(Boolean).join(" · ");
    const shown = imgs.slice(0, 2);
    const more = imgs.length - shown.length;
    const shots = shown.length
      ? `<div class="rv-shots">${shown.map((a, i) => {
          const src = attSrc(a, dataDirCache);
          const badge = i === shown.length - 1 && more > 0
            ? `<span class="rv-thumb-more" aria-hidden="true">+${more}</span>` : "";
          return `<span class="rv-shot" data-view="${esc(a.id)}" title="${esc(a.file_name)}">
            ${src
              ? `<img class="rv-thumb" src="${esc(src)}" alt="${esc(a.file_name)}"
                   onerror="this.replaceWith(Object.assign(document.createElement('span'),{className:'rv-thumb rv-thumb--miss',textContent:'缺失'}))">`
              : `<span class="rv-thumb rv-thumb--miss">缺失</span>`}${badge}</span>`;
        }).join("")}</div>`
      : "";
    st.noteIndex.set(n.id, n); // v3.5.8：河流动作卡也要能直接改日期 / 时刻（现在经顶部选择器）
    // v3.5.13：建档记录在河流里也单独一类——右上角「建档」标签 + 项目背景键值行
    const build = isBuildNote(n);
    return `
      <article class="rv-card${build ? " rv-card--build" : ""}" data-id="${esc(n.__p.id)}" data-note="${esc(n.id)}" role="button" tabindex="0">
        <div class="rv-top">
          <time class="rv-date">${esc(datePart(n.occurred_at))}${t ? " " + esc(t) : ""}</time>
          ${build ? '<span class="rv-build-tag">建档</span>' : ""}
        </div>
        <div class="rv-body-row">
          <div class="rv-main">
            <h4 class="rv-proj" data-id="${esc(n.__p.id)}">${esc(n.__p.name)}</h4>
            ${build ? buildBgHtml(n, true) : (n.body ? `<p class="rv-body">${esc(n.body)}</p>` : "")}
            ${meta ? `<p class="rv-meta">${meta}</p>` : ""}
          </div>
          ${shots}
        </div>
      </article>`;
  }

  // ── 列表视图（v3.5.18：原「时间线」页签改名「列表」；内部 key 仍为 timeline）──
  //    §5.2 口径不变：范围=单个项目，头部 = 项目选择 + 「项目名 · N 条」。
  function tlView() {
    const rn = st.river.notes;
    if (rn === null) return riverSkeleton();
    if (!st.projects.some((d) => d.project.id === st.tl.projectId)) {
      const cand = st.projects.find((d) => d.note_count > 0) || st.projects[0];
      st.tl.projectId = cand.project.id; // 默认选有记录的项目（ProjectDigest.note_count）
    }
    const cur = st.projects.find((d) => d.project.id === st.tl.projectId);
    const opts = st.projects.map((d) => `<option value="${esc(d.project.id)}"${d.project.id === st.tl.projectId ? " selected" : ""}>${esc(d.project.name)}</option>`).join("");
    const notes = rn.filter((n) => n.__p.id === st.tl.projectId);
    const head = `
      <div class="pv-tl-head">
        <select class="pv-f" id="pv-tl-proj" aria-label="列表项目">${opts}</select>
        ${notes.length ? `<span class="mini">${esc(cur.project.name)} · ${notes.length} 条</span>` : ""}
        ${notes.length ? `<span style="flex:1"></span>
          <span class="pv-tl-acts">
            <button class="btn btn--sm btn--ghost" id="pv-tl-editrec" data-pick="edit" data-scope="timeline">编辑记录</button>
            <button class="btn btn--sm btn--ghost" id="pv-tl-delrec" data-pick="delete" data-scope="timeline">删除记录</button>
            <button class="btn btn--sm btn--ghost" id="pv-tl-export">导出 PNG</button>
          </span>` : ""}
      </div>
      <div class="pv-export-note" id="pv-tl-export-note"${notes.length ? " hidden" : ""}>${notes.length ? "" : "该项目还没有过程记录，不能导出 PNG"}</div>`;
    if (!notes.length) return head + `
      <div class="pv-empty">
        <h3>列表还没有记录</h3>
        <p>该项目还没有过程动作。记下第一次联系或现场勘查，列表会从这里开始。</p>
        <div class="pv-empty-acts"><button class="btn" id="pv-tl-record">记录过程</button></div>
      </div>`;
    return head + tlFolded(notes, st.river.atts, null);
  }

  /** §5.2：本地数据一次读完；超过 TL_FOLD_LIMIT(200) 条按月折叠——当月展开、
   *  往月折叠，折叠头「月份 · N 条」。≤200 条整列渲染（与 W3 抽屉时间线同构）。 */
  function tlFolded(notes, atts, highlightId) {
    if (notes.length <= TL_FOLD_LIMIT) return timeLine(notes, atts, highlightId);
    const curKey = `${new Date().getFullYear()}-${String(new Date().getMonth() + 1).padStart(2, "0")}`;
    const groups = new Map();
    notes.forEach((n) => {
      const k = String(n.occurred_at).slice(0, 7);
      if (!groups.has(k)) groups.set(k, []);
      groups.get(k).push(n);
    });
    return [...groups.keys()].sort().reverse().map((k) => {
      const items = groups.get(k);
      const hasHl = highlightId && items.some((n) => n.id === highlightId);
      return `<details class="pv-tl-fold"${k === curKey || hasHl ? " open" : ""}>
        <summary>${monthZh(k)} · ${items.length} 条</summary>
        ${timeLine(items, atts, highlightId)}
      </details>`;
    }).join("");
  }

  // ── 事件绑定（app.js 的 bindView project 分支只调这里） ─────────────────
  /** 外部写入后置脏：招标版块「转跟踪」成功时调用，使下次进入本视图重拉
   *  项目列表与河流。v3.5.4 只有首载 `if (!st.loaded) load()`，转过跟踪再
   *  切过来看到的还是旧的空河流（用户感知就是「河流没有任何记录更新」）。 */
  PV.markDirty = function markDirty() {
    st.loaded = false;
    st.projects = null;
    st.river.notes = null;
    st.river.error = null;
  };

  PV.bind = function bind() {
    if (!st.loaded && !st.loading) load();
    if (st.loaded && st.river.notes === null && !st.river.loading && !st.river.error) loadRiver();
    $("#pv-new")?.addEventListener("click", () => openNewTask());
    // v3.5.7：头部常驻「记录过程」——河流有记录后也要一眼能找到录入入口。
    // 只有一个项目时默认选中它，多项目时在弹层里选归属项目。
    $("#pv-record-top")?.addEventListener("click", () => {
      const only = st.projects && st.projects.length === 1 ? st.projects[0].project.id : "";
      openNoteModal({ mode: "note", projectId: only });
    });
    $("#pv-go-intel")?.addEventListener("click", () => gotoView("intel"));
    $("#pv-retry")?.addEventListener("click", () => { st.error = null; st.loaded = false; load(); });
    $all(".pv-go-diag").forEach((b) => b.addEventListener("click", () => gotoView("settings")));
    // v3.5.18：原「列表」页签的筛选条（.pv-f[data-f]）与项目行（.pv-row / .pv-count）
    // 已随页签一起退役，这里不再挂通用监听；列表页签的项目选择框（#pv-tl-proj）走
    // 自己的 change 监听（在下方「列表视图」段），不依赖 `.pv-f` 通用循环。
    // 分段控件：页签切换只改渲染面（不改数据、不改任务池）
    //  v3.5.2：待办页签——切换时告诉待办模块宿主换成页签（它据此只刷正文段）
    $all(".pv-seg-btn").forEach((b) => b.addEventListener("click", () => {
      if (st.sub !== b.dataset.sub) {
        st.sub = b.dataset.sub;
        if (st.sub === "todo" && window.__TV) window.__TV.viewTab(); // 同步宿主态（不重复渲染）
        render("reflow");
      }
    }));
    // §5.3 河流：错误重试只重取聚合（读取失败 ≠ 空态）；空态引导按钮
    $("#pv-rv-retry")?.addEventListener("click", () => { st.river.error = null; st.river.notes = null; loadRiver(); });
    // v3.5.11：河流页导出 PNG（跨项目、按月），与抽屉/时间线同一套落盘通道
    bindRiverExport($("#pv-river-png"), $("#pv-river-export-note"));
    $("#pv-river-record")?.addEventListener("click", () => openNoteModal({ mode: "note" }));
    $("#pv-new-again")?.addEventListener("click", () => openNewTask());
    // 列表视图（原时间线）：项目切换与「记录过程」
    $("#pv-tl-proj")?.addEventListener("change", (e) => { st.tl.projectId = e.target.value; render("reflow"); });
    $("#pv-tl-record")?.addEventListener("click", () => openNoteModal({ mode: "note", projectId: st.tl.projectId }));
    // v3.5.4 · A11：列表视图顶部导出 PNG（与抽屉同一实现，均走 __PE + 后端落盘）
    bindExportButton($("#pv-tl-export"), $("#pv-tl-export-note"), st.tl.projectId);
    // §5.3 动作卡：整卡点开穿透到该记录的详情（抽屉滚到该记录）；
    // 项目名单独点开 = 项目详情；缩略点击走图片预览层（下方全局 handler）。
    $all(".rv-card").forEach((el) => {
      const openNote = () => openDrawer(el.dataset.id).then(() => updateDrawer(el.dataset.note));
      el.addEventListener("click", (e) => {
        if (e.target.closest("[data-view]")) return; // v3.5.14：缩略点击走预览层，别顺带打开抽屉（每条已无编辑/删除按钮）
        if (e.target.closest(".rv-proj")) { openDrawer(el.dataset.id); return; }
        openNote();
      });
      el.addEventListener("keydown", (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); openNote(); } });
    });
  };

  /* v3.5.15（2026-12-19 用户反馈「照片大小要按红框比例，图片大小根据文字换行总高度
   * 自适应调整」）：缩略不再写死 76×57 / 88×66，改为
   *   ① 比例固定 4:3——量用户红框 322×240 ≈ 1.34，与照片横构图一致；
   *   ② 高度取「同一屏内各条记录文字列实测高度」的最大值（日期 / 标题 / 正文换行 /
   *      元信息全算），下限 56px、上限 240px，避免一条超长正文把照片顶到卡片外；
   *   ③ 两张照片合计不超过卡片内容宽的 46%，超了按比例整体降高，
   *      保证文字列仍有可读宽度（抽屉 509px 宽时靠这条兜底）。
   * 缓存键 = 屏 + 卡片内容宽 + 卡片条数 + 文字总字数：文字列被照片挤窄会改变行数，
   * 若每帧重算会来回抖动，缓存住上一次结论，只有换屏 / 换宽度 / 换内容才重算。
   *  v3.5.16（2026-12-19 用户反馈「为了统一美观，取最大值行不行的通」）：不再每条
   *  记录各算各的高度——同一屏内先算出每条记录各自需要的文字高度与宽度上限，取
   *  「最大文字高度」作为全屏统一高度，再用最窄那张卡的 46% 宽度上限压住，保证
   *  任何一条的文字列都不被照片吃掉。于是同一屏里所有照片尺寸完全一致。 */
  const SHOT_RATIO = 4 / 3;
  const SHOT_GAP = 6;
  const SHOT_MIN_H = 56;
  const SHOT_MAX_H = 240;
  const SHOT_BLOCK_MAX = 0.46;
  const shotMemo = new Map();

  /** 分屏：抽屉（三个页签共用一屏）、时间线页、河流页各自统一，互不牵连。 */
  function shotScope(card) {
    if (card.closest(".pv-drawer-body")) return "drawer";
    if (card.classList.contains("pv-tl-card")) return "timeline";
    return "river";
  }

  function syncShots() {
    const groups = new Map();
    $all(".pv-tl-card, .rv-card").forEach((card) => {
      const main = card.querySelector(".pv-tl-main, .rv-main");
      const shots = card.querySelector(".pv-tl-shots, .rv-shots");
      if (!main || !shots) return;
      const cells = shots.querySelectorAll(".pv-tl-shot, .rv-shot");
      if (!cells.length) return;
      const cs = getComputedStyle(card);
      const innerW = card.clientWidth - parseFloat(cs.paddingLeft || "0") - parseFloat(cs.paddingRight || "0");
      if (!(innerW > 0)) return;
      const g = shotScope(card);
      if (!groups.has(g)) groups.set(g, []);
      groups.get(g).push({ main, shots, cells, innerW, chars: (main.textContent || "").length });
    });
    groups.forEach((rows, g) => {
      const minInnerW = Math.min(...rows.map((r) => r.innerW));
      const chars = rows.reduce((s, r) => s + r.chars, 0);
      const key = `${g}|${Math.round(minInnerW)}|${rows.length}|${chars}`;
      let h = shotMemo.get(key);
      if (h == null) {
        const textH = Math.max(...rows.map((r) => r.main.getBoundingClientRect().height));
        const caps = rows.map((r) => {
          const n = r.cells.length;
          const capW = (r.innerW * SHOT_BLOCK_MAX - SHOT_GAP * (n - 1)) / n;
          return capW / SHOT_RATIO;
        });
        h = Math.round(Math.max(SHOT_MIN_H, Math.min(SHOT_MAX_H, textH, Math.min(...caps))));
        shotMemo.set(key, h);
      }
      const w = Math.round(h * SHOT_RATIO);
      rows.forEach((r) => {
        r.shots.style.setProperty("--shot-w", `${w}px`);
        r.shots.style.setProperty("--shot-h", `${h}px`);
      });
    });
  }

  /* v3.5.16：窗口尺寸变化后重新量一次（统一高度是按卡宽算的，窗口变窄要让 46% 上限
   *  重新生效；不重算也能用，但照片块会占到近半屏宽）。 */
  let shotResizeTimer = null;
  window.addEventListener("resize", () => {
    if (shotResizeTimer) clearTimeout(shotResizeTimer);
    shotResizeTimer = setTimeout(syncShots, 120);
  });

  /** app.js render() 每帧调用：切走任务版块时拆除本模块浮层（reflow 同视图不拆）。 */
  PV.sync = function sync(view) {
    if (view !== "project") { closeAllOverlays(); return; }
    syncShots();
  };

  /** v3.5.2 · 跟踪页整页重渲染钩子：待办页签里的「详情 / 返回」是整页形态
   *  （详情一级页有返回条、无分段控件），只换页签正文段不足以表达。
   *  由 app.js 注入 render，本模块不自己再造一套渲染与动画。 */
  PV.setRender = function setRender(fn) { PV.__render = fn; };
  PV.renderPage = function renderPage(mode) {
    if (typeof PV.__render === "function") PV.__render(mode || "reflow");
  };

  /** 待办页签是否正在前台（供待办模块判断「这次渲染该不该拆浮层」）。 */
  PV.inTodoTab = function inTodoTab() { return st.sub === "todo"; };

  /** v3.5.2 · 深链落到待办页签：导航「待办」项删除后，仍指向 todo 的通知主操作
   *  / 历史深链由 app.js gotoView 转到本页，这里只负责把页签切到「待办」。 */
  PV.openTodoTab = function openTodoTab() { st.sub = "todo"; };

  /** W5 待办版块穿透（§2.3）：待办行点项目名 → 打开该项目详情抽屉。 */
  PV.openProjectById = function openProjectById(id) {
    return openDrawer(id);
  };

  /** W5 §5.4 第二处建档入口：待办详情页顶部「手动建档」——与任务版块同一弹层
   *  （openNoteModal mode=create），不出现第二个长得不一样的建档窗；
   *  afterCreate 钩子在建档成功后回调，由待办侧生成一条指向该项目的待办。 */
  PV.openCreateModal = function openCreateModal(cfg) {
    openNoteModal({ mode: "create", afterCreate: cfg?.afterCreate });
  };

  // ── 浮层骨架（遮罩按 §1.3：rgba(20,32,54,.34) + blur(5px)） ─────────────
  function overlay(cls, inner) {
    const mask = document.createElement("div");
    mask.className = `pv-mask ${cls}`;
    mask.innerHTML = inner;
    document.body.appendChild(mask);
    return mask;
  }
  function closeAllOverlays() {
    $all(".pv-mask").forEach((m) => m.remove());
    if (st.drawer) st.drawer = null;
  }

  // ── v3.5.13 · 危险动作二次确认（2026-12-19 用户反馈「只有新建没有删除功能」）──
  // 删除记录 / 删除项目共用一个确认浮层：不用 window.confirm（WebView 里样式不可控、
  // 也测不到），沿用同一套 pv-mask + pv-modal 骨架。失败就留在窗里把原因写在红字上，
  // 不关窗、不吞错。删除是软删（后端写 deleted_at），数据仍留在本地库里。
  function confirmDanger(cfg) {
    const own = overlay("pv-modal-mask", `
      <div class="pv-modal pv-modal--confirm" role="dialog" aria-label="${esc(cfg.title)}">
        <header class="pv-modal-head"><h3>${esc(cfg.title)}</h3>
          <button class="pv-x" id="pv-c-close" aria-label="关闭">×</button></header>
        <div class="pv-modal-body"><p class="pv-confirm-txt">${esc(cfg.body)}</p></div>
        <footer class="pv-modal-foot">
          <em class="pv-form-err" id="pv-c-err"></em>
          <button class="btn btn--ghost" id="pv-c-cancel">取消</button>
          <button class="btn btn--danger" id="pv-c-ok">${esc(cfg.okText || "确认删除")}</button>
        </footer>
      </div>`);
    const close = () => own.remove();
    own.querySelector("#pv-c-close").addEventListener("click", close);
    own.querySelector("#pv-c-cancel").addEventListener("click", close);
    own.addEventListener("mousedown", (e) => { if (e.target === own) close(); });
    const ok = own.querySelector("#pv-c-ok");
    const err = own.querySelector("#pv-c-err");
    ok.addEventListener("click", async () => {
      if (ok.disabled) return;
      ok.disabled = true;
      const label = ok.textContent;
      ok.textContent = "处理中…";
      err.textContent = "";
      try {
        await cfg.run();
        close();
        if (cfg.after) cfg.after();
      } catch (e) {
        err.textContent = "删除失败：" + (e && e.message ? e.message : String(e));
        ok.disabled = false;
        ok.textContent = label;
      }
    });
  }

  /** 删除后重读：项目列表与河流一并作废重取（load 内部会重拉河流）；
   *  抽屉若还开着（删的是记录）按同一项目重开到最新记录，删项目时 drawerId 传空。 */
  function reloadAfterDelete(drawerId) {
    st.loaded = false; st.projects = null; st.river.notes = null;
    load().then(() => { if (drawerId) openDrawer(drawerId); });
  }

  // Esc 关闭最上层浮层（一个监听器，随最上层浮层逐层退）
  document.addEventListener("keydown", (e) => {
    if (e.key !== "Escape") return;
    const masks = $all(".pv-mask");
    if (!masks.length) return;
    e.preventDefault();
    const top = masks[masks.length - 1];
    if (top.classList.contains("pv-viewer")) { top.remove(); return; }
    if (top.classList.contains("pv-drawer-mask")) { top.remove(); st.drawer = null; return; }
    // 弹层（记录 / 建档 / 新建任务 / 向导）：取消不执行任何写操作
    top.remove();
  });

  // ── 项目详情抽屉（§3.1：右滑 560px，磨砂档④；字段区 + 过程记录区 + 时间线预览） ──
  async function openDrawer(id) {
    // 重复打开另一项目时，先拆掉旧浮层，避免叠加多层遮罩。
    $all(".pv-drawer-mask").forEach((m) => m.remove());
    st.drawer = { id, project: null, notes: null, atts: {}, err: null };
    const mask = overlay("pv-drawer-mask", `
      <aside class="pv-drawer" role="dialog" aria-label="项目详情">
        <div class="pv-drawer-body pv-drawer-loading">读取项目…</div>
      </aside>`);
    mask.addEventListener("mousedown", (e) => { if (e.target === mask) { mask.remove(); st.drawer = null; } });
    try {
      const [pg, nt] = await Promise.all([
        invoke("project_get", { id }),
        invoke("project_notes", { projectId: id }),
        ensureDataDir(), // 缩略图要拼绝对路径（asset 协议），先就绪再渲染
      ]);
      if (!st.drawer || st.drawer.id !== id) return; // 已被关闭/切换
      st.drawer.project = pg.project;
      st.drawer.notes = nt.notes || [];
      const need = st.drawer.notes.filter((n) => n.attachment_count > 0);
      await Promise.all(need.map(async (n) => {
        try {
          const r = await invoke("project_attachments", { noteId: n.id });
          st.drawer.atts[n.id] = r.attachments || [];
        } catch { st.drawer.atts[n.id] = null; } // 缩略缺失按 §6.2 部分失败口径处理
      }));
      if (!st.drawer || st.drawer.id !== id) return;
      updateDrawer();
    } catch (e) {
      if (st.drawer && st.drawer.id === id) {
        st.drawer.err = String(e);
        updateDrawer();
      }
    }
  }

  function drawerEl() { return document.querySelector(".pv-drawer"); }

  function updateDrawer(highlightId) {
    const el = drawerEl();
    if (!el || !st.drawer) return;
    const d = st.drawer;
    if (d.err) {
      el.innerHTML = `<div class="pv-drawer-body">${errCard(d.err)}
        <button class="btn btn--ghost" id="pv-drawer-close">关闭</button></div>`;
      bindDrawerShell(el);
      return;
    }
    if (!d.project) return; // 仍在读取
    const p = d.project;
    const warn = endWarn(p);
    const fieldRow = (k, v) => v ? `<div class="pv-fld"><span>${k}</span><b>${esc(v)}</b></div>` : "";
    const notesHtml = !d.notes.length
      ? `<div class="pv-none">还没有过程记录</div>
         <div class="pv-none-act"><button class="btn btn--sm" id="pv-record-first">记录第一次动作</button></div>`
      : tlFolded(d.notes, d.atts, highlightId);
    el.innerHTML = `
      <header class="pv-drawer-head">
        <span class="pv-badge pv-badge--${esc(p.stage)}">${esc(STAGE_ZH[p.stage] || p.stage)}</span>
        <h3 class="pv-drawer-name">${esc(p.name)}</h3>
        ${warn === "over" ? '<span class="pv-flag pv-flag--danger">逾期</span>' : warn === "due" ? '<span class="pv-flag pv-flag--warn">临期</span>' : ""}
        <span class="pv-drawer-acts">
          <button class="btn btn--ghost btn--sm" id="pv-export-png"${d.notes.length ? "" : ' disabled title="该项目还没有过程记录，不能导出"'}>导出 PNG</button>
          <button class="btn btn--ghost btn--sm" id="pv-drawer-create">手动建档</button>
          <button class="pv-x" id="pv-drawer-close" aria-label="关闭">×</button>
        </span>
      </header>
      <div class="pv-drawer-body">
        <section class="pv-fields">
          ${fieldRow("客户", p.client)}${fieldRow("地区", p.area)}${fieldRow("负责人", p.owner)}
          ${fieldRow("计划开始", p.start_date ? dateZh(p.start_date) : "")}${fieldRow("预期结束", p.expect_end_date ? dateZh(p.expect_end_date) : "")}
          ${p.summary ? `<div class="pv-fld pv-fld--full"><span>简介</span><b>${esc(p.summary)}</b></div>` : ""}
          ${originRows(p)}
        </section>
        <div class="pv-export-note" id="pv-export-note"${d.notes.length ? " hidden" : ""}>${d.notes.length ? "" : "该项目还没有过程记录，不能导出 PNG"}</div>
        <section class="pv-notes">
          <h4 class="pv-notes-h">过程记录 <span class="mini">${d.notes.length} 条</span>
            ${d.notes.length ? `<span class="pv-notes-acts">
              <button class="btn btn--ghost btn--sm" id="pv-drawer-editrec" data-pick="edit" data-scope="project">编辑记录</button>
              <button class="btn btn--ghost btn--sm" id="pv-drawer-delrec" data-pick="delete" data-scope="project">删除记录</button>
            </span>` : ""}
          </h4>
          ${notesHtml}
        </section>
      </div>
      <footer class="pv-drawer-foot">
        <button class="btn btn--ghost pv-danger-btn" id="pv-project-del">删除项目</button>
        <button class="btn" id="pv-record">记录过程</button>
      </footer>`;
    bindDrawerShell(el);
    syncShots(); // v3.5.15：抽屉里的照片也按文字高度自适应（抽屉不经过 app.js 的 render 钩子）
    if (highlightId) {
      const row = el.querySelector(`[data-note="${esc(highlightId)}"]`);
      if (row) { row.classList.add("pv-new"); row.scrollIntoView({ block: "center" }); setTimeout(() => row.classList.remove("pv-new"), 1500); }
    }
  }

  function bindDrawerShell(el) {
    el.querySelector("#pv-drawer-close")?.addEventListener("click", () => { el.closest(".pv-mask").remove(); st.drawer = null; });
    el.querySelector("#pv-drawer-create")?.addEventListener("click", () => openNoteModal({ mode: "create" })); // §5.4：抽屉顶部右侧手动建档
    // v3.5.4 · A10/A11：抽屉顶部导出 PNG（无记录时按钮已 disabled，不给出可点空态）
    bindExportButton(el.querySelector("#pv-export-png"), el.querySelector("#pv-export-note"), st.drawer?.project?.id);
    el.querySelector("#pv-record")?.addEventListener("click", () => openNoteModal({ mode: "note", projectId: st.drawer?.project?.id }));
    el.querySelector("#pv-record-first")?.addEventListener("click", () => openNoteModal({ mode: "note", projectId: st.drawer?.project?.id }));
    // v3.5.13（2026-12-19 用户反馈「只有新建没有删除功能」）：项目详情底部「删除项目」
    el.querySelector("#pv-project-del")?.addEventListener("click", () => {
      const p = st.drawer?.project;
      if (!p) return;
      confirmDanger({
        title: "删除项目",
        body: `「${p.name}」会从列表和河流里消失。项目数据仍保留在本地库里（不物理清除），它的过程记录也一并隐藏。`,
        okText: "确认删除",
        run: async () => {
          const r = await invoke("project_delete", { id: p.id, actor: "ui" });
          if (!r || !r.deleted) throw new Error("该项目可能已被删除");
        },
        after: () => {
          // 抽屉先拆掉再重读：项目没了，抽屉再按 id 重开只会报「项目不存在」
          const mask = drawerEl()?.closest(".pv-mask");
          if (mask) mask.remove();
          st.drawer = null;
          toast("项目已删除");
          reloadAfterDelete();
        },
      });
    });
  }

  /** 标题是否只是正文的前缀（建档时标题默认取正文首行前 40 字）——是则不再单独渲染标题，
   *  否则同一句话会在标题行与正文各印一遍（2026-12-19 用户反馈「内容重复」）。 */
  function titleInBody(n) {
    const t = String((n && n.title) || "").trim();
    const b = String((n && n.body) || "").trim();
    if (!t || !b) return false;
    return b.startsWith(t);
  }

  // ── v3.5.13 · 建档记录单独一类（2026-12-19 用户反馈「建档的第一条能区分开来吗，
  //    项目背景等内容」）────────────────────────────────────────────────────
  // 后端在建档 / 转跟踪时写一条里程碑（标题「手动建档」，正文六要素），它记录的其实是
  // **项目背景**，不是一次业务动作。以前它跟普通记录长得一样，只能从正文里自己读。
  const BUILD_TITLES = ["手动建档", "建档"];
  function isBuildNote(n) {
    if (!n || String(n.kind || "") !== "milestone") return false;
    const t = String(n.title || "").trim();
    if (BUILD_TITLES.includes(t)) return true;
    return String(n.body || "").trim().startsWith("来源：手动建档");
  }
  /** 建档正文按「键：值」逐行拆成项目背景键值对；拆不出键值返回空数组（不硬拆）。 */
  function buildRows(n) {
    const out = [];
    String((n && n.body) || "").split("\n").forEach((line) => {
      const s = line.trim();
      const i = s.indexOf("：");
      if (i <= 0 || i > 12) return;
      const k = s.slice(0, i).trim();
      const v = s.slice(i + 1).trim();
      if (k) out.push([k, v]);
    });
    return out;
  }
  /** 项目背景区：键值网格（时间线带说明、河流卡紧凑不带）。 */
  function buildBgHtml(n, compact) {
    const rows = buildRows(n);
    if (!rows.length) return "";
    return `<div class="pv-build-bg">
      ${compact ? "" : '<span class="pv-build-bg-h">项目背景（建档时录入）</span>'}
      <div class="pv-build-bg-grid">${rows.map(([k, v]) =>
        `<span class="pv-build-bg-k">${esc(k)}</span><span class="pv-build-bg-v">${v ? esc(v) : "（未填）"}</span>`).join("")}</div>
    </div>`;
  }

  /** §5.2 时间线（项目内视图）：竖线 2px + 节点 10px；日期含星期。
   *  v3.5.14（2026-12-19 用户反馈「高度可以加大一些，在右侧默认显示 2 张图片，能大概看清
   *  照片内容，文字向左侧收缩一些」）：一条记录一张两列卡——左列时间/类型/标题/正文/元信息，
   *  右列两张可辨认的缩略（88×66，超出张数打成「+N」角标，点开预览层可翻全部）。
   *  每条不再挂「编辑 / 删除」小字按钮，入口收到顶部工具条（一次点击 → 记录选择器 → 任选一条）。 */
  function timeLine(notes, atts, highlightId) {
    const asc = [...notes].sort((a, b) => a.occurred_at.localeCompare(b.occurred_at));
    return `<div class="pv-tl">${asc.map((n) => {
      const list = atts[n.id];
      const imgs = (list || []).filter((a) => isImgExt(a.ext));
      const others = (list || []).filter((a) => !isImgExt(a.ext));
      const shown = imgs.slice(0, 2);
      const more = imgs.length - shown.length;
      const shots = list === null
        ? `<div class="pv-tl-shots"><span class="pv-tl-shot pv-tl-shot--miss" title="附件列表读取失败">附件读取失败</span></div>`
        : shown.length
          ? `<div class="pv-tl-shots">${shown.map((a, i) => {
              const src = attSrc(a, dataDirCache);
              const badge = i === shown.length - 1 && more > 0
                ? `<span class="pv-tl-shot-more" aria-hidden="true">+${more}</span>` : "";
              return `<span class="pv-tl-shot" data-view="${esc(a.id)}" tabindex="0" title="${esc(a.file_name)}">
                ${src
                  ? `<img class="pv-thumb" src="${esc(src)}" alt="${esc(a.file_name)}"
                      onerror="this.replaceWith(Object.assign(document.createElement('span'),{className:'pv-thumb pv-thumb--miss',textContent:'缺失'}))">`
                  : `<span class="pv-thumb pv-thumb--miss">缺失</span>`}
                ${badge}</span>`;
            }).join("")}</div>`
          : "";
      const meta = [
        n.place ? esc(n.place) : "",
        n.people ? `对接：${esc(n.people)}` : "",
        imgs.length ? `照片 ${imgs.length}` : "",
        others.length ? `附件 ${others.length}` : "",
      ].filter(Boolean).join(" · ");
      // v3.5.8：把记录原文留在内存索引里，工具条选择器 / 编辑浮层按 id 回查（正文不进 HTML 属性）
      st.noteIndex.set(n.id, n);
      const t = timePart(n.occurred_at);
      const k = String(n.kind || "note");
      const build = isBuildNote(n);
      const kZh = build ? "建档" : (n.kind && n.kind !== "note" ? (KIND_ZH[n.kind] || n.kind) : "");
      // v3.5.11：标题与正文同源时（建档默认标题 = 正文前 40 字）只渲染正文，避免同一句话印两遍
      const showTitle = !build && Boolean(n.title) && !titleInBody(n);
      const bodyHtml = build ? buildBgHtml(n, false) : (n.body ? `<p class="pv-tl-body">${esc(n.body)}</p>` : "");
      const metaHtml = meta ? `<p class="pv-tl-meta">${meta}</p>` : "";
      return `
        <div class="pv-tl-item${highlightId === n.id ? " pv-new" : ""}" data-note="${esc(n.id)}">
          <span class="pv-tl-dot" aria-hidden="true"></span>
          <div class="pv-tl-card pv-tl-card--k-${esc(k)}${build ? " pv-tl-card--build" : ""}">
            <div class="pv-tl-main">
              <div class="pv-tl-when">
                <time class="pv-tl-date">${esc(dateZh(n.occurred_at))}${t ? " " + esc(t) : ""}</time>
                ${kZh ? `<span class="pv-tl-kind${build ? " pv-tl-kind--build" : ""}">${esc(kZh)}</span>` : ""}
              </div>
              ${showTitle ? `<b class="pv-tl-title">${esc(n.title)}</b>` : ""}
              ${bodyHtml}${metaHtml}
            </div>
            ${shots}
          </div>
        </div>`;
    }).join("")}</div>`;
  }

  // ── 图片预览层（§5.1：点击缩略进预览层，可左右切换） ──────────────────────
  function openViewer(items, idx) {
    const draw = (i) => {
      const a = items[i];
      const src = attSrc(a, dataDirCache);
      box.innerHTML = `
        <div class="pv-viewer-top">
          <span>${esc(a.file_name)} · ${i + 1}/${items.length}</span>
          <button class="pv-x" id="pv-viewer-close" aria-label="关闭">×</button>
        </div>
        ${src ? `<img class="pv-viewer-img" src="${esc(src)}" alt="${esc(a.file_name)}">` : `<div class="pv-viewer-miss">本地文件缺失</div>`}
        <div class="pv-viewer-nav">
          <button class="btn btn--ghost btn--sm" id="pv-viewer-prev" ${i === 0 ? "disabled" : ""}>上一张</button>
          <button class="btn btn--ghost btn--sm" id="pv-viewer-next" ${i === items.length - 1 ? "disabled" : ""}>下一张</button>
        </div>`;
      box.querySelector("#pv-viewer-close").onclick = () => box.remove();
      box.querySelector("#pv-viewer-prev").onclick = () => i > 0 && draw(i - 1);
      box.querySelector("#pv-viewer-next").onclick = () => i < items.length - 1 && draw(i + 1);
    };
    const box = overlay("pv-viewer", "");
    box.addEventListener("mousedown", (e) => { if (e.target === box) box.remove(); });
    draw(idx);
  }

  // ── 弹层通用件 ─────────────────────────────────────────────────────────
  const fieldHtml = (key, label, req, inner) => `
    <label class="pv-field"><span>${label}${req ? ' <i class="pv-req">*</i>' : ""}</span>${inner}
      <em class="pv-hint" data-hint="${key}"></em></label>`;

  function hintOf(root, key, msg) {
    const em = root.querySelector(`[data-hint="${key}"]`);
    if (em) em.textContent = msg || "";
  }

  /** §5.1 录入弹层。两模式共用同一套字段与校验，不因入口不同而字段不同：
   *  mode "note"   —— 记录到既有项目（抽屉 footer「记录过程」）；
   *  mode "create" —— 手动建档（§5.4：项目字段切为「新建项目」+ 项目名 + 地区）。 */
  function openNoteModal(cfg) {
    const m = {
      mode: cfg.mode, projectId: cfg.projectId || "",
      note: cfg.note || null,   // v3.5.8：mode "edit" 时的原记录
      images: [], files: [],
      saving: false,
      afterCreate: cfg.afterCreate || null, // §5.4：待办详情页建档成功钩子
    };
    const editing = m.mode === "edit";
    if (editing && m.note) m.projectId = m.note.project_id || m.projectId; // 归属项目只读展示，不让它被输入框覆盖
    const projNameOf = (id) => (st.projects || []).find((d) => d.project.id === id)?.project.name || id;
    const projOpts = () => (st.projects || [])
      .map((d) => `<option value="${esc(d.project.id)}"${d.project.id === m.projectId ? " selected" : ""}>${esc(d.project.name)}</option>`).join("");
    const own = overlay("pv-modal-mask", `
      <div class="pv-modal" role="dialog" aria-label="过程记录">
        <header class="pv-modal-head"><h3>${m.mode === "create" ? "手动建档" : editing ? "修改记录" : "记录过程"}</h3>
          <button class="pv-x" id="pv-m-close" aria-label="关闭">×</button></header>
        <div class="pv-modal-body">
          ${m.mode === "create" ? `
            ${fieldHtml("pname", "新建项目 · 项目名", true, `<input class="pv-input" data-k="pname" type="text" maxlength="80" autocomplete="off">`)}
            ${fieldHtml("parea", "地区", false, `<input class="pv-input" data-k="parea" type="text" maxlength="40" autocomplete="off">`)}` : editing ? `
            <p class="pv-modal-note">归属项目：<b>${esc(projNameOf(m.projectId))}</b>（修改记录不改归属；要换项目请删掉这条重记）</p>` : `
            ${fieldHtml("project", "归属项目", true, `<select class="pv-input" data-k="project">${projOpts()}</select>`)}
            <p class="pv-modal-note">新建项目请从项目详情抽屉右上角「手动建档」进入。</p>`}
          <div class="pv-row2">
            ${fieldHtml("date", "发生日期（可补录历史日期）", true, `<input class="pv-input" data-k="date" type="date" value="${todayStr()}">`)}
            ${fieldHtml("time", "发生时刻", false, `<input class="pv-input" data-k="time" type="time">`)}
          </div>
          ${fieldHtml("place", "地点", false, `<input class="pv-input" data-k="place" type="text" maxlength="60" autocomplete="off">`)}
          ${fieldHtml("people", "对接人 / 参与人（选填）", false, `<input class="pv-input" data-k="people" type="text" maxlength="120" autocomplete="off" placeholder="如：张局长、李科长">`)}
          ${fieldHtml("body", "动作摘要", true, `
            <textarea class="pv-input pv-body" data-k="body" rows="4" maxlength="${BODY_MAX}"></textarea>
            <span class="pv-cnt"><b data-k="cnt">0</b>/${BODY_MAX}</span>`)}
          ${editing ? "" : fieldHtml("stage", "阶段回写（选填，写回项目阶段）", false, `
            <select class="pv-input" data-k="stage">
              <option value="">不变</option>
              ${STAGES.map(([v, zh]) => `<option value="${v}">${zh}</option>`).join("")}
            </select>`)}
          <div class="pv-field">
            <span>${editing ? "追加图片" : "图片"}（选填，≤${MAX_IMAGES} 张）</span>
            <div class="pv-rec-row">
              <button class="btn btn--ghost btn--sm" id="pv-pick-img">选择图片</button>
              <div class="pv-thumbs" data-k="imgs"></div>
            </div>
          </div>
          <div class="pv-field">
            <span>附件（选填，≤${MAX_FILES} 个）</span>
            <div class="pv-rec-row">
              <button class="btn btn--ghost btn--sm" id="pv-pick-file">选择文件</button>
              <div class="pv-files" data-k="files"></div>
            </div>
          </div>
        </div>
        <footer class="pv-modal-foot">
          <em class="pv-form-err" id="pv-m-err"></em>
          <button class="btn btn--ghost" id="pv-m-cancel">取消</button>
          <button class="btn" id="pv-m-save" disabled>${editing ? "保存修改" : "保存记录"}</button>
        </footer>
      </div>`);
    const root = own.querySelector(".pv-modal");
    const err = root.querySelector("#pv-m-err");
    const save = root.querySelector("#pv-m-save");
    const val = (k) => root.querySelector(`[data-k="${k}"]`);
    // v3.5.8：编辑模式把原值带回表单。时刻用 timePart 反解——没填时刻的历史记录
    // 存的是 00:00:00 占位，这里回填空值，用户不会被一个假的「00:00」骗着保存。
    if (editing && m.note) {
      const n = m.note;
      if (val("date")) val("date").value = datePart(n.occurred_at) || todayStr();
      if (val("time")) val("time").value = timePart(n.occurred_at);
      if (val("place")) val("place").value = n.place || "";
      if (val("people")) val("people").value = n.people || "";
      if (val("body")) val("body").value = n.body || "";
      if (val("cnt")) val("cnt").textContent = String((n.body || "").length);
    }
    const curStage = () => {
      if (m.mode !== "note") return "";
      const p = st.projects?.find((d) => d.project.id === m.projectId)?.project;
      return p ? p.stage : "";
    };

    const validate = (silentOn) => {
      const body = (val("body").value || "").trim();
      const date = val("date").value;
      const name = m.mode === "create" ? (val("pname").value || "").trim() : "";
      let ok = true;
      if (m.mode === "create") {
        const dup = (st.projects || []).some((d) => d.project.name === name);
        if (!name) { ok = false; if (!silentOn) hintOf(root, "pname", "项目名必填"); }
        else if (dup) { ok = false; if (!silentOn) hintOf(root, "pname", "已有同名项目"); }
        else hintOf(root, "pname", "");
      } else if (editing) {
        // 编辑模式：归属项目不让改（m.projectId 已由原记录带入），无需读下拉
        if (!m.projectId) ok = false;
      } else {
        m.projectId = val("project").value; // 以选择为准
        if (!m.projectId) ok = false;
      }
      if (!date) { ok = false; if (!silentOn) hintOf(root, "date", "发生日期必填"); }
      else hintOf(root, "date", "");
      if (!body) { ok = false; if (!silentOn) hintOf(root, "body", "内容必填"); }
      else if (body.length > BODY_MAX) { ok = false; }
      else hintOf(root, "body", "");
      save.disabled = !ok || m.saving;
      return ok;
    };
    // §5.1 校验态：未填必填项即置禁用保存；失焦后才显示红字（不打断输入）
    ["pname", "date", "body"].forEach((k) => {
      val(k)?.addEventListener("input", () => { validate(true); if (k === "body") val("cnt").textContent = String(val("body").value.length); });
      val(k)?.addEventListener("blur", () => validate(false));
    });
    val("project")?.addEventListener("change", () => validate(true));
    validate(true);

    const drawPicks = () => {
      const box = val("imgs");
      box.innerHTML = m.images.map((f, i) => {
        const src = fileSrc(f.path);
        return `<span class="pv-thumb-wrap">
          ${src ? `<img class="pv-thumb" src="${esc(src)}" alt="${esc(f.name)}"
            onerror="this.replaceWith(Object.assign(document.createElement('span'),{className:'pv-thumb pv-thumb--miss',textContent:'预览不可用'}))">`
            : `<span class="pv-thumb pv-thumb--miss">预览不可用</span>`}
          <button class="pv-del" data-i="${i}" aria-label="移除">×</button></span>`;
      }).join("");
      box.querySelectorAll(".pv-del").forEach((b) => b.addEventListener("click", () => {
        m.images.splice(Number(b.dataset.i), 1); drawPicks();
      }));
      const fb = val("files");
      fb.innerHTML = m.files.map((f, i) => `<span class="pv-chip">${esc(f.name)}<button class="pv-del pv-del--chip" data-i="${i}" aria-label="移除">×</button></span>`).join("");
      fb.querySelectorAll(".pv-del").forEach((b) => b.addEventListener("click", () => {
        m.files.splice(Number(b.dataset.i), 1); drawPicks();
      }));
    };

    const pick = async (kind) => {
      const dlg = window.__TAURI__?.dialog;
      if (!dlg || typeof dlg.open !== "function") { err.textContent = "当前环境不支持原生文件选择器。"; return; }
      const cap = kind === "img" ? MAX_IMAGES - m.images.length : MAX_FILES - m.files.length;
      if (cap <= 0) { err.textContent = kind === "img" ? `图片已达上限 ${MAX_IMAGES} 张` : `附件已达上限 ${MAX_FILES} 个`; return; }
      try {
        const picked = await dlg.open({
          multiple: true, directory: false, title: kind === "img" ? "选择图片（可多选）" : "选择附件（可多选）",
          filters: kind === "img" ? [{ name: "图片", extensions: IMG_EXTS }] : undefined,
        });
        const arr = Array.isArray(picked) ? picked : picked ? [picked] : [];
        if (!arr.length) return;
        const list = kind === "img" ? m.images : m.files;
        arr.slice(0, cap).forEach((p) => list.push({ path: p, name: String(p).split(/[\\/]/).pop() }));
        drawPicks();
      } catch (e) { err.textContent = "选择文件失败：" + e; }
    };
    root.querySelector("#pv-pick-img").addEventListener("click", () => pick("img"));
    root.querySelector("#pv-pick-file").addEventListener("click", () => pick("file"));

    const close = () => own.remove();
    root.querySelector("#pv-m-close").onclick = close;
    root.querySelector("#pv-m-cancel").onclick = close;

    root.querySelector("#pv-m-save").addEventListener("click", async () => {
      if (!validate(false) || m.saving) return;
      m.saving = true;
      save.disabled = true;
      save.textContent = "保存中…";
      err.textContent = "";
      const createdName = m.mode === "create" ? val("pname").value.trim() : ""; // §5.4 afterCreate 钩子入参
      try {
        let projectId = m.projectId;
        if (m.mode === "create") {
          const name = val("pname").value.trim();
          const area = val("parea").value.trim() || null;
          const stageSel = val("stage").value || null;
          const r = await invoke("project_create", {
            draft: { name, client: null, area, stage: stageSel ? STAGE_SERDE[stageSel] : null, owner: null, summary: null, start_date: null, expect_end_date: null },
            year: YEAR,
          });
          projectId = r.project.id;
        }
        const body = val("body").value.trim();
        const draft = {
          project_id: projectId,
          occurred_date: val("date").value,
          occurred_time: val("time").value || null,
          title: body.split("\n")[0].slice(0, 40),
          body,
          place: val("place").value.trim() || null,
          people: val("people")?.value.trim() || null,
          kind: null,
        };
        // v3.5.8：编辑走 update（kind 传 null 表示沿用原记录的类型，不降级成普通记录）
        const saved = editing
          ? await invoke("project_note_update", { id: m.note.id, draft, actor: "ui" })
          : await invoke("project_note_create", { draft, actor: "ui" });
        const noteId = saved.note.id;
        // 附件逐个落盘（sha256 跨记录去重由后端负责；失败只计数，不回滚记录——§5.1 口径）
        let imgFail = 0, fileFail = 0;
        for (let i = 0; i < m.images.length; i++) {
          try {
            await invoke("project_attach", { noteId, sourcePath: m.images[i].path, fileName: m.images[i].name, sortNo: i });
          } catch { imgFail++; }
        }
        for (let i = 0; i < m.files.length; i++) {
          try {
            await invoke("project_attach", { noteId, sourcePath: m.files[i].path, fileName: m.files[i].name, sortNo: 100 + i });
          } catch { fileFail++; }
        }
        // 阶段回写（§5.1：阶段变更写回任务；记录模式下带全量字段防清空）
        // 编辑模式没有阶段下拉，val("stage") 为 null，这里必须容错。
        const stageSel = val("stage")?.value || "";
        if (stageSel && stageSel !== curStage()) {
          try {
            const p = st.projects?.find((d) => d.project.id === projectId)?.project;
            if (p) {
              await invoke("project_update", {
                id: projectId,
                draft: {
                  name: p.name, client: p.client, area: p.area, stage: STAGE_SERDE[stageSel],
                  owner: p.owner, summary: p.summary, start_date: p.start_date, expect_end_date: p.expect_end_date,
                },
                actor: "ui",
              });
            }
          } catch { /* 阶段回写失败不吞掉保存成功：记录已落库 */ }
        }
        close();
        if (imgFail || fileFail) toast(`${imgFail} 张图片、${fileFail} 个附件未能保存`, 4000);
        else toast(editing ? "已保存修改" : "已保存过程记录");
        // §5.4 待办详情页建档：建档成功后由待办侧生成一条指向该项目的待办。
        // 钩子失败不影响建档结果（记录已落库），也不吞掉后面的刷新。
        if (m.mode === "create" && m.afterCreate) {
          try { m.afterCreate(projectId, createdName); } catch { /* 钩子失败不回滚 */ }
        }
        st.loaded = false; st.projects = null; // 强制重读列表
        load();
        // 编辑后无论从哪个入口进来，都把抽屉打开停在这条记录上，让改动可见
        if (st.drawer || m.mode === "create" || editing) {
          const target = m.mode === "create" ? projectId : (st.drawer?.id || m.projectId);
          if (target) openDrawer(target).then(() => updateDrawer(noteId));
        }
      } catch (e) {
        // §5.1 错误态：红字说明 + 保留用户已填全部内容
        err.textContent = "保存失败：" + e;
        m.saving = false;
        save.textContent = editing ? "保存修改" : "保存记录";
        validate(true);
      }
    });
  }

  // ── 新建任务弹层（空态与标题行「新建任务」共用；仅建档不加记录） ──────────
  function openNewTask() {
    const own = overlay("pv-modal-mask", `
      <div class="pv-modal" role="dialog" aria-label="新建跟踪">
        <header class="pv-modal-head"><h3>新建跟踪</h3>
          <button class="pv-x" id="pv-n-close" aria-label="关闭">×</button></header>
        <div class="pv-modal-body">
          ${fieldHtml("name", "项目名", true, `<input class="pv-input" data-k="name" type="text" maxlength="80" autocomplete="off">`)}
          <div class="pv-row2">
            ${fieldHtml("client", "客户", false, `<input class="pv-input" data-k="client" type="text" maxlength="60">`)}
            ${fieldHtml("area", "地区", false, `<input class="pv-input" data-k="area" type="text" maxlength="40">`)}
          </div>
          <div class="pv-row2">
            ${fieldHtml("stage", "阶段", false, `<select class="pv-input" data-k="stage"><option value="planned" selected>筹备中</option>${STAGES.slice(1).map(([v, zh]) => `<option value="${v}">${zh}</option>`).join("")}</select>`)}
            ${fieldHtml("owner", "负责人", false, `<input class="pv-input" data-k="owner" type="text" maxlength="40">`)}
          </div>
          <div class="pv-row2">
            ${fieldHtml("start", "计划开始", false, `<input class="pv-input" data-k="start" type="date">`)}
            ${fieldHtml("end", "预期结束", false, `<input class="pv-input" data-k="end" type="date">`)}
          </div>
          ${fieldHtml("summary", "简介", false, `<textarea class="pv-input" data-k="summary" rows="2" maxlength="300"></textarea>`)}
        </div>
        <footer class="pv-modal-foot">
          <em class="pv-form-err" id="pv-n-err"></em>
          <button class="btn btn--ghost" id="pv-n-cancel">取消</button>
          <button class="btn" id="pv-n-save" disabled>新建</button>
        </footer>
      </div>`);
    const root = own.querySelector(".pv-modal");
    const err = root.querySelector("#pv-n-err");
    const save = root.querySelector("#pv-n-save");
    const val = (k) => root.querySelector(`[data-k="${k}"]`);
    const validate = (silentOn) => {
      const name = val("name").value.trim();
      const dup = (st.projects || []).some((d) => d.project.name === name);
      let ok = true;
      if (!name) { ok = false; if (!silentOn) hintOf(root, "name", "项目名必填"); }
      else if (dup) { ok = false; if (!silentOn) hintOf(root, "name", "已有同名项目"); }
      else hintOf(root, "name", "");
      if (val("start").value && val("end").value && val("end").value < val("start").value) {
        ok = false; if (!silentOn) hintOf(root, "end", "预期结束不能早于计划开始");
      } else hintOf(root, "end", "");
      save.disabled = !ok;
      return ok;
    };
    ["name", "end"].forEach((k) => {
      val(k).addEventListener("input", () => validate(true));
      val(k).addEventListener("blur", () => validate(false));
    });
    validate(true);
    const close = () => own.remove();
    root.querySelector("#pv-n-close").onclick = close;
    root.querySelector("#pv-n-cancel").onclick = close;
    root.querySelector("#pv-n-save").addEventListener("click", async () => {
      if (!validate(false)) return;
      save.disabled = true; save.textContent = "新建中…";
      try {
        const r = await invoke("project_create", {
          draft: {
            name: val("name").value.trim(),
            client: val("client").value.trim() || null,
            area: val("area").value.trim() || null,
            stage: STAGE_SERDE[val("stage").value],
            owner: val("owner").value.trim() || null,
            summary: val("summary").value.trim() || null,
            start_date: val("start").value || null,
            expect_end_date: val("end").value || null,
          },
          year: YEAR,
        });
        close();
        toast("已新建跟踪，可在详情抽屉记录第一次过程动作");
        st.loaded = false; st.projects = null;
        load();
        openDrawer(r.project.id);
      } catch (e) {
        err.textContent = "新建失败：" + e;
        save.disabled = false; save.textContent = "新建";
      }
    });
  }

  // ── 首启动迁移向导（预览只读 → 用户确认才执行；W2 已定口径） ──────────────
  function mountWizard(plan) {
    const own = overlay("pv-modal-mask", `
      <div class="pv-modal" role="dialog" aria-label="存量跟踪迁移">
        <header class="pv-modal-head"><h3>把存量跟踪归入项目跟踪</h3>
          <button class="pv-x" id="pv-w-close" aria-label="关闭">×</button></header>
        <div class="pv-modal-body">
          <p class="pv-modal-note">检测到 <b>${plan.pending_items}</b> 条既有跟踪还没有归属项目。确认迁移将按板块分组建立项目并回填归属——只改「归属项目」一列，不动板块与任何既有字段。</p>
          <div class="pv-wizard-rows">
            ${plan.rows.map((r) => `
              <div class="pv-wizard-row">
                <span class="pv-wizard-src">${esc(r.board_zh)} <span class="mini">× ${r.item_count} 条</span></span>
                <span class="pv-wizard-arrow" aria-hidden="true">→</span>
                <span class="pv-wizard-dst">${esc(r.project_name)}
                  <span class="pv-badge ${r.existing_project_id ? "pv-badge--reused" : "pv-badge--new"}">${r.existing_project_id ? "复用既有项目" : "新建项目"}</span></span>
              </div>`).join("")}
          </div>
        </div>
        <footer class="pv-modal-foot">
          <em class="pv-form-err" id="pv-w-err"></em>
          <button class="btn btn--ghost" id="pv-w-skip">暂不迁移</button>
          <button class="btn" id="pv-w-go">确认迁移</button>
        </footer>
      </div>`);
    const root = own.querySelector(".pv-modal");
    const err = root.querySelector("#pv-w-err");
    const go = root.querySelector("#pv-w-go");
    const close = () => own.remove();
    root.querySelector("#pv-w-close").onclick = close;
    root.querySelector("#pv-w-skip").onclick = () => { st.wizardDismissed = true; close(); };
    go.addEventListener("click", async () => {
      go.disabled = true; go.textContent = "迁移中…";
      try {
        const r = await invoke("project_migration_run", { plan, year: YEAR, actor: "ui" });
        close();
        toast(`迁移完成：新建 ${r.result.projects_created} 个项目、复用 ${r.result.projects_reused} 个、回填 ${r.result.items_linked} 条跟踪`);
        st.loaded = false; st.projects = null;
        load();
      } catch (e) {
        err.textContent = "迁移失败：" + e;
        go.disabled = false; go.textContent = "确认迁移";
      }
    });
  }

  // v3.5.14（2026-12-19 用户反馈「编辑这个不要显示在所有字条上，在顶通位置显示一次，
  //    点击后可以选择任何一条进行编辑」「删除也进行同样优化」）：
  // 记录编辑 / 删除不再挂在每一条字条上，改为每个展示面顶部**一个**入口
  // （河流 .rv-bar-acts / 时间线页签 .pv-tl-head / 抽屉「过程记录」标题行），
  // 点开后先出「记录选择器」，选任意一条再进编辑浮层或删除确认。三个面共用这一套。

  /** 顶部工具条要列哪一批记录：river=全部（跨项目）/ timeline=当前选中项目 / project=抽屉里那个项目 */
  function pickNotes(scope) {
    if (scope === "project") {
      const d = st.drawer;
      return d && Array.isArray(d.notes) ? d.notes : [];
    }
    const all = st.river.notes || [];
    if (scope === "timeline") return all.filter((n) => n.__p && n.__p.id === st.tl.projectId);
    return all;
  }

  /** 记录选择器：一次点开、任选一条（最新在上）。编辑回填原值，删除先二次确认。 */
  function openNotePicker(cfg) {
    const mode = cfg.mode === "delete" ? "delete" : "edit";
    const rows = [...cfg.notes].sort((a, b) => String(b.occurred_at).localeCompare(String(a.occurred_at)));
    rows.forEach((n) => st.noteIndex.set(n.id, n));
    const projName = (n) => cfg.projectName
      || (n.__p && n.__p.name)
      || (st.projects || []).find((d) => d.project.id === n.project_id)?.project.name
      || "";
    const brief = (n) => {
      if (isBuildNote(n)) return "项目背景（建档时录入）";
      const s = String(n.body || n.title || "").replace(/\s+/g, " ").trim();
      return s ? (s.length > 48 ? s.slice(0, 48) + "…" : s) : "（无摘要）";
    };
    const own = overlay("pv-modal-mask", `
      <div class="pv-modal pv-modal--pick" role="dialog" aria-label="${mode === "edit" ? "选择要编辑的记录" : "选择要删除的记录"}">
        <header class="pv-modal-head"><h3>${mode === "edit" ? "编辑记录" : "删除记录"}</h3>
          <button class="pv-x" id="pv-p-close" aria-label="关闭">×</button></header>
        <div class="pv-modal-body">
          <p class="pv-modal-note">共 ${rows.length} 条，最新在上。${mode === "edit"
            ? "选一条，改它的日期、时刻或内容。"
            : "选一条，删除前还会再确认一次。"}</p>
          <div class="pv-rec-list">
            ${rows.map((n) => {
              const t = timePart(n.occurred_at);
              return `<button class="pv-rec-row" type="button" data-note="${esc(n.id)}">
                <span class="pv-rec-date">${esc(datePart(n.occurred_at))}${t ? " " + esc(t) : ""}</span>
                <span class="pv-rec-proj">${esc(projName(n))}</span>
                <span class="pv-rec-brief">${esc(brief(n))}</span>
              </button>`;
            }).join("")}
          </div>
        </div>
        <footer class="pv-modal-foot"><button class="btn btn--ghost" id="pv-p-cancel">取消</button></footer>
      </div>`);
    const close = () => own.remove();
    own.querySelector("#pv-p-close").addEventListener("click", close);
    own.querySelector("#pv-p-cancel").addEventListener("click", close);
    own.addEventListener("mousedown", (e) => { if (e.target === own) close(); });
    own.querySelectorAll(".pv-rec-row").forEach((btn) => btn.addEventListener("click", () => {
      const note = st.noteIndex.get(btn.dataset.note);
      if (!note) { toast("这条记录的数据还没读到，请刷新后再试", 3000); return; }
      close();
      if (mode === "edit") openNoteModal({ mode: "edit", noteId: note.id, projectId: note.project_id, note });
      else confirmDeleteNote(note);
    }));
  }

  // 删除一条记录：先确认再软删，删完重读列表与河流；抽屉还开着就按同一项目重开。
  function confirmDeleteNote(note) {
    const brief = String(note.body || note.title || "").replace(/\s+/g, " ").trim().slice(0, 40);
    const drawerId = st.drawer?.id || "";
    confirmDanger({
      title: "删除这条记录",
      body: `${datePart(note.occurred_at)}${brief ? ` · ${brief}` : ""} —— 删除后不再出现在列表和河流里。记录数据仍保留在本地库里（附件文件不立即清除）。`,
      okText: "确认删除",
      run: async () => {
        const r = await invoke("project_note_delete", { id: note.id, actor: "ui" });
        if (!r || !r.deleted) throw new Error("这条记录可能已被删除");
      },
      after: () => { toast("记录已删除"); reloadAfterDelete(drawerId); },
    });
  }

  // 顶部工具条入口（三个展示面同一处理器，按钮自带 data-pick / data-scope）
  document.addEventListener("click", (e) => {
    const b = e.target.closest("[data-pick]");
    if (!b) return;
    e.preventDefault();
    const scope = b.dataset.scope || "river";
    const notes = pickNotes(scope);
    if (!notes.length) { toast("还没有记录可以选", 2500); return; }
    openNotePicker({
      mode: b.dataset.pick,
      notes,
      projectName: scope === "project" ? (st.drawer?.project?.name || "") : "",
    });
  });

  // 时间线缩略点击 → 预览层（对既有附件）
  document.addEventListener("click", (e) => {
    const t = e.target.closest(".pv-tl-shots [data-view]");
    if (!t) return;
    const noteId = t.closest(".pv-tl-item")?.dataset.note;
    const dList = st.drawer?.atts?.[noteId];
    const list = Array.isArray(dList) ? dList : st.river.atts?.[noteId]; // v3.5.14：时间线页签也要能看大图（以前只在抽屉里可点）
    if (!Array.isArray(list)) return;
    const imgs = list.filter((a) => isImgExt(a.ext) && attSrc(a, dataDirCache));
    const idx = imgs.findIndex((a) => a.id === t.dataset.view);
    if (idx >= 0) openViewer(imgs, idx);
  });

  // 河流动作卡缩略点击 → 预览层（§5.3；与抽屉时间线同一预览层，不重复造轮子）
  document.addEventListener("click", (e) => {
    const t = e.target.closest(".rv-shots [data-view]");
    if (!t) return;
    const card = t.closest(".rv-card");
    const list = card ? st.river.atts?.[card.dataset.note] : null;
    if (!Array.isArray(list)) return;
    const imgs = list.filter((a) => isImgExt(a.ext) && attSrc(a, dataDirCache));
    const idx = imgs.findIndex((a) => a.id === t.dataset.view);
    if (idx >= 0) openViewer(imgs, idx);
  });
})();
