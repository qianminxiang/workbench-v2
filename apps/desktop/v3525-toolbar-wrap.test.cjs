// v3.5.25 回归：项目页左栏工具条在 340px 固定宽内必须整控件换行，不得把中文挤成竖排
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const CSS = fs.readFileSync(path.join(__dirname, 'src', 'tokens.css'), 'utf8');
const IP = fs.readFileSync(path.join(__dirname, 'src', 'intel-projects.js'), 'utf8');

function ruleBlock(css, selector) {
  const i = css.indexOf(selector + ' {');
  assert.ok(i >= 0, `样式里找不到 ${selector}`);
  return css.slice(i, css.indexOf('}', i));
}

test('左栏工具条允许整控件换行，且子项不逐字换行', () => {
  const block = ruleBlock(CSS, '.ip-left-tools');
  assert.match(block, /flex-wrap:\s*wrap/, '工具条缺 flex-wrap: wrap，窄栏内会把中文挤成竖排');
  assert.match(CSS, /\.ip-left-tools > \* \{[^}]*white-space:\s*nowrap/s, '工具条子项缺 white-space: nowrap');
  assert.match(CSS, /\.ip-left-tools > \* \{[^}]*flex-shrink:\s*0/s, '工具条子项缺 flex-shrink: 0（会被压缩到比文字还窄）');
});

test('按钮文案永不逐字换行', () => {
  const block = ruleBlock(CSS, '.ip-btn');
  assert.match(block, /white-space:\s*nowrap/, '.ip-btn 缺 white-space: nowrap');
});

test('左栏工具条的四个控件仍在同一行容器里（结构未被打散）', () => {
  const m = IP.match(/<div class="ip-left-tools">([\s\S]*?)<\/div>/);
  assert.ok(m, '找不到 ip-left-tools 容器');
  const body = m[1];
  for (const key of ['项目 ${total}', '全部公告驱动', 'ip-sort', 'ip-excl', 'ip-manual-new']) {
    assert.ok(body.includes(key), `工具条里缺 ${key}`);
  }
});
