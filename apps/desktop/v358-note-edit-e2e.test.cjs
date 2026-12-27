// v3.5.8 · 用户反馈「时间有填写需要修改」端到端用例（jsdom 真点击，不是静态 grep）
//
// 三个必须真跑才暴露的点：
//   ① 没填时刻的历史记录（occurred_at = T00:00:00Z 占位）在河流卡片 / 抽屉时间线上
//      不能再显示假的「00:00」——这是用户截图红箭头指的地方；
//   ② 卡片上的「编辑」能打开修改浮层，且把原值带回表单（时刻回填为空，不能把占位
//      的 00:00 当成用户填过的时刻）；
//   ③ 保存必须走 project_note_update（同一条记录原地改），不得走 project_note_create
//      新增一条——否则用户改完日期会多出一条记录，比不改更糟。
//
// 桩里的后端库会真的被改写：project_note_update 改 db.note，之后再读 project_notes
// 拿到的是新值。这样「保存后河流显示新时间」才是真链路。
//
// 注意：app.js 的 bindMarquee() 挂 30s setInterval，每个用例结束必须 win.close()，
//   否则 node --test 永不返回。
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { JSDOM } = require('jsdom');

const SRC = path.join(__dirname, 'src');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const closeAll = (w) => { try { w.close(); } catch (_) {} };

const NOTE_ID = 'N-1';
const PROJ_ID = 'P-1';
const PROJ_NAME = '某县植保无人机采购项目';

async function waitFor(fn, ms = 3000, step = 40) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    try { const v = fn(); if (v) return v; } catch (_) {}
    await sleep(step);
  }
  return null;
}

/** 真机骨架：真实 index.html 全文 + 四个模块真 <script> + TAURI 桩。 */
function bootApp() {
  const rawHtml = fs.readFileSync(path.join(SRC, 'index.html'), 'utf8');
  const html = rawHtml.replace(/<script[^>]*><\/script>/g, '');
  const dom = new JSDOM(html, { runScripts: 'dangerously', pretendToBeVisual: true });
  const win = dom.window;
  // jsdom 没有 scrollIntoView（抽屉高亮会把行滚到中间），补空实现，否则产生
  // unhandledRejection、把主用例的断言淹没掉。
  win.Element.prototype.scrollIntoView = function () {};

  // 后端库：一条「没填时刻」的历史记录（occurred_at 是占位 00:00:00Z）
  const db = {
    note: {
      id: NOTE_ID, project_id: PROJ_ID, work_item_id: null,
      occurred_at: '2026-11-17T00:00:00Z',
      title: '拜访阜阳国资委', body: '拜访阜阳国资委，对接采购意向，现场确认了预算口径。',
      place: '阜阳鸿诚', people: '王威龙', kind: 'visit', attachment_count: 0,
      created_at: '2026-11-17T09:00:00Z', updated_at: '2026-11-17T09:00:00Z',
    },
  };
  const project = { id: PROJ_ID, name: PROJ_NAME, stage: 'active', client: '某县农业农村局', area: '安徽', owner: null };

  const invoked = [];
  win.__TAURI__ = {
    core: {
      invoke: async (cmd, payload) => {
        invoked.push({ cmd, payload });
        switch (cmd) {
          case 'fiscal_year': return 2027;
          case 'get_prefs': return { quiet_start: '22:00', quiet_end: '08:00' };
          case 'sync_status': return { logged_in: false, state: '未登录', base_url: '', pending: 0, cursor: 0 };
          case 'member_list': return { members: [], me: null };
          case 'list_items': return [];
          case 'alerts': return { brief: null };
          case 'kpi_overview': return [];
          case 'units': return [];
          case 'intel_leads_get': return { leads: [] };
          case 'intel_projects_get': return { projects: [] };
          case 'manual_project_list': return { manuals: [] };
          case 'intel_get': return null;
          case 'dealer_get': return null;
          case 'data_dir_path': return '/tmp';
          case 'get_pending_brief': return null;
          case 'pending_owner_changes': return [];
          case 'ack_owner_changes': return { ok: true };
          case 'project_heal_manual_milestones': return { healed: 0, realigned: 0, failed: 0 };
          case 'todo_list': return { todos: [] };
          case 'project_migration_preview': return { plan: null };
          case 'project_list': return {
            projects: [{ project: { ...project }, note_count: 1, last_occurred_at: db.note.occurred_at }],
          };
          case 'project_get': return { project: { ...project } };
          case 'project_notes': return { notes: [{ ...db.note }] };
          case 'project_attachments': return { attachments: [] };
          // ── 本单的核心：编辑必须走 update ──────────────────────────────
          case 'project_note_update': {
            if (!payload || payload.id !== NOTE_ID) throw new Error('update 请求体 id 不符');
            const d = payload.draft || {};
            db.note = {
              ...db.note,
              occurred_at: `${d.occurred_date}T${d.occurred_time || '00:00'}:00Z`,
              title: d.title != null ? d.title : db.note.title,
              body: d.body != null ? d.body : db.note.body,
              place: d.place != null ? d.place : db.note.place,
              people: d.people != null ? d.people : db.note.people,
              kind: d.kind || db.note.kind,   // 编辑传 null = 沿用原类型，不得降级
              updated_at: '2026-12-19T10:00:00Z',
            };
            return { note: { ...db.note } };
          }
          case 'project_note_create':
            throw new Error('不应该新建一条记录：编辑必须走 project_note_update');
          default: return {};
        }
      },
    },
    dialog: { open: async () => null },
    event: { listen: async () => () => {} },
  };
  win.__TAURI__.window = { getCurrent: () => ({ label: 'main' }) };

  // 模块装载：按 index.html 的真实顺序注入 <script>（win.eval 每次独立作用域，
  // app.js 的顶层 const 不会外泄，必须用真 script）。
  const scriptOrder = ['intel-projects.js', 'project-views.js', 'todo-views.js', 'app.js'];
  for (const f of scriptOrder) {
    const el = win.document.createElement('script');
    el.textContent = fs.readFileSync(path.join(SRC, f), 'utf8');
    win.document.body.appendChild(el);
  }
  const PROBE = ['$', 'esc', 'invoke', 'toast', 'gotoView', 'render', 'YEAR', 'state'];
  const el2 = win.document.createElement('script');
  el2.textContent = `window.__PROBE = {${PROBE.map((k) => `${JSON.stringify(k)}: typeof ${k}`).join(',')}};`;
  win.document.body.appendChild(el2);
  for (const k of PROBE) {
    assert.notStrictEqual(win.__PROBE[k], 'undefined', `app.js 顶层没有 ${k}`);
  }
  assert.ok(win.__PV, 'project-views.js 未挂载（__PV 缺失）');
  return { win, invoked, db };
}

const click = (win, el) => el.dispatchEvent(new win.MouseEvent('click', { bubbles: true }));

test('E2E · 河流卡片：占位时刻不显示 00:00；点「编辑」原地改日期+时刻，走 update 不新增', async () => {
  const { win, invoked, db } = bootApp();
  try {
    // ── 第 1 步：等河流渲染出动作卡 ─────────────────────────────────────
    const card = await waitFor(() => win.document.querySelector(`.rv-card[data-note="${NOTE_ID}"]`), 4000);
    assert.ok(card, '河流没有渲染出这条记录的动作卡');

    // ① 没填时刻的记录：日期只显示 yyyy-mm-dd，不得出现假的「00:00」
    const d0 = card.querySelector('.rv-date').textContent.trim();
    assert.strictEqual(d0, '2026-11-17', `没填时刻的记录显示了不该有的时刻：${JSON.stringify(d0)}`);
    // v3.5.14：编辑入口从每条字条收到河流顶部工具条，点开后先选记录
    const editBtn = win.document.querySelector('#pv-river-editrec');
    assert.ok(editBtn, '河流顶部缺「编辑记录」入口（用户无法就地改日期/时刻）');

    // ── 第 2 步：点顶部入口 → 记录选择器选中该条 → 修改浮层，原值必须带回 ──
    click(win, editBtn);
    const picker = await waitFor(() => win.document.querySelector(`.pv-modal--pick .pv-rec-row[data-note="${NOTE_ID}"]`), 1500);
    assert.ok(picker, '顶部「编辑记录」没有打开记录选择器 / 选择器里没有这条记录');
    click(win, picker);
    const mask = await waitFor(() => win.document.querySelector('.pv-modal-mask'), 1500);
    assert.ok(mask, '选中记录后没有打开修改浮层');
    const root = mask.querySelector('.pv-modal:not(.pv-modal--pick)');
    assert.ok(/修改记录/.test(root.querySelector('h3').textContent), '浮层标题不是「修改记录」');
    const val = (k) => root.querySelector(`[data-k="${k}"]`);
    assert.strictEqual(val('date').value, '2026-11-17', '日期没带回原值');
    // ② 占位 00:00 必须回填为空——否则用户会被假时刻骗着保存
    assert.strictEqual(val('time').value, '', `占位时刻被回填成了 ${JSON.stringify(val('time').value)}`);
    assert.strictEqual(val('place').value, '阜阳鸿诚', '地点没带回原值');
    assert.strictEqual(val('people').value, '王威龙', '对接人没带回原值');
    assert.ok(/阜阳国资委/.test(val('body').value), '内容没带回原文');
    assert.strictEqual(root.querySelector('[data-k="stage"]'), null, '编辑态不该有阶段回写下拉（会把阶段改乱）');
    assert.strictEqual(root.querySelector('#pv-m-save').textContent.trim(), '保存修改');
    assert.strictEqual(root.querySelector('#pv-m-save').disabled, false, '原值齐备时保存按钮不该禁用');

    // ── 第 3 步：改日期 + 补时刻，保存 ──────────────────────────────────
    val('date').value = '2026-12-08';
    val('date').dispatchEvent(new win.Event('input', { bubbles: true }));
    val('time').value = '15:20';
    val('time').dispatchEvent(new win.Event('input', { bubbles: true }));
    const before = invoked.filter((x) => x.cmd === 'project_note_update').length;
    click(win, root.querySelector('#pv-m-save'));

    const upd = await waitFor(() => invoked.filter((x) => x.cmd === 'project_note_update')[before], 2500);
    assert.ok(upd, '保存没有落到 project_note_update（编辑通道没生效）');
    assert.strictEqual(upd.payload.id, NOTE_ID, 'update 的 id 不是原记录');
    assert.strictEqual(upd.payload.draft.occurred_date, '2026-12-08', '日期没传对');
    assert.strictEqual(upd.payload.draft.occurred_time, '15:20', '时刻没传对');
    assert.strictEqual(upd.payload.draft.kind, null, '编辑应传 kind=null 沿用原类型，不得降级');
    assert.strictEqual(invoked.filter((x) => x.cmd === 'project_note_create').length, 0,
      '编辑走了 create，会多出一条记录');

    // 后端库里必须是同一条被改写，不是新增
    assert.strictEqual(db.note.id, NOTE_ID);
    assert.strictEqual(db.note.occurred_at, '2026-12-08T15:20:00Z', `后端记录时间未改写：${db.note.occurred_at}`);

    // ── 第 4 步：重读后河流卡片显示新时间（真链路，不是只改了内存文案）───
    const card2 = await waitFor(() => {
      const c = win.document.querySelector(`.rv-card[data-note="${NOTE_ID}"]`);
      return c && /2026-12-08 15:20/.test(c.querySelector('.rv-date').textContent) ? c : null;
    }, 4000);
    assert.ok(card2, '保存后河流卡片没刷新成「2026-12-08 15:20」');
    assert.strictEqual(win.document.querySelector('.pv-modal-mask'), null, '保存后浮层没关闭');

    // 抽屉停在刚改的这条记录上，且行内可见新时刻
    const row = await waitFor(() => win.document.querySelector(`.pv-drawer .pv-tl-item[data-note="${NOTE_ID}"]`), 3000);
    assert.ok(row, '保存后没有打开抽屉并定位到该记录');
    assert.ok(/15:20/.test(row.querySelector('.pv-tl-date').textContent), '抽屉时间线没显示新时刻');
  } finally { closeAll(win); }
});

test('E2E · 抽屉时间线：同样不显示假 00:00，行内「编辑」入口存在且可复用同一浮层', async () => {
  const { win } = bootApp();
  try {
    const card = await waitFor(() => win.document.querySelector(`.rv-card[data-note="${NOTE_ID}"]`), 4000);
    assert.ok(card, '河流没有渲染出动作卡');
    // 点项目名 → 打开项目详情抽屉
    click(win, card.querySelector('.rv-proj'));
    const row = await waitFor(() => win.document.querySelector(`.pv-drawer .pv-tl-item[data-note="${NOTE_ID}"]`), 3000);
    assert.ok(row, '抽屉时间线没有这条记录');
    const dt = row.querySelector('.pv-tl-date').textContent.replace(/\s+/g, ' ').trim();
    assert.ok(!/00:00/.test(dt), `抽屉时间线显示了假的 00:00：${JSON.stringify(dt)}`);
    // v3.5.14：抽屉里的编辑入口在「过程记录」标题行（行内不再挂按钮）
    const btn = win.document.querySelector('.pv-drawer #pv-drawer-editrec');
    assert.ok(btn, '抽屉「过程记录」标题行缺「编辑记录」入口');
    click(win, btn);
    const pick = await waitFor(() => win.document.querySelector(`.pv-modal--pick .pv-rec-row[data-note="${NOTE_ID}"]`), 1500);
    assert.ok(pick, '抽屉入口没有打开记录选择器 / 选择器里没有这条记录');
    click(win, pick);
    const mask = await waitFor(() => win.document.querySelector('.pv-modal-mask'), 1500);
    assert.ok(mask, '抽屉入口选记录后没打开浮层（两个入口没有共用同一处理器）');
    const root = mask.querySelector('.pv-modal:not(.pv-modal--pick)');
    assert.ok(/修改记录/.test(root.querySelector('h3').textContent));
    assert.strictEqual(root.querySelector('[data-k="time"]').value, '', '抽屉入口打开也没有回填空时刻');
  } finally { closeAll(win); }
});
