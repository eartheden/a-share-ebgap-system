/* 未来推断 · 前端（数据与打分为服务端 /api/market/infer，规则在 infer.py / infer_knowledge.py）
   视图：画像切换 → 推断个股卡片（基本面 / 产业 / 政策三条推断链 + 失效条件）
        → 产业趋势推断 → 政策方向推断 → 行业动能温度 → 口径与知识库 */
(function () {
  'use strict';

  var S = {
    profile: 'balanced',
    data: null,
    cache: {},       // profile -> payload
    loading: false,
    error: null,
    expanded: {},    // code -> true
    reqId: 0,
    bound: false
  };

  function $(id) { return document.getElementById(id); }
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  function fx(x, n) { return (x == null || !isFinite(x)) ? '—' : Number(x).toFixed(n === undefined ? 1 : n); }
  function pctTxt(x, n) {
    if (x == null || !isFinite(x)) return '—';
    return (x > 0 ? '+' : '') + Number(x).toFixed(n === undefined ? 1 : n) + '%';
  }
  function moneyYi(x) { return (x == null || !isFinite(x)) ? '—' : (x >= 100 ? fx(x, 0) : fx(x, 1)) + ' 亿'; }
  function apiGet(path, timeout) {
    var ctl = new AbortController();
    var timer = setTimeout(function () { ctl.abort(); }, timeout || 45000);
    return fetch(path, { cache: 'no-store', signal: ctl.signal }).then(function (r) {
      clearTimeout(timer);
      return r.json().then(function (j) {
        if (!r.ok || j.ok === false) throw new Error((j && j.error) || ('HTTP ' + r.status));
        return j;
      });
    }, function (e) {
      clearTimeout(timer);
      throw new Error(e && e.name === 'AbortError' ? '推断接口超时（首次计算需 5–15 秒），请重试' : '无法连接本地服务');
    });
  }

  /* ---------------- 数据加载 ---------------- */
  function load(profile, force) {
    if (!force && S.cache[profile] && S.cache[profile].profile.key === profile) {
      S.profile = profile;
      S.data = S.cache[profile];
      S.error = null;
      renderAll();
      return Promise.resolve();
    }
    var id = ++S.reqId;
    S.loading = true;
    S.error = null;
    S.profile = profile;
    S.data = null;
    S.expanded = {};
    renderAll();
    return apiGet('/api/market/infer?profile=' + encodeURIComponent(profile), 45000)
      .then(function (res) {
        if (id !== S.reqId) return;
        S.loading = false;
        S.cache[profile] = res;
        if (S.profile === profile) {
          S.data = res;
          renderAll();
        }
      })
      .catch(function (e) {
        if (id !== S.reqId) return;
        S.loading = false;
        S.error = e.message || '推断失败';
        renderTop();
        renderPicksError();
      });
  }

  function enter() {
    var root = $('v-infer');
    if (!root) return;
    if (!S.bound) bind();
    if (S.data && S.data.profile.key === S.profile && !S.error) { renderAll(); return; }
    load(S.profile);
  }

  function bind() {
    var root = $('v-infer');
    if (!root || S.bound) return;
    S.bound = true;
    root.addEventListener('click', function (e) {
      var t;
      if ((t = e.target.closest('[data-prof]'))) {
        var k = t.getAttribute('data-prof');
        if (k && k !== S.profile) load(k);
        return;
      }
      if ((t = e.target.closest('[data-retry]'))) {
        S.cache[S.profile] = null;
        load(S.profile, true);
        return;
      }
      if ((t = e.target.closest('[data-toggle]'))) {
        var code = t.getAttribute('data-toggle');
        S.expanded[code] = !S.expanded[code];
        renderPicks();
        return;
      }
      if ((t = e.target.closest('[data-go-stock]'))) {
        gotoStock(t.getAttribute('data-go-stock'));
      }
    });
  }

  function gotoStock(code) {
    if (!code) return;
    if (window.EB_STOCK && typeof window.EB_STOCK.run === 'function') {
      if (location.hash !== '#stock') location.hash = '#stock';
      var inp = $('sa-code');
      if (inp) inp.value = code;
      setTimeout(function () { window.EB_STOCK.run(code); }, 80);
    } else {
      location.hash = '#stock';
    }
  }

  /* ---------------- 渲染：状态条 ---------------- */
  function renderTop() {
    var box = $('inf-status');
    if (!box) return;
    if (S.loading && !S.data) {
      box.innerHTML = '<div class="inf-loading"><i></i><b>正在抓取全市场快照与最新财报，计算三项推断…</b>' +
        '<span>首次约 5–15 秒（财报源较慢），之后 45 秒内走服务端缓存；画像切换只改权重、不重新抓数。</span></div>';
      var pw = $('inf-picks'); if (pw) pw.innerHTML = '<div class="inf-skel"></div><div class="inf-skel"></div><div class="inf-skel"></div><div class="inf-skel"></div>';
      var hint = $('inf-picks-hint'); if (hint) hint.textContent = '计算中…';
      return;
    }
    if (S.error) {
      box.innerHTML = '<div class="inf-errcard"><b>推断数据获取失败：' + esc(S.error) + '</b>' +
        '<p>常见原因：行情/财报接口暂时不可达。可重试；若持续失败，先到「选股引擎」确认行情源是否正常。</p>' +
        '<button class="inf-btn" data-retry="1">重新获取</button></div>';
      return;
    }
    var d = S.data;
    if (!d) { box.innerHTML = ''; return; }
    var m = d.meta, st = d.stats;
    box.innerHTML =
      '<div class="inf-stats">' +
      '<div class="inf-stat"><i>行情日期</i><b>' + esc(m.quoteDate || '—') + (m.quoteTime ? ' · ' + esc(m.quoteTime) : '') + '</b><em>腾讯全市场快照</em></div>' +
      '<div class="inf-stat"><i>推断池</i><b>' + st.eligible + ' 只</b><em>全市场 ' + m.totalRows + ' 只 · 行业 ' + m.industries + ' 个</em></div>' +
      '<div class="inf-stat"><i>重点推断</i><b class="inf-c-yes">' + st.buy + ' 只</b><em>跟踪观察 ' + st.watch + ' 只</em></div>' +
      '<div class="inf-stat"><i>均值分</i><b>' + fx(st.avgTotal) + '</b><em>基本面 ' + fx(st.avgFund) + ' · 产业 ' + fx(st.avgInd) + ' · 政策 ' + fx(st.avgPol) + '</em></div>' +
      '<div class="inf-stat"><i>财报期</i><b>' + esc(Object.keys(m.periodCounts || {})[0] || '—') + '</b><em>最新已披露报表</em></div>' +
      '<div class="inf-stat"><i>知识库</i><b>' + esc(d.kb.version) + '</b><em>基准 ' + esc(d.kb.asOf) + ' · 产业 ' + d.kb.industryCount + ' / 政策 ' + d.kb.policyCount + '</em></div>' +
      '</div>';
  }

  function renderPicksError() {
    var pw = $('inf-picks');
    if (pw) pw.innerHTML = '<div class="inf-empty">推断结果暂不可用，请点击上方「重新获取」。</div>';
    var hint = $('inf-picks-hint');
    if (hint) hint.textContent = '—';
  }

  /* ---------------- 渲染：画像选择 ---------------- */
  function renderProfiles() {
    var box = $('inf-profiles');
    if (!box) return;
    var d = S.data;
    if (!d) { box.innerHTML = ''; return; }
    box.innerHTML = (d.profiles || []).map(function (p) {
      var on = p.key === d.profile.key;
      var w = p.w || {};
      return '<button type="button" class="inf-prof' + (on ? ' on' : '') + '" data-prof="' + esc(p.key) + '">' +
        '<div class="inf-prof-h"><b>' + esc(p.label) + '</b>' +
        (on ? '<em class="onpill">当前</em>' : '') + '</div>' +
        '<div class="inf-prof-w"><span>基本面 ' + w.fund + '%</span><span>产业 ' + w.ind + '%</span><span>政策 ' + w.pol + '%</span></div>' +
        '<p>' + esc(p.desc) + '</p>' +
        '</button>';
    }).join('');
  }

  /* ---------------- 渲染：读数解读（共享 EB_GUIDE） ---------------- */
  function renderGuide() {
    var box = $('inf-read');
    if (!box || !window.EB_GUIDE) return;
    var d = S.data;
    if (!d) { box.innerHTML = ''; return; }
    var G = window.EB_GUIDE, w = d.weights, st = d.stats;
    var top = d.picks && d.picks[0];
    var topV = top ? top.verdict : { k: 'no', v: '—' };
    var hotDir = (d.directions.industry || [])[0];
    var hotPol = (d.directions.policy || [])[0];
    var items = [
      {
        k: '本期结论：画像「' + d.profile.label + '」· 综合最高 ' + (top ? fx(top.scores.total) : '—') + ' 分',
        m: '综合推断 = 基本面 ' + w.fund + '% + 产业 ' + w.ind + '% + 政策 ' + w.pol + '%，再减过热/高估值/高倍数扣分（0–8）。' +
          '判定：≥78 且基本面 ≥58 →「重点推断」；68–78 →「跟踪观察」；<68 →「暂不推断」。',
        v: G.pill(topV.k, topV.v),
        c: '推断池 ' + st.eligible + ' 只中：重点推断 ' + st.buy + ' 只 · 跟踪观察 ' + st.watch + ' 只；' +
          '下方只展示前 ' + (d.picks || []).length + ' 只（同行业最多 2 只）'
      },
      {
        k: '基本面推断分（权重 ' + w.fund + '%）',
        m: '把最新一期财报拆成四块：成长 30（净利同比、营收同比及「增利不增收」扣分）+ 质量 30（年化 ROE、毛利率）+ ' +
          '现金 15（经营现金流 ÷ 每股收益）+ 估值 25（PE 所处绝对位置、PB、相对行业中位折溢价）。只在盈利且 PE≤150 的池子里打分。',
        v: G.pill('mid', '0–100'),
        c: '推断池平均 ' + fx(st.avgFund) + ' 分；越高 = 盈利质量、现金流与估值越匹配'
      },
      {
        k: '未来产业发展推断分（权重 ' + w.ind + '%）',
        m: '方向基准（成长期 / 导入期）+ 受益行业叠加 + 行业温度（20 日动能 45%、当日涨跌 15%、主力净占比 20%、上涨宽度 20%）' +
          '+ 个股在行业内的相对强度（20 日超额、增速、市值地位）。不匹配任何产业方向时封顶 36 分。',
        v: G.pill('mid', '0–100'),
        c: hotDir ? ('当前最热产业方向：' + hotDir.name + '（温度 ' + fx(hotDir.stats.heat) + ' · ' + hotDir.status + '）')
          : '知识库产业方向 ' + d.kb.industryCount + ' 条'
      },
      {
        k: '未来政治政策发展推断分（权重 ' + w.pol + '%）',
        m: '政策基准（按置信度：高 / 中高 / 中）+ 多方向叠加 + 趋势确认 18（个股相对行业强度、主力净流入、行业趋势、宽度）' +
          '+ 基本面确认 18（年化 ROE、净利增速、PE、现金流）。未匹配任何政策方向记 0 分——画像越偏「政策驱动」，这一项影响越大。',
        v: G.pill('mid', '0–100'),
        c: hotPol ? ('覆盖标的数最多的政策方向：' + hotPol.name + '（匹配 ' + hotPol.matched + ' 只 · ' + hotPol.status + '）')
          : '知识库政策方向 ' + d.kb.policyCount + ' 条'
      },
      {
        k: '怎么看 & 边界',
        m: '每张个股卡都能展开「三条推断链 + 风险 + 失效条件」；回答的是「按当前数据与本地知识库假设，哪些票三条线同时说得通」，' +
          '不是涨跌概率，也不含实时新闻与未公开信息。',
        v: G.pill('wait', '研究假设'),
        c: '推断 ≠ 预测：方向或财报有一项被证伪，结论就要下调；不构成投资建议'
      }
    ];
    G.setGuide('inf-read', items, '分数怎么算 · 判定阈值 · 当前画像口径');
  }

  /* ---------------- 渲染：推断个股 ---------------- */
  function scoreColor(v) {
    return v >= 75 ? '#3ddc97' : v >= 55 ? '#38bdf8' : v >= 35 ? '#f5b942' : '#ff6b81';
  }

  function pickCard(p) {
    var sc = p.scores, v = p.verdict || { k: 'no', v: '—' };
    var open = !!S.expanded[p.code];
    var pctCls = (p.pct || 0) > 0 ? 'inf-up' : ((p.pct || 0) < 0 ? 'inf-dn' : '');
    var tags = (p.industryTags || []).map(function (t) {
      return '<span class="inf-tag ind" title="产业方向 · ' + esc(t.stage) + '">' + esc(t.name) + '</span>';
    }).join('') + (p.policyTags || []).map(function (t) {
      return '<span class="inf-tag pol" title="政策方向 · 置信度 ' + esc(t.confidence) + '">' + esc(t.name) + '</span>';
    }).join('');
    function bar(label, val, color) {
      return '<div class="inf-srow"><span>' + label + '</span>' +
        '<div class="inf-track"><i style="width:' + Math.max(0, Math.min(100, val || 0)) + '%;background:' + color + '"></i></div>' +
        '<b>' + fx(val) + '</b></div>';
    }
    var r = p.reasons || {};
    var risks = (p.risks || []);
    var inv = (p.invalidate || []);
    var detail = '';
    if (open) {
      detail = '<div class="inf-detail">' +
        '<div class="inf-chain">' +
        '<h4><i>①</i>基本面推断 <b>' + fx(sc.fund) + '</b></h4>' +
        '<p>' + esc(r.fund || '') + '</p><p class="inf-view">→ ' + esc(r.fundView || '') + '</p>' +
        '</div>' +
        '<div class="inf-chain">' +
        '<h4><i>②</i>未来产业发展推断 <b>' + fx(sc.ind) + '</b></h4>' +
        '<p>' + esc(r.ind || '') + '</p><p class="inf-view">→ ' + esc(r.indView || '') + '</p>' +
        '</div>' +
        '<div class="inf-chain">' +
        '<h4><i>③</i>未来政治政策发展推断 <b>' + fx(sc.pol) + '</b></h4>' +
        '<p>' + esc(r.policy || '') + '</p><p class="inf-view">→ ' + esc(r.policyView || '') + '</p>' +
        '</div>' +
        '<div class="inf-riskbox">' +
        '<div><b>风险点</b>' + (risks.length ? '<ul>' + risks.map(function (x) { return '<li>' + esc(x) + '</li>'; }).join('') + '</ul>' : '<p>未触发硬性风险项（仍受系统性与行业风险影响）</p>') + '</div>' +
        '<div><b>失效条件（证伪）</b><ul>' + inv.map(function (x) { return '<li>' + esc(x) + '</li>'; }).join('') + '</ul></div>' +
        '</div>' +
        '</div>';
    }
    return '<article class="inf-pick' + (open ? ' open' : '') + '" data-code="' + esc(p.code) + '">' +
      '<div class="inf-pick-head">' +
      '<span class="inf-rank">' + (p.rank < 10 ? '0' + p.rank : p.rank) + '</span>' +
      '<div class="inf-name"><b>' + esc(p.name) + '</b><em>' + esc(p.code) + ' · ' + esc(p.industry) + '</em></div>' +
      '<div class="inf-quote"><b>' + fx(p.price, 2) + '</b><span class="' + pctCls + '">' + pctTxt(p.pct) + '</span></div>' +
      '<span class="rg-v ' + esc(v.k) + '">' + esc(v.v) + '</span>' +
      '</div>' +
      '<div class="inf-tags">' + (tags || '<span class="inf-tag none">未匹配产业/政策方向</span>') + '</div>' +
      '<div class="inf-scoreblock">' +
      '<div class="inf-total"><i>综合推断</i><b style="color:' + scoreColor(sc.total) + '">' + fx(sc.total) + '</b>' +
      (sc.penalty > 0 ? '<em>已扣风险 ' + fx(sc.penalty) + '</em>' : '<em>无风险扣分</em>') + '</div>' +
      '<div class="inf-srows">' + bar('基本面', sc.fund, '#38bdf8') + bar('产业', sc.ind, '#a78bfa') + bar('政策', sc.pol, '#f5b942') + '</div>' +
      '</div>' +
      '<div class="inf-kv">' +
      '<span>PE <b>' + fx(p.pe) + 'x</b></span><span>ROE(年化) <b>' + fx(p.roe) + '%</b></span>' +
      '<span>净利 <b class="' + ((p.growth || 0) >= 0 ? 'inf-up' : 'inf-dn') + '">' + pctTxt(p.growth) + '</b></span>' +
      '<span>营收 <b>' + (p.revYoY == null ? '—' : pctTxt(p.revYoY)) + '</b></span>' +
      '<span>20 日 <b>' + pctTxt(p.d20) + '</b></span><span>60 日 <b>' + pctTxt(p.d60) + '</b></span>' +
      '<span>市值 <b>' + moneyYi(p.cap) + '</b></span><span>成交 <b>' + moneyYi(p.amt) + '</b></span>' +
      '</div>' +
      '<div class="inf-oneline"><span>基本面</span>' + esc(r.fundView || '') + '</div>' +
      detail +
      '<div class="inf-actions">' +
      '<button type="button" class="inf-btn ghost" data-toggle="' + esc(p.code) + '">' + (open ? '收起推断链 ↑' : '展开三条推断链 ↓') + '</button>' +
      '<button type="button" class="inf-btn" data-go-stock="' + esc(p.code) + '">个股深度分析 →</button>' +
      '</div>' +
      '</article>';
  }

  function renderPicks() {
    var box = $('inf-picks');
    if (!box) return;
    var d = S.data;
    if (!d) { return; }
    if (!d.picks || !d.picks.length) {
      box.innerHTML = '<div class="inf-empty">当前画像下没有满足条件的推断标的。</div>';
      return;
    }
    box.innerHTML = d.picks.map(pickCard).join('');
    var hint = $('inf-picks-hint');
    if (hint) {
      hint.textContent = '画像「' + d.profile.label + '」· 综合 = 基本面 ' + d.weights.fund + '% + 产业 ' + d.weights.ind +
        '% + 政策 ' + d.weights.pol + '% − 风险扣分 · 同行业最多 2 只 · 展示前 ' + d.picks.length + ' 只';
    }
  }

  /* ---------------- 渲染：产业 / 政策方向 ---------------- */
  function dirCard(x, type) {
    var s = x.stats || {};
    var isInd = type === 'industry';
    var badge = isInd ? ('<span class="inf-badge stage">' + esc(x.stage) + '</span>')
      : ('<span class="inf-badge conf">置信 ' + esc(x.confidence) + '</span>');
    var statusCls = /确认|走强|偏热/.test(x.status) ? 'ok' : (/分化|待/.test(x.status) ? 'mid' : 'low');
    var metrics = [
      '匹配 <b>' + x.matched + '</b> 只',
      '方向温度 <b>' + fx(s.heat) + '</b>' + (s.topRank ? ' · 最高行业第 ' + s.topRank + '/' + (s.totalIndustries || '—') : ''),
      '20 日 <b>' + pctTxt(s.avg20) + '</b>',
      '资金净占比 <b>' + pctTxt(s.netRatio) + '</b>',
      '上涨宽度 <b>' + fx(s.breadth, 0) + '%</b>'
    ];
    if (!isInd) metrics.push('平均政策分 <b>' + fx(x.avgPolScore) + '</b>');
    var chips = isInd
      ? '<div class="inf-chiprow"><i>驱动</i>' + (x.drivers || []).map(function (t) { return '<span>' + esc(t) + '</span>'; }).join('') + '</div>'
      : '<div class="inf-chiprow"><i>验证</i>' + (x.signals || []).map(function (t) { return '<span>' + esc(t) + '</span>'; }).join('') + '</div>';
    var secLine = isInd
      ? '<div class="inf-chiprow"><i>受益行业</i>' + (x.industries || []).map(function (t) { return '<span>' + esc(t) + '</span>'; }).join('') + '</div>'
      : '<p class="inf-dir-logic">' + esc(x.logic) + '</p>';
    var tops = (x.top || []).map(function (t) {
      return '<button type="button" class="inf-stockbtn" data-go-stock="' + esc(t.code) + '">' +
        '<b>' + esc(t.name) + '</b><em>' + esc(t.code) + '</em><span>' + fx(t.score) + '</span></button>';
    }).join('');
    return '<article class="inf-dir">' +
      '<div class="inf-dir-head"><b>' + esc(x.name) + '</b>' + badge +
      '<span class="inf-status-tag ' + statusCls + '">' + esc(x.status) + '</span></div>' +
      '<div class="inf-dir-meta"><span>期限 ' + esc(x.horizon || '—') + '</span>' +
      (isInd ? '<span>基准 ' + fx(x.base, 0) + '</span>' : '<span>' + esc(x.level || '政策方向') + '</span>') +
      '</div>' +
      '<p class="inf-dir-text">' + esc(isInd ? x.thesis : x.logic) + '</p>' +
      '<div class="inf-metrics">' + metrics.map(function (m) { return '<span>' + m + '</span>'; }).join('') + '</div>' +
      chips + secLine +
      '<p class="inf-dir-risk"><b>风险：</b>' + esc((x.risks || []).join('；')) + '</p>' +
      '<p class="inf-dir-risk"><b>失效条件：</b>' + esc(x.invalidate || '') + '</p>' +
      '<div class="inf-dir-top"><span>代表标的</span>' + (tops || '<em>暂无</em>') + '</div>' +
      '</article>';
  }

  function renderDirs() {
    var d = S.data;
    if (!d) { $('inf-dirs-industry').innerHTML = ''; $('inf-dirs-policy').innerHTML = ''; return; }
    var bi = $('inf-dirs-industry'), bp = $('inf-dirs-policy');
    if (bi) bi.innerHTML = (d.directions.industry || []).map(function (x) { return dirCard(x, 'industry'); }).join('');
    if (bp) bp.innerHTML = (d.directions.policy || []).map(function (x) { return dirCard(x, 'policy'); }).join('');
  }

  /* ---------------- 渲染：行业温度表 ---------------- */
  function renderIndustries() {
    var box = $('inf-industries');
    if (!box) return;
    var d = S.data;
    if (!d) { box.innerHTML = ''; return; }
    var list = (d.industries || []).slice(0, 16);
    var hint = $('inf-ind-hint');
    if (hint) hint.textContent = '按方向温度从高到低取前 ' + list.length + ' 个行业（共 ' + (d.industries || []).length + ' 个）· 仅作方向背景，不构成交易信号';
    var rows = list.map(function (x) {
      var w = Math.max(2, Math.min(100, x.heat || 0));
      var col = x.heat >= 75 ? '#3ddc97' : x.heat >= 55 ? '#38bdf8' : x.heat >= 35 ? '#f5b942' : '#ff6b81';
      return '<tr>' +
        '<td class="inf-ind-rank">' + x.rank + '</td>' +
        '<td><b>' + esc(x.name) + '</b><em>' + x.n + ' 只</em></td>' +
        '<td><div class="inf-heat"><i style="width:' + w + '%;background:' + col + '"></i><b>' + fx(x.heat) + '</b></div></td>' +
        '<td class="num ' + (x.avg20 > 0 ? 'inf-up' : x.avg20 < 0 ? 'inf-dn' : '') + '">' + pctTxt(x.avg20) + '</td>' +
        '<td class="num">' + pctTxt(x.netRatio) + '</td>' +
        '<td class="num">' + fx(x.breadth, 0) + '%</td>' +
        '<td class="num">' + fx(x.peMed, 1) + '</td>' +
        '</tr>';
    }).join('');
    box.innerHTML = '<div class="inf-ind-scroll"><table class="inf-ind-tab"><thead><tr>' +
      '<th>#</th><th>行业</th><th>方向温度</th><th class="num">20 日动能</th><th class="num">主力净占比</th>' +
      '<th class="num">上涨宽度</th><th class="num">PE 中位</th></tr></thead><tbody>' + rows + '</tbody></table></div>';
  }

  /* ---------------- 渲染：口径与知识库 ---------------- */
  function renderNotes() {
    var box = $('inf-notes');
    if (!box) return;
    var d = S.data;
    if (!d) { box.innerHTML = ''; return; }
    var hint = $('inf-kb-hint');
    if (hint) hint.textContent = d.kb.version + ' · 基准 ' + d.kb.asOf + ' · 生成 ' + (d.meta.updatedAt || '—');
    var dropped = d.meta.dropped || {};
    var dropTxt = Object.keys(dropped).sort(function (a, b) { return dropped[b] - dropped[a]; })
      .map(function (k) { return esc(k) + ' ' + dropped[k] + ' 只'; }).join(' · ');
    box.innerHTML = '<ol class="inf-notelist">' + (d.notes || []).map(function (n) { return '<li>' + esc(n) + '</li>'; }).join('') + '</ol>' +
      '<p class="inf-drop"><b>过滤统计（' + d.meta.totalRows + ' → ' + d.meta.eligible + ' 只）：</b>' + (dropTxt || '—') + '</p>';
  }

  function renderAll() {
    renderTop();
    renderProfiles();
    renderGuide();
    renderPicks();
    renderDirs();
    renderIndustries();
    renderNotes();
  }

  window.EB_INFER = {
    enter: enter,
    state: S,
    setProfile: function (k) { return load(k); },
    refresh: function () { return load(S.profile, true); }
  };
})();
