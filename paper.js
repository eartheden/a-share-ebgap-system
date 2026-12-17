/* ============================================================
   09 · 推荐引擎持仓 · 模拟交易台  (paper.js)
   ------------------------------------------------------------
   从 picker.js 里抽出来的独立模块，负责：
     · 持仓数据的读写（账号数据库 /api/paper/*，按 user_id 隔离；本地快照仅作显示缓存）
     · 报价同步（东财 ulist → /api/paper/tick，仅更新现价，绝不自动平仓）
     · 账户概览、参考位提示、持仓表、已平仓统计、行业分布、已实现曲线
     · 点开单只持仓 → K 线抽屉 + 买入至今状态轨迹（真实日 K 逐日算，哪天碰过参考位）
       图上标注买入点、止损线、目标线、建议买区——全部是参考，买卖由用户自己决定
     · 一键跳到「个股分析」做深度分析
   对外接口：window.EB_PAPER
   ============================================================ */
(function () {
  'use strict';

  /* 本地快照与内存状态都必须按会员隔离：同一台电脑换账号登录时，既不能把
     上一个会员的持仓显示给下一个人，也不能把它的本地快照当成新会员的数据
     补传进数据库（持仓是个人资产，串号比样式问题严重得多）。 */
  function curUid() {
    var m = window.EB_AUTH && window.EB_AUTH.me && window.EB_AUTH.me();
    return m && m.id ? String(m.id) : 'anon';
  }
  function LKEY() { return window.EB_NS ? EB_NS.ukey('ebgap.paper.v2') : 'ebgap.paper.v2.u' + curUid(); }
  function MKEY() { return window.EB_NS ? EB_NS.ukey('ebgap.paper.migrated.v2') : 'ebgap.paper.migrated.v2.u' + curUid(); }
  var AUTO_MS = 30000;               // 页面可见时自动刷新报价

  var S = {
    trades: [],
    loaded: false,
    loading: false,
    error: null,
    quotes: {},           // code → { price, pct, at }
    quoteAt: null,
    filter: 'open',       // open | closed | all
    q: '',
    sort: { k: 'ret', dir: -1 },
    drawerId: null,
    kline: null,
    journeyToken: 0,      // 防止切换持仓时旧的日 K 异步结果覆盖新抽屉
    busy: false,
    mounted: false
  };

  /* 当前内存里的数据属于哪个会员。换账号时整体清空，否则 enter() 里的
     if (!S.loaded) 判断会直接拿上一个人的持仓渲染，连接口都不请求。 */
  var scopeUid = null;
  function syncScope() {
    var u = curUid();
    if (u === scopeUid) return false;
    scopeUid = u;
    S.trades = [];
    S.quotes = {};
    S.quoteAt = null;
    S.loaded = false;
    S.loading = false;
    S.error = null;
    S.drawerId = null;
    if (S.kline) { S.kline.dispose(); S.kline = null; }
    return true;
  }

  /* 会员系统上线前的单机数据存在全局键 ebgap.paper.v1 里，属于系统最初的使用者。
     只让能管理会员的账号（站长本人）认领一次：其他人一律不碰，
     否则新会员会把别人的历史持仓当成自己的补传进数据库。 */
  function adoptLegacy() {
    if (curUid() === 'anon') return;
    if (!(window.EB_AUTH && EB_AUTH.has && EB_AUTH.has('api.admin.users'))) return;
    var legacy;
    try { legacy = localStorage.getItem('ebgap.paper.v1'); } catch (e) { return; }
    if (!legacy) return;
    try {
      if (localStorage.getItem(LKEY())) return;   // 已经有自己的快照，不覆盖
      localStorage.setItem(LKEY(), legacy);
      localStorage.removeItem('ebgap.paper.v1');
      localStorage.removeItem('ebgap.paper.migrated.v1');
    } catch (e) { /* 忽略配额/隐私模式 */ }
  }

  /* ---------------- 小工具 ---------------- */
  function el(id) { return document.getElementById(id); }
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  function num(v) { var n = typeof v === 'number' ? v : parseFloat(v); return isFinite(n) ? n : 0; }
  function fx(v, d) { var n = num(v); return isFinite(n) ? n.toFixed(d == null ? 2 : d) : '—'; }
  function pct(v, d) { return (v > 0 ? '+' : '') + fx(v, d == null ? 2 : d) + '%'; }
  function money(v) {
    var n = Math.round(num(v));
    var s = String(Math.abs(n)).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
    return (n < 0 ? '-¥' : '¥') + s;
  }
  function clsFor(v) { return v > 0 ? 'up' : v < 0 ? 'down' : 'flat'; }
  function signedCls(v) { return v > 0 ? 'up' : v < 0 ? 'down' : 'flat'; }

  function ymd(d) {
    d = d || new Date();
    return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
  }

  /* 持有交易日：按工作日估算（不含周末，不扣法定节假日）。
     endStr 为空时算到今天——已平仓的记录要传平仓日，否则持有天数越看越长 */
  function tradingDays(dateStr, endStr) {
    var s = String(dateStr || '').replace(/\D/g, '');
    if (s.length !== 8) return 0;
    var d = new Date(+s.slice(0, 4), +s.slice(4, 6) - 1, +s.slice(6, 8));
    if (isNaN(d.getTime())) return 0;
    var e = String(endStr || '').replace(/\D/g, '');
    var now = e.length === 8
      ? new Date(+e.slice(0, 4), +e.slice(4, 6) - 1, +e.slice(6, 8))
      : new Date();
    now.setHours(0, 0, 0, 0);
    d.setHours(0, 0, 0, 0);
    var n = 0, guard = 0;
    while (d < now && guard++ < 3000) {
      d.setDate(d.getDate() + 1);
      var w = d.getDay();
      if (w !== 0 && w !== 6) n++;
    }
    return n;
  }

  /* 从「20–32 个交易日」这种文案里取上限，用于超期提醒 */
  function holdUpper(hold) {
    var m = String(hold || '').match(/\d+/g);
    if (!m || !m.length) return null;
    return Math.max.apply(null, m.map(Number));
  }

  function toast(msg, kind) {
    var box = document.getElementById('pp-toast');
    if (!box) {
      box = document.createElement('div');
      box.id = 'pp-toast';
      box.className = 'pp-toast';
      document.body.appendChild(box);
    }
    box.className = 'pp-toast on' + (kind ? ' ' + kind : '');
    box.textContent = msg;
    clearTimeout(box._t);
    box._t = setTimeout(function () { box.className = 'pp-toast'; }, 2600);
  }

  /* 自定义确认框：不依赖原生 confirm（部分嵌入环境/无头浏览器会静默拦截，
     表现为「点了平仓没反应」）。返回 Promise<boolean>。 */
  function confirmDialog(msg, okText) {
    return new Promise(function (resolve) {
      var mask = document.createElement('div');
      mask.className = 'pp-confirm-mask';
      mask.innerHTML = '<div class="pp-confirm" role="alertdialog" aria-modal="true">' +
        '<div class="pp-confirm-msg"></div>' +
        '<div class="pp-confirm-act">' +
        '<button class="pp-btn pp-btn-ghost" data-c="0">取消</button>' +
        '<button class="pp-btn pp-btn-danger" data-c="1"></button></div></div>';
      mask.querySelector('.pp-confirm-msg').textContent = msg;
      mask.querySelector('[data-c="1"]').textContent = okText || '确认';
      function done(v) {
        document.removeEventListener('keydown', onKey);
        if (mask.parentNode) mask.parentNode.removeChild(mask);
        resolve(v);
      }
      function onKey(e) { if (e.key === 'Escape') done(false); }
      mask.addEventListener('click', function (e) {
        if (e.target === mask) return done(false);
        var b = e.target.closest('[data-c]');
        if (b) done(b.dataset.c === '1');
      });
      document.addEventListener('keydown', onKey);
      document.body.appendChild(mask);
      mask.querySelector('[data-c="1"]').focus();
    });
  }

  /* ---------------- 接口 ---------------- */
  function apiGet(path) {
    return fetch(path, { cache: 'no-store' }).then(function (r) {
      if (!r.ok) throw new Error('http ' + r.status);
      return r.json();
    });
  }
  function apiPost(path, body) {
    return fetch(path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body || {})
    }).then(function (r) { return r.json(); });
  }

  /* 三档上线前的老记录没有 hz：按当时的持有计划文案反推一个，仅用于显示 */
  function guessHz(hold) {
    var m = String(hold || '').match(/\d+/g);
    if (!m || !m.length) return null;
    var hi = Math.max.apply(null, m.map(Number));
    if (!/交易日/.test(String(hold))) return null;
    return hi <= 6 ? 'S' : hi <= 40 ? 'M' : 'L';
  }

  /* 涨停快照是下单那一刻的冻结数据，平仓后也不能被行情改写 */
  function parseMeta(s) {
    if (!s) return null;
    if (typeof s === 'object') return s;
    try { return JSON.parse(s); } catch (e) { return null; }
  }
  function bookOf(t) { return t.source === 'dragon' ? 'dragon' : 'picker'; }
  function ztOf(t, k) { var m = t.meta; return m && m[k] != null ? m[k] : null; }

  function fromServer(t) {
    return {
      id: t.id, code: t.code, name: t.name, ind: t.ind,
      buyPrice: t.buy_price, buyDate: t.buy_date, buyAt: t.buy_at,
      shares: t.shares, amt: t.amt,
      suggestLow: t.suggest_low, suggestHigh: t.suggest_high,
      stop: t.stop, t1: t.t1, t2: t.t2, hold: t.hold, posPct: t.pos_pct,
      score: t.score, status: t.status, curPrice: t.cur_price,
      closePrice: t.close_price, closeDate: t.close_date, closeAt: t.close_at,
      closeReason: t.close_reason, result: t.result_pct, pnl: t.pnl,
      hz: t.hz || guessHz(t.hold), note: t.note,
      source: bookOf(t), meta: parseMeta(t.meta)
    };
  }
  function toServer(p) {
    return {
      code: p.code, name: p.name, ind: p.ind,
      buy_price: p.buyPrice, buy_date: p.buyDate, buy_at: p.buyAt,
      shares: p.shares, amt: p.amt,
      suggest_low: p.suggestLow, suggest_high: p.suggestHigh,
      stop: p.stop, t1: p.t1, t2: p.t2, hold: p.hold, pos_pct: p.posPct,
      score: p.score, hz: p.hz, note: p.note,
      source: bookOf(p), meta: p.meta || null
    };
  }

  function localSnapshot() {
    if (curUid() === 'anon') return [];
    try {
      var a = JSON.parse(localStorage.getItem(LKEY()) || '[]');
      return Array.isArray(a) ? a : [];
    } catch (e) { return []; }
  }
  function saveLocal() {
    if (curUid() === 'anon') return;
    try { localStorage.setItem(LKEY(), JSON.stringify(S.trades)); } catch (e) { /* ignore */ }
  }

  /* 老版本把记录存在浏览器里：首次连上数据库且库为空时补传一次 */
  function migrateLocal(rows) {
    var chain = Promise.resolve();
    rows.forEach(function (p) {
      chain = chain.then(function () {
        return apiPost('/api/paper/buy', toServer(p)).then(function (res) {
          if (!res || !res.ok || !res.trade || res.trade.status === 'closed') return null;
          return apiPost('/api/paper/close', {
            id: res.trade.id, price: p.closePrice || p.buyPrice,
            reason: p.closeReason || '历史记录迁移',
            close_date: p.closeDate, close_at: p.closeAt
          }).catch(function () { return null; });
        }).catch(function () { return null; });
      });
    });
    return chain.then(function () {
      try { localStorage.setItem(MKEY(), '1'); } catch (e) { /* ignore */ }
    });
  }

  function load() {
    syncScope();                  // 换账号时清掉上一个人的内存数据
    if (S.loading) return Promise.resolve();
    S.loading = true;
    adoptLegacy();                // 幂等：只在站长账号、且还没有自己快照时认领一次
    if (!S.trades.length) S.trades = localSnapshot();
    return apiGet('/api/paper/list').then(function (res) {
      if (!res || !res.ok) throw new Error('接口返回异常');
      var migrated = false;
      try { migrated = localStorage.getItem(MKEY()) === '1'; } catch (e) { /* ignore */ }
      if (!res.trades.length && S.trades.length && !migrated) {
        return migrateLocal(S.trades.slice()).then(function () {
          return apiGet('/api/paper/list');
        });
      }
      return res;
    }).then(function (res) {
      S.trades = ((res && res.trades) || []).map(fromServer);
      S.loaded = true;
      S.error = null;
      saveLocal();
      render();
      return syncQuotes();
    }).catch(function (e) {
      S.loaded = true;
      S.error = (e && e.message) || '数据库未连接';
      render();
    }).then(function () {
      S.loading = false;
    });
  }

  /* ---------------- 报价 ---------------- */
  function secidOf(code) {
    code = String(code || '');
    if (!/^\d{6}$/.test(code)) return null;
    if (code.charAt(0) === '6') return '1.' + code;
    if (/^[03]/.test(code)) return '0.' + code;
    return null;
  }

  function fetchQuotes(codes) {
    var ids = codes.map(secidOf).filter(Boolean);
    if (!ids.length) return Promise.resolve({});
    var u = 'https://push2.eastmoney.com/api/qt/ulist.np/get?fltt=2&invt=2&secids=' + ids.join(',') +
      '&fields=f2,f3,f12,f14,f15,f16,f17,f18';
    return fetch('/api/stock/em?u=' + encodeURIComponent(u), { cache: 'no-store' })
      .then(function (r) { return r.json(); })
      .then(function (j) {
        var out = {}, diff = (j && j.data && j.data.diff) || [];
        diff.forEach(function (d) {
          var p = num(d.f2);
          if (p > 0) out[String(d.f12)] = { price: p, pct: num(d.f3), high: num(d.f15), low: num(d.f16) };
        });
        return out;
      });
  }

  /* 推送一批已知价格（选股引擎抓完全市场后调用，省一次请求） */
  function pushPrices(map) {
    var hit = false;
    Object.keys(map || {}).forEach(function (code) {
      var p = num(map[code]);
      if (p > 0) { S.quotes[code] = { price: p, at: Date.now() }; hit = true; }
    });
    if (hit) return tick();
    return Promise.resolve();
  }

  var tickTimer = null;
  function tick() {
    if (tickTimer) return tickTimer;
    var open = S.trades.filter(function (t) { return t.status === 'open'; });
    if (!open.length) return Promise.resolve();
    var quotes = {}, has = false;
    open.forEach(function (t) {
      var q = S.quotes[t.code];
      if (q && q.price > 0) { quotes[t.code] = q.price; has = true; }
    });
    if (!has) return Promise.resolve();
    tickTimer = apiPost('/api/paper/tick', {
      quotes: quotes, date: ymd(new Date()), at: Date.now()
    }).then(function (res) {
      if (res && res.ok) {
        S.trades = (res.trades || []).map(fromServer);
        saveLocal();
        S.quoteAt = Date.now();
        render();
      }
    }).catch(function () { /* 离线就只显示本地价 */ }).then(function () {
      tickTimer = null;
    });
    return tickTimer;
  }

  /* 拉一次最新报价并推送服务端（只更新现价，不触发任何平仓） */
  function syncQuotes() {
    var open = S.trades.filter(function (t) { return t.status === 'open'; });
    if (!open.length) { S.quoteAt = Date.now(); render(); return Promise.resolve(); }
    var codes = open.map(function (t) { return t.code; });
    return fetchQuotes(codes).then(function (map) {
      Object.keys(map).forEach(function (c) { S.quotes[c] = map[c]; });
      S.quoteAt = Date.now();
      return tick();
    }).catch(function () {
      return tick();
    }).then(function () { render(); });
  }

  function priceOf(t) {
    var q = S.quotes[t.code];
    if (q && q.price > 0) return q.price;
    if (num(t.curPrice) > 0) return num(t.curPrice);
    return num(t.buyPrice);
  }

  /* ---------------- 统计 ---------------- */
  /* 两个账本各自算一份统计；不传 rows 时算全局 */
  function stats(rowsInput) {
    var open = [], closed = [];
    (rowsInput || S.trades).forEach(function (t) { (t.status === 'open' ? open : closed).push(t); });

    var cost = 0, mv = 0, floatPnl = 0, dayPnl = 0;
    open.forEach(function (t) {
      var cur = priceOf(t);
      t._cur = cur;
      t._ret = (cur / t.buyPrice - 1) * 100;
      t._pnl = (cur - t.buyPrice) * t.shares;
      t._days = tradingDays(t.buyDate);
      cost += t.buyPrice * t.shares;
      mv += cur * t.shares;
      floatPnl += t._pnl;
      var q = S.quotes[t.code];
      if (q && isFinite(q.pct)) dayPnl += q.pct / 100 * cur * t.shares;
    });

    var realized = 0, wins = 0, winSum = 0, lossSum = 0, lossCnt = 0, holdSum = 0, best = null, worst = null;
    closed.forEach(function (t) {
      var r = num(t.result), p = num(t.pnl);
      t._ret = r; t._pnl = p;
      t._days = tradingDays(t.buyDate, t.closeDate);
      realized += p;
      holdSum += t._days;
      if (r > 0) { wins++; winSum += r; }
      else if (r < 0) { lossCnt++; lossSum += Math.abs(r); }
      if (!best || r > best._ret) best = t;
      if (!worst || r < worst._ret) worst = t;
    });

    return {
      open: open, closed: closed,
      cost: cost, mv: mv, floatPnl: floatPnl,
      floatRet: cost > 0 ? floatPnl / cost * 100 : 0,
      dayPnl: dayPnl,
      realized: realized,
      total: floatPnl + realized,
      winRate: closed.length ? wins / closed.length * 100 : null,
      avgWin: wins ? winSum / wins : null,
      avgLoss: lossCnt ? lossSum / lossCnt : null,
      /* 还没有亏损单时盈亏比是「无穷」，显示 ∞ 比 — 更诚实 */
      profitFactor: (winSum && lossSum) ? (winSum / wins) / (lossSum / lossCnt)
        : (winSum && !lossCnt ? Infinity : null),
      avgHold: closed.length ? holdSum / closed.length : null,
      best: best, worst: worst
    };
  }

  /* 参考位提示：接近止损 / 已过目标 / 持有超期。
     2026-12-02 起这些只是提示，系统不会自动买卖——要不要动手由用户决定。 */
  function alertsOf(st) {
    var out = [];
    st.open.forEach(function (t) {
      var cur = t._cur, stop = num(t.stop), t1 = num(t.t1), t2 = num(t.t2);
      if (stop > 0) {
        var dStop = (cur - stop) / cur * 100;
        if (cur <= stop) out.push({ kind: 'stop', t: t, text: '现价 ' + fx(cur) + ' 已跌破参考止损 ' + fx(stop) + '，是否离场由你决定（系统不会自动卖）' });
        else if (dStop <= 2.2) out.push({ kind: 'stop', t: t, text: '现价 ' + fx(cur) + ' 距参考止损 ' + fx(stop) + ' 仅 ' + fx(dStop, 1) + '%，留意' });
      }
      if (t2 > 0 && cur >= t2) out.push({ kind: 'goal', t: t, text: '已越过参考目标 T2 ' + fx(t2) + '（' + pct(t._ret) + '），是否分批了结由你决定' });
      else if (t1 > 0 && cur >= t1) out.push({ kind: 'goal', t: t, text: '已达参考目标 T1 ' + fx(t1) + '（' + pct(t._ret) + '），是否减仓由你决定' });
      var hi = holdUpper(t.hold);
      if (hi && t._days > hi) out.push({ kind: 'time', t: t, text: '已持有 ' + t._days + ' 个交易日，超出建议的 ' + esc(t.hold) + '，逻辑没兑现可考虑换股' });
    });
    return out;
  }

  /* ---------------- 骨架 ---------------- */
  /* 本模块只展示选股引擎（picker）开仓的持仓。
     龙头战法的打板持仓在「龙头战法」模块里展示，不在这里混账。
     数据层 S.trades 仍保留全量——龙头买入判重 findOpen(code,'dragon') 要用。 */

  function mount() {
    var box = el('v-paper');
    if (!box || S.mounted) return;
    box.innerHTML =
      '<div class="vhead"><h1>推荐引擎持仓 · 模拟交易台</h1>' +
      '<p class="sub">这里只记选股引擎按建议买区开的仓位。止损与双目标只是<b>参考价</b>，系统不会自动平仓——买卖时点由你判断；点开任意一笔看买入至今的状态轨迹与 K 线，需要深挖时一键跳到个股分析。' +
      '龙头战法的打板持仓（连板 / 封单 / 涨停原因）在「龙头战法」模块里单独管理。所有记录写进你账号的数据库，跟着账号走——换台电脑登录一样能看到，别的会员看不到。</p></div>' +
      '<div class="pp-topbar">' +
      '<button class="pp-btn pp-btn-main" id="pp-sync">同步最新报价</button>' +
      '<button class="pp-btn" id="pp-csv">导出 CSV</button>' +
      '<button class="pp-btn pp-btn-ghost pp-btn-danger" id="pp-clear">清空记录</button>' +
      '<span class="pp-note" id="pp-note"><i></i>—</span>' +
      '</div>' +
      '<div class="pp-alerts" id="pp-alerts"></div>' +
      '<div class="pp-toolbar">' +
      '<div class="pp-seg" id="pp-seg">' +
      '<button data-f="open" class="on">持仓中</button>' +
      '<button data-f="closed">已平仓</button>' +
      '<button data-f="all">全部</button>' +
      '</div>' +
      '<input class="pp-search" id="pp-q" placeholder="搜索名称 / 代码 / 行业">' +
      '<select id="pp-sort">' +
      '<option value="ret">按盈亏% 排</option>' +
      '<option value="pnl">按盈亏额 排</option>' +
      '<option value="days">按持有天数 排</option>' +
      '<option value="buy">按买入时间 排</option>' +
      '<option value="ind">按行业 排</option>' +
      '</select>' +
      '<span class="pp-count" id="pp-count">—</span>' +
      '</div>' +
      '<section class="pp-book pp-book-picker" data-src="picker">' +
      '<div class="pp-book-h"><div><h2>选股引擎账本</h2><p>候选卡「虚拟买入」开仓 · 建议买区 / 止损 / 双目标</p></div>' +
      '<span class="pp-book-n" data-n>—</span></div>' +
      '<div class="pp-book-kpis"></div>' +
      '<div id="pp-picker-read"></div>' +
      '<div class="pp-book-table"></div>' +
      '</section>' +
      '<div class="pp-cols" id="pp-cols"></div>' +
      '<div id="pp-closed"></div>' +
      '<div class="pp-drawer" id="pp-drawer"></div>';

    el('pp-sync').addEventListener('click', function () {
      var b = this;
      b.disabled = true; b.textContent = '同步中…';
      syncQuotes().then(function () {
        b.disabled = false; b.textContent = '同步最新报价';
        toast('报价已同步，纪律已执行');
      });
    });
    el('pp-csv').addEventListener('click', exportCsv);
    el('pp-clear').addEventListener('click', clearAll);

    el('pp-seg').addEventListener('click', function (e) {
      var b = e.target.closest('button');
      if (!b) return;
      S.filter = b.dataset.f;
      this.querySelectorAll('button').forEach(function (x) { x.classList.toggle('on', x.dataset.f === S.filter); });
      render();
    });
    var q = el('pp-q');
    q.addEventListener('input', function () { S.q = this.value.trim(); renderBooks(stats(pickerRows()), pickerRows()); });
    el('pp-sort').addEventListener('change', function () {
      S.sort = { k: this.value, dir: this.value === 'buy' ? -1 : -1 };
      renderBooks(stats(pickerRows()), pickerRows());
    });

    /* 行内操作 + 点行打开抽屉（事件委托，避免每次渲染重复绑定） */
    box.addEventListener('click', function (e) {
      var act = e.target.closest('[data-act]');
      if (act) {
        e.stopPropagation();
        onAction(act.dataset.act, act.dataset.id, act.dataset.code);
        return;
      }
      var tr = e.target.closest('tr[data-id]');
      if (tr) openDrawer(+tr.dataset.id);
    });

    /* 抽屉：Esc 关闭、点遮罩关闭 */
    box.addEventListener('keydown', function (e) {
      if (e.key === 'Escape') closeDrawer();
    });
    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape' && S.drawerId) closeDrawer();
    });

    S.mounted = true;
  }

  /* ---------------- 渲染 ---------------- */
  /* 本页只统计/展示选股账本；dragon 账本由龙头战法模块自己渲染 */
  function pickerRows() {
    return S.trades.filter(function (t) { return bookOf(t) === 'picker'; });
  }

  function render() {
    mount();
    var rows = pickerRows();
    var st = stats(rows);
    renderNote(st, rows.length);
    renderAlerts(st);
    renderBooks(st, rows);
    renderCols(st);
    renderClosed(st);
    /* 抽屉开着时：若这笔已被自动平仓（tick 触发止损/止盈），整块重建，
       否则会残留「调整计划 / 按现价平仓」表单，点了没反应。
       仍在持仓中则只刷新报价行，避免冲掉正在编辑的止损/备注。 */
    if (S.drawerId) {
      var d = byId(S.drawerId);
      if (!d || d.status !== 'open') refreshDrawer();
      else refreshDrawerQuote();
    }
  }

  function renderNote(st, n) {
    var box = el('pp-note');
    if (!box) return;
    var age = S.quoteAt ? Math.round((Date.now() - S.quoteAt) / 1000) : null;
    var text;
    if (S.error) text = '数据库未连接（' + S.error + '），当前显示浏览器缓存';
    else if (!n) text = '还没有记录';
    else text = '报价' + (age == null ? '—' : age < 90 ? '刚刚同步' : Math.round(age / 60) + ' 分钟前同步') +
      ' · 自动同步间隔 ' + (AUTO_MS / 1000) + ' 秒';
    box.innerHTML = '<i></i>' + esc(text);
    box.classList.toggle('stale', !!(S.error || (age != null && age > AUTO_MS * 3 / 1000)));
  }

  /* 只渲染选股账本，与龙头战法模块彻底分开 */
  function renderBooks(st, rows) {
    rows = rows || pickerRows();
    st = st || stats(rows);
    renderKpis(st, 'picker');
    var n = document.querySelector('.pp-book[data-src="picker"] [data-n]');
    if (n) n.textContent = rows.length + ' 笔';
    renderTableOnly(st, 'picker');
  }

  function renderKpis(st, src) {
    var box = document.querySelector('.pp-book[data-src="' + src + '"] .pp-book-kpis');
    if (!box) return;
    var winTxt = st.winRate == null ? '—' : fx(st.winRate, 0) + '%';
    var pfTxt = st.profitFactor == null ? '—' : (isFinite(st.profitFactor) ? fx(st.profitFactor, 2) : '∞');
    box.innerHTML =
      kpi('持仓市值', money(st.mv), st.open.length + ' 笔 · 成本 ' + money(st.cost), '') +
      kpi('浮动盈亏', money(st.floatPnl), '收益率 ' + pct(st.floatRet) + ' · 今日 ' + money(st.dayPnl), st.floatPnl > 0 ? 'up' : st.floatPnl < 0 ? 'down' : '') +
      kpi('已实现盈亏', money(st.realized), st.closed.length + ' 笔已平仓', st.realized > 0 ? 'up' : st.realized < 0 ? 'down' : '') +
      kpi('总盈亏', money(st.total), '浮动 + 已实现', st.total > 0 ? 'up' : st.total < 0 ? 'down' : '') +
      kpi('胜率 / 盈亏比', winTxt, '盈亏比 ' + pfTxt + (st.avgHold ? ' · 均持 ' + fx(st.avgHold, 0) + ' 日' : ''), '');

    function kpi(label, val, sub, tone) {
      return '<div class="pp-kpi ' + tone + '"><i>' + label + '</i>' +
        '<b class="' + tone + '">' + val + '</b><em>' + esc(sub) + '</em></div>';
    }

    if (src === 'picker' && window.EB_GUIDE) renderPaperGuide(st);
  }

  /* 账本 KPI 的含义 + 现在该怎么做 */
  function renderPaperGuide(st) {
    var G = window.EB_GUIDE;
    var al = alertsOf(st) || [];
    var hasStop = al.some(function (a) { return a.kind === 'stop'; });
    var hasGoal = al.some(function (a) { return a.kind === 'goal'; });
    var act, actPill;
    if (!st.open.length) {
      act = '当前空仓，等选股引擎给出「适合买入」标的再按计划开仓';
      actPill = G.pill('mid', '空仓等待');
    } else if (hasStop) {
      act = '有持仓跌破或接近参考止损，先按纪律处理，不摊平';
      actPill = G.pill('no', '先处理止损');
    } else if (hasGoal) {
      act = '有持仓达到参考目标，可按计划分批止盈';
      actPill = G.pill('yes', '可分批止盈');
    } else {
      act = '没有触发止损 / 目标，按原计划持有并跟踪';
      actPill = G.pill('yes', '继续持有');
    }
    var pfTxt = st.profitFactor == null ? '—' : (isFinite(st.profitFactor) ? fx(st.profitFactor, 2) : '∞');
    G.setGuide('pp-picker-read', [
      {
        k: '浮动盈亏 <b>' + money(st.floatPnl) + '</b> · <b>' + pct(st.floatRet) + '</b>',
        m: '持仓中股票按最新价算的未卖出盈亏；收益率 = 浮动盈亏 ÷ 持仓成本（' + money(st.cost) + '），今日 = 按今日涨跌幅估算。',
        v: st.open.length ? (st.floatPnl > 0 ? G.pill('yes', '账面浮盈') : st.floatPnl < 0 ? G.pill('no', '账面浮亏') : G.pill('mid', '不赚不亏')) : G.pill('mid', '空仓'),
        c: st.open.length ? st.open.length + ' 笔持仓，浮动 ' + money(st.floatPnl) + '（' + pct(st.floatRet) + '）' : '没有持仓，浮动盈亏为 0'
      },
      {
        k: '已实现盈亏 <b>' + money(st.realized) + '</b> · <b>' + st.closed.length + '</b> 笔已平仓',
        m: '已经平仓（手动或按纪律）的累计盈亏，是「落袋」的部分；不和浮动盈亏混在一起看。',
        c: st.closed.length ? (st.realized > 0 ? '已平仓合计盈利 ' + money(st.realized) : st.realized < 0 ? '已平仓合计亏损 ' + money(st.realized) : '已平仓打平') : '还没有平仓记录'
      },
      {
        k: '胜率 <b>' + (st.winRate == null ? '—' : fx(st.winRate, 0) + '%') + '</b> · 盈亏比 <b>' + pfTxt + '</b>',
        m: '胜率 = 盈利平仓笔数 ÷ 已平仓笔数；盈亏比 = 平均每笔盈利 ÷ 平均每笔亏损，大于 1 才说明赚的时候比亏的时候大。两者要一起看，单看胜率会被小赚大亏骗。',
        v: st.closed.length ? (st.closed.length < 5 ? G.pill('wait', '样本少') : G.pill('mid', '历史统计')) : G.pill('mid', '暂无数据'),
        c: st.closed.length ? '胜率 ' + fx(st.winRate, 0) + '% · 盈亏比 ' + pfTxt + '（已平仓 ' + st.closed.length + ' 笔）' : '平仓后才有胜率与盈亏比'
      },
      {
        k: '现在该怎么做',
        m: '止损与双目标只是参考价，系统不会自动平仓；浮亏接近止损、或持有超过建议周期时，以纪律优先。',
        v: actPill,
        c: act
      }
    ], '账本数字是什么意思 · 现在该继续持有还是处理');
  }

  function renderAlerts(st) {
    var box = el('pp-alerts');
    if (!box) return;
    var list = alertsOf(st);
    if (!list.length) { box.innerHTML = ''; return; }
    box.innerHTML = list.slice(0, 6).map(function (a) {
      var lab = a.kind === 'stop' ? '止损' : a.kind === 'goal' ? '目标' : a.kind === 'time' ? '超期' : '出榜';
      return '<div class="pp-alert ' + (a.kind === 'stop' ? 'stop' : a.kind === 'goal' ? 'goal' : '') + '">' +
        '<span class="pp-alert-lab">' + lab + '</span>' +
        '<b>' + esc(a.t.name) + '</b><span>' + esc(a.text) + '</span>' +
        '<button class="pp-icon-btn" data-act="open" data-id="' + a.t.id + '">看图</button>' +
        '</div>';
    }).join('');
  }

  function rowsOf(st, src) {
    var rows = (S.filter === 'open' ? st.open.slice()
      : S.filter === 'closed' ? st.closed.slice()
        : st.open.concat(st.closed)).filter(function (t) { return bookOf(t) === src; });
    if (S.q) {
      var q = S.q.toLowerCase();
      rows = rows.filter(function (t) {
        return (t.name || '').toLowerCase().indexOf(q) >= 0 ||
          String(t.code).indexOf(q) >= 0 ||
          (t.ind || '').toLowerCase().indexOf(q) >= 0;
      });
    }
    var k = S.sort.k, dir = S.sort.dir;
    rows.sort(function (a, b) {
      var x, y;
      if (k === 'ret') { x = num(a._ret); y = num(b._ret); }
      else if (k === 'pnl') { x = num(a._pnl); y = num(b._pnl); }
      else if (k === 'days') { x = a._days || 0; y = b._days || 0; }
      else if (k === 'buy') { x = a.buyAt || 0; y = b.buyAt || 0; }
      else { return String(a.ind || '').localeCompare(String(b.ind || '')); }
      return (x - y) * dir;
    });
    return rows;
  }

  function renderTableOnly(st, src) {
    st = st || stats();
    src = src || 'picker';
    var box = document.querySelector('.pp-book[data-src="' + src + '"] .pp-book-table');
    var cnt = el('pp-count');
    if (!box) return;
    var rows = rowsOf(st, src);
    if (cnt && src === 'picker') cnt.textContent = pickerRows().length + ' 条记录';

    var dragon = src === 'dragon';
    if (!pickerRows().length) {
      box.innerHTML = '<div class="pp-empty"><b>选股引擎账本还是空的。</b><br>' +
        '去「选股引擎」挑一只，点候选卡上的「虚拟买入」按建议仓位开仓。' +
        '<br><button class="pp-btn" data-act="go-pick">去选股引擎 →</button></div>';
      return;
    }
    if (!rows.length) {
      box.innerHTML = '<div class="pp-empty">这个筛选下没有记录，换个条件看看。</div>';
      return;
    }

    var head = '<div class="pp-tablewrap"><table class="pp-table' + (dragon ? ' pp-table-dragon' : '') + '"><thead><tr>' +
      '<th>标的</th>' +
      (dragon ? '<th class="num">连板</th><th class="num">封单</th><th class="num">炸板</th><th>涨停原因</th>' : '') +
      '<th class="num">买入</th><th class="num">现价</th><th class="num">盈亏</th>' +
      '<th class="num">持有</th><th class="num">距参考止损</th><th class="num">距参考目标</th><th>状态</th><th class="num">操作</th>' +
      '</tr></thead><tbody>';

    var body = rows.map(function (t) {
      var open = t.status === 'open';
      var cur = open ? priceOf(t) : num(t.closePrice);
      var ret = open ? (cur / t.buyPrice - 1) * 100 : num(t.result);
      var pnl = open ? (cur - t.buyPrice) * t.shares : num(t.pnl);
      var days = t._days;
      var stop = num(t.stop), t1 = num(t.t1);
      var dStop = open && stop > 0 ? (cur - stop) / cur * 100 : null;
      var dGoal = open && t1 > 0 ? (t1 - cur) / cur * 100 : null;
      var rowCls = '';
      if (open && dStop != null && dStop <= 2.2) rowCls = ' stop-row';
      else if (open && holdUpper(t.hold) && days > holdUpper(t.hold)) rowCls = ' warn-row';

      var flags = [];
      if (open && stop > 0 && cur <= stop) flags.push('<span class="pp-flag pp-flag-stop">破参考止损</span>');
      else if (open && dStop != null && dStop <= 2.2) flags.push('<span class="pp-flag pp-flag-stop">临界</span>');
      if (open && t1 > 0 && cur >= t1) flags.push('<span class="pp-flag pp-flag-goal">达目标</span>');
      if (open && holdUpper(t.hold) && days > holdUpper(t.hold)) flags.push('<span class="pp-flag pp-flag-time">超期</span>');
      if (!open) flags.push('<span class="pp-flag pp-flag-out">' + esc(t.closeReason || '已平仓') + '</span>');

      var board = num(ztOf(t, 'board_num'));
      var fund = num(ztOf(t, 'fund'));
      var zbc = ztOf(t, 'zbc');
      var fbt = ztOf(t, 'fbt');
      var reason = ztOf(t, 'reason');
      var amount = num(ztOf(t, 'amount'));
      var sealRatio = fund > 0 && amount > 0 ? (fund / amount * 100).toFixed(1) + '%' : '';
      var ztCells = dragon
        ? '<td class="num"><b class="pp-board">' + (board > 0 ? fx(board, 0) + '板' : '—') + '</b></td>' +
          '<td class="num"' + (sealRatio ? ' title="封成比 ' + sealRatio + '"' : '') + '>' +
          (fund > 0 ? fx(fund, 2) + '亿' : '—') + '</td>' +
          '<td class="num">' + (zbc != null ? fx(zbc, 0) + '次' : '—') + '</td>' +
          '<td class="pp-reason"><span>' + esc(reason || '—') + '</span>' +
          (fbt ? '<span class="pp-sub">首封 ' + esc(String(fbt).slice(-8)) + '</span>' : '') + '</td>'
        : '';

      return '<tr class="' + rowCls + '" data-id="' + t.id + '">' +
        '<td><div class="pp-name"><b>' + esc(t.name) +
        (t.hz ? '<span class="pp-badge pp-badge-' + t.hz.toLowerCase() + '">' + ({ S: '短', M: '中', L: '长' }[t.hz] || t.hz) + '</span>' : '') +
        '</b><span>' + esc(t.code) + (t.ind ? ' · ' + esc(t.ind) : '') + '</span></div></td>' +
        ztCells +
        '<td class="num">' + fx(t.buyPrice) + '<span class="pp-sub">' + esc(t.buyDate || '') + '</span></td>' +
        '<td class="num">' + fx(cur) + '</td>' +
        '<td class="num"><b class="' + signedCls(ret) + '">' + pct(ret) + '</b><span class="pp-sub">' + money(pnl) + '</span></td>' +
        '<td class="num">' + days + ' 日<span class="pp-sub">' + esc(t.hold || '—') + '</span></td>' +
        '<td class="num">' + (dStop == null ? '—' : fx(dStop, 1) + '%') + '</td>' +
        '<td class="num">' + (dGoal == null ? '—' : fx(dGoal, 1) + '%') + '</td>' +
        '<td>' + (flags.join(' ') || '<span class="pp-flag pp-flag-out">正常</span>') + '</td>' +
        '<td class="num"><div class="pp-row-act">' +
        '<button class="pp-icon-btn" data-act="open" data-id="' + t.id + '">图</button>' +
        '<button class="pp-icon-btn" data-act="analyze" data-id="' + t.id + '">分析</button>' +
        (open ? '<button class="pp-icon-btn sell" data-act="sell" data-id="' + t.id + '">平仓</button>' : '') +
        '</div></td></tr>';
    }).join('');

    box.innerHTML = head + body + '</tbody></table></div>';
  }

  function renderCols(st) {
    var box = el('pp-cols');
    if (!box) return;
    /* 每次重建面板都会换掉 #pp-eqchart 这个 DOM，旧实例必须先销毁，
       否则 setOption 画在一张已经脱离文档的画布上，页面就是空白 */
    if (S._eqChart) { try { S._eqChart.dispose(); } catch (e) { /* ignore */ } S._eqChart = null; }
    if (!st.open.length) { box.innerHTML = ''; return; }

    /* 行业分布：按持仓市值占比 */
    var byInd = {};
    st.open.forEach(function (t) {
      var k = t.ind || '未分类';
      byInd[k] = byInd[k] || { mv: 0, n: 0 };
      byInd[k].mv += priceOf(t) * t.shares;
      byInd[k].n++;
    });
    var total = st.mv || 1;
    var indRows = Object.keys(byInd).sort(function (a, b) { return byInd[b].mv - byInd[a].mv; })
      .slice(0, 6).map(function (k) {
        var p = byInd[k].mv / total * 100;
        return '<div class="pp-indrow"><div class="pp-indname">' +
          '<em>' + esc(k) + ' · ' + byInd[k].n + ' 笔</em>' +
          '<i><b style="width:' + p.toFixed(1) + '%"></b></i></div>' +
          '<span>' + p.toFixed(1) + '%</span></div>';
      }).join('');

    box.innerHTML =
      '<div class="pp-panel"><div class="pp-panel-h"><h3>行业分布</h3><span>按持仓市值</span></div>' +
      '<div class="pp-indbar">' + indRows + '</div></div>' +
      '<div class="pp-panel"><div class="pp-panel-h"><h3>已实现资金曲线</h3><span>按平仓日累计</span></div>' +
      '<div class="pp-chart" id="pp-eqchart"></div></div>';

    drawEquity(st);
  }

  function drawEquity(st) {
    var host = el('pp-eqchart');
    if (!host || !window.echarts) return;
    if (!st.closed.length) {
      host.innerHTML = '<div class="pp-loading">还没有平仓记录，曲线在平掉第一笔后出现</div>';
      return;
    }
    var pts = st.closed.slice().sort(function (a, b) {
      return String(a.closeDate || '').localeCompare(String(b.closeDate || ''));
    });
    /* 同一天平掉多笔就合并成一个点，否则横轴会出现重复日期 */
    var byDay = [], acc = 0;
    pts.forEach(function (t) {
      acc += num(t.pnl);
      var d = String(t.closeDate || '').slice(5) || '—';
      if (byDay.length && byDay[byDay.length - 1][0] === d) byDay[byDay.length - 1][1] = Math.round(acc);
      else byDay.push([d, Math.round(acc)]);
    });
    /* 补一个 0 起点：只有一天有平仓时，单点画不出线，看起来像坏了 */
    var data = [['起始', 0]].concat(byDay);
    if (!S._eqChart) S._eqChart = echarts.init(host, null, { renderer: 'canvas' });
    S._eqChart.resize();
    S._eqChart.setOption({
      animationDuration: 400,
      grid: { left: 46, right: 12, top: 14, bottom: 24 },
      tooltip: {
        trigger: 'axis', backgroundColor: 'rgba(10,16,28,.94)', borderColor: '#1d2a41',
        textStyle: { color: '#e8edf7', fontSize: 11 },
        formatter: function (a) { return a[0].axisValue + '<br/>累计 ' + money(a[0].data[1]); }
      },
      xAxis: {
        type: 'category', data: data.map(function (d) { return d[0]; }),
        axisLine: { lineStyle: { color: '#1d2a41' } },
        axisLabel: { color: '#8493af', fontSize: 10 },
        axisTick: { show: false }
      },
      yAxis: {
        type: 'value', scale: true,
        splitLine: { lineStyle: { color: 'rgba(29,42,65,.7)' } },
        axisLabel: { color: '#8493af', fontSize: 10 }
      },
      series: [{
        type: 'line', smooth: true, symbol: 'circle', symbolSize: 5,
        data: data.map(function (d) { return d[1]; }),
        lineStyle: { width: 2, color: '#38bdf8' },
        itemStyle: { color: '#38bdf8' },
        areaStyle: {
          color: {
            type: 'linear', x: 0, y: 0, x2: 0, y2: 1,
            colorStops: [{ offset: 0, color: 'rgba(56,189,248,.28)' }, { offset: 1, color: 'rgba(56,189,248,0)' }]
          }
        }
      }]
    }, true);
  }

  function renderClosed(st) {
    var box = el('pp-closed');
    if (!box) return;
    if (!st.closed.length) { box.innerHTML = ''; return; }

    var best = st.best, worst = st.worst;
    box.innerHTML =
      '<div class="pp-closed-h"><h3>已平仓复盘</h3>' +
      '<span>' + st.closed.length + ' 笔 · 胜率 ' + (st.winRate == null ? '—' : fx(st.winRate, 0) + '%') +
      ' · 均盈 ' + (st.avgWin == null ? '—' : pct(st.avgWin, 1)) +
      ' · 均亏 ' + (st.avgLoss == null ? '—' : '-' + fx(st.avgLoss, 1) + '%') +
      ' · 盈亏比 ' + (st.profitFactor == null ? '—' : (isFinite(st.profitFactor) ? fx(st.profitFactor, 2) : '∞')) +
      ' · 最佳 ' + (best ? esc(best.name) + ' ' + pct(best._ret, 1) : '—') +
      '</span></div>' +
      '<div class="pp-tablewrap"><table class="pp-table"><thead><tr>' +
      '<th>标的</th><th class="num">买入 → 卖出</th><th class="num">持有</th>' +
      '<th class="num">收益</th><th class="num">金额</th><th>原因</th><th class="num">操作</th></tr></thead><tbody>' +
      st.closed.slice().sort(function (a, b) { return (b.closeAt || 0) - (a.closeAt || 0); }).map(function (t) {
        return '<tr data-id="' + t.id + '">' +
          '<td><div class="pp-name"><b>' + esc(t.name) +
          (t.hz ? '<span class="pp-badge pp-badge-' + t.hz.toLowerCase() + '">' + ({ S: '短', M: '中', L: '长' }[t.hz] || t.hz) + '</span>' : '') +
          '</b><span>' + esc(t.code) + '</span></div></td>' +
          '<td class="num">' + fx(t.buyPrice) + ' → ' + fx(t.closePrice) +
          '<span class="pp-sub">' + esc(t.buyDate || '') + ' → ' + esc(t.closeDate || '') + '</span></td>' +
          '<td class="num">' + (t._days || 0) + ' 日</td>' +
          '<td class="num"><b class="' + signedCls(t._ret) + '">' + pct(t._ret) + '</b></td>' +
          '<td class="num ' + signedCls(t._pnl) + '">' + money(t._pnl) + '</td>' +
          '<td><span class="pp-flag ' + (String(t.closeReason || '').indexOf('止损') >= 0 ? 'pp-flag-stop' :
            String(t.closeReason || '').indexOf('目标') >= 0 ? 'pp-flag-goal' : 'pp-flag-out') + '">' +
          esc(t.closeReason || '手动平仓') + '</span></td>' +
          '<td class="num"><div class="pp-row-act">' +
          '<button class="pp-icon-btn" data-act="open" data-id="' + t.id + '">图</button>' +
          '<button class="pp-icon-btn" data-act="analyze" data-id="' + t.id + '">分析</button>' +
          '</div></td></tr>';
      }).join('') + '</tbody></table></div>';
  }

  /* ---------------- 操作 ---------------- */
  function byId(id) {
    id = +id;
    for (var i = 0; i < S.trades.length; i++) if (S.trades[i].id === id) return S.trades[i];
    return null;
  }

  function onAction(act, id, code) {
    if (act === 'go-pick' || act === 'go-dragon') {
      var view = act === 'go-dragon' ? 'dragon' : 'pick';
      if (window.EB_APP && EB_APP.show) EB_APP.show(view);
      else { var n = document.querySelector('.navi[data-v="' + view + '"]'); if (n) n.click(); }
      return;
    }
    if (act === 'close-drawer') { closeDrawer(); return; }
    if (act === 'analyze-code') { goAnalyze(code); return; }
    var t = byId(id);
    if (!t) return;
    if (act === 'open') openDrawer(t.id);
    else if (act === 'analyze') goAnalyze(t.code);
    else if (act === 'sell') closeTrade(t);
  }

  function goAnalyze(code) {
    closeDrawer();
    if (window.EB_APP && EB_APP.show) EB_APP.show('stock');
    else { var n = document.querySelector('.navi[data-v="stock"]'); if (n) n.click(); }
    setTimeout(function () {
      if (window.EB_STOCK && EB_STOCK.runCode) EB_STOCK.runCode(code);
    }, 120);
  }

  function dispatchToPicker() {
    if (window.EB_PICKER && typeof EB_PICKER.render === 'function') EB_PICKER.render();
  }

  function closeTrade(t) {
    if (!t || t.status !== 'open') return;
    var cur = priceOf(t);
    var ret = (cur / t.buyPrice - 1) * 100;
    confirmDialog('按现价 ' + fx(cur) + ' 平掉「' + t.name + '」这笔模拟仓？\n' +
      '本笔盈亏 ' + pct(ret) + '（' + money((cur - t.buyPrice) * t.shares) + '）\n\n' +
      '这是虚拟交易，不涉及真实资金。', '确认平仓').then(function (yes) {
      if (!yes) return;
      doClose(t, cur, ret);
    });
  }

  function doClose(t, cur, ret) {
    var p = apiPost('/api/paper/close', {
      id: t.id, price: cur, reason: '手动平仓',
      close_date: ymd(new Date()), close_at: Date.now()
    });
    p.then(function (res) {
      if (res && res.ok && res.trade) {
        var idx = S.trades.findIndex(function (x) { return x.id === t.id; });
        if (idx >= 0) S.trades[idx] = fromServer(res.trade);
      } else {
        // 服务端没确认就本地标记，避免看起来「点了没反应」
        t.status = 'closed'; t.closePrice = cur; t.closeDate = ymd(new Date());
        t.closeReason = '手动平仓'; t.result = ret; t.pnl = (cur - t.buyPrice) * t.shares;
      }
      saveLocal(); render(); dispatchToPicker();
      toast('已平仓：' + t.name + ' ' + pct(ret));
      if (S.drawerId === t.id) closeDrawer();
    }).catch(function () {
      t.status = 'closed'; t.closePrice = cur; t.closeDate = ymd(new Date());
      t.closeReason = '手动平仓（离线）'; t.result = ret; t.pnl = (cur - t.buyPrice) * t.shares;
      saveLocal(); render(); dispatchToPicker();
      toast('本地已平仓（服务未连接）');
      if (S.drawerId === t.id) closeDrawer();
    });
  }

  function savePlan(t, fields) {
    return apiPost('/api/paper/update', Object.assign({ id: t.id }, fields)).then(function (res) {
      if (!res || !res.ok) throw new Error((res && res.error) || '保存失败');
      var idx = S.trades.findIndex(function (x) { return x.id === t.id; });
      if (idx >= 0) S.trades[idx] = fromServer(res.trade);
      saveLocal(); render();
      refreshDrawer();
      toast('计划已更新');
      return true;
    }).catch(function (e) {
      toast('保存失败：' + (e && e.message), 'bad');
      return false;
    });
  }

  function clearAll() {
    confirmDialog('清空全部模拟持仓与历史记录？数据库中的记录会一并删除，此操作不可恢复。', '确认清空')
      .then(function (yes) {
        if (!yes) return;
        var btn = el('pp-clear');
        btn.disabled = true; btn.textContent = '清空中…';
        apiPost('/api/paper/clear', {}).then(function (res) {
          btn.disabled = false; btn.textContent = '清空记录';
          if (!res || !res.ok) { toast('清空失败：数据库未确认', 'bad'); return; }
          S.trades = []; saveLocal(); render(); dispatchToPicker();
          toast('记录已清空');
        }).catch(function () {
          btn.disabled = false; btn.textContent = '清空记录';
          toast('清空失败：无法连接本地数据库', 'bad');
        });
      });
  }

  function exportCsv() {
    if (!pickerRows().length) { toast('还没有可导出的记录', 'bad'); return; }
    var st = stats(pickerRows());
    var head = ['状态', '档位', '代码', '名称', '行业', '买入价', '买入日', '现价/卖出价', '股数', '成本', '盈亏额', '收益率%', '持有交易日', '建议持有', '止损', '目标T1', '目标T2', '平仓日', '平仓原因', '备注'];
    var lines = [head.join(',')];
    st.open.concat(st.closed).forEach(function (t) {
      var cur = t.status === 'open' ? priceOf(t) : num(t.closePrice);
      var ret = t.status === 'open' ? (cur / t.buyPrice - 1) * 100 : num(t.result);
      var pnl = t.status === 'open' ? (cur - t.buyPrice) * t.shares : num(t.pnl);
      lines.push([
        t.status === 'open' ? '持仓中' : '已平仓', t.hz || '', t.code, t.name, t.ind || '',
        fx(t.buyPrice), t.buyDate || '', fx(cur), t.shares || 0,
        fx(t.buyPrice * t.shares, 0), fx(pnl, 0), fx(ret, 2), t._days || 0,
        t.hold || '', fx(t.stop), fx(t.t1), fx(t.t2), t.closeDate || '', t.closeReason || '', t.note || ''
      ].map(function (v) { return '"' + String(v).replace(/"/g, '""') + '"'; }).join(','));
    });
    var blob = new Blob(['\ufeff' + lines.join('\r\n')], { type: 'text/csv;charset=utf-8' });
    var a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = 'paper-trades-' + ymd(new Date()) + '.csv';
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(function () { URL.revokeObjectURL(a.href); }, 1500);
    toast('已导出 ' + (st.open.length + st.closed.length) + ' 条记录');
  }

  /* ---------------- 详情抽屉 ---------------- */
  function openDrawer(id) {
    var t = byId(id);
    var box = el('pp-drawer');
    if (!t || !box) {
      /* 报价自动同步会重排表格，极端情况下点到刚被替换掉的旧行。
         以前这里直接 return，用户看到的就是「点了没反应 / 空白」。 */
      if (box) {
        box.className = 'pp-drawer on';
        box.innerHTML = '<div class="pp-mask" data-act="close-drawer"></div>' +
          '<div class="pp-drawer-panel"><div class="pp-dhead"><b>记录已更新</b>' +
          '<button class="pp-panel-x" data-act="close-drawer" aria-label="关闭">×</button></div>' +
          '<div class="pp-panel-body"><div class="pp-loading">这笔记录刚刚被同步或平仓，请重新点一次列表中的行。</div></div></div>';
      }
      return;
    }
    S.drawerId = id;
    box.className = 'pp-drawer on';
    box.innerHTML = '<div class="pp-mask" data-act="close-drawer"></div>' +
      '<div class="pp-drawer-panel" role="dialog" aria-modal="true">' +
      '<div class="pp-dhead"><div class="pp-ttl"><b>' + esc(t.name) +
      (t.hz ? ' <span class="pp-badge pp-badge-' + t.hz.toLowerCase() + '">' + ({ S: '短线', M: '中线', L: '长线' }[t.hz] || t.hz) + '</span>' : '') +
      '</b><span>' + esc(t.code) + (t.ind ? ' · ' + esc(t.ind) : '') + ' · 买入 ' + fx(t.buyPrice) + '（' + esc(t.buyDate || '—') + '）</span></div>' +
      '<button class="pp-panel-x" data-act="close-drawer" aria-label="关闭">×</button></div>' +
      '<div class="pp-panel-body" id="pp-body"></div></div>';

    renderDrawerBody(t);
    document.body.style.overflow = 'hidden';
  }

  function closeDrawer() {
    var box = el('pp-drawer');
    if (box) { box.className = 'pp-drawer'; box.innerHTML = ''; }
    if (S.kline) { S.kline.dispose(); S.kline = null; }
    S.drawerId = null;
    document.body.style.overflow = '';
  }

  function refreshDrawer() {
    var t = byId(S.drawerId);
    if (t) renderDrawerBody(t);
  }

  function refreshDrawerQuote() {
    var t = byId(S.drawerId);
    var host = el('pp-quote');
    if (!t || !host) return;
    var open = t.status === 'open';
    if (!open) return;
    var cur = priceOf(t);
    var ret = (cur / t.buyPrice - 1) * 100;
    var pnl = (cur - t.buyPrice) * t.shares;
    var q = S.quotes[t.code] || {};
    host.innerHTML = '<b class="' + signedCls(ret) + '">' + fx(cur) + '</b>' +
      (isFinite(q.pct) ? '<em class="' + signedCls(q.pct) + '">' + pct(q.pct) + '</em>' : '') +
      '<span class="pp-quote-lab">现价</span>' +
      '<span class="pp-quote-lab">本笔 ' + pct(ret) + ' / ' + money(pnl) + '</span>';
  }

  /* 抽屉渲染异常也必须给用户可见反馈，不能留一块空白 */
  function renderDrawerBody(t) {
    try {
      renderDrawerBodyInner(t);
    } catch (e) {
      var host = el('pp-body');
      if (host) {
        host.innerHTML = '<div class="pp-loading">详情渲染失败：' + esc(e && e.message || e) +
          '<br>关闭后重新点开即可，持仓数据未受影响。</div>';
      }
    }
  }

  function ztStat(k, v, cls) {
    return '<div><i>' + esc(k) + '</i><b class="' + (cls || '') + '">' + esc(String(v == null || v === '' ? '—' : v)) + '</b></div>';
  }

  function renderDrawerBodyInner(t) {
    var host = el('pp-body');
    if (!host) return;
    var open = t.status === 'open';
    var cur = open ? priceOf(t) : num(t.closePrice);
    var ret = open ? (cur / t.buyPrice - 1) * 100 : num(t.result);
    var pnl = open ? (cur - t.buyPrice) * t.shares : num(t.pnl);
    var q = S.quotes[t.code] || {};

    host.innerHTML =
      '<div class="pp-quote" id="pp-quote"><b class="' + signedCls(ret) + '">' + fx(cur) + '</b>' +
      (isFinite(q.pct) && open ? '<em class="' + signedCls(q.pct) + '">' + pct(q.pct) + '</em>' : '') +
      '<span class="pp-quote-lab">' + (open ? '现价' : '卖出价 ' + esc(t.closeDate || '')) + '</span>' +
      '<span class="pp-quote-lab">本笔 ' + pct(ret) + ' / ' + money(pnl) + '</span></div>' +
      '<div class="pp-chart-lg" id="pp-kline"></div>' +
      '<div id="pp-journey" class="pp-journey"></div>' +
      '<div class="pp-statgrid">' +
      stat('买入价', fx(t.buyPrice)) +
      stat('成本金额', money(t.buyPrice * (t.shares || 0))) +
      stat('持股数', (t.shares || 0) + ' 股') +
      stat('持有交易日', (open ? tradingDays(t.buyDate) : t._days || 0) + ' 日') +
      stat('参考止损', fx(t.stop)) +
      stat('参考 T1', fx(t.t1)) +
      stat('参考 T2', fx(t.t2)) +
      stat('建议持有', esc(t.hold || '—')) +
      '</div>' +
      (bookOf(t) === 'dragon' && t.meta
        ? '<div class="pp-zt"><div class="pp-plan-h"><b>涨停快照</b>' +
          '<span class="pp-hint">买入那一刻冻结，不随行情改写</span></div>' +
          '<div class="pp-zt-grid">' +
          ztStat('连板', num(ztOf(t, 'board_num')) > 0 ? fx(ztOf(t, 'board_num'), 0) + ' 板' : '首板') +
          ztStat('封单', num(ztOf(t, 'fund')) > 0 ? fx(ztOf(t, 'fund'), 2) + ' 亿' : '—') +
          ztStat('炸板', ztOf(t, 'zbc') != null ? fx(ztOf(t, 'zbc'), 0) + ' 次' : '—') +
          ztStat('首封', ztOf(t, 'fbt') ? String(ztOf(t, 'fbt')).slice(-8) : '—') +
          ztStat('涨停日涨幅', ztOf(t, 'pct') != null ? pct(ztOf(t, 'pct')) : '—') +
          ztStat('换手', ztOf(t, 'turnover') != null ? fx(ztOf(t, 'turnover'), 2) + '%' : '—') +
          '</div>' +
          (ztOf(t, 'reason')
            ? '<p class="pp-zt-reason"><i>涨停原因</i>' + esc(ztOf(t, 'reason')) + '</p>' : '') +
          '</div>'
        : '') +
      (open
        ? '<div class="pp-plan"><div class="pp-plan-h"><b>调整交易计划</b>' +
        '<span class="pp-hint">只改计划，不改买入价与股数</span></div>' +
        '<div class="pp-plan-grid">' +
        field('止损价', 'pp-in-stop', fx(t.stop)) +
        field('目标 T1', 'pp-in-t1', fx(t.t1)) +
        field('目标 T2', 'pp-in-t2', fx(t.t2)) +
        '</div>' +
        '<div class="pp-field" style="margin-top:10px"><label>交易备注</label>' +
        '<textarea id="pp-in-note" placeholder="为什么买、打算怎么卖、当时的判断依据…">' + esc(t.note || '') + '</textarea></div>' +
        '<div class="pp-plan-foot"><span class="pp-hint">改完点保存，服务端会做合理性校验</span>' +
        '<button class="pp-btn pp-btn-sm" data-act="save-plan" data-id="' + t.id + '">保存计划</button></div></div>'
        : '<div class="pp-plan"><div class="pp-plan-h"><b>平仓复盘</b><span class="pp-hint">' + esc(t.closeReason || '') + '</span></div>' +
        '<p style="margin:0;font-size:12.5px;color:var(--ink2)">买入 ' + fx(t.buyPrice) + ' → 卖出 ' + fx(t.closePrice) +
        '，收益 <b class="' + signedCls(t.result) + '">' + pct(t.result) + '</b>（' + money(t.pnl) + '）。' +
        (t.note ? '备注：' + esc(t.note) : '当时没有写备注。') + '</p></div>') +
      '<div class="pp-panel-act">' +
      '<button class="pp-btn" data-act="analyze-code" data-code="' + t.code + '">个股分析 →</button>' +
      (open ? '<button class="pp-btn pp-btn-danger" data-act="sell" data-id="' + t.id + '">按现价平仓</button>' : '') +
      '<button class="pp-btn pp-btn-ghost" data-act="close-drawer">关闭</button>' +
      '</div>';

    /* 卖出 / 个股分析 / 关闭 走 #v-paper 上的事件委托，这里不重复绑定，
       否则一次点击会弹两次 confirm。只有保存计划需要读输入框，单独绑。 */
    var saveBtn = host.querySelector('[data-act="save-plan"]');
    if (saveBtn) saveBtn.addEventListener('click', function () {
      var stop = parseFloat(el('pp-in-stop').value);
      var t1 = parseFloat(el('pp-in-t1').value);
      var t2 = parseFloat(el('pp-in-t2').value);
      var note = el('pp-in-note').value;
      var fields = { note: note };
      if (isFinite(stop) && stop > 0) fields.stop = stop;
      if (isFinite(t1) && t1 > 0) fields.t1 = t1;
      if (isFinite(t2) && t2 > 0) fields.t2 = t2;
      saveBtn.disabled = true;
      savePlan(t, fields).then(function () { saveBtn.disabled = false; });
    });

    drawKline(t);
    renderJourney(t);

    function stat(label, val) {
      return '<div class="pp-stat"><i>' + label + '</i><b>' + val + '</b></div>';
    }
    function field(label, id, val) {
      return '<div class="pp-field"><label>' + label + '</label>' +
        '<input id="' + id + '" type="number" step="0.01" value="' + (num(val) > 0 ? val : '') + '"></div>';
    }
  }

  /* ---------------- 买入至今的状态轨迹 ----------------
     2026-12-02 新增：止损/目标改为参考价、不再自动平仓后，用户需要看清
     「买入之后到底发生过什么」——哪天碰过止损、哪天到过目标、区间最高最低。
     全部用真实前复权日 K 逐日算，不用内存里的现价倒推，也不编造数据。
     日 K 走本机 /api/stock/em 代理（带登录 cookie），与 kline.js 同源。 */
  var JOURNEY_TTL = 10 * 60 * 1000;
  var journeyCache = {};   // code → { at, bars }

  function fetchDailyBars(code, days) {
    var hit = journeyCache[code];
    if (hit && Date.now() - hit.at < JOURNEY_TTL) return Promise.resolve(hit.bars);
    var sid = secidOf(code);
    if (!sid) return Promise.resolve([]);
    var u = 'https://push2his.eastmoney.com/api/qt/stock/kline/get?secid=' + sid +
      '&klt=101&fqt=1&beg=19900101&end=20500101&lmt=' + (days || 300) +
      '&fields1=f1,f2,f3,f4,f5,f6&fields2=f51,f52,f53,f54,f55,f56,f57,f58,f59,f60,f61';
    return fetch('/api/stock/em?u=' + encodeURIComponent(u), { cache: 'no-store' })
      .then(function (r) {
        if (!r.ok) throw new Error('行情 HTTP ' + r.status);
        return r.json();
      })
      .then(function (j) {
        var lines = (j && j.data && j.data.klines) || [];
        var bars = lines.map(function (line) {
          var a = String(line).split(',');
          /* 东财有时只给 OHLCV、涨跌幅字段留空（末尾一串 ,,,,,）。
             直接 +a[8] 会得到 0 并显示成 0.00%，那是假数据——留 null，
             渲染时再用「相对前一日收盘」自己算，算不出就显示 —。 */
          var p = parseFloat(a[8]);
          return {
            d: a[0], o: +a[1], c: +a[2], h: +a[3], l: +a[4],
            pct: isFinite(p) ? p : null
          };
        }).filter(function (b) {
          return b.d && isFinite(b.c) && isFinite(b.h) && isFinite(b.l);
        });
        /* 涨跌幅缺失时用相邻收盘价补算：首日没有前收就保持 null */
        for (var i = 0; i < bars.length; i++) {
          if (bars[i].pct == null && i > 0 && bars[i - 1].c > 0) {
            bars[i].pct = (bars[i].c / bars[i - 1].c - 1) * 100;
          }
        }
        journeyCache[code] = { at: Date.now(), bars: bars };
        return bars;
      });
  }

  /* 用日 K 计算一笔持仓从买入日到今天（或平仓日）的完整轨迹 */
  function journeyOf(t, bars) {
    var bp = num(t.buyPrice);
    var stop = num(t.stop), t1 = num(t.t1), t2 = num(t.t2);
    var buy = String(t.buyDate || '').replace(/\D/g, '');
    var end = t.status === 'open' ? ymd(new Date()).replace(/\D/g, '')
      : String(t.closeDate || '').replace(/\D/g, '');
    var rows = (bars || []).filter(function (b) {
      var d = b.d.replace(/\D/g, '');
      return d >= buy && (!end || d <= end);
    });
    var hi = null, lo = null, touchStop = null, touchT1 = null, touchT2 = null;
    rows.forEach(function (b) {
      if (!hi || b.h > hi.v) hi = { v: b.h, d: b.d };
      if (!lo || b.l < lo.v) lo = { v: b.l, d: b.d };
      if (!touchStop && stop > 0 && b.l <= stop) touchStop = b.d;
      if (!touchT1 && t1 > 0 && b.h >= t1) touchT1 = b.d;
      if (!touchT2 && t2 > 0 && b.h >= t2) touchT2 = b.d;
    });
    var last = rows.length ? rows[rows.length - 1] : null;
    /* 口径分两种，别混：
       · 持仓中：用日 K 最后一根收盘。S.quotes 实时价可能是上次同步的旧值，
         混进来会出现「逐日 -0.22% 但至今 0.00%」这种自相矛盾。
       · 已平仓：必须用实际卖出价 closePrice，不能用平仓日收盘。
         盘中卖出的价常与当日收盘不同，用收盘会让轨迹面板与抽屉顶部的
         「本笔收益」对不上（实测 93 号：卖出 11.68=+11.88%，收盘 11.50=+10.15%）。 */
    var closePx = t.status !== 'open'
      ? num(t.closePrice)
      : (last ? last.c : priceOf(t));
    return {
      rows: rows, hi: hi, lo: lo,
      touchStop: touchStop, touchT1: touchT1, touchT2: touchT2,
      last: last, closePx: closePx,
      ret: bp > 0 ? (closePx / bp - 1) * 100 : 0,
      days: rows.length
    };
  }

  function renderJourney(t) {
    var host = el('pp-journey');
    if (!host) return;
    var token = ++S.journeyToken;
    host.innerHTML = '<div class="pp-loading">正在用真实日 K 计算买入至今的状态…</div>';
    fetchDailyBars(t.code, 300).then(function (bars) {
      if (token !== S.journeyToken || !el('pp-journey')) return;   // 已切到别的持仓
      var j = journeyOf(t, bars);
      var bp = num(t.buyPrice);
      var open = t.status === 'open';
      if (!j.rows.length) {
        host.innerHTML = '<div class="pp-journey-empty">日 K 数据暂不可用（买入日之后还没有交易日行情，或行情接口未连通）。持仓本身不受影响。</div>';
        return;
      }
      var hiRet = bp > 0 && j.hi ? (j.hi.v / bp - 1) * 100 : null;
      var loRet = bp > 0 && j.lo ? (j.lo.v / bp - 1) * 100 : null;
      var facts =
        jItem('买入', fx(bp) + ' · ' + esc(t.buyDate || '—'), '') +
        jItem(open ? '至今' : '卖出',
          pct(j.ret) + ' · ' + money((j.closePx - bp) * (t.shares || 0)) +
          (open ? '' : ' · ' + esc(t.closeDate || '')), signedCls(j.ret)) +
        jItem('区间最高', j.hi ? fx(j.hi.v) + '（' + esc(j.hi.d) + '）' : '—',
          hiRet == null ? '' : '最多 ' + pct(hiRet)) +
        jItem('区间最低', j.lo ? fx(j.lo.v) + '（' + esc(j.lo.d) + '）' : '—',
          loRet == null ? '' : '最多 ' + pct(loRet)) +
        jItem('参考止损 ' + (num(t.stop) > 0 ? fx(t.stop) : '—'),
          j.touchStop ? esc(j.touchStop) + ' 盘中触及' : '买入后未触及',
          j.touchStop ? 'down' : '') +
        jItem('参考 T1 ' + (num(t.t1) > 0 ? fx(t.t1) : '—'),
          j.touchT1 ? esc(j.touchT1) + ' 盘中达到' : '买入后未达到',
          j.touchT1 ? 'up' : '') +
        jItem('参考 T2 ' + (num(t.t2) > 0 ? fx(t.t2) : '—'),
          j.touchT2 ? esc(j.touchT2) + ' 盘中达到' : '买入后未达到',
          j.touchT2 ? 'up' : '') +
        jItem('交易日', j.days + ' 日', esc(t.hold || ''));
      /* 逐日表只列最近 12 个交易日；汇总数字用全区间算，不受截断影响 */
      var tail = j.rows.slice(-12);
      var table = '<table class="pp-jtable"><thead><tr><th>日期</th><th class="num">收盘</th>' +
        '<th class="num">当日</th><th class="num">较买入</th><th>事件</th></tr></thead><tbody>' +
        tail.map(function (b) {
          var ev = [];
          if (stopHit(b, t.stop)) ev.push('<i class="ev-down">破止损</i>');
          if (levelHit(b, t.t1)) ev.push('<i class="ev-up">达T1</i>');
          if (levelHit(b, t.t2)) ev.push('<i class="ev-up">达T2</i>');
          var r = bp > 0 ? (b.c / bp - 1) * 100 : 0;
          var dayPct = b.pct == null ? null : b.pct;
          return '<tr><td>' + esc(b.d) + '</td><td class="num">' + fx(b.c) + '</td>' +
            '<td class="num ' + (dayPct == null ? '' : signedCls(dayPct)) + '">' +
            (dayPct == null ? '—' : pct(dayPct)) + '</td>' +
            '<td class="num ' + signedCls(r) + '">' + pct(r) + '</td>' +
            '<td>' + (ev.join(' ') || '—') + '</td></tr>';
        }).join('') + '</tbody></table>';
      host.innerHTML =
        '<div class="pp-journey-h"><b>买入至今 · 状态轨迹</b>' +
        '<span>真实前复权日 K 逐日重算 · 参考价不会触发自动交易</span></div>' +
        '<div class="pp-jgrid">' + facts + '</div>' +
        '<div class="pp-jnote">下列为最近 ' + tail.length + ' 个交易日（全区间 ' + j.days + ' 日，汇总按全区间计算）。' +
        '「触及」按当日最高/最低价判定，不等于收盘价站上或跌破。' +
        (open ? '' : '已平仓：上方「卖出」用实际成交价，下表是各交易日收盘价，两者口径不同。') +
        '</div>' + table;
    }).catch(function (e) {
      if (token !== S.journeyToken) return;
      host.innerHTML = '<div class="pp-journey-empty">状态轨迹计算失败：' + esc(e && e.message || e) +
        '。持仓数据未受影响，可关闭后重新打开。</div>';
    });

    function jItem(label, val, cls) {
      return '<div class="pp-jitem"><i>' + esc(label) + '</i><b class="' + (cls || '') + '">' + val + '</b></div>';
    }
    function stopHit(b, stop) { return num(stop) > 0 && b.l <= num(stop); }
    function levelHit(b, level) { return num(level) > 0 && b.h >= num(level); }
  }

  /* K 线：统一走共享模块，保留买入点、止损/目标线标注 */
  function drawKline(t) {
    var host = el('pp-kline');
    if (!host) return;
    if (!window.EB_KLINE) {
      host.innerHTML = '<div class="pp-loading">K 线模块未加载，请刷新页面</div>';
      return;
    }
    if (S.kline) { S.kline.dispose(); S.kline = null; }
    var marks = [];
    if (num(t.stop) > 0) marks.push({ y: num(t.stop), label: '止损 ' + fx(t.stop), color: '#ff4d6d', pos: 'insideStartTop' });
    if (num(t.t1) > 0) marks.push({ y: num(t.t1), label: 'T1 ' + fx(t.t1), color: '#00e5a0', pos: 'insideStartTop' });
    if (num(t.t2) > 0) marks.push({ y: num(t.t2), label: 'T2 ' + fx(t.t2), color: '#5eead4', pos: 'insideEndTop' });
    marks.push({ y: num(t.buyPrice), label: '', color: '#f5b942', pos: 'insideStartTop' });
    S.kline = window.EB_KLINE.mount(host, {
      code: t.code, days: 240, compact: true, marks: marks,
      pin: { date: t.buyDate, y: num(t.buyPrice), label: '买入' },
      caption: '前复权 · 持仓标注'
    });
  }

  /* ---------------- 开仓（供选股引擎调用） ---------------- */
  /* 查重必须带来源：同一只票可以同时出现在选股账本和龙头账本里 */
  function findOpen(code, source) {
    var src = source || 'picker';
    for (var i = 0; i < S.trades.length; i++) {
      var t = S.trades[i];
      if (t.status === 'open' && t.code === code && bookOf(t) === src) return t;
    }
    return null;
  }

  function buy(pick, opts) {
    opts = opts || {};
    if (!pick || !pick.plan || !(pick.price > 0)) return;
    var source = opts.source || pick.source || 'picker';
    if (findOpen(pick.code, source)) {
      toast('「' + pick.name + '」在' + (source === 'dragon' ? '龙头战法' : '选股引擎') + '账本里已有持仓', 'bad');
      return;
    }

    /* 固定每次买入 100 手（1 手 = 100 股，即 10000 股）。
       不再按建议仓位算股数，也不管买得起买不起——虚拟交易，统一口径便于横向比较。 */
    var shares = 100 * 100;
    var pos = pick.plan.pos || 10;

    var t = {
      id: -Date.now(), code: pick.code, name: pick.name, ind: pick.ind,
      buyPrice: pick.price, buyDate: opts.quoteDate || ymd(new Date()), buyAt: Date.now(),
      shares: shares, amt: shares * pick.price,
      suggestLow: pick.plan.buyLow, suggestHigh: pick.plan.buyHigh,
      stop: pick.plan.stop, t1: pick.plan.t1, t2: pick.plan.t2, hold: pick.plan.hold,
      posPct: pos, score: pick.total, status: 'open', curPrice: pick.price,
      hz: opts.hz || pick.hzKey || null, note: '',
      source: source === 'dragon' ? 'dragon' : 'picker',
      meta: opts.meta || pick.meta || null
    };

    S.trades.unshift(t);
    saveLocal();
    render();

    function dropTemp() {
      /* 服务端拒绝了（重复/失败）就必须立刻撤掉本地临时记录。
         以前留着那条负 ID，用户会看到一笔无法操作的假持仓，
         要等下一次 tick 才被静默抹掉。 */
      var i = S.trades.findIndex(function (x) { return x.id === t.id; });
      if (i >= 0) S.trades.splice(i, 1);
      saveLocal();
    }
    apiPost('/api/paper/buy', toServer(t)).then(function (res) {
      if (res && res.ok && res.trade && !res.duplicate) {
        var idx = S.trades.findIndex(function (x) { return x.id === t.id; });
        if (idx >= 0) S.trades[idx] = fromServer(res.trade);
        saveLocal();
      } else {
        dropTemp();
        toast(res && res.error ? res.error : '服务端未接受这笔买入，已撤销', 'bad');
      }
      render();
      if (opts.onDone) opts.onDone();
    }).catch(function (e) {
      dropTemp();
      toast('买入失败，已撤销：' + (e && e.message ? e.message : '网络错误'), 'bad');
      render();
      if (opts.onDone) opts.onDone();
    });

    toast('已模拟买入 ' + pick.name + ' 100 手（' + shares + ' 股，' + money(shares * pick.price) + '）');
  }

  /* ---------------- 入口 ---------------- */
  function enter() {
    mount();
    // 换账号必须重新拉数据：只看 S.loaded 会把上一位会员的持仓当成本人的
    if (syncScope() || !S.loaded) return load();
    render();
    if (!S.quoteAt || Date.now() - S.quoteAt > 20000) return syncQuotes();
  }

  function render2() { render(); }

  /* 页面可见时定时刷新报价；不可见就跳过，避免无谓请求 */
  setInterval(function () {
    var v = el('v-paper');
    if (!v || !v.classList.contains('on')) return;
    if (!S.trades.some(function (t) { return t.status === 'open'; })) return;
    syncQuotes();
  }, AUTO_MS);

  /* 切到别的视图就把抽屉收掉，避免下次回来时它自己又弹出来 */
  document.addEventListener('eb:view', function (e) {
    if (!e.detail || e.detail.view !== 'paper') closeDrawer();
  });

  window.addEventListener('resize', function () {
    clearTimeout(window.__ppRz);
    window.__ppRz = setTimeout(function () {
      if (S.kline) S.kline.resize();
      if (S._eqChart) { try { S._eqChart.resize(); } catch (e) { /* ignore */ } }
    }, 160);
  });

  window.EB_PAPER = {
    render: render2,
    enter: enter,
    buy: buy,
    findOpen: findOpen,
    pushPrices: pushPrices,
    syncQuotes: syncQuotes,
    state: S,
    /* 给龙头战法模块取自己的持仓：只返回指定 source 的记录，附当前价与 meta。
       S.trades 保留全量是为了买入判重；展示按来源隔离。 */
    holdings: function (source) {
      var src = source === 'dragon' ? 'dragon' : 'picker';
      return S.trades.filter(function (t) { return bookOf(t) === src; }).map(function (t) {
        var copy = {};
        for (var k in t) if (Object.prototype.hasOwnProperty.call(t, k)) copy[k] = t[k];
        copy._cur = priceOf(t);
        return copy;
      });
    },
    /* 确保持仓数据已加载（进 dragon 页时 paper 的 enter 未必被调过） */
    ensureLoaded: function () {
      return (S.loaded || S.loading) ? Promise.resolve() : load();
    },
    /* 平仓入口：龙头战法模块里的持仓也能就地平仓 */
    close: function (id) { closeTrade(byId(id)); },
    /* 登出／换账号时由 auth.js 调用：立刻丢掉当前会员的持仓，不等下次进入页面 */
    reset: function () { scopeUid = null; syncScope(); }
  };
})();
