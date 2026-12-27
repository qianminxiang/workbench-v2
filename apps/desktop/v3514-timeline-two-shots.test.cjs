/* v3.5.14 · 时间线展示优化（node --test）
 *
 * 用户 2026-12-19 反馈：
 *   「展示方式优化：高度可以加大一些，在右侧默认显示 2 张图片，能大概看清照片内容，
 *     文字向左侧收缩一些，编辑这个不要显示在所有字条上，在顶通位置显示一次，
 *     点击后，可以选择任何一条进行编辑就行了」
 *   「删除也进行同样优化」
 *
 * 即：字条（记录行 / 河流卡片）改成「左文字 + 右两图」两栏、行高加大；每条不再挂
 * 编辑/删除按钮，三个展示面顶部各一个入口，点开记录选择器任选一条。
 * 前一组是静态守卫，后一组是 jsdom 真点击。
 */
"use strict";

const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");
const { JSDOM } = require("jsdom");

const SRC = path.join(__dirname, "src");
const PV = path.join(SRC, "project-views.js");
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
const PHOTO_ID = "N-PHOTO";
const NOTE_ID = "N-1";
const IMGS = [
  { id: "A-1", note_id: PHOTO_ID, file_name: "现场1.jpg", ext: "jpg", storage_path: "attachments/a1.jpg", bytes: 1024, created_at: "2026-11-20T09:00:00Z" },
  { id: "A-2", note_id: PHOTO_ID, file_name: "现场2.jpg", ext: "jpg", storage_path: "attachments/a2.jpg", bytes: 1024, created_at: "2026-11-20T09:00:01Z" },
  { id: "A-3", note_id: PHOTO_ID, file_name: "现场3.jpg", ext: "jpg", storage_path: "attachments/a3.jpg", bytes: 1024, created_at: "2026-11-20T09:00:02Z" },
];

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
    notes: [
      { id: PHOTO_ID, project_id: PROJ_ID, work_item_id: null, occurred_at: "2026-11-20T10:00:00Z",
        title: "现场勘查", body: "现场勘查植保机机巢场地，拍了三张照片。", place: "阜阳", people: "张辉",
        kind: "visit", attachment_count: 3, created_at: "2026-11-20T09:00:00Z", updated_at: "2026-11-20T09:00:00Z" },
      { id: NOTE_ID, project_id: PROJ_ID, work_item_id: null, occurred_at: "2026-11-17T14:20:00Z",
        title: "拜访纪要", body: "拜访采购人，确认预算口径与招标窗口。", place: "某县农业农村局", people: "李科长",
        kind: "visit", attachment_count: 0, created_at: "2026-11-17T09:00:00Z", updated_at: "2026-11-17T09:00:00Z" },
    ],
  };
  const invoked = [];
  win.__TAURI__ = {
    core: {
      convertFileSrc: (p) => `asset://localhost/${encodeURIComponent(p)}`,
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
            return { projects: [{ project: { ...project }, note_count: db.notes.length,
              last_occurred_at: db.notes.reduce((a, n) => (a > n.occurred_at ? a : n.occurred_at), "") }] };
          case "project_get": return { project: { ...project } };
          case "project_notes": return { notes: db.notes.map((n) => ({ ...n })) };
          case "project_attachments": {
            const id = payload.noteId || payload.note_id;
            return { attachments: id === PHOTO_ID ? IMGS.map((a) => ({ ...a })) : [] };
          }
          case "project_note_update": return { note: { ...db.notes[0] } };
          case "project_note_create": throw new Error("本用例不该新建记录");
          default: return {};
        }
      },
    },
    dialog: { open: async () => null },
    event: { listen: async () => () => {} },
  };
  win.__TAURI__.window = { getCurrent: () => ({ label: "main" }) };

  for (const f of ["intel-projects.js", "project-views.js", "todo-views.js", "app.js"]) {
    const el = win.document.createElement("script");
    el.textContent = read(path.join(SRC, f));
    win.document.body.appendChild(el);
  }
  assert.ok(win.__PV, "project-views.js 未挂载（__PV 缺失）");
  return { win, invoked, db };
}

/* ─────────────────────── 静态守卫 ─────────────────────── */

test("v3.5.14 静态：时间线行两栏（左文字 / 右两图），每条不再挂编辑删除", () => {
  const v = read(PV);
  assert.ok(/const shown = imgs.slice\(0, 2\);/.test(v), "时间线没有把缩略收成默认 2 张");
  const slices = (v.match(/imgs\.slice\(0, 2\)/g) || []).length;
  assert.equal(slices, 2, `时间线与河流都应只取 2 张（实际 ${slices} 处）`);
  assert.ok(v.includes('<div class="pv-tl-main">'), "时间线行缺左列容器 pv-tl-main");
  assert.ok(v.includes('<div class="pv-tl-shots">'), "时间线行缺右列缩略容器 pv-tl-shots");
  assert.ok(v.includes('<div class="pv-tl-shot-more"') || v.includes('class="pv-tl-shot-more"'), "超出 2 张的角标丢了");
  // 每条字条上不再有编辑 / 删除按钮（旧类名必须彻底消失）
  assert.ok(!/class="pv-tl-edit"/.test(v), "时间线行仍挂着「编辑」按钮");
  assert.ok(!/class="pv-tl-del"/.test(v), "时间线行仍挂着「删除」按钮");
  assert.ok(!/class="rv-edit"/.test(v), "河流卡片仍挂着「编辑」按钮");
  assert.ok(!/class="rv-del"/.test(v), "河流卡片仍挂着「删除」按钮");
  assert.ok(!v.includes(".pv-tl-row") && !v.includes('class="pv-tl-thumbs"'), "旧的单行/小缩略结构没清干净");
});

test("v3.5.14 静态：三个展示面顶部各一个编辑/删除入口 + 共用记录选择器", () => {
  const v = read(PV);
  for (const id of ["pv-river-editrec", "pv-river-delrec", "pv-tl-editrec", "pv-tl-delrec", "pv-drawer-editrec", "pv-drawer-delrec"]) {
    assert.ok(v.includes(`id="${id}"`), `缺顶部入口 ${id}`);
  }
  for (const scope of ['data-scope="river"', 'data-scope="timeline"', 'data-scope="project"']) {
    assert.ok(v.includes(scope), `缺作用域 ${scope}（选择器要按展示面列对应记录）`);
  }
  assert.ok(/function openNotePicker\(/.test(v), "缺记录选择器浮层");
  assert.ok(/function pickNotes\(/.test(v), "缺记录条数/作用域解析");
  assert.ok(v.includes('closest("[data-pick]")'), "缺按 data-pick 分发的处理器");
  assert.ok(v.includes('mode: "edit", noteId: note.id'), "选择器选中后没有进编辑浮层");
  assert.ok(/function confirmDeleteNote\(/.test(v) && v.includes('invoke("project_note_delete"'), "选择器选中后没有走删除确认");
  assert.ok(v.includes("最新在上"), "选择器没有说明排序（记录多时要好找）");
});

test("v3.5.14 静态：行高加大 + 缩略可辨认的尺寸写进样式表", () => {
  const css = read(CSS);
  assert.ok(/\.pv-tl-card\s*\{[^}]*min-height:\s*(9\d|1\d\d)px/.test(css), "时间线卡没有加高（min-height 不足 90px）");
  // v3.5.15：尺寸改由 syncShots() 按「红框 4:3 比例 + 文字换行总高度」写入变量
  assert.ok(/\.pv-tl-shots\s*\{[^}]*display:\s*flex/.test(css), "时间线右列不是弹性两图");
  assert.ok(/\.pv-tl-shot\s*\{[^}]*width:\s*var\(--shot-w[^}]*height:\s*var\(--shot-h/.test(css),
    "时间线照片框必须吃 --shot-w/--shot-h");
  assert.ok(/\.rv-shots\s*\{[^}]*display:\s*flex/.test(css), "河流也没有改成右侧两图");
  assert.ok(/\.pv-rec-row\s*\{[^}]*display:\s*grid/.test(css), "记录选择器行不是网格布局");
  assert.ok(!/\.pv-tl-del|\.rv-del\s*\{/.test(css.replace(/\n/g, " ")), "旧的行内删除按钮样式没清干净");
});

/* ─────────────────────── 端到端 ─────────────────────── */

test("E2E · 时间线页签：一行两张可辨认缩略 + 超出角标，整行不再有编辑/删除", async () => {
  const { win } = bootApp();
  try {
    // 切到时间线页签
    const segBtn = await waitFor(() => win.document.querySelector('.pv-seg-btn[data-sub="timeline"]'), 4000);
    assert.ok(segBtn, "没有时间线页签按钮");
    click(win, segBtn);

    const row = await waitFor(() => win.document.querySelector(`.pv-tl-item[data-note="${PHOTO_ID}"]`), 4000);
    assert.ok(row, "时间线没渲染出这条带照片的记录");
    const main = row.querySelector(".pv-tl-card > .pv-tl-main");
    assert.ok(main, "时间线行缺左列文字容器");
    assert.ok(main.querySelector(".pv-tl-date"), "左列缺日期");
    assert.ok(/现场勘查/.test(main.textContent) && /拍了三张照片/.test(main.textContent), "左列没显示标题/正文");

    const shots = row.querySelector(".pv-tl-shots");
    assert.ok(shots, "时间线行缺右列缩略容器");
    const cells = [...shots.querySelectorAll(".pv-tl-shot")];
    assert.equal(cells.length, 2, `右侧应默认 2 张，实际 ${cells.length} 张`);
    const more = shots.querySelector(".pv-tl-shot-more");
    assert.ok(more && more.textContent.trim() === "+1", "第 3 张没有打成「+1」角标");

    // 每条字条上都不再有编辑 / 删除
    assert.strictEqual(row.querySelector(".pv-tl-edit"), null, "这条行上还挂着「编辑」");
    assert.strictEqual(row.querySelector(".pv-tl-del"), null, "这条行上还挂着「删除」");
    assert.strictEqual(win.document.querySelectorAll(".pv-tl .pv-tl-edit, .pv-tl .pv-tl-del").length, 0,
      "时间线里仍有行内编辑/删除按钮");

    // 顶部只有一个编辑、一个删除入口
    assert.ok(win.document.querySelector("#pv-tl-editrec"), "时间线顶部缺「编辑记录」");
    assert.ok(win.document.querySelector("#pv-tl-delrec"), "时间线顶部缺「删除记录」");
  } finally { closeAll(win); }
});

test("E2E · 顶部「编辑记录」→ 选择器任选一条 → 修改浮层带回原文；删除同理出确认", async () => {
  const { win, invoked } = bootApp();
  try {
    const entry = await waitFor(() => win.document.querySelector("#pv-river-editrec"), 4000);
    assert.ok(entry, "河流顶部缺「编辑记录」入口");
    click(win, entry);

    const picker = await waitFor(() => win.document.querySelector(".pv-modal--pick"), 1500);
    assert.ok(picker, "点顶部入口没出记录选择器");
    const rows = [...picker.querySelectorAll(".pv-rec-row")];
    assert.equal(rows.length, 2, `选择器应列出全部 2 条记录，实际 ${rows.length}`);
    // 最新在上
    assert.ok(/2026-11-20/.test(rows[0].querySelector(".pv-rec-date").textContent), "选择器不是最新在上");
    assert.ok(/某县植保无人机采购项目/.test(rows[0].textContent), "选择器没显示归属项目");

    click(win, picker.querySelector(`.pv-rec-row[data-note="${NOTE_ID}"]`));
    const modal = await waitFor(() => win.document.querySelector(".pv-modal-mask .pv-modal:not(.pv-modal--pick)"), 1500);
    assert.ok(modal, "选中记录后没打开「修改记录」浮层");
    assert.ok(/修改记录/.test(modal.querySelector("h3").textContent), "打开的不是修改记录浮层");
    assert.ok(/拜访采购人/.test(modal.querySelector('[data-k="body"]').value), "修改浮层没带回这条记录的正文");
    assert.strictEqual(picker.isConnected, false, "选了记录后选择器没收起");

    // 关掉编辑浮层，再走删除：先选择器、再确认
    click(win, win.document.querySelector("#pv-m-close"));
    await sleep(80);
    click(win, win.document.querySelector("#pv-river-delrec"));
    const picker2 = await waitFor(() => win.document.querySelector(".pv-modal--pick"), 1500);
    assert.ok(picker2, "点「删除记录」没出记录选择器");
    click(win, picker2.querySelector(`.pv-rec-row[data-note="${NOTE_ID}"]`));
    const confirm = await waitFor(() => win.document.querySelector(".pv-modal--confirm"), 1500);
    assert.ok(confirm, "选记录后没出删除确认浮层");
    assert.ok(/删除这条记录/.test(confirm.querySelector("h3").textContent), "确认浮层标题不对");
    assert.strictEqual(invoked.filter((x) => x.cmd === "project_note_delete").length, 0, "还没确认就发了删除命令");
  } finally { closeAll(win); }
});

test("E2E · 抽屉里同一套：标题行一个入口，行内无按钮", async () => {
  const { win } = bootApp();
  try {
    const card = await waitFor(() => win.document.querySelector(`.rv-card[data-note="${PHOTO_ID}"]`), 4000);
    assert.ok(card, "河流没渲染这条记录");
    // 河流卡片同样是左文字 / 右两图
    assert.equal(card.querySelectorAll(".rv-shot").length, 2, "河流卡片右侧应默认 2 张");
    assert.strictEqual(card.querySelector(".rv-edit"), null, "河流卡片还挂着「编辑」");
    assert.strictEqual(card.querySelector(".rv-del"), null, "河流卡片还挂着「删除」");

    click(win, card.querySelector(".rv-proj"));
    const row = await waitFor(() => win.document.querySelector(`.pv-drawer .pv-tl-item[data-note="${PHOTO_ID}"]`), 3000);
    assert.ok(row, "抽屉时间线没有这条记录");
    assert.equal(row.querySelectorAll(".pv-tl-shot").length, 2, "抽屉里也应默认 2 张");
    assert.strictEqual(row.querySelector(".pv-tl-edit"), null, "抽屉行还挂着「编辑」");
    assert.strictEqual(row.querySelector(".pv-tl-del"), null, "抽屉行还挂着「删除」");
    assert.ok(win.document.querySelector(".pv-drawer #pv-drawer-editrec"), "抽屉「过程记录」标题行缺编辑入口");
    assert.ok(win.document.querySelector(".pv-drawer #pv-drawer-delrec"), "抽屉「过程记录」标题行缺删除入口");
  } finally { closeAll(win); }
});
