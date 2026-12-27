/* v3.5.13 · 「建档记录单独成一类」+「记录/项目删除」守卫（node --test）
 *
 * 用户 2026-12-19 反馈：「建档的第一条能区分开来吗，项目背景等内容，另外只有新建没有删除功能呀」
 *   ① 建档记录（后端写的那条里程碑「手动建档」，正文是六要素）要跟普通动作记录一眼分开，
 *      内容按项目背景渲染（键值对，而不是一坨多行文本）；
 *   ② 记录与项目都要能删——先二次确认再软删，删完界面真刷新（不是只改了内存文案）。
 *
 * 前四条是静态守卫（防止后续改动把入口或口径弄丢），后三条是 jsdom 真点击端到端。
 * 注意：app.js 的 bindMarquee 挂着 30s 定时器，每个用例结束必须 win.close()。
 */
"use strict";

const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");
const { JSDOM } = require("jsdom");

const SRC = path.join(__dirname, "src");
const PV = path.join(SRC, "project-views.js");
const PE_FILE = path.join(SRC, "project-export.js");
const CSS = path.join(SRC, "tokens.css");

const read = (p) => fs.readFileSync(p, "utf8");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const closeAll = (w) => { try { w.close(); } catch (_) {} };
const click = (win, el) => el.dispatchEvent(new win.MouseEvent("click", { bubbles: true }));

async function waitFor(fn, ms = 3000, step = 40) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    try { const v = fn(); if (v) return v; } catch (_) {}
    await sleep(step);
  }
  return null;
}

const PROJ_ID = "P-1";
const PROJ_NAME = "某县植保无人机采购项目";
const BUILD_ID = "N-BUILD";
const NOTE_ID = "N-1";

// 后端在建档 / 转跟踪时写的那条里程碑（manual_milestone_body 的六要素格式）
const BUILD_BODY = "来源：手动建档\n采购人：某县农业农村局\n预算：380 万\n录入备注：农业农村局年初立项\n线索来源：公告抓取\n预计采购方式：公开招标";

/** 真机骨架：index.html 全文 + 四个模块真 <script> + TAURI 桩（后端库可变）。 */
function bootApp() {
  const html = read(path.join(SRC, "index.html")).replace(/<script[^>]*><\/script>/g, "");
  const dom = new JSDOM(html, { runScripts: "dangerously", pretendToBeVisual: true });
  const win = dom.window;
  win.Element.prototype.scrollIntoView = function () {};

  const project = {
    id: PROJ_ID, name: PROJ_NAME, stage: "active", client: "某县农业农村局",
    area: "安徽", owner: null, summary: null, start_date: null, expect_end_date: null, ext_json: null,
  };
  const db = {
    projectAlive: true,
    notes: [
      { id: BUILD_ID, project_id: PROJ_ID, work_item_id: null, occurred_at: "2026-11-10T00:00:00Z",
        title: "手动建档", body: BUILD_BODY, place: null, people: null, kind: "milestone",
        attachment_count: 0, created_at: "2026-11-10T09:00:00Z", updated_at: "2026-11-10T09:00:00Z" },
      { id: NOTE_ID, project_id: PROJ_ID, work_item_id: null, occurred_at: "2026-11-17T14:20:00Z",
        title: "拜访纪要", body: "拜访采购人，确认预算口径与招标窗口。", place: "某县农业农村局", people: "李科长",
        kind: "visit", attachment_count: 0, created_at: "2026-11-17T09:00:00Z", updated_at: "2026-11-17T09:00:00Z" },
    ],
  };

  const invoked = [];
  win.__TAURI__ = {
    core: {
      invoke: async (cmd, payload) => {
        invoked.push({ cmd, payload });
        switch (cmd) {
          case "fiscal_year": return 2027;
          case "get_prefs": return { quiet_start: "22:00", quiet_end: "08:00" };
          case "sync_status": return { logged_in: false, state: "未登录", base_url: "", pending: 0, cursor: 0 };
          case "member_list": return { members: [], me: null };
          case "list_items": return [];
          case "alerts": return { brief: null };
          case "kpi_overview": return [];
          case "units": return [];
          case "intel_leads_get": return { leads: [] };
          case "intel_projects_get": return { projects: [] };
          case "manual_project_list": return { manuals: [] };
          case "intel_get": return null;
          case "dealer_get": return null;
          case "data_dir_path": return "/tmp";
          case "get_pending_brief": return null;
          case "pending_owner_changes": return [];
          case "ack_owner_changes": return { ok: true };
          case "project_heal_manual_milestones": return { healed: 0, realigned: 0, failed: 0 };
          case "todo_list": return { todos: [] };
          case "project_migration_preview": return { plan: null };
          case "project_list":
            return db.projectAlive
              ? { projects: [{ project: { ...project }, note_count: db.notes.length,
                  last_occurred_at: db.notes.reduce((a, n) => (a > n.occurred_at ? a : n.occurred_at), "") }] }
              : { projects: [] };
          case "project_get":
            if (!db.projectAlive) throw new Error("项目不存在");
            return { project: { ...project } };
          case "project_notes": return { notes: db.notes.map((n) => ({ ...n })) };
          case "project_attachments": return { attachments: [] };
          case "project_note_delete": {
            const i = db.notes.findIndex((n) => n.id === payload.id);
            if (i < 0) return { deleted: false };
            db.notes.splice(i, 1);
            return { deleted: true };
          }
          case "project_delete":
            db.projectAlive = false;
            return { deleted: true };
          case "project_note_update": return { note: { ...db.notes[1] } };
          case "project_note_create": throw new Error("本用例不该新建记录");
          default: return {};
        }
      },
    },
    dialog: { open: async () => null },
    event: { listen: async () => () => {} },
  };
  win.__TAURI__.window = { getCurrent: () => ({ label: "main" }) };

  const scriptOrder = ["intel-projects.js", "project-views.js", "todo-views.js", "app.js"];
  for (const f of scriptOrder) {
    const el = win.document.createElement("script");
    el.textContent = read(path.join(SRC, f));
    win.document.body.appendChild(el);
  }
  const PROBE = ["$", "esc", "invoke", "toast", "gotoView", "render", "YEAR", "state"];
  const el2 = win.document.createElement("script");
  el2.textContent = `window.__PROBE = {${PROBE.map((k) => `${JSON.stringify(k)}: typeof ${k}`).join(",")}};`;
  win.document.body.appendChild(el2);
  for (const k of PROBE) assert.notStrictEqual(win.__PROBE[k], "undefined", `app.js 顶层没有 ${k}`);
  assert.ok(win.__PV, "project-views.js 未挂载（__PV 缺失）");
  return { win, invoked, db };
}

/* ─────────────────────── 静态守卫 ─────────────────────── */

test("v3.5.13 静态：建档识别与项目背景口径（页面与导出物同一判定）", () => {
  const v = read(PV);
  assert.ok(/function isBuildNote\(/.test(v), "缺建档记录判定函数");
  assert.ok(/BUILD_TITLES = \[.手动建档., .建档.\]/.test(v), "建档标题白名单丢了");
  assert.ok(v.includes('startsWith("来源：手动建档")'), "建档正文兜底判据丢了（标题被改过也要认得出）");
  assert.ok(/function buildRows\(/.test(v) && /function buildBgHtml\(/.test(v), "缺项目背景解析 / 渲染");
  // 导出物同口径
  const pe = read(PE_FILE);
  assert.ok(/PE\.isBuild = function/.test(pe), "导出模块缺 PE.isBuild，导出图会跟界面口径不一致");
  const uses = (pe.match(/PE\.isBuild\(n\)/g) || []).length;
  assert.equal(uses, 4, `导出模块应有 4 处按建档口径处理（两条渲染路径的类型位 + 标题位），实际 ${uses}`);
});

test("v3.5.13 静态：删除入口齐备——确认浮层、软删命令、刷新链路", () => {
  const v = read(PV);
  // v3.5.14：删除入口同样收到顶部工具条（每条字条不再挂「删除」）
  assert.ok(v.includes('id="pv-river-delrec"') && v.includes('id="pv-tl-delrec"') && v.includes('id="pv-drawer-delrec"'),
    "删除入口必须收到顶部工具条（河流 / 时间线 / 抽屉各一个）");
  assert.ok(!/class="pv-tl-del"/.test(v) && !/class="rv-del"/.test(v), "每条字条上不该再挂「删除」按钮");
  assert.ok(v.includes('id="pv-project-del"'), "项目详情缺「删除项目」入口");
  assert.ok(/function confirmDanger\(/.test(v), "缺二次确认浮层");
  assert.ok(v.includes('invoke("project_note_delete"'), "记录删除没走后端 project_note_delete");
  assert.ok(v.includes('invoke("project_delete"'), "项目删除没走后端 project_delete");
  assert.ok(/function reloadAfterDelete\(/.test(v), "删除后缺重读链路（会停在已删数据上）");
  // 删除是软删：文案必须说清「数据仍在本地库」，不能让人以为是物理清除
  assert.ok(v.includes("仍保留在本地库里"), "删除文案必须说明是软删");
  // 河流卡片整卡点击不得吞掉删除按钮的点击
  assert.ok(v.includes('closest("[data-view]")'), "河流卡片点击处理没排除缩略（点缩略会顺带打开抽屉）");
  const css = read(CSS);
  for (const sel of [".pv-tl-card--build", ".rv-card--build", ".rv-build-tag", ".pv-tl-shots", ".rv-shots", ".pv-rec-row", ".pv-danger-btn", ".pv-modal--confirm"]) {
    assert.ok(css.includes(sel), `tokens.css 缺 ${sel} 样式`);
  }
  // 确认按钮必须实心危险色 + 白字：沿用品牌蓝渐变再压危险色文字会变成红压蓝、读不出字
  assert.ok(v.includes('class="btn btn--danger" id="pv-c-ok"'), "确认按钮没换成实心危险配色");
  assert.ok(/\.btn--danger\s*\{[^}]*background:\s*var\(--danger\)[^}]*color:\s*#FFFFFF/.test(css),
    "tokens.css 的 .btn--danger 不是危险色实底 + 白字");
  assert.ok(!/\.rv-card--build\s*\{[^}]*background:\s*var\(--bg-card\)/.test(css), "河流建档卡又退回白底，跟普通卡分不开");
});

/* ─────────────────────── 端到端 ─────────────────────── */

test("E2E · 建档第一条单独一类：河流「建档」标签 + 项目背景键值，时间线同口径", async () => {
  const { win } = bootApp();
  try {
    const buildCard = await waitFor(() => win.document.querySelector(`.rv-card[data-note="${BUILD_ID}"]`), 4000);
    assert.ok(buildCard, "河流没渲染出建档记录");
    assert.ok(buildCard.classList.contains("rv-card--build"), "建档卡没带上区分样式 rv-card--build");
    const tag = buildCard.querySelector(".rv-build-tag");
    assert.ok(tag && tag.textContent.trim() === "建档", "建档卡右上角没有「建档」标签");
    const grid = buildCard.querySelector(".pv-build-bg-grid");
    assert.ok(grid, "建档卡没有把正文解析成项目背景键值行");
    const keys = [...grid.querySelectorAll(".pv-build-bg-k")].map((e) => e.textContent.trim());
    assert.deepEqual(keys, ["来源", "采购人", "预算", "录入备注", "线索来源", "预计采购方式"], `项目背景键位不对：${keys.join("/")}`);
    assert.ok(/某县农业农村局/.test(grid.textContent), "项目背景没显示采购人");
    assert.strictEqual(buildCard.querySelector(".rv-body"), null, "建档卡还在用原来的两行截断正文");

    // 普通记录不得被误判成建档
    const normalCard = await waitFor(() => win.document.querySelector(`.rv-card[data-note="${NOTE_ID}"]`), 3000);
    assert.ok(normalCard, "普通记录卡没渲染");
    assert.ok(!normalCard.classList.contains("rv-card--build"), "普通记录被误判成建档卡");
    assert.strictEqual(normalCard.querySelector(".rv-build-tag"), null, "普通记录挂上了「建档」标签");

    // 抽屉时间线：同一口径
    click(win, buildCard.querySelector(".rv-proj"));
    const row = await waitFor(() => win.document.querySelector(`.pv-drawer .pv-tl-item[data-note="${BUILD_ID}"]`), 3000);
    assert.ok(row, "抽屉时间线没有建档记录");
    assert.ok(row.querySelector(".pv-tl-card").classList.contains("pv-tl-card--build"), "时间线建档行没带上区分样式");
    assert.strictEqual(row.querySelector(".pv-tl-kind").textContent.trim(), "建档", "时间线建档行的类型标签不是「建档」");
    const bg = row.querySelector(".pv-build-bg");
    assert.ok(bg, "时间线建档行没有项目背景区");
    assert.ok(/项目背景（建档时录入）/.test(bg.textContent), "时间线缺「项目背景」说明");
    // 标题「手动建档」不再单独印一遍（会与类型标签重复）
    assert.strictEqual(row.querySelector(".pv-tl-title"), null, "建档行仍把「手动建档」当标题印了一遍");
  } finally { closeAll(win); }
});

test("E2E · 删除记录：先确认，取消不删，确认后真调 project_note_delete 并从河流消失", async () => {
  const { win, invoked, db } = bootApp();
  try {
    const card = await waitFor(() => win.document.querySelector(`.rv-card[data-note="${NOTE_ID}"]`), 4000);
    assert.ok(card, "河流没渲染普通记录");
    // v3.5.14：入口在河流顶部工具条 → 记录选择器 → 选中这条 → 确认浮层
    const delEntry = win.document.querySelector("#pv-river-delrec");
    assert.ok(delEntry, "河流顶部缺「删除记录」入口");

    // ① 点删除 → 先出记录选择器，再出确认浮层，而不是直接删
    click(win, delEntry);
    const picker = await waitFor(() => win.document.querySelector(".pv-modal--pick"), 1500);
    assert.ok(picker, "点「删除记录」没有出记录选择器");
    click(win, picker.querySelector(`.pv-rec-row[data-note="${NOTE_ID}"]`));
    const mask = await waitFor(() => win.document.querySelector(".pv-modal-mask"), 1500);
    assert.ok(mask, "选中记录后没有出确认浮层（危险动作不能一步删掉）");
    const root = mask.querySelector(".pv-modal--confirm");
    assert.ok(root.classList.contains("pv-modal--confirm"), "确认浮层不是 pv-modal--confirm");
    assert.ok(/删除这条记录/.test(root.querySelector("h3").textContent), "确认浮层标题不对");
    assert.ok(/仍保留在本地库里/.test(root.textContent), "确认文案没说明是软删");
    assert.strictEqual(invoked.filter((x) => x.cmd === "project_note_delete").length, 0, "还没确认就发了删除命令");

    // ② 取消 → 什么都不删
    click(win, root.querySelector("#pv-c-cancel"));
    await sleep(120);
    assert.strictEqual(win.document.querySelector(".pv-modal-mask"), null, "取消后浮层没关");
    assert.strictEqual(db.notes.length, 2, "取消却把记录删了");
    assert.strictEqual(invoked.filter((x) => x.cmd === "project_note_delete").length, 0, "取消仍发了删除命令");

    // ③ 再点一次并确认 → 真删
    click(win, win.document.querySelector("#pv-river-delrec"));
    const picker2 = await waitFor(() => win.document.querySelector(".pv-modal--pick"), 1500);
    assert.ok(picker2, "第二次点删除没出记录选择器");
    click(win, picker2.querySelector(`.pv-rec-row[data-note="${NOTE_ID}"]`));
    const mask2 = await waitFor(() => win.document.querySelector(".pv-modal-mask"), 1500);
    assert.ok(mask2, "第二次选记录后没出确认浮层");
    click(win, mask2.querySelector("#pv-c-ok"));
    const call = await waitFor(() => invoked.find((x) => x.cmd === "project_note_delete"), 2500);
    assert.ok(call, "确认后没有调用 project_note_delete");
    assert.strictEqual(call.payload.id, NOTE_ID, "删除的 id 不是这条记录");
    assert.strictEqual(db.notes.length, 1, "后端库里的记录没被删");
    assert.strictEqual(db.notes[0].id, BUILD_ID, "删错了记录（建档那条被删掉了）");

    // ④ 重读后河流里这条真的没了
    const gone = await waitFor(() => win.document.querySelector(`.rv-card[data-note="${NOTE_ID}"]`) === null, 4000);
    assert.ok(gone, "删除后河流里仍留着这条记录（没重读）");
    assert.ok(win.document.querySelector(`.rv-card[data-note="${BUILD_ID}"]`), "建档记录被连带删掉了");
    assert.strictEqual(win.document.querySelector(".pv-modal-mask"), null, "删除完成后确认浮层没关");
  } finally { closeAll(win); }
});

test("E2E · 删除项目：抽屉底部入口 → 确认 → project_delete → 抽屉关闭且列表清空", async () => {
  const { win, invoked, db } = bootApp();
  try {
    const card = await waitFor(() => win.document.querySelector(`.rv-card[data-note="${BUILD_ID}"]`), 4000);
    assert.ok(card, "河流没渲染建档记录");
    click(win, card.querySelector(".rv-proj"));
    const drawer = await waitFor(() => win.document.querySelector(".pv-drawer .pv-drawer-body"), 3000);
    assert.ok(drawer, "项目详情抽屉没打开");
    const pd = await waitFor(() => win.document.querySelector("#pv-project-del"), 2000);
    assert.ok(pd, "抽屉底部缺「删除项目」入口");
    assert.strictEqual(pd.textContent.trim(), "删除项目");

    click(win, pd);
    const mask = await waitFor(() => win.document.querySelector(".pv-modal--confirm"), 1500);
    assert.ok(mask, "点「删除项目」没出确认浮层");
    assert.ok(/删除项目/.test(mask.querySelector("h3").textContent), "确认浮层标题不是「删除项目」");
    assert.ok(new RegExp(PROJ_NAME).test(mask.textContent), "确认文案没写清删的是哪个项目");

    click(win, mask.querySelector("#pv-c-ok"));
    const call = await waitFor(() => invoked.find((x) => x.cmd === "project_delete"), 2500);
    assert.ok(call, "确认后没有调用 project_delete");
    assert.strictEqual(call.payload.id, PROJ_ID, "删除的项目 id 不对");
    assert.strictEqual(db.projectAlive, false, "后端库里项目没被删");
    const drawerGone = await waitFor(() => win.document.querySelector(".pv-drawer") === null, 3000);
    assert.ok(drawerGone, "删完项目抽屉还开着（会显示一个不存在的项目）");
  } finally { closeAll(win); }
});
