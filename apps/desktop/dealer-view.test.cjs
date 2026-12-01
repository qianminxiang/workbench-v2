// FR-1 渠道网点五项改版（2026-12-01）· 渲染级断言
//
// 用户原话（01:33）：「渠道 页面排版很奇怪，按正常平均比例重新做，另外点击城市名称要
// 显示具体网点名称 第二张图做重新设计，看起来更有质感一些，另外增加显示年度一共增减了
// 多少家，新增的支持点击直接链接原网站显示」
//
// 本测试只判**能从渲染结果里读到的**事实（DOM 文本 / 属性 / 内联样式），
// 不判「好看」——质感由交付截图由用户裁定，这里守的是可回归的结构约束。
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { JSDOM } = require('jsdom');

const SRC = path.join(__dirname, 'src');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 构造 dealer_get 的真实返回形态（字段名与 lib.rs dealer_get 逐字一致）。 */
function dealerPayload() {
  const mk = (name, area, guid, tag) => ({
    guid, company_name: name, area, address: area + "某路1号", phone: "13800000000", tags: [tag],
  });
  const nodes = {
    合肥市: [
      mk("长丰合水路授权服务站", "安徽省/合肥市/长丰县", "C6DE98F42B5472DA9E96FCA2A6FBA272", "auth_warehouse"),
    ],
    淮南市: [
      mk("凤台县丰沃农机技术服务有限公司", "安徽省/淮南市/凤台县", "0057BC69A30987566BCC5FCC7E4B952E", "client"),
      mk("淮南市潘集丰农服务站", "安徽省/淮南市/潘集区", "AAE1F0000000000000000000000001", "client"),
    ],
    宿州市: [
      mk("极飞宿州市坤泽产品授权培训网点", "安徽省/宿州市/埇桥区", "739099d8-28d6-477b-bd61-e28dc171ec79", "train_warehouse"),
    ],
    铜陵市: [
      mk("铜陵义安农服站", "安徽省/铜陵市/义安区", "BB2F00000000000000000000000002", "auth_warehouse"),
    ],
  };
  const tree = Object.entries(nodes).map(([city, list]) => ({
    city,
    total: list.length,
    districts: list.map((n) => ({ district: n.area.split("/").pop(), count: 1, dealers: [n.company_name] })),
  }));
  return {
    snapshot: Object.values(nodes).flat(),
    last_run_date: "2026-11-30",
    last_diff: { added: [], removed: [], baseline_week: true, total: 5 },
    tree,
    added_by_city: [],
    removed_by_city: [],
    year_stat: { year: 2026, added: 7, removed: 2, net: 5, since: "2026-11-02", as_of: "2026-11-30" },
    _nodes: nodes,
  };
}

function boot(dealer) {
  const rawHtml = fs.readFileSync(path.join(SRC, "index.html"), "utf8");
  const dom = new JSDOM(rawHtml.replace(/<script[^>]*><\/script>/g, ""), {
    runScripts: "outside-only", pretendToBeVisual: true,
  });
  const win = dom.window;
  win.__TAURI__ = {
    core: { invoke: async (cmd) => {
      if (cmd === "dealer_get") return dealer;
      if (cmd === "get_prefs") return { quiet_start: "22:00", quiet_end: "08:00" };
      if (cmd === "sync_status") return { logged_in: false, state: "未登录" };
      if (cmd === "member_list") return { members: [], me: null };
      if (cmd === "fiscal_year") return 2027;
      if (cmd === "list_items") return [];
      if (cmd === "alerts") return { brief: null };
      if (cmd === "kpi_overview") return [];
      if (cmd === "units") return [];
      return {};
    } },
    dialog: { open: async () => null },
    event: { listen: async () => () => {} },
  };
  win.__TAURI__.window = { getCurrent: () => ({ label: "main" }) };
  win.eval(fs.readFileSync(path.join(SRC, "app.js"), "utf8"));
  return win;
}

async function openDealer(dealer) {
  const win = boot(dealer);
  await sleep(160);
  const btn = win.document.querySelector('#nav button[data-view="monitor"]');
  assert.ok(btn, "导航必须有「监控」入口");
  btn.dispatchEvent(new win.MouseEvent("click", { bubbles: true }));
  await sleep(120);
  return { win, main: win.document.querySelector("#main") };
}

test("FR-1① 地市块等宽：每块 flex-basis 相同，不按占比伸缩", async () => {
  const { win, main } = await openDealer(dealerPayload());
  try {
    const blocks = Array.from(main.querySelectorAll(".dl-city"));
    assert.strictEqual(blocks.length, 4, "4 个地市应各渲染一块");
    const basis = blocks.map((b) => b.style.flexBasis);
    assert.strictEqual(new Set(basis).size, 1, `等宽判据失败：flex-basis 出现多个取值 ${basis}`);
    // 关键反向断言：不能回到「块宽=占比」（11-28 方案C 的写法会把 4 家/1 家算成不同百分比）
    const pct = /^(\d+(\.\d+)?)%$/;
    assert.ok(!pct.test(basis[0]) || basis.every((b) => b === basis[0]),
      "不得按网点占比分配宽度");
    // 高度维度也不能参差：行内不得出现按占比算的高度
    for (const b of blocks) {
      assert.ok(!b.style.height, "块高不得按数量编码（宿州 vs 铜陵差 8 倍）");
      assert.ok(b.style.flexGrow === "1" || b.style.flexGrow === "", "块应等宽生长");
    }
    // 数量走徽标
    for (const b of blocks) assert.ok(b.querySelector(".dl-badge"), "每块须有数量徽标");
  } finally { try { win.close(); } catch (_) {} }
});

test("FR-1② 点击地市名显示具体网点名称（含地址/电话/标签，可点开官网）", async () => {
  const { win, main } = await openDealer(dealerPayload());
  try {
    const city = Array.from(main.querySelectorAll(".dl-city"))
      .find((b) => b.querySelector(".dl-city-name").textContent.includes("淮南"));
    assert.ok(city, "应渲染「淮南市」块");
    const summary = city.querySelector("summary");
    summary.dispatchEvent(new win.MouseEvent("click", { bubbles: true }));
    await sleep(60);
    // 展开后：区县行仍在，且**新增**具体网点公司名
    const dealers = city.querySelectorAll(".dl-dealer");
    assert.strictEqual(dealers.length, 2, "淮南市 2 家网点应逐条列出具体公司名");
    const text = city.textContent;
    assert.ok(text.includes("凤台县丰沃农机技术服务有限公司"), "必须出现真实公司名，不能只显示区县");
    assert.ok(text.includes("淮南市潘集丰农服务站"), "第二家也要出现");
    // 每条网点须带地址/电话等可判信息与官网链接
    const first = dealers[0];
    assert.ok(first.textContent.includes("凤台县"), "网点条目须带区县信息");
    assert.ok(first.querySelector(".dl-phone")?.textContent.includes("138"), "网点条目须带联系电话");
    assert.ok(first.querySelector("a.dl-ext"), "网点条目须有官网直链");
  } finally { try { win.close(); } catch (_) {} }
});

test("FR-1④ 年度累计显示：增/减/净增 + 「自升级起算」边界必须写明", async () => {
  const { win, main } = await openDealer(dealerPayload());
  try {
    const txt = main.textContent;
    assert.ok(/2026\s*年/.test(txt), "须显示统计年度");
    assert.ok(txt.includes("+7"), `须显示年度累计新增 7，实际文本：${txt.slice(0, 400)}`);
    assert.ok(txt.includes("−2") || txt.includes("-2"), "须显示年度累计消失 2");
    assert.ok(txt.includes("净增"), "须显示净增（+5）");
    // 「反正负号」：net 必须从 year_stat.net 读，不得由前端算错方向
    assert.ok(txt.includes("+5"), "净增应为 +5（7 增 − 2 减）");
    // 边界提示：用户明确要求「从升级起算」要写进界面，不能只写在本单里
    assert.ok(txt.includes("起算"), "界面须明示统计起点（自升级起算）");
    assert.ok(txt.includes("2026-11-02"), "起点日期须取自 year_stat.since");
  } finally { try { win.close(); } catch (_) {} }
});

test("FR-1④b 首周基线期：年度累计显示「基线周不计」而不是 0 增 0 减的假数", async () => {
  const p = dealerPayload();
  p.last_diff = { added: [], removed: [], baseline_week: true, total: 5 };
  p.year_stat = { year: 2026, added: 0, removed: 0, net: 0, since: null, as_of: null };
  const { win, main } = await openDealer(p);
  try {
    const txt = main.textContent;
    assert.ok(txt.includes("基线"), "首周基线期须明确标注基线（不计增减）");
    assert.ok(!/净增\s*\+0/.test(txt), "基线期不得显示「净增 +0」这种看似有数据的假值");
  } finally { try { win.close(); } catch (_) {} }
});

test("FR-1⑤ 官网直链：指向极飞官网列表页，且退化必须显性告知（不得静默降级）", async () => {
  const p = dealerPayload();
  const { win, main } = await openDealer(p);
  try {
    const links = Array.from(main.querySelectorAll("a.dl-ext"));
    assert.ok(links.length >= 5, `所有网点都应有官网直链，实际 ${links.length}`);
    for (const a of links) {
      const h = a.getAttribute("href");
      assert.ok(h.startsWith("https://www.xa.com/"), `直链必须指向极飞官网，实际 ${h}`);
      assert.ok(a.getAttribute("target") === "_blank", "官网直链须新窗口打开");
      // 反向断言：**不得**拼出「看起来已定位到该店」的伪精确链接。
      // 2026-12-01 实测该站是 SPA、不读 URL 参数：带 ?keyword= / ?guid= 打开后仍回落默认省份，
      // 拼这种 URL 会把用户导到一张「不是这家店」的列表页，比不带参数更坏。
      assert.ok(!/keyword=|guid=|province=|city=/.test(h),
        `直链不得携带被站点忽略的参数（会制造伪精确定位），实际 ${h}`);
    }
    // 同一目的地是**已知退化**，不是缺陷——所以这里不判唯一性，判的是「说清楚了没有」
    const hrefs = links.map((a) => a.getAttribute("href"));
    if (new Set(hrefs).size === 1) {
      assert.ok(/dealer-address/.test(hrefs[0]),
        "退化目标应是官网「查找网点」列表页（/service/dealer-address-view）");
    }
    // 退化必须显性告知，不得静默降级（用户在单里点名要求）
    assert.ok(a_ext_notice(main), "退化到列表页须在界面写明（不得静默降级）");
    // 且要写明「需手动选省市/搜公司名」这一步，否则用户点开也不知道怎么办
    const note = main.querySelector(".dl-ext-note").textContent;
    assert.ok(/手动|选|搜/.test(note), `退化说明须给出可执行的下一步，实际：${note}`);
  } finally { try { win.close(); } catch (_) {} }
});
function a_ext_notice(main) {
  const t = main.textContent;
  return t.includes("官网检索") || t.includes("结果页") || t.includes("无单店详情页") || t.includes("查找网点");
}
