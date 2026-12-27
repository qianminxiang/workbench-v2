/* v3.5.11 · 全年河流导出 PNG + 排版口径守卫（node --test，零依赖）
 *
 * 用户 2026-12-19 的四点反馈里，落在本文件的是两条：
 *   ① 「河流页面增加 PNG 导出功能」——按钮要真接上导出模块，导出要真能产出参数完整的 PNG；
 *   ② 「时间线和河流的展示内容是不是重复了」——导出图与界面同口径：标题只是正文前缀时
 *      不得重复印一遍（建档默认标题 = 正文首行前 40 字，这是重复的根因）。
 * 另外钉住导出图的两个排版底线：正文不做省略号截断、标点不落行首、图里不出现本机绝对路径。
 */
"use strict";

const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");

const SRC = path.join(__dirname, "src");
const PE_FILE = path.join(SRC, "project-export.js");
const PV = path.join(SRC, "project-views.js");
const CSS = path.join(SRC, "tokens.css");

/** 在受控 window 里加载导出模块，拿回 __PE（不碰 DOM / 不触网）。 */
function loadPE() {
  const code = fs.readFileSync(PE_FILE, "utf8");
  const win = {};
  const fn = new Function("window", "performance", `${code}\nreturn window.__PE;`);
  const pe = fn(win, { now: () => 0 });
  assert.ok(pe && typeof pe.exportRiver === "function", "project-export.js 没挂上 __PE.exportRiver");
  return pe;
}

const LONG_BODY =
  "中午到达阜阳鸿诚着手调研阜阳航投项目，下午和王威龙一起整理出了该项目的第一批次信息获取和拜访单位名单：" +
  "1、阜阳航投项目管理部 2、阜阳移动政企事业部 3、招标代理安徽国轩项目管理有限公司 " +
  "4、阜阳市农业农村局农机化管理科 5、阜阳市数据资源管理局。";

const MODEL = {
  exportedAt: "2026-12-19 11:50:00",
  notes: [
    { id: "N1", occurred_at: "2026-11-01T00:00:00Z", kind: "note", body: "https://www.fywx.com.cn/article-292467-1.html",
      title: "", place: "", people: "", attachments: [], __p: { id: "P1", name: "阜阳市一网统飞项目" } },
    { id: "N2", occurred_at: "2026-11-17T14:20:00Z", kind: "visit", body: LONG_BODY,
      // 建档自动标题 = 正文前 40 字 → 属于「同源标题」，导出图里不得再单独印一遍
      title: LONG_BODY.slice(0, 40), place: "阜阳鸿诚", people: "王威龙", attachments: [], __p: { id: "P1", name: "阜阳市一网统飞项目" } },
    { id: "N3", occurred_at: "2026-12-08T15:20:00Z", kind: "milestone",
      body: "与阜阳国资委李主任确认采购意向，招标时间窗口定在 12 月下旬，预算口径 380 万。",
      // 独立标题（不是正文前缀）→ 必须单独出现
      title: "采购意向确认", place: "阜阳国资委", people: "李主任", attachments: [], __p: { id: "P1", name: "阜阳市一网统飞项目" } },
  ],
};

test("v3.5.11 河流导出排版：按月分组、正文完整、同源标题不重复、不出现绝对路径", () => {
  const PE = loadPE();
  const built = PE.buildRiverSvg(MODEL);
  const svg = built.svg;

  // 抬头与全局统计
  assert.ok(svg.includes("全年河流"), "缺抬头");
  assert.ok(svg.includes("河流记录了 3 个动作，流经 1 个项目"), "缺全局统计句");

  // 月份节点由记录真实日期生长（2 个月，不预置空月份）
  assert.ok(svg.includes("2026 年 11 月") && svg.includes("2026 年 12 月"), "缺月份节点");
  assert.ok(!svg.includes("2026 年 10 月"), "出现了没有记录的空月份");
  assert.strictEqual(built.stats.months, 2, "月份数统计不对");

  // 正文完整：长正文的结尾（省略号截断时会丢）必须在图里
  assert.ok(svg.includes("阜阳市数据资源管理局。"), "长正文被截断——导出图必须是完整正文");
  assert.ok(!svg.includes("…"), "导出图出现省略号（截断）");
  assert.ok(svg.includes("与阜阳国资委李主任确认采购意向"), "短正文丢了");

  // 同源标题只出现一次（标题 = 正文前 40 字 → 正文里已含，不再单独印）
  const t = MODEL.notes[1].title;
  const dup = svg.split(t.slice(0, 20)).length - 1;
  assert.strictEqual(dup, 1, `同源标题被重复渲染了 ${dup} 次（用户看到的「重复」就是它）`);

  // 独立标题必须单独出现
  assert.ok(svg.includes("采购意向确认"), "独立标题没渲染");

  // 记录数 / 画布口径
  assert.strictEqual(built.stats.notes, 3, "记录数不对");
  assert.strictEqual(built.width, 900, "导出图宽度口径变了（900 逻辑宽 ×2 栅格）");
  assert.ok(built.height >= 600, "画布高度过小");

  // 不出现本机路径 / 文件协议（导出图只该有数据，不该泄路径）
  assert.ok(!/\/home\/|C:\\|file:\/\/|\\Users\\/.test(svg), "导出图里出现了本机绝对路径");
});

test("v3.5.11 文本排版：标点不落行首（避头标点悬挂）", () => {
  const PE = loadPE();
  const size = 13;
  // 宽度刚好装 5 个汉字：第 6 个字符是「、」，应悬挂在第 1 行行尾而不是跑到第 2 行行首
  const lines = PE.wrapText("一二三四五、六七八", size * 5, size, 0);
  assert.ok(lines.length >= 2, "没换行，用例前提不成立");
  assert.ok(!/^[、。，；：！？）】」』]/.test(lines[1]), `第二行以标点开头：${JSON.stringify(lines)}`);
  assert.ok(lines[0].endsWith("、"), `标点没有悬挂在第一行行尾：${JSON.stringify(lines)}`);
});

test("v3.5.11 河流导出编排：空河流拒出空图、正常导出产出完整参数、缩略按上限取", async () => {
  const PE = loadPE();

  // 空河流：直接报错，不出空图
  await assert.rejects(
    () => PE.exportRiver([], async () => ({}), new Date("2026-12-19T11:50:00")),
    (e) => e && e.code === "E_NO_NOTES",
    "空河流必须报 E_NO_NOTES，不能交一张空图",
  );

  // 栅格化在 node 里没有 canvas，按约定只验它被调用一次、拿到的是整幅 SVG
  let rasterized = null;
  PE.rasterize = async (svg, w, h) => {
    rasterized = { w, h, hasRiver: svg.includes("全年河流") };
    return "data:image/png;base64,AAAA";
  };

  const calls = [];
  const invoke = async (cmd, args) => {
    calls.push({ cmd, args });
    if (cmd === "project_attachments") {
      return { attachments: [
        { id: "A1", note_id: args.noteId, ext: "png", file_name: "a.png" },
        { id: "A2", note_id: args.noteId, ext: "jpg", file_name: "b.jpg" },
        { id: "A3", note_id: args.noteId, ext: "pdf", file_name: "c.pdf" },
      ] };
    }
    if (cmd === "project_attachment_data") return { data_url: "data:image/png;base64,iVBORw0KGgo=" };
    if (cmd === "project_export_png") {
      return { path: "/data/exports/" + args.fileName, file_name: args.fileName, bytes: 1024, project_id: null };
    }
    throw new Error("unexpected " + cmd);
  };

  const notes = MODEL.notes.map((n, i) => Object.assign({}, n, { attachment_count: i === 0 ? 0 : 1 }));
  const r = await PE.exportRiver(notes, invoke, new Date("2026-12-19T11:50:00"));

  assert.strictEqual(r.pages, 1, "河流导出应为单页长图");
  assert.strictEqual(r.fileName, "全年河流-20261219.png", "文件名口径不符");
  assert.strictEqual(r.notes, 3, "导出记录数不对");
  assert.strictEqual(r.months, 2, "导出月份数不对");
  assert.deepStrictEqual(r.paths, ["/data/exports/全年河流-20261219.png"], "落盘路径没回传");

  // 栅格化确实拿到整幅画布（宽度 = 900，高度与排版一致）
  assert.ok(rasterized && rasterized.hasRiver, "栅格化没拿到河流 SVG");
  assert.strictEqual(rasterized.w, 900, "栅格宽度不是 900");
  assert.strictEqual(rasterized.h, r.height, "栅格高度与排版高度不一致");

  // 落盘参数：projectId 必须显式为 null（全年河流是跨项目视图，不归属单个项目）
  const png = calls.find((c) => c.cmd === "project_export_png");
  assert.ok(png, "没调用 project_export_png");
  assert.strictEqual(png.args.projectId, null, "全年河流导出把 projectId 传成了具体项目");
  assert.ok(String(png.args.pngBase64).startsWith("data:image/png;base64,"), "pngBase64 不是 PNG data URL");

  // 缩略：每条最多 2 张（第 3 个附件是 pdf，不进图）
  const dataCalls = calls.filter((c) => c.cmd === "project_attachment_data");
  assert.ok(dataCalls.length <= 2 * notes.length, "缩略取数超出「每条 2 张」上限");
  assert.ok(dataCalls.every((c) => c.args.noteId), "缩略取数缺 noteId");
});

test("v3.5.11 河流导出接线：按钮 → 导出模块 → 结果回显 三处都在", () => {
  const v = fs.readFileSync(PV, "utf8");
  const c = fs.readFileSync(CSS, "utf8");

  assert.ok(v.includes('id="pv-river-png"'), "河流页缺导出按钮");
  assert.ok(v.includes('id="pv-river-export-note"'), "缺导出结果回显位");
  assert.ok(v.includes("bindRiverExport($(\"#pv-river-png\"), $(\"#pv-river-export-note\"))"), "导出按钮没有接上处理器");
  assert.ok(v.includes("PE.exportRiver(st.river.notes, invoke, new Date())"), "导出没走 __PE.exportRiver");

  // 有记录才给按钮的语义：等待态不出现导出按钮（空图无意义）
  const wait = v.slice(v.indexOf("function riverWaitCard"), v.indexOf("function riverStream"));
  assert.ok(!/pv-river-png/.test(wait), "「河流等待第一笔动作」态不该出现导出按钮");

  // 样式闭合：导出条两个类都要有选择器
  assert.ok(c.includes(".rv-bar {"), "缺 .rv-bar 选择器");
  assert.ok(c.includes(".rv-bar-txt"), "缺 .rv-bar-txt 选择器");
});

test("v3.5.11 导出图时刻口径：占位 00:00:00Z 不印「00:00」，真填时刻照常印", () => {
  const pe = loadPE();
  // 与页面 timePart 同口径：零点且秒位 0 = 未填
  assert.strictEqual(pe.timeText("2026-11-17T00:00:00Z"), "", "占位零点被当成已填时刻");
  assert.strictEqual(pe.timeText("2026-11-17"), "", "只有日期没有时刻时不印时刻");
  // 真填的时刻必须照常出现（别把整列时刻误删）
  assert.strictEqual(pe.timeText("2026-12-08T15:20:00Z"), "15:20");
  assert.strictEqual(pe.timeText("2026-12-08T09:08:00Z"), "09:08");

  // 整图层面：占位记录那一行不得出现「00:00」，真填记录必须出现「15:20」
  const notes = [
    { id: "A", project_id: "P", occurred_at: "2026-11-17T00:00:00Z", title: "投标文件定稿",
      body: "投标文件定稿并盖章。", kind: "bid", place: "公司" },
    { id: "B", project_id: "P", occurred_at: "2026-12-08T15:20:00Z", title: "",
      body: "上午到阜阳市国资委对接采购意向。", kind: "visit", place: "阜阳鸿诚" },
  ];
  const svg = pe.buildRiverSvg({ notes, now: new Date("2026-12-19T10:00:00Z") }).svg;
  assert.ok(!/00:00/.test(svg), "导出图里出现了假的 00:00（页面已经不显示，导出图必须同口径）");
  assert.ok(svg.includes("15:20"), "真填的时刻在导出图里丢了");
});
