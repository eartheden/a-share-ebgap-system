/* ============================================================
   共享 K 线模块  (kline.js)
   ------------------------------------------------------------
   任何模块都可以通过 window.EB_KLINE 引入同一套 K 线视图：
     EB_KLINE.mount(container, opts)  -> 实例句柄
     EB_KLINE.open(opts)              -> 打开带K线的个股详情弹层
     EB_KLINE.close()                 -> 关闭详情弹层
   数据统一走本机 /api/stock/em 代理（东财 K 线，前复权），
   支持日/周/月、MA、VOL、MACD、KDJ、RSI、十字光标、缩放拖拽。
   涨红跌绿，与 A 股习惯一致。
   ============================================================ */
(function () {
  'use strict';

  var CACHE = Object.create(null);           // code|period|days → { at, data }
  var TTL = 60 * 1000;
  var INSTANCES = new WeakMap();
  var modal = null;

  var UP = '#ff4d6d', DOWN = '#00e5a0';
  var INK = '#e8edf7', INK2 = '#8493af', GRID = 'rgba(29,42,65,.65)';
  var MA_COLORS = ['#f5b942', '#5eead4', '#a78bfa', '#7dd3fc'];
  /* klt：0 分时走 trends2；负数 = 秒级柱（腾讯逐笔聚合，东财不支持）；
     正数 1/5/15/30/60 分钟，101/102/103 日/周/月。 */
  var PERIODS = {
    trend: 0,
    sec3: -3, sec6: -6, sec15: -15, sec30: -30,
    min1: 1, min5: 5, min15: 15, min30: 30, min60: 60,
    day: 101, week: 102, month: 103
  };
  var PERIOD_LABEL = {
    trend: '分时',
    sec3: '3秒', sec6: '6秒', sec15: '15秒', sec30: '30秒',
    min1: '1分', min5: '5分', min15: '15分', min30: '30分', min60: '60分',
    day: '日K', week: '周K', month: '月K'
  };
  var PERIOD_GROUPS = [
    ['trend'],
    ['sec3', 'sec6', 'sec15', 'sec30'],
    ['min1', 'min5', 'min15', 'min30', 'min60'],
    ['day', 'week', 'month']
  ];
  var SUB_LABEL = { macd: 'MACD', kdj: 'KDJ', rsi: 'RSI' };
  function isTrend(p) { return p === 'trend'; }
  function isSec(p) { return p.indexOf('sec') === 0; }

  /* 实时刷新：分时最灵敏，分钟线次之，日/周/月只需要盯着"当日那根"变化。
     非交易时段不轮询，免得后台一直请求无效数据。 */
  var REALTIME_MS = {
    trend: 15000,
    sec3: 5000, sec6: 5000, sec15: 10000, sec30: 15000,
    min1: 15000, min5: 30000, min15: 60000,
    min30: 60000, min60: 60000, day: 60000, week: 60000, month: 60000
  };
  function inTradingHours() {
    if (document.visibilityState && document.visibilityState !== 'visible') return false;
    var d = new Date(), w = d.getDay();
    if (w === 0 || w === 6) return false;
    var m = d.getHours() * 60 + d.getMinutes();
    return (m >= 570 && m <= 690) || (m >= 780 && m <= 900); // 09:30-11:30 / 13:00-15:00
  }

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  function num(v) { var n = Number(v); return isFinite(n) ? n : null; }
  function fmt(v, d) { var n = num(v); return n == null ? '—' : n.toFixed(d == null ? 2 : d); }
  function fmtPct(v) { var n = num(v); return n == null ? '—' : (n > 0 ? '+' : '') + n.toFixed(2) + '%'; }
  function fmtVol(v) {
    var n = num(v); if (n == null) return '—';
    if (n >= 1e8) return (n / 1e8).toFixed(2) + ' 亿手';
    if (n >= 1e4) return (n / 1e4).toFixed(2) + ' 万手';
    return n.toFixed(0) + ' 手';
  }
  function fmtAmt(v) {
    var n = num(v); if (n == null) return '—';
    if (n >= 1e12) return (n / 1e12).toFixed(2) + ' 万亿';
    if (n >= 1e8) return (n / 1e8).toFixed(2) + ' 亿';
    if (n >= 1e4) return (n / 1e4).toFixed(2) + ' 万';
    return n.toFixed(0);
  }
  function secidOf(code) {
    var c = String(code == null ? '' : code).replace(/\D/g, '');
    if (!/^\d{6}$/.test(c)) return null;
    if (c.charAt(0) === '6') return '1.' + c;
    if (/^[03]/.test(c)) return '0.' + c;
    return null;
  }

  /* fields2 取到 f61：date,open,close,high,low,volume,amount,amplitude,pct,chg,turnover。
     旧代码只取到 f56，tooltip 里没有换手/涨跌幅，这里补齐。 */
  function parseKlines(lines) {
    if (!Array.isArray(lines)) return [];
    return lines.map(function (line) {
      var a = String(line).split(',');
      return {
        d: a[0], o: +a[1], c: +a[2], h: +a[3], l: +a[4],
        v: +a[5], amt: +a[6], amp: +a[7], pct: +a[8], chg: +a[9], turn: +a[10]
      };
    }).filter(function (x) {
      return x.d && isFinite(x.o) && isFinite(x.c) && isFinite(x.h) && isFinite(x.l);
    });
  }

  /* 秒级柱走腾讯逐笔聚合接口（东财 klt 最小只有 1 分钟）。
     后端缓存 5 秒，所以这里也用 5 秒 TTL，force 时加 nonce 绕过。 */
  function fetchSecBars(code, period, force) {
    var sec = Math.abs(PERIODS[period]) || 3;
    var key = code + '|' + period + '|sec';
    var hit = CACHE[key];
    if (hit && !force && Date.now() - hit.at < 5000) return Promise.resolve(hit.data);
    var u = '/api/stock/ticks?code=' + encodeURIComponent(code) +
      '&sec=' + sec + '&pages=8' + (force ? '&_=' + Date.now() : '');
    return fetch(u, { cache: 'no-store' })
      .then(function (r) {
        return r.json().then(function (j) {
          if (!r.ok) throw new Error((j && j.error) || ('秒级接口 HTTP ' + r.status));
          return j;
        });
      })
      .then(function (j) {
        var bars = (j && j.bars) || [];
        if (!bars.length) throw new Error('逐笔数据为空（非交易时段或该股停牌）');
        var data = bars.map(function (b) {
          return { d: b.t, o: b.o, c: b.c, h: b.h, l: b.l,
                   v: b.v, amt: b.amt, pct: 0, chg: 0, turn: 0,
                   sec: true, n: b.n };
        });
        CACHE[key] = { at: Date.now(), data: data };
        return data;
      }, function (e) {
        if (e && e.name === 'TypeError') throw new Error('秒级接口返回异常，请稍后重试');
        throw e;
      });
  }

  function fetchData(code, period, days, force) {
    if (isSec(period)) return fetchSecBars(code, period, force);
    var sid = secidOf(code);
    if (!sid) return Promise.reject(new Error('暂不支持该代码（仅沪深 A 股 6 位代码）'));
    var klt = PERIODS[period] || PERIODS.day;
    var key = code + '|' + period + '|' + days;
    var hit = CACHE[key];
    if (hit && !force && Date.now() - hit.at < TTL) return Promise.resolve(hit.data);

    var u = 'https://push2his.eastmoney.com/api/qt/stock/kline/get?secid=' + sid +
      '&klt=' + klt + '&fqt=1&beg=19900101&end=20500101&lmt=' + days +
      '&fields1=f1,f2,f3,f4,f5,f6' +
      '&fields2=f51,f52,f53,f54,f55,f56,f57,f58,f59,f60,f61';
    return fetch('/api/stock/em?u=' + encodeURIComponent(u), { cache: 'no-store' })
      .then(function (r) {
        return r.json().then(function (j) {
          if (!r.ok) throw new Error((j && j.error) || ('数据接口 HTTP ' + r.status));
          return j;
        });
      })
      .then(function (j) {
        var data = parseKlines(j && j.data ? j.data.klines : []);
        CACHE[key] = { at: Date.now(), data: data };
        return data;
      }, function (e) {
        if (e && e.name === 'TypeError') throw new Error('行情接口返回异常，请稍后重试');
        throw e;
      });
  }

  /* 分时：东财 trends2，代理层在东财不可达时用腾讯 minute/query 兜底。
     返回 {pre, list:[{t,p,v,amt,avg}], src}，与 K 线的数组结构不同，
     所以渲染也走独立的 buildTrendOption——蜡烛图套在分时上没有意义。 */
  function fetchTrend(code, days, force) {
    var sid = secidOf(code);
    if (!sid) return Promise.reject(new Error('暂不支持该代码（仅沪深 A 股 6 位代码）'));
    var ndays = Math.max(1, Math.min(5, Number(days) || 1));
    var key = code + '|trend|' + ndays;
    var hit = CACHE[key];
    if (hit && !force && Date.now() - hit.at < TTL) return Promise.resolve(hit.data);
    var u = 'https://push2his.eastmoney.com/api/qt/stock/trends2/get?secid=' + sid +
      '&fields1=f1,f2,f3,f4,f5,f6,f7,f8&fields2=f51,f52,f53,f54,f55,f56,f57,f58' +
      '&iscr=0&ndays=' + ndays +
      /* 后端代理按完整 URL 缓存 30 秒，比分时刷新间隔还长；
         nonce 让每次实时拉取都是新 key，否则拿到的是 30 秒前的 old 数据。 */
      (force ? '&_=' + Date.now() : '');
    return fetch('/api/stock/em?u=' + encodeURIComponent(u), { cache: 'no-store' })
      .then(function (r) {
        return r.json().then(function (j) {
          if (!r.ok) throw new Error((j && j.error) || ('分时接口 HTTP ' + r.status));
          return j;
        });
      })
      .then(function (j) {
        var d = (j && j.data) || {};
        var pre = Number(d.preClose || d.prePrice || 0);
        var list = (d.trends || []).map(function (line) {
          var a = String(line).split(',');
          return { t: a[0], p: +a[1], v: +a[2], amt: +a[3], avg: +a[4] };
        }).filter(function (x) { return x.t && isFinite(x.p) && x.p > 0; });
        if (!list.length) throw new Error('分时数据为空（非交易时段或该股停牌）');
        var data = { pre: pre, list: list, src: d.src || '' };
        CACHE[key] = { at: Date.now(), data: data };
        return data;
      }, function (e) {
        if (e && e.name === 'TypeError') throw new Error('分时接口返回异常，请稍后重试');
        throw e;
      });
  }

  /* ---------------- 指标 ---------------- */
  function smaAt(arr, n, i) {
    if (i + 1 < n) return null;
    var s = 0;
    for (var k = i - n + 1; k <= i; k++) s += arr[k];
    return s / n;
  }
  function smaSeries(arr, n) {
    var out = [];
    for (var i = 0; i < arr.length; i++) out.push(smaAt(arr, n, i));
    return out;
  }
  function emaSeries(arr, n) {
    var out = [], k = 2 / (n + 1), prev = 0;
    for (var i = 0; i < arr.length; i++) {
      prev = i === 0 ? arr[i] : arr[i] * k + prev * (1 - k);
      out.push(prev);
    }
    return out;
  }
  function calcMacd(closes) {
    var e12 = emaSeries(closes, 12), e26 = emaSeries(closes, 26);
    var dif = e12.map(function (v, i) { return v - e26[i]; });
    var dea = emaSeries(dif, 9);
    var hist = dif.map(function (v, i) { return 2 * (v - dea[i]); });
    return { dif: dif, dea: dea, hist: hist };
  }
  function calcKdj(bars, n) {
    var K = [], D = [], J = [], pk = 50, pd = 50;
    for (var i = 0; i < bars.length; i++) {
      var start = Math.max(0, i - n + 1), hh = -Infinity, ll = Infinity;
      for (var k = start; k <= i; k++) {
        if (bars[k].h > hh) hh = bars[k].h;
        if (bars[k].l < ll) ll = bars[k].l;
      }
      var rsv = hh > ll ? (bars[i].c - ll) / (hh - ll) * 100 : 50;
      pk = (2 * pk + rsv) / 3;
      pd = (2 * pd + pk) / 3;
      K.push(pk); D.push(pd); J.push(3 * pk - 2 * pd);
    }
    return { k: K, d: D, j: J };
  }
  function calcRsi(closes, n) {
    var out = [];
    if (closes.length < 2) return closes.map(function () { return null; });
    var gains = [], losses = [], i, ch;
    for (i = 1; i < closes.length; i++) {
      ch = closes[i] - closes[i - 1];
      gains.push(Math.max(ch, 0)); losses.push(Math.max(-ch, 0));
    }
    out.push(null);
    if (gains.length < n) return out.concat(gains.map(function () { return null; }));
    var ag = 0, al = 0;
    for (i = 0; i < n; i++) { ag += gains[i]; al += losses[i]; }
    ag /= n; al /= n;
    for (i = 0; i < gains.length; i++) {
      if (i >= n) {
        ag = (ag * (n - 1) + gains[i]) / n;
        al = (al * (n - 1) + losses[i]) / n;
      }
      out.push(al === 0 ? 100 : 100 - 100 / (1 + ag / al));
    }
    return out;
  }

  /* ---------------- 图表配置 ---------------- */
  function buildOption(inst, data) {
    var compact = !!inst.opts.compact;
    var sub = inst.sub;
    var dates = data.map(function (x) { return x.d; });
    var ohlc = data.map(function (x) { return [x.o, x.c, x.l, x.h]; });
    var closes = data.map(function (x) { return x.c; });
    var vols = data.map(function (x) { return x.v; });
    var ma5 = smaSeries(closes, 5), ma10 = smaSeries(closes, 10);
    var ma20 = smaSeries(closes, 20), ma60 = smaSeries(closes, 60);
    var vma5 = smaSeries(vols, 5), vma10 = smaSeries(vols, 10);
    var macd = calcMacd(closes), kdj = calcKdj(data, 9);
    var rsi6 = calcRsi(closes, 6), rsi12 = calcRsi(closes, 12), rsi24 = calcRsi(closes, 24);

    var top = compact ? 20 : 28;
    var mainH = compact ? 176 : 252;
    var volH = compact ? 42 : 56;
    var subH = compact ? 66 : 88;
    var gap = compact ? 20 : 26;
    var g1 = top + mainH + gap, g2 = g1 + volH + gap;
    var sliderH = compact ? 16 : 20;

    var markData = (inst.opts.marks || []).filter(function (m) { return num(m.y) != null; }).map(function (m) {
      return {
        yAxis: num(m.y),
        lineStyle: { color: m.color || '#f5b942', type: 'dashed', width: 1, opacity: .9 },
        label: {
          show: !!m.label,
          formatter: m.label || '',
          position: m.pos || 'insideStartTop',
          color: m.color || '#f5b942', fontSize: 10, distance: 3,
          padding: [2, 4], borderRadius: 3, backgroundColor: 'rgba(7,11,20,.82)'
        }
      };
    });
    var pin = null;
    if (inst.opts.pin && num(inst.opts.pin.y) != null) {
      var pi = -1;
      for (var q = 0; q < data.length; q++) if (data[q].d >= String(inst.opts.pin.date || '')) { pi = q; break; }
      if (pi >= 0) {
        pin = {
          symbol: 'pin', symbolSize: 42, symbolOffset: [0, -4],
          itemStyle: { color: '#f5b942' },
          label: { formatter: inst.opts.pin.label || '买入', color: '#2a1c02', fontSize: 10, fontWeight: 'bold' },
          data: [{ coord: [pi, num(inst.opts.pin.y)], value: inst.opts.pin.label || '买入' }]
        };
      }
    }

    var subSeries;
    if (sub === 'kdj') {
      subSeries = [
        { name: 'K', type: 'line', data: kdj.k, showSymbol: false, lineStyle: { width: 1.2, color: '#f5b942' } },
        { name: 'D', type: 'line', data: kdj.d, showSymbol: false, lineStyle: { width: 1.2, color: '#5eead4' } },
        { name: 'J', type: 'line', data: kdj.j, showSymbol: false, lineStyle: { width: 1.1, color: '#a78bfa' } }
      ];
    } else if (sub === 'rsi') {
      subSeries = [
        { name: 'RSI6', type: 'line', data: rsi6, showSymbol: false, lineStyle: { width: 1.2, color: '#f5b942' } },
        { name: 'RSI12', type: 'line', data: rsi12, showSymbol: false, lineStyle: { width: 1.2, color: '#5eead4' } },
        { name: 'RSI24', type: 'line', data: rsi24, showSymbol: false, lineStyle: { width: 1.2, color: '#a78bfa' } }
      ];
    } else {
      subSeries = [
        {
          name: 'MACD', type: 'bar', xAxisIndex: 2, yAxisIndex: 2,
          data: macd.hist.map(function (v) {
            return { value: v, itemStyle: { color: v >= 0 ? UP : DOWN } };
          })
        },
        { name: 'DIF', type: 'line', data: macd.dif, showSymbol: false, lineStyle: { width: 1.2, color: '#f5b942' } },
        { name: 'DEA', type: 'line', data: macd.dea, showSymbol: false, lineStyle: { width: 1.2, color: '#5eead4' } }
      ];
    }

    var startPct = data.length > 120 ? (data.length - 120) / data.length * 100 : 0;

    return {
      animation: false,
      backgroundColor: 'transparent',
      grid: [
        { left: 8, right: 62, top: top, height: mainH },
        { left: 8, right: 62, top: g1, height: volH },
        { left: 8, right: 62, top: g2, height: subH }
      ],
      axisPointer: {
        link: [{ xAxisIndex: 'all' }],
        lineStyle: { color: 'rgba(125,211,252,.45)', width: 1 }
      },
      legend: {
        top: 0, left: 6, itemWidth: 12, itemHeight: 7,
        textStyle: { color: INK2, fontSize: compact ? 9 : 10 },
        data: ['MA5', 'MA10', 'MA20', 'MA60']
      },
      tooltip: {
        trigger: 'axis',
        axisPointer: { type: 'cross' },
        backgroundColor: 'rgba(10,16,28,.96)', borderColor: '#1d2a41', borderWidth: 1,
        textStyle: { color: INK, fontSize: 11 },
        confine: true,
        formatter: function (ps) {
          if (!ps || !ps.length) return '';
          var i = ps[0].dataIndex, b = data[i];
          if (!b) return '';
          var c = b.c >= b.o ? UP : DOWN;
          var rows = ['<div style="font-weight:600;margin-bottom:4px">' + esc(b.d) + '</div>'];
          rows.push('开 <b style="color:' + c + '">' + fmt(b.o) + '</b>　高 <b style="color:' + c + '">' + fmt(b.h) +
            '</b>　低 <b style="color:' + c + '">' + fmt(b.l) + '</b>　收 <b style="color:' + c + '">' + fmt(b.c) + '</b>');
          rows.push('涨跌 <b style="color:' + c + '">' + fmtPct(b.pct) + '</b>（' + fmt(b.chg) + '）　振幅 ' + fmt(b.amp) + '%');
          rows.push('成交量 ' + fmtVol(b.v) + '　成交额 ' + fmtAmt(b.amt) + '　换手 ' + fmt(b.turn) + '%');
          rows.push('MA5 ' + fmt(ma5[i]) + '　MA10 ' + fmt(ma10[i]) + '　MA20 ' + fmt(ma20[i]) + '　MA60 ' + fmt(ma60[i]));
          if (sub === 'macd') rows.push('DIF ' + fmt(macd.dif[i], 3) + '　DEA ' + fmt(macd.dea[i], 3) + '　MACD ' + fmt(macd.hist[i], 3));
          else if (sub === 'kdj') rows.push('K ' + fmt(kdj.k[i]) + '　D ' + fmt(kdj.d[i]) + '　J ' + fmt(kdj.j[i]));
          else rows.push('RSI6 ' + fmt(rsi6[i]) + '　RSI12 ' + fmt(rsi12[i]) + '　RSI24 ' + fmt(rsi24[i]));
          return rows.join('<br/>');
        }
      },
      xAxis: [
        {
          type: 'category', data: dates, boundaryGap: true,
          axisLine: { lineStyle: { color: '#1d2a41' } }, axisTick: { show: false },
          axisLabel: { show: false }, splitLine: { show: false }
        },
        {
          type: 'category', data: dates, gridIndex: 1, boundaryGap: true,
          axisLine: { lineStyle: { color: '#1d2a41' } }, axisTick: { show: false },
          axisLabel: { show: false }, splitLine: { show: false }
        },
        {
          type: 'category', data: dates, gridIndex: 2, boundaryGap: true,
          axisLine: { lineStyle: { color: '#1d2a41' } }, axisTick: { show: false },
          axisLabel: {
            color: INK2, fontSize: compact ? 9 : 10,
            formatter: function (v) { return isSec(inst.period) ? String(v).slice(0, 5) : v; }
          }, splitLine: { show: false }
        }
      ],
      yAxis: [
        {
          scale: true, position: 'right', splitNumber: compact ? 4 : 5,
          axisLine: { show: false }, axisTick: { show: false },
          splitLine: { lineStyle: { color: GRID } },
          axisLabel: { color: INK2, fontSize: compact ? 9 : 10 }
        },
        {
          scale: true, gridIndex: 1, position: 'right', splitNumber: 2,
          axisLine: { show: false }, axisTick: { show: false }, splitLine: { show: false },
          axisLabel: { color: INK2, fontSize: 9, formatter: function (v) { return v >= 1e4 ? (v / 1e4).toFixed(0) + '万' : v; } }
        },
        {
          scale: true, gridIndex: 2, position: 'right', splitNumber: 2,
          axisLine: { show: false }, axisTick: { show: false }, splitLine: { lineStyle: { color: GRID } },
          axisLabel: { color: INK2, fontSize: 9 }
        }
      ],
      dataZoom: [
        { type: 'inside', xAxisIndex: [0, 1, 2], start: startPct, end: 100, zoomOnMouseWheel: true, moveOnMouseMove: true },
        {
          type: 'slider', xAxisIndex: [0, 1, 2], start: startPct, end: 100,
          bottom: 3, height: sliderH, borderColor: '#1d2a41',
          fillerColor: 'rgba(56,189,248,.12)', handleStyle: { color: '#7dd3fc' },
          dataBackground: { lineStyle: { color: '#41557a' }, areaStyle: { color: 'rgba(65,85,122,.35)' } },
          textStyle: { color: INK2, fontSize: 9 }
        }
      ],
      series: [
        {
          name: 'K线', type: 'candlestick', data: ohlc,
          itemStyle: { color: UP, color0: DOWN, borderColor: UP, borderColor0: DOWN },
          markLine: markData.length ? { symbol: ['none', 'none'], silent: true, data: markData } : undefined,
          markPoint: pin || undefined
        },
        { name: 'MA5', type: 'line', data: ma5, showSymbol: false, smooth: true, lineStyle: { width: 1.2, color: MA_COLORS[0] } },
        { name: 'MA10', type: 'line', data: ma10, showSymbol: false, smooth: true, lineStyle: { width: 1.2, color: MA_COLORS[1] } },
        { name: 'MA20', type: 'line', data: ma20, showSymbol: false, smooth: true, lineStyle: { width: 1.2, color: MA_COLORS[2] } },
        { name: 'MA60', type: 'line', data: ma60, showSymbol: false, smooth: true, lineStyle: { width: 1.2, color: MA_COLORS[3] } },
        {
          name: '成交量', type: 'bar', xAxisIndex: 1, yAxisIndex: 1, data: vols,
          itemStyle: {
            color: function (p) {
              var bar = ohlc[p.dataIndex];
              return bar && bar[1] >= bar[0] ? 'rgba(255,77,109,.5)' : 'rgba(0,229,160,.5)';
            }
          }
        },
        { name: 'VOL5', type: 'line', xAxisIndex: 1, yAxisIndex: 1, data: vma5, showSymbol: false, lineStyle: { width: 1, color: MA_COLORS[0] } },
        { name: 'VOL10', type: 'line', xAxisIndex: 1, yAxisIndex: 1, data: vma10, showSymbol: false, lineStyle: { width: 1, color: MA_COLORS[1] } }
      ].concat(subSeries.map(function (s) {
        s.xAxisIndex = s.xAxisIndex == null ? 2 : s.xAxisIndex;
        s.yAxisIndex = s.yAxisIndex == null ? 2 : s.yAxisIndex;
        return s;
      }))
    };
  }

  /* ---------------- 分时图配置 ----------------
     分时不是蜡烛：一条价线 + 一条均价线 + 昨收虚线 + 每分钟增量成交量。
     y 轴以昨收为中心对称，涨跌的视觉幅度才公平（东财/同花顺都是这个口径）。 */
  function buildTrendOption(inst, payload) {
    var compact = !!inst.opts.compact;
    var list = payload.list || [];
    var pre = Number(payload.pre) || list[0].p;
    var times = list.map(function (x) { return String(x.t).slice(-5); });
    var prices = list.map(function (x) { return x.p; });
    var avgs = list.map(function (x) { return isFinite(x.avg) && x.avg > 0 ? x.avg : x.p; });
    /* 腾讯给的是累计成交量，柱图要用相邻差分才是"每分钟成交" */
    var vols = list.map(function (x, i) {
      var cur = isFinite(x.v) ? x.v : 0;
      var prev = i > 0 && isFinite(list[i - 1].v) ? list[i - 1].v : 0;
      return Math.max(0, cur - prev);
    });

    var hi = Math.max.apply(null, prices.concat(avgs, [pre]));
    var lo = Math.min.apply(null, prices.concat(avgs, [pre]));
    var dev = Math.max(hi - pre, pre - lo, pre * 0.01) * 1.12;
    var top = compact ? 20 : 28;
    var mainH = compact ? 176 : 252;
    var volH = compact ? 42 : 56;
    var gap = compact ? 20 : 26;
    var last = prices[prices.length - 1];
    var chg = pre ? (last / pre - 1) * 100 : 0;

    return {
      animation: false,
      backgroundColor: 'transparent',
      grid: [
        { left: 50, right: 20, top: top, height: mainH },
        { left: 50, right: 20, top: top + mainH + gap, height: volH }
      ],
      axisPointer: { link: [{ xAxisIndex: 'all' }], label: { backgroundColor: '#1d2a41' } },
      tooltip: {
        trigger: 'axis', axisPointer: { type: 'cross' },
        backgroundColor: 'rgba(9,14,25,.96)', borderColor: '#23324e',
        textStyle: { color: INK, fontSize: 11 },
        formatter: function (ps) {
          if (!ps || !ps.length) return '';
          var x = list[ps[0].dataIndex];
          if (!x) return '';
          var pv = pre ? (x.p / pre - 1) * 100 : 0;
          var col = pv >= 0 ? UP : DOWN;
          function row(k, v, c) {
            return '<div style="display:flex;justify-content:space-between;gap:16px">' +
              '<span style="color:#8493af">' + k + '</span><b style="color:' + (c || INK) + '">' + v + '</b></div>';
          }
          return '<div style="font-size:11px;line-height:1.7">' +
            '<div style="color:#7dd3fc;margin-bottom:2px">' + esc(x.t) + '</div>' +
            row('价格', fmt(x.p, 2), col) +
            row('涨跌', fmtPct(pv), col) +
            row('均价', isFinite(x.avg) && x.avg > 0 ? fmt(x.avg, 2) : '—', '#f5b942') +
            row('累计成交', fmtVol(x.v)) +
            '</div>';
        }
      },
      xAxis: [
        {
          type: 'category', gridIndex: 0, data: times, boundaryGap: false,
          axisLine: { lineStyle: { color: '#23324e' } },
          axisTick: { show: false }, axisLabel: { show: false }
        },
        {
          type: 'category', gridIndex: 1, data: times, boundaryGap: false,
          axisLine: { lineStyle: { color: '#23324e' } },
          axisTick: { show: false },
          axisLabel: { color: '#6b7b98', fontSize: 10,
                       interval: Math.max(1, Math.floor(times.length / 6)) }
        }
      ],
      yAxis: [
        {
          scale: true, min: pre - dev, max: pre + dev, gridIndex: 0, splitNumber: 4,
          splitLine: { lineStyle: { color: GRID, type: 'dashed' } },
          axisLine: { show: false }, axisTick: { show: false },
          axisLabel: {
            color: '#6b7b98', fontSize: 10,
            formatter: function (v) {
              var p = pre ? (v / pre - 1) * 100 : 0;
              return (p > 0 ? '+' : '') + p.toFixed(1) + '%';
            }
          }
        },
        {
          scale: true, gridIndex: 1, splitNumber: 2,
          splitLine: { show: false }, axisLine: { show: false }, axisTick: { show: false },
          axisLabel: { color: '#6b7b98', fontSize: 10,
                       formatter: function (v) { return fmtVol(v); } }
        }
      ],
      series: [
        {
          name: '价格', type: 'line', data: prices, showSymbol: false,
          lineStyle: { width: 1.5, color: '#7dd3fc' },
          areaStyle: {
            color: {
              type: 'linear', x: 0, y: 0, x2: 0, y2: 1,
              colorStops: [
                { offset: 0, color: 'rgba(125,211,252,.20)' },
                { offset: 1, color: 'rgba(125,211,252,.01)' }
              ]
            }
          },
          markLine: {
            silent: true, symbol: 'none',
            lineStyle: { color: '#8493af', type: 'dashed', width: 1, opacity: .8 },
            label: { show: true, position: 'insideEndTop',
                     formatter: '昨收 ' + fmt(pre, 2), color: '#8493af', fontSize: 10 },
            data: [{ yAxis: pre }]
          }
        },
        {
          name: '均价', type: 'line', data: avgs, showSymbol: false,
          lineStyle: { width: 1, color: '#f5b942', opacity: .9 }
        },
        {
          name: '成交量', type: 'bar', xAxisIndex: 1, yAxisIndex: 1, data: vols,
          itemStyle: {
            color: function (p) {
              var cur = prices[p.dataIndex];
              var prev = p.dataIndex > 0 ? prices[p.dataIndex - 1] : pre;
              return (cur >= prev ? 'rgba(255,77,109,.5)' : 'rgba(0,229,160,.5)');
            }
          }
        }
      ],
      graphic: [{
        type: 'text', right: 22, top: top - 14,
        style: {
          text: fmt(last, 2) + '  ' + fmtPct(chg),
          fill: chg >= 0 ? UP : DOWN, font: '600 12px sans-serif'
        }
      }]
    };
  }

  /* ---------------- 实例 ---------------- */
  function mount(container, opts) {
    if (!container) throw new Error('K线容器不存在');
    var previous = INSTANCES.get(container);
    if (previous) previous.dispose();

    var options = opts == null ? Object.create(null) : opts;
    var inst = {
      container: container, opts: options,
      period: options.period || 'day', sub: options.sub || 'macd',
      data: Array.isArray(options.data) ? options.data : [],
      token: 0, chart: null, chartDom: null, disposed: false, retry: 0,
      live: options.live !== false, timer: null, lastAt: 0
    };

    /* 宿主元素在旧代码里普遍写死高度（.sa-kline 300px / .pp-chart-lg 320px），
       共享模块是多副图，必须让高度由模块内容决定，否则副图和缩放条会被裁掉。 */
    container.style.height = 'auto';
    container.classList.add('kl-host');
    container.innerHTML =
      '<div class="kl-wrap' + (options.compact ? ' kl-compact' : '') + '">' +
        '<div class="kl-toolbar">' +
          PERIOD_GROUPS.map(function (grp) {
            return '<div class="kl-group kl-periods">' + grp.map(function (p) {
              return '<button type="button" data-kl-p="' + p + '"' +
                (p === inst.period ? ' class="on"' : '') + '>' +
                PERIOD_LABEL[p] + '</button>';
            }).join('') + '</div>';
          }).join('') +
          '<div class="kl-group kl-subs"' + (isTrend(inst.period) ? ' hidden' : '') + '>' +
            Object.keys(SUB_LABEL).map(function (s) {
              return '<button type="button" data-kl-s="' + s + '"' + (s === inst.sub ? ' class="on"' : '') + '>' + SUB_LABEL[s] + '</button>';
            }).join('') +
          '</div>' +
          '<div class="kl-group kl-live">' +
            '<button type="button" data-kl-live>实时</button>' +
            '<button type="button" data-kl-refresh>刷新</button>' +
          '</div>' +
          '<span class="kl-updated"></span>' +
          '<span class="kl-caption">' + esc(options.caption || '前复权 · 日K') + '</span>' +
        '</div>' +
        '<div class="kl-chart"></div>' +
        '<div class="kl-state" hidden></div>' +
      '</div>';
    inst.chartDom = container.querySelector('.kl-chart');
    inst.stateDom = container.querySelector('.kl-state');
    inst.captionDom = container.querySelector('.kl-caption');
    inst.subsDom = container.querySelector('.kl-subs');
    inst.liveDom = container.querySelector('[data-kl-live]');
    inst.updatedDom = container.querySelector('.kl-updated');
    inst.wrap = container.querySelector('.kl-wrap');

    inst.onClick = function (e) {
      var pb = e.target.closest('[data-kl-p]');
      if (pb) { inst.setPeriod(pb.getAttribute('data-kl-p')); return; }
      var sb = e.target.closest('[data-kl-s]');
      if (sb) { inst.setSub(sb.getAttribute('data-kl-s')); return; }
      var lv = e.target.closest('[data-kl-live]');
      if (lv) { inst.live = !inst.live; schedule(); updateLiveState(); return; }
      var rf = e.target.closest('[data-kl-refresh]');
      if (rf) { load(); return; }
      var rb = e.target.closest('[data-kl-retry]');
      if (rb) { inst.load(); }
    };
    inst.wrap.addEventListener('click', inst.onClick);

    function showState(text, busy) {
      if (!inst.stateDom) return;
      inst.stateDom.hidden = false;
      inst.stateDom.innerHTML = '<span class="' + (busy ? 'kl-spin' : 'kl-state-icon') + '"></span>' +
        '<span>' + esc(text) + '</span>' +
        (busy ? '' : '<button type="button" data-kl-retry>重试</button>');
    }
    function hideState() {
      if (inst.stateDom) { inst.stateDom.hidden = true; inst.stateDom.innerHTML = ''; }
    }
    function ensureChart() {
      if (inst.disposed || !inst.chartDom) return false;
      if (!inst.chartDom.clientWidth) {
        if (inst.retry++ < 40) setTimeout(ensureChart, 60);
        return false;
      }
      if (!inst.chart && window.echarts) {
        inst.chart = echarts.init(inst.chartDom, null, { renderer: 'canvas' });
      }
      return !!inst.chart;
    }
    function captionOf() {
      if (isTrend(inst.period)) {
        return '分时' + (inst.data && inst.data.pre ? ' · 昨收 ' + fmt(inst.data.pre, 2) : '') +
          (inst.data && inst.data.src === 'tencent' ? ' · 腾讯源' : '');
      }
      if (isSec(inst.period)) {
        return '腾讯逐笔 · ' + PERIOD_LABEL[inst.period] + '柱 · 近 ' +
          ((inst.data && inst.data.length) || 0) + ' 根 · 非 Level-2';
      }
      return '前复权 · ' + PERIOD_LABEL[inst.period] +
        ' · 近 ' + ((inst.data && inst.data.length) || 0) + ' 根';
    }
    function render() {
      if (inst.disposed) return;
      if (inst.wrap) inst.wrap.classList.toggle('kl-trend', isTrend(inst.period));
      var empty = isTrend(inst.period)
        ? (!inst.data || !inst.data.list || !inst.data.list.length)
        : (!inst.data || !inst.data.length);
      if (empty) {
        showState(isTrend(inst.period) ? '暂无分时数据（非交易时段或该股停牌）'
                                       : '暂无 K 线数据（该股可能停牌或已退市）', false);
        return;
      }
      if (!ensureChart()) return;
      hideState();
      if (inst.captionDom) inst.captionDom.textContent = captionOf();
      inst.chart.setOption(isTrend(inst.period)
        ? buildTrendOption(inst, inst.data) : buildOption(inst, inst.data), true);
      requestAnimationFrame(function () { if (inst.chart) inst.chart.resize(); });
    }
    function load() {
      var my = ++inst.token;
      inst.data = [];
      var trend = isTrend(inst.period);
      showState(trend ? '正在加载分时…' : '正在加载 K 线…', true);
      var task = trend ? fetchTrend(options.code, options.days)
                       : fetchData(options.code, inst.period, options.days || 300);
      task.then(function (data) {
        if (inst.disposed || my !== inst.token) return;
        inst.data = data;
        inst.lastAt = Date.now();
        render();
        updateLiveState();
        if (typeof options.onLoad === 'function') options.onLoad(data);
      }).catch(function (e) {
        if (inst.disposed || my !== inst.token) return;
        showState((trend ? '分时' : 'K 线') + '加载失败：' +
                  ((e && e.message) || '未知错误'), false);
        if (typeof options.onError === 'function') options.onError(e);
      });
    }

    function updateLiveState() {
      if (inst.liveDom) {
        var on = inst.live && inTradingHours();
        inst.liveDom.classList.toggle('on', on);
        inst.liveDom.textContent = on ? '实时中' : '实时';
        inst.liveDom.title = !inst.live ? '点击开启盘中自动刷新'
          : (on ? '盘中自动刷新中 · 点击关闭' : '非交易时段自动暂停 · 点击关闭');
      }
      if (inst.updatedDom) {
        inst.updatedDom.textContent = inst.lastAt
          ? '更新 ' + new Date(inst.lastAt).toTimeString().slice(0, 8) : '';
      }
    }
    /* 静默刷新：不显示 loading、不清空当前图。拉取失败就保留上一帧，
       下一轮再试——盘中因为一次网络抖动把图清空是最烦人的。 */
    function silentRefresh() {
      if (inst.disposed) return;
      var task = isTrend(inst.period)
        ? fetchTrend(options.code, options.days, true)
        : fetchData(options.code, inst.period, options.days || 300, true);
      task.then(function (data) {
        if (inst.disposed || !data) return;
        inst.data = data;
        inst.lastAt = Date.now();
        render();
        updateLiveState();
      }).catch(function () { /* 保留上一帧，等下一轮 */ });
    }
    function schedule() {
      if (inst.timer) { clearInterval(inst.timer); inst.timer = null; }
      updateLiveState();
      if (!inst.live || inst.disposed) return;
      inst.timer = setInterval(function () {
        if (inst.disposed) { clearInterval(inst.timer); inst.timer = null; return; }
        updateLiveState();
        if (inTradingHours()) silentRefresh();
      }, REALTIME_MS[inst.period] || 30000);
    }

    inst.render = render;
    inst.load = load;
    inst.setData = function (data) { inst.data = Array.isArray(data) ? data : []; inst.token++; render(); };
    inst.setMarks = function (marks) {
      options.marks = Array.isArray(marks) ? marks : [];
      if (inst.chart) render();
    };
    inst.setPeriod = function (p) {
      /* trend 的 klt 是 0，不能用 !PERIODS[p] 判空 */
      if (!(p in PERIODS) || p === inst.period) return;
      inst.period = p;
      inst.wrap.querySelectorAll('[data-kl-p]').forEach(function (b) {
        b.classList.toggle('on', b.getAttribute('data-kl-p') === p);
      });
      /* 分时没有 MA/MACD/KDJ/RSI 的概念，藏掉副指标组避免误导 */
      if (inst.subsDom) inst.subsDom.hidden = isTrend(p);
      if (inst.captionDom) inst.captionDom.textContent = '前复权 · ' + PERIOD_LABEL[p];
      schedule();   // 不同周期刷新间隔不同
      load();
    };
    inst.setSub = function (s) {
      if (!SUB_LABEL[s] || s === inst.sub) return;
      inst.sub = s;
      inst.wrap.querySelectorAll('[data-kl-s]').forEach(function (b) {
        b.classList.toggle('on', b.getAttribute('data-kl-s') === s);
      });
      render();
    };
    inst.resize = function () { if (inst.chart) { try { inst.chart.resize(); } catch (e) { /* ignore */ } } };
    inst.dispose = function () {
      if (inst.disposed) return;
      inst.disposed = true;
      inst.token++;
      if (inst.timer) { clearInterval(inst.timer); inst.timer = null; }
      if (inst.chart) { try { inst.chart.dispose(); } catch (e) { /* ignore */ } inst.chart = null; }
      if (inst.wrap && inst.onClick) inst.wrap.removeEventListener('click', inst.onClick);
      if (INSTANCES.get(container) === inst) INSTANCES.delete(container);
    };

    INSTANCES.set(container, inst);
    schedule();
    if (inst.data.length) render(); else load();
    return inst;
  }

  /* ---------------- 详情弹层 ---------------- */
  function modalInfo(rows) {
    if (!Array.isArray(rows)) return '';
    return rows.map(function (r) {
      if (!r || r.v == null || r.v === '') return '';
      return '<span><i>' + esc(r.k) + '</i><b>' + esc(r.v) + '</b></span>';
    }).join('');
  }
  function open(opts) {
    close();
    var o = opts == null ? Object.create(null) : opts;
    var prevOverflow = document.body.style.overflow;
    var root = document.createElement('div');
    root.className = 'kl-modal';
    root.innerHTML =
      '<div class="kl-modal-mask" data-kl-close></div>' +
      '<div class="kl-modal-panel" role="dialog" aria-modal="true">' +
        '<div class="kl-modal-head">' +
          '<div><b>' + esc(o.name || '个股详情') + '</b><span>' + esc(o.code || '') + '</span></div>' +
          '<button type="button" data-kl-close aria-label="关闭">×</button>' +
        '</div>' +
        (o.info ? '<div class="kl-modal-info">' + modalInfo(o.info) + '</div>' : '') +
        '<div class="kl-modal-chart"></div>' +
      '</div>';
    document.body.appendChild(root);
    function onClick(e) { if (e.target.closest('[data-kl-close]')) close(); }
    function onKey(e) { if (e.key === 'Escape') close(); }
    root.addEventListener('click', onClick);
    document.addEventListener('keydown', onKey);
    document.body.style.overflow = 'hidden';
    var handle = mount(root.querySelector('.kl-modal-chart'), o);
    modal = { root: root, handle: handle, onClick: onClick, onKey: onKey, prevOverflow: prevOverflow };
    return handle;
  }
  function close() {
    if (!modal) return;
    modal.handle.dispose();
    modal.root.removeEventListener('click', modal.onClick);
    document.removeEventListener('keydown', modal.onKey);
    modal.root.remove();
    document.body.style.overflow = modal.prevOverflow || '';
    modal = null;
  }

  window.EB_KLINE = { mount: mount, open: open, close: close, modalInfo: modalInfo };
})();
