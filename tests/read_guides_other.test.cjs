const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');
const html = read('index.html');
const guide = read('guide.js');
const stock = read('stock.js');
const picker = read('picker.js');
const paper = read('paper.js');
const dragon = read('dragon.js');
const fundamental = read('fundamental.js');

test('共享 guide.js 已接入且在模块脚本之前加载', () => {
  assert.match(guide, /window\.EB_GUIDE = \{ readGuide: readGuide, setGuide: setGuide, pill: pill \}/);
  const gi = html.indexOf('guide.js?v=1');
  assert.ok(gi > 0, 'index.html 未引入 guide.js');
  for (const f of ['stock.js', 'fundamental.js', 'picker.js', 'paper.js', 'dragon.js']) {
    assert.ok(gi < html.indexOf(f + '?v='), 'guide.js 应早于 ' + f + ' 加载');
  }
});

test('个股分析：决策卡与六维体检接入解读容器', () => {
  assert.match(stock, /id="sa-dec-read"/);
  assert.match(stock, /id="sa-dims-read"/);
  assert.match(stock, /G\.setGuide\('sa-dec-read'/);
  assert.match(stock, /G\.setGuide\('sa-dims-read'/);
  assert.match(stock, /function renderGuides\(A\)/);
  assert.match(stock, /renderGuides\(A\);/);
});

test('每日选股：行情判定、三档总览与候选卡片有解读/判定', () => {
  assert.match(picker, /id="pk-state-read"/);
  assert.match(picker, /id="pk-hz-read"/);
  assert.match(picker, /G\.setGuide\('pk-state-read'/);
  assert.match(picker, /G\.setGuide\('pk-hz-read'/);
  assert.match(picker, /function pickVerdict\(k, s\)/);
  assert.match(picker, /class="pk-verdict-row"/);
  assert.match(picker, /适合买入/);
  assert.match(picker, /暂不适合买入/);
  assert.match(picker, /仅限轻仓试错/);
});

test('防守模式判定与仓位不矛盾：不再写「暂不适合买入」', () => {
  assert.match(picker, /S\.regimeKey === 'defense'.*仅限轻仓试错/);
});

test('推荐引擎持仓：账本 KPI 解读与动作结论', () => {
  assert.match(paper, /id="pp-picker-read"/);
  assert.match(paper, /function renderPaperGuide\(st\)/);
  assert.match(paper, /G\.setGuide\('pp-picker-read'/);
  assert.match(paper, /先处理止损|继续持有|空仓等待/);
});

test('龙头战法：温度、候选表说明与持仓战绩解读', () => {
  assert.match(dragon, /id="dg-temp-read"/);
  assert.match(dragon, /id="dg-hold-read"/);
  assert.match(dragon, /function paintTempGuide\(/);
  assert.match(dragon, /G\.setGuide\('dg-temp-read'/);
  assert.match(dragon, /G\.setGuide\('dg-hold-read'/);
  assert.match(dragon, /列含义：评分/);
});

test('基本面总评：评分、信号与用法解读', () => {
  assert.match(fundamental, /G\.readGuide\(/);
  assert.match(fundamental, /基本面评分是什么意思/);
  assert.match(fundamental, /适合纳入观察池/);
});
