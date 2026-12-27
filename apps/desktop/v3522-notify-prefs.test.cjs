// v3.5.22 · A16 晨报通知可关闭 + 应用未运行不事后补发 · 渲染级守卫
//
// 判据来源：子任务 7719449890702707974 需求 A16（「晨报通知弹窗可关闭；
// 应用未运行 → 事后补发默认关」），后端口径见 crates/wb-core/src/brief.rs
// NotifyPrefs / NotifySkip::{Disabled, LateResendOff}。
//
// 为什么用 jsdom 真渲染：控件 ID 在字符串里存在 ≠ 渲染出来的 DOM 里有 ≠
// change 监听真挂上了 ≠ 点「关闭 / 不再提示」真的把两个开关都写回后端。
// 本测试载入真实 index.html + intel-projects.js + app.js，让设置页真跑一遍，
// 并断言 set_prefs 的真实入参（notifyEnabled / lateResendEnabled 两个布尔）。
//
// 注意：app.js 里 bindMarquee() 有 30s setInterval，每个用例结束必须 win.close()，
// 否则 node --test 不返回（见 settings-reorg.test.cjs 顶部注释的同类坑）。
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { JSDOM } = require('jsdom');

const SRC = path.join(__dirname, 'src');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const closeAll = (w) => { try { w.close(); } catch (_) {} };

function bootApp({ prefs } = {}) {
  const rawHtml = fs.readFileSync(path.join(SRC, 'index.html'), 'utf8');
  const html = rawHtml.replace(/<script[^>]*><\/script>/g, '');
  const dom = new JSDOM(html, { runScripts: 'outside-only', pretendToBeVisual: true });
  const win = dom.window;

  const invoked = [];
  win.__TAURI__ = {
    core: {
      invoke: async (cmd, payload) => {
        invoked.push({ cmd, payload });
        if (cmd === 'get_prefs') {
          return prefs || { quiet_start: '22:00', quiet_end: '08:00' };
        }
        if (cmd === 'set_prefs') {
          // 后端契约：返回最新 prefs（含 A16 两个布尔），前端口径据此回显
          return {
            quiet_start: payload && payload.quietStart,
            quiet_end: payload && payload.quietEnd,
            notify_enabled: !!(payload && payload.notifyEnabled),
            late_resend_enabled: !!(payload && payload.lateResendEnabled),
          };
        }
        if (cmd === 'sync_status') {
          return { logged_in: false, state: '未登录', base_url: '', pending: 0, cursor: 0 };
        }
        if (cmd === 'member_list') return { members: [], me: { known: true, role: 'admin', member_name: '我' } };
        if (cmd === 'fiscal_year') return 2027;
        if (cmd === 'list_items') return [];
        if (cmd === 'alerts') return { brief: null };
        if (cmd === 'kpi_overview') return [];
        if (cmd === 'units') return [];
        if (cmd === 'intel_overview') return null;
        return {};
      },
    },
    dialog: { open: async () => null },
    event: { listen: async () => () => {} },
    window: { getCurrent: () => ({ label: 'main' }) },
  };

  for (const f of ['intel-projects.js', 'app.js']) {
    win.eval(fs.readFileSync(path.join(SRC, f), 'utf8'));
  }
  return { win, invoked };
}

async function openSettings(opts) {
  const { win, invoked } = bootApp(opts);
  await sleep(150);
  const btn = win.document.querySelector('#nav button[data-view="settings"]');
  assert.ok(btn, '导航缺少「设置」入口');
  btn.dispatchEvent(new win.MouseEvent('click', { bubbles: true }));
  await sleep(80);
  return { win, invoked, main: win.document.querySelector('#main') };
}

const lastSetPrefs = (invoked) =>
  [...invoked].reverse().find((c) => c.cmd === 'set_prefs');

test('A16 · ④ 提醒送达里渲染出三件套（通知开关 / 事后补发 / 关闭不再提示）', async () => {
  const { win, main } = await openSettings();
  try {
    const card = main.querySelector('.set-card[data-set="quiet"]');
    assert.ok(card, '缺少 ④ 提醒送达卡片');
    assert.ok(card.querySelector('#notify-enabled'), '缺少 #notify-enabled（晨报通知弹窗开关）');
    assert.ok(card.querySelector('#late-resend'), '缺少 #late-resend（应用未运行事后补发开关）');
    assert.ok(card.querySelector('#notify-close'), '缺少 #notify-close（关闭 / 不再提示）');
    assert.ok(card.querySelector('#notify-saved'), '缺少 #notify-saved 保存回显位');
    // 默认口径：通知开、补发关（与后端 NotifyPrefs::default 一致）
    assert.strictEqual(win.document.querySelector('#notify-enabled').checked, true, '缺省应回填为「开」');
    assert.strictEqual(win.document.querySelector('#late-resend').checked, false, '缺省应回填为「关」');
  } finally { closeAll(win); }
});

test('A16 · 后端 prefs 回填：notify_enabled=false 显示未勾、late_resend_enabled=true 显示勾上', async () => {
  const { win } = await openSettings({
    prefs: { quiet_start: '23:00', quiet_end: '07:00', notify_enabled: false, late_resend_enabled: true },
  });
  try {
    assert.strictEqual(win.document.querySelector('#notify-enabled').checked, false, '后端已关闭通知，UI 必须显示未勾');
    assert.strictEqual(win.document.querySelector('#late-resend').checked, true, '后端已开补发，UI 必须显示已勾');
    assert.strictEqual(win.document.querySelector('#quiet-start').value, '23:00', '免打扰起点回填错');
  } finally { closeAll(win); }
});

test('A16 · 取消勾选「晨报通知弹窗」→ set_prefs 真带 notifyEnabled:false', async () => {
  const { win, invoked } = await openSettings();
  try {
    const cb = win.document.querySelector('#notify-enabled');
    cb.checked = false;
    cb.dispatchEvent(new win.Event('change', { bubbles: true })); // 委托式监听必须 bubbles
    await sleep(30);
    const call = lastSetPrefs(invoked);
    assert.ok(call, '未触发 set_prefs');
    assert.strictEqual(call.payload.notifyEnabled, false, 'notifyEnabled 应为 false');
    assert.strictEqual(call.payload.lateResendEnabled, false, '未动补发时应保持 false');
    assert.match(win.document.querySelector('#notify-saved').textContent, /晨报通知已关闭/);
  } finally { closeAll(win); }
});

test('A16 · 勾选「允许补发」→ set_prefs 真带 lateResendEnabled:true', async () => {
  const { win, invoked } = await openSettings();
  try {
    const cb = win.document.querySelector('#late-resend');
    cb.checked = true;
    cb.dispatchEvent(new win.Event('change', { bubbles: true }));
    await sleep(30);
    const call = lastSetPrefs(invoked);
    assert.ok(call, '未触发 set_prefs');
    assert.strictEqual(call.payload.lateResendEnabled, true, 'lateResendEnabled 应为 true');
    assert.strictEqual(call.payload.notifyEnabled, true, '通知总开关不应被连带关掉');
    assert.match(win.document.querySelector('#notify-saved').textContent, /事后补发已开/);
  } finally { closeAll(win); }
});

test('A16 · 点「关闭 / 不再提示」→ 两个开关一起关且一次 set_prefs 双 false', async () => {
  const { win, invoked } = await openSettings({
    prefs: { quiet_start: '22:00', quiet_end: '08:00', notify_enabled: true, late_resend_enabled: true },
  });
  try {
    win.document.querySelector('#notify-close').dispatchEvent(new win.MouseEvent('click', { bubbles: true }));
    await sleep(30);
    const call = lastSetPrefs(invoked);
    assert.ok(call, '点「关闭 / 不再提示」未触发 set_prefs');
    assert.strictEqual(call.payload.notifyEnabled, false, '须把通知总开关关掉');
    assert.strictEqual(call.payload.lateResendEnabled, false, '须把事后补发一起关掉');
    assert.strictEqual(win.document.querySelector('#notify-enabled').checked, false, '点完 UI 应未勾');
    assert.strictEqual(win.document.querySelector('#late-resend').checked, false, '点完 UI 应未勾');
  } finally { closeAll(win); }
});

test('A16 · 关闭后重新勾上通知即恢复（不是不可逆的一刀切）', async () => {
  const { win, invoked } = await openSettings({
    prefs: { quiet_start: '22:00', quiet_end: '08:00', notify_enabled: false, late_resend_enabled: false },
  });
  try {
    const cb = win.document.querySelector('#notify-enabled');
    assert.strictEqual(cb.checked, false, '前置状态应为关');
    cb.checked = true;
    cb.dispatchEvent(new win.Event('change', { bubbles: true }));
    await sleep(30);
    const call = lastSetPrefs(invoked);
    assert.ok(call, '恢复勾选未触发 set_prefs');
    assert.strictEqual(call.payload.notifyEnabled, true, '恢复勾选应写回 true');
    assert.match(win.document.querySelector('#notify-saved').textContent, /晨报通知已开启/);
  } finally { closeAll(win); }
});
