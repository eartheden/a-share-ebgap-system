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

  /* 分时：改用腾讯逐笔驱动，约 3 秒一个点（东财 trends2 只有 1 分钟）。
     返回 {pre, list:[{t,p,v,amt,avg,side}], src, n}，结构与 K 线数组不同，
     渲染走独立的 buildTrendOption——蜡烛图套在分时上没有意义。 */
  function fetchTrend(code, days, force) {
    var key = code + '|trend|sec';
    var hit = CACHE[key];
    if (hit && !force && Date.now() - hit.at < 30000) return Promise.resolve(hit.data);
    var u = '/api/stock/timeline?code=' + encodeURIComponent(code) +
      (force ? '&_=' + Date.now() : '');
    return fetch(u, { cache: 'no-store' })
      .then(function (r) {
        return r.json().then(function (j) {
          if (!r.ok) throw new Error((j && j.error) || ('分时接口 HTTP ' + r.status));
          return j;
        });
      })
      .then(function (j) {
        var list = (j && j.points || []).map(function (p) {
          return { t: p.t, p: p.p, v: p.v, amt: p.a, avg: p.avg, side: p.side };
        }).filter(function (x) { return x.t && isFinite(x.p) && x.p > 0; });
        if (!list.length) throw new Error('逐笔分时为空（非交易时段或该股停牌）');
        var data = { pre: Number(j.pre) || 0, list: list, src: j.src || 'tencent', n: j.n };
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
   口径对齐同花顺/雪球，而不是「把逐笔点摊在坐标里」：
   · 横轴固定一整天 240 分钟（11:30 与 13:00 相邻，午休不占宽度），没走完的部分留白
   · 左轴价格、右轴涨跌幅，两轴共用一组刻度线，昨收正好落在中间那条上
   · 分时线 + 均价线 + 昨收虚线 + 每分钟一根量柱（红涨绿跌）
   · 顶部一行随光标联动：时间/价格/均价/涨跌幅/开/高/低/累计量/累计额 */
  var TREND_SLOTS = 240;        // 09:30-11:30 + 13:00-15:00，共 240 分钟
  var TREND_TICK = 60;          // 每 60 分钟一根竖线：10:30 / 11:30·13:00 / 14:00
  var TREND_LEFT = 56, TREND_RIGHT = 64;

  /* 时刻 → 全天连续分钟（0 = 09:30，120 = 11:30 与 13:00，240 = 15:00）。
     集合竞价并入 0 点，午休直接跳过——这样横轴宽度恒定，盘中不会越走越挤。 */
  function trendMinute(t) {
    var s = String(t == null ? '' : t);
    var hh = parseInt(s.slice(0, 2), 10);
    var mm = parseInt(s.slice(3, 5), 10);
    var ss = parseInt(s.slice(6, 8), 10);
    if (!isFinite(hh) || !isFinite(mm)) return 0;
    if (!isFinite(ss)) ss = 0;
    var abs = hh * 60 + mm;
    if (abs <= 570) return 0;                                     // 09:25 / 09:30
    if (abs < 780) return Math.min(120, abs - 570 + ss / 60);     // 09:30–11:30
    return Math.min(TREND_SLOTS, 120 + (abs - 780) + ss / 60);    // 13:00–15:00
  }
  function trendClock(v) {
    var m = Math.max(0, Math.min(TREND_SLOTS, Math.round(v)));
    if (m <= 120) {
      var a = 570 + m;
      return ('0' + (a / 60 | 0)).slice(-2) + ':' + ('0' + a % 60).slice(-2);
    }
    var b = 780 + (m - 120);
    return ('0' + (b / 60 | 0)).slice(-2) + ':' + ('0' + b % 60).slice(-2);
  }
  /* 刻度取「好看的数」：1/1.25/1.5/2/2.5/3/4/5/6/8 × 10^n。
     阶梯足够密，y 轴不会为了凑整被拉宽到两倍，也不会出现 +1.2% 与 +1.3% 挤在一起 */
  function niceStep(raw) {
    if (!(raw > 0)) return 0.01;
    var exp = Math.floor(Math.log(raw) / Math.LN10);
    var base = Math.pow(10, exp), f = raw / base;
    var LAD = [1, 1.25, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10];
    for (var i = 0; i < LAD.length; i++) {
      if (f <= LAD[i] + 1e-9) return LAD[i] * base;
    }
    return 10 * base;
  }
  /* 涨跌停带（科创/创业 20%，北交所 30%），y 轴不越过它 */
  function trendCap(pre, code) {
    var c = String(code || '');
    var rate = /^(30|68)/.test(c) ? 0.2 : (/^[48]/.test(c) ? 0.3 : 0.1);
    return pre * (rate + 0.004);
  }
  /* 光标位置 → 最近的一个逐笔点 */
  function nearestPoint(points, x) {
    var lo = 0, hi = points.length - 1;
    if (x <= points[0].x) return 0;
    if (x >= points[hi].x) return hi;
    while (lo < hi) {
      var mid = (lo + hi) >> 1;
      if (points[mid].x < x) lo = mid + 1; else hi = mid;
    }
    return lo;
  }

  function buildTrendOption(inst, payload) {
    var compact = !!inst.opts.compact;
    var list = payload.list || [];
    var pre = Number(payload.pre) || list[0].p;
    var pts = [], buckets = [], i, avg;
    var open = null, hiP = -Infinity, loP = Infinity, cumV = 0, cumA = 0, lastBi = 0;

    for (i = 0; i < list.length; i++) {
      var p = list[i].p;
      if (!isFinite(p) || p <= 0) continue;
      var x = trendMinute(list[i].t);
      var v = isFinite(list[i].v) ? Math.max(0, list[i].v) : 0;
      var a = isFinite(list[i].amt) ? Math.max(0, list[i].amt) : 0;
      avg = isFinite(list[i].avg) && list[i].avg > 0 ? list[i].avg : p;
      pts.push({ x: x, p: p, avg: avg });

      if (open == null) open = p;
      if (p > hiP) hiP = p;
      if (p < loP) loP = p;
      cumV += v; cumA += a;

      lastBi = Math.min(TREND_SLOTS - 1, Math.floor(x));
      if (!buckets[lastBi]) buckets[lastBi] = { c: p, v: 0, a: 0, cv: 0, ca: 0 };
      buckets[lastBi].c = p;
      buckets[lastBi].v += v;
      buckets[lastBi].a += a;
      buckets[lastBi].cv = cumV;
      buckets[lastBi].ca = cumA;
    }
    if (!pts.length) return null;

    /* 补空档：某分钟没成交也要占位，量柱才等距（同花顺/雪球都是每分钟一根） */
    var cv = buckets[0] ? buckets[0].cv : 0, ca = buckets[0] ? buckets[0].ca : 0, prevC = pre;
    for (i = 0; i <= lastBi; i++) {
      if (!buckets[i]) buckets[i] = { c: prevC, v: 0, a: 0, cv: cv, ca: ca };
      prevC = buckets[i].c; cv = buckets[i].cv; ca = buckets[i].ca;
    }

    var volData = [], volColor = [], volMax = 0;
    for (i = 0; i <= lastBi; i++) {
      var b = buckets[i];
      volData.push([i + 0.5, b.v]);
      if (b.v > volMax) volMax = b.v;
      var refC = i > 0 ? buckets[i - 1].c : pre;
      volColor.push(b.c >= refC ? 'rgba(255,77,109,.55)' : 'rgba(0,229,160,.55)');
    }
    volMax = volMax > 0 ? niceStep(volMax) * Math.ceil(volMax / niceStep(volMax)) : 1;

    var last = pts[pts.length - 1];
    var chg = pre ? (last.p / pre - 1) * 100 : 0;
    var maxDev = Math.max(hiP - pre, pre - loP, pre * 0.004);
    /* 容器的宽决定两轴留多宽：手机上的卡片只有 300px，轴占太多就没地方画线了 */
    var cw = (inst.chartDom && inst.chartDom.clientWidth) || 760;
    var narrow = cw < 520;
    var AX_L = narrow ? 44 : TREND_LEFT, AX_R = narrow ? 58 : TREND_RIGHT;
    var perSide = compact ? 2 : (narrow ? 3 : 4);
    var step = niceStep(maxDev / perSide);
    var cap = trendCap(pre, inst.opts && inst.opts.code);
    if (step * perSide > cap) step = niceStep(cap / perSide);
    var dev = step * perSide;

    var top = compact ? 14 : 20;
    var mainH = compact ? 150 : 232;
    var volH = compact ? 40 : 56;
    var gap = compact ? 18 : 24;

    var plotW = cw - AX_L - AX_R;
    var barW = Math.max(1, (plotW / TREND_SLOTS) * 0.62);
    /* 窄卡片上 5 个时间刻度会挤在一起，只留 09:30 / 11:30·13:00 / 15:00 */
    var xTick = narrow ? 120 : TREND_TICK;

    var richPct = {
      up: { color: UP, fontSize: 10 },
      down: { color: DOWN, fontSize: 10 },
      flat: { color: '#8b9bb4', fontSize: 10 }
    };
    function sideKey(v) {
      return v > pre + 1e-9 ? 'up' : (v < pre - 1e-9 ? 'down' : 'flat');
    }

    inst.trend = {
      points: pts, buckets: buckets, pre: pre, open: open,
      high: hiP, low: loP, last: last
    };

    return {
      animation: false,
      backgroundColor: 'transparent',
      grid: [
        { left: AX_L, right: AX_R, top: top, height: mainH },
        { left: AX_L, right: AX_R, top: top + mainH + gap, height: volH }
      ],
      axisPointer: {
        link: [{ xAxisIndex: 'all' }],
        label: { backgroundColor: '#1d2a41', fontSize: 10 }
      },
      tooltip: {
        trigger: 'axis', axisPointer: { type: 'cross', lineStyle: { color: '#5f6f8d', type: 'dashed' } },
        backgroundColor: 'rgba(9,14,25,.96)', borderColor: '#23324e',
        textStyle: { color: INK, fontSize: 11 },
        formatter: function (ps) {
          var p0 = null, j;
          for (j = 0; j < (ps || []).length; j++) {
            if (ps[j].seriesName === '价格') { p0 = ps[j]; break; }
          }
          if (!p0) return '';
          var pt = pts[p0.dataIndex];
          if (!pt) return '';
          var pv = pre ? (pt.p / pre - 1) * 100 : 0;
          var col = pv >= 0 ? UP : DOWN;
          var bi = Math.min(buckets.length - 1, Math.max(0, Math.floor(pt.x)));
          function row(k, v, c) {
            return '<div style="display:flex;justify-content:space-between;gap:18px">' +
              '<span style="color:#8493af">' + k + '</span><b style="color:' + (c || INK) + '">' + v + '</b></div>';
          }
          return '<div style="font-size:11px;line-height:1.7">' +
            '<div style="color:#8b9bb4;margin-bottom:2px">' + esc(trendClock(Math.floor(pt.x))) + '</div>' +
            row('价格', fmt(pt.p, 2), col) +
            row('涨跌', fmtPct(pv), col) +
            row('均价', fmt(pt.avg, 2), '#f5b942') +
            row('该分钟量', fmtVol(buckets[bi] ? buckets[bi].v : 0)) +
            row('累计量', fmtVol(buckets[bi] ? buckets[bi].cv : 0)) +
            '</div>';
        }
      },
      xAxis: [
        {
          type: 'value', gridIndex: 0, min: 0, max: TREND_SLOTS, interval: xTick,
          axisLine: { lineStyle: { color: '#23324e' } },
          axisTick: { show: false },
          splitLine: { lineStyle: { color: 'rgba(29,42,65,.55)', type: 'dashed' } },
          axisLabel: { show: false },
          axisPointer: {
            label: { formatter: function (o) { return trendClock(o.value); } }
          }
        },
        {
          type: 'value', gridIndex: 1, min: 0, max: TREND_SLOTS, interval: xTick,
          axisLine: { lineStyle: { color: '#23324e' } },
          axisTick: { show: false },
          splitLine: { show: false },
          axisLabel: {
            color: '#6b7b98', fontSize: 10, margin: 8,
            formatter: function (v) { return v === 120 ? '11:30/13:00' : trendClock(v); }
          }
        }
      ],
      yAxis: [
        {
          scale: true, gridIndex: 0, min: pre - dev, max: pre + dev, interval: step,
          splitLine: { lineStyle: { color: GRID, type: 'dashed' } },
          axisLine: { show: false }, axisTick: { show: false },
          axisLabel: {
            margin: 6, rich: richPct,
            formatter: function (v) {
              return '{' + sideKey(v) + '|' + fmt(v, 2) + '}';
            }
          }
        },
        {
          scale: true, gridIndex: 0, min: pre - dev, max: pre + dev, interval: step,
          position: 'right',
          splitLine: { show: false }, axisLine: { show: false }, axisTick: { show: false },
          axisLabel: {
            margin: 8, rich: richPct,
            formatter: function (v) {
              var pc = pre ? (v / pre - 1) * 100 : 0;
              return '{' + sideKey(v) + '|' + (pc > 0 ? '+' : '') + pc.toFixed(2) + '%}';
            }
          }
        },
        {
          gridIndex: 1, scale: false, min: 0, max: volMax, splitNumber: 2,
          splitLine: { show: false }, axisLine: { show: false }, axisTick: { show: false },
          axisLabel: {
            color: '#5f6f8d', fontSize: 9, margin: 6,
            formatter: function (v) { return v >= volMax - 1e-6 ? fmtVol(v) : ''; }
          }
        }
      ],
      series: [
        {
          name: '价格', type: 'line', data: pts.map(function (q) { return [q.x, q.p]; }),
          showSymbol: false, sampling: 'lttb', z: 5,
          lineStyle: { width: 1.4, color: '#38bdf8' },
          itemStyle: { color: '#38bdf8' },
          areaStyle: {
            color: {
              type: 'linear', x: 0, y: 0, x2: 0, y2: 1,
              colorStops: [
                { offset: 0, color: 'rgba(56,189,248,.26)' },
                { offset: 1, color: 'rgba(56,189,248,.01)' }
              ]
            }
          },
          markLine: {
            silent: true, symbol: 'none', animation: false,
            data: [
              {
                yAxis: pre,
                lineStyle: { color: '#8493af', type: 'dashed', width: 1, opacity: .85 },
                label: {
                  show: true, position: 'insideEndTop', formatter: '昨收 ' + fmt(pre, 2),
                  color: '#8493af', fontSize: 9, padding: [0, 3, 0, 0], align: 'right'
                }
              },
              {
                yAxis: last.p,
                lineStyle: { color: chg >= 0 ? UP : DOWN, type: 'dotted', width: 1, opacity: .5 },
                label: { show: false }
              }
            ]
          }
        },
        {
          name: '均价', type: 'line', data: pts.map(function (q) { return [q.x, q.avg]; }),
          showSymbol: false, sampling: 'lttb', z: 6,
          lineStyle: { width: 1.2, color: '#f5b942', opacity: .95 }
        },
        {
          name: '成交量', type: 'bar', xAxisIndex: 1, yAxisIndex: 2, data: volData,
          z: 3, barWidth: barW,
          itemStyle: {
            color: function (p) { return volColor[p.dataIndex] || 'rgba(132,147,175,.5)'; }
          }
        },
        {
          name: '现价', type: 'scatter', data: [[last.x, last.p]],
          symbolSize: compact ? 5 : 6, z: 12,
          itemStyle: { color: chg >= 0 ? UP : DOWN, borderColor: '#0b1220', borderWidth: 1 },
          label: {
            show: true, position: 'right', distance: 0, align: 'left', z: 20,
            formatter: fmt(last.p, 2),
            color: '#fff', backgroundColor: chg >= 0 ? UP : DOWN,
            padding: [3, 6], borderRadius: 3, fontSize: 10, fontWeight: 600
          },
          markPoint: { silent: true, data: [] }
        }
      ]
    };
  }

  /* 顶部数据行：鼠标不在图上时显示最新一笔，在图上时跟着光标走 */
  function trendInfoHTML(meta, idx) {
    if (!meta || !meta.points.length) return '';
    var i = idx == null || idx < 0 ? meta.points.length - 1 : Math.min(idx, meta.points.length - 1);
    var pt = meta.points[i];
    var pv = meta.pre ? (pt.p / meta.pre - 1) * 100 : 0;
    var cls = pv > 1e-9 ? 'up' : (pv < -1e-9 ? 'down' : '');
    var bi = Math.min(meta.buckets.length - 1, Math.max(0, Math.floor(pt.x)));
    var b = meta.buckets[bi] || { v: 0, cv: 0, ca: 0 };
    function cell(k, v, c) {
      return '<span><i>' + k + '</i><b' + (c ? ' class="' + c + '"' : '') + '>' + v + '</b></span>';
    }
    return cell('时间', trendClock(Math.floor(pt.x))) +
      cell('价格', fmt(pt.p, 2), cls) +
      cell('均价', fmt(pt.avg, 2)) +
      cell('涨跌', fmtPct(pv), cls) +
      cell('开', fmt(meta.open, 2)) +
      cell('高', fmt(meta.high, 2), 'up') +
      cell('低', fmt(meta.low, 2), 'down') +
      cell('量', fmtVol(b.cv)) +
      cell('额', fmtAmt(b.ca));
  }
  function updateTrendInfo(inst, idx) {
    if (!inst.infoDom) return;
    inst.infoDom.innerHTML = trendInfoHTML(inst.trend, idx);
  }
  function installTrendHover(inst) {
    if (inst.trendHover || !inst.chart) return;
    inst.trendHover = true;
    inst.chart.on('updateAxisPointer', function (ev) {
      if (!isTrend(inst.period) || !inst.trend) return;
      var ax = ev && ev.axesInfo ? ev.axesInfo[0] : null;
      if (!ax || ax.axisDim !== 'x' || !isFinite(ax.value)) { updateTrendInfo(inst, -1); return; }
      updateTrendInfo(inst, nearestPoint(inst.trend.points, Number(ax.value)));
    });
    inst.chart.getZr().on('globalout', function () { updateTrendInfo(inst, -1); });
  }

  /* ---------------- 盘口 + 最近成交 ----------------
     分时右侧：五档挂单（看意愿）+ 最近成交（看动作）。
     数据 3 秒一次，盘中跟着分时一起刷；接口失败就保留上一帧，不清空。 */
  var BOOK_LABEL = ['一', '二', '三', '四', '五'];

  function bookRow(label, p, v, cls) {
    if (!p) return '<div class="kb-row"><i>' + label + '</i><em>—</em><b>—</b></div>';
    return '<div class="kb-row"><i>' + label + '</i><em class="' + cls + '">' + fmt(p, 2) +
      '</em><b>' + fmtVol(v) + '</b></div>';
  }
  function bookClock(at) {
    var s = String(at || '');
    return s.length >= 14 ? s.slice(8, 10) + ':' + s.slice(10, 12) + ':' + s.slice(12, 14) : '';
  }
  function bookHTML(d) {
    var pre = d.pre || 0, last = d.last || 0;
    var pct = pre ? (last / pre - 1) * 100 : 0;
    var cls = pct > 0 ? 'up' : (pct < 0 ? 'down' : '');
    var asks = [], bids = [], deals = '', i;
    /* 卖盘绿、买盘红，与国内行情软件一致 */
    for (i = 4; i >= 0; i--) {
      asks.push(bookRow('卖' + BOOK_LABEL[i], d.asks && d.asks[i] && d.asks[i].p,
                        d.asks && d.asks[i] && d.asks[i].v, 'down'));
    }
    for (i = 0; i < 5; i++) {
      bids.push(bookRow('买' + BOOK_LABEL[i], d.bids && d.bids[i] && d.bids[i].p,
                        d.bids && d.bids[i] && d.bids[i].v, 'up'));
    }
    (d.deals || []).slice(0, 6).forEach(function (x) {
      var c = x.side === 'B' ? 'up' : (x.side === 'S' ? 'down' : '');
      deals += '<div class="kb-deal"><i>' + esc(String(x.t || '')) + '</i>' +
        '<em class="' + c + '">' + fmt(x.p, 2) + '</em><b>' + fmtVol(x.v) + '</b></div>';
    });
    var ratioCls = d.ratio > 0 ? 'up' : (d.ratio < 0 ? 'down' : '');
    return '<div class="kb-head"><span>五档盘口</span>' +
        '<span class="kb-ratio">委比 <b class="' + ratioCls + '">' +
        (d.ratio > 0 ? '+' : '') + fmt(d.ratio, 1) + '%</b></span></div>' +
      '<div class="kb-ladder">' + asks.join('') +
        '<div class="kb-mid"><b class="' + cls + '">' + fmt(last, 2) + '</b>' +
        '<em class="' + cls + '">' + fmtPct(pct) + '</em></div>' +
        bids.join('') + '</div>' +
      '<div class="kb-sub"><span>最近成交</span><i>' + esc(bookClock(d.at)) + '</i></div>' +
      '<div class="kb-deals">' +
        (deals || '<div class="kb-deal"><i>—</i><em>—</em><b>暂无成交</b></div>') + '</div>';
  }
  function loadBook(inst) {
    if (!inst.bookDom || !inst.opts.code) return;
    fetch('/api/stock/panels?code=' + encodeURIComponent(inst.opts.code) + '&_=' + Date.now(),
          { cache: 'no-store' })
      .then(function (r) { return r.json(); })
      .then(function (j) {
        if (inst.disposed || !isTrend(inst.period) || !j || !j.ok) return;
        inst.bookDom.hidden = false;
        inst.bookDom.innerHTML = bookHTML(j);
      })
      .catch(function () { /* 保留上一帧 */ });
  }
  function ensureBook(inst, force) {
    if (!inst.bookDom || !isTrend(inst.period)) return;
    if (!force && inst.bookAt && Date.now() - inst.bookAt < 4000) return;
    inst.bookAt = Date.now();
    if (!inst.bookDom.innerHTML) {
      inst.bookDom.hidden = false;
      inst.bookDom.innerHTML = '<div class="kb-loading">盘口加载中…</div>';
    }
    loadBook(inst);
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
        '<div class="kl-trendinfo" hidden></div>' +
        '<div class="kl-trend-main">' +
          '<div class="kl-chart"></div>' +
          '<aside class="kl-book" hidden></aside>' +
        '</div>' +
        '<div class="kl-state" hidden></div>' +
      '</div>';
    inst.chartDom = container.querySelector('.kl-chart');
    inst.infoDom = container.querySelector('.kl-trendinfo');
    inst.bookDom = container.querySelector('.kl-book');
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
        return '逐笔分时 · 3秒粒度' +
          (inst.data && inst.data.n ? ' · ' + inst.data.n + ' 点' : '') +
          (inst.data && inst.data.pre ? ' · 昨收 ' + fmt(inst.data.pre, 2) : '');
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
        if (inst.infoDom) inst.infoDom.hidden = true;
        if (inst.bookDom) inst.bookDom.hidden = true;
        showState(isTrend(inst.period) ? '暂无分时数据（非交易时段或该股停牌）'
                                       : '暂无 K 线数据（该股可能停牌或已退市）', false);
        return;
      }
      if (!ensureChart()) return;
      hideState();
      if (inst.infoDom) inst.infoDom.hidden = !isTrend(inst.period);
      if (inst.bookDom) inst.bookDom.hidden = !isTrend(inst.period);
      if (inst.captionDom) inst.captionDom.textContent = captionOf();
      var opt = isTrend(inst.period)
        ? buildTrendOption(inst, inst.data) : buildOption(inst, inst.data);
      if (!opt) return;
      inst.chart.setOption(opt, true);
      if (isTrend(inst.period)) {
        installTrendHover(inst);
        updateTrendInfo(inst, -1);
        ensureBook(inst);
      }
      requestAnimationFrame(function () { if (inst.chart) inst.chart.resize(); });
    }
    function load() {
      var my = ++inst.token;
      inst.data = [];
      var trend = isTrend(inst.period);
      showState(trend ? '正在加载逐笔分时（首次约 4 秒）…' : '正在加载 K 线…', true);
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
      if (inst.bookTimer) { clearInterval(inst.bookTimer); inst.bookTimer = null; }
      updateLiveState();
      if (inst.disposed) return;
      /* 盘口比价格线更需要新鲜：5 秒一刷，且只在分时视图里跑 */
      if (isTrend(inst.period)) {
        inst.bookTimer = setInterval(function () {
          if (inst.disposed) { clearInterval(inst.bookTimer); inst.bookTimer = null; return; }
          if (inTradingHours() && inst.live) ensureBook(inst, true);
        }, 5000);
      }
      if (!inst.live) return;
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
      if (inst.bookTimer) { clearInterval(inst.bookTimer); inst.bookTimer = null; }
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
