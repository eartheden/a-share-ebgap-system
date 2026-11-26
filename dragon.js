/* ============================================================
   11 · 龙头战法 · 情绪周期与选股清单  (dragon.js)
   ------------------------------------------------------------
   数据源：东财涨停池 / 炸板池 / 跌停池（连板数、封单额、炸板次数
   都是接口直接给的字段），资金流与流通市值取自腾讯全市场扫描。
   连板数不再靠"连续出现在涨停名单的天数"推断。
   虚拟买入复用 paper.js 的 EB_PAPER.buy()，持仓口径与选股引擎完全一致。
   对外接口：window.EB_DRAGON
   ============================================================ */
(function () {
  'use strict';

  var S = { loaded: false, loading: false, series: [], picks: [], meta: null, error: null, showAllRisk: false };

  function el(id) { return document.getElementById(id); }
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  function fx(v, d) { var n = Number(v); return isFinite(n) ? n.toFixed(d == null ? 2 : d) : '—'; }
  function pct(v) { var n = Number(v); return isFinite(n) ? (n > 0 ? '+' : '') + n.toFixed(2) + '%' : '—'; }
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

  function render() {
    var v = el('v-dragon');
    if (!v) return;
    if (!v.dataset.built) {
      v.innerHTML =
        '<div class="dg-head">' +
        '<div><h1>龙头战法</h1><p class="dg-sub">情绪周期 · 连板梯队 · 封单质量 → 生成选股清单 · 一键虚拟买入</p></div>' +
        '<button class="dg-btn main" id="dg-gen">生成今日清单</button>' +
        '</div>' +
        '<div class="dg-note" id="dg-note">数据来自东财涨停池：<b>连板数、封单额、炸板次数</b>都是接口直接返回的真实字段，不做推断；涨停家数按东财口径（不含 ST 股，所以会比"市场情绪"页略少）。首次生成会自动补齐最近 15 个交易日的历史，之后每天点一次即可。</div>' +
        '<div class="dg-kpis" id="dg-kpis"></div>' +
        '<div class="dg-grid">' +
        '<section class="dg-card"><div class="dg-card-h"><h2>情绪周期</h2><span id="dg-emotion-now"></span></div>' +
        '<div id="dg-emotion" class="dg-emotion"></div>' +
        '<div id="dg-ladder" class="dg-ladder"></div></section>' +
        '<section class="dg-card"><div class="dg-card-h"><h2>情绪趋势</h2><span>近 30 个交易日</span></div>' +
        '<div id="dg-trend" class="dg-trend"></div></section>' +
        '</div>' +
        '<section class="dg-card"><div class="dg-card-h"><h2>候选清单</h2><span id="dg-pick-meta"></span></div>' +
        '<div id="dg-picks" class="dg-picks"></div></section>';
      v.dataset.built = '1';
      $('dg-gen').addEventListener('click', generate);
    }
    paint();
    if (!S.loaded) load();
  }

  function $(id) { return document.getElementById(id); }

  function load() {
    if (S.loading) return;
    S.loading = true;
    Promise.all([
      api('/api/dragon/emotion?days=30'),
      api('/api/dragon/list')
    ]).then(function (res) {
      S.series = (res[0] && res[0].series) || [];
      S.picks = (res[1] && res[1].picks) || [];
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
    /* 首次生成会并发补齐 15 个交易日的历史（约 5–10 秒），把这件事说出来，
       否则用户会以为卡死。之后每天只拉当天，1 秒内完成。 */
    btn.textContent = S.meta ? '生成中…' : '首次生成 · 补齐历史中…';
    api('/api/dragon/snapshot', {}).then(function (res) {
      if (!res || !res.ok) throw new Error((res && res.error) || '生成失败');
      S.meta = res;
      S.picks = res.picks || [];
      return api('/api/dragon/emotion?days=30');
    }).then(function (res) {
      S.series = (res && res.series) || S.series;
      S.loaded = true; S.error = null; paint();
    }).catch(function (e) {
      S.error = e && e.message || '生成失败'; paint();
    }).then(function () {
      btn.disabled = false; btn.textContent = '生成今日清单';
    });
  }

  function paint() {
    var kbox = $('dg-kpis'); if (!kbox) return;
    var m = S.meta || (S.series[0]) || {};
    var emo = m.emotion || '—';
    var brv = Number(m.broken_rate);
    var brCls = !isFinite(brv) || m.broken_rate == null ? ''
      : (brv >= 50 ? 'warn' : (brv < 30 ? 'ok' : ''));
    kbox.innerHTML =
      kpi('当日情绪', emo, EMOTION_CLS[emo] || '') +
      kpi('涨停家数', m.limit_up != null ? m.limit_up : '—') +
      kpi('最高连板', m.max_board != null ? m.max_board + ' 板' : '—') +
      kpi('炸板率', (m.broken_rate != null ? fx(m.broken_rate, 1) + '%' : '—'), brCls) +
      kpi('两市成交', m.amount != null ? fx(m.amount, 0) + ' 亿' : '—');
    var nowTag = $('dg-emotion-now');
    if (nowTag) nowTag.textContent = S.meta ? (S.meta.date + ' 生成')
      : (S.series[0] ? S.series[0].date + ' 存档' : '暂无数据');

    paintEmotion();
    paintLadder();
    paintTrend();
    paintPicks();
  }

  /* 连板梯队：几板有几只，是判断"高度够不够"最直接的形状。
     本次生成的取 S.meta.ladder；进来只看历史时从 series[0].board_ladder 解析，
     这样不用点"生成"也能看到昨天的梯队。 */
  function paintLadder() {
    var box = $('dg-ladder'); if (!box) return;
    var lad = (S.meta && S.meta.ladder) || [];
    if (!lad.length && S.series[0] && S.series[0].board_ladder) {
      try { lad = JSON.parse(S.series[0].board_ladder) || []; } catch (e) { lad = []; }
      /* 老格式存的是连板股明细（含 code），统计成 几板×几只 */
      if (lad.length && lad[0] && lad[0].code) {
        var cnt = {};
        lad.forEach(function (x) { cnt[x.board] = (cnt[x.board] || 0) + 1; });
        lad = Object.keys(cnt).map(function (k) { return { board: +k, n: cnt[k] }; });
        lad.sort(function (a, b) { return b.board - a.board; });
      }
    }
    lad = (lad || []).filter(function (x) { return (x.n || 0) > 0; });
    if (lad.length < 2) { box.innerHTML = ''; return; }
    /* 条长按"最多的那一档"归一。梯队是按板数降序的，第一行往往是最高板
       但只有一两只，拿它当分母会让所有条都撑满，反而看不出梯队形状。 */
    var mx = Math.max.apply(null, lad.map(function (x) { return x.n || 0; }).concat([1]));
    box.innerHTML = '<div class="dg-lad-h">连板梯队 · 几板有几只</div>' + lad.map(function (x) {
      return '<div class="dg-lad-row">' +
        '<span class="dg-lad-k' + (x.board >= 3 ? ' hi' : '') + '">' + x.board + ' 板</span>' +
        '<span class="dg-lad-track"><i class="' + (x.board >= 3 ? 'hi' : '') +
        '" style="width:' + Math.max(3, Math.round(x.n / mx * 100)) + '%"></i></span>' +
        '<span class="dg-lad-n">' + x.n + '</span></div>';
    }).join('');
  }

  function kpi(label, value, cls) {
    return '<div class="dg-kpi ' + (cls || '') + '"><i>' + esc(label) + '</i><b>' + esc(value) + '</b></div>';
  }

  function paintEmotion() {
    var box = $('dg-emotion'); if (!box) return;
    var stages = ['冰点', '启动', '发酵', '高潮', '退潮'];
    var cur = (S.meta && S.meta.emotion) || (S.series[0] && S.series[0].emotion) || '';
    var idx = stages.indexOf(cur);
    box.innerHTML = stages.map(function (s, i) {
      var cls = 'dg-stage ' + (EMOTION_CLS[s] || '');
      if (i === idx) cls += ' on';
      else if (idx >= 0 && i < idx) cls += ' past';
      return '<div class="' + cls + '"><b>' + s + '</b><span>' +
        ['轻仓试错', '首板启动', '跟随主线', '只减不加', '空仓观望'][i] + '</span></div>';
    }).join('');
  }

  /* 样本不足时不画柱状图：一天的数据拉成满屏色块，既丑又传达不了趋势信息。 */
  function paintTrend() {
    var box = $('dg-trend'); if (!box) return;
    var arr = S.series.slice().reverse();
    if (arr.length < 3) {
      box.innerHTML = '<div class="dg-trend-empty"><b>样本累积中 · ' + arr.length + ' / 3 天</b>' +
        '点「生成今日清单」会自动补齐最近 15 个交易日，攒够 3 天开始显示趋势</div>';
      return;
    }
    var color = { '冰点': '#85B7EB', '启动': '#5DCAA5', '发酵': '#FAC775', '高潮': '#F09595', '退潮': '#B4B2A9' };
    var max = Math.max.apply(null, arr.map(function (d) { return d.limit_up || 0; }).concat([1]));
    box.innerHTML = '<div>' +
      '<div class="dg-bars">' + arr.map(function (d) {
        var h = Math.round((d.limit_up || 0) / max * 100);
        return '<div class="dg-bar-wrap" title="' + esc(d.date) + ' · 涨停 ' + (d.limit_up || 0) +
          (d.broken_rate != null ? ' · 炸板率 ' + fx(d.broken_rate, 0) + '%' : '') +
          ' · ' + esc(d.emotion || '') + '"><div class="dg-bar" style="height:' + Math.max(4, h) + '%;background:' +
          (color[d.emotion] || '#888780') + '"></div></div>';
      }).join('') + '</div>' +
      '<div class="dg-trend-foot"><span>' + esc(arr[0].date) +
      '</span><span>涨停家数 · 颜色=情绪阶段</span><span>' + esc(arr[arr.length - 1].date) + '</span></div>' +
      '</div>';
  }

  function paintPicks() {
    var box = $('dg-picks'), meta = $('dg-pick-meta');
    if (!box) return;
    if (!S.picks.length) {
      box.innerHTML = '<p class="dg-empty">' + (S.error ? esc(S.error) : '还没有候选，点「生成今日清单」') + '</p>';
      if (meta) meta.textContent = '';
      return;
    }
    if (meta) meta.textContent = S.picks.length + ' 只 · 按分数排序' +
      (S.meta && S.meta.board_source === 'inferred' ? ' · 连板为推断值' : '') +
      (S.meta && S.meta.backfill && S.meta.backfill.added ? ' · 已补齐 ' + S.meta.backfill.added + ' 天历史' : '') +
      (window.innerWidth < 900 ? ' · 表格可左右滑' : '');

    /* 连板列：东财涨停池的 lbc 字段，真实值。
       只有池子整体抓不到时才退到推断，那时给值加"?"并说明口径——
       不写"未知"，也不假装它就是真实连板数。 */
    function boardCell(p) {
      var n = Number(p.board_num) || 0;
      var known = !(p.board_known === false || p.board_known === 0);
      if (!n) return '<span class="dg-first">—</span>';
      var zb = Number(p.zbc) || 0;
      var zbTag = zb > 0 ? '<span class="dg-zb" title="今日炸板 ' + zb + ' 次">炸' + zb + '</span>' : '';
      if (!known) {
        return '<span class="dg-board guess" title="东财涨停池本次不可用，该值按历史快照推断">' +
          n + ' 板?</span>' + zbTag;
      }
      if (n >= 3) return '<span class="dg-board hi">' + n + ' 板</span>' + zbTag;
      if (n === 2) return '<span class="dg-board">2 板</span>' + zbTag;
      return '<span class="dg-first">首板</span>' + zbTag;
    }

    /* 封单额：判断"封得死不死"最直接的数，接口给的是真实挂单金额。
       封成比（封单/成交额）≥0.5 才算封得实，低于这个数就是"虚板"。 */
    function fundCell(p) {
      if (p.fund == null) return '<span class="dg-na">—</span>';
      var r = Number(p.fund_ratio);
      var hasR = isFinite(r) && r > 0;
      var tip = hasR ? '封单额 / 成交额 = ' + r.toFixed(2) + ' 倍' : '封单额（真实挂单）';
      return '<span class="dg-fund" title="' + tip + '">' + fx(p.fund, 2) + '<i>亿</i>' +
        (hasR && r >= 0.5 ? '<span class="dg-ratio">' + fx(r, 1) + '×</span>' : '') + '</span>';
    }

    function rowHtml(p) {
      var sc = Number(p.score) || 0;
      var cls = sc >= 70 ? 'high' : (sc >= 55 ? 'mid' : 'low');
      var risk = p.flag === 'risk';
      return '<tr' + (risk ? ' class="dg-risk-row"' : '') + '>' +
        '<td><span class="dg-score ' + (risk ? 'low' : cls) + '">' + fx(sc, 0) + '</span></td>' +
        '<td><button type="button" class="dg-stock" data-detail="' + esc(p.code) +
        '" title="查看分时详情与 K 线"><b>' + esc(p.name) + '</b><br><span class="dg-code">' + esc(p.code) + '</span></button></td>' +
        '<td>' + boardCell(p) + '</td>' +
        '<td>' + fundCell(p) + '</td>' +
        '<td class="dg-up">' + pct(p.pct) + '</td>' +
        '<td class="' + (risk ? 'dg-out' : '') + '">' + (p.inflow == null ? '—' : fx(p.inflow, 2) + ' 亿') + '</td>' +
        '<td class="dg-reason">' + esc(p.reason) + '</td>' +
        '<td><button class="dg-btn mini" data-code="' + esc(p.code) + '">虚拟买入</button></td>' +
        '</tr>';
    }
    var head = '<table class="dg-table"><thead><tr>' +
      '<th class="c-score">评分</th><th class="c-name">名称 / 代码</th>' +
      '<th class="c-board">连板</th><th class="c-fund">封单</th>' +
      '<th class="c-pct">涨幅<sup title="低价股按分取整，实际涨幅可能略超 10%">?</sup></th>' +
      '<th class="c-inflow">主力资金</th><th>入选理由</th><th class="c-act"></th>' +
      '</tr></thead><tbody>';
    var picks = S.picks.filter(function (p) { return p.flag !== 'risk'; });
    var risks = S.picks.filter(function (p) { return p.flag === 'risk'; });
    /* 风险票全都要让用户看见（漏掉一只就是漏掉一次亏钱的机会提示），
       但一次摊开二三十行会把优选组挤没了，所以默认折叠前 8 只。 */
    var RISK_HEAD = 8;
    var risksShown = S.showAllRisk ? risks : risks.slice(0, RISK_HEAD);
    var html = head + picks.map(rowHtml).join('') + '</tbody></table>';
    if (risks.length) {
      html += '<div class="dg-risk-title">另：涨停但主力净流出或炸板严重（' +
        risks.length + ' 只，不建议追）</div><table class="dg-table"><tbody>' +
        risksShown.map(rowHtml).join('') + '</tbody></table>';
      if (risks.length > RISK_HEAD) {
        html += '<div class="dg-risk-more"><button class="dg-btn mini" id="dg-risk-toggle">' +
          (S.showAllRisk ? '收起' : '展开全部 ' + risks.length + ' 只') + '</button></div>';
      }
    }
    box.innerHTML = html;

    var tg = $('dg-risk-toggle');
    if (tg) tg.addEventListener('click', function () {
      S.showAllRisk = !S.showAllRisk; paintPicks();
    });

    box.querySelectorAll('[data-code]').forEach(function (b) {
      b.addEventListener('click', function () {
        var p = S.picks.filter(function (x) { return x.code === b.dataset.code; })[0];
        if (p) buyOne(p, b);
      });
    });

    /* 详情委托只绑一次：paintPicks() 会重建 tbody，重复绑定会点一次弹两层 */
    if (!box.dataset.detailBound) {
      box.dataset.detailBound = '1';
      box.addEventListener('click', function (e) {
        var b = e.target.closest('[data-detail]');
        if (!b) return;
        var code = b.getAttribute('data-detail');
        var p = S.picks.filter(function (x) { return x.code === code; })[0];
        if (p) openDetail(p);
      });
    }
  }

  function openDetail(p) {
    if (!window.EB_KLINE) { window.alert('K 线模块未加载，请刷新页面'); return; }
    window.EB_KLINE.open({
      code: p.code, name: p.name, days: 300,
      caption: '前复权 · 龙头战法',
      info: [
        { k: '连板', v: (Number(p.board_num) || 0) ? Number(p.board_num) + ' 板' + (p.board_known === false ? '?' : '') : '首板' },
        { k: '封单', v: p.fund != null ? fx(p.fund, 2) + ' 亿' : '—' },
        { k: '封成比', v: p.fund_ratio != null ? fx(p.fund_ratio, 2) + ' ×' : '—' },
        { k: '涨幅', v: pct(p.pct) },
        { k: '主力', v: p.inflow != null ? fx(p.inflow, 2) + ' 亿' : '—' },
        { k: '炸板', v: p.zbc != null ? Number(p.zbc) + ' 次' : '—' },
        { k: '评分', v: fx(p.score, 0) },
        { k: '入选理由', v: p.reason || '—' }
      ]
    });
  }

  function buyOne(p, btn) {
    if (!window.EB_PAPER || typeof EB_PAPER.buy !== 'function') {
      window.alert('虚拟持仓模块未加载'); return;
    }
    if (EB_PAPER.findOpen && EB_PAPER.findOpen(p.code)) {
      window.alert('「' + p.name + '」已有持仓，不重复开仓'); return;
    }
    var price = Number(p.price) || 0;
    if (!(price > 0)) { window.alert('该股无有效价格'); return; }
    var stop = +(price * 0.95).toFixed(2);
    var t1 = +(price * 1.08).toFixed(2);
    var t2 = +(price * 1.15).toFixed(2);
    var pick = {
      code: p.code, name: p.name, ind: p.ind, price: price,
      plan: { pos: 10, buyLow: +(price * 0.99).toFixed(2), buyHigh: +(price * 1.005).toFixed(2),
              stop: stop, t1: t1, t2: t2, hold: '短线 1-3 日' }
    };
    btn.disabled = true; btn.textContent = '买入中…';
    try {
      EB_PAPER.buy(pick);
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
      S.series = []; S.picks = []; S.meta = null; S.error = null; S.showAllRisk = false;
      if (el('dg-trend')) paint();
    },
    reload: function () { S.loaded = false; load(); }
  };
})();
