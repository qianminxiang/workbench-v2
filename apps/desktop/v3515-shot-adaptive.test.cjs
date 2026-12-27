/* v3.5.15 守卫（2026-12-19 用户反馈「照片大小要按红框比例，图片大小根据文字换行总高度
 * 自适应调整」）
 *
 * 这一轮改的是「尺寸由谁决定」：以前缩略是写死的 76×57 / 88×66，照片再大也大不过这两组数；
 * 现在要求
 *   ① 比例跟用户红框一致（量得 322×240 ≈ 1.34 → 4:3，正是横构图照片的天然比例）；
 *   ② 高度跟该卡文字列（日期/标题/正文换行/元信息）的实际高度走；
 *   ③ 两张合计不得超过卡片内容宽的 46%，否则整块按比例降高，保证文字还有可读宽度。
 * jsdom 没有排版引擎（clientWidth/矩形全是 0），所以这里钉的是「契约与接线」，
 * 真实像素由 pw-verify-515 用 Chromium 量。
 */
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

// 本地在 v3513/ 根目录跑、构建机在 apps/desktop/ 里跑，两处都要能定位源码
const SRC = ["src", path.join("apps", "desktop", "src")]
  .map((r) => path.join(__dirname, r))
  .find((p) => fs.existsSync(path.join(p, "project-views.js")));
const JS = path.join(SRC, "project-views.js");
const CSS = path.join(SRC, "tokens.css");
const read = (p) => fs.readFileSync(p, "utf8");

test("v3.5.15 比例：照片按红框 4:3 铺开，不再是写死像素", () => {
  const v = read(JS);
  const c = read(CSS);
  assert.ok(/const SHOT_RATIO = 4 \/ 3;/.test(v), "缺 4:3 比例常量（用户红框 322×240≈1.34）");
  assert.ok(/const SHOT_MIN_H = \d+;/.test(v) && /const SHOT_MAX_H = \d+;/.test(v),
    "缺高度下限/上限（超长正文会把照片顶到卡片外）");
  assert.ok(/const SHOT_BLOCK_MAX = 0\.46;/.test(v), "缺「两图合计≤46% 卡宽」的兜底");
  assert.ok(/function syncShots\(\)/.test(v), "缺尺寸同步函数");
  assert.ok(v.includes('shots.style.setProperty("--shot-w"') && v.includes('shots.style.setProperty("--shot-h"'),
    "尺寸没有落到 CSS 变量上");
  // 样式侧必须吃变量，而不是继续写死
  assert.ok(/\.pv-tl-shot\s*\{[^}]*width:\s*var\(--shot-w/.test(c), ".pv-tl-shot 仍写死宽度");
  assert.ok(/\.rv-shot\s*\{[^}]*width:\s*var\(--shot-w/.test(c), ".rv-shot 仍写死宽度");
  assert.ok(!/\.pv-tl-shot\s*\{[^}]*width:\s*88px/.test(c), "旧 88px 写死口径没清干净");
  assert.ok(!/\.rv-shot\s*\{[^}]*width:\s*76px/.test(c), "旧 76px 写死口径没清干净");
});

test("v3.5.16 统一：同一屏内取最大文字高度，全屏照片尺寸一致", () => {
  const v = read(JS);
  const fn = v.slice(v.indexOf("function syncShots()"), v.indexOf("/** app.js render() 每帧调用"));
  assert.ok(fn.includes(".pv-tl-main, .rv-main"), "没有取左列文字容器");
  assert.ok(fn.includes(".pv-tl-shots, .rv-shots"), "没有取右列照片容器");
  assert.ok(/main\.getBoundingClientRect\(\)\.height/.test(fn), "高度不是取文字列实测高度");
  // 用户「取最大值」：同屏取最大文字高度，而不是每条各算各的
  assert.ok(/Math\.max\(\.\.\.rows\.map\(\(r\) => r\.main\.getBoundingClientRect\(\)\.height\)\)/.test(fn),
    "没有取同屏最大文字高度（又退回每条各算各的）");
  assert.ok(fn.includes("SHOT_BLOCK_MAX") && fn.includes("SHOT_RATIO"), "46% 兜底 / 4:3 比例没进计算");
  assert.ok(/Math\.min\(\.\.\.caps\)/.test(fn), "统一高度没有被最窄那张卡的 46% 宽度上限压住");
  assert.ok(v.includes("function shotScope(card)") && /const g = shotScope\(card\)/.test(fn),
    "缺分屏（抽屉 / 时间线 / 河流各自统一，互不牵连）");
  assert.ok(/groups\.forEach\(\(rows, g\)/.test(fn), "没有按屏统一计算");
  assert.ok(/rows\.forEach\(\(r\) => \{/.test(fn), "统一后的尺寸没有落到同一屏的每张卡上");
  assert.ok(fn.includes("shotMemo"), "缺缓存（文字列被挤窄会改行数，每帧重算会来回抖）");
  assert.ok(/shotMemo\.get\(key\)/.test(fn) && /shotMemo\.set\(key/.test(fn), "缓存没真正读写");
});

test("v3.5.15 接线：页面每次 render 与抽屉渲染后都会同步尺寸", () => {
  const v = read(JS);
  const syncFn = v.slice(v.indexOf("PV.sync = function sync(view)"), v.indexOf("PV.sync = function sync(view)") + 320);
  assert.ok(syncFn.includes("syncShots();"), "PV.sync（app.js 每帧 render 后调用）没有同步照片尺寸");
  assert.ok(syncFn.includes("closeAllOverlays()"), "切走任务版块仍要拆浮层（旧行为不能丢）");
  const resizeAt = v.indexOf('window.addEventListener("resize"');
  assert.ok(resizeAt > 0 && v.slice(resizeAt, resizeAt + 160).includes("syncShots"),
    "窗口变窄后没有重量（统一高度按卡宽算，46% 上限会失效）");
  const drawerFn = v.slice(v.indexOf("function updateDrawer("), v.indexOf("function bindDrawerShell("));
  assert.ok(drawerFn.includes("syncShots();"), "抽屉渲染后没有同步照片尺寸（抽屉不走 app.js 的 render 钩子）");
});

test("v3.5.15 不回归：仍是两张 + 角标，行内仍然没有编辑/删除按钮", () => {
  const v = read(JS);
  assert.equal((v.match(/imgs\.slice\(0, 2\)/g) || []).length, 2, "河流与时间线都必须是默认 2 张");
  assert.ok(v.includes('class="pv-tl-shot-more"') || v.includes("pv-tl-shot-more"), "超出张数的角标丢了");
  assert.ok(!/class="pv-tl-edit"|class="rv-edit"|class="pv-tl-del"|class="rv-del"/.test(v),
    "行内又出现编辑/删除按钮");
});
