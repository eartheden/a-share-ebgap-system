/* A股股债利差系统 — 应用逻辑 */
(function () {
  'use strict';

  var D = window.EB_DATA;
  var KEYS = ['hs300', 'sz50', 'zz500', 'zz1000', 'cyb'];
  var NAMES = {};
  KEYS.forEach(function (k) { NAMES[k] = D.index[k].name; });

  var BONDMAP = {};
  D.bond.series.forEach(function (x) { BONDMAP[x[0]] = x[1]; });
  var DATES = D.bond.series.map(function (x) { return x[0]; });
  var HIST_LAST = DATES[DATES.length - 1];
  var CUR_DATE = HIST_LAST;
  var CUR_BOND = BONDMAP[CUR_DATE];

  /* 实时行情层（live.js）。取不到时回落到 data.js 的锚点值。 */
  function livePoint(key) {
    var L = window.EB_LIVE;
    if (!L || typeof L.points !== 'function') return null;
    var p = L.points();
    return p && p[key] ? p[key] : null;
  }
  function liveStatus() {
    var L = window.EB_LIVE;
    return L && typeof L.status === 'function' ? L.status() : { phase: 'idle' };
  }
  /* 当前时点随实时数据变化，CUR_DATE / CUR_BOND 需同步 */
  function syncCurrent() {
    var lp = livePoint('hs300');
    CUR_DATE = lp && lp.d ? lp.d : HIST_LAST;
    var b = lp && lp.bond;
    CUR_BOND = (b > 0) ? b : (BONDMAP[CUR_DATE] || BONDMAP[HIST_LAST]);
  }

  function mean(a) { var s = 0; for (var i = 0; i < a.length; i++) s += a[i]; return s / a.length; }
  var BOND_MEAN = mean(D.bond.series.map(function (x) { return x[1]; }));

  // 调色板：ECharts / canvas 用不了 CSS 变量，这里直接对齐 theme.css 的深色档
  // （图表坐标轴文字此前是浅色主题的深墨色，在深色画布上同样不可读）
  var C = {
    ink: '#e8edf7', ink2: '#b6c2d9', ink3: '#8493af', ink4: '#5f6f8d',
    line: '#1d2a41', buy: '#ff4d6d', warn: '#f5b942', sell: '#00e5a0',
    acc: '#38bdf8', gold: '#e0b34d'
  };

  /* ---------------- 状态 ---------------- */
  var S = {
    idx: 'hs300', win: 120, bondMode: 'real', showIdx: true,
    thr: { sell: 40, buy: 80, ey: 65 },
    risk: 'balanced',
    scBond: CUR_BOND, scPct: 80
  };

  /* ---------------- 序列构建 ---------------- */
  var CACHE = {};
  function series(key) {
    if (CACHE[key]) return CACHE[key];
    var out = closedSeries(key);
    /* 当前点：盘中实时价 × 锚点 PE，独立于历史月末序列 */
    var lp = livePoint(key);
    if (lp) {
      if (out.length && out[out.length - 1].d === lp.d) out[out.length - 1] = lp;
      else out.push(lp);
    }
    CACHE[key] = out;
    return out;
  }
  // 月度回测只读取已结束的月份，按日历月找终点，缺月不平移到下一个观测值。
  function closedSeries(key) {
    return D.index[key].rows.map(function (r) {
      return {d:r[0], close:r[1], pe:r[2], dy:r[3], bond:BONDMAP[r[0]], ey:100/r[2], erp:100/r[2]-BONDMAP[r[0]]};
    });
  }
  function forwardReturn(s, j, months) {
    var parts = s[j].d.split('-');
    var target = new Date(Date.UTC(+parts[0], +parts[1]-1+months, 1)).toISOString().slice(0,7);
    var end = s.find(x => x.d === target);
    return end && end.close > 0 && s[j].close > 0 ? (end.close/s[j].close-1)*100 : null;
  }
  function erpOf(o) { return S.bondMode === 'real' ? o.erp : o.ey - BOND_MEAN; }
  function erpArr(key, win) {
    var s = series(key), a = s.map(erpOf);
    return (win && win > 0 && win < a.length) ? a.slice(-win) : a;
  }
  function pct(arr, v) {
    var c = 0; for (var i = 0; i < arr.length; i++) if (arr[i] < v) c++;
    return c / arr.length * 100;
  }
  function sd(arr) { var m = mean(arr), s = 0; for (var i = 0; i < arr.length; i++) s += (arr[i] - m) * (arr[i] - m); return Math.sqrt(s / arr.length); }
  function quantile(arr, p) {
    var a = arr.slice().sort(function (x, y) { return x - y; });
    var i = (a.length - 1) * p / 100, lo = Math.floor(i), hi = Math.ceil(i);
    return lo === hi ? a[lo] : a[lo] + (a[hi] - a[lo]) * (i - lo);
  }
  function cur(key) { var s = series(key); return s[s.length - 1]; }
  function curErp(key) { return erpOf(cur(key)); }
  function curPct(key, win) { return pct(erpArr(key, win === undefined ? S.win : win), curErp(key)); }

  /* ---------------- 信号 ---------------- */
  function signal(p) {
    var b = S.thr.buy, sl = S.thr.sell, lo = Math.max(5, sl - 20);
    if (p >= Math.min(95, b + 10)) return { c: 'buy', t: 'ERP 极高分位', d: '利差处于自身历史高位；这只是估值观察信号，不等于已见底或应立即建仓。' };
    if (p >= b) return { c: 'buy', t: 'ERP 高分位', d: '相对利差进入高位区；需继续核验盈利收益率、利率归因和市场风险后再决定是否分批。' };
    if (p >= 50) return { c: 'warn', t: '中性偏强', d: '股略优于债，可均衡偏股，但未到重仓条件。' };
    if (p >= sl) return { c: 'warn', t: '中性偏弱', d: '性价比一般，股债均衡配置为主，不宜加杠杆。' };
    if (p >= lo) return { c: 'sell', t: '中性偏空', d: '股票相对债券吸引力转弱，宜降低权益仓位、增配固收。' };
    return { c: 'sell', t: '极度高估', d: '处于历史极低分位。历史上这一区间多为顶部区域，风险大于机会。' };
  }
  function f2(x, n) { return x.toFixed(n === undefined ? 2 : n); }
  function pctTxt(p) { return f2(p, 1) + '%'; }

  /* ---------------- 读数解读：图上的数字 → 是什么意思 → 说明什么结论 ----------------
     每张图/每块关键数字下面都渲染一组解读卡，值全部由当时的计算变量生成，
     不写死，切指数 / 切窗口 / 切债券口径 / 实时刷新后文字跟着变。 */
  function readGuide(items) {
    var h = '<div class="read-guide"><div class="rg-title">读数解读' +
      '<span>图上每个数字是什么意思 · 直接告诉你适不适合买</span></div><div class="rg-grid">';
    items.forEach(function (it) {
      h += '<div class="rg-item"><div class="rg-k">' + it.k + '</div>' +
        '<div class="rg-m">' + it.m + '</div>' +
        (it.c ? '<div class="rg-c"><em class="rg-tag">结论</em>' + (it.v ? '<em class="rg-v ' + it.v.k + '">' + it.v.v + '</em>' : '') + it.c + '</div>' : '') + '</div>';
    });
    return h + '</div></div>';
  }
  function setGuide(id, items) {
    var el = document.getElementById(id);
    if (el) el.innerHTML = readGuide(items);
  }
  function pctWord(p) {
    return p >= 80 ? '高分位（便宜）区' : p >= 60 ? '偏高区' : p >= 40 ? '中性区' : p >= 20 ? '偏低区' : '低分位（贵）区';
  }
  /* 一句话结论：当前适不适合买入。
     yes=适合（分位达买入线且盈利端确认） / wait=暂不适合（分位达标但盈利端未确认）
     no=不适合（未到买入线、偏贵或该指数不适用） */
  function buyVerdict(key, pv, asmt) {
    var buy = S.thr.buy, sell = S.thr.sell;
    if (key === 'zz1000' || key === 'cyb') return { k: 'no', v: '不适合买入', w: '该指数不按 ERP 择时' };
    if (pv >= buy) {
      if (asmt && asmt.eligible) return { k: 'yes', v: '适合买入', w: '分位达标 + 盈利端确认，可分批' };
      return { k: 'wait', v: '暂不适合买入', w: '分位达标，但盈利端未确认' };
    }
    if (pv < sell) return { k: 'no', v: '不适合买入', w: '偏贵，宜降仓' };
    return { k: 'no', v: '不适合买入', w: '还差 ' + f2(buy - pv, 1) + ' pp 到买入线' };
  }
  function pill(k, v) { return { k: k, v: v }; }
  function sgnTxt(v, n) { return (v >= 0 ? '+' : '') + f2(v, n) + ' pp'; }

  /* ---------------- 建仓判断：分位双确认 + 利率归因 ---------------- */
  var ENTRY_FIT = {
    hs300: { level: '适用度较高', cls: 'fit-good', note: '行业分散、盈利相对稳定，适合作为A股核心宽基估值参照。' },
    sz50: { level: '适用度较高', cls: 'fit-good', note: '偏大盘蓝筹，但金融权重较高，需同时看银行盈利与息差。' },
    zz500: { level: '适用度中等', cls: 'fit-mid', note: '周期与中型公司盈利波动较大，需验证盈利收益率没有被盈利高点扭曲。' },
    zz1000: { level: '适用度偏低', cls: 'fit-low', note: '小盘盈利波动和行业结构变化更强，单用ERP择时可靠性较低。' },
    cyb: { level: '不宜单独使用', cls: 'fit-low', note: '成长估值与盈利弹性较大，建议看自身估值和盈利趋势，不用ERP单独择时。' }
  };
  function entryAssessment(key, win) {
    var all = series(key), len = win && win > 0 ? win : all.length;
    var view = all.slice(-len), o = all[all.length - 1];
    var erps = view.map(function (x) { return x.erp; });
    var eys = view.map(function (x) { return x.ey; });
    var bonds = view.map(function (x) { return x.bond; });
    var pErp = pct(erps, o.erp), pEy = pct(eys, o.ey);
    var erpGap = o.erp - mean(erps);
    var eyGap = o.ey - mean(eys);
    var bondGap = -(o.bond - mean(bonds));
    var rateShare = erpGap > 0.05 ? bondGap / erpGap * 100 : 0;
    var rateDominant = erpGap > 0.05 && eyGap < 0 && bondGap > 0 && rateShare >= 70;
    var fit = ENTRY_FIT[key];
    var buyLine = S.thr.buy;
    var passERP = pErp >= buyLine;
    var passEY = pEy >= S.thr.ey;
    var passRate = !rateDominant;
    var eligible = key !== 'zz1000' && key !== 'cyb' && passERP && passEY && passRate;
    var cls, label, why, next;
    if (eligible) {
      cls = 'entry-green'; label = '估值双确认 · 可评估分批建仓';
      why = 'ERP ' + f2(pErp, 1) + ' 分位、盈利收益率 ' + f2(pEy, 1) + ' 分位，且利差上升并非主要由低利率造成。只表示中长期估值条件改善，不代表短线见底。';
      next = '下一步：再核对盈利预测、市场趋势与个人风险预算；条件仍成立时再考虑分批。';
    } else if (key === 'zz1000' || key === 'cyb') {
      cls = 'entry-red'; label = '不建议仅凭 ERP 建仓';
      why = fit.note + '当前ERP ' + f2(pErp, 1) + ' 分位、盈利收益率 ' + f2(pEy, 1) + ' 分位，只作提示，不作为独立入场信号。';
      next = '下一步：改看指数自身估值分位、成分股盈利趋势和风险偏好。';
    } else if (passERP && (!passEY || !passRate)) {
      cls = 'entry-amber'; label = '利差虽高 · 建仓条件未确认';
      why = 'ERP 已到 ' + f2(pErp, 1) + ' 分位，但盈利收益率仅 ' + f2(pEy, 1) + ' 分位' +
        (rateDominant ? '，且偏离均值主要由低利率贡献（模型归因约 ' + f2(rateShare, 0) + '%）' : '') +
        '。这可能是利率造成的分母幻觉，先不按利差单独建仓。';
      next = '观察条件：盈利收益率进入自身历史较高区（≥' + S.thr.ey + ' 分位），且盈利预期/趋势未继续恶化。';
    } else if (pErp >= Math.max(50, buyLine - 15)) {
      cls = 'entry-amber'; label = '接近建仓观察区 · 暂不抢跑';
      why = 'ERP ' + f2(pErp, 1) + ' 分位，距设定买入线还差 ' + f2(Math.max(0, buyLine - pErp), 1) + ' 个百分点；盈利收益率 ' + f2(pEy, 1) + ' 分位。';
      next = '观察条件：等待 ERP 进入买入线，盈利收益率确认改善后，再复核市场风险。';
    } else {
      cls = 'entry-muted'; label = '暂不新增 · 继续观察';
      why = 'ERP ' + f2(pErp, 1) + ' 分位，未到设定买入线 ' + buyLine + '；盈利收益率 ' + f2(pEy, 1) + ' 分位。该指标目前没有给出足够的相对估值优势。';
      next = '观察条件：ERP进入高分位并由盈利端确认；不把“暂不新增”理解为必须卖出现有持仓。';
    }
    return { key: key, name: NAMES[key], o: o, pErp: pErp, pEy: pEy,
      erpGap: erpGap, eyGap: eyGap, bondGap: bondGap, rateShare: rateShare,
      rateDominant: rateDominant, fit: fit, cls: cls, label: label,
      why: why, next: next, eligible: eligible };
  }

  function renderEntryBoard() {
    var items = KEYS.map(function (k) { return entryAssessment(k, 120); });
    var eligible = items.filter(function (x) { return x.eligible; }).length;
    document.getElementById('entry-threshold-note').textContent = 'ERP ≥ ' + S.thr.buy + ' / 盈利端 ≥ ' + S.thr.ey;
    document.getElementById('entry-board').innerHTML = items.map(function (a) {
      var levelText = a.pErp >= S.thr.buy ? 'ERP线达标' : 'ERP线未达';
      return '<article class="entry-tile ' + a.cls + '">' +
        '<div class="entry-tile-head"><div><span class="entry-index">' + a.name + '</span><small>ERP ' + f2(a.o.erp) + '% · PE ' + f2(a.o.pe) + 'x</small></div>' +
        '<b class="entry-pill">' + levelText + '</b></div>' +
        '<div class="entry-percentiles"><div><span>ERP 10年分位</span><b>' + f2(a.pErp, 1) + '%</b></div>' +
        '<div><span>盈利收益率分位</span><b>' + f2(a.pEy, 1) + '%</b></div></div>' +
        '<div class="entry-mini-track"><i style="width:' + a.pErp + '%"></i><b style="left:' + a.pErp + '%"></b><em style="left:' + S.thr.buy + '%"></em></div>' +
        '<div class="entry-status"><i></i><b>' + a.label + '</b></div>' +
        '<p>' + a.why + '</p><small class="entry-fit ' + a.fit.cls + '">' + a.fit.level + ' · ' + a.fit.note + '</small>' +
        '</article>';
    }).join('');
    var ok = eligible ? '当前有 ' + eligible + ' 个指数满足双确认' : '当前没有指数同时满足建仓双确认';
    document.getElementById('entry-summary').innerHTML = '<b>' + ok + '</b><span>条件为 ERP ≥ ' + S.thr.buy + ' 分位、盈利收益率 ≥ ' + S.thr.ey + ' 分位，且不是低利率主导；中证1000与创业板不使用该模型给自动建仓提示。</span>';
  }

  function renderEntryFocus() {
    var a = entryAssessment(S.idx, S.win);
    document.getElementById('entry-focus').innerHTML =
      '<div class="entry-focus-top"><div><span class="eyebrow">' + (S.win ? 'WINDOW ' + (S.win / 12) + 'Y' : 'FULL SAMPLE') + ' · ' + a.name + '</span>' +
      '<h2>当前建仓判断</h2></div><span class="entry-status-large ' + a.cls + '">' + a.label + '</span></div>' +
      '<div class="entry-focus-metrics"><div><span>当前 ERP</span><b>' + f2(a.o.erp) + '%</b></div>' +
      '<div><span>ERP 分位</span><b>' + f2(a.pErp, 1) + '%</b></div>' +
      '<div><span>盈利收益率</span><b>' + f2(a.o.ey) + '%</b></div>' +
      '<div><span>盈利收益率分位</span><b>' + f2(a.pEy, 1) + '%</b></div>' +
      '<div><span>10Y 国债</span><b>' + f2(a.o.bond, 3) + '%</b></div>' +
      '<div><span>指数适用度</span><b class="' + a.fit.cls + '">' + a.fit.level + '</b></div></div>' +
      '<div class="entry-explain"><b>为什么这么判断</b><p>' + a.why + '</p><p>' + a.next + '</p></div>' +
      '<div class="entry-source-note">依据：该指数自身月度历史分位；建仓评估固定使用实际 10 年期国债 ERP，不随曲线页“利率中性化”切换。历史序列取自东方财富收盘价与蛋卷基金 PE（自 2016-12 起）。当前双阈值：ERP ≥ ' + S.thr.buy + '、盈利收益率分位 ≥ ' + S.thr.ey + '。</div>';
  }

  function renderEntryMatrix() {
    var head = '<thead><tr><th>指数</th><th class="num">ERP</th><th class="num">ERP分位</th><th class="num">盈利收益率分位</th><th>利率归因</th><th>建仓提示</th><th>下一步观察</th></tr></thead><tbody>';
    var body = KEYS.map(function (k) {
      var a = entryAssessment(k, S.win);
      var attrib = a.rateDominant ? '低利率主导（约 ' + f2(a.rateShare, 0) + '%）' :
        (a.eyGap >= 0 ? '盈利端贡献正向' : '盈利端未改善');
      return '<tr><td><b>' + a.name + '</b><small class="entry-fit ' + a.fit.cls + '">' + a.fit.level + '</small></td>' +
        '<td class="num"><b>' + f2(a.o.erp) + '%</b></td><td class="num">' + f2(a.pErp, 1) + '%</td>' +
        '<td class="num">' + f2(a.pEy, 1) + '%</td><td>' + attrib + '</td>' +
        '<td><span class="entry-table-status ' + a.cls + '">' + a.label + '</span></td>' +
        '<td class="entry-next">' + a.next + '</td></tr>';
    }).join('');
    document.getElementById('entry-matrix').innerHTML = head + body + '</tbody>';
  }

  /* ================= 01 总览 ================= */
  function renderOverview() {
    var c = cur(S.idx), e = curErp(S.idx);
    var p = curPct(S.idx, 120), sg = signal(p);
    var hv = buyVerdict(S.idx, p, entryAssessment(S.idx, 120));
    var stamp = document.getElementById('hero-stamp');
    if (stamp) stamp.innerHTML = liveStampHtml();
    document.querySelector('.hero-lab').textContent = NAMES[S.idx] + ' 股权风险溢价 ERP';
    document.getElementById('h-erp').textContent = f2(e);
    document.getElementById('h-sub').innerHTML =
      '盈利收益率 <b>' + f2(c.ey) + '%</b> − 10年期国债 <b>' + f2(c.bond, 3) + '%</b><span class="hero-pe">　·　PE(TTM) ' + f2(c.pe) + ' 倍</span>';
    document.getElementById('h-pct').textContent = pctTxt(p);
    var gfill = document.getElementById('h-gfill');
    gfill.style.width = p + '%';
    gfill.style.background = sg.c === 'buy' ? '#3aa87a' : sg.c === 'sell' ? '#c9563c' : '#c9a227';
    document.getElementById('h-gdot').style.left = 'calc(' + p + '% - 1px)';
    var sgel = document.getElementById('h-sig');
    sgel.textContent = sg.t;
    sgel.style.color = sg.c === 'buy' ? '#7fd4ae' : sg.c === 'sell' ? '#f09a86' : '#e8c96a';

    /* 总览头部数字解读 */
    var arr10 = erpArr(S.idx, 120), m10 = mean(arr10);
    setGuide('hero-read', [
      {
        k: 'ERP <b>' + f2(e) + '%</b>',
        m: '= 盈利收益率 <b>' + f2(c.ey) + '%</b>（= 100 ÷ PE ' + f2(c.pe) + ' 倍）− 10 年期国债 <b>' + f2(c.bond, 3) + '%</b>。' +
          '含义：买股票比买国债多拿到的「额外补偿」，数值越高，股票相对债券越便宜。',
        v: hv,
        c: '较 10 年均值 ' + (e >= m10 ? '高 ' : '低 ') + f2(Math.abs(e - m10)) + ' pp → ' + pctWord(p)
      },
      {
        k: '近 10 年分位 <b>' + pctTxt(p) + '</b>',
        m: '把过去 120 个月的 ERP 从小到大排队，当前值排在什么位置：' + f2(p, 1) +
          '% 表示比近 10 年中 ' + f2(p, 1) + '% 的月份都高（更便宜）。分位只看位置，不看绝对值。',
        v: hv,
        c: hv.w + '（分位 ' + pctTxt(p) + '）'
      },
      {
        k: '信号 <b>' + sg.t + '</b>',
        m: '由分位按阈值翻译成动作参考：≥' + S.thr.buy + ' 高分位、<' + S.thr.sell + ' 偏贵；只是相对估值提示，不是短线涨跌预测。',
        v: hv,
        c: '信号「' + sg.t + '」'
      },
      {
        k: 'PE(TTM) <b>' + f2(c.pe) + ' 倍</b> · 股息率 <b>' + f2(c.dy) + '%</b>',
        m: 'PE(TTM) = 指数总市值 ÷ 过去 12 个月盈利之和，越低说明为每 1 元盈利付的价格越便宜；股息率 = 近 12 个月现金分红 ÷ 市值，越高现金回报越厚。',
        v: hv,
        c: 'PE ' + f2(c.pe) + ' 倍 → 盈利收益率 ' + f2(c.ey) + '%'
      }
    ]);

    /* 归因 */
    var s = series(S.idx), n = s.length;
    var eyMean = mean(s.map(function (o) { return o.ey; }));
    var bondMean = mean(s.map(function (o) { return o.bond; }));
    var erpMean = eyMean - bondMean;
    var eyGap = c.ey - eyMean, bondGap = -(c.bond - bondMean), totGap = e - erpMean;
    var mx = Math.max(Math.abs(eyGap), Math.abs(bondGap), Math.abs(totGap), 0.01);
    function bar(gap) {
      var w = Math.abs(gap) / mx * 50;
      var left = gap >= 0 ? 50 : 50 - w;
      var col = gap >= 0 ? C.buy : C.sell;
      return '<div class="att-track"><div class="att-mid"></div>' +
        '<div class="att-bar" style="left:' + left + '%;width:' + w + '%;background:' + col + ';opacity:.85"></div></div>';
    }
    var shB = totGap !== 0 ? bondGap / totGap * 100 : 0;
    var html = '';
    html += '<div class="att-row"><div class="att-k">盈利收益率 1/PE</div>' + bar(eyGap) +
      '<div class="att-v ' + (eyGap >= 0 ? 'up' : 'dn') + '">' + (eyGap >= 0 ? '+' : '') + f2(eyGap) + ' pp</div></div>';
    html += '<div class="att-row"><div class="att-k">10年期国债（反向）</div>' + bar(bondGap) +
      '<div class="att-v ' + (bondGap >= 0 ? 'up' : 'dn') + '">' + (bondGap >= 0 ? '+' : '') + f2(bondGap) + ' pp</div></div>';
    html += '<div class="att-row"><div class="att-k"><b>合计偏离历史均值</b></div>' + bar(totGap) +
      '<div class="att-v"><b>' + (totGap >= 0 ? '+' : '') + f2(totGap) + ' pp</b></div></div>';
    var verdict;
    if (shB > 70) {
      verdict = '<b>这是分母幻觉。</b>当前利差 ' + f2(e) + '%，比 2016 年以来均值（' + f2(erpMean) + '%）高 ' + f2(totGap) +
        ' 个百分点。但拆开看：国债收益率比均值低 ' + f2(Math.abs(c.bond - bondMean)) + ' pp，' +
        '给利差贡献了 <b>+' + f2(bondGap) + ' pp</b>；而盈利收益率比均值低 ' + f2(Math.abs(eyGap)) +
        ' pp，反而<b>拖累 −' + f2(Math.abs(eyGap)) + ' pp</b>。' +
        '换句话说，这 ' + f2(totGap) + ' 个点的「便宜」全部由低利率贡献，还不够抵掉股票自身变贵的部分——' +
        '一旦利率回升，利差会快速压缩，股价一动不动也一样。';
    } else if (shB > 30) {
      verdict = '<b>分子分母各出一半力。</b>盈利收益率贡献 ' + f2(eyGap) + ' pp，国债收益率贡献 ' + f2(bondGap) +
        ' pp。这种结构比纯利率驱动更健康，但仍有相当部分依赖低利率环境。';
    } else {
      verdict = '<b>这是分子端的便宜。</b>利差抬升主要来自盈利收益率上升（PE 下降），利率贡献有限，属于真实的估值便宜。';
    }
    document.getElementById('attrib').innerHTML = html + '<div class="att-note">' + verdict + '</div>';

    /* 指数卡 */
    var ch = '';
    KEYS.forEach(function (k) {
      var o = cur(k), pp = curPct(k, 120), gg = signal(pp);
      ch += '<div class="icard ' + gg.c + '">' +
        '<div class="n">' + NAMES[k] + '</div>' +
        '<div class="v">' + f2(curErp(k)) + '<span style="font-size:13px;color:#8b929c">%</span></div>' +
        '<div class="p">分位 <b style="color:' + (gg.c === 'buy' ? C.buy : gg.c === 'sell' ? C.sell : C.warn) + '">' + pctTxt(pp) + '</b> · ' + gg.t + '</div>' +
        '<div class="bar"><i style="width:' + pp + '%;background:' + (gg.c === 'buy' ? C.buy : gg.c === 'sell' ? C.sell : C.warn) + '"></i></div>' +
        '<div class="kv"><span>PE(TTM)</span><b>' + f2(o.pe) + '</b></div>' +
        '<div class="kv"><span>股息率</span><b>' + f2(o.dy) + '%</b></div>' +
        '<div class="kv"><span>点位</span><b>' + f2(o.close, 0) + '</b></div>' +
        '</div>';
    });
    document.getElementById('cards').innerHTML = ch;
    renderEntryBoard();

    /* 排名图 */
    var data = KEYS.map(function (k) {
      var pp = curPct(k, 120), gg = signal(pp);
      return { name: NAMES[k], v: pp, c: gg.c === 'buy' ? C.buy : gg.c === 'sell' ? C.sell : C.warn };
    }).sort(function (a, b) { return a.v - b.v; });
    /* 迷你走势 */
    var sAll = series(S.idx), w = 36;
    var sv = sAll.slice(-w), se = sv.map(erpOf);
    var sMean = mean(se), sMin = Math.min.apply(null, se), sMax = Math.max.apply(null, se);
    var lastV = se[se.length - 1];
    var xs2 = sv.map(function (o) { return o.d; });
    document.getElementById('spark-title').textContent = NAMES[S.idx] + ' 利差 · 近 36 个月';
    document.getElementById('spark-hint').innerHTML =
      '当前 <b>' + f2(lastV) + '%</b>　·　36 月均值 ' + f2(sMean) + '%　·　区间 ' + f2(sMin) + '% ~ ' + f2(sMax) + '%';
    var ch0 = getChart('chart-spark');
    ch0.setOption({
      grid: { left: 8, right: 70, top: 18, bottom: 24, containLabel: true },
      xAxis: {
        type: 'category', boundaryGap: false, data: xs2,
        axisLine: { lineStyle: { color: C.line } }, axisTick: { show: false },
        axisLabel: {
          color: C.ink3, fontSize: 10.5, hideOverlap: true,
          formatter: function (v, i) {
            if (i === 0 || i === xs2.length - 1) return v.slice(2);
            var mm = v.slice(5);
            return (mm === '01' || mm === '04' || mm === '07' || mm === '10') ? v.slice(2) : '';
          }
        }
      },
      yAxis: {
        type: 'value', scale: true, splitNumber: 4,
        axisLine: { show: false }, axisTick: { show: false },
        splitLine: { lineStyle: { color: '#f2efe9' } },
        axisLabel: { color: C.ink3, fontSize: 10.5, formatter: '{value}%' }
      },
      tooltip: {
        trigger: 'axis',
        formatter: function (ps) {
          var p0 = ps[0];
          return p0.axisValue + '<br/>利差 <b>' + f2(p0.value) + '%</b>';
        }
      },
      series: [{
        type: 'line', smooth: true, symbol: 'none',
        data: se,
        lineStyle: { width: 1.8, color: C.acc },
        areaStyle: {
          color: {
            type: 'linear', x: 0, y: 0, x2: 0, y2: 1,
            colorStops: [{ offset: 0, color: 'rgba(44,95,138,.20)' }, { offset: 1, color: 'rgba(44,95,138,.02)' }]
          }
        },
        markLine: {
          silent: true, symbol: 'none',
          lineStyle: { color: C.ink4, type: 'dashed', width: 1 },
          label: { show: false },
          data: [{ yAxis: sMean }]
        },
        markPoint: {
          symbol: 'circle', symbolSize: 7,
          itemStyle: { color: C.acc, borderColor: '#fff', borderWidth: 1.5 },
          label: {
            show: true, position: 'right', fontSize: 11, fontWeight: 'bold', color: C.ink,
            formatter: f2(lastV) + '%'
          },
          data: [{ coord: [xs2.length - 1, lastV] }]
        }
      }]
    }, true);

    var sPct = pct(se, lastV), sOpen = se[0];
    var sv = buyVerdict(S.idx, sPct, entryAssessment(S.idx, 36));
    setGuide('spark-read', [
      {
        k: '当前 <b>' + f2(lastV) + '%</b>（曲线最右端）',
        m: '按最新点位和 PE 算出的 ERP；蓝色虚线是近 36 个月均值 ' + f2(sMean) + '%，虚线本身不是买卖线。',
        v: sv,
        c: '较 36 月均值 ' + (lastV >= sMean ? '高 ' : '低 ') + f2(Math.abs(lastV - sMean)) + ' pp · 3 年分位 ' + f2(sPct, 1) + '%'
      },
      {
        k: '36 月均值 <b>' + f2(sMean) + '%</b>',
        m: '近 3 年利差的中枢。均值上移可能是盈利变便宜，也可能只是利率中枢下移，要结合归因看。',
        v: sv,
        c: '近 3 年' + (lastV > sOpen + 0.15 ? '抬升 ' + f2(lastV - sOpen) + ' pp → 变便宜' :
          lastV < sOpen - 0.15 ? '下移 ' + f2(sOpen - lastV) + ' pp → 变贵' : '走平 ' + sgnTxt(lastV - sOpen))
      },
      {
        k: '区间 <b>' + f2(sMin) + '% ~ ' + f2(sMax) + '%</b>',
        m: '近 36 个月出现过的最低 / 最高利差，是这段时间的波动上下沿，不是预测边界。',
        v: sv,
        c: '距上沿 ' + f2(sMax - lastV) + ' pp · 距下沿 ' + f2(lastV - sMin) + ' pp' +
          (sMax - lastV < 0.1 ? ' → 近 3 年最便宜' : '')
      }
    ]);

    var ch1 = getChart('chart-rank');
    ch1.setOption({
      grid: { left: 84, right: 62, top: 12, bottom: 46 },
      xAxis: {
        type: 'value', max: 100, name: '分位(%)', nameLocation: 'middle', nameGap: 26,
        nameTextStyle: { color: C.ink3, fontSize: 11 },
        axisLine: { show: false }, axisTick: { show: false },
        splitLine: { lineStyle: { color: '#f2efe9' } },
        axisLabel: { color: C.ink3, fontSize: 11, formatter: '{value}' }
      },
      yAxis: {
        type: 'category', data: data.map(function (x) { return x.name; }),
        axisLine: { lineStyle: { color: C.line } }, axisTick: { show: false },
        axisLabel: { color: C.ink2, fontSize: 12 }
      },
      tooltip: { trigger: 'item', formatter: function (p) { return p.name + '：分位 ' + f2(p.value, 1) + '%'; } },
      series: [{
        type: 'bar', barWidth: 16,
        data: data.map(function (x) { return { value: x.v, itemStyle: { color: x.c, borderRadius: [0, 3, 3, 0] } }; }),
        label: {
          show: true, position: 'right', fontSize: 11.5, fontWeight: 'bold', color: C.ink,
          formatter: function (p) { return f2(p.value, 1) + '%'; }
        },
        markLine: {
          silent: true, symbol: 'none',
          lineStyle: { color: C.ink4, type: 'dashed', width: 1 },
          label: { show: false },
          data: [{ xAxis: 50 }]
        }
      }]
    }, true);

    var rk = KEYS.map(function (k) { return { key: k, name: NAMES[k], v: curPct(k, 120), erp: curErp(k), sg: signal(curPct(k, 120)) }; })
      .sort(function (a, b) { return a.v - b.v; });
    var rkTop = rk[rk.length - 1], rkBot = rk[0];
    var nBuy = rk.filter(function (x) { return x.sg.c === 'buy'; }).length;
    var nSell = rk.filter(function (x) { return x.sg.c === 'sell'; }).length;
    var rkV = buyVerdict(rkTop.key, rkTop.v, entryAssessment(rkTop.key, 120));
    var rkTopV = (rkTop.key === 'zz1000' || rkTop.key === 'cyb') ? pill('mid', '不按 ERP 择时') : rkV;
    var rkAllV = nBuy >= 3 ? pill('mid', '整体偏便宜') : nBuy === 0 ? pill('no', '整体不适合买') : pill('mid', '分化');
    setGuide('rank-read', [
      {
        k: '每根横条的数值 = 该指数分位（' + rkTop.name + ' ' + f2(rkTop.v, 1) + '%，' + rkBot.name + ' ' + f2(rkBot.v, 1) + '%）',
        m: '分位 = 该指数当前 ERP 在它自己近 10 年 120 个月里的位置；横条越长，相对自身历史越便宜。红/黄/绿颜色按信号阈值上色：≥' + S.thr.buy + ' 分位为红（高分位观察区），<' + S.thr.sell + ' 为绿（偏贵），之间为黄。',
        v: rkAllV,
        c: '高分位 ' + nBuy + ' 个 · 偏贵 ' + nSell + ' 个 · 居中 ' + (5 - nBuy - nSell) + ' 个' +
          (nBuy >= 3 ? ' → 整体偏便宜' : nBuy === 0 ? ' → 整体不便宜' : ' → 分化，逐个看')
      },
      {
        k: '最高 <b>' + rkTop.name + ' ' + f2(rkTop.v, 1) + '%</b>（ERP ' + f2(rkTop.erp) + '%） · 最低 <b>' + rkBot.name + ' ' + f2(rkBot.v, 1) + '%</b>（ERP ' + f2(rkBot.erp) + '%）',
        m: '同一时点、同一条 10Y 国债，用同一套公式算出的 ERP，但各自放回自己的历史排队后，位置可以差很多。',
        v: rkTopV,
        c: '最便宜 ' + rkTop.name + '（' + rkTop.sg.t + '）· 最贵 ' + rkBot.name + '（' + rkBot.sg.t + '）'
      },
      {
        k: '怎么正确比较这 5 个指数',
        m: '横轴 0–100 的分位刻度对每个指数含义相同（都是「比自身历史多少比例的月份便宜」），但 ERP 绝对值刻度不可横比：创业板、中证1000 盈利波动大，历史 ERP 区间更宽。',
        v: pill('mid', '只看分位'),
        c: '跨指数不比 ERP 绝对值；中证1000 / 创业板不单独用 ERP 择时。'
      }
    ]);
  }

  /* ================= 02 曲线 ================= */
  function renderCurve() {
    var s = series(S.idx);
    var win = S.win > 0 ? S.win : s.length;
    var view = s.slice(-win);
    var ea = view.map(erpOf);
    var m = mean(ea), d = sd(ea);
    var p20 = quantile(ea, 20), p80 = quantile(ea, 80);
    var xs = view.map(function (o) { return o.d.slice(2).replace('-', '/'); });

    document.getElementById('curve-title').textContent = NAMES[S.idx] + ' 股权风险溢价' + (S.bondMode === 'neutral' ? '（利率中性化）' : '');
    document.getElementById('curve-hint').textContent =
      '窗口 ' + (S.win > 0 ? S.win / 12 + ' 年' : '全样本') + '　均值 ' + f2(m) + '%　标准差 ' + f2(d) +
      (S.bondMode === 'neutral' ? '　基准利率固定为 ' + f2(BOND_MEAN) + '%' : '');

    var seriesOpt = [{
      name: 'ERP(%)', type: 'line', showSymbol: false, smooth: false, z: 5,
      data: ea,
      lineStyle: { width: 2.2, color: C.acc },
      itemStyle: { color: C.acc },
      markLine: {
        silent: true, symbol: 'none',
        data: [
          { yAxis: m, lineStyle: { color: C.ink3, type: 'dashed', width: 1.1 }, label: { formatter: '均值 ' + f2(m), position: 'insideStartTop', fontSize: 10, color: C.ink3 } },
          { yAxis: m + d, lineStyle: { color: C.ink4, type: 'dotted', width: 1 }, label: { formatter: '+1σ ' + f2(m + d), position: 'insideStartTop', fontSize: 10, color: C.ink4 } },
          { yAxis: m - d, lineStyle: { color: C.ink4, type: 'dotted', width: 1 }, label: { formatter: '−1σ ' + f2(m - d), position: 'insideStartBottom', fontSize: 10, color: C.ink4 } },
          { yAxis: p80, lineStyle: { color: 'rgba(192,68,42,.55)', type: 'solid', width: 1 }, label: { formatter: '80分位 ' + f2(p80), position: 'insideEndTop', fontSize: 10, color: C.buy } },
          { yAxis: p20, lineStyle: { color: 'rgba(26,127,90,.55)', type: 'solid', width: 1 }, label: { formatter: '20分位 ' + f2(p20), position: 'insideEndBottom', fontSize: 10, color: C.sell } }
        ]
      },
      markPoint: {
        symbol: 'circle', symbolSize: 7, data: [{ coord: [xs.length - 1, ea[ea.length - 1]] }],
        itemStyle: { color: C.sell, borderColor: '#fff', borderWidth: 2 },
        label: {
          show: true, position: 'bottom', offset: [0, 6], fontSize: 11.5, fontWeight: 'bold', color: C.ink,
          textBorderColor: '#0b1220', textBorderWidth: 3,
          formatter: f2(ea[ea.length - 1])
        }
      }
    }];

    if (S.showIdx) {
      seriesOpt.push({
        name: '指数点位（右轴）', type: 'line', yAxisIndex: 1, showSymbol: false, z: 2,
        data: view.map(function (o) { return o.close; }),
        lineStyle: { width: 1.1, color: 'rgba(170,164,152,.95)' },
        itemStyle: { color: 'rgba(170,164,152,.95)' }
      });
    }

    function yearly(idx, val) {
      return idx === 0 || idx === xs.length - 1 || val.slice(-3) === '/01';
    }

    getChart('chart-curve').setOption({
      grid: { left: 58, right: S.showIdx ? 64 : 24, top: 42, bottom: 34 },
      legend: {
        show: S.showIdx, left: 58, top: 4, itemWidth: 16, itemHeight: 2, itemGap: 18,
        textStyle: { color: C.ink3, fontSize: 11 }
      },
      tooltip: {
        trigger: 'axis',
        axisPointer: { type: 'line', lineStyle: { color: C.ink4 } },
        formatter: function (ps) {
          var o = view[ps[0].dataIndex];
          var t = '<b>' + o.d + '</b><br/>';
          t += 'ERP：<b>' + f2(erpOf(o)) + '%</b><br/>';
          t += 'PE(TTM)：' + f2(o.pe) + ' 倍<br/>';
          t += '盈利收益率：' + f2(o.ey) + '%<br/>';
          t += '10Y 国债：' + f2(o.bond, 3) + '%<br/>';
          t += '指数点位：' + f2(o.close, 0);
          return t;
        }
      },
      xAxis: {
        type: 'category', data: xs, boundaryGap: false,
        axisLine: { lineStyle: { color: C.line } }, axisTick: { show: false },
        axisLabel: { color: C.ink3, fontSize: 10.5, interval: yearly }
      },
      yAxis: [
        {
          type: 'value', scale: true,
          axisLine: { show: false }, axisTick: { show: false },
          splitLine: { lineStyle: { color: '#f2efe9' } },
          axisLabel: { color: C.ink3, fontSize: 11, formatter: '{value}%' }
        },
        {
          type: 'value', scale: true, show: S.showIdx,
          axisLine: { show: false }, axisTick: { show: false }, splitLine: { show: false },
          axisLabel: { color: C.ink4, fontSize: 10.5, formatter: function (v) { return v >= 10000 ? (v / 10000).toFixed(1) + '万' : v; } }
        }
      ],
      series: seriesOpt
    }, true);

    /* 拆解图 */
    getChart('chart-decomp').setOption({
      grid: { left: 52, right: 30, top: 42, bottom: 34 },
      legend: { left: 52, top: 4, itemWidth: 14, itemHeight: 8, itemGap: 20, textStyle: { color: C.ink3, fontSize: 11 } },
      tooltip: {
        trigger: 'axis', axisPointer: { type: 'line', lineStyle: { color: C.ink4 } },
        formatter: function (ps) {
          var o = view[ps[0].dataIndex];
          return '<b>' + o.d + '</b><br/>盈利收益率 1/PE：' + f2(o.ey) + '%<br/>10Y 国债：' +
            f2(o.bond, 3) + '%<br/>利差 ERP：<b>' + f2(o.ey - o.bond) + '%</b>';
        }
      },
      xAxis: {
        type: 'category', data: xs, boundaryGap: false,
        axisLine: { lineStyle: { color: C.line } }, axisTick: { show: false },
        axisLabel: { color: C.ink3, fontSize: 10.5, interval: yearly }
      },
      yAxis: {
        type: 'value', scale: true,
        axisLine: { show: false }, axisTick: { show: false },
        splitLine: { lineStyle: { color: '#f2efe9' } },
        axisLabel: { color: C.ink3, fontSize: 11, formatter: '{value}%' }
      },
      series: [
        {
          name: '10年期国债', type: 'line', stack: 'band', showSymbol: false, z: 3,
          data: view.map(function (o) { return o.bond; }),
          lineStyle: { width: 1.6, color: C.sell }, itemStyle: { color: C.sell },
          areaStyle: { color: 'rgba(192,68,42,.16)' }
        },
        {
          name: '盈利收益率（蓝带顶边）', type: 'line', stack: 'band', showSymbol: false, z: 4,
          data: view.map(function (o) { return o.ey - o.bond; }),
          lineStyle: { width: 2.2, color: C.acc }, itemStyle: { color: C.acc },
          areaStyle: { color: 'rgba(44,95,138,.18)' }
        }
      ]
    }, true);

    /* ---- 曲线读数解读：图上每条线、每个标注都是一条可翻译的信息 ---- */
    var eNow = ea[ea.length - 1], ppNow = pct(ea, eNow), sgNow = signal(ppNow);
    var oLast = view[view.length - 1], oFirst = view[0];
    var mAll = mean(s.map(erpOf));
    var p40 = quantile(ea, 40);
    var winLabel = S.win > 0 ? '近 ' + (S.win / 12) + ' 年窗口（' + view.length + ' 个月）' : '全样本（' + view.length + ' 个月）';
    var idxChg = oLast.close / oFirst.close * 100 - 100, erpChg = eNow - ea[0];
    var combo;
    if (idxChg >= 0 && erpChg >= 0) combo = '盈利下滑快于股价 → 靠估值扩张';
    else if (idxChg >= 0 && erpChg < 0) combo = '股价涨得比盈利快 → 估值被抬高';
    else if (idxChg < 0 && erpChg >= 0) combo = '杀估值 → 盈利更稳，股票变便宜';
    else combo = '盈利下滑快于股价 → 便宜未必安全';

    var cv = buyVerdict(S.idx, ppNow, entryAssessment(S.idx, S.win));
    setGuide('curve-read', [
      {
        k: '当前 ERP <b>' + f2(eNow) + '%</b>（右端圆点）',
        m: (S.bondMode === 'neutral'
          ? '当前是「利率中性化」口径：10Y 国债固定为全样本均值 ' + f2(BOND_MEAN) + '%，剔除后来利率下行对利差的抬升；对应实际口径 ERP 为 ' + f2(oLast.erp) + '%。'
          : '蓝线是实际口径 ERP = 盈利收益率 ' + f2(oLast.ey) + '% − 10 年国债 ' + f2(oLast.bond, 3) + '%。数值越高，股票相对债券越便宜。') +
          ' 蓝线右端越向上，风险补偿越厚。',
        v: cv,
        c: cv.w + ' · 分位 ' + f2(ppNow, 1) + '% · 较均值 ' + (eNow >= m ? '+' : '−') + f2(Math.abs(eNow - m)) + ' pp'
      },
      {
        k: '均值线 <b>' + f2(m) + '%</b>（灰虚线）',
        m: winLabel + '内所有月份 ERP 的平均值，也就是这段时间的「历史中枢」。它只描述过去，不是公允价值，也不保证会回归。',
        v: cv,
        c: (eNow >= m ? '高于中枢 ' : '低于中枢 ') + f2(Math.abs(eNow - m)) + ' pp → 比窗口典型水平' + (eNow >= m ? '便宜' : '贵')
      },
      {
        k: '标准差 σ <b>' + f2(d) + '</b> · 区间 <b>' + f2(m - d) + '% ~ ' + f2(m + d) + '%</b>',
        m: 'σ 是 ERP 在窗口内的典型波动幅度：约 2/3 的月份落在「均值 ±1σ」之间。±1σ 是「算不算异常」的经验边界，不是买卖线。',
        v: cv,
        c: (eNow > m + d ? '高于 +1σ（+' + f2((eNow - m) / d) + 'σ）→ 偏极端，便宜'
          : eNow < m - d ? '低于 −1σ（−' + f2((m - eNow) / d) + 'σ）→ 偏极端，贵'
            : '±1σ 内（' + (eNow >= m ? '+' : '−') + f2(Math.abs(eNow - m) / d) + 'σ）→ 正常波动')
      },
      {
        k: '80 分位线 <b>' + f2(p80) + '%</b>（红线）',
        m: '窗口内只有 20% 的月份 ERP 高过这条线；同时它也是建仓判断页默认的「ERP 买入线」（80 分位，可在建仓提示页调整）。',
        v: cv,
        c: (ppNow >= 80 ? '已站上买入线（+' + f2(Math.max(0, eNow - p80)) + ' pp）→ 高分位观察区'
          : (p80 - eNow < 0.005 ? '临界未站上（差 <0.01 pp）'
            : '距买入线还差 <b>' + f2(p80 - eNow) + ' pp</b> → 未触发'))
      },
      {
        k: '20 分位线 <b>' + f2(p20) + '%</b>（绿线）',
        m: '窗口内只有 20% 的月份 ERP 低于这条线，代表偏贵的一侧（比默认的 40 分位卖出线更极端）。',
        v: cv,
        c: (ppNow <= 20 ? '已跌破 20 分位线 → 最贵 20% 时段'
          : ppNow < 40 ? '低于 40 分位卖出线 → 偏贵，宜降仓' : '高于 40 分位卖出线 → 未到偏贵区')
      },
      {
        k: '指数点位 <b>' + f2(oLast.close, 0) + '</b>（灰线 · 右轴）',
        m: '同一时间的指数收盘点数，只为对照用，不参与 ERP 计算。窗口内：点位 ' + f2(oFirst.close, 0) + ' → ' + f2(oLast.close, 0) +
          '（' + (idxChg >= 0 ? '+' : '') + f2(idxChg, 1) + '%），ERP ' + f2(ea[0]) + '% → ' + f2(eNow) + '%（' + sgnTxt(erpChg) + '）。',
        v: cv,
        c: combo + (S.showIdx ? '' : '（未叠加点位）')
      },
      {
        k: '换窗口 / 换口径会改变什么',
        m: '均值、σ、分位都只在所选窗口内有意义：窗口越短，越容易被最近一轮行情带偏。切「利率中性化」后，ERP = 盈利收益率 − 全样本国债均值 ' + f2(BOND_MEAN) + '%，可与高利率年代比较。',
        v: cv,
        c: '当前：' + winLabel + ' · ' + (S.bondMode === 'neutral' ? '利率中性化' : '实际利率') + ' → 以 10 年窗口为主'
      }
    ]);

    /* ---- 拆解图解读 ---- */
    var eyM = mean(view.map(function (o) { return o.ey; }));
    var bondM = mean(view.map(function (o) { return o.bond; }));
    var erpM = eyM - bondM;
    var eyNow = oLast.ey, bondNow = oLast.bond, erpRealNow = eyNow - bondNow;
    setGuide('decomp-read', [
      {
        k: '蓝带顶边 = 盈利收益率 <b>' + f2(eyNow) + '%</b>',
        m: '= 1 ÷ PE(TTM) ' + f2(oLast.pe) + ' 倍。含义：每 100 元市值背后每年对应 ' + f2(eyNow) + ' 元盈利；数值越高，股票越便宜。',
        v: cv,
        c: '较均值 ' + (eyNow >= eyM ? '+' : '−') + f2(Math.abs(eyNow - eyM)) + ' pp → 盈利端' + (eyNow >= eyM ? '加分' : '拖后腿')
      },
      {
        k: '红带高度 = 10 年国债 <b>' + f2(bondNow, 3) + '%</b>',
        m: '无风险利率，是持有股票的「机会成本」：它越低，股票的盈利收益率相对越有吸引力。',
        v: cv,
        c: (bondNow <= bondM ? '低于均值 ' + f2(bondM - bondNow) + ' pp → 低利率贡献约 +' + f2(bondM - bondNow) + ' pp'
          : '高于均值 ' + f2(bondNow - bondM) + ' pp → 利率在压低利差')
      },
      {
        k: '蓝带高度 = ERP <b>' + f2(erpRealNow) + '%</b>',
        m: '= 盈利收益率 − 10 年国债，即两条带子的高度差，就是「股债利差」。',
        v: cv,
        c: '较均值 ' + (erpRealNow >= erpM ? '+' : '−') + f2(Math.abs(erpRealNow - erpM)) + ' pp → 蓝带' + (erpRealNow >= erpM ? '更厚' : '更薄')
      },
      {
        k: '总高度 = 盈利收益率 <b>' + f2(eyNow) + '%</b>',
        m: '红带 + 蓝带 = 盈利收益率（1/PE）：可以理解为「国债收益 + 风险补偿」两部分之和。',
        v: cv,
        c: '无风险 ' + f2(bondNow / eyNow * 100, 0) + '% · 风险补偿 ' + f2(erpRealNow / eyNow * 100, 0) + '% → ' +
          (bondNow / eyNow > 0.25 ? '对利率敏感' : '风险溢价为主')
      }
    ]);

    /* 最近 12 期表 */
    var last = view.slice(-12).reverse();
    var th = '<thead><tr><th>月份</th><th class="num">指数点位</th><th class="num">PE(TTM)</th>' +
      '<th class="num">盈利收益率</th><th class="num">10Y国债</th><th class="num">ERP</th><th class="num">窗口分位</th></tr></thead><tbody>';
    last.forEach(function (o) {
      var pp = pct(ea, erpOf(o));
      th += '<tr><td>' + o.d + '</td><td class="num">' + f2(o.close, 0) + '</td><td class="num">' + f2(o.pe) +
        '</td><td class="num">' + f2(o.ey) + '%</td><td class="num">' + f2(o.bond, 3) + '%</td>' +
        '<td class="num"><b>' + f2(erpOf(o)) + '%</b></td><td class="num">' + f2(pp, 1) + '%</td></tr>';
    });
    document.getElementById('tbl-recent').innerHTML = th + '</tbody>';
  }

  /* ================= 03 分位与信号 ================= */
  function renderSignal() {
    var p = curPct(S.idx, S.win), sg = signal(p);
    var b = S.thr.buy, s = S.thr.sell;
    renderEntryFocus();
    renderEntryMatrix();
    var lo = Math.max(5, s - 20);
    var zones = [
      { from: 0, to: lo, col: '#8f2c1a', t: '极度高估' },
      { from: lo, to: s, col: '#c0442a', t: '中性偏空' },
      { from: s, to: 50, col: '#9a6a14', t: '中性偏弱' },
      { from: 50, to: b, col: '#66701f', t: '中性偏强' },
      { from: b, to: 100, col: '#1a7f5a', t: '低估 · 加仓' }
    ];
    var rh = '<div class="ruler-mark" style="left:' + p + '%"><span>' + f2(p, 1) + '%</span></div>' +
      '<div class="ruler-bands">';
    zones.forEach(function (z) {
      var w = z.to - z.from;
      if (w <= 0) return;
      rh += '<div class="ruler-band" style="width:' + w + '%;background:' + z.col + '">' + z.t + '</div>';
    });
    rh += '</div>';
    rh += '<div class="ruler-scale"><span>0 · 极度高估</span><span>25</span><span>50</span><span>75</span><span>100 · 极度低估</span></div>';
    document.getElementById('ruler').innerHTML = rh;

    document.getElementById('thr-row').innerHTML =
      '<div class="thr"><div class="thr-h"><span>买入阈值（严入）</span><b>' + b + ' 分位</b></div>' +
      '<input type="range" id="thr-buy" min="50" max="95" value="' + b + '"></div>' +
      '<div class="thr"><div class="thr-h"><span>卖出阈值（宽出）</span><b>' + s + ' 分位</b></div>' +
      '<input type="range" id="thr-sell" min="5" max="45" value="' + s + '"></div>' +
      '<div class="thr"><div class="thr-h"><span>盈利端二次确认</span><b>' + S.thr.ey + ' 分位</b></div>' +
      '<input type="range" id="thr-ey" min="40" max="90" step="5" value="' + S.thr.ey + '"></div>';
    document.getElementById('thr-buy').addEventListener('input', function () {
      S.thr.buy = +this.value; renderSignal(); renderOverview();
    });
    document.getElementById('thr-sell').addEventListener('input', function () {
      S.thr.sell = +this.value; renderSignal(); renderOverview();
    });
    document.getElementById('thr-ey').addEventListener('input', function () {
      S.thr.ey = +this.value; renderSignal(); renderOverview();
    });

    var o = cur(S.idx);
    document.getElementById('sig-out').innerHTML =
      '<div class="sigbox ' + sg.c + '">' +
      '<div class="k">' + NAMES[S.idx] + ' · 当前信号</div>' +
      '<div class="t">' + sg.t + '</div>' +
      '<div class="d">ERP ' + f2(curErp(S.idx)) + '%　分位 ' + pctTxt(p) + '<br>' + sg.d + '</div>' +
      '</div>' +
      '<div style="display:grid;grid-template-columns:repeat(3,1fr);gap:10px;margin-top:14px">' +
      ['PE(TTM) ' + f2(o.pe) + ' 倍', '股息率 ' + f2(o.dy) + '%', '点位 ' + f2(o.close, 0)].map(function (t) {
        // 用类而非内联色，深浅主题都由 CSS 控制
        return '<div class="signal-tile">' + t + '</div>';
      }).join('') + '</div>';

    var wins = [[36, '近 3 年'], [60, '近 5 年'], [120, '近 10 年'], [0, '全样本']];
    var wh = '<table class="tbl"><thead><tr><th>窗口</th><th class="num">利差均值</th><th class="num">当前分位</th><th>信号</th></tr></thead><tbody>';
    wins.forEach(function (w) {
      var arr = erpArr(S.idx, w[0]), pp = pct(arr, curErp(S.idx)), g = signal(pp);
      wh += '<tr><td>' + w[1] + '</td><td class="num">' + f2(mean(arr)) + '%</td>' +
        '<td class="num"><b>' + f2(pp, 1) + '%</b></td>' +
        '<td class="' + (g.c === 'buy' ? 'g' : g.c === 'sell' ? 'r' : 'y') + '">' + g.t + '</td></tr>';
    });
    document.getElementById('win-tbl').innerHTML = wh + '</tbody>';

    var mh = '<thead><tr><th>指数</th><th class="num">当前 ERP</th><th class="num">3年</th><th class="num">5年</th>' +
      '<th class="num">10年</th><th class="num">全样本</th><th>10年分位信号</th></tr></thead><tbody>';
    KEYS.forEach(function (k) {
      var e = curErp(k), g = signal(curPct(k, 120));
      mh += '<tr><td><b>' + NAMES[k] + '</b></td><td class="num">' + f2(e) + '%</td>';
      [36, 60, 120, 0].forEach(function (w) {
        mh += '<td class="num">' + f2(pct(erpArr(k, w), e), 1) + '%</td>';
      });
      mh += '<td class="' + (g.c === 'buy' ? 'g' : g.c === 'sell' ? 'r' : 'y') + '">' + g.t + '</td></tr>';
    });
    document.getElementById('tbl-matrix').innerHTML = mh + '</tbody>';

    /* 分位尺 / 信号数值解读 */
    var arrW = erpArr(S.idx, S.win), mW = mean(arrW);
    var belowN = Math.round(p / 100 * arrW.length);
    var asmt = entryAssessment(S.idx, S.win);
    var winTxt = S.win > 0 ? '近 ' + (S.win / 12) + ' 年' : '全样本';
    var ssV = buyVerdict(S.idx, p, asmt);
    setGuide('sig-read', [
      {
        k: '当前分位 <b>' + f2(p, 1) + '%</b>（刻度尺黑标）',
        m: '在「' + winTxt + ' ' + arrW.length + ' 个月」里，有 ' + belowN + ' 个月份的 ERP 比现在低。分位 90% = 比这段历史 90% 的时间都便宜；它是位置，不是涨幅预测。',
        v: ssV,
        c: '分位 ' + f2(p, 1) + '% → ' + sg.t + (p >= b ? '（已到买入线）' : p < s ? '（已破卖出线）' : '（未到买入线）')
      },
      {
        k: '当前 ERP <b>' + f2(curErp(S.idx)) + '%</b>（= 盈利收益率 ' + f2(o.ey) + '% − 10Y ' + f2(o.bond, 3) + '%）',
        m: '分位 50% 对应窗口均值 ' + f2(mW) + '%，这是同一窗口内的「中位水平」参考。',
        v: ssV,
        c: '较窗口均值 ' + (curErp(S.idx) >= mW ? '+' : '−') + f2(Math.abs(curErp(S.idx) - mW)) + ' pp → ' + (curErp(S.idx) >= mW ? '偏便宜' : '偏贵')
      },
      {
        k: '买入阈值 <b>' + b + ' 分位</b>',
        m: '分位 ≥ ' + b + '% 才进入「低估 · 可评估加仓」区（「严入」）；默认 ' + S.thr.buy + ' 是经验线，不是回测最优，可在下方滑块调整。',
        v: ssV,
        c: (p >= b ? '已触发（+' + f2(p - b, 1) + ' pp）→ 可评估分批' : '未触发 · 还差 <b>' + f2(b - p, 1) + ' pp</b>')
      },
      {
        k: '卖出阈值 <b>' + s + ' 分位</b>',
        m: '分位 < ' + s + '% 表示股票相对债券的吸引力明显转弱（「宽出」），提示降低权益仓位、增配固收。',
        v: ssV,
        c: (p < s ? '已触发（低 ' + f2(s - p, 1) + ' pp）→ 偏贵，宜降仓' : '未触发 · 高出 ' + f2(p - s, 1) + ' pp')
      },
      {
        k: '盈利端二次确认 <b>' + S.thr.ey + ' 分位</b>（当前盈利收益率分位 ' + f2(asmt.pEy, 1) + '%）',
        m: '不只要求利差高，还要求盈利收益率（1/PE）自身处在自身历史的 ≥ ' + S.thr.ey + ' 分位，用来排除「只因利率低才显得利差高」的分母幻觉。',
        v: ssV,
        c: '盈利端 ' + (asmt.pEy >= S.thr.ey ? '✓' : '✗') + ' · 利率贡献 ' + f2(Math.max(0, asmt.rateShare), 0) + '% → <b>' + asmt.label + '</b>'
      }
    ]);
  }

  /* ================= 04 配置建议 ================= */
  var RISK = {
    conservative: { base: 25, slope: 0.40, name: '保守型' },
    balanced: { base: 45, slope: 0.60, name: '均衡型' },
    aggressive: { base: 60, slope: 0.80, name: '进取型' }
  };
  function allocOf(p, risk) {
    var r = RISK[risk];
    var v = r.base + r.slope * (p - 50);
    return Math.max(0, Math.min(100, v));
  }
  function renderAlloc() {
    var p = curPct(S.idx, S.win);
    var eq = allocOf(p, S.risk);
    var r = RISK[S.risk];
    var bondPct = Math.max(0, 100 - eq - 10);
    document.getElementById('alloc-out').innerHTML =
      '<div class="alloc-big"><div class="alloc-num">' + f2(eq, 0) + '<em>%</em></div>' +
      '<div class="alloc-split"><div style="font-size:12px;color:#8b929c;margin-bottom:8px">' +
      NAMES[S.idx] + ' 当前分位 ' + f2(p, 1) + '%　·　' + r.name + '　·　信号 ' + signal(p).t + '</div>' +
      '<div class="alloc-bar"><i style="width:' + eq + '%;background:#2c5f8a"></i>' +
      '<i style="width:' + bondPct + '%;background:#c9a227"></i>' +
      '<i style="width:' + (100 - eq - bondPct) + '%;background:#cfcac0"></i></div>' +
      '<div class="alloc-legend"><span><s style="background:#2c5f8a"></s>权益 ' + f2(eq, 0) + '%</span>' +
      '<span><s style="background:#c9a227"></s>债券 ' + f2(bondPct, 0) + '%</span>' +
      '<span><s style="background:#cfcac0"></s>现金 ' + f2(100 - eq - bondPct, 0) + '%</span></div></div></div>' +
      '<p style="font-size:12.5px;color:var(--ink2);line-height:1.85;padding-top:14px;border-top:1px dashed var(--line2)">' +
      '仓位公式：<span class="mono" style="font-size:11.5px">' + r.base + '% + ' + r.slope + ' × (分位 − 50)</span>，' +
      '裁剪在 0–100%。分位 50 对应基准仓位 ' + r.base + '%，分位 80 对应 ' + f2(allocOf(80, S.risk), 0) +
      '%，分位 20 对应 ' + f2(allocOf(20, S.risk), 0) + '%。这是刻度尺，不是预测器。</p>' +
      '<div style="display:grid;grid-template-columns:repeat(3,1fr);gap:10px;margin-top:14px;padding-top:14px;border-top:1px dashed #efece6">' +
      '<div><div style="font-size:10.5px;color:#8b929c">当前分位</div>' +
      '<div style="font-size:17px;font-weight:600;margin-top:2px">' + f2(p, 1) + '%</div></div>' +
      '<div><div style="font-size:10.5px;color:#8b929c">距买入阈值</div>' +
      '<div style="font-size:17px;font-weight:600;margin-top:2px;color:' + (p >= S.thr.buy ? C.buy : C.ink) + '">' +
      (p >= S.thr.buy ? '已触发' : f2(S.thr.buy - p, 1) + ' pp') + '</div></div>' +
      '<div><div style="font-size:10.5px;color:#8b929c">距卖出阈值</div>' +
      '<div style="font-size:17px;font-weight:600;margin-top:2px;color:' + (p < S.thr.sell ? C.sell : C.ink) + '">' +
      (p < S.thr.sell ? '已触发' : f2(p - S.thr.sell, 1) + ' pp') + '</div></div>' +
      '</div>';

    var pts = [];
    for (var i = 0; i <= 100; i += 1) { pts.push([i, +allocOf(i, S.risk).toFixed(1)]); }
    getChart('chart-alloc').setOption({
      grid: { left: 52, right: 30, top: 22, bottom: 46 },
      xAxis: {
        type: 'value', min: 0, max: 100, name: '分位(%)',
        nameLocation: 'middle', nameGap: 26, nameTextStyle: { color: C.ink3, fontSize: 11 },
        axisLine: { lineStyle: { color: C.line } }, axisTick: { show: false },
        splitLine: { show: false },
        axisLabel: { color: C.ink3, fontSize: 10.5 }
      },
      yAxis: {
        type: 'value', max: 100,
        axisLine: { show: false }, axisTick: { show: false }, splitLine: { lineStyle: { color: '#f2efe9' } },
        axisLabel: { color: C.ink3, fontSize: 10.5, formatter: '{value}%' }
      },
      tooltip: {
        trigger: 'axis',
        formatter: function (ps) { return '分位 ' + ps[0].value[0] + '%<br/>建议权益仓位：<b>' + ps[0].value[1] + '%</b>'; }
      },
      series: [{
        type: 'line', data: pts, showSymbol: false, smooth: false,
        lineStyle: { width: 2.2, color: C.acc }, itemStyle: { color: C.acc },
        areaStyle: { color: 'rgba(44,95,138,.10)' },
        markLine: {
          silent: true, symbol: 'none', z: 2,
          lineStyle: { color: C.sell, type: 'dashed', width: 1.2 },
          label: { formatter: '当前分位 ' + f2(p, 1) + '%', position: 'end', fontSize: 10, color: C.sell },
          data: [{ xAxis: p }]
        },
        markPoint: {
          symbol: 'circle', symbolSize: 9, z: 5,
          data: [{ coord: [p, +allocOf(p, S.risk).toFixed(1)] }],
          itemStyle: { color: C.sell, borderColor: '#fff', borderWidth: 2 },
          label: { show: false }
        }
      }]
    }, true);

    var cashPct = 100 - eq - bondPct;
    var rawEq = r.base + r.slope * (p - 50);
    var aV = buyVerdict(S.idx, p, entryAssessment(S.idx, S.win));
    setGuide('alloc-read', [
      {
        k: '当前分位 <b>' + f2(p, 1) + '%</b> → 建议权益仓位 <b>' + f2(eq, 0) + '%</b>',
        m: '公式：基准 ' + r.base + '% + 斜率 ' + r.slope + ' × (分位 − 50) = ' + r.base + ' + ' + r.slope + ' × ' + f2(p - 50, 1) +
          ' = ' + f2(rawEq, 1) + '%，再裁剪到 0–100%。含义：分位越高（越便宜），允许拿的权益仓位越高。',
        v: aV,
        c: '权益 ' + f2(eq, 0) + '% · 债券 ' + f2(bondPct, 0) + '% · 现金 ' + f2(cashPct, 0) + '%'
      },
      {
        k: '刻度的三个代表点：分位 20 / 50 / 80',
        m: r.name + '的斜率为 ' + r.slope + '：分位每变动 10 个点，权益仓位变动 ' + f2(r.slope * 10, 0) + ' pp。斜率越陡，越敢在便宜时重仓、贵时轻仓。',
        v: aV,
        c: '分位 20/50/80 → ' + f2(allocOf(20, S.risk), 0) + '% / ' + f2(allocOf(50, S.risk), 0) + '% / ' + f2(allocOf(80, S.risk), 0) + '%（' + r.name + '）'
      },
      {
        k: '距买入阈值 <b>' + (p >= S.thr.buy ? '已触发' : f2(S.thr.buy - p, 1) + ' pp') + '</b> · 距卖出阈值 <b>' + (p < S.thr.sell ? '已触发' : f2(p - S.thr.sell, 1) + ' pp') + '</b>',
        m: '把当前分位与建仓提示页设定的阈值（买入 ' + S.thr.buy + ' 分位、卖出 ' + S.thr.sell + ' 分位）直接相减，单位是「分位百分点」。',
        v: aV,
        c: '买入线' + (p >= S.thr.buy ? '已触发（+' + f2(p - S.thr.buy, 1) + ' pp）' : '还差 ' + f2(S.thr.buy - p, 1) + ' pp') +
          ' · 卖出线' + (p < S.thr.sell ? '已触发（−' + f2(S.thr.sell - p, 1) + ' pp）' : '还有 ' + f2(p - S.thr.sell, 1) + ' pp')
      },
      {
        k: '仓位刻度尺这张图怎么看',
        m: '横轴是分位（0–100），纵轴是对应的建议权益仓位（0–100%）；蓝线是换算关系，绿虚线标出当前分位，绿点 = 当前建议仓位。',
        v: aV,
        c: '当前分位 ' + f2(p, 1) + '% → 仓位 ' + f2(eq, 0) + '%'
      }
    ]);

    /* 回测（序列较短时自动缩短起点，避免样本为 0） */
    var s = closedSeries(S.idx), out = [];
    var btStart = Math.min(60, Math.max(24, Math.floor(s.length * 0.35)));
    for (var j = btStart; j < s.length - 12; j++) {
      var w = s.slice(Math.max(0, j - 120), j).map(erpOf);
      var pp = pct(w, erpOf(s[j]));
      var fwd = forwardReturn(s,j,12);
      if (fwd === null) continue;
      out.push({ p: pp, r: fwd });
    }
    var buckets = [[0, 20], [20, 40], [40, 60], [60, 80], [80, 100]];
    var agg = buckets.map(function (b) {
      var xs2 = out.filter(function (x) { return x.p >= b[0] && x.p < (b[1] === 100 ? 101 : b[1]); });
      var rr = xs2.map(function (x) { return x.r; });
      return {
        name: b[0] + '–' + b[1] + '%', n: xs2.length,
        avg: rr.length ? mean(rr) : 0,
        win: rr.length ? rr.filter(function (v) { return v > 0; }).length / rr.length * 100 : 0
      };
    });
    getChart('chart-bt').setOption({
      grid: { left: 56, right: 24, top: 24, bottom: 40 },
      xAxis: {
        type: 'category', data: agg.map(function (a) { return a.name; }),
        axisLine: { lineStyle: { color: C.line } }, axisTick: { show: false },
        axisLabel: { color: C.ink2, fontSize: 11 }
      },
      yAxis: {
        type: 'value',
        axisLine: { show: false }, axisTick: { show: false }, splitLine: { lineStyle: { color: '#f2efe9' } },
        axisLabel: { color: C.ink3, fontSize: 10.5, formatter: '{value}%' }
      },
      tooltip: {
        trigger: 'item',
        formatter: function (p) {
          var a = agg[p.dataIndex];
          return '分位 ' + a.name + '<br/>样本 ' + a.n + ' 个月<br/>未来12月平均收益：<b>' + f2(a.avg, 1) + '%</b><br/>胜率：' + f2(a.win, 0) + '%';
        }
      },
      series: [{
        type: 'bar', barWidth: 42,
        data: agg.map(function (a) {
          return {
            value: a.n ? +a.avg.toFixed(2) : null,
            itemStyle: { color: a.avg >= 0 ? 'rgba(192,68,42,.72)' : 'rgba(26,127,90,.72)', borderRadius: 3 },
            label: { position: a.avg >= 0 ? 'top' : 'bottom' }
          };
        }),
        label: {
          show: true, fontSize: 11, fontWeight: 'bold', color: C.ink,
          formatter: function (p) { return (p.value >= 0 ? '+' : '') + p.value.toFixed(1) + '%'; }
        },
        markLine: { silent: true, symbol: 'none', lineStyle: { color: C.ink4, width: 1, type: 'dashed' }, label: { show: false }, data: [{ yAxis: 0 }] }
      }]
    }, true);

    var bh = '<thead><tr><th>利差分位区间</th><th class="num">样本月数</th><th class="num">未来12月平均收益</th><th class="num">胜率</th><th>读数</th></tr></thead><tbody>';
    agg.forEach(function (a, ai) {
      if (!a.n) {
        bh += '<tr><td>' + a.name + '</td><td class="num">0</td><td colspan="3">无到期样本</td></tr>';
        return;
      }
      var lowSide = ai <= 1;
      var read;
      if (lowSide) read = a.avg < 0 ? '符合预期：分位低时后续收益为负' : '不符合预期：低分位反而录得正收益';
      else if (ai === 4) read = a.avg > 0 ? '高分位样本的平均收益为正' : '不符合预期：高分位反而亏钱';
      else read = a.avg > 0 ? '平均收益为正' : a.avg < 0 ? '平均收益为负' : '平均收益持平';
      bh += '<tr><td><b>' + a.name + '</b></td><td class="num">' + a.n + '</td>' +
        '<td class="num ' + (a.avg >= 0 ? 'r' : 'g') + '">' + (a.avg >= 0 ? '+' : '') + f2(a.avg, 1) + '%</td>' +
        '<td class="num">' + f2(a.win, 0) + '%</td>' +
        '<td style="white-space:normal;color:var(--ink2)">' + read + '</td></tr>';
    });
    document.getElementById('tbl-bt').innerHTML = bh + '</tbody>';
    document.getElementById('bt-hint').textContent =
      '基于真实月度序列的粗检验：每月末计算滚动分位，统计其后 12 个月指数收益。样本 ' + out.length + ' 个月。';

    var aHi = agg[4], aLo = agg[0];
    function btTxt(a) {
      return a.n ? (a.avg >= 0 ? '+' : '') + f2(a.avg, 1) + '%（胜率 ' + f2(a.win, 0) + '%，样本 ' + a.n + ' 个月）' : '无样本';
    }
    var dirOk = aHi.n && aLo.n && aHi.avg > aLo.avg;
    var worstWin = Math.min.apply(null, agg.filter(function (a) { return a.n; }).map(function (a) { return a.win; }));
    setGuide('bt-read', [
      {
        k: '每根柱的高度 = 未来 12 个月平均收益（' + aLo.name + ' ' + btTxt(aLo) + '；' + aHi.name + ' ' + btTxt(aHi) + '）',
        m: '把历史上每个月底按当天的利差分位分进 5 档，再看其后 12 个月指数涨跌幅的平均值。红柱 = 平均上涨，绿柱 = 平均下跌；柱顶数字就是该档平均收益（%）。',
        v: pill(dirOk ? 'mid' : 'no', dirOk ? '方向符合' : '方向不符'),
        c: dirOk ? '高分位 ' + (aHi.avg >= 0 ? '+' : '') + f2(aHi.avg, 1) + '% vs 低分位 ' + (aLo.avg >= 0 ? '+' : '') + f2(aLo.avg, 1) + '% → 方向符合'
          : '高低分位收益无优势 → 分位≠收益保证'
      },
      {
        k: '胜率（下方表格最后一列）',
        m: '该档所有样本月份中，未来 12 个月收益为正的占比；胜率 60% = 10 次里约 6 次上涨，另外 4 次仍下跌。',
        v: pill('mid', '不是保证'),
        c: '最低胜率 ' + f2(worstWin, 0) + '% → 不是每次都涨'
      },
      {
        k: '样本月数 <b>' + out.length + '</b>（柱状图各档 n 之和）',
        m: '每月一个样本，滚动窗口高度重叠，相邻月份观察的是同一段行情；样本越少、某档 n 越小的柱子（如只有几个月）越不可靠。',
        v: pill('mid', '样本有限'),
        c: out.length < 60 ? '仅 ' + out.length + ' 个月 → 只作粗略方向参考' : out.length + ' 个月高度重叠 → 只作方向参考'
      },
      {
        k: '表里的「读数」列',
        m: '对每档收益方向是否符合预期的逐行判断：低分位档应为负、高分位档应为正，中间档只看正负。',
        v: pill('mid', '不改规则'),
        c: '只描述历史，不改规则：仓位仍由分位刻度尺决定。'
      }
    ]);
  }

  /* ================= 06 历史复盘 ================= */
  var HIST_CASES = [
    {
      key: '2014-06', date: '2014-06', label: '2014 年大底', tag: '历史性底部', tagCls: 'g',
      offSeries: true, snapshot: { close: 2165, pe: 8.0, bond: 4.05, erp: 8.2, pct: 99 },
      macro: '2014 年上半年，经济增速下行至 7.4%，PMI 持续在 50 附近徘徊。央行于 2014 年 4 月开始定向降准，货币宽松预期升温。房地产销售大幅下滑，市场情绪极度悲观，沪深300 在 2000 点附近横盘。',
      erpDesc: '沪深300 PE 降至约 8 倍，盈利收益率超过 12%，10 年期国债约 4.05%，ERP 达到 8.2%——为 2016 年以来最高值。分位接近 100%。',
      action: '信号在 2014 年 4-6 月持续触发，7 月开始降息预期进一步升温，11 月央行正式降息，牛市启动。',
      outcome: '其后 6 个月沪深300 上涨 +44.3%，12 个月上涨 +151.1%（至 2015 年 6 月牛市顶）。这是利差信号最成功的案例之一——但极值持续了约 5 个月才真正启动。',
      lesson: '利差到了极值不等于立刻涨，但耐心等待的回报极为丰厚。这也是「极值可以持续很久」的典型。',
      ret3m: '+19.3%', ret6m: '+44.3%', ret12m: '+151.1%', ret24m: '+32.7%'
    },
    {
      key: '2015-06', date: '2015-06', label: '2015 年牛市顶', tag: '历史性顶部', tagCls: 'r',
      offSeries: true, snapshot: { close: 4473, pe: 18.4, bond: 3.6, erp: 1.8, pct: 1 },
      macro: '杠杆牛市到达顶点。创业板 PE 超 100 倍，沪深300 PE 约 18 倍。场外配资规模庞大，监管开始清查。6 月 15 日开始大规模去杠杆，千股跌停频发。',
      erpDesc: '沪深300 PE 约 18.4 倍，盈利收益率仅 5.4%，10 年期国债约 3.6%，ERP 降至 1.8%——为 2016 年以来最低值。分位接近 0%。',
      action: '利差信号在 2015 年 3-6 月持续给出「极度高估」。但市场情绪亢奋，几乎无人理会。',
      outcome: '其后 3 个月沪深300 暴跌 -33.1%，12 个月仍亏损 -34.3%。千股跌停、国家队入场救市，成为中国股市最惨烈的记忆之一。',
      lesson: '利差极低分位是有效的顶部预警——但市场可以在极低分位维持几个月才崩。顶部信号比底部信号更难精确择时。',
      ret3m: '-33.1%', ret6m: '-45.7%', ret12m: '-34.3%', ret24m: '-16.8%'
    },
    {
      key: '2018-12', date: '2018-12', label: '2018 年贸易摩擦底', tag: '周期底部', tagCls: 'g',
      macro: '中美贸易摩擦持续升级，经济增速下行。社融增速大幅放缓，信用违约频发。股权质押风险暴露，市场恐慌情绪浓厚。10 月政策开始转向，但市场信心恢复缓慢。',
      erpDesc: '沪深300 PE 降至约 10.5 倍，盈利收益率约 9.5%，10 年期国债约 3.3%，ERP 达到 6.2%。10 年分位约 88%。',
      action: '利差信号在 2018 年 10 月就开始进入高分位区，但指数底部直到 12 月才确认，滞后约 2 个月。2019 年 1 月社融大超预期，春季行情启动。',
      outcome: '其后 3 个月上涨 +28.6%，12 个月上涨 +36.1%。春季行情快速且猛烈，但很多投资者在 10-11 月的恐慌中离场，错过了反弹。',
      lesson: '利差见顶先于指数见底，中间有 1-3 个月滞后。在分位已经很高时恐慌卖出，往往是最大的错误。',
      ret3m: '+28.6%', ret6m: '+27.2%', ret12m: '+36.1%', ret24m: '+52.5%'
    },
    {
      key: '2020-03', date: '2020-03', label: '2020 年疫情底', tag: '事件型底部', tagCls: 'g',
      macro: '新冠疫情全球爆发，恐慌情绪极度。美股 10 天内 4 次熔断，全球市场同步暴跌。国内春节后开盘即大幅低开，3 月随海外恐慌二次探底。',
      erpDesc: '沪深300 PE 约 11.5 倍，盈利收益率约 8.7%，10 年期国债约 2.6%，ERP 达到 6.1%。10 年分位约 82%。',
      action: '利差信号在 3 月中下旬触发，但这次市场恢复极快——美联储无限量 QE + 国内复工复产推进，V 型反弹。',
      outcome: '其后 3 个月上涨 +17.7%，12 个月上涨 +30.3%。核心资产（白酒、医药、新能源）在 2020 年下半年走出结构性行情。',
      lesson: '事件型底部的利差信号来得快去得也快。如果等「信号更明确」再进，可能错过最快的反弹阶段。',
      ret3m: '+17.7%', ret6m: '+26.2%', ret12m: '+30.3%', ret24m: '+18.4%'
    },
    {
      key: '2021-02', date: '2021-02', label: '2021 年核心资产顶', tag: '结构性顶部', tagCls: 'r',
      macro: '「茅指数」「宁组合」带领核心资产估值达历史高位。公募基金抱团严重，头部公司 PE 普遍超 60 倍。通胀预期升温，美债收益率快速上行。',
      erpDesc: '沪深300 PE 约 16.5 倍，盈利收益率约 6.1%，10 年期国债约 3.2%，ERP 降至 2.9%。10 年分位约 12%。',
      action: '利差信号给出「偏高估」提示，但分位未到极端低位（不像 2015 年的 0%），因此信号强度不如 2015 年明确。',
      outcome: '其后 3 个月下跌 -14.3%，12 个月下跌 -20.1%。核心资产抱团瓦解，但周期股反而走强——市场风格剧烈切换，而非全面崩盘。',
      lesson: '不是所有顶部都像 2015 年那样利差到极端低位。结构性高估时，利差信号可能偏弱——需要结合成分股估值离散度判断。',
      ret3m: '-14.3%', ret6m: '-17.8%', ret12m: '-20.1%', ret24m: '-13.6%'
    },
    {
      key: '2024-02', date: '2024-02', label: '2024 年流动性危机底', tag: '政策底', tagCls: 'g',
      macro: '雪球产品集中敲入、量化 DMA 策略爆仓、微盘股崩跌，流动性危机蔓延。监管紧急限制做空、汇金入市购买 ETF。市场在最恐慌时出现政策底。',
      erpDesc: '沪深300 PE 约 10.8 倍，盈利收益率约 9.3%，10 年期国债约 2.35%，ERP 达到 6.9%。10 年分位约 90%。',
      action: '利差信号在 2024 年 1 月就已进入高分位，2 月流动性危机加速出清后，政策强力介入，市场快速反弹。',
      outcome: '其后 3 个月上涨 +12.4%，至 2024 年 11 月受政策刺激进一步加速。但后续走势分化严重，小盘股恢复缓慢。',
      lesson: '流动性危机型底部的利差信号有效，但恢复路径不对称——大盘蓝筹先涨，中小盘可能长期低迷。',
      ret3m: '+12.4%', ret6m: '+18.9%', ret12m: '+22.7%', ret24m: '—'
    }
  ];

  var S_HIST = { idx: 'hs300', activeCase: 0 };

  function renderHistory() {
    var key = S_HIST.idx;
    var s = series(key);
    var erps = s.map(erpOf);
    var m = mean(erps), d = sd(erps);
    var p20 = quantile(erps, 20), p80 = quantile(erps, 80);
    var xs = s.map(function (o) { return o.d.slice(2).replace('-', '/'); });

    document.getElementById('hist-curve-title').textContent = NAMES[key] + ' ERP 全景与关键时点';
    document.getElementById('hist-table-hint').textContent = NAMES[key] + ' 口径 · 10 年滚动分位';
    document.getElementById('hist-dist-hint').textContent = NAMES[key] + ' 全样本 ' + s.length + ' 个月 · 纵轴为出现月数';

    /* 全景 ERP 曲线 + 关键时点标注 */
    var markLines = [
      { yAxis: m, lineStyle: { color: C.ink3, type: 'dashed', width: 1 }, label: { formatter: '均值 ' + f2(m), position: 'insideStartTop', fontSize: 10, color: C.ink3 } },
      { yAxis: m + d, lineStyle: { color: C.ink4, type: 'dotted', width: 1 }, label: { formatter: '+1σ', position: 'insideStartTop', fontSize: 10, color: C.ink4 } },
      { yAxis: m - d, lineStyle: { color: C.ink4, type: 'dotted', width: 1 }, label: { formatter: '−1σ', position: 'insideStartBottom', fontSize: 10, color: C.ink4 } },
      { yAxis: p80, lineStyle: { color: 'rgba(187,75,67,.5)', width: 1 }, label: { formatter: '80分位', position: 'insideEndTop', fontSize: 10, color: C.buy } },
      { yAxis: p20, lineStyle: { color: 'rgba(24,116,95,.5)', width: 1 }, label: { formatter: '20分位', position: 'insideEndBottom', fontSize: 10, color: C.sell } }
    ];
    var markPoints = HIST_CASES.map(function (c) {
      var i = s.findIndex(function (o) { return o.d === c.date; });
      if (i < 0) return null;
      return {
        coord: [i, erpOf(s[i])],
        symbol: 'pin', symbolSize: 38,
        itemStyle: { color: c.tagCls === 'g' ? C.buy : c.tagCls === 'r' ? C.sell : C.warn },
        label: { show: true, fontSize: 9, color: '#fff', formatter: c.label.slice(0, 4), fontWeight: 'bold' }
      };
    }).filter(Boolean);

    getChart('chart-hist-curve').setOption({
      grid: { left: 56, right: 30, top: 40, bottom: 34 },
      tooltip: {
        trigger: 'axis', axisPointer: { type: 'line', lineStyle: { color: C.ink4 } },
        formatter: function (ps) {
          var o = s[ps[0].dataIndex];
          return '<b>' + o.d + '</b><br/>ERP：<b>' + f2(erpOf(o)) + '%</b><br/>PE：' + f2(o.pe) + ' 倍<br/>10Y国债：' + f2(o.bond, 2) + '%<br/>点位：' + f2(o.close, 0);
        }
      },
      xAxis: {
        type: 'category', data: xs, boundaryGap: false,
        axisLine: { lineStyle: { color: C.line } }, axisTick: { show: false },
        axisLabel: { color: C.ink3, fontSize: 10, interval: function (i, v) { return v.slice(-3) === '/01' || i === 0 || i === xs.length - 1; } }
      },
      yAxis: {
        type: 'value', scale: true,
        axisLine: { show: false }, axisTick: { show: false },
        splitLine: { lineStyle: { color: '#f2efe9' } },
        axisLabel: { color: C.ink3, fontSize: 11, formatter: '{value}%' }
      },
      series: [{
        type: 'line', data: erps, showSymbol: false, smooth: false, z: 5,
        lineStyle: { width: 2, color: C.acc }, itemStyle: { color: C.acc },
        areaStyle: { color: { type: 'linear', x: 0, y: 0, x2: 0, y2: 1, colorStops: [{ offset: 0, color: 'rgba(49,107,157,.16)' }, { offset: 1, color: 'rgba(49,107,157,.02)' }] } },
        markLine: { silent: true, symbol: 'none', data: markLines },
        markPoint: { symbol: 'pin', data: markPoints }
      }]
    }, true);

    var ceH = erpOf(s[s.length - 1]), cpH = pct(erps, ceH);
    var hvH = buyVerdict(key, cpH, entryAssessment(key, 0));
    setGuide('histcurve-read', [
      {
        k: '均值 <b>' + f2(m) + '%</b> · ±1σ <b>' + f2(m - d) + '% ~ ' + f2(m + d) + '%</b>（σ = ' + f2(d) + '）',
        m: '全样本 ' + s.length + ' 个月（自 ' + ((D.meta && D.meta.startMonth) || s[0].d) + ' 起）的 ERP 均值与波动带；约 2/3 的月份落在 ±1σ 之内。样本只有约 10 年，不含 2008、2014 之前的完整历史。',
        v: hvH,
        c: '较均值 ' + (ceH >= m ? '+' : '−') + f2(Math.abs(ceH - m)) + ' pp · ' +
          (ceH > m + d ? '高于 +1σ（+' + f2((ceH - m) / d) + 'σ）→ 偏极端'
            : ceH < m - d ? '低于 −1σ（−' + f2((m - ceH) / d) + 'σ）→ 偏极端'
              : '±1σ 内（' + (ceH >= m ? '+' : '−') + f2(Math.abs(ceH - m) / d) + 'σ）→ 正常')
      },
      {
        k: '80 分位 <b>' + f2(p80) + '%</b> · 20 分位 <b>' + f2(p20) + '%</b>',
        m: '全样本里仅 20% 的月份高过 80 分位（便宜侧边界）、仅 20% 的月份低于 20 分位（偏贵侧边界）；两条线与样本均值的距离不对称，说明 ERP 分布并非对称钟形。',
        v: hvH,
        c: hvH.w + ' · 全样本分位 ' + f2(cpH, 1) + '%'
      },
      {
        k: '图上六个图钉（2014-06、2015-06、2018-12、2020-03、2021-02、2024-02）',
        m: '六个历史极值时点的 ERP 标注。其中 2014-06 与 2015-06 早于本站序列起点（2016-12），用的是公开资料快照，不参与这条曲线与分位计算。',
        v: pill('mid', '仅作对照'),
        c: '极值 ≠ 立刻反转，信号可能提前或滞后数月。'
      },
      {
        k: '这条全景图和「曲线」页有什么不同',
        m: '这里固定用全样本（不切窗口）、不叠加指数点位，只用来看历史极值位置；日常判断当天贵便宜仍以「利差曲线」页所选窗口的分位为准。',
        v: hvH,
        c: '全样本口径看是否极端；日常判断用「利差曲线」页。'
      }
    ]);

    /* 时段切换 tabs */
    var tabsHtml = HIST_CASES.map(function (c, i) {
      return '<button class="hist-tab ' + (i === S_HIST.activeCase ? 'on' : '') + ' ' + c.tagCls + '" data-i="' + i + '"><b>' + c.label + '</b>' +
        '<span class="hist-tab-meta"><span class="hist-tab-tag ' + c.tagCls + '">' + c.tag + '</span>' +
        (c.offSeries ? '<span class="hist-tab-off">站外</span>' : '') + '</span></button>';
    }).join('');
    document.getElementById('hist-tabs').innerHTML = tabsHtml;
    document.getElementById('hist-tabs').querySelectorAll('.hist-tab').forEach(function (b) {
      b.addEventListener('click', function () {
        S_HIST.activeCase = +this.dataset.i;
        renderHistDetail();
        document.getElementById('hist-tabs').querySelectorAll('.hist-tab').forEach(function (x) { x.classList.remove('on'); });
        this.classList.add('on');
      });
    });
    renderHistDetail();

    /* 分位 → 收益映射（序列较短时自动缩短起点，窗口最长 120 个月） */
    var out = [];
    const history = closedSeries(key);
    var startJ = Math.min(60, Math.max(24, Math.floor(history.length * 0.35)));
    for (var j = startJ; j < history.length - 3; j++) {
      var w = history.slice(Math.max(0, j - 120), j).map(erpOf);
      var pp = pct(w, erpOf(history[j]));
      var fwd3 = forwardReturn(history,j,3);
      var fwd6 = forwardReturn(history,j,6);
      var fwd12 = forwardReturn(history,j,12);
      var fwd24 = forwardReturn(history,j,24);
      if (fwd3 === null) continue;
      out.push({ p: pp, r3: fwd3, r6: fwd6, r12: fwd12, r24: fwd24 });
    }
    var buckets = [[0, 20], [20, 40], [40, 60], [60, 80], [80, 100]];
    var agg = buckets.map(function (b) {
      var xs2 = out.filter(function (x) { return x.p >= b[0] && x.p < (b[1] === 100 ? 101 : b[1]); });
      function avg(f) { var vs = xs2.map(function (x) { return x[f]; }).filter(function (v) { return v !== null; }); return vs.length ? mean(vs) : null; }
      function win(f) { var vs = xs2.map(function (x) { return x[f]; }).filter(function (v) { return v !== null; }); return vs.length ? vs.filter(function (v) { return v > 0; }).length / vs.length * 100 : null; }
      return {
        name: b[0] + '–' + b[1] + '%', n: xs2.length,
        r3: avg('r3'), r6: avg('r6'), r12: avg('r12'), r24: avg('r24'),
        win12: win('r12')
      };
    });
    document.getElementById('hist-bt-hint').textContent = NAMES[key] + ' · 样本 ' + out.length + ' 个月 · 真实序列';

    getChart('chart-hist-bt').setOption({
      grid: { left: 56, right: 24, top: 38, bottom: 40 },
      legend: { left: 56, top: 4, itemWidth: 14, itemHeight: 8, itemGap: 16, textStyle: { color: C.ink3, fontSize: 11 } },
      xAxis: {
        type: 'category', data: agg.map(function (a) { return a.name; }),
        axisLine: { lineStyle: { color: C.line } }, axisTick: { show: false },
        axisLabel: { color: C.ink2, fontSize: 11 }
      },
      yAxis: {
        type: 'value',
        axisLine: { show: false }, axisTick: { show: false }, splitLine: { lineStyle: { color: '#f2efe9' } },
        axisLabel: { color: C.ink3, fontSize: 10.5, formatter: '{value}%' }
      },
      tooltip: {
        trigger: 'item',
        formatter: function (p) {
          var a = agg[p.dataIndex];
          return '分位 ' + a.name + '<br/>样本 ' + a.n + ' 个月<br/>3个月均收益：<b>' + (a.r3 === null ? '—' : f2(a.r3, 1) + '%') + '</b><br/>6个月均收益：<b>' + (a.r6 === null ? '—' : f2(a.r6, 1) + '%') + '</b><br/>12个月均收益：<b>' + (a.r12 === null ? '—' : f2(a.r12, 1) + '%') + '</b><br/>24个月均收益：<b>' + (a.r24 === null ? '—' : f2(a.r24, 1) + '%') + '</b><br/>12月胜率：' + (a.win12 == null ? '—' : f2(a.win12, 0) + '%');
        }
      },
      series: [
        { name: '3个月', type: 'bar', barWidth: 18, data: agg.map(function (a) { return a.r3 === null ? null : +a.r3.toFixed(2); }), itemStyle: { color: 'rgba(49,107,157,.35)', borderRadius: 3 } },
        { name: '6个月', type: 'bar', barWidth: 18, data: agg.map(function (a) { return a.r6 === null ? null : +a.r6.toFixed(2); }), itemStyle: { color: 'rgba(49,107,157,.55)', borderRadius: 3 } },
        { name: '12个月', type: 'bar', barWidth: 18, data: agg.map(function (a) { return a.r12 === null ? null : +a.r12.toFixed(2); }), itemStyle: { color: 'rgba(49,107,157,.8)', borderRadius: 3 } },
        { name: '24个月', type: 'bar', barWidth: 18, data: agg.map(function (a) { return a.r24 === null ? null : +a.r24.toFixed(2); }), itemStyle: { color: 'rgba(24,116,95,.7)', borderRadius: 3 } }
      ]
    }, true);

    var bh = '<thead><tr><th>利差分位区间</th><th class="num">样本</th>' +
      '<th class="num">3月均收益</th><th class="num">6月均收益</th><th class="num">12月均收益</th><th class="num">24月均收益</th><th class="num">12月胜率</th></tr></thead><tbody>';
    agg.forEach(function (a) {
      bh += '<tr><td><b>' + a.name + '</b></td><td class="num">' + a.n + '</td>' +
        '<td class="num ' + (a.r3 === null ? '' : a.r3 >= 0 ? 'r' : 'g') + '">' + (a.r3 === null ? '—' : (a.r3 >= 0 ? '+' : '') + f2(a.r3, 1) + '%') + '</td>' +
        '<td class="num ' + (a.r6 === null ? '' : a.r6 >= 0 ? 'r' : 'g') + '">' + (a.r6 === null ? '—' : (a.r6 >= 0 ? '+' : '') + f2(a.r6, 1) + '%') + '</td>' +
        '<td class="num ' + (a.r12 === null ? '' : a.r12 >= 0 ? 'r' : 'g') + '">' + (a.r12 === null ? '—' : (a.r12 >= 0 ? '+' : '') + f2(a.r12, 1) + '%') + '</td>' +
        '<td class="num ' + (a.r24 === null ? '' : a.r24 >= 0 ? 'r' : 'g') + '">' + (a.r24 === null ? '—' : (a.r24 >= 0 ? '+' : '') + f2(a.r24, 1) + '%') + '</td>' +
        '<td class="num">' + (a.win12 == null ? '—' : f2(a.win12, 0) + '%') + '</td></tr>';
    });
    document.getElementById('tbl-hist-bt').innerHTML = bh + '</tbody>';

    var hHi = agg[4], hLo = agg[0];
    function hfmt(v) { return v === null ? '—' : (v >= 0 ? '+' : '') + f2(v, 1) + '%'; }
    function hSlot(a, f) { return a.n && a[f] !== null ? hfmt(a[f]) : '—'; }
    var hasAll = hHi.n && hLo.n;
    var mono = hasAll && hHi.r3 !== null && hHi.r6 !== null && hHi.r12 !== null && hHi.r24 !== null &&
      hHi.r12 > hHi.r3 && hHi.r24 > hHi.r12;
    setGuide('histbt-read', [
      {
        k: '四组柱子 = 3 / 6 / 12 / 24 个月平均收益（' + NAMES[key] + '）',
        m: '横轴按利差分位分 5 档，每档 4 根柱是其后 3、6、12、24 个月的指数平均涨跌幅（%），颜色越深期限越长。柱子在 0 轴上＝涨，轴下＝跌。',
        v: pill('mid', '历史统计'),
        c: '最高档（' + hHi.name + '）' + hSlot(hHi, 'r3') + ' / ' + hSlot(hHi, 'r6') + ' / ' + hSlot(hHi, 'r12') + ' / ' + hSlot(hHi, 'r24') +
          ' · 最低档（' + hLo.name + '）' + hSlot(hLo, 'r3') + ' / ' + hSlot(hLo, 'r6') + ' / ' + hSlot(hLo, 'r12') + ' / ' + hSlot(hLo, 'r24') + '（3/6/12/24 月）'
      },
      {
        k: '12 月胜率（表格最后一列）· 样本（表格第 2 列）',
        m: '胜率 = 该档样本中未来 12 个月上涨的月份占比；样本 = 该档包含的月份数，样本越少（如 < 12 个月）该格越不可信。',
        v: pill('mid', '胜率参考'),
        c: '最高档胜率 ' + (hHi.win12 === null ? '—' : f2(hHi.win12, 0) + '%') + '（' + hHi.n + ' 月）· 最低档 ' +
          (hLo.win12 === null ? '—' : f2(hLo.win12, 0) + '%') + '（' + hLo.n + ' 月）'
      },
      {
        k: '期限越长，信号越明显吗？',
        m: '同一批月份按不同持有期统计：若 3 → 12 → 24 月收益随期限拉长而放大，说明利差更像中长期估值信号；若各期限方向打架，则只能当位置参考。',
        v: pill('mid', mono ? '中长期信号' : '位置参考'),
        c: mono ? '期限越长收益越放大（3 月 ' + hSlot(hHi, 'r3') + ' → 24 月 ' + hSlot(hHi, 'r24') + '）→ 中长期估值信号'
          : '各期限不单调 → 只当位置参考'
      },
      {
        k: '为什么和「配置建议」页那张回测图数字可能不同',
        m: '两页都是同一份月度序列的同口径粗检验：配置建议页固定看未来 12 个月，分档相同但窗口起点略不同（按当前页面指数与起始规则）；本页把 3/6/12/24 个月并排比较。',
        v: pill('mid', '非样本外'),
        c: '有效样本 ' + out.length + ' 个月，重叠且不足 10 年 → 非样本外验证'
      }
    ]);

    /* 关键时点速览表 */
    var lookback = s.slice(-19, -1); // 排除当前点，取近 18 个月找本轮高点
    var peak = lookback.length ? lookback.reduce(function (a, b) { return b.close > a.close ? b : a; }) : null;
    var peakMonth = peak ? peak.d : null;
    var allPicks = HIST_CASES.map(function (c) { return c.date; });
    if (peakMonth) allPicks.push(peakMonth);
    allPicks.push(CUR_DATE);
    allPicks = allPicks.filter(function (d, i) { return allPicks.indexOf(d) === i; });
    var labelMap = {};
    HIST_CASES.forEach(function (c) { labelMap[c.date] = c.label; });
    if (peakMonth) labelMap[peakMonth] = '本轮高点';
    labelMap[CUR_DATE] = '当前';
    var h = '<thead><tr><th>时点</th><th>性质</th><th class="num">指数点位</th><th class="num">PE</th>' +
      '<th class="num">10Y国债</th><th class="num">ERP</th><th class="num">当时10年分位</th><th class="num">其后3月</th><th class="num">其后12月</th></tr></thead><tbody>';
    allPicks.forEach(function (d) {
      var i = s.findIndex(function (o) { return o.d === d; });
      if (i < 0) return;
      var o = s[i];
      var w = s.slice(Math.max(0, i - 119), i + 1).map(erpOf);
      var pp = pct(w, erpOf(o));
      var fwd3 = i + 3 < s.length ? (s[i + 3].close / o.close - 1) * 100 : null;
      var fwd12 = i + 12 < s.length ? (s[i + 12].close / o.close - 1) * 100 : null;
      var isCur = d === CUR_DATE;
      // 当前行高亮改用类，颜色交给主题层控制（内联浅色在深色主题下会盖不住）
      h += '<tr' + (isCur ? ' class="tbl-cur"' : '') + '><td><b>' + d + '</b>' + (isCur ? ' <span class="tbl-cur-tag">当前</span>' : '') +
        '</td><td class="tbl-dim">' + (labelMap[d] || '—') + '</td>' +
        '<td class="num">' + f2(o.close, 0) + '</td><td class="num">' + f2(o.pe) + '</td>' +
        '<td class="num">' + f2(o.bond, 2) + '%</td><td class="num"><b>' + f2(erpOf(o)) + '%</b></td>' +
        '<td class="num">' + f2(pp, 1) + '%</td>' +
        '<td class="num ' + (fwd3 === null ? '' : fwd3 >= 0 ? 'r' : 'g') + '">' +
        (fwd3 === null ? '—' : (fwd3 >= 0 ? '+' : '') + f2(fwd3, 1) + '%') + '</td>' +
        '<td class="num ' + (fwd12 === null ? '' : fwd12 >= 0 ? 'r' : 'g') + '">' +
        (fwd12 === null ? '—' : (fwd12 >= 0 ? '+' : '') + f2(fwd12, 1) + '%') + '</td></tr>';
    });
    document.getElementById('tbl-history').innerHTML = h + '</tbody>';

    /* 极值分布 */
    var lo = Math.floor(Math.min.apply(null, erps) * 2) / 2, hi = Math.ceil(Math.max.apply(null, erps) * 2) / 2;
    var bins = [], step = 0.5;
    for (var v = lo; v < hi; v += step) bins.push({ a: v, b: v + step, n: 0 });
    erps.forEach(function (x) {
      for (var k = 0; k < bins.length; k++) if (x >= bins[k].a && x < bins[k].b) { bins[k].n++; break; }
    });
    var ce = curErp(key);
    getChart('chart-dist').setOption({
      grid: { left: 52, right: 24, top: 34, bottom: 50 },
      xAxis: {
        type: 'category', data: bins.map(function (b) { return f2(b.a, 1); }),
        name: 'ERP(%)', nameLocation: 'middle', nameGap: 28, nameTextStyle: { color: C.ink3, fontSize: 11 },
        axisLine: { lineStyle: { color: C.line } }, axisTick: { show: false },
        axisLabel: { color: C.ink3, fontSize: 10, interval: 1 }
      },
      yAxis: {
        type: 'value',
        axisLine: { show: false }, axisTick: { show: false }, splitLine: { lineStyle: { color: '#f2efe9' } },
        axisLabel: { color: C.ink3, fontSize: 10.5 }
      },
      tooltip: {
        trigger: 'axis',
        formatter: function (ps) { var b = bins[ps[0].dataIndex]; return b.a.toFixed(1) + '% ~ ' + b.b.toFixed(1) + '%<br/>出现 <b>' + b.n + '</b> 个月'; }
      },
      series: [{
        type: 'bar', barWidth: '72%',
        data: bins.map(function (b) {
          var isCur = ce >= b.a && ce < b.b;
          return { value: b.n, itemStyle: { color: isCur ? C.sell : 'rgba(49,107,157,.4)', borderRadius: [2, 2, 0, 0] } };
        }),
        label: {
          show: true, position: 'top', distance: 6, fontSize: 10, fontWeight: 'bold', color: C.ink,
          formatter: function (p) { var b = bins[p.dataIndex]; return (ce >= b.a && ce < b.b) ? '当前 ' + f2(ce) : ''; }
        }
      }]
    }, true);

    /* 极值分布解读 */
    var pctH = pct(erps, ce);
    var modeBin = bins.reduce(function (a, b) { return b.n > a.n ? b : a; }, bins[0]);
    var curBin = bins.filter(function (b) { return ce >= b.a && ce < b.b; })[0] || bins[bins.length - 1];
    var minE = Math.min.apply(null, erps), maxE = Math.max.apply(null, erps);
    var dv = buyVerdict(key, ce, entryAssessment(key, 0));
    setGuide('dist-read', [
      {
        k: '每根柱 = 落在该 0.5% 区间的月数（最高柱 ' + f2(modeBin.a, 1) + '~' + f2(modeBin.b, 1) + '%，' + modeBin.n + ' 个月）',
        m: '全样本 ' + s.length + ' 个月里，ERP 落在该区间（如 6.5~7.0%）的月份个数；柱越高，说明利差越常待在这个水平。',
        v: dv,
        c: '最高柱仅占 ' + f2(modeBin.n / s.length * 100, 0) + '% 月份 → 利差随周期漂移'
      },
      {
        k: '标亮的柱「当前 ' + f2(ce) + '%」',
        m: '当前 ERP 所在的那根柱被单独标亮并写上当前值，用来对照「现在这个水平在历史上常见还是罕见」。',
        v: dv,
        c: '该区间历史 ' + curBin.n + ' 个月（' + f2(curBin.n / s.length * 100, 0) + '%）· 全样本分位 ' + f2(pctH, 1) + '% → ' +
          (pctH >= 80 ? '偏高（便宜）时段' : pctH <= 20 ? '偏低（贵）时段' : '中间时段')
      },
      {
        k: '分布两端：最低 <b>' + f2(minE) + '%</b> · 最高 <b>' + f2(maxE) + '%</b>',
        m: '左右两端的矮柱是历史上少见的极端利差。极端说明「偏离常态」，但不说明会立刻回归——极端可以持续，也可以更极端。',
        v: dv,
        c: '距历史最高 ' + f2(maxE - ce) + ' pp · 距最低 ' + f2(ce - minE) + ' pp'
      },
      {
        k: '横轴 / 纵轴怎么读',
        m: '横轴是 ERP 取值（%），每格 0.5 个百分点；纵轴是该取值区间出现的月份数。数据含实时点（若有）：当前月按实时点位 × 锚点 PE 计算。',
        v: pill('mid', '样本有限'),
        c: '仅 ' + s.length + ' 个月样本 → 只看是否极端，不外推'
      }
    ]);
  }

  function renderHistDetail() {
    var c = HIST_CASES[S_HIST.activeCase];
    var key = S_HIST.idx;
    var s = series(key);
    var i = s.findIndex(function (o) { return o.d === c.date; });

    /* 序列内时点：用真实数据；早于序列起点的案例：用公开资料快照 */
    var snap = null;
    if (i >= 0) {
      var o = s[i];
      var w = s.slice(Math.max(0, i - 119), i + 1).map(erpOf);
      snap = {
        close: o.close, pe: o.pe, bond: o.bond,
        erp: erpOf(o), pct: pct(w, erpOf(o)), live: true
      };
    } else if (c.snapshot) {
      snap = {
        close: c.snapshot.close, pe: c.snapshot.pe, bond: c.snapshot.bond,
        erp: c.snapshot.erp, pct: c.snapshot.pct, live: false
      };
    }
    if (!snap) {
      document.getElementById('hist-detail').innerHTML = '<p>数据不可用</p>';
      return;
    }

    var retHtml = [
      ['其后 3 个月', c.ret3m], ['其后 6 个月', c.ret6m],
      ['其后 12 个月', c.ret12m], ['其后 24 个月', c.ret24m]
    ].map(function (r) {
      var isPos = r[1].indexOf('+') === 0;
      var isNA = r[1] === '—';
      return '<div class="hist-ret ' + (isNA ? '' : isPos ? 'pos' : 'neg') + '"><i>' + r[0] + '</i><b>' + r[1] + '</b></div>';
    }).join('');

    var offNote = snap.live ? '' :
      '<p class="hist-offnote">该时点早于本站数据起点（' + (D.meta && D.meta.startMonth ? D.meta.startMonth : '2016-12') +
      '），点位与 PE 取自公开资料，不参与本站曲线与分位计算。收益为沪深300 口径。</p>';

    document.getElementById('hist-detail').innerHTML =
      '<div class="hist-case">' +
      '<div class="hist-case-head">' +
      '<div class="hist-case-title"><h3>' + c.label + '</h3><span class="hist-tag ' + c.tagCls + '">' + c.tag + '</span></div>' +
      '<div class="hist-case-stats">' +
      '<div><span>日期</span><b>' + c.date + '</b></div>' +
      '<div><span>指数点位</span><b>' + f2(snap.close, 0) + '</b></div>' +
      '<div><span>PE(TTM)</span><b>' + f2(snap.pe) + '</b></div>' +
      '<div><span>10Y国债</span><b>' + f2(snap.bond, 2) + '%</b></div>' +
      '<div><span>ERP</span><b>' + f2(snap.erp) + '%</b></div>' +
      '<div><span>10年分位</span><b>' + f2(snap.pct, 1) + '%</b></div>' +
      '</div></div>' + offNote +
      '<div class="hist-ret-grid">' + retHtml + '</div>' +
      '<div class="hist-case-body">' +
      '<div class="hist-sec"><h4>宏观背景</h4><p>' + c.macro + '</p></div>' +
      '<div class="hist-sec"><h4>利差信号</h4><p>' + c.erpDesc + '</p></div>' +
      '<div class="hist-sec"><h4>市场反应</h4><p>' + c.action + '</p></div>' +
      '<div class="hist-sec"><h4>后续走势</h4><p>' + c.outcome + '</p></div>' +
      '<div class="hist-sec hl"><h4>复盘教训</h4><p>' + c.lesson + '</p></div>' +
      '</div></div>';
  }

  /* 选股引擎 v4：打分在 picker_model.js，渲染在 picker.js，这里只做入口委托 */
  function renderPickWrap() {
    if (window.EB_PICKER && typeof window.EB_PICKER.render === 'function') {
      if (window.EB_AUTH && !window.EB_AUTH.me()) return;
      window.EB_PICKER.render();
      if (window.EB_AI) window.EB_AI.mount();
      /* 只有真正进入本页才判断要不要重抓；拖动权重/切模式不会触发全市场刷新 */
      if (typeof window.EB_PICKER.enter === 'function') window.EB_PICKER.enter();
      return;
    }
    var vp = document.getElementById('v-pick');
    if (vp) {
      vp.innerHTML = '<div class="card pk-statecard"><div class="pk-err"><b>选股引擎脚本未加载</b>' +
        '<p>请确认 picker.js 与 index.html 在同一目录并刷新页面；若仍失败，打开浏览器控制台查看加载错误。</p></div></div>';
    }
  }

  /* ---------------- 图表实例管理 ---------------- */
  var CHARTS = {};
  function getChart(id) {
    var el = document.getElementById(id);
    if (!el) return { setOption: function () { }, resize: function () { } };
    if (!CHARTS[id]) CHARTS[id] = echarts.init(el, null, { renderer: 'canvas' });
    return CHARTS[id];
  }
  function resizeAll() { Object.keys(CHARTS).forEach(function (k) { CHARTS[k].resize(); }); }

  /* ---------------- 视图路由 ---------------- */
  function renderStock() {
    if (window.EB_STOCK && typeof window.EB_STOCK.render === 'function') window.EB_STOCK.render();
  }
  /* 推荐引擎持仓：模块自渲染（paper.js）；这里只做入口委托 */
  function renderPaperWrap() {
    if (window.EB_PAPER && typeof window.EB_PAPER.enter === 'function') {
      window.EB_PAPER.enter();
      return;
    }
    var v = document.getElementById('v-paper');
    if (v && !v.dataset.built) {
      v.innerHTML = '<div class="card"><div class="card-h"><h2>推荐引擎持仓脚本未加载</h2></div>' +
        '<p class="foot-note">请确认 paper.js 与 paper.css 与 index.html 在同一目录，然后刷新页面。</p></div>';
      v.dataset.built = '1';
    }
  }
  var RENDER = {
    overview: renderOverview, curve: renderCurve, signal: renderSignal,
    alloc: renderAlloc,
    pick: renderPickWrap,
    paper: renderPaperWrap,
    stock: renderStock,
    history: renderHistory,
    dragon: function () {
      if (window.EB_DRAGON && typeof window.EB_DRAGON.enter === 'function') {
        window.EB_DRAGON.enter();
        return;
      }
      var v = document.getElementById('v-dragon');
      if (v && !v.dataset.built) {
        v.innerHTML = '<div class="card"><div class="card-h"><h2>龙头战法脚本未加载</h2></div>' +
          '<p class="foot-note">请确认 dragon.js 与 dragon.css 与 index.html 在同一目录，然后刷新页面。</p></div>';
        v.dataset.built = '1';
      }
    },
    infer: function () {
      if (window.EB_AUTH && !window.EB_AUTH.me()) return;
      if (window.EB_INFER && typeof window.EB_INFER.enter === 'function') {
        window.EB_INFER.enter();
        return;
      }
      var v = document.getElementById('v-infer');
      if (v && !v.dataset.built) {
        v.innerHTML = '<div class="card"><div class="card-h"><h2>未来推断脚本未加载</h2></div>' +
          '<p class="foot-note">请确认 infer.js 与 index.html 在同一目录，然后刷新页面。</p></div>';
        v.dataset.built = '1';
      }
    },
    admin: function () {
      if (window.EB_AUTH && EB_AUTH.renderAdmin) EB_AUTH.renderAdmin();
      else { var v = document.getElementById('v-admin'); if (v && !v.dataset.built) {
        v.innerHTML = '<div class="vhead"><h1>会员管理</h1></div><p class="foot-note">会员脚本未加载。</p>';
        v.dataset.built = '1';
      } }
    }
  };
  var DONE = {};
  function show(v) {
    document.querySelectorAll('.view').forEach(function (e) { e.classList.remove('on'); });
    document.getElementById('v-' + v).classList.add('on');
    document.querySelectorAll('.navi').forEach(function (b) { b.classList.toggle('on', b.dataset.v === v); });
    S.view = v;
    RENDER[v]();
    setTimeout(resizeAll, 40);
    /* 保留 #stock=600519 这类带参数的深链接：只替换视图名，不丢掉 =参数。
       以前直接写 '#'+v 会把 =600519 抹掉，刷新或登录后就打不开那只票。 */
    var curHash = location.hash.replace('#', '');
    var curView = curHash.split('=')[0];
    var suffix = curHash.indexOf('=') >= 0 ? curHash.slice(curHash.indexOf('=')) : '';
    var wantHash = '#' + v + (curView === v ? suffix : '');
    if (location.hash !== wantHash) history.replaceState(null, '', wantHash);
    /* 广播当前视图：模块可以据此收尾（paper.js 用它关掉跨页残留的抽屉） */
    document.dispatchEvent(new CustomEvent('eb:view', { detail: { view: v } }));
    window.scrollTo({ top: 0, behavior: 'instant' });
  }
  window.addEventListener('hashchange', function () {
    var raw = location.hash.replace('#', '');
    var v = raw.split('=')[0];                              // #stock=600519 → stock
    if (!RENDER[v]) return;
    if (v !== S.view) { show(v); return; }
    /* 同一视图换了参数（#stock=A → #stock=B，含浏览器前进后退）时 hashchange 也会触发，
       但上面那条 v !== S.view 不成立。此时让视图重读一遍 hash，否则页面还停在旧标的。 */
    if (raw.indexOf('=') >= 0) RENDER[v]();
  });

  /* ---------------- 交互绑定 ---------------- */
  document.getElementById('nav').addEventListener('click', function (e) {
    var b = e.target.closest('.navi');
    if (b) show(b.dataset.v);
  });

  /* 曲线页指数切换 */
  var seg = document.getElementById('curve-idx');
  seg.innerHTML = KEYS.map(function (k) {
    return '<button data-k="' + k + '"' + (k === S.idx ? ' class="on"' : '') + '>' + NAMES[k] + '</button>';
  }).join('');
  seg.addEventListener('click', function (e) {
    var b = e.target.closest('button');
    if (!b) return;
    S.idx = b.dataset.k;
    seg.querySelectorAll('button').forEach(function (x) { x.classList.toggle('on', x.dataset.k === S.idx); });
    renderCurve(); renderOverview(); renderSignal();
  });
  document.getElementById('curve-win').addEventListener('change', function () {
    S.win = +this.value; renderCurve();
  });
  document.getElementById('curve-bond').addEventListener('change', function () {
    S.bondMode = this.value; renderCurve();
  });
  document.getElementById('curve-showidx').addEventListener('change', function () {
    S.showIdx = this.checked; renderCurve();
  });

  /* 风险偏好 */
  document.getElementById('risk-seg').addEventListener('click', function (e) {
    var b = e.target.closest('button');
    if (!b) return;
    S.risk = b.dataset.r;
    this.querySelectorAll('button').forEach(function (x) { x.classList.toggle('on', x.dataset.r === S.risk); });
    renderAlloc();
  });

  /* 历史复盘指数切换 */
  var histSeg = document.getElementById('hist-idx');
  if (histSeg) {
    histSeg.innerHTML = KEYS.map(function (k) {
      return '<button data-k="' + k + '"' + (k === S_HIST.idx ? ' class="on"' : '') + '>' + NAMES[k] + '</button>';
    }).join('');
    histSeg.addEventListener('click', function (e) {
      var b = e.target.closest('button');
      if (!b) return;
      S_HIST.idx = b.dataset.k;
      histSeg.querySelectorAll('button').forEach(function (x) { x.classList.toggle('on', x.dataset.k === S_HIST.idx); });
      renderHistory();
    });
  }

  /* CSV */
  document.getElementById('btn-csv').addEventListener('click', function () {
    var s = series(S.idx);
    var rows = [['月份', '指数点位', 'PE_TTM', '股息率', '盈利收益率', '10Y国债', 'ERP']];
    s.forEach(function (o) {
      rows.push([o.d, o.close, o.pe, o.dy, o.erp + o.bond, o.bond, (S.bondMode === 'real' ? o.erp : o.ey - BOND_MEAN).toFixed(4)]);
    });
    var csv = '\ufeff' + rows.map(function (r) { return r.join(','); }).join('\n');
    var a = document.createElement('a');
    a.href = 'data:text/csv;charset=utf-8,' + encodeURIComponent(csv);
    a.download = 'ERP_' + NAMES[S.idx] + '_' + CUR_DATE + '.csv';
    a.click();
  });

  window.addEventListener('resize', function () { clearTimeout(window.__rz); window.__rz = setTimeout(resizeAll, 120); });

  /* ---------------- 侧栏：行情状态 ---------------- */
  function liveStampHtml() {
    var st = liveStatus();
    var an = (D.meta && D.meta.anchor) || {};
    var peBase = an.peDate || '—';
    if (st.phase === 'live') {
      return '<span class="ls-dot on"></span><b>盘中实时</b>' +
        (st.quoteTime ? ' ' + st.quoteTime.slice(11) : '') +
        '<i>PE 基准 ' + peBase + '，按实时价格缩放</i>';
    }
    if (st.phase === 'closed') {
      return '<span class="ls-dot off"></span><b>已收盘</b>' +
        (st.quoteTime ? ' ' + st.quoteTime.slice(0, 16) : '') +
        '<i>PE 基准 ' + peBase + '</i>';
    }
    if (st.phase === 'error') {
      return '<span class="ls-dot err"></span><b>行情接口不可达</b>' +
        '<i>显示离线锚点 · PE ' + peBase + '</i>';
    }
    return '<span class="ls-dot wait"></span><b>正在获取实时行情…</b>';
  }

  /* ---------------- 静态月线数据新鲜度 ----------------
     data.js 的月线、PE 与 10Y 国债锚点由 update-data.mjs 生成。
     超过 30 天未更新时，利差与分位都落在旧锚点上，必须在页面显式提醒，
     而不是只在控制台或仓库状态里知道。 */
  var STALE_DAYS = 30;
  function renderStale() {
    var box = document.getElementById('data-stale');
    if (!box) return;
    var up = (D && D.meta && D.meta.updatedAt) ? new Date(D.meta.updatedAt) : null;
    if (!up || isNaN(up.getTime())) { box.hidden = true; return; }
    var days = Math.floor((Date.now() - up.getTime()) / 86400000);
    if (days < STALE_DAYS) { box.hidden = true; return; }
    var gen = String(D.meta.updatedAt).slice(0, 10);
    box.innerHTML = '<b>静态月线数据已 ' + days + ' 天未更新</b>' +
      '<span>data.js 生成于 ' + gen + '，最新完整月份、PE 与 10Y 国债锚点可能已经滞后；' +
      '在项目目录运行 <code>node update-data.mjs</code> 后刷新页面即可更新。</span>';
    box.hidden = false;
  }

  function updateSide() {
    renderStale();
    var st = liveStatus();
    var badge = document.getElementById('sf-live');
    var bt = document.getElementById('sf-live-t');
    var bs = document.getElementById('sf-live-s');
    if (badge) {
      var cls = 'live-badge';
      var title, sub;
      if (st.phase === 'live') {
        cls += ' on-live';
        title = '盘中实时';
        sub = st.quoteTime ? st.quoteTime.slice(11) + ' 更新 · 每分钟刷新' : '每分钟刷新';
      } else if (st.phase === 'closed') {
        cls += ' on-closed';
        title = '已收盘';
        sub = st.quoteTime ? st.quoteTime.slice(0, 16) + ' 收盘价' : '显示最近收盘价';
      } else if (st.phase === 'error') {
        cls += ' on-error';
        title = '行情接口不可达';
        sub = (st.error || '取数失败') + ' · 已回落到离线锚点';
      } else {
        cls += ' on-loading';
        title = '获取行情中';
        sub = '正在连接行情源';
      }
      badge.className = cls;
      if (bt) bt.textContent = title;
      if (bs) bs.textContent = sub;
    }

    var bondEl = document.getElementById('sf-bond');
    if (bondEl) bondEl.textContent = f2(CUR_BOND, 3) + '%';

    var bondLab = document.getElementById('sf-bond-lab');
    if (bondLab) {
      var bd = (D.meta && D.meta.anchor && D.meta.anchor.bondDate) || '';
      bondLab.textContent = bd ? '10Y 国债 ' + bd.slice(5) : '10Y 国债';
    }

    var dateEl = document.getElementById('sf-date');
    if (dateEl) {
      var d = st.quoteTime ? st.quoteTime.slice(0, 10)
        : ((D.meta && D.meta.dataDate) || CUR_DATE);
      dateEl.textContent = d;
    }

    var noteEl = document.getElementById('sf-note');
    if (noteEl) {
      var an = (D.meta && D.meta.anchor) || {};
      noteEl.innerHTML = 'PE 基准 ' + (an.peDate || '—') +
        '<br>国债基准 ' + (an.bondDate || '—');
    }
  }

  /* 供其它模块跨视图跳转（paper.js 的「个股分析」「去选股引擎」） */
  window.EB_APP = { show: show };

  /* ---------------- 启动 ----------------
     先挂载实时行情层（同步给出锚点兜底值），再首屏渲染：
     避免首屏把「最后一个月末值」当成当前值（会与页头锚点日期对不上）。 */
  if (window.EB_LIVE && typeof window.EB_LIVE.start === 'function') {
    window.EB_LIVE.start(function () {
      CACHE = {};
      syncCurrent();
      updateSide();
      if (['overview','curve','signal','alloc','history'].includes(S.view) && RENDER[S.view]) {
        RENDER[S.view]();
        setTimeout(resizeAll, 30);
      }
    });
  }
  syncCurrent();
  updateSide();
  var boot = location.hash.replace('#', '').split('=')[0];
  show(RENDER[boot] ? boot : 'overview');
})();
