/* v3.5.21 守卫：卡片直转待办 / 卡片直转跟踪（用户 2026-12-19 两条反馈）
 *
 * 反馈①「这条信息需要转待办，并在待办内容里显示」：
 *   旧代码在 todoGuard 里对「未进线索池」直接拦，用户永远派不出待办；
 *   且待办只带标题与下一步，项目本身（采购人/阶段/公告原文）不在待办里。
 * 反馈②「发现转跟踪也不能正常新建，一并解决」：
 *   旧代码 (a) 拿自然年兜底（2026）而跟踪页按界面财年查（2027）→ 建了看不见；
 *   (b) 用 `ok > 0` 当建档门槛，快照滚动后标记数恒为 0 → 永远建不了。
 *
 * 本文件是**源码静态守卫**：它只证明接线正确，实际行为由 Playwright 端到端另验。
 */
const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");

const SRC = path.join(__dirname, "src");
const ip = fs.readFileSync(path.join(SRC, "intel-projects.js"), "utf8");
const tv = fs.readFileSync(path.join(SRC, "todo-views.js"), "utf8");
const css = fs.readFileSync(path.join(SRC, "tokens.css"), "utf8");

test("转待办：未进线索池不再硬拦，改为卡片直转（带 viaCard 标记）", () => {
  const guard = /function todoGuard\(key\) \{[\s\S]*?\n    \}/.exec(ip);
  assert.ok(guard, "todoGuard 必须存在");
  const g = guard[0];
  const noLead = /if \(!lead\) \{[\s\S]*?\n      \}/.exec(g);
  assert.ok(noLead, "「无线索行」分支必须存在");
  const body = noLead[0];
  assert.ok(!/blocked:\s*true/.test(body), "未进线索池不得再返回 blocked（否则用户永远转不了）");
  assert.ok(/viaCard:\s*true/.test(body), "未进线索池必须标记 viaCard（走卡片直转通道）");
  assert.ok(/未进线索池/.test(body), "必须向用户说明「未进线索池」仍可转（否则看起来像静默放行）");
  // 终态「已忽略」仍要拦：那是用户明确废弃的项目
  assert.ok(/lead\.state === "rejected"[\s\S]{0,160}blocked:\s*true/.test(g), "已忽略（终态）必须仍然拦");
});

test("转待办：卡片快照与内容预览必须由同一份数据生成", () => {
  assert.ok(/IP\.todoCardOf = function todoCardOf\(/.test(ip), "必须有 IP.todoCardOf（后端 CardSnapshot 的入参形态）");
  assert.ok(/IP\.todoPreviewLines = function todoPreviewLines\(/.test(ip), "必须有 IP.todoPreviewLines（点生成前先看见内容）");
  const card = /IP\.todoCardOf = function todoCardOf\(p, key\) \{[\s\S]*?\n  \};/.exec(ip)[0];
  for (const f of ["key", "title", "org", "area", "budget", "stage", "latest_date", "url", "source", "hit_words", "nodes"]) {
    assert.ok(new RegExp(f + ":").test(card), `卡片快照缺字段：${f}（后端 CardSnapshot 同名字段，缺一个就丢一块内容）`);
  }
  assert.ok(/nodes: nodes\.slice\(0, 60\)/.test(card), "公告节点要带上（否则待办里看不到公告原文）");
});

test("转待办：提交时把 card/due/priority 一起交给后端（表单值不再只是提示）", () => {
  const go = /q\("#ip-t-go"\)\?\.addEventListener\("click", async \(\) => \{[\s\S]*?\n      \}\);/.exec(ip);
  assert.ok(go, "#ip-t-go 必须存在");
  const b = go[0];
  assert.ok(/priority:\s*pri/.test(b), "优先级必须进 invoke 入参（旧版只写 flash、DB 里是 NULL）");
  assert.ok(/due:\s*due \|\| null/.test(b), "截止必须进 invoke 入参（旧版同样只写 flash）");
  assert.ok(/card,/.test(b), "未进线索池时必须把卡片快照传给后端");
  assert.ok(/key: viaCard \? cardKey : key/.test(b), "卡片直转的键必须用聚合键（换引擎键会重复派单）");
  // 弹层里要有预览块，且预览块与前缀说明同屏
  assert.ok(/ip-todo-preview/.test(ip), "弹层必须把「待办内容」预览渲染出来");
});

test("转跟踪：不再用自然年兜底，改用界面财年 YEAR", () => {
  const track = /\* v3.5.21（用户 2026-12-19「转跟踪也不能正常新建[\s\S]*?\n      \}/.exec(ip);
  assert.ok(track, "卡片直转跟踪分支必须存在（v3.5.21 注释块起头）");
  const b = track[0];
  assert.ok(!/year:\s*new Date\(\)\.getFullYear\(\)/.test(b), "建档不得再用自然年兜底（2026）——跟踪页按 2027 查，建了也看不见");
  // 注释里可能提到旧写法，断言只认「当财年用」的代码形态
  assert.ok(/year:\s*Number\(YEAR\) \|\| null/.test(b), "建档财年必须取界面 YEAR");
  assert.ok(/invoke\("project_create_from_card"/.test(b), "建档必须走 project_create_from_card（幂等 + 认领旧记录）");
});

test("转跟踪：建档不再被标记成功数挡住", () => {
  const track = /\* v3.5.21（用户 2026-12-19「转跟踪也不能正常新建[\s\S]*?\n      \}/.exec(ip)[0];
  assert.ok(!/verdict === "core" && ok > 0/.test(ip), "旧门槛 `verdict===core && ok>0` 必须删掉（快照滚动后恒为 0）");
  assert.ok(/card = IP\.todoCardOf\(sel, cardKey\)/.test(track), "建档用的卡片快照必须来自当前选中卡");
  assert.ok(/already_tracked/.test(track), "已建档要按「已跟踪」给话，不能当失败");
  assert.ok(/fiscal_year_realigned/.test(track), "错财年的旧记录被改回时要如实提示");
});

test("待办内容：ext.intel_card 必须在详情页渲染成「内容」段", () => {
  assert.ok(/function contentHtml\(t\)/.test(tv), "必须有 contentHtml");
  const fn = /function contentHtml\(t\) \{[\s\S]*?\n  \}/.exec(tv)[0];
  assert.ok(/t\.ext && t\.ext\.intel_card/.test(fn), "内容段必须读 ext.intel_card");
  for (const k of ["org", "area", "budget", "stage", "latest_date", "hit_words", "nodes", "origin_note"]) {
    assert.ok(new RegExp(k).test(fn), `内容段缺字段：${k}`);
  }
  assert.ok(/target="_blank"/.test(fn), "公告链接必须可直接打开原文");
  assert.ok(/if \(!c\) return "";/.test(fn), "没有 intel_card 的待办不得编造内容段");
  // 详情页必须真的把这一段挂上去
  const detail = /function detailView\(\) \{[\s\S]*?\n  \}/.exec(tv)[0];
  assert.ok(/\$\{contentHtml\(t\)\}/.test(detail), "detailView 必须渲染内容段");
});

test("样式：预览块与内容段必须有样式（否则掉进浏览器默认字体/无边框）", () => {
  assert.ok(/\.ip-todo-preview\b/.test(css), "缺 .ip-todo-preview 样式");
  assert.ok(/\.td-content\b/.test(css), "缺 .td-content 样式");
  assert.ok(/\.td-c-nodes\b/.test(css), "缺 .td-c-nodes 样式");
});
