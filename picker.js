/* 每日选股 · 数据抓取、界面与模拟计划。评分规则见 picker_model.js。 */
(function () {
  'use strict';

  var API = 'https://push2.eastmoney.com';
  var FIELDS = [
    'f2', 'f3', 'f6', 'f7', 'f8', 'f10', 'f12', 'f14', 'f15', 'f16', 'f17',
    'f18', 'f20', 'f21', 'f23', 'f24', 'f25', 'f26', 'f37', 'f46', 'f62', 'f100', 'f115', 'f124'
  ].join(',');
  var FS = 'm:0+t:6,m:0+t:80,m:1+t:2,m:1+t:23'; // 深主板｜创业板｜沪主板｜科创板
  var PAGE = 100;
  var POOL_CONCURRENCY = 6;
  var POOL_LIMIT = 60;         // 候选池表格最多展示行数
  var CACHE_MS = 3 * 60 * 1000; // 内存行情缓存 3 分钟
  /* 选股历史：本地只当缓存，真正的真源是 daily_advice 表（带 user_id）。
     v4 起键按会员隔离，并且每次 loadAdvice 会用数据库里的记录回填，
     所以换台电脑登录也能看到自己的历史。 */
  function HKEY() { return window.EB_NS ? EB_NS.ukey('ebgap.pick.hist.v4') : 'ebgap.pick.hist.v4'; }

  var DIM = [
    { key: 'd1', name: '资金动能', short: '资金', desc: '主力净额及其占成交额比重' },
    { key: 'd2', name: '量价强度', short: '量价', desc: '涨幅、换手、量比、收盘位置' },
    { key: 'd3', name: '位置空间', short: '位置', desc: '20 日、60 日和年内涨幅所处位置' },
    { key: 'd4', name: '行业动能', short: '行业', desc: '所属行业当日平均涨幅排名' },
    { key: 'd5', name: '流动性', short: '流动', desc: '成交额与总市值的可交易区间' },
    { key: 'd6', name: '质量安全', short: '质量', desc: 'ROE、净利增速、PE 排雷' },
    { key: 'd7', name: '信号确认', short: '确认', desc: '资金持续性、量价形态、涨幅与行业热度' }
  ];

  var model = window.EB_PICK_MODEL, HZ = model.horizons, HZ_ORDER = Object.keys(HZ);

  /* 仓位模式：只调整仓位系数与短线档候选数量，不再覆盖三档权重 */
  var REGIME = {
    offense: {
      label: '进攻模式', cls: 'off', temp: '市场普涨、赚钱效应强',
      posMul: 1.0, sTopN: 6, pos: '每档合计 ≤80%，单只 ≤15%',
      note: '行情偏强：短线档多给候选、仓位系数给足；中长线档数量不变，避免在情绪高点堆长期仓位。'
    },
    neutral: {
      label: '均衡模式', cls: 'neu', temp: '涨跌互现、结构分化',
      posMul: 0.85, sTopN: 5, pos: '每档合计 ≤50%，单只 ≤12%',
      note: '结构市：三档都按标准执行，短线档最多取 5 只，中长线档只留最优的少数标的。'
    },
    defense: {
      label: '防守模式', cls: 'def', temp: '下跌家数占优、情绪偏弱',
      posMul: 0.6, sTopN: 3, pos: '每档合计 ≤20%，单只 ≤8%',
      note: '弱势：短线档最多取 3 只、仓位系数打六折；中长线档宁可空着，也不为了凑数降低门槛。'
    }
  };

  var S = {
    raw: null,          // 全市场原始数据
    scored: null,       // 打过分并排序
    indStats: null,     // 行业统计
    mkt: null,          // 大盘 / 宽度 / 温度
    regimeKey: 'neutral',
    mode: 'auto',       // auto | offense | neutral | defense
    loading: false,
    error: null,
    at: null,           // 最近一次成功抓取时间
    quoteDate: null,    // 行情所属交易日 YYYY-MM-DD
    src: null,          // 数据源：eastmoney | tencent
    prog: { done: 0, total: 0 },
    hz: 'S',                 // 当前查看的周期档：S 短线 | M 中线 | L 长线
    hzPicks: { S: [], M: [], L: [] },   // 三档各自的候选名单
    hzW: Object.fromEntries(HZ_ORDER.map(k => [k, {...HZ[k].w}])),
    hzTopN: Object.fromEntries(HZ_ORDER.map(k => [k, HZ[k].topN])),
    hzTouched: { S: false, M: false, L: false },
    histHz: 'S',             // 历史跟踪默认看短线档
    filters: { ind: 'all', minScore: 0, inflow: false, q: '' },
    sort: { k: 'total', dir: -1 },
    hist: [],
    advice: null,       // 每日建议存档（来自数据库）
    ai: null,           // AI 复核结果 { byCode, at, model, plan }
    expanded: {},       // 展开的理由卡片
    timer: null
  };

  /* 记住上次看的是哪一档：刷新后不用每次重新点 */
  try {
    var _lastHz = localStorage.getItem('ebgap.pick.hz.v1');
    if (_lastHz === 'S' || _lastHz === 'M' || _lastHz === 'L') S.hz = _lastHz;
  } catch (e) { /* ignore */ }

  /* ================= 工具 ================= */
  function jsonp(url, timeout) {
    // 统一走本机代理 /api/stock/em（原因见 stock.js 同名注释）
    var ctl = new AbortController();
    var timer = setTimeout(function () { ctl.abort(); }, timeout || 12000);
    return fetch('/api/stock/em?u=' + encodeURIComponent(url), {
      headers: { Accept: 'application/json' }, signal: ctl.signal
    }).then(function (r) {
      clearTimeout(timer);
      return r.json().then(function (j) {
        if (!r.ok) throw new Error((j && j.error) || '接口异常 HTTP ' + r.status);
        return j;
      });
    }, function (e) {
      clearTimeout(timer);
      throw new Error(e && e.name === 'AbortError' ? '接口超时' : '接口不可达');
    });
  }

  /* ================= 本机数据库 API（server.py 提供；不可用时回退 localStorage） ================= */
  async function requestJSON(path, options, timeout) {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), timeout);
    try {
      const res = await fetch(path, {...options, signal: ctl.signal});
      if (!res.ok) throw Error('HTTP ' + res.status);
      return await res.json();
    } finally {
      clearTimeout(timer);
    }
  }

  function apiGet(path, timeout) {
    return requestJSON(path, {cache: 'no-store'}, timeout || 4000);
  }

  function apiPost(path, body, timeout) {
    return requestJSON(path, {
      method: 'POST', headers: {'Content-Type': 'application/json'},
      body: JSON.stringify(body || {})
    }, timeout || 6000);
  }

  function pool(items, limit, fn) {
    return new Promise(function (resolve, reject) {
      var out = new Array(items.length), idx = 0, active = 0, finished = 0, aborted = false;
      function launch() {
        if (aborted) return;
        if (finished === items.length) return resolve(out);
        while (active < limit && idx < items.length) {
          (function (k) {
            active++;
            fn(items[k], k).then(function (v) { out[k] = v; }, function (e) {
              if (!aborted) { aborted = true; reject(e); }
            }).then(function () { active--; finished++; launch(); });
          })(idx++);
        }
      }
      launch();
    });
  }

  function num(x) {
    var v = typeof x === 'number' ? x : parseFloat(x);
    return isFinite(v) ? v : 0;
  }
  function clamp(x, a, b) { return x < a ? a : (x > b ? b : x); }
  function fx(x, n) {
    if (x == null || !isFinite(x)) return '—';
    return Number(x).toFixed(n === undefined ? 2 : n);
  }
  function fAmt(y) {
    if (y == null || !isFinite(y)) return '—';
    if (Math.abs(y) >= 1e12) return fx(y / 1e12, 2) + ' 万亿';
    if (Math.abs(y) >= 1e8) return fx(y / 1e8, 2) + ' 亿';
    return fx(y / 1e4, 0) + ' 万';
  }
  function signedPct(x, n) {
    if (x == null || !isFinite(x)) return '—';
    return (x > 0 ? '+' : '') + fx(x, n === undefined ? 2 : n) + '%';
  }
  function upCls(x) { return x > 0 ? 'pk-up' : (x < 0 ? 'pk-down' : 'pk-flat'); }
  function bjNow() {
    var now = new Date();
    return new Date(now.getTime() + now.getTimezoneOffset() * 60000 + 8 * 3600000);
  }
  function pad(n) { return n < 10 ? '0' + n : '' + n; }
  function ymd(d) { return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()); }
  /* 把 UTC 秒级时间戳转成“本地字段表示北京时间”的 Date，供 ymd/hhmm 读取 */
  function bjDate(ts) {
    var d = new Date(ts * 1000);
    return new Date(d.getTime() + d.getTimezoneOffset() * 60000 + 8 * 3600000);
  }
  function hhmm(d) { return pad(d.getHours()) + ':' + pad(d.getMinutes()); }
  function esc(s) {
    return String(s).replace(/[&<>"]/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c];
    });
  }
  function marketHintHtml() {
    return '<p>本次不生成推荐，历史存档仍可查看。请稍后重试或检查行情服务。</p>';
  }
  function isTradingTime() {
    var d = bjNow(), wd = d.getDay();
    if (wd === 0 || wd === 6) return false;
    var hm = d.getHours() * 100 + d.getMinutes();
    return (hm >= 915 && hm <= 1135) || (hm >= 1300 && hm <= 1505);
  }
  function limitOf(code) {
    if (/^(30|68)/.test(code)) return 20;
    if (/^(8|4)/.test(code)) return 30;
    return 10;
  }

  /* ================= 数据抓取 ================= */
  /* 走本地服务端中转（server.py），但整批必须来自同一个源：
     东财行带 ROE/PB/上市日期，腾讯行没有；混着抓会让中长线档的财务门槛
     把全市场误杀成 0 只。所以先整批东财，任何一页失败就整批换腾讯。 */
  function clistQuery(pn, src) {
    return 'pn=' + pn + '&pz=' + PAGE + '&po=1&np=1&fltt=2&invt=2' +
      '&fid=f12&fs=' + FS + '&fields=' + FIELDS + (src ? '&src=' + src : '') + '&_=' + Date.now();
  }

  async function fetchPage(pn, src) {
    const j = await apiGet('/api/market/list?' + clistQuery(pn, src), 30000);
    if (!j.data || !Array.isArray(j.data.diff) || j.data.src !== (src === 'tx' ? 'tencent' : 'eastmoney'))
      throw Error('行情源不一致或数据为空');
    return j;
  }

  function fetchPages(src) {
    return fetchPage(1, src).then(function (first) {
      var data = first.data;
      if (!data.diff.length) throw new Error('行情接口返回为空');
      var total = Number(data.total);
      if (!Number.isInteger(total) || total < 1 || total > 20000) throw Error('行情总数异常');
      var pages = Math.ceil(total / PAGE);
      S.prog = { done: 1, total: pages };
      renderState();

      var rows = data.diff.slice();
      var rest = [];
      for (var p = 2; p <= pages; p++) rest.push(p);

      return pool(rest, POOL_CONCURRENCY, function (pn) {
        return fetchPage(pn, src).then(function (j) {
          if (+j.data.total !== total) throw Error('行情分页总数变化');
          S.prog.done++;
          if (S.prog.done % 6 === 0) renderState();
          return j.data.diff;
        });
      }).then(function (chunks) {
        chunks.forEach(function (c) { rows = rows.concat(c); });
        if (rows.length !== total || new Set(rows.map(r => r.f12)).size !== total)
          throw Error('行情分页缺失或重复');
        return { rows: rows, src: data.src };
      });
    });
  }

  function renderSrc() {
    var box = document.querySelector('#v-pick .pk-tool-src');
    if (!box) return;
    box.textContent = !S.raw ? '等待行情' : (S.src === 'tencent' ? '腾讯行情 · 东财财报补充' : '东方财富行情') +
      ' · 财务字段齐全 ' + S.coverage + ' / ' + S.raw.length;
  }

  async function fetchMarket() {
    syncScope();
    const scope = pickScope;
    S.loading = true;
    S.error = null;
    S.prog = { done: 0, total: 0 };
    renderState();
    try {
      const index = fetchIndex();
      let batch, reports;
      try {
        batch = await fetchPages('em');
      } catch (err) {
        const result = await Promise.all([fetchPages('tx'),
          apiGet('/api/market/fundamentals', 25000).catch(() => null)]);
        batch = result[0];
        reports = result[1] && result[1].rows;
      }
      const idx = await index;
      const today = ymd(bjNow());
      if (!idx || !idx.date || idx.date > today || Date.parse(today)-Date.parse(idx.date) > 14*86400000)
        throw Error('无法确认行情交易日');
      const rows = batch.rows.filter(d => !(num(d.f124) > 0) || ymd(bjDate(num(d.f124))) === idx.date)
        .map(d => model.parseRow(d, batch.src, reports, idx.date));
      if (!rows.length || rows.length < batch.rows.length * 0.95) throw Error('个股与指数交易日不一致');
      S.quoteDate = idx.date;
      S.quoteTime = idx.time;
      S.src = batch.src;
      S.raw = rows;
      S.coverage = rows.filter(r => r.financial).length;
      S.fundamentals = S.coverage > 0;
      S.mkt = buildMarket(rows, idx);
      if (!S.mkt.valid) throw Error('无有效成交记录');
      S.indStats = model.industries(rows);
      S.at = new Date();
      S.loading = false;
      compute();
      syncScope();
      if (scope === pickScope && scope !== 'anon' && S.quoteDate === today) {
        paperEval();
        recordHistory();
      }
    } catch (e) {
      S.loading = false;
      S.error = e.message || '行情获取失败';
      S.raw = S.mkt = S.at = S.indStats = S.scored = S.quoteDate = S.selection = S.dropped = null;
      S.hzPicks = {S:[], M:[], L:[]};
      S.picks = S.allPicks = S.universe = [];
      S.fundamentals = null;
      if (window.EB_AI) window.EB_AI.check();
    }
    renderSrc();
    render();
    if (window.EB_AI) window.EB_AI.mount();
  }

  function fetchIndex() {
    var q = 'fltt=2&secids=1.000001,0.399001,0.399006,1.000300' +
      '&fields=f2,f3,f6,f12,f14,f124&_=' + Date.now();
    // 与 fetchPage 同策略：中转优先，当次失败才退直连代理（ulist 被拦时代理有腾讯兜底）
    var req = apiGet('/api/market/index?' + q, 12000)
      .catch(function () { return jsonp(API + '/api/qt/ulist.np/get?' + q, 10000); });
    return req.then(function (j) {
      var diff = (j && j.data && j.data.diff) || [];
      var out = { list: [], amt: 0, date: null, pct: 0 };
      var map = { '000001': '上证指数', '399001': '深证成指', '399006': '创业板指', '000300': '沪深300' };
      diff.forEach(function (d) {
        var key = String(d.f12);
        var pct = num(d.f3);
        out.list.push({ code: key, name: map[key] || String(d.f14), price: num(d.f2), pct: pct });
        if (key === '000001' || key === '399001') out.amt += num(d.f6);
        if (key === '000001' && num(d.f124) > 0) {
          out.time = hhmm(bjDate(num(d.f124)));
          out.date = ymd(bjDate(num(d.f124)));
        }
      });
      var pick = out.list.filter(function (x) { return x.code === '000300' || x.code === '399006'; });
      out.pct = pick.length ? pick.reduce(function (a, b) { return a + b.pct; }, 0) / pick.length : 0;
      return out;
    }).catch(function () { return null; });
  }

  /* ================= 市场温度 ================= */
  /* 分时成交额累计占比（A 股经验分布，U 型：早盘与尾盘密集、午间清淡）。
     用它把盘中累计成交额外推到全天；单纯按时间线性外推会低估早盘的成交速度，
     导致上午温度虚高、误判成进攻模式。 */
  var AMT_CURVE = [
    [570, 0], [575, 0.05], [585, 0.11], [600, 0.22], [630, 0.35],
    [660, 0.44], [690, 0.50], [779, 0.50], [780, 0.51], [810, 0.61],
    [840, 0.70], [870, 0.82], [890, 0.91], [900, 1]
  ];
  function tradedFraction(at) {
    var d = at || bjNow(), wd = d.getDay();
    if (wd === 0 || wd === 6) return 1;
    var hm = d.getHours() * 60 + d.getMinutes() + d.getSeconds() / 60;
    if (hm <= AMT_CURVE[0][0]) return 0;
    if (hm >= AMT_CURVE[AMT_CURVE.length - 1][0]) return 1;
    for (var i = 1; i < AMT_CURVE.length; i++) {
      var a = AMT_CURVE[i - 1], b = AMT_CURVE[i];
      if (hm <= b[0]) {
        var r = (b[0] - a[0]) ? (hm - a[0]) / (b[0] - a[0]) : 1;
        return a[1] + (b[1] - a[1]) * r;
      }
    }
    return 1;
  }

  function buildMarket(rows, idx) {
    var up = 0, down = 0, flat = 0, zt = 0, dt = 0, amt = 0, valid = 0;
    rows.forEach(function (r) {
      if (!(r.price > 0 && r.amt > 0) || !Number.isFinite(r.pct)) return;
      valid++;
      amt += r.amt;
      if (r.pct > 0.05) up++; else if (r.pct < -0.05) down++; else flat++;
      var lim = limitOf(r.code);
      if (r.pct >= lim - 0.35) zt++;
      if (r.pct <= -(lim - 0.35)) dt++;
    });

    var breadth = valid ? up / valid : 0.5;
    var breadthScore = clamp(breadth * 130 - 20, 0, 100);
    var idxPct = idx && isFinite(idx.pct) ? idx.pct : 0;
    var idxScore = clamp(50 + idxPct * 22, 5, 95);
    var ztScore = clamp(35 + zt * 0.5 - dt * 1.6, 5, 95);
    var amtScore = 62;
    var prevAmt = prevAmount(amt);
    var frac = S.quoteDate === ymd(bjNow()) ? tradedFraction() : 1;
    if (prevAmt > 0 && frac > 0.03) {
      var projAmt = frac >= 0.98 ? amt : amt / frac;
      amtScore = clamp(50 + (projAmt / prevAmt - 1) * 110, 10, 92);
    }

    var temp = Math.round(0.35 * breadthScore + 0.3 * idxScore + 0.2 * ztScore + 0.15 * amtScore);
    temp = clamp(temp, 0, 100);

    return {
      up: up, down: down, flat: flat, valid: valid, zt: zt, dt: dt,
      amt: amt, idx: (idx && idx.list) || [], idxPct: idxPct,
      temp: temp,
      parts: { breadth: Math.round(breadthScore), idx: Math.round(idxScore), zt: Math.round(ztScore), amt: Math.round(amtScore) },
      breadthRatio: valid ? up / valid : 0,
      prevAmt: prevAmt, frac: frac
    };
  }

  function regimeOf(temp) {
    if (temp >= 64) return 'offense';
    if (temp >= 42) return 'neutral';
    return 'defense';
  }

  function amtKey() { return 'ebgap.amtlog.v4.' + S.src; }
  function prevAmount(curAmt) {
    try {
      var log = JSON.parse(localStorage.getItem(amtKey()) || '{}');
      var today = S.quoteDate || ymd(bjNow());
      var keys = Object.keys(log).filter(function (k) { return k < today; }).sort();
      if (keys.length) return num(log[keys[keys.length - 1]]);
    } catch (e) { /* ignore */ }
    return 0;
  }
  function saveAmount() {
    if (!S.mkt || !(S.mkt.amt > 0)) return;
    /* 盘中存的是「折算到全天」的量。若直接存当时的半日成交额，
       次日就会拿这个偏小的数字当基准，量能比率被系统性放大、温度虚高。 */
    var frac = S.mkt.frac == null ? 1 : S.mkt.frac;
    var full = frac >= 0.98 ? S.mkt.amt : (frac > 0.03 ? S.mkt.amt / frac : 0);
    if (!(full > 0)) return;
    try {
      var log = JSON.parse(localStorage.getItem(amtKey()) || '{}');
      var today = S.quoteDate || ymd(bjNow());
      log[today] = full;
      var keys = Object.keys(log).sort();
      if (keys.length > 30) keys.slice(0, keys.length - 30).forEach(function (k) { delete log[k]; });
      localStorage.setItem(amtKey(), JSON.stringify(log));
    } catch (e) { /* ignore */ }
  }

  function topNOf(k) {
    var n = S.hzTopN[k];
    if (n == null) n = HZ[k].topN;
    /* 行情弱时只收缩短线档，中长线不因为一天的情绪被动砍名单 */
    if (k === 'S') {
      var cfg = REGIME[S.regimeKey];
      if (cfg && !S.hzTouched.S) n = Math.min(n, cfg.sTopN);
    }
    return clamp(Math.floor(n), 1, 12);
  }

  function compute() {
    if (!S.raw) return;
    var active = S.hz;
    /* 行情判定 */
    var temp = S.mkt ? S.mkt.temp : 50;
    S.autoKey = regimeOf(temp);
    S.regimeKey = S.mode === 'auto' ? S.autoKey : S.mode;

    var result = model.rank(S.raw, S.quoteDate, S.indStats, S.hzW, S.regimeKey,
      S.filters.minScore, topNOf);
    S.universe = result.universe;
    S.scored = result.pools[active];
    S.scored.forEach(function (s, i) { s.rankAll = i + 1; s.total = s.hs[active]; });
    S.allDropped = result.drops;
    S.dropped = result.drops[active];
    S.selection = result.selection;
    HZ_ORDER.forEach(function (k) {
      S.hzPicks[k] = result.selection[k].picks.map(function (base, i) {
        var s = {...base};
        s.hzKey = k;
        s.total = base.hs[k];
        s.rank = i + 1;
        s.reasons = buildReasons(s, k);
        s.risks = buildRisks(s, k);
        s.plan = buildPlan(s, k);
        return s;
      });
    });
    // 每档为独立备选方案，按比例缩小到模式预算，不自动提高低仓位。
    const budget = {offense:80, neutral:50, defense:20}[S.regimeKey];
    for (const picks of Object.values(S.hzPicks)) {
      const sum = picks.reduce((n, s) => n+s.plan.pos, 0);
      if (sum > budget) picks.forEach(s => { s.plan.pos = Math.floor(s.plan.pos*budget/sum); });
    }
    S.picks = S.hzPicks[active] || [];
    S.allPicks = [];
    HZ_ORDER.forEach(function (k) { S.allPicks = S.allPicks.concat(S.hzPicks[k]); });

    // 调权重和切换周期只重算模型，不向持仓服务重复写入同一批报价。
    if (window.EB_AI) window.EB_AI.check();
  }

  function bestHzOf(s) {
    var best = null, bv = -1;
    HZ_ORDER.forEach(function (k) {
      if (s.okHz[k] && s.hs[k] > bv) { bv = s.hs[k]; best = k; }
    });
    return best;
  }

  function posText(s) {
    if (s.d60 > 60) return '位置已偏高，属趋势延续型';
    if (s.d60 > 30) return '趋势已走了一段，属中后段';
    if (s.d60 < -15) return '仍在低位区，属超跌修复型';
    return '处在「启动—中段」区间';
  }

  function peText(s) {
    return s.pe == null ? '—' : s.pe > 0 ? fx(s.pe, 1) + ' 倍' : '非正';
  }

  function indPeText(s) {
    var st = S.indStats && S.indStats.map[s.ind];
    return (st && st.peMed > 0) ? '，行业中位 ' + fx(st.peMed, 1) + ' 倍' : '';
  }

  /* 入选理由：同一只票在三档里该被什么理由说服，是不一样的。
     短线看资金/量价，中线看趋势/景气，长线看质量/估值。 */
  function buildReasons(s, k) {
    var out = [];
    if (s.priorNet !== null || s.d5 !== null || s.d20 !== null) {
      out.push({w: k === 'L' ? 35 : 120,
        t: '此前 4 日主力净额 <b>' + fAmt(s.priorNet) + '</b>，近 5 日 ' +
          signedPct(s.d5, 1) + '、20 日 ' + signedPct(s.d20, 1)});
    }
    out.push({
      w: k === 'S' ? s.scores.d1 : k === 'M' ? s.scores.d1 * 0.7 : s.scores.d1 * 0.35,
      t: s.net >= 0
        ? '主力净流入 <b>' + fx(s.net / 1e8, 2) + ' 亿</b>，占成交额 <b>' + fx(s.netRatio, 1) + '%</b>'
        : '主力净流出 ' + fx(-s.net / 1e8, 2) + ' 亿，资金面偏弱'
    });
    out.push({
      w: k === 'S' ? s.scores.d2 : k === 'M' ? s.scores.d2 * 0.55 : 18,
      t: '涨跌 <b>' + signedPct(s.pct) + '</b>、换手 <b>' + fx(s.turn, 1) + '%</b>、量比 <b>' + fx(s.volRatio, 2) +
        '</b>' + (s.closePos == null ? '' : '，日内区间位置 <b>' + fx(s.closePos * 100, 0) + '%</b>')
    });
    out.push({
      w: k === 'S' ? s.scores.d3 : k === 'M' ? s.scores.d3 * 1.15 : s.scores.d3 * 1.2,
      t: '近 60 日 <b>' + signedPct(s.d60) + '</b>、年内 <b>' + signedPct(s.ytd) + '</b>，' + posText(s)
    });
    if (s.indRank) {
      out.push({
        w: k === 'S' ? s.scores.d4 : s.scores.d4 * 1.1,
        t: '所属行业「' + esc(s.ind) + '」今日均值 <b>' + signedPct(s.indAvgPct) + '</b>，行业排名 <b>' +
          s.indRank + '/' + s.indCount + '</b>'
      });
    }
    /* 财务与估值两个维度：源里没有这些字段时整行不出，
       免得给用户一行全是「—」的「入选理由」 */
    if (s.financial) out.push({
      w: k === 'L' ? s.scores.d6 * 1.25 : s.scores.d6,
      t: (s.period ? esc(s.period) + ' 财报 · ' : '') + 'ROE <b>' + (isFinite(s.roe) ? fx(s.roe, 1) + '%' : '—') + '</b>、净利同比 <b>' +
        (isFinite(s.npYoY) ? signedPct(s.npYoY, 1) : '—') + '</b>、PE(TTM) <b>' + peText(s) + '</b>'
    });
    if (s.financial) out.push({
      w: k === 'L' ? s.value * 1.3 : k === 'M' ? s.value * 0.9 : s.value * 0.5,
      t: '估值 PE <b>' + peText(s) + '</b>、PB <b>' + (s.pb > 0 ? fx(s.pb, 2) : '—') + '</b>' +
        indPeText(s) + '，估值分 <b>' + s.value + '</b>'
    });
    out.push({
      w: k === 'L' ? s.scores.d5 * 1.1 : s.scores.d5 * 0.8,
      t: '成交额 <b>' + fAmt(s.amt) + '</b>、总市值 <b>' + fx(s.cap / 1e8, 0) + ' 亿</b>，流动性够进出'
    });

    return out.sort(function (a, b) { return b.w - a.w; }).slice(0, 4).map(function (x) { return x.t; });
  }

  /* 风险提示也按周期换口径：长线不该因为「当天涨了 7%」被劝退，
     短线也不该因为「PE 60 倍」被判死刑（那是长线的顾虑）。 */
  function buildRisks(s, k) {
    var out = [];
    if (k === 'S') {
      if (s.turn > 10) out.push('换手 ' + fx(s.turn, 1) + '%，短线筹码拥挤');
      if (s.pct >= 4) out.push('当日已涨 ' + signedPct(s.pct) + '，追高溢价风险');
      if (s.d60 > 35) out.push('近 60 日已涨 ' + signedPct(s.d60) + '，位置偏高');
      if (s.pct >= limitOf(s.code) - 1.2) out.push('接近涨停，次日高开需谨慎');
      if (s.net < 0) out.push('主力当日净流出 ' + fx(-s.net / 1e8, 2) + ' 亿');
      if (s.financial) {
        if (s.pe <= 0) out.push('当前亏损，纯资金驱动');
        else if (s.pe > 100) out.push('PE ' + fx(s.pe, 0) + ' 倍，估值透支');
      }
      if (s.cap < 50e8) out.push('市值 ' + fx(s.cap / 1e8, 0) + ' 亿，波动偏大');
      if (s.indAvgPct < 0) out.push('所属行业今日整体走弱');
      if (s.financial && s.roe < 3) out.push('ROE 偏低，基本面支撑弱');
    } else if (k === 'M') {
      if (s.d60 > 40) out.push('近 60 日已涨 ' + signedPct(s.d60) + '，趋势进入后段');
      if (s.turn > 10) out.push('换手 ' + fx(s.turn, 1) + '%，短线筹码偏热');
      if (s.financial) {
        if (s.pe > 80) out.push('PE ' + fx(s.pe, 0) + ' 倍，估值偏高');
      }
      if (s.net < 0) out.push('主力当日净流出 ' + fx(-s.net / 1e8, 2) + ' 亿，需看是否连续');
      if (s.financial && s.roe < 5) out.push('ROE ' + fx(s.roe, 1) + '%，基本面支撑偏弱');
      if (s.indAvgPct < -1) out.push('所属行业今日整体走弱');
      if (s.cap < 60e8) out.push('市值 ' + fx(s.cap / 1e8, 0) + ' 亿，波动偏大');
    } else {
      if (s.financial) {
        if (s.roe < 12) out.push('ROE ' + fx(s.roe, 1) + '%，低于 12%');
        if (s.pe > 40) out.push('PE ' + fx(s.pe, 0) + ' 倍，估值缺乏安全垫');
      }
      if (s.d60 > 40) out.push('近 60 日已涨 ' + signedPct(s.d60) + '，建仓位置不便宜');
      if (s.cap < 150e8) out.push('市值 ' + fx(s.cap / 1e8, 0) + ' 亿，长线波动与流动性风险偏高');
      if (s.indAvgPct < -2) out.push('所属行业短期走弱，注意景气拐点');
    }
    if (s.npYoY < 0) out.unshift('净利同比 ' + signedPct(s.npYoY, 1) + '，业绩在收缩');
    if (k === 'S' && s.priorNet < 0) out.unshift('此前 4 日主力合计净流出 ' + fAmt(-s.priorNet));
    if (s.amp > 6) out.unshift('当日振幅 ' + fx(s.amp, 1) + '%');
    if (!s.financial || !s.listDate || s.ind === '未分类') out.unshift('财务、上市日或行业信息不全');
    if (s.penalties[k]) out.unshift('波动与缺失数据扣 ' + fx(s.penalties[k],1) + ' 分');
    if (!out.length) {
      out.push(k === 'L' ? '未触发硬性风险项，但需按季报持续验证'
        : k === 'M' ? '未触发硬性风险项，但趋势中途可能出现 10% 级别回撤'
          : '未触发硬性风险项，但短线波动仍可能击穿止损');
    }
    return out.slice(0, 3);
  }

  /* 建议持有天数：不是拍一个固定值，而是按波动特征与所处位置推出来 */
  function holdPlan(s, k) {
    var amp = s.amp > 0 ? s.amp : Math.max(Math.abs(s.pct), 1.2);
    var lo, hi, basis;

    if (k === 'S') {
      var daily = clamp(amp * 0.6 + s.turn / 12, 1.0, 8);
      var need = (HZ.S.t1 * 100) / daily;
      lo = clamp(Math.round(need * 0.8), 1, 4);
      hi = clamp(Math.round(need * 1.4) + 1, lo + 1, 5);
      if (s.volRatio >= 2 && s.turn >= 3) { lo = 1; hi = Math.max(2, hi - 1); }
      basis = '当日振幅 ' + fx(amp, 1) + '%、换手 ' + fx(s.turn, 1) + '%，按 +' +
        fx(HZ.S.t1 * 100, 1) + '% 第一目标估需 ' + lo + '–' + hi + ' 个交易日' +
        (s.volRatio >= 2 ? '；量比 ' + fx(s.volRatio, 2) + '，节奏偏快' : '');
    } else if (k === 'M') {
      if (s.d60 > 35) {
        lo = 10; hi = 18;
        basis = '近 60 日已涨 ' + signedPct(s.d60, 1) + '，趋势到中后段，压缩到 2–4 周，见滞涨就减';
      } else if (s.d60 < 5) {
        lo = 20; hi = 30;
        basis = '近 60 日 ' + signedPct(s.d60, 1) + '，仍在启动前段，给 4–6 周等趋势展开';
      } else {
        lo = 14; hi = 24;
        basis = '近 60 日 ' + signedPct(s.d60, 1) + '，处在启动—中段，按 3–5 周持有';
      }
      if (s.pe > 60) {
        lo = Math.max(10, lo - 4);
        hi = Math.max(lo + 4, hi - 6);
        basis += '；PE ' + fx(s.pe, 0) + ' 倍偏高，缩短验证窗口';
      }
    } else {
      if (s.roe >= 15 && s.pe > 0 && s.pe <= 25) {
        lo = 120; hi = 180;
        basis = 'ROE ' + fx(s.roe, 1) + '%、PE ' + fx(s.pe, 1) + ' 倍，质优价低，按 6–9 个月拿';
      } else if (s.pe > 40 || s.d60 > 40) {
        lo = 60; hi = 90;
        basis = 'PE ' + peText(s) + '、近 60 日 ' + signedPct(s.d60, 1) + '，先按 3–4 个月验证，不加仓';
      } else {
        lo = 90; hi = 150;
        basis = 'ROE ' + fx(s.roe, 1) + '%、PE ' + fx(s.pe, 1) + ' 倍，按 4–7 个月持有，等季报验证';
      }
    }

    var approx = k === 'S'
      ? '约 ' + lo + '–' + hi + ' 天'
      : k === 'M'
        ? '约 ' + Math.max(2, Math.round(lo / 5)) + '–' + Math.round(hi / 5) + ' 周'
        : '约 ' + Math.round(lo / 21) + '–' + Math.round(hi / 21) + ' 个月';

    return { lo: lo, hi: hi, label: lo + '–' + hi + ' 个交易日', approx: approx, basis: basis };
  }

  function buildPlan(s, k) {
    var hz = HZ[k];
    var price = s.price;
    var hp = holdPlan(s, k);

    /* 已走完一大段的票，目标空间要打折，否则等于假设它还能再翻一倍 */
    var damp = 1 - clamp((Math.max(0, s.d60 - 30)) / 250, 0, 0.25);
    /* 波动大的票止损给宽一点，否则正常震荡就被扫出去 */
    var stopPct = hz.stop * clamp(0.8 + (s.amp || 2) / 25, 0.85, 1.35);

    var band = s.total >= 90 ? 0 : s.total >= 85 ? 1 : s.total >= 80 ? 2 : s.total >= 75 ? 3 : 4;
    var i = (s.rank || 1) - 1;
    var cfg = REGIME[S.regimeKey] || REGIME.neutral;
    var pos = Math.round(hz.posBase[band] * (1 - 0.06 * i) * cfg.posMul);
    pos = Math.min(Math.max(pos, 3), {offense:15, neutral:12, defense:8}[S.regimeKey]);

    return {
      buyLow: price * (1 - hz.buyLow),
      buyHigh: price * (1 + hz.buyHigh),
      stop: price * (1 - stopPct),
      t1: price * (1 + hz.t1 * damp),
      t2: price * (1 + hz.t2 * damp),
      hold: hp.label,
      holdNote: hp.approx,
      holdBasis: hp.basis,
      hz: k,
      pos: pos
    };
  }

  /* ================= 历史记录 ================= */
  /* 同一标签页换账号不刷新时，S.hist / S.advice / S.ai 里还是上一位会员的东西。
     行情数据（S.raw）是公共的，不用清；个人那几份必须清干净再重新拉。 */
  var pickScope = null;
  function syncScope() {
    var m = window.EB_AUTH && EB_AUTH.me && EB_AUTH.me();
    var u = (m && m.id) ? String(m.id) : 'anon';
    if (u === pickScope) return false;
    pickScope = u;
    S.hist = [];
    S.advice = null;
    S.evaluation = {};
    S.ai = null;
    return true;
  }

  function loadHist() {
    try { S.hist = JSON.parse(localStorage.getItem(HKEY()) || '[]'); } catch (e) { S.hist = []; }
    if (!Array.isArray(S.hist)) S.hist = [];
    /* 丢掉未来日期的脏记录（早期时区计算错误会写入次日） */
    var today = ymd(bjNow());
    S.hist = S.hist.filter(function (h) { return h && h.date && h.date <= today; });
  }
  function saveHist() {
    if (!S.hist) return;
    try { localStorage.setItem(HKEY(), JSON.stringify(S.hist)); } catch (e) { /* ignore */ }
  }
  /* 用数据库里的每日建议回填本地历史：数据库是账号的真源，
     换设备/清缓存后也能把自己以前的名单和成绩看回来。 */
  function mergeAdviceIntoHist(rows) {
    if (!Array.isArray(rows) || !rows.length) return false;
    var changed = false;
    rows.forEach(function (a) {
      if (!a || !a.date || !Array.isArray(a.picks)) return;
      if (a.initial) a = {...a.initial, date:a.date};
      var day = {
        date: a.date,
        version: a.version, mode: a.regime,
        temp: a.temp,
        picks: a.picks.map(function (p) {
          return { code: p.code, name: p.name, price: p.price, score: p.score, ind: p.ind, hz: p.hz };
        })
      };
      var idx = -1;
      S.hist.forEach(function (h, i) { if (h && h.date === day.date) idx = i; });
      if (idx >= 0) S.hist[idx] = day; else S.hist.push(day);
      changed = true;
    });
    if (!changed) return false;
    S.hist.sort(function (a, b) { return a.date < b.date ? 1 : -1; });
    if (S.hist.length > 20) S.hist = S.hist.slice(0, 20);
    saveHist();
    return true;
  }
  function recordHistory() {
    if (!S.allPicks || !S.allPicks.length || !S.quoteDate) return;
    loadHist();
    var day = {
      date: S.quoteDate,
      version: model.version, mode: S.regimeKey,
      temp: S.mkt ? S.mkt.temp : null,
      /* 三档一起存档：同一天短线/中线/长线各自推荐了谁，后面才能分别验证 */
      picks: S.allPicks.map(function (s) {
        return { code: s.code, name: s.name, price: s.price, score: s.total, ind: s.ind, hz: s.hzKey };
      })
    };
    var found = S.hist.some(h => h.date === day.date);
    if (!found) S.hist.push(day);
    S.hist.sort(function (a, b) { return a.date < b.date ? 1 : -1; });
    if (S.hist.length > 20) S.hist = S.hist.slice(0, 20);
    saveHist();
    saveAmount();
    pushAdvice();
  }

  /* ================= 每日建议（存数据库，按交易日 upsert） =================
     每次成功抓完行情、算完名单后，把当天的建议落库：
     行情判定 / 温度 / 仓位纪律 + 每只候选的建议买区、止损、目标、建议仓位。
     同一天重复刷新只是覆盖，不会堆多条。 */

  function pushAdvice() {
    if (!S.allPicks || !S.allPicks.length || !S.quoteDate) return;
    var cfg = REGIME[S.regimeKey];
    apiPost('/api/advice/daily', {
      date: S.quoteDate,
      version: model.version, source: S.src,
      settings: {mode:S.mode, weights:S.hzW, minScore:S.filters.minScore, quoteTime:S.quoteTime,
        limits:Object.fromEntries(HZ_ORDER.map(k => [k,topNOf(k)]))},
      regime: S.regimeKey,
      regime_label: cfg.label,
      temp: S.mkt ? S.mkt.temp : null,
      pos_text: cfg.pos,
      note: cfg.note,
      picks: S.allPicks.map(function (s) {
        return {
          code: s.code, name: s.name, ind: s.ind, price: s.price, score: s.total,
          suggest_low: s.plan.buyLow, suggest_high: s.plan.buyHigh,
          stop: s.plan.stop, t1: s.plan.t1, t2: s.plan.t2,
          hold: s.plan.hold, pos_pct: s.plan.pos, hz: s.hzKey
        };
      })
    }).then(function (res) {
      if (res && res.ok) { S.evaluation = {}; loadAdvice(); }
    }).catch(function () { /* 服务不可用时跳过，下次刷新再试 */ });
  }

  function loadAdvice() {
    const scope = pickScope;
    apiGet('/api/advice/list?limit=20').then(function (res) {
      if (scope !== pickScope) return;
      if (!res || !res.ok) return;
      S.advice = res.advice || [];
      /* 数据库里这个账号的历史建议是最全的，回填本地后历史回看才跟账号走 */
      if (mergeAdviceIntoHist(S.advice)) renderHist();
      renderAdvice();
    }).catch(function () { /* 离线 */ });
  }

  function renderAdvice() {
    var box = el('pk-advice');
    if (!box) return;
    var hint = el('pk-advice-hint');
    var list = (S.advice || []).slice(0,8);
    if (!list.length) {
      box.innerHTML = '<p class="pk-empty">还没有存档的每日建议。点「刷新全市场数据」生成今日名单后，建议会自动写入本机数据库。</p>';
      if (hint) hint.textContent = '建议随行情生成，按交易日存档';
      return;
    }
    var today = list[0];
    if (hint) hint.textContent = '最近存档 ' + today.date + ' · 共 ' + list.length + ' 个交易日';

    var head =
      '<div class="pk-advice-head">' +
      '<div class="pk-advice-day"><i>建议日期</i><b>' + esc(today.date) + '</b></div>' +
      '<div><i>行情判定</i><b>' + esc(today.regime_label || '—') + '</b></div>' +
      '<div><i>市场温度</i><b>' + (today.temp == null ? '—' : fx(today.temp, 0) + ' / 100') + '</b></div>' +
      '<div><i>仓位纪律</i><b>' + esc(today.pos_text || '—') + '</b></div>' +
      '</div>' +
      (today.note ? '<p class="pk-advice-note">' + esc(today.note) + '</p>' : '');

    var rows = (today.picks || []).map(function (p, i) {
      /* 三档上线前的历史存档都没有 hz 字段：那批建议本来就是 1–2 日短线，按短线显示 */
      var hzKey = HZ[p.hz] ? p.hz : 'S';
      return '<tr>' +
        '<td>' + (i + 1) + '</td>' +
        '<td>' + (hzKey ? '<span class="pk-hzbadge pk-hzbadge-' + hzKey.toLowerCase() + '">' + HZ[hzKey].short + '</span>' : '—') + '</td>' +
        '<td><b>' + esc(p.name) + '</b><span class="pp-sub">' + esc(p.code) + ' · ' + esc(p.ind || '') + '</span></td>' +
        '<td class="num">' + fx(p.price, 2) + '</td>' +
        '<td class="num"><b>' + fx(p.score, 1) + '</b></td>' +
        '<td class="num">' + fx(p.suggest_low, 2) + '–' + fx(p.suggest_high, 2) + '</td>' +
        '<td class="num"><span class="pk-down">' + fx(p.stop, 2) + '</span></td>' +
        '<td class="num"><span class="pk-up">' + fx(p.t1, 2) + ' / ' + fx(p.t2, 2) + '</span></td>' +
        '<td class="num">' + (p.pos_pct == null ? '—' : fx(p.pos_pct, 0) + '%') + '</td>' +
        '<td>' + esc(p.hold || '') + '</td>' +
        '</tr>';
    }).join('');

    var tbl = '<div class="tablewrap"><table class="tbl pp-tbl"><thead><tr>' +
      '<th>#</th><th>周期</th><th>标的</th><th class="num">记录价</th><th class="num">本档分</th>' +
      '<th class="num">建议买入价</th><th class="num">建议止损</th><th class="num">建议止盈</th>' +
      '<th class="num">仓位</th><th>建议持有</th></tr></thead><tbody>' + rows + '</tbody></table></div>';

    var past = '';
    if (list.length > 1) {
      past = '<div class="pp-closed-h">历史建议</div>' + list.slice(1).map(function (a) {
        var names = (a.picks || []).map(function (p) { return esc(p.name); }).join('、');
        return '<div class="pp-closed"><b>' + esc(a.date) + '</b>' +
          '<span class="pp-sub">' + esc(a.regime_label || '') + ' · 温度 ' + (a.temp == null ? '—' : fx(a.temp, 0)) + '</span>' +
          '<span class="pp-sub">' + names + '</span></div>';
      }).join('');
    }

    box.innerHTML = head + tbl + past +
      '<div class="pp-foot">每日建议展示最近一次存档。跟踪区保留当日首次推荐，参考区间按各档规则计算。</div>';
  }

  /* ================= 模拟持仓（已抽成独立模块） =================
     实现在 paper.js（06 虚拟持仓）：数据读写、报价同步、止损止盈纪律、
     账户统计与 K 线抽屉都在那边。这里只留选股卡片需要的三个入口：
       · paperOpenOf(code) 卡片判断是否已持仓
       · paperBuy(pick)    点「虚拟买入」开一笔
       · paperEval()       全市场行情到手后把持仓票的最新价推给模块
     两边状态通过 window.EB_PAPER 通信，picker 不再自己存持仓。 */
  function paperOpenOf(code) {
    return (window.EB_PAPER && window.EB_PAPER.findOpen) ? window.EB_PAPER.findOpen(code) : null;
  }

  function paperBuy(s) {
    if (!s || !s.plan || !(s.price > 0)) return;
    if (!window.EB_PAPER || !window.EB_PAPER.buy) return;
    if (paperOpenOf(s.code)) return;
    window.EB_PAPER.buy(s, {
      hz: s.hzKey,
      quoteDate: S.quoteDate || ymd(bjNow()),
      onDone: function () { renderTop(); }
    });
    /* 模块里是同步先落本地再发请求，这里立刻重绘卡片，
       按钮马上变成「已持仓」，不用等服务端返回 */
    renderTop();
  }

  function paperEval() {
    var P = window.EB_PAPER;
    if (!P || !P.pushPrices || !S.raw) return;
    var trades = (P.state && P.state.trades) || [];
    if (!trades.length) return;
    var map = {}, hit = false;
    trades.forEach(function (t) {
      if (t.status !== 'open') return;
      for (var i = 0; i < S.raw.length; i++) {
        if (S.raw[i].code === t.code) {
          if (S.raw[i].price > 0) { map[t.code] = S.raw[i].price; hit = true; }
          break;
        }
      }
    });
    if (hit) P.pushPrices(map);
  }

  /* ================= 渲染 ================= */
  function el(id) { return document.getElementById(id); }

  function renderState() {
    var box = el('pk-state');
    if (!box) return;

    if (S.loading) {
      var pct = S.prog.total ? Math.round(S.prog.done / S.prog.total * 100) : 4;
      box.innerHTML =
        '<div class="pk-loading">' +
        '<div class="pk-load-h"><span class="pk-spin"></span><b>正在拉取全市场行情</b>' +
        '<em>' + S.prog.done + ' / ' + (S.prog.total || '?') + ' 页</em></div>' +
        '<div class="pk-load-bar"><i style="width:' + pct + '%"></i></div>' +
        '<p>正在核对行情日期、资金和财务数据。首次补充财报可能需要十几秒。</p>' +
        '</div>';
      return;
    }

    if (S.error) {
      box.innerHTML =
        '<div class="pk-err"><b>数据抓取失败：' + esc(S.error) + '</b>' +
        marketHintHtml() +
        '<button class="pk-btn" id="pk-retry">重新抓取</button></div>';
      var b = el('pk-retry');
      if (b) b.addEventListener('click', function () { fetchMarket(); });
      return;
    }

    if (!S.mkt) { box.innerHTML = '<div class="pk-loading"><p>等待数据…</p></div>'; return; }

    var cfg = REGIME[S.regimeKey];
    var m = S.mkt;
    var idxHtml = m.idx.map(function (x) {
      return '<div class="pk-idx"><i>' + esc(x.name) + '</i><b>' + fx(x.price, 2) + '</b>' +
        '<em class="' + upCls(x.pct) + '">' + signedPct(x.pct) + '</em></div>';
    }).join('');

    box.innerHTML =
      '<div class="pk-state-top">' +
      '<div class="pk-tempbox">' +
      '<div class="pk-temp-h"><span class="pk-badge pk-b-' + cfg.cls + '">' + cfg.label + '</span>' +
      '<em>' + (S.mode === 'auto' ? '按行情自动判定' : '手动锁定') + '</em></div>' +
      '<div class="pk-temp-num"><b>' + m.temp + '</b><i>市场温度</i></div>' +
      '<div class="pk-tempbar"><div class="pk-tempfill pk-tf-' + cfg.cls + '" style="width:' + m.temp + '%"></div>' +
      '<span class="pk-templine" style="left:42%"></span><span class="pk-templine" style="left:64%"></span></div>' +
      '<div class="pk-temp-scale"><span>0 极弱</span><span>42 均衡</span><span>64 偏强</span><span>100 极强</span></div>' +
      '</div>' +
      '<div class="pk-mkt">' + idxHtml +
      '<div class="pk-idx"><i>上涨 / 下跌</i><b>' + m.up + ' / ' + m.down + '</b><em class="pk-flat">' + m.flat + ' 平</em></div>' +
      '<div class="pk-idx"><i>涨停 / 跌停</i><b>' + m.zt + ' / ' + m.dt + '</b><em class="pk-flat">按涨幅估算</em></div>' +
      '<div class="pk-idx"><i>样本成交</i><b>' + fAmt(m.amt) + '</b><em class="pk-flat">' + (m.prevAmt ? '上次 ' + fAmt(m.prevAmt) : '无对比') + '</em></div>' +
      '<div class="pk-idx"><i>行业覆盖</i><b>' + S.indStats.list.length + ' 个</b><em class="pk-flat">每组至少 4 只</em></div>' +
      '</div></div>' +
      '<div class="pk-state-note"><b>今日策略：' + cfg.label + '</b>（' + cfg.temp + '）—— ' + cfg.note +
      '<span>建议仓位：' + cfg.pos + '　·　三档候选：短 ' + S.hzPicks.S.length + ' / 中 ' + S.hzPicks.M.length +
      ' / 长 ' + S.hzPicks.L.length + ' 只　·　数据时间 ' +
      (S.quoteDate || '') + ' ' + (S.quoteTime || '') + '（北京，指数时间）　·　行情覆盖 ' + (S.raw ? S.raw.length : 0) +
      ' 只，通过任一档门槛 ' + (S.universe ? S.universe.length : 0) + ' 只</span></div>' +
      '<div id="pk-state-read"></div>';
    renderStateGuide(cfg, m);
  }

  /* 今日行情判定：每个数字的含义 + 今天该不该出手 */
  function renderStateGuide(cfg, m) {
    if (!window.EB_GUIDE) return;
    var G = window.EB_GUIDE;
    var regimePill = S.regimeKey === 'offense' ? G.pill('yes', '可出手')
      : S.regimeKey === 'defense' ? G.pill('no', '以防守为主') : G.pill('wait', '轻仓精选');
    var pnlEff = m.up > m.down ? '涨多跌少 → 赚钱效应偏强' : m.up < m.down ? '跌多涨少 → 赚钱效应偏弱' : '涨跌持平';
    var amtCmp = m.prevAmt ? (m.amt > m.prevAmt ? '较上次放量 ' + fAmt(m.amt - m.prevAmt) : m.amt < m.prevAmt ? '较上次缩量 ' + fAmt(m.prevAmt - m.amt) : '与上次持平') : '首次抓取，下次才能比较放量 / 缩量';
    G.setGuide('pk-state-read', [
      {
        k: '市场温度 <b>' + m.temp + '</b> / 100 · ' + cfg.label,
        m: '0–100 的合成温度：由涨停数、涨跌家数比、炸板率、连板高度等一起算，用来决定今天该进攻还是防守。42 以下偏弱、64 以上偏强。',
        v: regimePill,
        c: '温度 ' + m.temp + ' → 策略「' + cfg.label + '」：' + cfg.note
      },
      {
        k: '上涨 / 下跌 <b>' + m.up + ' / ' + m.down + '</b> · 涨停 / 跌停 <b>' + m.zt + ' / ' + m.dt + '</b>',
        m: '涨跌家数是全市场赚钱效应的宽度；涨停 / 跌停按涨幅估算，涨停远多于跌停说明情绪偏暖，反之偏冷。',
        c: pnlEff + ' · 涨停 ' + m.zt + ' 家 / 跌停 ' + m.dt + ' 家'
      },
      {
        k: '样本成交 <b>' + fAmt(m.amt) + '</b>',
        m: '本次抓取覆盖样本的成交额，对比上一次看量能是在放大还是萎缩；放量配合上涨才说明资金愿意进场。',
        c: amtCmp
      },
      {
        k: '今日仓位上沿 <b>' + cfg.pos + '</b>',
        m: '策略按温度自动判定（也可手动锁定）：进攻 ≤80%、均衡 ≤50%、防守 ≤20%，这是上限不是必买量；单只上限也写在规则里。',
        v: G.pill('mid', '仓位上限'),
        c: '今天最多做到「' + cfg.label + '」对应的仓位上沿'
      },
      {
        k: '三档候选 <b>短 ' + S.hzPicks.S.length + ' / 中 ' + S.hzPicks.M.length + ' / 长 ' + S.hzPicks.L.length + '</b> 只',
        m: '短线看 1–5 日资金与量价、中线看 10–30 日趋势与估值、长线看 60–180 日质量与低估值；候选是过了门槛并按本档权重排序的结果。',
        c: '只有出现候选、且置信度达标才按计划分批，没有候选就不硬凑'
      }
    ], '今日行情每个数字是什么意思 · 今天该不该出手');
  }

  function prevPickMap() {
    var today = S.quoteDate || '';
    var map = {};
    /* 「连续」要按同档口径算：一只股昨天在短线榜、今天进长线榜，不该算连续 */
    (S.hist || []).filter(h => h.date < today).slice(0,1).forEach(function (h) {
      (h.picks || []).forEach(function (p) {
        if ((p.hz || 'S') !== S.hz) return;
        if (!map[p.code]) map[p.code] = h.date;
      });
    });
    return map;
  }

  /* 三档总览：一屏看清每档推荐了谁、平均多少分、按什么纪律做 */
  function renderHzGrid() {
    var box = el('pk-hz-grid');
    if (!box) return;
    var warn = S.fundamentals === false
      ? '<div class="pk-hz-warn"><b>财务数据不可用</b>暂停中长线推荐。短线对缺失字段扣分，未分类股票共用一个行业名额组。</div>' : '';
    if (S.quoteDate && S.quoteDate !== ymd(bjNow())) warn += '<div class="pk-hz-warn"><b>' +
      S.quoteDate + ' 历史快照</b>仅供复盘，不写入今日记录，不同步持仓。</div>';
    box.innerHTML = warn + HZ_ORDER.map(function (k) {
      var hz = HZ[k], list = S.hzPicks[k] || [];
      var avg = list.length ? list.reduce(function (a, b) { return a + b.total; }, 0) / list.length : null;
      var top = list.slice(0, 3).map(function (s, i) {
        return '<li><i>' + (i + 1) + '</i><b>' + esc(s.name) + '</b><em class="mono">' + s.code + '</em>' +
          '<span>' + fx(s.total, 1) + '</span></li>';
      }).join('');
      return '<div class="pk-hz pk-hz-' + k.toLowerCase() + (S.hz === k ? ' on' : '') + '">' +
        '<div class="pk-hz-h"><b>' + hz.label + '档</b><em>' + hz.window + '</em></div>' +
        '<p class="pk-hz-desc">' + hz.desc + '</p>' +
        '<div class="pk-hz-meta"><span>候选 <b>' + list.length + '</b> 只</span>' +
        '<span>均分 <b>' + (avg === null ? '—' : fx(avg, 1)) + '</b></span></div>' +
        '<ul class="pk-hz-list">' + (top || '<li class="pk-hz-none">本档暂无标的通过门槛</li>') + '</ul>' +
        '<div class="pk-hz-foot"><span>' + (S.selection ? '入选 ≥' + S.selection[k].floor +
          ' 分 · 同行业最多 ' + S.selection[k].cap + ' 只' : '等待数据') + '</span>' +
        '<button class="pk-mini" data-hz-go="' + k + '">查看名单 →</button></div>' +
        '</div>';
    }).join('') + '<div id="pk-hz-read"></div>';
    box.querySelectorAll('[data-hz-go]').forEach(function (b) {
      b.addEventListener('click', function () {
        setHorizon(b.dataset.hzGo);
        var t = el('pk-top');
        if (t) t.scrollIntoView({ behavior: 'smooth', block: 'start' });
      });
    });
    if (window.EB_GUIDE) {
      var G = window.EB_GUIDE;
      var items = HZ_ORDER.map(function (k) {
        var hz = HZ[k], list = S.hzPicks[k] || [];
        var avg = list.length ? list.reduce(function (a, b) { return a + b.total; }, 0) / list.length : null;
        var fl = S.selection && S.selection[k] ? S.selection[k].floor : null;
        return {
          k: hz.label + '档 · 候选 <b>' + list.length + '</b> 只' + (avg === null ? '' : ' · 均分 <b>' + fx(avg, 1) + '</b>'),
          m: hz.desc + ' 建议持有 ' + hz.window + '，' + hz.discipline + (fl ? ' 入选线 ' + fl + ' 分。' : ''),
          c: list.length
            ? '均分 ' + fx(avg, 1) + ' → ' + (avg >= (fl || 0) + 3 ? '整体质量高于门槛' : avg >= (fl || 0) ? '刚过门槛，只选前几名' : '低于门槛，宁缺勿滥')
            : '本档暂无标的，不硬凑'
        };
      });
      G.setGuide('pk-hz-read', items, '三档持有周期的分数与候选人数的含义');
    }
  }

  function renderHzTabs() {
    var box = el('pk-hz-tabs');
    if (!box) return;
    box.innerHTML = HZ_ORDER.map(function (k) {
      var n = (S.hzPicks[k] || []).length;
      return '<button class="pk-hztab pk-hztab-' + k.toLowerCase() + (S.hz === k ? ' on' : '') + '" data-hz="' + k + '">' +
        '<b>' + HZ[k].label + '</b><em>' + HZ[k].shortWin + '</em><span>' + n + ' 只</span></button>';
    }).join('');
    box.querySelectorAll('.pk-hztab').forEach(function (b) {
      b.addEventListener('click', function () { setHorizon(b.dataset.hz); });
    });
  }

  function setHorizon(k) {
    if (!HZ[k] || S.hz === k) return;
    S.hz = k;
    try { localStorage.setItem('ebgap.pick.hz.v1', k); } catch (e) { /* ignore */ }
    /* 换档等于换一套选股逻辑：重算分数、名单、计划，并让 AI 复核按新口径重来 */
    compute();
    render();
  }

  /* 单只候选的直接结论：适合买入 / 暂不适合买入 / 不适合买入 */
  function pickVerdict(k, s) {
    var G = window.EB_GUIDE;
    var floor = (S.selection && S.selection[k]) ? S.selection[k].floor : 0;
    var risks = s.risks || [];
    if (S.regimeKey === 'defense') return { k: 'wait', v: '仅限轻仓试错', w: '防守模式：每档合计 ≤20%、单只 ≤8%，只在参考买区小仓试错并严格止损' };
    if (risks.length >= 2) return { k: 'wait', v: '暂不适合买入', w: '风险项 ' + risks.length + ' 条（见下方风险行），只放观察池' };
    return { k: 'yes', v: '适合买入', w: '本档分 ' + fx(s.total, 1) + ' ≥ 入选线 ' + floor + '，按下方买区 / 止损 / 仓位计划分批' };
  }

  function renderTop() {
    var box = el('pk-top');
    if (!box) return;
    var k = S.hz, hz = HZ[k];
    var picks = S.hzPicks[k] || [];

    var title = el('pk-top-title');
    if (title) title.textContent = (S.quoteDate || '') + ' 候选 · ' + hz.label + ' · 建议持有 ' + hz.window;
    renderHzTabs();

    if (!picks.length) {
      if (el('pk-top-hint')) el('pk-top-hint').textContent = '暂无推荐';
      var why = S.error ? '本次行情不可用，暂不推荐。' : !S.raw ? '等待行情…'
        : !S.fundamentals && k !== 'S' ? '缺少财务数据，暂停本档推荐。'
        : !Object.values(S.hzW[k]).some(Boolean) ? '请至少设置一项非零权重。'
        : '没有股票同时通过本档门槛并达到 ' + S.selection[k].floor + ' 分。';
      box.innerHTML = '<div class="pk-empty">' + why + '</div>';
      return;
    }

    var prevMap = prevPickMap();
    var repeat = 0;
    var heldMap = {};
    var PT = (window.EB_PAPER && window.EB_PAPER.state && window.EB_PAPER.state.trades) || [];
    PT.forEach(function (p) { if (p.status === 'open') heldMap[p.code] = 1; });

    box.innerHTML = picks.map(function (s, i) {
      var again = prevMap[s.code];
      if (again) repeat++;
      var dims = DIM.map(function (d) {
        var v = s.scores[d.key];
        return '<div class="pk-dim" title="' + d.name + '：' + d.desc + '">' +
          '<i>' + d.short + '</i>' +
          '<div class="pk-dim-bar"><b style="width:' + v + '%"></b></div>' +
          '<em>' + v + '</em></div>';
      }).join('');
      return '<div class="pk-card pk-card-' + k.toLowerCase() + '">' +
        '<div class="pk-card-h">' +
        '<span class="pk-rank">' + (i + 1 < 10 ? '0' : '') + (i + 1) + '</span>' +
        '<div class="pk-name"><b>' + esc(s.name) +
        (again ? '<span class="pk-again" title="上次上榜 ' + esc(again) + '">上期入选</span>' : '<span class="pk-new">新进</span>') +
        '</b><em>' + s.code + ' · ' + esc(s.ind) + '</em></div>' +
        '<span class="pk-hz-chip pk-hz-chip-' + k.toLowerCase() + '">' + hz.label + '</span>' +
        '<div class="pk-score"><b>' + fx(s.total, 1) + '</b><i>本档分</i></div>' +
        '</div>' +
        '<div class="pk-quote">' +
        '<b>' + fx(s.price, 2) + '</b><em class="' + upCls(s.pct) + '">' + signedPct(s.pct) + '</em>' +
        '<span class="' + (s.net >= 0 ? 'pk-up' : 'pk-down') + '">主力 ' + (s.net >= 0 ? '+' : '') + fAmt(s.net) + '</span>' +
        '</div>' +
        (function () {
          var pv = pickVerdict(k, s);
          return '<div class="pk-verdict-row"><em class="rg-v ' + pv.k + '">' + pv.v + '</em><span>' + esc(pv.w) + '</span></div>';
        })() +
        '<div class="pk-dims">' + dims + '</div>' +
        (S.ai && S.ai.byCode && S.ai.byCode[s.code]
          ? '<div class="pk-ai-line"><span class="ai-verdict ' + verdictCls(S.ai.byCode[s.code].verdict) + '">' +
            esc(S.ai.byCode[s.code].verdict || '可观察') + '</span><b>AI ' + (S.ai.byCode[s.code].ai_score == null ? '—' : S.ai.byCode[s.code].ai_score) +
            '</b><i>' + esc(S.ai.byCode[s.code].reason || '') + '</i></div>'
          : '') +
        '<ul class="pk-why">' + s.reasons.map(function (r) { return '<li>' + r + '</li>'; }).join('') + '</ul>' +
        '<div class="pk-levels">' +
        '<div><i>参考买区</i><b>' + fx(s.plan.buyLow, 2) + '–' + fx(s.plan.buyHigh, 2) + '</b></div>' +
        '<div><i>止损</i><b class="pk-down">' + fx(s.plan.stop, 2) + '</b></div>' +
        '<div><i>目标</i><b class="pk-up">' + fx(s.plan.t1, 2) + ' / ' + fx(s.plan.t2, 2) + '</b></div>' +
        '<div><i>建议持有</i><b>' + s.plan.hold + '</b></div>' +
        '<div><i>建议仓位</i><b>' + s.plan.pos + '%</b></div>' +
        '</div>' +
        '<div class="pk-hold-basis"><i>持有依据</i><span>' + esc(s.plan.holdBasis) + '</span>' +
        '<em>' + esc(s.plan.holdNote) + '</em></div>' +
        '<div class="pk-risk">风险 · ' + s.risks.join('　·　') + '</div>' +
        '<div class="pk-card-foot">' +
        (heldMap[s.code]
          ? '<span class="pp-held" title="可在下方「模拟持仓」中查看与管理">已模拟持仓 ✓</span>'
          : '<button class="pk-btn pk-btn-main pk-buy" data-code="' + s.code + '">虚拟买入</button>') +
        '<button class="pk-btn pk-go" data-code="' + s.code + '">深度分析 →</button>' +
        '<span>行业 ' + (s.indRank ? '#' + s.indRank : '—') + '　量比 ' + fx(s.volRatio, 2) + '　换手 ' + fx(s.turn, 1) + '%</span>' +
        '</div>' +
        '</div>';
    }).join('');

    box.querySelectorAll('.pk-go').forEach(function (b) {
      b.addEventListener('click', function () { gotoStock(b.dataset.code); });
    });
    box.querySelectorAll('.pk-buy').forEach(function (b) {
      b.addEventListener('click', function () {
        var s = null;
        (S.picks || []).forEach(function (x) { if (x.code === b.dataset.code) s = x; });
        paperBuy(s);
      });
    });
    var hint = el('pk-top-hint');
    if (hint) {
      hint.textContent = hz.label + '档 ' + picks.length + ' 只：新进 ' + (picks.length - repeat) + ' 只、延续 ' + repeat +
        ' 只 · 按「' + hz.window + '」口径评分 · 基准 ' + (S.quoteDate || '');
    }
  }

  function gotoStock(code) {
    if (window.EB_STOCK && typeof window.EB_STOCK.run === 'function') {
      if (location.hash !== '#stock') location.hash = '#stock';
      var inp = el('sa-code');
      if (inp) inp.value = code;
      setTimeout(function () { window.EB_STOCK.run(code); }, 60);
    } else {
      location.hash = '#stock';
    }
  }

  function renderTuner() {
    var box = el('pk-tuner');
    if (!box) return;
    var k = S.hz, w = S.hzW[k] || HZ[k].w;
    var sliders = DIM.map(function (d) {
      return '<div class="pk-tune-row">' +
        '<label>' + d.name + '<em>' + d.desc + '</em></label>' +
        '<input type="range" min="0" max="100" step="1" value="' + w[d.key] + '" data-w="' + d.key + '">' +
        '<b data-wv="' + d.key + '">' + w[d.key] + '</b></div>';
    }).join('');

    var indOpts = ['<option value="all">全部行业</option>'];
    if (S.indStats) {
      S.indStats.list.forEach(function (g) {
        indOpts.push('<option value="' + esc(g.name) + '"' + (S.filters.ind === g.name ? ' selected' : '') + '>' +
          esc(g.name) + '（' + signedPct(g.avgPct) + '）</option>');
      });
    }

    box.innerHTML =
      '<div class="pk-tune-modes">' +
      '<span class="pk-tune-lab">权重档位</span>' +
      HZ_ORDER.map(function (h) {
        return '<button class="pk-seg pk-seg-hz' + (S.hz === h ? ' on' : '') + '" data-hz="' + h + '">' +
          HZ[h].label + '</button>';
      }).join('') +
      '<span class="pk-tune-hint">滑块为相对权重，按总和归一。估值另占短线 0%、中线 16%、长线 38%。</span>' +
      '</div>' +
      '<div class="pk-tune-modes pk-tune-regime">' +
      '<span class="pk-tune-lab">仓位模式</span>' +
      ['auto', 'offense', 'neutral', 'defense'].map(function (m) {
        var lab = m === 'auto' ? '自动跟随行情' : REGIME[m].label;
        return '<button class="pk-seg' + (S.mode === m ? ' on' : '') + '" data-mode="' + m + '">' + lab + '</button>';
      }).join('') +
      '<span class="pk-tune-hint">防守模式将短线最低分提高至 75 分。各周期独立计算仓位，请勿叠加。</span>' +
      '</div>' +
      '<div class="pk-tune-grid">' + sliders + '</div>' +
      '<div class="pk-tune-foot">' +
      '<label>' + HZ[k].label + '档候选数 <input type="number" id="pk-topn" min="1" max="12" value="' + topNOf(k) + '"></label>' +
      '<label>额外分数下限 <input type="number" id="pk-minscore" min="0" max="100" value="' + S.filters.minScore + '"></label>' +
      '<label>行业 <select id="pk-ind">' + indOpts.join('') + '</select></label>' +
      '<label>搜索 <input type="text" id="pk-q" placeholder="代码/名称" value="' + esc(S.filters.q) + '" style="width:96px"></label>' +
      '<label class="pk-chk"><input type="checkbox" id="pk-inflow"' + (S.filters.inflow ? ' checked' : '') + '>只看主力净流入</label>' +
      '<button class="pk-btn" id="pk-reset">恢复默认</button>' +
      '</div>';

    box.querySelectorAll('.pk-seg[data-hz]').forEach(function (b) {
      b.addEventListener('click', function () { setHorizon(b.dataset.hz); });
    });
    box.querySelectorAll('.pk-seg[data-mode]').forEach(function (b) {
      b.addEventListener('click', function () {
        S.mode = b.dataset.mode;
        compute(); render();
      });
    });
    box.querySelectorAll('input[type=range]').forEach(function (r) {
      r.addEventListener('input', function () {
        S.hzW[k][r.dataset.w] = +r.value;
        var lab = box.querySelector('[data-wv="' + r.dataset.w + '"]');
        if (lab) lab.textContent = r.value;
        debounceCompute();
      });
    });
    var topn = el('pk-topn');
    if (topn) topn.addEventListener('change', function () {
      S.hzTopN[k] = clamp(+topn.value || HZ[k].topN, 1, 12);
      S.hzTouched[k] = true;
      compute(); render();
    });
    var ms = el('pk-minscore');
    if (ms) ms.addEventListener('change', function () { S.filters.minScore = clamp(+ms.value || 0, 0, 100); compute(); render(); });
    var ind = el('pk-ind');
    if (ind) ind.addEventListener('change', function () { S.filters.ind = ind.value; renderPool(); });
    var inf = el('pk-inflow');
    if (inf) inf.addEventListener('change', function () { S.filters.inflow = inf.checked; renderPool(); });
    var q = el('pk-q');
    if (q) q.addEventListener('input', function () { S.filters.q = q.value.trim(); renderPool(); });
    var rst = el('pk-reset');
    if (rst) rst.addEventListener('click', function () {
      S.mode = 'auto';
      S.hz = 'S';
      HZ_ORDER.forEach(function (h) {
        S.hzW[h] = {};
        DIM.forEach(function (d) { S.hzW[h][d.key] = HZ[h].w[d.key]; });
        S.hzTopN[h] = HZ[h].topN;
        S.hzTouched[h] = false;
      });
      S.filters = { ind: 'all', minScore: 0, inflow: false, q: S.filters.q };
      compute(); render();
    });
  }

  var computeTimer = null;
  function debounceCompute() {
    clearTimeout(computeTimer);
    computeTimer = setTimeout(function () {
      compute(); renderTop(); renderPool(); renderHzGrid(); renderHzTabs();
    }, 120);
  }

  /* ================= 给 AI 复核层的接口 ================= */
  function payloadForAI(limit) {
    if (S.loading || S.error || !S.picks || !S.picks.length) return null;
    var m = S.mkt || {};
    return {
      quoteDate: S.quoteDate, version: model.version, source: S.src,
      horizon: {
        key: S.hz,
        label: HZ[S.hz].label,
        window: HZ[S.hz].window,
        hold: S.hzPicks[S.hz].length ? S.hzPicks[S.hz][0].plan.hold : HZ[S.hz].window
      },
      mkt: {
        regime: S.regimeKey,
        regime_label: (REGIME[S.regimeKey] || {}).label || '',
        temp: m.temp, up: m.up, down: m.down, zt: m.zt, dt: m.dt, amt: m.amt,
        idx: (m.idx || []).map(function (x) { return { name: x.name, price: x.price, pct: x.pct }; })
      },
      picks: S.picks.slice(0, limit || 20).map(function (s) {
        return {
          code: s.code, name: s.name, ind: s.ind, price: s.price, pct: s.pct,
          total: s.hs[S.hz], value: s.value,
          d1: s.scores.d1, d2: s.scores.d2, d3: s.scores.d3,
          d4: s.scores.d4, d5: s.scores.d5, d6: s.scores.d6, d7: s.scores.d7,
          forward: s.forward ? {
            absorb: s.forward.absorb, coil: s.forward.coil,
            head: s.forward.head, rotation: s.forward.rotation
          } : null,
          net: s.net, netRatio: s.netRatio, turn: s.turn, volRatio: s.volRatio,
          amt: s.amt, cap: s.cap, d60: s.d60, ytd: s.ytd, pe: s.pe, pb: s.pb,
          roe: s.roe, npYoY: s.npYoY, hz: S.hz, d5ret: s.d5, d20: s.d20, priorNet: s.priorNet,
          period: s.period, penalty: s.penalties[S.hz]
        };
      })
    };
  }

  function setAI(ai) {
    S.ai = ai || null;
    renderTop();
  }

  function verdictCls(v) {
    if (!v) return 'ai-v-ob';
    if (String(v).indexOf('重点') >= 0) return 'ai-v-go';
    if (String(v).indexOf('剔除') >= 0) return 'ai-v-no';
    return 'ai-v-ob';
  }

  function poolVal(s, k) {
    if (k === 'rank') return s.rankAll || 999999;
    if (k === 'total') return s.hs[S.hz] || 0;
    if (k === 'value') return s.value;
    if (k === 'hz') { var b = bestHzOf(s); return b ? HZ[b].label : ''; }
    if (/^d[1-7]$/.test(k)) return s.scores[k];
    return s[k];
  }

  /* 只返回排好序的副本：绝不原地重排 S.scored，
     否则用户在表头点一下 PE 排序，发给 AI 的 Top20 就变成了「PE 最低的 20 只」 */
  function poolRows() {
    if (!S.scored) return [];
    var f = S.filters;
    var rows = S.scored.filter(function (s) {
      if (s.hs[S.hz] < f.minScore) return false;
      if (f.ind !== 'all' && s.ind !== f.ind) return false;
      if (f.inflow && s.net <= 0) return false;
      if (f.q && (s.code.indexOf(f.q) < 0 && s.name.indexOf(f.q) < 0)) return false;
      return true;
    });
    var k = S.sort.k, dir = S.sort.dir;
    if (!(k === 'total' && dir === -1)) {
      rows.sort(function (a, b) {
        var x = poolVal(a, k), y = poolVal(b, k);
        if (typeof x === 'string' || typeof y === 'string') {
          return String(x).localeCompare(String(y)) * dir;
        }
        return ((x || 0) - (y || 0)) * dir;
      });
    }
    return rows;
  }

  function renderPool() {
    var tbl = el('tbl-pk-pool');
    if (!tbl) return;
    var rows = poolRows();
    var topCodes = {};
    (S.picks || []).forEach(function (p) { topCodes[p.code] = 1; });
    var hint = el('pk-pool-hint');
    if (hint) {
      hint.textContent = (S.scored ? HZ[S.hz].label + '档 · ' + S.scored.length + ' 只通过本档门槛 · 当前筛选后 ' + rows.length + ' 只'
        : '等待数据') + (S.dropped ? ' · 剔除：' + Object.keys(S.dropped).map(function (k) { return k + ' ' + S.dropped[k]; }).join('、') : '');
    }
    if (!rows.length) {
      tbl.innerHTML = '<tbody><tr><td style="padding:20px;color:#8b929c">「' + HZ[S.hz].label + '」档没有符合条件的标的，试着切档、放宽最低综合分或行业筛选。</td></tr></tbody>';
      return;
    }
    var shown = rows.slice(0, POOL_LIMIT);
    var cols = [
      { k: 'rank', t: '#', num: true },
      { k: 'code', t: '代码' },
      { k: 'name', t: '名称' },
      { k: 'ind', t: '行业' },
      { k: 'price', t: '现价', num: true },
      { k: 'pct', t: '涨跌', num: true },
      { k: 'total', t: HZ[S.hz].label + '分', num: true },
      { k: 'd1', t: '资金', num: true },
      { k: 'd2', t: '量价', num: true },
      { k: 'd3', t: '位置', num: true },
      { k: 'd4', t: '行业', num: true },
      { k: 'd5', t: '流动', num: true },
      { k: 'd6', t: '质量', num: true },
      { k: 'd7', t: '确认', num: true },
      { k: 'value', t: '估值', num: true },
      { k: 'net', t: '主力净额', num: true },
      { k: 'turn', t: '换手', num: true },
      { k: 'volRatio', t: '量比', num: true },
      { k: 'd60', t: '60日', num: true },
      { k: 'pe', t: 'PE', num: true },
      { k: 'hz', t: '适用' }
    ];
    var head = '<thead><tr>' + cols.map(function (c) {
      var on = S.sort.k === c.k ? ' class="pk-th-on"' : '';
      return '<th data-k="' + c.k + '"' + on + '>' + c.t + (S.sort.k === c.k ? (S.sort.dir < 0 ? ' ↓' : ' ↑') : '') + '</th>';
    }).join('') + '<th>操作</th></tr></thead>';

    var body = shown.map(function (s, i) {
      var href = bestHzOf(s);
      return '<tr class="' + (topCodes[s.code] ? 'pk-tr-top' : '') + '">' +
        '<td class="num">' + (s.rankAll || (i + 1)) + '</td>' +
        '<td class="mono">' + s.code + '</td>' +
        '<td><b>' + esc(s.name) + '</b></td>' +
        '<td>' + esc(s.ind) + '</td>' +
        '<td class="num">' + fx(s.price, 2) + '</td>' +
        '<td class="num ' + upCls(s.pct) + '">' + signedPct(s.pct) + '</td>' +
        '<td class="num"><b>' + fx(s.hs[S.hz], 1) + '</b></td>' +
        ['d1', 'd2', 'd3', 'd4', 'd5', 'd6', 'd7'].map(function (k) {
          return '<td class="num pk-cell">' + s.scores[k] + '<i style="width:' + s.scores[k] + '%"></i></td>';
        }).join('') +
        '<td class="num pk-cell">' + s.value + '<i style="width:' + s.value + '%"></i></td>' +
        '<td class="num ' + (s.net >= 0 ? 'pk-up' : 'pk-down') + '">' + (s.net >= 0 ? '+' : '') + fx(s.net / 1e8, 2) + ' 亿</td>' +
        '<td class="num">' + fx(s.turn, 1) + '%</td>' +
        '<td class="num">' + fx(s.volRatio, 2) + '</td>' +
        '<td class="num ' + upCls(s.d60) + '">' + signedPct(s.d60, 1) + '</td>' +
        '<td class="num">' + peText(s) + '</td>' +
        '<td>' + (href ? '<span class="pk-hzbadge pk-hzbadge-' + href.toLowerCase() + '" title="该股在三档里的相对强项">' + HZ[href].short + '</span>' : '—') + '</td>' +
        '<td><button class="pk-mini pk-go" data-code="' + s.code + '">分析</button></td>' +
        '</tr>';
    }).join('');

    tbl.innerHTML = head + '<tbody>' + body + '</tbody>';
    tbl.querySelectorAll('th[data-k]').forEach(function (th) {
      th.addEventListener('click', function () {
        var k = th.dataset.k;
        if (S.sort.k === k) S.sort.dir = -S.sort.dir;
        else { S.sort.k = k; S.sort.dir = k === 'code' || k === 'name' || k === 'ind' ? 1 : -1; }
        renderPool();
      });
    });
    tbl.querySelectorAll('.pk-go').forEach(function (b) {
      b.addEventListener('click', function () { gotoStock(b.dataset.code); });
    });
  }

  function evaluationPanel(hz) {
    if (hz === 'all') return '';
    const data = (S.evaluation || {})[hz];
    const win = {S:5,M:20,L:60}[hz];
    const button = '<button class="pk-mini" id="pk-evaluate">' + (data === 'loading' ? '正在核算…' : '计算到期表现') + '</button>';
    let detail = '仅统计 v' + model.version + ' 的当日首次非空名单，最多取最近 10 个到期推荐日。';
    if (data === 'error') detail = '历史行情暂不可用，请稍后重试。';
    if (data && data.ok) {
      detail = (data.count ? data.dates + ' 日共 ' + data.count + ' 条 · 平均净收益 ' + signedPct(data.net) +
        ' · 相对沪深300 ' + fx(data.excess,2) + ' 个百分点 · 正收益比例 ' + fx(data.win,1) + '%' : '暂无可计算的到期样本') +
        ' · 未到期 ' + data.pending + ' 条 · 排除 ' + data.excluded + ' 条' +
        (data.unavailable ? ' · 缺少复权行情 ' + data.unavailable + ' 条，未计入，可稍后重试' : '');
    }
    return '<div class="pk-eval"><b>' + HZ[hz].label + ' · ' + win + ' 日验证</b> ' + button +
      '<p>' + detail + '</p><small>v' + model.version + ' · 最近 10 个到期推荐日，含自定义参数，每条等权。次日开盘至第 ' + win +
      ' 日收盘，前复权，假设双边费用与滑点共 0.2%。剔除非当日存档、缺价、近涨停开盘和近跌停收盘样本，可能高估表现。下方为独立的记录价跟踪。</small></div>';
  }

  function renderHist() {
    var box = el('pk-hist');
    if (!box) return;
    if (!S.hist || !S.hist.length) {
      box.innerHTML = '<p class="pk-hist-empty">还没有历史记录。每天打开本页并成功刷新一次，当天的名单就会存进你账号的数据库，换台电脑登录也能回来核对表现。</p>';
      return;
    }
    var now = {};
    (S.raw || []).forEach(function (r) { now[r.code] = r.price; });

    var hf = S.histHz || 'S';
    var totalPicks = 0, totalRet = 0, wins = 0, counted = 0, dayCount = 0;
    /* 当天名单还没有「后续表现」可比：用当前价算它自己的收益永远≈0，
       会稀释平均收益、把胜率拉向中性。统计只计已过交易日的记录。 */
    var todayQ = S.quoteDate || ymd(bjNow());
    var daysHtml = S.hist.map(function (h) {
      var all = h.picks || [];
      var dayCounts = { S: 0, M: 0, L: 0 };
      all.forEach(function (p) { dayCounts[p.hz || 'S']++; });
      var list = all.filter(function (p) { return hf === 'all' || (p.hz || 'S') === hf; });
      if (!list.length) return '';
      dayCount++;

      var rets = [];
      var isToday = h.date >= todayQ;
      var items = list.map(function (p) {
        totalPicks++;
        var cur = isToday ? null : now[p.code];
        var ret = (cur > 0 && p.price > 0) ? (cur / p.price - 1) * 100 : null;
        if (ret !== null) { rets.push(ret); totalRet += ret; if (ret > 0) wins++; counted++; }
        var pk = p.hz || 'S';
        return '<span class="pk-hchip" data-code="' + p.code + '">' +
          '<i class="pk-hchip-hz pk-hzbadge-' + pk.toLowerCase() + '">' + HZ[pk].short + '</i>' +
          esc(p.name) +
          '<em class="' + (ret === null ? 'pk-flat' : upCls(ret)) + '">' +
          (ret === null ? (isToday ? '当日' : '—') : signedPct(ret)) + '</em></span>';
      }).join('');
      var avg = rets.length ? rets.reduce(function (a, b) { return a + b; }, 0) / rets.length : null;
      var cfg = REGIME[h.mode] || REGIME.neutral;
      return '<div class="pk-hist-day">' +
        '<div class="pk-hist-h"><b>' + esc(h.date) + (h.version ? ' · v' + esc(h.version) : ' · 旧版') + '</b>' +
        '<span class="pk-badge pk-b-' + cfg.cls + '">' + cfg.label + '</span>' +
        '<em>' + (h.temp !== null ? '温度 ' + h.temp + ' · ' : '') +
        '短 ' + dayCounts.S + ' / 中 ' + dayCounts.M + ' / 长 ' + dayCounts.L + '</em>' +
        '<b class="pk-hist-avg ' + (avg === null ? 'pk-flat' : upCls(avg)) + '">' +
        (avg === null ? (isToday ? '当日待验证' : '—') : '均值 ' + signedPct(avg)) + '</b></div>' +
        '<div class="pk-hist-list">' + items + '</div></div>';
    }).join('');

    var filterHtml = '<div class="pk-hist-filter">' +
      '<span>统计口径</span>' +
      ['S', 'M', 'L', 'all'].map(function (k) {
        var lab = k === 'all' ? '全部' : HZ[k].label;
        return '<button class="pk-hist-fbtn' + (hf === k ? ' on' : '') + '" data-hf="' + k + '">' + lab + '</button>';
      }).join('') +
      '<em>' + (hf === 'all' ? '三档混在一起看，只作粗略参考' : HZ[hf].label + '档 · 建议持有 ' + HZ[hf].window) + '</em>' +
      '</div>';

    var avgAll = counted ? totalRet / counted : 0;
    var winRate = counted ? wins / counted * 100 : 0;
    box.innerHTML = filterHtml + evaluationPanel(hf) +
      '<div class="pk-hist-sum">' +
      '<div><i>近 20 日推荐</i><b>' + totalPicks + ' 只</b></div>' +
      '<div><i>可比价记录</i><b>' + counted + ' 只</b></div>' +
      '<div><i>至今平均</i><b class="' + (counted ? upCls(avgAll) : 'pk-flat') + '">' + (counted ? signedPct(avgAll) : '—') + '</b></div>' +
      '<div><i>上涨比例</i><b>' + (counted ? fx(winRate, 0) + '%' : '—') + '</b></div>' +
      '<div><i>记录天数</i><b>' + dayCount + ' 天</b></div>' +
      '</div>' +
      '<p class="pk-hist-note">收益 =（最新价 − 当日记录价）/ 当日记录价，按你打开本页时的行情计算，未计手续费与滑点，也不代表实盘可实现。合计包含旧版和新版记录，未复权，可能受分红和拆股影响。当日名单暂不计入。</p>' +
      (daysHtml || '<p class="pk-empty">该档还没有历史记录，切回其它档看看。</p>');

    const evaluate = el('pk-evaluate');
    if (evaluate) {
      evaluate.disabled = S.evaluation[hf] === 'loading';
      evaluate.addEventListener('click', async function () {
        const cache = S.evaluation;
        cache[hf] = 'loading';
        renderHist();
        try {
          cache[hf] = await apiGet('/api/advice/evaluation?hz=' + hf + '&version=' + model.version, 90000);
        } catch (e) { cache[hf] = 'error'; }
        if (cache === S.evaluation) renderHist();
      });
    }
    box.querySelectorAll('.pk-hist-fbtn').forEach(function (b) {
      b.addEventListener('click', function () { S.histHz = b.dataset.hf; renderHist(); });
    });
    box.querySelectorAll('.pk-hchip').forEach(function (c) {
      c.addEventListener('click', function () { gotoStock(c.dataset.code); });
    });
  }

  /* ================= 入口 ================= */
  function stale() {
    if (!S.raw || !S.at) return true;
    return (Date.now() - S.at.getTime()) > CACHE_MS;
  }

  function render() {
    if (!el('v-pick')) return;
    syncScope();
    loadHist();
    if (!S.advice) loadAdvice();
    renderState();
    renderHzGrid();
    renderTop();
    renderAdvice();
    renderTuner();
    renderPool();
    renderHist();
  }

  /* 只在「真正进入这一页」时判断要不要抓数据。
     render() 会被拖权重、切模式、筛行业等操作反复调用，绝不能在里触发全市场重抓。 */
  function enter() {
    if (S.loading) return;
    if (!S.raw) {
      if (!S.error && !S.autoTried) { S.autoTried = true; fetchMarket(); }
      return;
    }
    if (stale()) fetchMarket();
  }

  function refresh(force) {
    if (S.loading) return;
    if (force) S.at = null;
    S.autoTried = true;
    return fetchMarket();
  }

  /* 刷新按钮 */
  var refreshBtn = document.getElementById('pk-refresh');
  if (refreshBtn) {
    refreshBtn.addEventListener('click', function () {
      refreshBtn.textContent = '正在刷新…';
      refreshBtn.disabled = true;
      Promise.resolve(refresh(true)).finally(function () {
        refreshBtn.textContent = '刷新全市场数据';
        refreshBtn.disabled = false;
      });
    });
  }

  /* 盘中每 4 分钟自动刷新一次（非交易时段不动） */
  setInterval(function () {
    if (!el('v-pick') || !document.getElementById('v-pick').classList.contains('on')) return;
    if (isTradingTime() && !S.loading && stale()) fetchMarket();
  }, 4 * 60 * 1000);

  window.EB_PICKER = {
    render: render,
    enter: enter,
    refresh: refresh,
    state: S,
    payload: payloadForAI,
    setAI: setAI,
    setHorizon: setHorizon,   /* 供外部切换周期档：'S' | 'M' | 'L' */
    horizons: HZ,
    frac: tradedFraction,   /* 供自测/排查：传入 Date 可查任意时点的累计成交占比 */
    paper: { buy: paperBuy, eval: paperEval, open: paperOpenOf }   /* 模拟持仓已抽到 paper.js，这里只留选股侧入口 */
  };
})();
