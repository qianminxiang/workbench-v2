// v3.5.2 / #848 · 跨单端到端用例（#846 × 本单交界处，jsdom 真点击，不是静态 grep）
//
// 覆盖任务书「工作伙伴附加第 4 条」与验收标准 4：
//   线索确认 → 转待办（#846 挂到新版项目进程视图的入口）→ 跟踪页「待办」页签可见且状态正确。
//
// 为什么必须真跑一遍（而不是分别断言两边源码字符串）：
//   #846 把转待办入口从 app.js 的退役旧面板搬迁到 intel-projects.js 线索卡；
//   本单把待办本体从独立版块搬进跟踪页第四页签。两边各自绿、拼起来可能断：
//   ① 转待办成功后的刷新若仍指向已删除的导航项，页签会停在旧数据；
//   ② 待办页签的数据源若没跟着 #846 的线索状态走，「已转待办」的条目可能不出现；
//   ③ 页签宿主的出现顺序（PV 渲染 → TV 刷新）若反了，第一次进页签会是空白。
//   这三条都只在真渲染 + 真点击里才暴露。
//
// 注意：app.js 的 bindMarquee() 挂 30s setInterval，每个用例结束必须 win.close()，
//   否则 node --test 永不返回（settings-reorg.test.cjs 里记过这条，同一坑）。
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { JSDOM } = require('jsdom');

const SRC = path.join(__dirname, 'src');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const closeAll = (w) => { try { w.close(); } catch (_) {} };

const LEAD_KEY = 'code:LEAD-001';
const PROJ_NAME = '某县植保无人机采购项目';

/** 真机骨架：真实 index.html 全文 + 三个模块真 eval + TAURI 桩。
 *  桩里维护一份「后端库」：线索池状态会随 intel_lead_act 改变，待办池会随
 *  intel_lead_act{todo} 长出条目——这样「转待办之后再读待办列表」才是真链路，
 *  不是各读各的常量。 */
function bootApp() {
  const rawHtml = fs.readFileSync(path.join(SRC, 'index.html'), 'utf8');
  const html = rawHtml.replace(/<script[^>]*><\/script>/g, '');
  const dom = new JSDOM(html, { runScripts: 'dangerously', pretendToBeVisual: true });
  const win = dom.window;

  // 后端库（用例内共享：转待办会往里写一条 todo）
  const db = {
    leads: [
      {
        dedup_key: LEAD_KEY, state: 'discovered', title: PROJ_NAME,
        org: '某县农业农村局', area: '安徽', date: '2026-11-28',
        dedup_layer: 'L1 精确', needs_primary_confirm: false, url: 'https://example.org/ann/1',
      },
    ],
    todos: [
      // 既有待办：一条未闭环 + 一条已闭环（用来验四态筛选真的在页签里生效）
      // 字段集按后端 todo_list 的真实返回补全（lib.rs L1284-1298）：缺 projectAlive
      // 会让 subLine 走「原项目已不存在」分支，data-pv-open 就不渲染了。
      { id: 'TD-OLD-1', title: '回访老客户', priority: null, status: '待处理', dueDate: null, nextAction: null,
        owner: null, projectId: null, ext: {}, createdAt: null, updatedAt: null, projectName: null, projectStage: null, projectAlive: true },
      { id: 'TD-OLD-2', title: '已收尾的旧事', priority: null, status: '已完成', dueDate: null, nextAction: null,
        owner: null, projectId: null, ext: {}, createdAt: null, updatedAt: null, projectName: null, projectStage: null, projectAlive: true },
    ],
  };
  // 线索键 → 项目键同口径（intel-projects.js 注释：code:/fp:/body: 前缀）
  const projects = [
    {
      project_key: LEAD_KEY, project_name: PROJ_NAME, org: '某县农业农村局', area: '安徽',
      nodes: [{ source_id: 'src-1', url: 'https://example.org/ann/1', date: '2026-11-28', title: '采购公告' }],
    },
  ];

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
          case 'intel_get': return null;
          case 'dealer_get': return null;
          case 'data_dir_path': return '/tmp';
          case 'get_pending_brief': return null;
          case 'pending_owner_changes': return { changes: [] };
          // ── 线索池 ──
          case 'intel_leads_get': return { leads: db.leads.map((l) => ({ ...l })) };
          // ── 项目聚合 ──
          case 'intel_projects_get': return { projects: projects.map((p) => ({ ...p })) };
          case 'manual_project_list': return { manuals: [] };
          // ── 跟踪页数据源（PV.load / TV 新建弹层都走 project_list）──
          // 结构必须是 ProjectDigest[]：{ project: {...}, note_count, last_occurred_at }，
          // 不是扁平项目数组（PV.rows/bento 与 TV 新建弹层都读 d.project.id）。
          case 'project_list': return {
            projects: [{
              project: { id: 'P-1', name: PROJ_NAME, stage: 'active', client: '某县农业农村局', area: '安徽', owner: null },
              note_count: 1,
              last_occurred_at: '2026-11-28T10:00:00',
            }],
          };
          case 'project_notes_all': return { notes: [] };
          case 'project_migration_preview': return { plan: null };
          // ── 待办 ──
          case 'todo_list': return { todos: db.todos.map((t) => ({ ...t })) };
          // ── #846 的转待办唯一入口：走既有 intel_lead_act ──
          case 'intel_lead_act': {
            const key = payload && payload.key;
            const lead = db.leads.find((l) => l.dedup_key === key);
            if (!lead) throw new Error('条目不存在');
            if (payload.action === 'confirm') { lead.state = 'confirmed'; return { ok: true }; }
            if (payload.action === 'reject') { lead.state = 'rejected'; return { ok: true }; }
            if (payload.action === 'todo') {
              lead.state = 'todoed';
              const t = {
                id: 'TD-NEW-1', title: lead.title, priority: null, status: '待处理', dueDate: null,
                nextAction: null, owner: null, projectId: key, ext: { v34_source: 'intel' },
                createdAt: null, updatedAt: null, projectName: PROJ_NAME, projectStage: '意向',
                // projectAlive 必须为 true：后端按「项目是否被软删」给这一位，
                // 缺了它前端走 dead 分支、data-pv-open 不渲染（本轮实测踩过）。
                projectAlive: true,
              };
              db.todos.push(t);
              return { todo: t };
            }
            throw new Error('未知动作 ' + payload.action);
          }
          default: return {};
        }
      },
    },
    dialog: { open: async () => null },
    event: { listen: async () => () => {} },
  };
  win.__TAURI__.window = { getCurrent: () => ({ label: 'main' }) };

  // ── 模块装载：按 index.html 的真实顺序注入 <script>，不用 win.eval ──────────
  // 为什么不能用 win.eval（本轮实测踩过，别改回去）：
  //   浏览器里 `const $ = …` 写在脚本顶层会落进**全局词法环境**，后加载的脚本
  //   （project-views.js / todo-views.js）里那些裸引用 `$` / `render` / `YEAR`
  //   正是靠这个共享环境解析的。而 jsdom 的 `win.eval(src)` **每次都是独立的
  //   eval 作用域**，eval 结束作用域即销毁 ⇒ app.js 的顶层声明一个都不会外泄，
  //   typeof $ 全部是 undefined。之前那版「先 eval app.js，再把 $ / render 当参数
  //   注入各模块的包装函数」正是在补这个差异，但它把 app.js 排在**最前面**，
  //   与 index.html 的真实顺序（模块在前、app.js 最后）相反，且注入的是快照值
  //   而非活绑定（YEAR 会被 app.js 的 boot() 重新赋值，快照拿到的还是 2027）。
  // 改成真 script：runScripts:'dangerously' 下 appendChild(<script>) 会让 jsdom
  //   以**真实脚本**执行，顶层 const 进入共享的全局词法环境——与浏览器同构。
  const scriptOrder = ['intel-projects.js', 'project-views.js', 'todo-views.js', 'app.js'];
  for (const f of scriptOrder) {
    const el = win.document.createElement('script');
    el.textContent = fs.readFileSync(path.join(SRC, f), 'utf8');
    win.document.body.appendChild(el); // jsdom 在此刻同步执行
  }
  // 装载后用真 script 世界里能看见的事实校验：顶层绑定必须跨脚本可见，
  // 且 app.js 的 boot() 已把 YEAR 换成桩返回的 2027（活绑定而非快照）。
  const PROBE = ['$', 'esc', 'invoke', 'toast', 'gotoView', 'render', 'YEAR', 'state'];
  const el2 = win.document.createElement('script');
  el2.textContent = `window.__PROBE = {${PROBE.map((k) => `${JSON.stringify(k)}: typeof ${k}`).join(',')}, year: (typeof YEAR !== "undefined" ? YEAR : null)};`;
  win.document.body.appendChild(el2);
  for (const k of PROBE) {
    assert.notStrictEqual(win.__PROBE[k], 'undefined',
      `app.js 顶层没有 ${k}（project-views/todo-views 的裸引用会 ReferenceError）`);
  }
  // YEAR 的初值本来就是 2027（app.js L12），所以这里不断言「boot 已回填」——
  // 那只会在初值上假绿。只如实写：能读到它、且是数字；boot 是否真跑由 invoked 里
  // 有没有 fiscal_year 单独验（见各用例）。
  assert.strictEqual(typeof win.__PROBE.year, 'number', 'YEAR 必须可跨脚本读到（活绑定）');
  assert.ok(win.__IP && win.__PV && win.__TV, '三个模块必须都挂载成功（__IP/__PV/__TV）');
  return { win, invoked, db };
}

const click = (win, el) => el.dispatchEvent(new win.MouseEvent('click', { bubbles: true }));
const navBtn = (win, view) => win.document.querySelector(`#nav button[data-view="${view}"]`);

/** 进入跟踪页并激活「待办」页签；返回页签正文容器。 */
async function openTodoTab(win) {
  const b = navBtn(win, 'project');
  assert.ok(b, '导航缺「跟踪」入口');
  click(win, b);
  await sleep(120);
  const seg = win.document.querySelector('.pv-seg-btn[data-sub="todo"]');
  assert.ok(seg, '跟踪页分段控件缺「待办」页签');
  click(win, seg);
  await sleep(140);
  const body = win.document.getElementById('pv-todo-body');
  assert.ok(body, '待办页签缺稳定容器 #pv-todo-body');
  return body;
}

test('E2E · 跨单交界：线索确认 → 转待办（#846 入口）→ 跟踪页「待办」页签可见且状态正确', async () => {
  const { win, invoked, db } = bootApp();
  try {
    // ── 第 1 步：进「招标」版块，展开线索区，确认该线索 ──────────────────
    const intelNav = navBtn(win, 'intel');
    assert.ok(intelNav, '导航缺「招标」入口');
    click(win, intelNav);
    await sleep(160);

    const toggle = win.document.getElementById('ip-leads-toggle');
    assert.ok(toggle, '#846 线索区未渲染（缺 #ip-leads-toggle）——转待办入口没有下落处');
    click(win, toggle);
    await sleep(120);

    const card = win.document.querySelector(`[data-ip-lead="${LEAD_KEY}"]`);
    assert.ok(card, `线索卡未渲染（data-ip-lead=${LEAD_KEY}）`);
    assert.ok(/待确认/.test(card.textContent), '线索初态应为「待确认」');

    const confirmBtn = card.querySelector('[data-ip-lead-act="confirm"]');
    assert.ok(confirmBtn, '待确认态线索卡缺「确认」按钮');
    click(win, confirmBtn);
    await sleep(160);

    const actCalls1 = invoked.filter((x) => x.cmd === 'intel_lead_act');
    assert.strictEqual(actCalls1.length, 1, '确认动作未落到 intel_lead_act（走了别的通道）');
    // 跨 realm 对象原型不同，deepStrictEqual 会因 reference-equal 失败：逐字段断言
    assert.strictEqual(actCalls1[0].payload.action, 'confirm');
    assert.strictEqual(actCalls1[0].payload.key, LEAD_KEY);

    // 确认后状态变「已确认」，卡片上出现「→ 转待办」
    const card2 = win.document.querySelector(`[data-ip-lead="${LEAD_KEY}"]`);
    assert.ok(card2, '确认后线索卡消失了');
    assert.ok(/已确认/.test(card2.textContent), '确认后状态未刷新为「已确认」');
    const todoBtn = card2.querySelector('[data-ip-lead-act="todo"]');
    assert.ok(todoBtn, '已确认态线索卡缺「→ 转待办」（#846 新入口未挂上）');

    // ── 第 2 步：点「→ 转待办」，弹层 → 生成待办 ─────────────────────────
    click(win, todoBtn);
    await sleep(120);
    const mask = win.document.getElementById('ip-modal-mask');
    assert.ok(mask, '转待办入口没打开弹层（openTodoFor 未生效）');
    const go = mask.querySelector('#ip-t-go');
    assert.ok(go, '转待办弹层缺「生成待办」按钮');
    assert.ok(!go.disabled, '已确认线索的「生成待办」不该被前置校验禁掉（守卫回归）');
    // 前置校验横幅不该出现在已确认态
    assert.ok(!mask.querySelector('[data-ip-todo-guard="discovered"]'),
      '已确认线索仍显示「待先确认」横幅——前置校验状态没跟上');
    click(win, go);
    await sleep(180);

    const actCalls2 = invoked.filter((x) => x.cmd === 'intel_lead_act');
    assert.strictEqual(actCalls2.length, 2, '生成待办未落到 intel_lead_act');
    assert.strictEqual(actCalls2[1].payload.action, 'todo', '转待办请求体与 #846 契约不符');
    assert.strictEqual(actCalls2[1].payload.key, LEAD_KEY, '转待办请求体 key 口径不符');
    assert.strictEqual(actCalls2[1].payload.owner, null, '未填负责人时应显式传 null（未分配池）');
    assert.strictEqual(win.document.getElementById('ip-modal-mask'), null, '生成后弹层未关闭');
    assert.strictEqual(db.leads[0].state, 'todoed', '后端线索状态未推进到「已转待办」');

    // ── 第 3 步：切到跟踪页「待办」页签，刚转的那条必须在且状态正确 ──────
    const body = await openTodoTab(win);

    const rows = [...body.querySelectorAll('.td-row')];
    assert.ok(rows.length >= 3, `待办页签只渲染出 ${rows.length} 行（应含结转的 1 条 + 既有 2 条）`);
    const newRow = rows.find((r) => r.querySelector('.td-title') && r.querySelector('.td-title').textContent.trim() === PROJ_NAME);
    assert.ok(newRow, `结转待办「${PROJ_NAME}」未出现在跟踪页「待办」页签里（跨单交界断裂）`);
    // 状态口径以真实渲染为准：td-row 模板不写「待处理」字样，状态由
    // td-row--closed 类（isClosed 判定）与筛选按钮承载。断言「文本含待处理」
    // 在该模板下必然假红（本轮实测），改为断言「未被标为已闭环」+ 下面的筛选归属。
    assert.ok(!newRow.classList.contains('td-row--closed'), '结转待办不该被标为已闭环行（状态口径错了）');
    // 关联项目穿透仍可用（验收标准 4 的「状态正确」含这条入口）
    const pvOpen = newRow.querySelector('[data-pv-open]');
    assert.ok(pvOpen, '结转待办行缺 data-pv-open 关联项目入口（项目穿透断了）');
    assert.strictEqual(pvOpen.dataset.pvOpen, LEAD_KEY, 'projectId 与线索键不同口径');

    // ── 第 4 步：四态筛选在页签里真的生效（不是只在独立版块生效）─────────
    const closedBtn = body.querySelector('.td-f[data-td-f="closed"]');
    assert.ok(closedBtn, '页签缺「已闭环」筛选');
    click(win, closedBtn);
    await sleep(140);
    const body2 = win.document.getElementById('pv-todo-body');
    const closedRows = [...body2.querySelectorAll('.td-row')];
    assert.strictEqual(closedRows.length, 1, `「已闭环」筛选后应只剩 1 行，实际 ${closedRows.length}`);
    assert.ok(closedRows[0].textContent.includes('已收尾的旧事'), '「已闭环」筛选出错了行');

    const openBtn = body2.querySelector('.td-f[data-td-f="open"]');
    assert.ok(openBtn, '页签缺「待处理」筛选');
    click(win, openBtn);
    await sleep(140);
    const body3 = win.document.getElementById('pv-todo-body');
    const openRows = [...body3.querySelectorAll('.td-row')];
    assert.strictEqual(openRows.length, 2, `「待处理」筛选后应剩 2 行，实际 ${openRows.length}`);
    assert.ok(!openRows.some((r) => r.textContent.includes('已收尾的旧事')), '「待处理」筛选漏进已闭环行');
  } finally { closeAll(win); }
});

test('E2E · 待确认线索不许直接派发：转待办入口的前置校验在页签合并后仍生效', async () => {
  // 反证用例：把线索停在「待确认」，转待办必须被拦（不许开通道）。
  // 这条防止「为了 E2E 绿灯把 guard 拆了」——guard 属 #846 范围，本单不得削弱。
  const { win, db } = bootApp();
  try {
    const intelNav = navBtn(win, 'intel');
    click(win, intelNav);
    await sleep(160);
    click(win, win.document.getElementById('ip-leads-toggle'));
    await sleep(120);
    const card = win.document.querySelector(`[data-ip-lead="${LEAD_KEY}"]`);
    // 待确认态没有「→ 转待办」按钮（只有 确认 / 忽略）
    assert.ok(!card.querySelector('[data-ip-lead-act="todo"]'),
      '待确认线索不该出现「→ 转待办」按钮');
    // 从工具条入口强开弹层：必须带「待先确认」横幅且「生成待办」被禁
    const toolTodo = win.document.getElementById('ip-to-todo');
    if (toolTodo) {
      click(win, toolTodo);
      await sleep(120);
      const mask = win.document.getElementById('ip-modal-mask');
      if (mask) {
        assert.ok(mask.querySelector('[data-ip-todo-guard="discovered"]'), '待确认线索开弹层却无「待先确认」横幅');
        assert.ok(mask.querySelector('#ip-t-go').disabled, '待确认线索的「生成待办」未被禁');
        click(win, mask.querySelector('#ip-t-cancel'));
      }
    }
    assert.strictEqual(db.leads[0].state, 'discovered', '用例本身没改动后端状态');
  } finally { closeAll(win); }
});
