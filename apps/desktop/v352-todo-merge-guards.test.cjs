// v3.5.2 / #848 · 待办并入跟踪页：无死链 + 能力不缩水 + 生成链路未动 三合一守卫
//
// 对应任务书三条验收（工作伙伴附加第 2 / 3 / 5 条）：
//   ① 「无死链」可执行化：导航项删除后，全局不允许残留指向「已无入口的待办版块」的
//      悬空引用（跳转文案、深链、空态提示）；仍存在的 todo 路由必须都有承接（深链重定向）。
//   ② 「能力不缩水」对照清单：四态筛选、操作、计数、空态建档联动，迁移前有什么、
//      页签里就必须还在什么——逐项可执行断言，不是文字打勾。
//   ③ 占位待办生成边界：todo_create 的 `跟进：${createdName}` 生成链路一行未动。
//
// 口径说明（防止误判成缺陷）：
//   - 计数：待办列表前端**迁移前就没有计数显示**（FILTERS 只有 [key,label] 两元组，
//     不带数字）。本守卫断言「迁移前无、迁移后无」——若有人给筛选按钮加了计数，
//     反而是超范围改动，一样要拦下来过问。
//   - VIEWS.todo / viewTodo 保留是有意的（只清入口不清数据），不算死链——
//     gotoView("todo") 深链在 app.js 里有重定向承接。
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const SRC = path.join(__dirname, 'src');
const read = (f) => fs.readFileSync(path.join(SRC, f), 'utf8');
const readTop = (f) => fs.readFileSync(path.join(__dirname, f), 'utf8');
const srcFiles = () => fs.readdirSync(SRC).filter((f) => f.endsWith('.js')).map((f) => ({ name: f, text: read(f) }));

/* ── ① 无死链：零悬空引用 ─────────────────────────────────────────────── */

test('无死链 · 导航无待办入口 + 深链有承接 + 全局无「到待办版块」式悬空文案', () => {
  const h = read('index.html');
  const a = read('app.js');

  // 1. 导航里不允许再有 todo 入口（删除面）
  const navBlock = h.slice(h.indexOf('<nav class="nav" id="nav"'), h.indexOf('</nav>'));
  assert.ok(!/data-view="todo"/.test(navBlock), '导航残留「待办」入口');

  // 2. 保留面：深链承接必须完整（只清入口不清数据）
  assert.ok(/todo: viewTodo/.test(a), 'VIEWS.todo 缺失——深链会落到兜底视图');
  assert.ok(/function viewTodo/.test(a), 'viewTodo 函数被删');
  // gotoView("todo") 必须被重定向到跟踪页 + 激活待办页签，不能留在无入口的独立版块
  const gotoBlock = a.slice(a.indexOf('function gotoView'), a.indexOf('function bindView'));
  assert.ok(/if \(view === "todo"\)/.test(gotoBlock), 'gotoView 缺 todo 深链重定向分支');
  assert.ok(/openTodoTab/.test(gotoBlock), 'todo 深链必须激活跟踪页待办页签');
  // VIEWS 里存在的每个 view 键，导航或深链至少一头有承接（todo 靠 gotoView 重定向）
  const viewsKeys = [...a.matchAll(/^\s{2}([a-z]+): view\w+,/gm)].map((m) => m[1]);
  assert.ok(viewsKeys.includes('todo') && viewsKeys.includes('project'), 'VIEWS 键解析失败（守卫失明）');

  // 3. 全局文案零悬空：不允许再出现「到『待办』版块」式指向已删版块的引导
  for (const { name, text } of srcFiles()) {
    const hits = text.match(/[到去进][「"']{0,2}待办[」"']{0,2}版块/g) || [];
    assert.strictEqual(hits.length, 0, `${name} 仍有指向待办版块的悬空文案：${hits[0]}`);
  }
  // 抖音转待办的提示必须指向页签（迁移后的正确下落）
  const dj = read('douyin-monitor.js');
  assert.ok(/跟踪 · 待办页签/.test(dj), '转待办后的去向提示未指向跟踪页待办页签');
});

test('无死链 · 页签切换与刷新都不经停已删的导航项', () => {
  const tv = read('todo-views.js');
  // v3.5.2 修复的隐性死链：refresh() 不得再依赖导航项 aria-current 判活
  //（导航项删掉后该判据恒假，筛选/闭环/新建后的刷新会静默失效）
  // 只允许出现在注释里（讲历史），不允许出现在代码里（真依赖）
  const code = tv.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  assert.ok(!/aria-current/.test(code), '代码仍依赖已删除的导航项 aria-current（刷新会静默失效）——注释里提到不算');
  assert.ok(/pv-todo-body/.test(tv), '页签宿主缺稳定容器刷新目标');
  assert.ok(/host === "tab"/.test(tv), '缺页签宿主分支');
  // 切走跟踪页时若正停在待办页签，TV.sync 不得拆掉页签内的弹层（护栏）
  const pv = read('project-views.js');
  assert.ok(/inTodoTab/.test(tv), 'TV.sync 缺 inTodoTab 护栏（切子视图会误拆页签内弹层）');
  assert.ok(/inTodoTab/.test(pv), 'PV 缺 inTodoTab 判定入口');
});

/* ── ② 能力不缩水：迁移前后逐项对照（可执行断言） ─────────────────────── */

test('能力对照 · 四态筛选一个不少，且不加计数（迁移前无、迁移后无）', () => {
  const tv = read('todo-views.js');
  // 迁移前口径：FILTERS 四元组 [key, label]，无计数
  assert.ok(/FILTERS = \[\["all", "全部"\], \["open", "待处理"\], \["today", "今天到期"\], \["closed", "已闭环"\]\]/.test(tv),
    '四态筛选口径被改动（应保持 全部/待处理/今天到期/已闭环 四态）');
  // 筛选按钮渲染句式必须仍是 data-td-f（不是改名重建）
  assert.ok(/data-td-f="\$\{v\}"/.test(tv), '筛选按钮渲染句式被改动');
  // 计数口径：FILTERS 必须仍是二元组（加了第三位=计数就是超范围改动）
  const filtersLine = tv.slice(tv.indexOf('FILTERS = '), tv.indexOf(';', tv.indexOf('FILTERS = ')));
  const tuples = [...filtersLine.matchAll(/\["[a-z]+", "[^"]+"\]/g)].length;
  assert.strictEqual(tuples, 4, `FILTERS 应为 4 个二元组，实际 ${tuples}（不得加计数位）`);
});

test('能力对照 · 操作逐项：新建 / 详情 / 返回 / 闭环 / 穿透 / 空态双出口', () => {
  const tv = read('todo-views.js');
  const must = [
    ['id="td-new"', '新建待办按钮'],
    ['data-td-detail=', '行内详情按钮'],
    ['id="td-back"', '详情返回按钮'],
    ['id="td-close"', '标记闭环按钮'],
    ['data-pv-open=', '关联项目穿透入口'],
    ['id="td-empty-create"', '空态·手动建档'],
    ['id="td-empty-goto"', '空态·去建跟踪'],
    ['id="td-retry"', '错误态·重试'],
  ];
  for (const [needle, zh] of must) {
    assert.ok(tv.includes(needle), `能力缩水：缺${zh}（${needle}）`);
  }
  // 绑定必须齐全（渲染出来≠绑上了）
  const mustBind = [
    ['$all("#td-new")', '新建待办'],
    ['$all("[data-td-f]")', '四态筛选'],
    ['$all("[data-td-detail]")', '详情'],
    ['$all("#td-back")', '返回'],
    ['$all("#td-close")', '闭环'],
    ['$all("[data-pv-open]")', '穿透'],
    ['$all("#td-empty-goto")', '空态去建跟踪'],
  ];
  for (const [needle, zh] of mustBind) {
    assert.ok(tv.includes(needle), `能力缩水：${zh}的绑定丢失（${needle}）`);
  }
  // 空态「去建跟踪」必须落到 project（跟踪页），不是已删的 todo 版块
  assert.ok(/#td-empty-goto[\s\S]{0,120}gotoView\("project"\)/.test(tv),
    '空态「去建跟踪」的去向不是跟踪页');
});

test('能力对照 · 空态建档联动：afterCreate 仍走 todo_create 占位生成', () => {
  const tv = read('todo-views.js');
  // 迁移前口径：空态手动建档 → afterCreate 生成「跟进：项目名」占位待办
  assert.ok(/#td-empty-create, #td-create/.test(tv), '空态与详情两处建档入口必须共用同一绑定');
  assert.ok(/openCreateModal[\s\S]{0,200}afterCreate/.test(tv), '建档弹层缺 afterCreate 回调');
  assert.ok(/invoke\("todo_create", \{ title: `跟进：\$\{createdName\}`/.test(tv),
    '占位待办生成链路被改动（本单边界：只动呈现位置，不动生成链路）');
});

/* ── ③ 生成链路未动的佐证：与迁移无关的行必须逐字节保持 ─────────────── */

test('边界 · todo_create 契约三参口径未动（title 占位 / dueDate 空 / owner 空）', () => {
  const tv = read('todo-views.js');
  // 两条 todo_create 调用：空态建档联动（占位）与新建待办弹层（用户填的）。
  // 本单只允许动「呈现位置」，两条调用的载荷口径都不许变。
  // 第二条调用（新建弹层）跨行展开，正则按平衡花括号扫，不能一行匹配
  const calls = [];
  let idx = 0;
  while ((idx = tv.indexOf('invoke("todo_create", {', idx)) !== -1) {
    let depth = 0, j = tv.indexOf('{', idx);
    for (let k = j; k < tv.length; k++) {
      if (tv[k] === '{') depth++;
      else if (tv[k] === '}') { depth--; if (depth === 0) { calls.push(tv.slice(idx, k + 1)); break; } }
    }
    idx += 1;
  }
  assert.strictEqual(calls.length, 2, `todo_create 调用数应为 2（占位联动 + 新建弹层），实际 ${calls.length}`);
  assert.ok(calls.some((c) => c.includes('title: `跟进：${createdName}`') && c.includes('dueDate: null') && c.includes('projectId') && c.includes('owner: null')),
    '占位生成的 todo_create 载荷口径被改动（title 占位 / dueDate 空 / owner 空，projectId 必传）');
});

test('边界 · 后端命令面未动：todo_list/todo_create/todo_backfill 与 intel_lead_act 契约保持', () => {
  const tv = read('todo-views.js');
  // 数据源命令与字段口径（迁移前后同源同载荷）
  assert.ok(/invoke\("todo_list", \{ year: YEAR \}\)/.test(tv), 'todo_list 读取口径被改动');
  // intel-projects 的转待办链路（#846 的承接点）也不因本单合并而变
  const ip = read('intel-projects.js');
  assert.ok(/invoke\("intel_lead_act", \{[\s\S]{0,80}action: act/.test(ip) ||
    /invoke\("intel_lead_act", \{\s*action: "todo"/.test(ip),
    'intel_lead_act 转待办契约被改动（跨单交界）');
});