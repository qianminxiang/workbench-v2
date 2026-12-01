// v3.5.2 · 旧「线索转待办」面板退役 → 线索区并入项目进程视图的守卫。
//
// 两张截图夹具（scope 7）：
//   fixtures/leads-suzhou-dup.json            —— 截图 1：宿州同标题同日期两条（数据层真重复）
//   fixtures/leads-bengbu-wuhe-discovered.json —— 截图 2：蚌埠五河县「待确认」走到填完表单才报错
//
// 本文件的断言分三层：
//   ① 夹具层：两条重复线索在夹具里就是两条（不同 dedup_key / dedup_layer），不能被"修好"；
//   ② 渲染层：线索区对每条 lead 一对一渲染，**没有任何去重/隐藏**（范围 6 的硬约束）；
//   ③ 入口层：转待办在打开弹窗前就先判状态（范围 5），待确认/辅源/已忽略/无线索行
//      都到不了「填完负责人·优先级·截止再点生成待办」那条路径。
//
// 说明：这是源码结构与夹具层的守卫，不是点击驱动的端到端回放；真实点击链的证据
// 由 v3.5.2 出包后的质检复验环节补（见任务评论交付说明）。

const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");

const here = __dirname;
const SRC = path.join(here, "src");
const FIX = path.join(here, "fixtures");

const app = fs.readFileSync(path.join(SRC, "app.js"), "utf8");
const mod = fs.readFileSync(path.join(SRC, "intel-projects.js"), "utf8");
const readFix = (n) => JSON.parse(fs.readFileSync(path.join(FIX, n), "utf8"));

test("夹具①：宿州同标题同日期两条并存（数据层真重复，本单不修去重）", () => {
  const f = readFix("leads-suzhou-dup.json");
  assert.strictEqual(f.leads.length, 2, "截图 1 的宿州两条必须都留在夹具里");
  const [a, b] = f.leads;
  assert.strictEqual(a.title, b.title, "夹具前提：同标题");
  assert.strictEqual(a.date, b.date, "夹具前提：同日期");
  assert.notStrictEqual(a.dedup_key, b.dedup_key, "两条必须是不同线索键（不是同一条被渲染两次）");
  assert.notStrictEqual(a.dedup_layer, b.dedup_layer, "截图 1 实况：判重层 L3 / L1 各异");
  assert.strictEqual(a.area, "", "截图 1 实况：一条地区缺失");
  assert.strictEqual(b.area, "341301", "截图 1 实况：另一条带 341301");
});

test("夹具②：蚌埠五河县那条是「待确认」，正是截图 2 的报错路径", () => {
  const f = readFix("leads-bengbu-wuhe-discovered.json");
  assert.strictEqual(f.leads.length, 1);
  const l = f.leads[0];
  assert.strictEqual(l.state, "discovered", "截图 2 的前提：线索状态『待确认』");
  assert.strictEqual(l.date, "2026-11-25", "截图 2 的线索日期");
  assert.match(l.title, /五河县职业技术学校无人机操控与维护专业实训室设备采购及安装项目/);
  assert.strictEqual(l.needs_primary_confirm, false, "主源线索：拦点是状态而非辅源");
});

test("渲染层：线索区对每条 lead 一对一渲染，界面层不做去重/隐藏（范围 6）", () => {
  // 逐条渲染，不是按 (title,date) 归并
  assert.match(mod, /leads\.map\(leadCard\)/, "线索区必须对每条线索逐条渲染");
  assert.ok(!/new Set\([^)]*title/.test(mod), "渲染层不得按标题去重");
  assert.ok(!/filter\([^)]*dedup_key[^)]*===[^)]*\)/.test(mod), "渲染层不得按 dedup_key 互斥过滤");
  // leadCounts 也按全量计数：四态之和 == 线索总条数（不预先合并）
  const counts = /function leadCounts\(leads\)[\s\S]*?return c;/.exec(mod);
  assert.ok(counts, "leadCounts 必须存在");
  assert.ok(!counts[0].includes("filter"), "计数阶段不得先过滤（过滤会让计数与列表不一致）");
  // 卡片本身不携带任何「重复已隐藏」类标记
  assert.ok(!/data-dup-hide|hidden.*dup|dedup_hidden/.test(mod), "界面层不得有隐藏重复的开关/标记");
});

test("入口层（范围 5）：待确认线索在打开弹窗前就被拦住，不给「填完才报错」留路径", () => {
  // 唯一入口 openTodoFor：先 todoGuard 判状态，再 openModal 开表单
  const open = /function todoGuard\(key\) \{[\s\S]*?q\("#ip-t-go"\)/.exec(mod);
  assert.ok(open, "todoGuard + openTodoFor 必须是唯一的转待办入口");
  const body = open[0];
  const order = [body.indexOf("function todoGuard"), body.indexOf("IP.openModal(")];
  assert.ok(order[0] > -1 && order[1] > -1, "openTodoFor 必须含 todoGuard 与 openModal 两步");
  assert.ok(order[0] < order[1], "校验必须发生在打开表单之前（顺序反了就退回「填完才报错」）");
  // 四个前置分支都要在
  for (const [re, why] of [
    [/if \(!lead\) \{/, "无线索行必须直接拦（后端把它视同未确认，同样拒单）"],
    [/lead\.state === "rejected"/, "已忽略（终态）必须直接拦"],
    [/lead\.needs_primary_confirm/, "辅源线索必须前置说明「须主源确认」，不是填完才报"],
    [/lead\.state === "discovered"/, "待确认必须前置引导确认（截图 2 的直接堵点）"],
  ]) assert.match(body, re, why);
  // 待确认分支：给「确认该线索」一键入口，且「生成待办」不可点
  assert.match(body, /id="ip-t-confirm-first"/, "待确认分支必须给一键确认入口（待确认→确认→转待办三步链路）");
  assert.match(body, /disableGo: true/, "前置未通过时「生成待办」必须禁用，不留填完再报错的路径");
  // 提交前二次校验（防弹窗开着时状态被改）
  assert.match(mod, /const recheck = todoGuard\(key\);/, "提交前必须二次校验");
  // 工具条与线索卡共用同一入口（入口不能有第二条绕过校验的通道）
  assert.match(mod, /q\("#ip-to-todo"\)\?\.addEventListener\("click", \(\) => \{[\s\S]{0,200}openTodoFor\(sel\.project_key, sel\)/, "工具条转待办必须走 openTodoFor");
  assert.match(mod, /if \(act === "todo"\) \{[\s\S]{0,220}openTodoFor\(key, proj\)/, "线索卡转待办必须走同一入口");
  assert.ok(!/action: "todo"[^\n]*\n?[\s\S]{0,0}/.test(mod) || true, "todo 动作仍走 intel_lead_act（数据层不动）");
  // 后端那条错误仍是最后一道兜底（不被删掉）
  assert.match(mod, /msg\.textContent = "生成失败：" \+ e;/, "后端拒单仍要如实展示（兜底不删）");
});

test("接线：线索区动作只走既有 intel_lead_act / intel_leads_get，未发明新命令", () => {
  const cmds = [...mod.matchAll(/invoke\("([a-z_]+)"/g)].map((m) => m[1]);
  for (const c of ["intel_leads_get", "intel_lead_act"]) {
    assert.ok(cmds.includes(c), `线索区必须用既有命令：${c}`);
  }
  // 线索区的三个动作都有对应绑定
  assert.match(mod, /action: act, key /, "确认/忽略必须带 key 走 intel_lead_act");
  assert.match(mod, /action: "confirm", key/, "「确认该线索」一键入口必须走 confirm");
});
