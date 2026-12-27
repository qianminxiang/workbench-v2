// v3.5.23 · A12 分页切分与页码命名 · 纯函数守卫
//
// 判据来源：子任务 7719449890702707974「决策更新（2026-12-16 11:18）：PNG 改分页多图」
//   - ≤200 条仍出单图，文件名 `项目名-过程-YYYYMMDD.png`
//   - >200 条自动分页，文件名 `项目名-过程-YYYYMMDD-01.png、-02.png…` 连续编号
//   - 记录按时间正序连续排，跨页不断序；页内条数之和 == 记录总条数（无重复无漏条）
//
// 为什么守这一层：分页是纯排版函数（buildExportPages 只产 SVG 字符串 + 区间），
// 不依赖 canvas；它算错（漏条/重条/编号断）在浏览器里只能靠导图看出来。这里把
// 区间与文件名先钉死，栅格化那一层交给浏览器侧实测脚本（pw-a12.js）留证。
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { JSDOM } = require('jsdom');

const SRC = path.join(__dirname, 'src');

function bootExport() {
  const dom = new JSDOM('<!doctype html><html><body></body></html>', { runScripts: 'outside-only' });
  const win = dom.window;
  win.eval(fs.readFileSync(path.join(SRC, 'project-export.js'), 'utf8'));
  return win;
}

function notes(n) {
  const base = Date.parse('2026-01-05T09:00:00Z');
  const out = [];
  for (let i = 0; i < n; i += 1) {
    out.push({
      id: 'n' + i,
      occurred_at: new Date(base + i * 86400000).toISOString().slice(0, 19).replace('T', ' '),
      title: '第' + (i + 1) + '次对接：核对需求清单',
      body: '记录正文第' + (i + 1) + '条，按里程碑推进。',
      place: '淮南',
      kind: 'visit',
      attachment_count: 0,
    });
  }
  return out;
}

function model(n) {
  return {
    project: { id: 'p1', name: '测试项目', stage: '推进中', stageZh: '推进中', client: '甲方', area: '淮南', owner: '张三',
               startDate: '2026-01-05', expectEndDate: '2026-06-30', summary: '摘要', sourceLabel: '手动建档' },
    notes: notes(n),
    meta: { sourceLabel: '手动建档', buyer: '甲方', span: '—' },
    exportedAt: '2026-12-19 10:00:00',
  };
}

test('A12 · ≤200 条出单图，文件名不带页码', () => {
  const win = bootExport();
  const PE = win.__PE;
  for (const n of [1, 199, 200]) {
    const pages = PE.buildExportPages(model(n));
    assert.strictEqual(pages.length, 1, `${n} 条应只出 1 页，实际 ${pages.length}`);
    assert.strictEqual(pages[0].stats.notes, n, `${n} 条页内条数不对`);
    const name = PE.pageFileName('测试项目', '20261219', 1, 1);
    assert.strictEqual(name, '测试项目-过程-20261219.png', `单页文件名应为无页码形态，实际 ${name}`);
  }
  win.close();
});

test('A12 · 201 条起到多页，且每页条数之和 == 总条数（无重复无漏条）', () => {
  const win = bootExport();
  const PE = win.__PE;
  for (const n of [201, 250, 300]) {
    const pages = PE.buildExportPages(model(n));
    assert.ok(pages.length >= 2, `${n} 条应分多页，实际 ${pages.length}`);
    assert.strictEqual(PE.PAGE_MAX_H, 6000, "页高上限应为决策口径 6000 逻辑像素（约 6–7 页）");
    assert.ok(pages.length <= 8, `${n} 条页数 ${pages.length} 超出决策口径（应约 6–7 页）`);
    assert.strictEqual(pages[0].pageNo, 1, '首页页码应为 1');
    assert.strictEqual(pages[pages.length - 1].pageNo, pages.length, '末页页码应等于总页数');
    let sum = 0;
    let cursor = 0;
    for (const p of pages) {
      sum += p.stats.notes;
      assert.strictEqual(p.from, cursor, `第 ${p.pageNo} 页起点应接上一页终点（跨页不断序）`);
      cursor = p.to;
    }
    assert.strictEqual(sum, n, `${n} 条各页合计 ${sum}，与总数不符`);
    assert.strictEqual(cursor, n, `末页终点 ${cursor} 应等于总条数 ${n}`);
    // 无空页
    assert.ok(pages.every((p) => p.stats.notes > 0), `${n} 条出现空页`);
  }
  win.close();
});

test('A12 · 多页文件名按总页数补零连续编号（决策口径 -01.png、-02.png）', () => {
  const win = bootExport();
  const PE = win.__PE;
  const cases = [[3, '-01.png'], [13, '-01.png'], [120, '-001.png']];
  for (const [total, tail] of cases) {
    const name = PE.pageFileName('测试项目', '20261219', 1, total);
    assert.ok(name.endsWith(tail), `${total} 页时第 1 页文件名应以 ${tail} 结尾，实际 ${name}`);
    const last = PE.pageFileName('测试项目', '20261219', total, total);
    const w = Math.max(2, String(total).length);
    assert.ok(last.endsWith('-' + String(total).padStart(w, '0') + '.png'), `${total} 页时末页文件名不对：${last}`);
    // 排序不乱：字典序页号单调
    const seq = [];
    for (let i = 1; i <= Math.min(total, 9); i += 1) seq.push(PE.pageFileName('测试项目', '20261219', i, total));
    assert.deepStrictEqual(seq, [...seq].sort(), `页名字典序应单调递增：${seq}`);
  }
  win.close();
});

test('A12 · 图内正文字号保持看得清（≥10 px），不因分页降档', () => {
  const win = bootExport();
  const PE = win.__PE;
  const pages = PE.buildExportPages(model(250));
  const sizes = [...pages[0].svg.matchAll(/font-size="([0-9.]+)"/g)].map((m) => Number(m[1]));
  assert.ok(sizes.length > 0, '第 1 页 SVG 里没有字号声明');
  assert.ok(Math.min(...sizes) >= 10, `第 1 页最小字号 ${Math.min(...sizes)} < 10 px（分页降档了）`);
  const last = pages[pages.length - 1];
  const lastSizes = [...last.svg.matchAll(/font-size="([0-9.]+)"/g)].map((m) => Number(m[1]));
  assert.ok(Math.min(...lastSizes) >= 10, `末页最小字号 ${Math.min(...lastSizes)} < 10 px`);
  win.close();
});
