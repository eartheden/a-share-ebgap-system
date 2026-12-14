/* 无网络、时钟和浏览器状态依赖。同一交易日、行情和配置可在 Node 与页面重放。 */
(function (root) {
  'use strict';
  const clamp = (n, lo, hi) => Math.max(lo, Math.min(n, hi));
  const finite = Number.isFinite;
  const version = '4.0';
  var HZ = {
    S: {
      key: 'S', label: '短线', short: '短',
      window: '1–5 个交易日',
      shortWin: '1–5 日',
      desc: '结合资金持续性、换手和近期涨幅，降低单日冲高的影响。',
      discipline: '止损 −4.5% 左右，第一目标 +5.5%，破位就走，不隔夜恋战。',
      /* 前瞻 30 + 资金 18 + 位置 16 为主；追涨型的 d1/d2 合计从 60 降到 30 */
      w: { d1: 18, d2: 12, d3: 16, d4: 12, d5: 6, d6: 6, d7: 30 },
      vw: 0,
      topN: 6, floor: 70,
      buyLow: 0.015, buyHigh: 0.005, stop: 0.045, t1: 0.055, t2: 0.09,
      posBase: [15, 13, 11, 9, 7]
    },
    M: {
      key: 'M', label: '中线', short: '中',
      window: '10–30 个交易日（约 2–6 周）',
      shortWin: '10–30 日',
      desc: '对照 20 日与 60 日趋势，兼顾行业强度、盈利和估值。',
      discipline: '止损 −8% 左右，第一目标 +12%，按周看，不被日内波动洗出去。',
      w: { d1: 10, d2: 7, d3: 24, d4: 16, d5: 10, d6: 11, d7: 22 },
      vw: 0.16,
      topN: 4, floor: 68,
      buyLow: 0.03, buyHigh: 0.01, stop: 0.08, t1: 0.12, t2: 0.20,
      posBase: [12, 10, 9, 8, 7]
    },
    L: {
      key: 'L', label: '长线', short: '长',
      window: '60–180 个交易日（约 3–9 个月）',
      shortWin: '60–180 日',
      desc: '侧重盈利质量与同行估值，限制高波动、过热和行业集中。',
      discipline: '止损 −15% 左右，第一目标 +25%，按季报验证，分批建仓。',
      w: { d1: 5, d2: 3, d3: 16, d4: 5, d5: 9, d6: 54, d7: 8 },
      vw: 0.38,
      topN: 3, floor: 68,
      buyLow: 0.05, buyHigh: 0.02, stop: 0.15, t1: 0.25, t2: 0.45,
      posBase: [10, 9, 8, 7, 6]
    }
  };
  var HZ_ORDER = ['S', 'M', 'L'];

  var HZ_RULE = {
    S: { minAmt: 1.5e8, maxTurn: 12, minCap: 20e8, minList: 60, maxD60: 45, minD60: -25, minPct: -5, maxPct: 6 },
    M: { minAmt: 1.0e8, maxTurn: 12, minCap: 40e8, minList: 180, maxD60: 45, minPct: -7, maxPct: 8, minRoe: 2, minNp: -30, maxPe: 150, needProfit: true },
    L: { minAmt: 0.8e8, maxTurn: 12, minCap: 80e8, minList: 730, maxD60: 60, minD60: -40, minRoe: 8, maxPe: 60, minNp: -15, needProfit: true }
  };

  function scoreFund(r) {
    var ratio = r.amt > 0 ? r.net / r.amt * 100 : 0;
    var yi = r.net / 1e8;
    var s;
    if (ratio >= 10) s = 96;
    else if (ratio >= 6) s = 90;
    else if (ratio >= 3) s = 82;
    else if (ratio >= 1) s = 72;
    else if (ratio >= 0) s = 60;
    else if (ratio >= -1) s = 48;
    else if (ratio >= -3) s = 34;
    else s = 18;
    if (yi >= 3) s += 4; else if (yi >= 1) s += 2; else if (yi <= -3) s -= 6;
    /* 拉高出货修正：资金流入但当日已大涨，多半是拉高派发，不是启动吸筹 */
    if (ratio >= 1 && r.pct >= 6) s -= 20;
    else if (ratio >= 1 && r.pct >= 4) s -= 10;
    return { v: clamp(Math.round(s), 0, 100), ratio: ratio, yi: yi };
  }

  function scorePrice(r) {
    var p = r.pct, t = r.turn, vr = r.volRatio;
    var ps;
    if (p >= 0.5 && p <= 3) ps = 92;
    else if (p > 3 && p <= 5) ps = 74;
    else if (p >= 0 && p < 0.5) ps = 80;
    else if (p > 5 && p <= 7) ps = 52;
    else if (p >= -1.5 && p < 0) ps = 62;   // 小幅回调蓄势，不是坏事
    else if (p > 7) ps = 30;                  // 已大涨，明日透支
    else if (p >= -3 && p < -1.5) ps = 42;
    else ps = 25;

    /* 注意分支顺序：先判 t>10 的区间，否则会被 t>=2 全部吃掉（原先 15–25% 的降权是死代码） */
    var ts;
    if (t >= 3 && t <= 10) ts = 92;
    else if (t > 10 && t <= 15) ts = 78;
    else if (t > 15 && t <= 25) ts = 56;
    else if (t > 25) ts = 30;
    else if (t >= 2) ts = 78;
    else if (t >= 1) ts = 60;
    else ts = 40;

    var vs;
    if (vr >= 1.2 && vr <= 3) vs = 92;
    else if (vr > 3 && vr <= 5) vs = 74;
    else if (vr > 1 && vr < 1.2) vs = 68;
    else if (vr > 5 && vr <= 8) vs = 58;
    else if (vr >= 0.7) vs = 52;
    else vs = 38;
    if (vr > 8) vs = 45;

    var pos = r.high > r.low ? (r.price - r.low) / (r.high - r.low) : 0.5;
    var cps = !(r.high > r.low) ? 50 : pos >= 0.8 ? 92 : pos >= 0.6 ? 80 : pos >= 0.4 ? 64 : pos >= 0.2 ? 48 : 34;

    return {
      v: clamp(Math.round(0.38 * ps + 0.3 * ts + 0.16 * vs + 0.16 * cps), 0, 100),
      pos: pos, ps: ps, ts: ts, vs: vs
    };
  }

  function scorePosition(r) {
    var d = r.d60, s;
    if (d >= -5 && d <= 20) s = 90;
    else if (d > 20 && d <= 40) s = 78;
    else if (d >= -15 && d < -5) s = 72;
    else if (d > 40 && d <= 70) s = 60;
    else if (d >= -35 && d < -15) s = 55;
    else if (d > 70 && d <= 100) s = 45;
    else if (d > 100) s = 28;
    else s = 35;
    if (r.ytd > 150) s -= 10; else if (r.ytd > 100) s -= 5;
    if (r.ytd < -30 && d > 0) s += 6;
    return clamp(Math.round(s), 0, 100);
  }

  function scoreIndustry(r, stats) {
    var st = stats.map[r.ind];
    if (!st) return { v: 50, avgPct: 0, rank: 0, n: 0 };
    var s = 20 + 75 * (1 - st.pctl);
    if (st.net > 0) s += 4;
    if (st.avgPct < 0) s = Math.min(s, 55);
    if (st.n < 8) s -= 6;
    return { v: clamp(Math.round(s), 0, 100), avgPct: st.avgPct, rank: st.rank, n: (stats.list || []).length };
  }

  function scoreLiquidity(r) {
    var amt = r.amt / 1e8, cap = r.cap / 1e8;
    /* 同上：先判大额区间，避免 amt>=1 把 >30 亿的部分全部吃掉 */
    var as;
    if (amt >= 2 && amt <= 30) as = 92;
    else if (amt > 30 && amt <= 80) as = 78;
    else if (amt > 80) as = 62;
    else if (amt >= 1) as = 78;
    else if (amt >= 0.5) as = 50;
    else as = 25;
    var cs = (cap >= 50 && cap <= 800) ? 92 : (cap > 800 && cap <= 2000) ? 78 : (cap >= 30 && cap < 50) ? 70 : (cap > 2000 && cap <= 5000) ? 60 : cap > 5000 ? 45 : 40;
    return Math.round(0.55 * as + 0.45 * cs);
  }

  function number(v) {
    if (typeof v === 'number') return finite(v) ? v : null;
    if (typeof v !== 'string' || !v.trim()) return null;
    return finite(Number(v)) ? Number(v) : null;
  }

  function parseRow(d, source, reports, date) {
    const code = String(d.f12 || '');
    const tx = source === 'tencent';
    const info = tx && reports && reports[code];
    const report = info && info.disclosed < date && info.period <= info.disclosed ? info : {};
    const price = number(d.f2);
    const industry = tx ? report.industry : d.f100;
    const roe = number(tx ? report.roe : d.f37);
    const npYoY = number(tx ? report.growth : d.f46);
    const pe = number(d.f115);
    const pb = tx ? (report.bps > 0 ? price / report.bps : null) : number(d.f23);
    return {
      code, name: String(d.f14 || '').trim(), price, pct: number(d.f3), amt: number(d.f6),
      turn: number(d.f8), amp: number(d.f7), volRatio: number(d.f10),
      high: tx ? null : number(d.f15), low: tx ? null : number(d.f16),
      open: tx ? null : number(d.f17), prev: number(d.f18),
      cap: number(d.f20), floatCap: number(d.f21), net: number(d.f62),
      d5: number(d.d5), d20: number(d.d20), priorNet: number(d.priorNet),
      d60: number(d.f24), ytd: number(d.f25), listDate: number(tx ? info && info.listed : d.f26),
      ind: industry && industry !== '-' ? String(industry) : '未分类',
      roe, npYoY, pe, pb, period: report.period || null, disclosed: report.disclosed || null,
      financial: finite(roe) && finite(npYoY) && finite(pe)
    };
  }

  function industries(rows) {
    const groups = new Map();
    for (const r of rows) {
      if (r.ind === '未分类' || !(r.price > 0 && r.amt > 0) || !finite(r.pct) || /ST|退|^[NC]/i.test(r.name)) continue;
      if (!groups.has(r.ind)) groups.set(r.ind, {name:r.ind, n:0, sum:0, net:0, pes:[]});
      const group = groups.get(r.ind);
      group.n++;
      group.sum += r.pct;
      group.net += r.net || 0;
      if (r.pe > 0 && r.pe < 500) group.pes.push(r.pe);
    }
    const list = [...groups.values()].filter(g => g.n >= 4);
    for (const g of list) {
      g.avgPct = g.sum / g.n;
      g.pes.sort((a,b) => a-b);
      const n = g.pes.length;
      g.peMed = n >= 5 ? (g.pes[(n-1)>>1] + g.pes[n>>1]) / 2 : null;
      delete g.pes;
    }
    list.sort((a,b) => b.avgPct - a.avgPct || a.name.localeCompare(b.name));
    const map = Object.create(null);
    for (let i = 0; i < list.length;) {
      let j = i + 1;
      while (j < list.length && list[j].avgPct === list[i].avgPct) j++;
      // 并列行业取平均名次。pctl 从 0（最强）到 1（最弱）。
      const pctl = list.length > 1 ? (i+j-1) / (2*(list.length-1)) : 0.5;
      for (let k = i; k < j; k++) {
        const g = list[k];
        g.pctl = pctl;
        g.rank = i+1;
        map[g.name] = g;
      }
      i = j;
    }
    return {list, map};
  }

  function listedDays(value, date) {
    const iso = String(value).replace(/^(\d{4})(\d\d)(\d\d)$/, '$1-$2-$3');
    const start = Date.parse(iso);
    if (!finite(start) || new Date(start).toISOString().slice(0,10) !== iso) return null;
    return (Date.parse(date)-start) / 86400000;
  }

  function reject(r, days, k) {
    const g = HZ_RULE[k];
    if (!/^(00|30|60|68)\d{4}$/.test(r.code) || !r.name || r.name === '-') return '代码或名称无效';
    if (/ST|退|^[NC]/i.test(r.name)) return '风险警示或新股';
    if (!(r.price > 0 && r.amt > 0)) return '停牌或无成交';
    if (![r.pct,r.net,r.d60].every(finite) || !(r.amp > 0 && r.turn > 0 && r.volRatio > 0 && r.cap > 0))
      return '量价或资金字段不全';
    if (Math.abs(r.net) > r.amt || r.d60 <= -100) return '指标异常';
    if (Math.abs(r.pct) >= (/^(30|68)/.test(r.code) ? 19.7 : 9.7)) return '接近涨跌停';
    if (days === null && r.listDate !== null) return '上市日期无效';
    if (days === null && k !== 'S') return '缺上市日期';
    if (days !== null && days < g.minList) return '上市时间不足';
    if (r.amt < g.minAmt) return '成交额不足';
    if (r.cap < g.minCap) return '市值偏小';
    if (r.turn > g.maxTurn) return '换手过热';
    if ((finite(g.minPct) && r.pct <= g.minPct) || (finite(g.maxPct) && r.pct > g.maxPct)) return '当日涨跌超限';
    if (r.d60 > g.maxD60 || (finite(g.minD60) && r.d60 < g.minD60)) return '60 日涨跌超限';
    if (g.needProfit) {
      if (!r.financial || !(r.pb > 0) || r.ind === '未分类') return '财务或行业数据不全';
      if (r.roe < g.minRoe || (finite(g.minNp) && r.npYoY < g.minNp)) return '盈利质量不足';
      if (r.pe <= 0 || r.pe > g.maxPe) return '亏损或估值过高';
    }
    return null;
  }

  // 盈利与估值分开，避免在长线的质量、估值两个高权重因子里重复奖励低 PE。
  function quality(r) {
    if (!r.financial) return 50;
    const growth = clamp(r.npYoY * 0.45, -24, 18);
    return clamp(Math.round(42 + clamp(r.roe * 2, -24, 42) +
      (r.npYoY > 300 ? 8 : growth) - (r.pe <= 0 ? 20 : 0)), 0, 100);
  }

  function valuation(r, g) {
    if (r.pe === null || !(r.pb > 0)) return 50;
    if (r.pe <= 0) return 10;
    const relative = g && g.peMed ? clamp(28 * Math.log2(g.peMed/r.pe), -25, 25) : 0;
    return clamp(Math.round(58 + clamp(16*Math.log2(25/r.pe), -30, 24) +
      clamp(7*Math.log2(3/r.pb), -12, 10) + relative), 0, 100);
  }

  function confirmation(r, g) {
    // 对比此前四日合计与当日流入；不把一日净流入解释成连续吸筹。
    const absorb = r.priorNet === null ? 50 : clamp(50 + 45*Math.tanh(5*r.priorNet/r.amt), 5, 95);
    const coil = clamp(95 - 7*Math.max(0,r.amp-3) - 5*Math.abs(r.turn-3), 10, 95);
    const head = r.d5 === null ? 50 : clamp(90 - 5*Math.max(0,Math.abs(r.d5-2)-3), 10, 90);
    const heat = g ? 1 - g.pctl : 0.5;
    const rotation = g ? clamp(85 - 85*Math.abs(heat-0.65) + (g.net>0 ? 5 : -5), 10, 95) : 50;
    const v = Math.round(0.35*absorb + 0.25*coil + 0.25*head + 0.15*rotation);
    return {v, absorb: Math.round(absorb), coil: Math.round(coil), head: Math.round(head), rotation: Math.round(rotation)};
  }

  function evaluate(r, stats) {
    const g = stats.map[r.ind];
    const f = scoreFund(r), p = scorePrice(r), ind = scoreIndustry(r, stats);
    const forward = confirmation(r, g);
    const trend = r.d20 === null ? null : clamp(95 - 4*Math.max(0, Math.abs(r.d20-6)-4), 10, 95);
    const position = scorePosition(r);
    const scores = {d1:f.v, d2:p.v, d3:trend === null ? position : Math.round(0.6*position+0.4*trend),
      d4:ind.v, d5:scoreLiquidity(r), d6:quality(r), d7:forward.v};
    return {...r, scores, value:valuation(r,g), forward, netRatio:f.ratio,
      closePos:r.high > r.low ? p.pos : null, indAvgPct:ind.avgPct, indRank:ind.rank, indCount:ind.n};
  }

  function composite(s, k, weights) {
    let sum = 0, total = 0;
    for (const key of Object.keys(HZ[k].w)) {
      const w = weights[key] || 0;
      sum += s.scores[key]*w;
      total += w;
    }
    if (!total) return null;
    const valuationWeight = HZ[k].vw;
    const base = (1-valuationWeight)*sum/total + valuationWeight*s.value;
    // 额外扣分与权重分离，用户即使只看资金也能看到波动和资料缺口。
    const volatility = clamp((s.amp-6)*1.5, 0, 10);
    const missing = (s.financial ? 0 : 3) + (s.listDate ? 0 : 3) + (s.ind === '未分类' ? 2 : 0);
    const penalty = Math.round((volatility + missing)*10)/10;
    return {score:clamp(Math.round((base-penalty)*10)/10,0,100), penalty};
  }

  function rank(rows, date, stats, weights, regime, minScore, topN) {
    if (!/^\d{4}-\d\d-\d\d$/.test(date) || !finite(Date.parse(date)) ||
        new Date(date).toISOString().slice(0,10) !== date) throw Error('交易日无效');
    const universe = [], pools = {}, selection = {}, drops = {};
    for (const k of HZ_ORDER) { pools[k] = []; drops[k] = {}; }
    for (const r of rows) {
      const days = listedDays(r.listDate, date);
      let s;
      for (const k of HZ_ORDER) {
        let reason = reject(r, days, k);
        if (!reason) {
          if (!s) s = {...evaluate(r,stats), hs:{}, okHz:{}, penalties:{}};
          const result = composite(s,k,weights[k]);
          if (!result) reason = '全部权重为零';
          else {
            s.hs[k] = result.score;
            s.penalties[k] = result.penalty;
            s.okHz[k] = true;
            pools[k].push(s);
          }
        }
        if (reason) drops[k][reason] = (drops[k][reason] || 0) + 1;
      }
      if (s && Object.keys(s.okHz).length) universe.push(s);
    }
    for (const k of HZ_ORDER) {
      const pool = pools[k], limit = topN(k);
      const floor = Math.max(minScore, HZ[k].floor + (k === 'S' && regime === 'defense' ? 5 : 0));
      const cap = Math.ceil(limit/3);
      const counts = new Map(), picks = [];
      pool.sort((a,b) => b.hs[k]-a.hs[k] || a.amp-b.amp || b.amt-a.amt || a.code.localeCompare(b.code));
      for (const s of pool) {
        if (picks.length === limit || s.hs[k] < floor) break;
        const count = counts.get(s.ind) || 0;
        if (count >= cap) continue;
        counts.set(s.ind,count+1);
        picks.push(s);
      }
      selection[k] = {picks, floor, cap};
    }
    return {universe, pools, selection, drops};
  }

  const api = {version, horizons:HZ, parseRow, industries, rank};
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.EB_PICK_MODEL = api;
})(globalThis);
