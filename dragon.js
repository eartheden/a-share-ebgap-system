/* ============================================================
   龙头战法 · 短线情绪决策终端  (dragon.js)
   ------------------------------------------------------------
   按决策顺序一屏排布：温度 → 主线 → 梯队 → 个股，且逐级联动。
   数据：东财涨停池（连板/封单/炸板/行业）+ 腾讯全市场（涨跌分布/报价）。
   对外接口：window.EB_DRAGON
   ============================================================ */
(function () {
  'use strict';

  var S = {
    loaded: false, loading: false,
    series: [], picks: [], meta: null, overview: null, watch: null, error: null,
    showAllRisk: false, sector: null, board: null,
    trendDay: null, trendStage: null
  };

  function el(id) { return document.getElementById(id); }
  function $(id) { return document.getElementById(id); }
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  function fx(v, d) { var n = Number(v); return isFinite(n) ? n.toFixed(d == null ? 2 : d) : '—'; }
  function pct(v) { var n = Number(v); return isFinite(n) ? (n > 0 ? '+' : '') + n.toFixed(2) + '%' : '—'; }
  function num(v) { var n = Number(v); return isFinite(n) ? n : 0; }
  function money(v) {
    var n = num(v);
    return Math.abs(n) >= 1e8 ? (n / 1e8).toFixed(2) + ' 亿'
      : Math.abs(n) >= 1e4 ? (n / 1e4).toFixed(2) + ' 万' : n.toFixed(0) + ' 元';
  }
  function api(path, body) {
    var opt = { cache: 'no-store' };
    if (body !== undefined) {
      opt.method = 'POST';
      opt.headers = { 'Content-Type': 'application/json' };
      opt.body = JSON.stringify(body);
    }
    return fetch(path, opt).then(function (r) { return r.json(); });
  }

  var EMOTION_CLS = { '冰点': 'ice', '启动': 'start', '发酵': 'ferment', '高潮': 'peak', '退潮': 'ebb' };
  var STAGE_TIP = { '冰点': '轻仓试错', '启动': '首板启动', '发酵': '跟随主线', '高潮': '只减不加', '退潮': '空仓观望' };

  /* ---------------- 骨架 ---------------- */
  function render() {
    var v = el('v-dragon');
    if (!v) return;
    if (!v.dataset.built) {
      v.innerHTML =
        '<div class="dg-head">' +
        '<div><h1>龙头战法</h1><p class="dg-sub">温度 → 主线 → 梯队 → 定版清单 → 次日回验 · 决策闭环</p></div>' +
        '<button class="dg-btn main" id="dg-gen">生成今日清单</button>' +
        '</div>' +
        '<section class="dg-card dg-hold-card"><div class="dg-card-h">' +
        '<h2>我的龙头持仓 · 战绩</h2>' +
        '<span>账面模拟 · 选出的标的是否赚钱，先看这里</span></div>' +
        '<div id="dg-hold" class="dg-hold"></div><div id="dg-hold-read"></div></section>' +
        '<div class="dg-temp" id="dg-temp"></div><div id="dg-temp-read"></div>' +
        '<div class="dg-analog" id="dg-analog"></div>' +
        '<div class="dg-main">' +
        '<section class="dg-card dg-sec-card"><div class="dg-card-h">' +
        '<h2>主线板块 · RPS</h2><span id="dg-sec-meta">点选筛选候选</span></div>' +
        '<div id="dg-sectors" class="dg-sectors"></div></section>' +
        '<section class="dg-card dg-tr-card"><div class="dg-card-h">' +
        '<h2>近 10 日数据矩阵</h2><span>每天一行 · 红绿渐变</span></div>' +
        '<div id="dg-trend" class="dg-trend"></div></section>' +
        '</div>' +
        '<section class="dg-card dg-lad-card"><div class="dg-card-h">' +
        '<h2>连板天梯</h2><span>点层筛选候选</span></div>' +
        '<div id="dg-ladder-h" class="dg-ladder-h"></div></section>' +
        '<section class="dg-card dg-watch-card"><div class="dg-card-h">' +
        '<h2>明日关注 · 定版回验</h2>' +
        '<button type="button" class="dg-btn mini" id="dg-seal">定版明日清单</button></div>' +
        '<div id="dg-watch" class="dg-watch"></div></section>' +
        '<section class="dg-card"><div class="dg-card-h">' +
        '<h2>候选清单</h2><span id="dg-pick-meta"></span></div>' +
        '<div id="dg-picks" class="dg-picks"></div></section>';

      v.dataset.built = '1';
      /* 一次委托，paintPicks 重建 DOM 也不会重复绑定 */
      v.addEventListener('click', function (e) {
        var b;
        if ((b = e.target.closest('#dg-gen'))) { generate(); return; }
        if ((b = e.target.closest('[data-sec]'))) {
          var s = b.getAttribute('data-sec');
          S.sector = (S.sector === s ? null : s); paint(); return;
        }
        if ((b = e.target.closest('[data-lad]'))) {
          var n = Number(b.getAttribute('data-lad'));
          S.board = (S.board === n ? null : n); paint(); return;
        }
        if (e.target.closest('#dg-seal')) { sealWatch(); return; }
        if ((b = e.target.closest('[data-day]'))) {
          var day = b.getAttribute('data-day');
          S.trendDay = (S.trendDay === day ? null : day);
          S.trendStage = null;
          paintTrend(); paintTrendDetail(); return;
        }
        if ((b = e.target.closest('[data-stage]'))) {
          var st = b.getAttribute('data-stage');
          S.trendStage = (S.trendStage === st ? null : st);
          S.trendDay = null;
          paintTrend(); paintTrendDetail(); return;
        }
        if (e.target.closest('#dg-risk-toggle')) {
          S.showAllRisk = !S.showAllRisk; paintPicks(); return;
        }
        if (e.target.closest('#dg-clear-filter')) {
          S.sector = null; S.board = null; paint(); return;
        }
        if ((b = e.target.closest('[data-code]'))) {
          var p1 = S.picks.filter(function (x) { return x.code === b.dataset.code; })[0];
          if (p1) buyOne(p1, b);
          return;
        }
        /* 点个股 → 直接进行情分析页（六维评分/资金面/逐笔意图），不再只弹 K 线小窗。
           K 线仍保留在操作列的「K」按钮上，做不离开本页的快速看图。 */
        if ((b = e.target.closest('[data-analyze]'))) {
          goAnalyze(b.getAttribute('data-analyze'));
          return;
        }
        if ((b = e.target.closest('[data-kline]'))) {
          var p2 = S.picks.filter(function (x) { return x.code === b.getAttribute('data-kline'); })[0];
          if (p2) openDetail(p2);
          return;
        }
        /* 龙头持仓行内操作：平仓 / 看图 / 跳个股分析 */
        if ((b = e.target.closest('[data-hold-act]'))) {
          var hid = +b.getAttribute('data-hid');
          var ha = b.getAttribute('data-hold-act');
          if (ha === 'close') {
            if (window.confirm('确认按最新价平掉这笔龙头持仓？')) {
              if (window.EB_PAPER && EB_PAPER.close) { EB_PAPER.close(hid); setTimeout(paintHold, 700); }
            }
          } else if (ha === 'analyze') {
            var hc = b.getAttribute('data-code');
            if (window.EB_APP && EB_APP.show) {
              history.pushState({ view: 'stock' }, '', '#stock=' + hc);
              EB_APP.show('stock');
            }
          } else if (ha === 'kline') {
            var hrow = (window.EB_PAPER && EB_PAPER.holdings ? EB_PAPER.holdings('dragon') : [])
              .filter(function (x) { return x.id === hid; })[0];
            if (hrow) {
              var q = { code: hrow.code, name: hrow.name, board_num: null };
              openDetail(q);
            }
          }
          return;
        }
      });
    }
    paint();
    if (!S.loaded) load();
  }

  /* ---------------- 取数 ---------------- */
  function load() {
    if (S.loading) return;
    S.loading = true;
    /* 龙头持仓来自 paper 模块的数据层，进本页时先确保它加载过 */
    if (window.EB_PAPER && EB_PAPER.ensureLoaded) {
      try { EB_PAPER.ensureLoaded().then(paintHold).catch(function () {}); } catch (e) { /* ignore */ }
    }
    Promise.all([
      api('/api/dragon/overview'),
      api('/api/dragon/verify', {}).catch(() => null).then(() => api('/api/dragon/watch')),
      api('/api/dragon/emotion?days=15'),
      api('/api/dragon/list')
    ]).then(function (r) {
      S.overview = r[0] && r[0].ok ? r[0] : null;
      S.watch = r[1] && r[1].ok ? r[1] : null;
      S.series = (r[2] && r[2].series) || [];
      S.picks = (r[3] && r[3].picks) || [];
      S.loaded = true; S.error = null;
      paint();
    }).catch(function (e) {
      S.error = e && e.message || '加载失败'; S.loaded = true; paint();
    }).then(function () { S.loading = false; });
  }

  function generate() {
    var btn = $('dg-gen');
    if (!btn) return;
    btn.disabled = true;
    btn.textContent = S.meta ? '生成中…' : '首次生成 · 补齐历史中…';
    api('/api/dragon/snapshot', {}).then(function (res) {
      if (!res || !res.ok) throw new Error((res && res.error) || '生成失败');
      S.meta = res;
      S.picks = res.picks || [];
      return Promise.all([
        api('/api/dragon/overview'),
        // 仅在收盘后自动定版。等待定版请求结束后再读清单，避免并发取回旧值。
        api('/api/dragon/seal', {top:5}).then(() => api('/api/dragon/watch')),
        api('/api/dragon/emotion?days=15')
      ]);
    }).then(function (r) {
      S.overview = r[0] && r[0].ok ? r[0] : S.overview;
      S.watch = r[1] && r[1].ok ? r[1] : S.watch;
      S.series = (r[2] && r[2].series) || S.series;
      S.loaded = true; S.error = null; paint();
    }).catch(function (e) {
      S.error = e && e.message || '生成失败'; paint();
    }).then(function () {
      btn.disabled = false; btn.textContent = '生成今日清单';
    });
  }

  function sealWatch() {
    var btn = $('dg-seal');
    if (!btn) return;
    btn.disabled = true; btn.textContent = '定版中…';
    api('/api/dragon/seal', { top: 5 }).then(function (res) {
      if (!res || !res.ok) throw new Error((res && res.error) || '定版失败');
      return api('/api/dragon/watch');
    }).then(function (res) {
      S.watch = res && res.ok ? res : S.watch;
      paint();
    }).catch(function (e) {
      S.error = e && e.message || '定版失败'; paint();
    }).then(function () {
      btn.disabled = false; paintWatch();
    });
  }

  /* ---------------- 绘制 ---------------- */
  function paint() {
    if (!$('dg-temp')) return;
    paintTemperature();
    paintAnalog();
    paintSectors();
    paintMatrix();
    paintLadderH();
    paintWatch();
    paintPicks();
    paintHold();
  }

  var TEMP_STAGES = ['冰点', '启动', '发酵', '高潮', '过热', '退潮'];

  /* 情绪温度：0–100 的单一刻度 + 六阶段定位，替代原来五个孤立的 KPI 卡 */
  function paintTemperature() {
    var box = $('dg-temp'); if (!box) return;
    var ov = S.overview || {}, m = ov.market || {}, y = ov.yesterday || {};
    var t = ov.temperature != null ? Number(ov.temperature) : null;
    var stage = ov.stage || '—';
    var cls = TEMP_STAGES.indexOf(stage) >= 0 ? 's' + TEMP_STAGES.indexOf(stage) : '';
    box.innerHTML =
      '<div class="dg-temp-l"><b class="' + cls + '">' + (t != null ? fx(t, 1) : '—') + '</b>' +
      '<span>情绪温度</span></div>' +
      '<div class="dg-temp-m">' +
        '<div class="dg-temp-track"><i class="' + cls + '" style="width:' + (t || 0).toFixed(1) + '%"></i></div>' +
        '<div class="dg-temp-stages">' + TEMP_STAGES.map(function (s, i) {
          return '<span class="' + (s === stage ? 'on s' + i : '') + '">' + s + '</span>';
        }).join('') + '</div>' +
      '</div>' +
      '<div class="dg-temp-r">' +
        '<span>涨停 <b class="up">' + (m.limit_up != null ? m.limit_up : '—') + '</b></span>' +
        '<span>跌停 <b class="dn">' + (m.limit_down != null ? m.limit_down : '—') + '</b></span>' +
        '<span>炸板率 <b>' + (m.broken_rate != null ? fx(m.broken_rate, 1) + '%' : '—') + '</b></span>' +
        '<span>晋级率 <b>' + (ov.promotion != null ? fx(ov.promotion, 1) + '%' : '—') + '</b></span>' +
        '<span>昨涨停今日 <b class="' + (y.avg_pct >= 0 ? 'up' : 'dn') + '">' +
          (y.ok ? pct(y.avg_pct) : '—') + '</b></span>' +
      '</div>';
    paintTempGuide(ov, m, y, t, stage);
  }

  /* 情绪温度与市场宽度：每个数字是什么意思 + 今天打板能不能出手 */
  function paintTempGuide(ov, m, y, t, stage) {
    if (!window.EB_GUIDE) return;
    var G = window.EB_GUIDE;
    var stagePill = { '冰点': G.pill('wait', '轻仓试错'), '启动': G.pill('yes', '可小仓试错'),
      '发酵': G.pill('yes', '跟随主线'), '高潮': G.pill('no', '只减不加'),
      '过热': G.pill('no', '只减不加'), '退潮': G.pill('no', '空仓观望') }[stage] || G.pill('mid', '等待数据');
    var br = m.broken_rate;
    var brTxt = br == null ? '炸板率 —' : (br < 20 ? '封板稳（炸板率 ' + fx(br, 1) + '% 偏低）' : br > 40 ? '封板松动（炸板率 ' + fx(br, 1) + '% 偏高）' : '封板一般（炸板率 ' + fx(br, 1) + '%）');
    var yTxt = !y.ok ? '昨涨停数据缺失'
      : y.avg_pct >= 0 ? '接力有钱赚（昨涨停今日均 ' + pct(y.avg_pct) + '）'
        : '接力亏钱（昨涨停今日均 ' + pct(y.avg_pct) + '），谨慎';
    var items = [
      {
        k: '情绪温度 <b>' + (t == null ? '—' : fx(t, 1)) + '</b> · ' + stage,
        m: '0–100 由涨停数、跌停数、炸板率、晋级率、连板高度合成；阶段顺序：冰点 → 启动 → 发酵 → 高潮 → 过热 → 退潮。',
        v: stagePill,
        c: stage + ' 阶段 → ' + (STAGE_TIP[stage] || '等待数据')
      },
      {
        k: '涨停 <b class="up">' + (m.limit_up == null ? '—' : m.limit_up) + '</b> · 跌停 <b class="dn">' + (m.limit_down == null ? '—' : m.limit_down) + '</b> · 炸板率 <b>' + (br == null ? '—' : fx(br, 1) + '%') + '</b>',
        m: '涨停 / 跌停家数是赚钱与亏钱效应；炸板率 = 封板后又打开的比例，越高说明封单越松动、次日溢价越不可靠。',
        c: brTxt
      },
      {
        k: '晋级率 <b>' + (ov.promotion == null ? '—' : fx(ov.promotion, 1) + '%') + '</b> · 昨涨停今日 <b>' + (y.ok ? pct(y.avg_pct) : '—') + '</b>',
        m: '晋级率 = 昨日涨停今日继续涨停的比例，衡量接力资金愿不愿意高位接；「昨涨停今日」= 昨日涨停股今天的平均涨幅，正数才有溢价。',
        c: yTxt
      }
    ];
    var a = ov.analog || {};
    if (a.ok && a.current) {
      var c = a.current;
      items.push({
        k: '同景 <b>' + a.stage + ' 第 ' + a.streak + ' 天</b> · 历史 <b>' + c.n + '</b> 次',
        m: '历史上出现同样的「阶段 + 连续第几天」之后，次日温度 / 涨停数的平均变化与升温概率；样本少于 2 次只作参考。',
        v: c.up_rate >= 60 ? G.pill('yes', '次日偏暖') : c.up_rate <= 40 ? G.pill('no', '次日偏冷') : G.pill('mid', '次日中性'),
        c: '升温概率 ' + fx(c.up_rate, 0) + '% · 次日温度 ' + (c.avg_temp_delta >= 0 ? '+' : '') + fx(c.avg_temp_delta, 1) + '（样本 ' + c.n + ' 次）'
      });
    }
    G.setGuide('dg-temp-read', items, '温度与情绪指标是什么意思 · 今天打板能不能出手');
  }

  /* 同景矩阵：当前"阶段 + 连续第几天"在历史上对应什么样的次日。
     短线真正要的不是"今天多少度"，而是"上次这个位置之后怎么走的"。 */
  function paintAnalog() {
    var box = $('dg-analog'); if (!box) return;
    var a = (S.overview && S.overview.analog) || {};
    if (!a.ok || !a.current) { box.hidden = true; box.innerHTML = ''; return; }
    var c = a.current;
    var warn = c.n < 2 ? '<span class="dg-awarn">样本过少，仅供参考</span>' : '';
    box.innerHTML = '<b>同景</b>' +
      '<span class="dg-a-stage">' + esc(a.stage) + ' 第 ' + a.streak + ' 天</span>' +
      '<span>历史出现 <b>' + c.n + '</b> 次</span>' +
      '<span>次日温度 <b class="' + (c.avg_temp_delta >= 0 ? 'up' : 'dn') + '">' +
        (c.avg_temp_delta >= 0 ? '+' : '') + fx(c.avg_temp_delta, 1) + '</b></span>' +
      '<span>次日涨停 <b class="' + (c.avg_lu_delta >= 0 ? 'up' : 'dn') + '">' +
        (c.avg_lu_delta >= 0 ? '+' : '') + fx(c.avg_lu_delta, 1) + '</b></span>' +
      '<span>升温概率 <b>' + fx(c.up_rate, 0) + '%</b></span>' + warn;
    box.hidden = false;
  }

  /* 近 10 日数据矩阵：一行一天，红绿深浅表示强弱——比三张单日图更能看趋势 */
  function paintMatrix() {
    var box = $('dg-trend'); if (!box) return;
    var rows = S.overview && S.overview.matrix ? S.overview.matrix : (S.series || []).slice(-10);
    if (!rows.length) {
      box.innerHTML = '<div class="dg-trend-empty"><b>等待历史数据</b>点「生成今日清单」补齐最近交易日</div>';
      return;
    }
    var defs = [
      { k: 'limit_up', n: '涨停', max: 150 },
      { k: 'limit_down', n: '跌停', max: 40, rev: true },
      { k: 'max_board', n: '最高板', max: 8 },
      { k: 'broken_rate', n: '炸板率', max: 60, rev: true },
      { k: 'temperature', n: '温度', max: 100 }
    ];
    box.innerHTML = '<div class="dg-mx-scroll"><table class="dg-mx"><thead><tr><th>日期</th>' +
      defs.map(function (d) { return '<th>' + d.n + '</th>'; }).join('') +
      '<th>阶段</th></tr></thead><tbody>' +
      rows.map(function (r) {
        var cells = defs.map(function (d) {
          var v = r[d.k];
          if (v == null) return '<td class="na">—</td>';
          var ratio = Math.max(0, Math.min(1, Number(v) / d.max));
          var warm = d.rev ? (1 - ratio) : ratio;
          var bg = warm >= 0.5
            ? 'rgba(255,107,129,' + ((warm - 0.5) * 0.5).toFixed(2) + ')'
            : 'rgba(0,229,160,' + ((0.5 - warm) * 0.45).toFixed(2) + ')';
          return '<td style="background:' + bg + '">' + (d.k === 'broken_rate' || d.k === 'temperature' ? fx(v, 1) : v) + '</td>';
        }).join('');
        var st = r.stage || r.emotion || '—';
        var si = TEMP_STAGES.indexOf(st);
        return '<tr><td class="dt">' + esc(String(r.date).slice(5)) + '</td>' + cells +
          '<td class="' + (si >= 0 ? 's' + si : '') + '">' + esc(st) + '</td></tr>';
      }).join('') + '</tbody></table></div>';
  }

  /* 定版清单 + 次日回验：命中率是可信度的唯一证明 */
  function paintWatch() {
    var box = $('dg-watch'); if (!box) return;
    var w = S.watch || {}, rows = w.picks || [], st = w.stats || {};
    var btn = $('dg-seal');
    const today = new Date(Date.now()+8*3600000).toISOString().slice(0,10);
    if (btn) btn.textContent = rows.some(r => r.sealed && r.date === today) ? '今日已定版' : '收盘后定版';
    if (!rows.length) {
      box.innerHTML = '<p class="dg-empty">还没有定版清单。生成今日清单后点「定版明日清单」，次日收盘后进入本页回验</p>';
      return;
    }
    var statHtml = st.count
      ? '<div class="dg-wstat"><span>个股命中 <b>' + fx(st.stock_rate, 0) + '%</b></span>' +
        '<span>方向命中 <b>' + (st.dir_rate == null ? '—' : fx(st.dir_rate, 0) + '%') + '</b></span>' +
        '<span>次日均涨 <b class="' + (st.avg_next >= 0 ? 'up' : 'dn') + '">' + pct(st.avg_next) + '</b></span>' +
        '<span>次日最高涨幅 <b>' + pct(st.avg_high) + '</b></span>' +
        '<span>样本 ' + st.count + ' 只</span></div>'
      : '<div class="dg-wstat muted">已定版 ' + rows.length + ' 只 · 次日收盘后进入本页回验命中率</div>';
    box.innerHTML = statHtml +
      '<table class="dg-wtable"><thead><tr><th>定版日</th><th>标的</th><th>板块</th>' +
      '<th>评分</th><th>连板</th><th>次日</th><th>次日最高涨幅</th><th>命中</th></tr></thead><tbody>' +
      rows.map(function (p, i) {
        var day = String(p.date || '').slice(5);
        var hit = p.hit_stock == null ? '<span class="dg-na">待验</span>'
          : (p.hit_stock ? '<span class="dg-hit">命中</span>' : '<span class="dg-miss">未中</span>');
        var sc = Number(p.score) || 0;
        var scCls = sc >= 80 ? 'hi' : sc >= 65 ? 'mid' : 'low';
        var bd = Number(p.board_num) || 0;
        var bdHtml = bd >= 3 ? '<span class="dg-wb hi">' + bd + ' 板</span>'
          : bd === 2 ? '<span class="dg-wb two">2 板</span>'
            : '<span class="dg-wb first">首板</span>';
        var nextCls = p.next_pct == null ? '' : (p.next_pct >= 0 ? 'up' : 'dn');
        return '<tr class="' + (i < 3 ? 'dg-w-fresh' : '') + '">' +
          '<td><span class="dg-wday' + (i < 3 ? ' today' : '') + '">' + esc(day) + '</span></td>' +
          '<td><button type="button" class="dg-name" data-analyze="' + esc(p.code) +
            '" title="打开个股分析"><b>' + esc(p.name) + '</b><br><span class="dg-code">' +
            esc(p.code) + '</span></button></td>' +
          '<td>' + esc(p.ind || '—') + '</td>' +
          '<td><span class="dg-wscore ' + scCls + '">' + fx(sc, 0) + '</span></td>' +
          '<td>' + bdHtml + '</td>' +
          '<td class="' + nextCls + '">' +
            (p.next_pct == null ? '<span class="dg-na">待验</span>' : pct(p.next_pct)) + '</td>' +
          '<td>' + (p.next_high_pct == null ? '<span class="dg-na">—</span>' : pct(p.next_high_pct)) + '</td>' +
          '<td>' + hit + '</td></tr>';
      }).join('') + '</tbody></table>';
  }

  /* 市场温度带：同花顺的"一眼看清今天" + 雪球的"广度与赚钱效应" */
  function paintTape() {
    var box = $('dg-tape'); if (!box) return;
    var ov = S.overview || {}, m = ov.market || {}, y = ov.yesterday || {};
    var emo = (S.meta && S.meta.emotion) || (S.series[0] && S.series[0].emotion) || '—';
    var d = m.dist || {};
    var up = (d.limitUp || 0) + (d.gt7 || 0) + (d['5to7'] || 0) + (d['2to5'] || 0) + (d['0to2'] || 0);
    var dn = (d['0to2dn'] || 0) + (d['2to5dn'] || 0) + (d['5to7dn'] || 0) +
             (d.lt7dn || 0) + (d.limitDown || 0);
    var upW = up / Math.max(1, up + dn + (d.flat || 0)) * 100;

    var yestHtml = y.ok
      ? '<div class="dg-tape-y ' + (y.avg_pct >= 0 ? 'up' : 'dn') + '" title="' + esc(y.date) +
        ' 涨停股今日表现 · 样本 ' + y.count + ' 只">' +
        '<i>昨涨停今日</i><b>' + pct(y.avg_pct) + '</b>' +
        '<span>胜率 ' + fx(y.win_rate, 0) + '% · 再板 ' + (y.limit_again || 0) + '</span></div>'
      : '<div class="dg-tape-y"><i>昨涨停今日</i><b>—</b><span>等待历史快照</span></div>';

    box.innerHTML =
      '<div class="dg-tape-e ' + (EMOTION_CLS[emo] || '') + '">' +
        '<b>' + esc(emo) + '</b><span>' + esc(STAGE_TIP[emo] || '') + '</span></div>' +
      '<div class="dg-tape-i"><i>涨停</i><b class="up">' + (m.limit_up != null ? m.limit_up : '—') + '</b></div>' +
      '<div class="dg-tape-i"><i>跌停</i><b class="dn">' + (m.limit_down != null ? m.limit_down : '—') + '</b></div>' +
      '<div class="dg-tape-i"><i>炸板率</i><b>' + (m.broken_rate != null ? fx(m.broken_rate, 1) + '%' : '—') + '</b></div>' +
      '<div class="dg-tape-i"><i>最高板</i><b>' + ((S.meta && S.meta.max_board) ||
        ((S.series[0] && S.series[0].max_board) || 0)) + ' 板</b></div>' +
      '<div class="dg-tape-b" title="上涨 ' + up + ' · 下跌 ' + dn + '">' +
        '<div class="dg-tape-b-lab"><i>广度</i><span>涨 ' + up.toFixed(0) + ' / 跌 ' + dn.toFixed(0) + '</span></div>' +
        '<div class="dg-tape-b-track"><i style="width:' + upW.toFixed(1) + '%"></i></div></div>' +
      yestHtml;
  }

  /* 行业热力：点选后筛清单。数据来自东财涨停池 hybk，不是上市板分类。 */
  function paintSectors() {
    var box = $('dg-sectors'); if (!box) return;
    var secs = (S.overview && S.overview.rps) || (S.overview && S.overview.sectors) || [];
    var meta = $('dg-sec-meta');
    if (meta) meta.textContent = S.sector ? '已选 ' + S.sector + ' · 再点取消' : 'RPS5 / RPS20 · 点选筛选';
    if (!secs.length) {
      box.innerHTML = '<p class="dg-empty">暂无行业数据，点「生成今日清单」</p>';
      return;
    }
    box.innerHTML = secs.map(function (s) {
      var on = S.sector === s.name;
      var r5 = s.rps5 != null ? s.rps5 : 0;
      var r20 = s.rps20 != null ? s.rps20 : 0;
      return '<button type="button" class="dg-sec' + (on ? ' on' : '') + '" data-sec="' + esc(s.name) +
        '" title="' + esc(s.name) + ' · RPS5 ' + fx(r5, 0) + ' · RPS20 ' + fx(r20, 0) +
        ' · 5日涨停 ' + (s.lu5 != null ? s.lu5 : s.lu || 0) + '">' +
        '<span class="dg-sec-n">' + esc(s.name) + '</span>' +
        '<span class="dg-rps-track"><i style="width:' + Math.max(4, r5) + '%"></i>' +
        '<i class="slow" style="width:' + Math.max(4, r20) + '%"></i></span>' +
        '<b>' + fx(r5, 0) + '</b><em>' + fx(r20, 0) + '</em></button>';
    }).join('');
  }

  /* 情绪趋势：涨停家数柱状 + 阶段色，样本不足时明说 */
  var TREND_COLOR = { '冰点': '#85B7EB', '启动': '#5DCAA5', '发酵': '#FAC775', '高潮': '#F09595', '退潮': '#B4B2A9' };
  var STAGE_NOTE = {
    '冰点': '涨停稀少、高度被压，轻仓试错，别急着追板。',
    '启动': '首板开始活跃，观察有没有能连续封板的方向。',
    '发酵': '主线逐渐清晰，跟随资金最集中的板块做接力。',
    '高潮': '连板高度和涨停数同时冲顶，只减不加，防止高位接盘。',
    '退潮': '跌停或炸板失控，空仓观望比抄底更重要。'
  };

  function trendFoot(arr, hint) {
    return '<div class="dg-trend-foot"><span>' + esc(arr[0].date) + '</span>' +
      '<span>' + esc(hint) + '</span><span>' + esc(arr[arr.length - 1].date) + '</span></div>';
  }
  function trendMax(arr) {
    return Math.max.apply(null, arr.map(function (d) { return d.limit_up || 0; }).concat([1]));
  }

  /* 视图一：趋势线。连续变化比柱子更容易看出拐点，
     数据点颜色仍是情绪阶段，点任意一点展开当天详情。 */
  function trendLine(arr) {
    var W = 600, H = 110, top = 12, bot = 10;
    var max = trendMax(arr), step = W / Math.max(1, arr.length - 1);
    var pts = arr.map(function (d, i) {
      return { x: i * step, y: top + (H - top - bot) * (1 - (d.limit_up || 0) / max), d: d };
    });
    var path = pts.map(function (p, i) {
      return (i ? 'L' : 'M') + p.x.toFixed(1) + ',' + p.y.toFixed(1);
    }).join(' ');
    var area = path + ' L' + W + ',' + H + ' L0,' + H + ' Z';
    var sel = null;
    pts.forEach(function (p) { if (p.d.date === S.trendDay) sel = p; });
    var dots = pts.map(function (p) {
      var on = p.d.date === S.trendDay;
      return '<circle cx="' + p.x.toFixed(1) + '" cy="' + p.y.toFixed(1) + '" r="' +
        (on ? 4.2 : 2.2) + '" fill="' + (TREND_COLOR[p.d.emotion] || '#888780') +
        '" stroke="#0c1220" stroke-width="1"/>';
    }).join('');
    var hits = pts.map(function (p) {
      return '<rect class="dg-hit" data-day="' + esc(p.d.date) + '" x="' +
        (p.x - step / 2).toFixed(1) + '" y="0" width="' + step.toFixed(1) +
        '" height="' + H + '" fill="transparent"/>';
    }).join('');
    return '<div class="dg-line-wrap"><svg viewBox="0 0 ' + W + ' ' + H +
      '" preserveAspectRatio="none">' +
      '<defs><linearGradient id="dgTrendGrad" x1="0" y1="0" x2="0" y2="1">' +
      '<stop offset="0%" stop-color="#ff6b81" stop-opacity=".30"/>' +
      '<stop offset="100%" stop-color="#ff6b81" stop-opacity="0"/></linearGradient></defs>' +
      '<path d="' + area + '" fill="url(#dgTrendGrad)"/>' +
      '<path d="' + path + '" fill="none" stroke="#ff6b81" stroke-width="2" stroke-linejoin="round"/>' +
      dots +
      (sel ? '<line x1="' + sel.x.toFixed(1) + '" y1="0" x2="' + sel.x.toFixed(1) +
        '" y2="' + H + '" stroke="#7dd3fc" stroke-dasharray="3 3" stroke-width="1"/>' : '') +
      hits + '</svg></div>' + trendFoot(arr, '涨停家数 · 点任意点看详情');
  }

  /* 视图二：情绪带。等宽色格，颜色=阶段、高度=涨停强度，
     一眼看出"哪几天是高潮、连着几天退潮"——柱图表达不了这个。 */
  function trendStrip(arr) {
    var max = trendMax(arr);
    return '<div class="dg-strip">' + arr.map(function (d) {
      var on = S.trendDay === d.date;
      var c = TREND_COLOR[d.emotion] || '#888780';
      return '<button type="button" class="dg-strip-c' + (on ? ' on' : '') +
        '" data-day="' + esc(d.date) + '" style="--sc:' + c +
        '" title="' + esc(d.date) + ' · ' + esc(d.emotion || '') + ' · 涨停 ' + (d.limit_up || 0) + '">' +
        '<span class="dg-strip-bar" style="height:' + Math.max(10, (d.limit_up || 0) / max * 100).toFixed(0) + '%"></span>' +
        '<b>' + (d.limit_up || 0) + '</b><em>' + esc(String(d.date).slice(5)) + '</em></button>';
    }).join('') + '</div>' + trendFoot(arr, '色块=情绪阶段 · 高度=涨停家数 · 点击看详情');
  }

  /* 视图三：柱状（原版），保留作为量纲最直观的对照 */
  function trendBars(arr) {
    var max = trendMax(arr);
    return '<div class="dg-bars">' + arr.map(function (d) {
      var h = Math.round((d.limit_up || 0) / max * 100);
      var on = S.trendDay === d.date;
      return '<div class="dg-bar-wrap' + (on ? ' on' : '') + '"><button type="button" class="dg-bar" ' +
        'data-day="' + esc(d.date) + '" title="' + esc(d.date) + ' · 涨停 ' + (d.limit_up || 0) +
        ' · ' + esc(d.emotion || '') + '" style="height:' + Math.max(4, h) +
        '%;background:' + (TREND_COLOR[d.emotion] || '#888780') + '"></button></div>';
    }).join('') + '</div>' + trendFoot(arr, '涨停家数 · 颜色=情绪阶段 · 点击看详情');
  }

  function trendStages(arr) {
    var cur = (S.meta && S.meta.emotion) || (S.series[0] && S.series[0].emotion) || '';
    return '<div class="dg-stages">' + ['冰点', '启动', '发酵', '高潮', '退潮'].map(function (s) {
      var days = arr.filter(function (d) { return d.emotion === s; });
      var avg = days.length ? Math.round(days.reduce(function (a, d) {
        return a + (d.limit_up || 0); }, 0) / days.length) : 0;
      return '<button type="button" class="dg-st' + (s === cur ? ' on ' + (EMOTION_CLS[s] || '') : '') +
        (S.trendStage === s ? ' sel' : '') + '" data-stage="' + s +
        '" title="近 ' + arr.length + ' 日出现 ' + days.length + ' 天 · 平均涨停 ' + avg + ' 家">' +
        s + '<small>' + esc(STAGE_TIP[s]) + '</small></button>';
    }).join('') + '</div>';
  }

  function paintTrend() {
    var box = $('dg-trend'); if (!box) return;
    document.querySelectorAll('[data-tv]').forEach(function (b) {
      b.classList.toggle('on', b.getAttribute('data-tv') === S.trendView);
    });
    var arr = trendData();
    if (arr.length < 3) {
      box.innerHTML = '<div class="dg-trend-empty"><b>样本累积中 · ' + arr.length + ' / 3 天</b>' +
        '点「生成今日清单」会自动补齐最近 15 个交易日</div>';
      return;
    }
    box.innerHTML = (S.trendView === 'strip' ? trendStrip(arr)
      : S.trendView === 'bar' ? trendBars(arr) : trendLine(arr)) + trendStages(arr);
  }

  function trendData() { return S.series.slice().reverse(); }

  function tdItem(k, v) {
    return '<div><i>' + esc(k) + '</i><b>' + esc(v) + '</b></div>';
  }

  /* 点柱子/数据点/阶段块后，在卡内展开详情——不弹窗，不遮挡清单 */
  function paintTrendDetail() {
    var box = $('dg-trend-detail'); if (!box) return;
    if (S.trendStage) {
      var st = S.trendStage;
      var days = trendData().filter(function (d) { return d.emotion === st; });
      var avgLu = days.length ? Math.round(days.reduce(function (a, d) {
        return a + (d.limit_up || 0); }, 0) / days.length) : 0;
      var avgBoard = days.length ? (days.reduce(function (a, d) {
        return a + (d.max_board || 0); }, 0) / days.length).toFixed(1) : '0';
      box.innerHTML =
        '<div class="dg-td-h"><b>' + esc(st) + '</b><span>近 ' + trendData().length + ' 日回溯</span>' +
        '<button type="button" class="dg-td-x" data-stage="' + esc(st) + '">收起</button></div>' +
        '<div class="dg-td-grid">' + tdItem('出现天数', days.length + ' 天') +
        tdItem('平均涨停', avgLu + ' 家') + tdItem('平均最高板', avgBoard + ' 板') +
        tdItem('操作提示', STAGE_TIP[st] || '') + '</div>' +
        '<p class="dg-td-note">' + esc(STAGE_NOTE[st] || '') + '</p>';
      box.hidden = false;
      return;
    }
    if (!S.trendDay) { box.hidden = true; box.innerHTML = ''; return; }
    var d = S.series.filter(function (x) { return x.date === S.trendDay; })[0];
    if (!d) { box.hidden = true; box.innerHTML = ''; return; }
    var ladder = [];
    if (d.board_ladder) {
      try { ladder = JSON.parse(d.board_ladder) || []; } catch (e) { ladder = []; }
    }
    var ladText = ladder.map(function (x) {
      if (x && x.board != null && x.n) return (Number(x.board) <= 1 ? '首板' : x.board + '板') + '×' + x.n;
      return '';
    }).filter(Boolean).join(' · ');
    box.innerHTML =
      '<div class="dg-td-h"><b>' + esc(d.date) + '</b>' +
      '<span class="dg-td-emo ' + (EMOTION_CLS[d.emotion] || '') + '">' + esc(d.emotion || '—') +
      ' · ' + esc(STAGE_TIP[d.emotion] || '') + '</span>' +
      '<button type="button" class="dg-td-x" data-day="' + esc(d.date) + '">收起</button></div>' +
      '<div class="dg-td-grid">' +
      tdItem('涨停', (d.limit_up != null ? d.limit_up : '—') + ' 家') +
      tdItem('跌停', (d.limit_down != null ? d.limit_down : '—') + ' 家') +
      tdItem('最高连板', (d.max_board || 0) + ' 板') +
      tdItem('炸板率', d.broken_rate != null ? fx(d.broken_rate, 1) + '%' : '—') +
      tdItem('涨跌比', d.up_ratio != null ? fx(d.up_ratio, 1) + '%' : '—') +
      /* 历史回补拿不到成交额，落库是 0；显示 0 亿会被误读成真的零成交 */
      tdItem('两市成交', d.amount > 0 ? fx(d.amount, 0) + ' 亿' : '—') +
      '</div>' +
      (ladText ? '<div class="dg-td-ladder">连板梯队 ' + esc(ladText) + '</div>' : '') +
      '<p class="dg-td-note">' + esc(STAGE_NOTE[d.emotion] || '') + '</p>';
    box.hidden = false;
  }

  /* 连板天梯：横排可点，点某层筛清单 */
  function paintLadderH() {
    var box = $('dg-ladder-h'); if (!box) return;
    var lad = (S.overview && S.overview.ladder) || [];
    if (!lad.length && S.meta && S.meta.ladder) lad = S.meta.ladder;
    if (!lad.length && S.series[0] && S.series[0].board_ladder) {
      try { lad = JSON.parse(S.series[0].board_ladder) || []; } catch (e) { lad = []; }
    }
    lad = (lad || []).filter(function (x) { return (x.n || 0) > 0; });
    if (!lad.length) { box.innerHTML = '<p class="dg-empty">暂无梯队数据</p>'; return; }
    box.innerHTML = lad.map(function (x) {
      var b = Number(x.board) || 0;
      var on = S.board === b;
      return '<button type="button" class="dg-lad' + (b >= 3 ? ' hi' : '') + (on ? ' on' : '') +
        '" data-lad="' + b + '"><span>' + (b <= 1 ? '首板' : b + ' 板') + '</span><b>×' + x.n + '</b></button>';
    }).join('');
  }

  /* 涨停原因按代码查同花顺归因表；查不到显示 —，不编造 */
  function themeOf(code) {
    var r = (S.overview && S.overview.reasons) || {};
    return r[code] || '—';
  }

  function filteredPicks() {
    return S.picks.filter(function (p) {
      if (S.sector && p.ind !== S.sector) return false;
      if (S.board != null && (Number(p.board_num) || 0) !== S.board) return false;
      return true;
    });
  }

  function boardCell(p) {
    var n = Number(p.board_num) || 0;
    var known = !(p.board_known === false || p.board_known === 0);
    if (!n) return '<span class="dg-first">—</span>';
    var zb = Number(p.zbc) || 0;
    var zbTag = zb > 0 ? '<span class="dg-zb" title="今日炸板 ' + zb + ' 次">炸' + zb + '</span>' : '';
    if (!known) {
      return '<span class="dg-board guess" title="东财池不可用，按历史快照推断">' + n + ' 板?</span>' + zbTag;
    }
    if (n >= 3) return '<span class="dg-board hi">' + n + ' 板</span>' + zbTag;
    if (n === 2) return '<span class="dg-board">2 板</span>' + zbTag;
    return '<span class="dg-first">首板</span>' + zbTag;
  }

  function fundCell(p) {
    if (p.fund == null) return '<span class="dg-na">—</span>';
    var r = Number(p.fund_ratio);
    var hasR = isFinite(r) && r > 0;
    return '<span class="dg-fund" title="封单 / 成交额 = ' + (hasR ? r.toFixed(2) : '—') + ' 倍">' +
      fx(p.fund, 2) + '<i>亿</i>' +
      (hasR && r >= 0.5 ? '<span class="dg-ratio">' + fx(r, 1) + '×</span>' : '') + '</span>';
  }

  function paintPicks() {
    var box = $('dg-picks'), meta = $('dg-pick-meta');
    if (!box) return;
    var rows = filteredPicks();
    var filtering = !!(S.sector || S.board != null);
    if (meta) {
      meta.innerHTML = rows.length + ' 只 · 按分数排序' +
        (filtering ? ' <button type="button" id="dg-clear-filter" class="dg-clear">清除筛选</button>' : '');
    }
    if (!rows.length) {
      box.innerHTML = '<p class="dg-empty">' +
        (S.error ? esc(S.error) : (filtering ? '当前筛选没有候选' : '还没有候选，点「生成今日清单」')) + '</p>';
      return;
    }
    function rowHtml(p) {
      var sc = Number(p.score) || 0;
      var cls = sc >= 70 ? 'high' : (sc >= 55 ? 'mid' : 'low');
      var risk = p.flag === 'risk';
      return '<tr' + (risk ? ' class="dg-risk-row"' : '') + '>' +
        '<td><span class="dg-score ' + (risk ? 'low' : cls) + '">' + fx(sc, 0) + '</span></td>' +
        '<td><button type="button" class="dg-name" data-analyze="' + esc(p.code) +
          '" title="打开个股分析 · 评分/资金面/逐笔意图"><b>' + esc(p.name) + '</b><br><span class="dg-code">' +
          esc(p.code) + '</span></button></td>' +
        '<td>' + boardCell(p) + '</td>' +
        '<td>' + fundCell(p) + '</td>' +
        '<td>' + esc(p.ind || '—') + '</td>' +
        '<td class="dg-theme" title="' + esc(themeOf(p.code)) + '">' + esc(themeOf(p.code)) + '</td>' +
        '<td class="dg-up">' + pct(p.pct) + '</td>' +
        '<td class="' + (risk ? 'dg-out' : '') + '">' +
          (p.inflow == null ? '—' : fx(p.inflow, 2) + ' 亿') + '</td>' +
        '<td class="dg-reason">' + esc(p.reason) + '</td>' +
        '<td class="c-act"><span class="dg-acts">' +
          '<button type="button" class="dg-btn mini ghost" data-kline="' + esc(p.code) +
            '" title="不离开本页，快速看 K 线与封板细节">K</button>' +
          '<button class="dg-btn mini" data-code="' + esc(p.code) + '">虚拟买入</button>' +
        '</span></td>' +
        '</tr>';
    }
    var head = '<table class="dg-table"><thead><tr>' +
      '<th class="c-score">评分</th><th class="c-name">名称 / 代码</th>' +
      '<th class="c-board">连板</th><th class="c-fund">封单</th>' +
      '<th class="c-ind">行业</th><th class="c-theme">题材 / 涨停原因</th>' +
      '<th class="c-pct">涨幅<sup title="低价股按分取整，实际涨幅可能略超 10%">?</sup></th>' +
      '<th class="c-inflow">主力资金</th><th>入选理由</th><th class="c-act"></th>' +
      '</tr></thead><tbody>';
    var picks = rows.filter(function (p) { return p.flag !== 'risk'; });
    var risks = rows.filter(function (p) { return p.flag === 'risk'; });
    var RISK_HEAD = 8;
    var risksShown = S.showAllRisk ? risks : risks.slice(0, RISK_HEAD);
    var html = head + picks.map(rowHtml).join('') + '</tbody></table>';
    if (risks.length) {
      html += '<div class="dg-risk-title">涨停但主力净流出 / 炸板严重（' +
        risks.length + ' 只，不建议追）</div><table class="dg-table"><tbody>' +
        risksShown.map(rowHtml).join('') + '</tbody></table>';
      if (risks.length > RISK_HEAD) {
        html += '<div class="dg-risk-more"><button class="dg-btn mini" id="dg-risk-toggle">' +
          (S.showAllRisk ? '收起' : '展开全部 ' + risks.length + ' 只') + '</button></div>';
      }
    }
    box.innerHTML = html +
      '<p class="foot-note">列含义：评分 = 题材、连板高度、封单、资金与位置加权（≥70 高 / 55–70 中 / <55 低）；' +
      '连板 = 已连续涨停天数；封单 = 封板买单金额，后面的 1.5× 表示封单 ÷ 成交额，≥0.5× 才算封得实；' +
      '主力资金 = 当日主力净流入（正为流入）；「涨停但主力净流出 / 炸板严重」一组不建议追。</p>';
  }

  /* ---------------- 我的龙头持仓 ----------------
     只显示 source='dragon' 的仓位，数据来自 paper 模块的全量 S.trades。
     下单时冻结的涨停快照存在 meta 里，这里原样渲染，不随行情改写。 */

  /* 战绩统计：回答「选出的龙头标的到底能不能赚钱」。
     口径参考 vibe-astock 交易日志：笔数 / 胜率 / 平均每笔 / 最好最差 / 净盈亏，
     胜率不算持平，样本少标注，盈亏比用平均盈利÷平均亏损。 */
  function holdStats(rows) {
    var open = [], closed = [], floatPnl = 0, cost = 0, mv = 0;
    rows.forEach(function (t) {
      if (t.status === 'open') {
        var cur = num(t._cur);
        var pnl = (cur - num(t.buyPrice)) * num(t.shares);
        floatPnl += pnl; cost += num(t.buyPrice) * num(t.shares); mv += cur * num(t.shares);
        open.push({ t: t, ret: num(t.buyPrice) > 0 ? (cur / num(t.buyPrice) - 1) * 100 : 0, pnl: pnl });
      } else {
        closed.push({ t: t, ret: num(t.result), pnl: num(t.pnl) });
      }
    });
    var wins = 0, losses = 0, flat = 0, winSum = 0, lossSum = 0, realized = 0, best = null, worst = null;
    closed.forEach(function (x) {
      realized += x.pnl;
      if (x.ret > 0) { wins++; winSum += x.pnl; }
      else if (x.ret < 0) { losses++; lossSum += Math.abs(x.pnl); }
      else flat++;
      if (!best || x.ret > best.ret) best = x;
      if (!worst || x.ret < worst.ret) worst = x;
    });
    var decided = wins + losses;
    var pf = (winSum && lossSum) ? winSum / lossSum : (winSum && !lossSum ? Infinity : null);
    return {
      open: open, closed: closed, floatPnl: floatPnl, realized: realized,
      total: floatPnl + realized, cost: cost, mv: mv,
      winRate: decided ? wins / decided * 100 : null, wins: wins, losses: losses, flat: flat,
      avgWin: wins ? winSum / wins : null, avgLoss: losses ? lossSum / losses : null,
      avgPer: closed.length ? realized / closed.length : null,
      pf: pf, best: best, worst: worst,
      small: decided < 5
    };
  }

  /* 内联 SVG 环形进度（零依赖、不引 CDN）。pct 为 0-100，超过 100 截断显示。 */
  function ring(label, value, sub, tone, ratio) {
    var r = 42, circ = 2 * Math.PI * r;
    var p = Math.max(0, Math.min(100, ratio == null ? 0 : ratio));
    var dash = (circ * p / 100).toFixed(1) + ' ' + circ.toFixed(1);
    var color = tone === 'up' ? '#ff6b81' : tone === 'down' ? '#26c281' : '#5eead4';
    return '<div class="dg-ring"><div class="dg-ring-svg">' +
      '<svg viewBox="0 0 100 100" aria-hidden="true">' +
      '<circle class="dg-ring-bg" cx="50" cy="50" r="' + r + '"></circle>' +
      '<circle class="dg-ring-fg" cx="50" cy="50" r="' + r + '" stroke="' + color +
        '" style="color:' + color + '" stroke-dasharray="' + dash + '" transform="rotate(-90 50 50)"></circle>' +
      '</svg><div class="dg-ring-val" style="color:' + color + '">' + esc(value) + '</div></div>' +
      '<div class="dg-ring-lab">' + esc(label) + '</div>' +
      (sub ? '<div class="dg-ring-sub">' + esc(sub) + '</div>' : '') + '</div>';
  }

  function paintHold() {
    var box = $('dg-hold');
    if (!box) return;
    var rows = [];
    if (window.EB_PAPER && EB_PAPER.holdings) {
      try { rows = EB_PAPER.holdings('dragon'); } catch (e) { rows = []; }
    }
    if (!rows.length) {
      box.innerHTML = '<div class="dg-hold-kpis">' +
        '<div class="dg-kpi"><i>累计净盈亏</i><b>—</b><em>暂无打板记录</em></div>' +
        '<div class="dg-kpi"><i>胜率</i><b>—</b><em>平仓后开始统计</em></div>' +
        '<div class="dg-kpi"><i>盈亏比</i><b>—</b><em>平均盈利 / 平均亏损</em></div>' +
        '<div class="dg-kpi"><i>持仓 / 已平</i><b>0 / 0</b><em>选股账本不在这里</em></div>' +
        '</div>' +
        '<p class="dg-empty">龙头战法账本还是空的。从候选清单点「虚拟买入」，' +
        '下单那一刻的连板、封单、炸板与涨停原因会一起冻结在这里，和选股引擎账本互不干扰。</p>';
      var emptyRead = $('dg-hold-read');
      if (emptyRead) emptyRead.innerHTML = '';
      return;
    }
    var st = holdStats(rows);
    var kpiHtml = '<div class="dg-hold-kpis">' +
      '<div class="dg-kpi ' + (st.total > 0 ? 'up' : st.total < 0 ? 'down' : '') + '"><i>累计净盈亏（账面）</i>' +
      '<b>' + money(st.total) + '</b><em>浮动 ' + money(st.floatPnl) + ' · 已实现 ' + money(st.realized) + '</em></div>' +
      '<div class="dg-kpi"><i>胜率' + (st.small ? ' · 样本少' : '') + '</i>' +
      '<b>' + (st.winRate == null ? '—' : fx(st.winRate, 0) + '%') + '</b>' +
      '<em>' + st.wins + ' 胜 / ' + st.losses + ' 负' + (st.flat ? ' · ' + st.flat + ' 平' : '') + ' · 持平不算胜</em></div>' +
      '<div class="dg-kpi"><i>盈亏比</i>' +
      '<b>' + (st.pf == null ? '—' : (isFinite(st.pf) ? fx(st.pf, 2) + ' : 1' : '∞')) + '</b>' +
      '<em>均盈 ' + (st.avgWin == null ? '—' : money(st.avgWin)) + ' · 均亏 ' + (st.avgLoss == null ? '—' : money(st.avgLoss)) + '</em></div>' +
      '<div class="dg-kpi"><i>持仓 / 已平 · 平均每笔</i>' +
      '<b>' + st.open.length + ' / ' + st.closed.length + '</b>' +
      '<em>平均每笔 ' + (st.avgPer == null ? '—' : money(st.avgPer)) +
        ' · 最佳 ' + (st.best ? pct(st.best.ret) : '—') + ' / 最差 ' + (st.worst ? pct(st.worst.ret) : '—') + '</em></div>' +
      '</div>';
    /* 三个环形图：胜率 / 盈亏分布 / 板位结构。
       板位结构用连板数分档（首板、2板、3板+），一眼看出选出的票在高位还是低位。 */
    var board1 = 0, board2 = 0, board3 = 0;
    rows.forEach(function (t) {
      var b = num(t.meta && (t.meta.board_num != null ? t.meta.board_num : t.meta.board));
      if (b >= 3) board3++; else if (b === 2) board2++; else board1++;
    });
    var decided = st.wins + st.losses;
    var rings = '<div class="dg-rings">' +
      ring('胜率', st.winRate == null ? '—' : fx(st.winRate, 0) + '%',
        st.winRate == null ? '平仓后得知' : st.wins + ' 胜 / ' + decided + ' 笔',
        st.winRate == null ? 'cyan' : st.winRate >= 50 ? 'up' : 'down', st.winRate) +
      ring('盈利占比', decided ? fx(st.wins / decided * 100, 0) + '%' : '—',
        '已平仓 ' + st.closed.length + ' 笔', decided ? (st.wins / decided * 100) : null,
        decided ? (st.wins / decided * 100) : 0) +
      ring('3板+ 占比', rows.length ? fx(board3 / rows.length * 100, 0) + '%' : '—',
        '首板 ' + board1 + ' · 2板 ' + board2 + ' · 3板+ ' + board3,
        'cyan', rows.length ? board3 / rows.length * 100 : 0) +
      '</div>';

    if (window.EB_GUIDE) {
      var G = window.EB_GUIDE;
      var pfTxt = st.pf == null ? '—' : (isFinite(st.pf) ? fx(st.pf, 2) + ' : 1' : '∞');
      var actionV = st.small ? G.pill('mid', '样本不足') : st.total > 0 ? G.pill('yes', '可按纪律继续') : G.pill('no', '暂停，先复盘');
      G.setGuide('dg-hold-read', [
        {
          k: '胜率 <b>' + (st.winRate == null ? '—' : fx(st.winRate, 0) + '%') + '</b> · 盈亏比 <b>' + pfTxt + '</b>',
          m: '胜率 = 盈利平仓笔数 ÷ 已平仓笔数（持平不算胜），样本不足 5 笔时波动很大；盈亏比 = 平均每笔盈利 ÷ 平均每笔亏损，大于 1 才说明赚的比亏的多。',
          v: st.small ? G.pill('wait', '样本少') : G.pill('mid', '历史统计'),
          c: st.wins + ' 胜 / ' + st.losses + ' 负' + (st.flat ? ' / ' + st.flat + ' 平' : '') + '，均盈 ' + (st.avgWin == null ? '—' : money(st.avgWin)) + ' · 均亏 ' + (st.avgLoss == null ? '—' : money(st.avgLoss))
        },
        {
          k: '累计净盈亏 <b>' + money(st.total) + '</b>',
          m: '账面总盈亏 = 持仓浮动盈亏（按最新价） + 已平仓已实现盈亏；只统计龙头战法账本，不含选股引擎账本。',
          v: st.total > 0 ? G.pill('yes', '账面盈利') : st.total < 0 ? G.pill('no', '账面亏损') : G.pill('mid', '打平'),
          c: '浮动 ' + money(st.floatPnl) + ' + 已实现 ' + money(st.realized)
        },
        {
          k: '现在该怎么做',
          m: '打板是短线情绪交易：亏损单不摊平，账户连亏或样本太少时应先停手复盘，而不是加大仓位翻本。',
          v: actionV,
          c: st.small ? '成交样本不足 5 笔，战绩还不能当结论' : (st.total > 0 ? '账面为正，按原有纪律与仓位继续' : '账面为负，先暂停并复盘选股与止损执行')
        }
      ], '龙头战绩每个数字是什么意思 · 现在该不该继续打板');
    }

    function m(t, k) { return t.meta && t.meta[k] != null ? t.meta[k] : null; }
    function cell(t) {
      var open = t.status === 'open';
      var cur = open ? num(t._cur) : num(t.closePrice);
      var ret = open ? (cur / t.buyPrice - 1) * 100 : num(t.result);
      var pnl = open ? (cur - t.buyPrice) * t.shares : num(t.pnl);
      var board = num(m(t, 'board_num'));
      var fund = num(m(t, 'fund'));
      var zbc = m(t, 'zbc');
      var fbt = m(t, 'fbt');
      var reason = m(t, 'reason');
      var cls = open ? (ret > 0 ? 'dg-up' : ret < 0 ? 'dg-down' : '') : 'dg-out';
      return '<tr' + (open ? '' : ' class="dg-hold-closed"') + '>' +
        '<td><b>' + esc(t.name) + '</b><br><span class="dg-code">' + esc(t.code) + '</span></td>' +
        '<td><span class="dg-board' + (board >= 3 ? ' hi' : '') + '">' +
          (board > 0 ? fx(board, 0) + ' 板' : '首板') + '</span></td>' +
        '<td>' + (fund > 0 ? fx(fund, 2) + ' 亿' : '—') + '</td>' +
        '<td>' + (zbc != null ? fx(zbc, 0) + ' 次' : '—') + '</td>' +
        '<td>' + (fbt ? esc(String(fbt).slice(-8)) : '—') + '</td>' +
        '<td class="dg-hold-reason" title="' + esc(reason || '') + '">' + esc(reason || '—') + '</td>' +
        '<td class="num">' + fx(t.buyPrice) + '<br><span class="dg-code">' + esc(t.buyDate || '') + '</span></td>' +
        '<td class="num">' + fx(cur) + '</td>' +
        '<td class="num ' + cls + '"><b>' + pct(ret) + '</b><br><span class="dg-code">' + money(pnl) + '</span></td>' +
        '<td class="num">' + esc(t.hold || '—') + '</td>' +
        '<td class="c-act"><span class="dg-acts">' +
          '<button type="button" class="dg-btn mini ghost" data-hold-act="kline" data-hid="' + t.id +
            '" title="看 K 线">K</button>' +
          (open ? '<button type="button" class="dg-btn mini" data-hold-act="close" data-hid="' + t.id +
            '" title="按最新价平仓">平仓</button>' : '<span class="dg-code">已平</span>') +
          '<button type="button" class="dg-btn mini ghost" data-hold-act="analyze" data-hid="' + t.id +
            '" data-code="' + esc(t.code) + '" title="跳个股分析">分析</button>' +
        '</span></td></tr>';
    }
    var head = '<div class="dg-tablewrap"><table class="dg-table dg-hold-table"><thead><tr>' +
      '<th class="dg-hold-name">标的</th><th>连板</th><th>封单</th><th>炸板</th><th>首封</th>' +
      '<th class="dg-hold-reason">涨停原因（下单时冻结）</th>' +
      '<th class="num">买入</th><th class="num">现价</th><th class="num">盈亏</th><th>纪律</th><th class="c-act"></th>' +
      '</tr></thead><tbody>';
    box.innerHTML = kpiHtml + rings + head + rows.map(cell).join('') + '</tbody></table></div>' +
      '<p class="dg-hold-foot">快照为买入瞬间的涨停数据，平仓后仍原样留存，用于复盘当时为何打板。' +
      '胜率不含持平单、样本少于 5 笔标注「样本少」；盈亏按最新行情估算，口径与「推荐引擎持仓」各自独立。' +
      '这是账面模拟，不是策略回测。</p>';
  }

  /* 点个股 → 直接跳到个股分析页。
     顺序有讲究：先把 hash 换成 #stock=代码，再切视图——app.js 的 show() 会保留
     =参数，个股页的 renderView() 又从 hash 里取代码，于是只发一次请求，
     刷新/登录后也还能回到这只票。
     用 pushState 而不是 replaceState：这样浏览器「后退」能回到龙头战法清单，
     而不是直接退出应用（全站其他位置都是 replaceState，不会积历史）。 */
  function goAnalyze(code) {
    if (!code) return;
    if (window.EB_KLINE) { try { window.EB_KLINE.close(); } catch (e) { /* ignore */ } }
    try { history.pushState(null, '', '#stock=' + code); }
    catch (e) { try { history.replaceState(null, '', '#stock=' + code); } catch (e2) { /* ignore */ } }
    if (window.EB_APP && typeof window.EB_APP.show === 'function') window.EB_APP.show('stock');
    else { var n = document.querySelector('.navi[data-v="stock"]'); if (n) n.click(); }
  }

  function openDetail(p) {
    if (!window.EB_KLINE) { window.alert('K 线模块未加载，请刷新页面'); return; }
    window.EB_KLINE.open({
      code: p.code, name: p.name, days: 300,
      caption: '前复权 · 龙头战法',
      info: [
        { k: '连板', v: (Number(p.board_num) || 0) ? Number(p.board_num) + ' 板' : '首板' },
        { k: '行业', v: p.ind || '—' },
        { k: '封单', v: p.fund != null ? fx(p.fund, 2) + ' 亿' : '—' },
        { k: '封成比', v: p.fund_ratio != null ? fx(p.fund_ratio, 2) + ' ×' : '—' },
        { k: '首封', v: p.fbt || '—' },
        { k: '炸板', v: p.zbc != null ? Number(p.zbc) + ' 次' : '—' },
        { k: '评分', v: fx(p.score, 0) },
        { k: '入选理由', v: p.reason || '—' }
      ]
    });
  }

  function buyOne(p, btn) {
    if (!window.EB_PAPER || typeof EB_PAPER.buy !== 'function') {
      window.alert('持仓模块未加载'); return;
    }
    if (EB_PAPER.findOpen && EB_PAPER.findOpen(p.code, 'dragon')) {
      window.alert('「' + p.name + '」在龙头战法账本里已有持仓（选股账本仍可另开）'); return;
    }
    var price = Number(p.price) || 0;
    if (!(price > 0)) { window.alert('该股无有效价格'); return; }
    /* 打板口径：破板 -5% 走人，+8% 减半、+15% 清；持有 1-2 日不恋战。
       与选股账本的纪律分开算，互不干扰。 */
    var stop = +(price * 0.95).toFixed(2);
    var t1 = +(price * 1.08).toFixed(2);
    var t2 = +(price * 1.15).toFixed(2);
    /* 涨停信息必须在下单那一刻冻结：行情随时变，复盘要看的是当时的板。 */
    var meta = {
      board_num: p.board_num != null ? Number(p.board_num) : p.board,
      fund: p.fund, amount: p.amount, fund_ratio: p.fund_ratio,
      zbc: p.zbc, fbt: p.fbt, reason: p.reason,
      pct: p.pct, turnover: p.turnover, fcap: p.fcap,
      score: p.score, price: price, ind: p.ind
    };
    var pick = {
      code: p.code, name: p.name, ind: p.ind, price: price,
      plan: { pos: 10, buyLow: +(price * 0.99).toFixed(2), buyHigh: +(price * 1.005).toFixed(2),
              stop: stop, t1: t1, t2: t2, hold: '打板 1-2 日' }
    };
    btn.disabled = true; btn.textContent = '买入中…';
    try {
      EB_PAPER.buy(pick, { source: 'dragon', meta: meta, hz: 'S', onDone: paintHold });
      btn.textContent = '已买入';
      setTimeout(function () { btn.disabled = false; btn.textContent = '虚拟买入'; }, 1200);
    } catch (e) {
      btn.disabled = false; btn.textContent = '虚拟买入';
      window.alert('买入失败：' + (e && e.message || e));
    }
  }

  function enter() {
    render();
    if (!S.loaded) load();
  }

  document.addEventListener('eb:view', function (e) {
    if ((!e.detail || e.detail.view !== 'dragon') && window.EB_KLINE) window.EB_KLINE.close();
  });

  window.EB_DRAGON = {
    render: render, enter: enter,
    state: S,
    reset: function () {
      S.loaded = false; S.loading = false;
      S.series = []; S.picks = []; S.meta = null; S.overview = null;
      S.error = null; S.showAllRisk = false; S.sector = null; S.board = null;
      S.trendView = 'line'; S.trendDay = null; S.trendStage = null;
      if (el('dg-tape')) paint();
    },
    reload: function () { S.loaded = false; load(); }
  };
})();
