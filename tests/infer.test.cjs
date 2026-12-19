const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');
const html = read('index.html');
const inferJs = read('infer.js');
const app = read('app.js');
const authJs = read('auth.js');
const authPy = read('auth.py');
const serverPy = read('server.py');
const css = read('style.css');

test('未来推断：导航与视图容器接入，脚本在 guide.js 之后、app.js 之前加载', () => {
  assert.match(html, /data-v="infer"\s+data-perm="view\.infer"/);
  assert.match(html, /<i>12<\/i>未来推断/);
  for (const id of ['v-infer', 'inf-status', 'inf-profiles', 'inf-read', 'inf-picks',
    'inf-dirs-industry', 'inf-dirs-policy', 'inf-industries', 'inf-notes']) {
    assert.ok(html.includes('id="' + id + '"'), 'index.html 缺少 #' + id);
  }
  const gi = html.indexOf('guide.js?v=1');
  const ii = html.indexOf('infer.js?v=1');
  const ai = html.indexOf('app.js?v=34');
  assert.ok(gi > 0 && ii > gi && ai > ii, '脚本顺序应为 guide.js → infer.js → app.js');
  assert.match(html, /style\.css\?v=33/);
});

test('路由与登录态：app.js / auth.js 接入 EB_INFER.enter', () => {
  assert.match(app, /infer:\s*function \(\) \{/);
  assert.match(app, /window\.EB_INFER\.enter\(\)/);
  assert.match(app, /RENDER\.infer|infer:\s*function/);
  assert.match(authJs, /#v-infer\.on[\s\S]{0,120}EB_INFER\.enter\(\)/);
});

test('infer.js：拉取推断接口、画像切换、三条推断链与解读层', () => {
  assert.match(inferJs, /window\.EB_INFER = \{/);
  assert.match(inferJs, /enter: enter/);
  assert.match(inferJs, /\/api\/market\/infer\?profile=/);
  assert.match(inferJs, /data-prof=/);
  assert.match(inferJs, /data-toggle=/);
  assert.match(inferJs, /data-go-stock=/);
  assert.match(inferJs, /setGuide\('inf-read'/);
  assert.match(inferJs, /基本面推断/);
  assert.match(inferJs, /未来产业发展推断/);
  assert.match(inferJs, /未来政治政策发展推断/);
  assert.match(inferJs, /失效条件/);
});

test('后端：路由、权限点与默认角色授权', () => {
  assert.match(serverPy, /from infer import infer_payload/);
  assert.match(serverPy, /\/api\/market\/infer/);
  assert.match(authPy, /\('view\.infer', '未来推断', 'view'\)/);
  assert.match(authPy, /'view\.infer'/);
});

test('样式：未来推断卡片、画像、方向与响应式规则存在', () => {
  for (const cls of ['.inf-status', '.inf-profs', '.inf-prof', '.inf-pick', '.inf-scoreblock',
    '.inf-chain', '.inf-dirs', '.inf-dir', '.inf-ind-tab', '.inf-riskbox']) {
    assert.ok(css.includes(cls), 'style.css 缺少 ' + cls);
  }
  assert.match(css, /@media\(max-width:900px\)[\s\S]{0,120}\.inf-picks/);
});
