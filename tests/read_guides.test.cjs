const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const app = fs.readFileSync(path.join(root, 'app.js'), 'utf8');
const html = fs.readFileSync(path.join(root, 'index.html'), 'utf8');

const GUIDE_IDS = [
  'hero-read', 'spark-read', 'rank-read', 'curve-read', 'decomp-read', 'sig-read',
  'alloc-read', 'bt-read', 'histcurve-read', 'histbt-read', 'dist-read'
];

test('app.js 的每处 setGuide 容器都在 index.html 中存在', () => {
  const ids = [...app.matchAll(/setGuide\('([a-z-]+)'/g)].map(m => m[1]);
  assert.ok(ids.length >= GUIDE_IDS.length, 'guide 调用数偏少: ' + ids.length);
  for (const id of new Set(ids)) {
    assert.ok(html.includes('id="' + id + '"'), 'index.html 缺少容器 #' + id);
  }
});

test('11 张图/关键数字块全部接入读数解读', () => {
  for (const id of GUIDE_IDS) {
    assert.ok(app.includes("setGuide('" + id + "'"), '未接入解读: ' + id);
  }
});

test('解读统一由 readGuide 渲染，含含义段与结论段', () => {
  assert.match(app, /function readGuide\(items\)/);
  assert.match(app, /class="rg-m"/);
  assert.match(app, /class="rg-c"><em class="rg-tag">结论<\/em>/);
});

test('解读样式与版本号已同步', () => {
  const css = fs.readFileSync(path.join(root, 'style.css'), 'utf8');
  for (const cls of ['.read-guide', '.rg-grid', '.rg-item', '.rg-k', '.rg-m', '.rg-c', '.rg-tag', '.rg-v']) {
    assert.ok(css.includes(cls), 'style.css 缺少 ' + cls);
  }
  assert.match(html, /style\.css\?v=32/);
  assert.match(html, /app\.js\?v=33/);
});
