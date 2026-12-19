# -*- coding: utf-8 -*-
"""未来推断引擎：基本面推断 × 产业推断 × 政策推断 → 给出推断个股。

数据口径
--------
- 行情：腾讯全市场快照（现价、涨跌幅、成交额、换手、振幅、20/60 日涨幅、年内涨幅、
  主力净流入、总市值、PE(TTM)）——东财 push2 不可达时也稳定可用。
- 财报：东方财富数据中心 RPT_LICO_FN_CPD 最新一期 + 上市日期；只使用在行情日之前
  已披露且未过期的报表，缺失字段按缺失处理（不编造）。
- 方向：infer_knowledge.py 的本地知识库（产业趋势 × 政策方向），全部结论可追溯到
  「哪条方向 + 哪几个数据字段 + 什么证伪条件」。

本模块只做「研究与条件推断」，不构成投资建议。
"""

import math
import threading
import time
from datetime import date, datetime, timedelta, timezone

import market
import picker_data
from infer_knowledge import (
    INDUSTRY_TRENDS, POLICY_TRENDS, KB_VERSION, KB_ASOF, norm_ind, kb_summary,
)

_BJ = timezone(timedelta(hours=8))
_fund_lock = threading.Lock()
_fund_cache = {}          # {day, until, result}
_payload_lock = threading.Lock()
_payload_cache = {}       # {profile: (until, payload)}

# 推断画像：只改三项推断的权重，不改底层打分公式。
PROFILES = [
    {'key': 'balanced', 'label': '均衡推断', 'w': {'fund': 40, 'ind': 35, 'pol': 25},
     'desc': '三项同权看待：先看盈利与估值，再看产业动能与政策方向是否共振。'},
    {'key': 'growth', 'label': '成长弹性', 'w': {'fund': 25, 'ind': 45, 'pol': 30},
     'desc': '产业趋势权重最高：愿意接受更高估值，换取景气与政策弹性。'},
    {'key': 'value', 'label': '价值稳健', 'w': {'fund': 55, 'ind': 25, 'pol': 20},
     'desc': '基本面权重最高：盈利、现金流与估值折价优先，方向只作辅助。'},
    {'key': 'policy', 'label': '政策驱动', 'w': {'fund': 25, 'ind': 25, 'pol': 50},
     'desc': '政策方向权重最高：先选政策受益链，再要求基本面与趋势确认。'},
]
PROFILE_MAP = {p['key']: p for p in PROFILES}

TREND_MAP = {x['id']: x for x in INDUSTRY_TRENDS}
POLICY_MAP = {x['id']: x for x in POLICY_TRENDS}

# 硬性参与池过滤（全部写入返回说明，避免「为什么没选到」的黑箱）
MIN_AMT = 3e7            # 成交额 3000 万
MIN_CAP = 3e9            # 总市值 30 亿
MIN_LISTED_DAYS = 120
MAX_PE = 150
TOP_N = 12
MAX_PER_INDUSTRY = 2

NOTES = [
    '推断 ≠ 预测：三项分数是「规则化条件推断」，只说明在当前数据与本地知识库假设下，哪些个股的基本面、产业方向与政策方向更匹配；不构成收益承诺或投资建议。',
    '推断池硬性过滤：沪深 A 股（00/30/60/68 开头）、非 ST/退市/新股（上市 ≥120 日）、当日有成交且成交额 ≥3000 万、总市值 ≥30 亿、最新报告期盈利（ROE>0、EPS>0、0<PE≤150）、当日未涨跌停。',
    '财务字段取自东方财富数据中心最新一期报表（只纳入行情日前已披露、报告期 200 天内的报表）；ROE 按报告期月份线性年化，金融与强周期行业仅作近似。',
    '产业/政策方向来自 infer_knowledge.py 的本地知识库（不含实时新闻流）；行业受益范围按东方财富二级行业匹配，方向判断本身可能滞后或被证伪，每条结论都附「失效条件」。',
    '行情为腾讯全市场快照；快照无逐笔资金明细，「主力净流入」为腾讯口径，仅用于同口径比较。',
]


# ---------------------------------------------------------------------------
# 通用小工具
# ---------------------------------------------------------------------------
def _f(v):
    if isinstance(v, bool) or v is None:
        return None
    try:
        x = float(v)
        return x if math.isfinite(x) else None
    except (TypeError, ValueError):
        return None


def _clamp(x, lo, hi):
    return lo if x < lo else (hi if x > hi else x)


def _mean(vals):
    vals = [v for v in vals if v is not None]
    return sum(vals) / len(vals) if vals else None


def _median(vals):
    vals = sorted(v for v in vals if v is not None)
    n = len(vals)
    if not n:
        return None
    return vals[n >> 1] if n % 2 else (vals[(n >> 1) - 1] + vals[n >> 1]) / 2


def _pct_txt(x, digits=1):
    if x is None:
        return '—'
    return ('+' if x > 0 else '') + ('%.' + str(digits) + 'f%%') % x


def _fx(x, digits=1):
    return '—' if x is None else ('%.' + str(digits) + 'f') % x


def _rank_pct(sorted_vals, v):
    """v 在已排序列表里的分位（0–1，越大越靠上）。"""
    n = len(sorted_vals)
    if not n or v is None:
        return 0.5
    lo, hi = 0, n
    while lo < hi:
        mid = (lo + hi) // 2
        if sorted_vals[mid] < v:
            lo = mid + 1
        else:
            hi = mid
    below = lo
    same = 0
    i = lo
    while i < n and sorted_vals[i] == v:
        same += 1
        i += 1
    return (below + same / 2.0) / n


# ---------------------------------------------------------------------------
# 数据抓取（带缓存）
# ---------------------------------------------------------------------------
def _extended_fundamentals():
    """最新一期财报扩展字段（ROE/净利同比/营收同比/毛利率/每股经营现金流/每股收益/BPS/行业）。

    与 picker_data.picker_fundamentals() 同一数据源和同一「只纳入已披露报表」口径；
    单独取扩展列并缓存 1 小时。
    """
    today = datetime.now(_BJ).date()
    with _fund_lock:
        hit = _fund_cache
        if hit.get('day') == today and hit.get('until', 0) > time.monotonic():
            return hit['result']
        listings = picker_data._table(
            'RPT_F10_BASIC_ORGINFO', 'SECURITY_CODE,SECUCODE,LISTING_DATE',
            '(SECURITY_TYPE in ("深交所主板A股","上交所主板A股","深交所创业板A股","上交所科创板A股"))')
        reports = picker_data._table(
            'RPT_LICO_FN_CPD',
            'SECURITY_CODE,SECUCODE,REPORTDATE,NOTICE_DATE,UPDATE_DATE,WEIGHTAVG_ROE,SJLTZ,YSTZ,'
            'XSMLL,MGJYXJJE,BPS,BASIC_EPS,BOARD_NAME',
            '(ISNEW="1")(SECURITY_TYPE_CODE="058001001")')
        out = {}
        for row in listings:
            code = row['SECURITY_CODE']
            listed = picker_data._date(row['LISTING_DATE'])
            if listed and row['SECUCODE'] == code + ('.SH' if code.startswith('6') else '.SZ'):
                out[code] = {'listed': listed.isoformat()}
        for row in reports:
            code = row['SECURITY_CODE']
            if code not in out or row['SECUCODE'] != code + ('.SH' if code.startswith('6') else '.SZ'):
                continue
            end, notice, update = map(picker_data._date,
                                      (row['REPORTDATE'], row['NOTICE_DATE'], row['UPDATE_DATE']))
            if not end or not notice or not end <= notice < today or (today - end).days > 200:
                continue
            if update and update >= today:
                continue
            out[code].update(
                roe=_f(row.get('WEIGHTAVG_ROE')), growth=_f(row.get('SJLTZ')),
                rev_yoy=_f(row.get('YSTZ')), gross=_f(row.get('XSMLL')),
                cf_ps=_f(row.get('MGJYXJJE')), eps=_f(row.get('BASIC_EPS')),
                bps=_f(row.get('BPS')), industry=norm_ind(row.get('BOARD_NAME')),
                period=end.isoformat(), disclosed=max(notice, update or notice).isoformat())
        result = {'asOf': today.isoformat(), 'rows': out}
        _fund_cache.update(day=today, until=time.monotonic() + 3600, result=result)
        return result


def _quote_time():
    """取指数快照的交易日与时间（腾讯/东财任一可用）。失败返回 (None, None)。"""
    try:
        p = market.market_index_payload('')
        diff = (p.get('data') or {}).get('diff') or []
        ts = None
        for d in diff:
            f124 = _f(d.get('f124'))
            if f124 and f124 > 0:
                ts = f124
        if ts:
            dt = datetime.fromtimestamp(ts + 8 * 3600, timezone.utc)
            return dt.date().isoformat(), dt.strftime('%H:%M')
    except Exception:
        pass
    now = datetime.now(_BJ)
    return now.date().isoformat(), None


def _load_base():
    """行情快照 + 扩展财报 + 指数日期；失败抛异常由上层返回可读错误。"""
    rows, _total = market.tencent_snapshot()
    try:
        fund = _extended_fundamentals()
    except Exception:
        # 扩展字段不可用时退回选股引擎同源财报（仍保留 ROE/净利同比/BPS/行业）
        base = picker_data.picker_fundamentals().get('rows', {})
        fund = {'asOf': datetime.now(_BJ).date().isoformat(), 'rows': {
            k: {'listed': (v.get('listed') or ''),
                'roe': v.get('roe'), 'growth': v.get('growth'), 'bps': v.get('bps'),
                'industry': norm_ind(v.get('industry')), 'period': v.get('period'),
                'disclosed': v.get('disclosed'), 'rev_yoy': None, 'gross': None,
                'cf_ps': None, 'eps': None}
            for k, v in base.items()}}
    qdate, qtime = _quote_time()
    return {'rows': rows, 'fund': fund, 'quoteDate': qdate, 'quoteTime': qtime}


# ---------------------------------------------------------------------------
# 纯计算：行业聚合、三项打分、综合排名、方向解读
# ---------------------------------------------------------------------------
def _industry_stats(stocks):
    """按归一行业聚合（用全部有成交的非 ST 股票计算真实行业温度）。"""
    groups = {}
    for r in stocks:
        ind = r.get('ind')
        if not ind or ind == '未分类' or not (r['price'] > 0 and r['amt'] > 0):
            continue
        g = groups.setdefault(ind, {'n': 0, 'sumPct': 0.0, 'd20': [], 'd60': [], 'net': 0.0,
                                    'amt': 0.0, 'up': 0, 'pes': [], 'roes': [], 'growths': []})
        g['n'] += 1
        g['sumPct'] += r.get('pct') or 0.0
        if r.get('d20') is not None:
            g['d20'].append(r['d20'])
        if r.get('d60') is not None:
            g['d60'].append(r['d60'])
        g['net'] += r.get('net') or 0.0
        g['amt'] += r.get('amt') or 0.0
        if (r.get('pct') or 0.0) > 0:
            g['up'] += 1
        if r.get('pe') is not None and r['pe'] > 0:
            g['pes'].append(r['pe'])
        if r.get('roe_ann') is not None:
            g['roes'].append(r['roe_ann'])
        if r.get('growth') is not None:
            g['growths'].append(r['growth'])

    out = {}
    for name, g in groups.items():
        if g['n'] < 4:
            continue
        out[name] = {
            'name': name, 'n': g['n'],
            'avgPct': g['sumPct'] / g['n'],
            'avg20': _mean(g['d20']), 'avg60': _mean(g['d60']),
            'netRatio': (g['net'] / g['amt'] * 100.0) if g['amt'] > 0 else 0.0,
            'breadth': g['up'] / g['n'] * 100.0,
            'peMed': _median(g['pes']), 'roeMed': _median(g['roes']),
            'growthMed': _median(g['growths']),
        }
    # 温度：20 日动能 45% + 当日涨跌 15% + 主力净占比 20% + 上涨宽度 20%（全部行业分位）
    names = list(out.keys())
    for key, weight in (('avg20', 0.45), ('avgPct', 0.15), ('netRatio', 0.20), ('breadth', 0.20)):
        sv = sorted(out[n][key] for n in names)
        for n in names:
            out[n].setdefault('_pts', 0.0)
            out[n]['_pts'] += _rank_pct(sv, out[n][key]) * weight * 100.0
    for n in names:
        out[n]['heat'] = round(out[n].pop('_pts'), 1)
    ordered = sorted(out.values(), key=lambda x: -x['heat'])
    for i, it in enumerate(ordered, 1):
        it['rank'] = i
    by_name = {it['name']: it for it in ordered}
    return by_name, ordered


def _industry_heat_of(ind_stats, industries):
    """一组行业（方向受益范围）的加权温度与均值。"""
    items = [ind_stats[n] for n in industries if n in ind_stats]
    if not items:
        return {'heat': None, 'avg20': None, 'avg60': None, 'avgPct': None,
                'netRatio': None, 'breadth': None, 'n': 0}
    tot_n = sum(i['n'] for i in items)

    def wavg(key):
        vals = [i[key] for i in items if i.get(key) is not None]
        if not vals:
            return None
        return sum((i[key] or 0) * i['n'] for i in items if i.get(key) is not None) / tot_n

    return {
        'heat': round(wavg('heat') or 0, 1),
        'avg20': wavg('avg20'), 'avg60': wavg('avg60'), 'avgPct': wavg('avgPct'),
        'netRatio': wavg('netRatio'), 'breadth': wavg('breadth'), 'n': tot_n,
        'topRank': min(i['rank'] for i in items), 'totalIndustries': len(ind_stats),
    }


def _direction_status(heat, avg20, net_ratio):
    if heat is None:
        return '样本不足'
    if avg20 is not None and avg20 > 8 and heat >= 65 and (net_ratio or 0) > 0:
        return '资金确认 · 偏热'
    if avg20 is not None and avg20 > 0 and heat >= 50:
        return '温和走强'
    if avg20 is not None and avg20 > -5:
        return '分化 · 待确认'
    return '走弱 · 暂不确认'


def _match_directions(ind, kb_list):
    return [x for x in kb_list if ind in x['industries']]


def _annualize_roe(roe, period):
    if roe is None:
        return None
    try:
        m = int(str(period)[5:7])
    except Exception:
        return roe
    if m in (3, 6, 9, 12):
        return roe * 12.0 / m
    return roe


def _prep_market(rows, funds, quote_date):
    """把腾讯快照行 + 财报合并成可计算记录（同时保留被过滤项用于说明）。"""
    qd = None
    try:
        qd = date.fromisoformat(quote_date) if quote_date else None
    except Exception:
        qd = None
    stocks, dropped = [], {}
    for r in rows:
        code = str(r.get('f12') or '')
        if not (len(code) == 6 and code.startswith(('00', '30', '60', '68'))):
            continue
        name = str(r.get('f14') or '').strip()
        price, pct, amt = _f(r.get('f2')), _f(r.get('f3')), _f(r.get('f6'))
        cap = _f(r.get('f20'))
        f = funds.get(code) or {}
        ind = norm_ind(f.get('industry'))
        d20, d60, ytd = _f(r.get('d20')), _f(r.get('f24')), _f(r.get('f25'))
        roe = _f(f.get('roe'))
        growth = _f(f.get('growth'))
        eps = _f(f.get('eps'))
        pe = _f(r.get('f115'))
        # 扩展字段不可用时的兜底：用 现价 ÷ PE(TTM) 近似 TTM 每股收益（仅用于现金含量判断）
        if eps is None and price and pe and pe > 0:
            eps = price / pe
        bps = _f(f.get('bps'))
        pb = (price / bps) if (price and bps and bps > 0) else None
        roe_ann = _annualize_roe(roe, f.get('period'))
        stocks.append({
            'code': code, 'name': name, 'ind': ind or '未分类',
            'price': price, 'pct': pct, 'amt': amt, 'cap': cap,
            'pe': pe, 'pb': pb, 'roe': roe, 'roe_ann': roe_ann, 'growth': growth,
            'rev_yoy': _f(f.get('rev_yoy')), 'gross': _f(f.get('gross')),
            'eps': eps, 'cf_ps': _f(f.get('cf_ps')),
            'd20': d20, 'd60': d60, 'ytd': ytd,
            'net': _f(r.get('f62')), 'turn': _f(r.get('f8')), 'amp': _f(r.get('f7')),
            'period': f.get('period'), 'listed': f.get('listed'),
        })

    # 行业温度用「全部有成交的非 ST 股票」
    market_rows = [s for s in stocks if s['price'] and s['price'] > 0 and s['amt'] and s['amt'] > 0
                   and s['ind'] != '未分类' and not _is_risk_name(s['name'])]
    ind_stats, ind_list = _industry_stats(market_rows)

    universe = []
    for s in stocks:
        reason = None
        if _is_risk_name(s['name']):
            reason = 'ST/风险警示/退市整理'
        elif not (s['price'] and s['price'] > 0):
            reason = '停牌或无价格'
        elif not (s['amt'] and s['amt'] >= MIN_AMT):
            reason = '成交额不足 3000 万'
        elif not (s['cap'] and s['cap'] >= MIN_CAP):
            reason = '总市值不足 30 亿'
        elif s['ind'] == '未分类':
            reason = '缺行业分类'
        elif None in (s['roe'], s['growth'], s['eps'], s['pe']):
            reason = '财报/PE 字段不全'
        elif not (s['roe'] > 0 and s['eps'] > 0 and s['pe'] > 0):
            reason = '非盈利（ROE/EPS/PE ≤ 0）'
        elif s['pe'] > MAX_PE:
            reason = 'PE 超过 150 倍'
        elif _near_limit(s):
            reason = '当日涨跌停/接近涨跌停'
        elif not _listed_ok(s['listed'], qd):
            reason = '上市不足 120 日'
        if reason:
            dropped[reason] = dropped.get(reason, 0) + 1
            continue
        universe.append(s)
    return universe, ind_stats, ind_list, dropped


def _is_risk_name(name):
    return bool(name) and any(k in name for k in ('ST', '退')) or (bool(name) and name[0] in 'NC')


def _near_limit(s):
    if s['pct'] is None:
        return True
    lim = 20.0 if s['code'].startswith(('30', '68')) else 10.0
    return s['pct'] >= lim - 0.5 or s['pct'] <= -(lim - 0.5)


def _listed_ok(listed, qd):
    if not listed or qd is None:
        return True
    try:
        d = date.fromisoformat(listed)
    except Exception:
        return True
    return (qd - d).days >= MIN_LISTED_DAYS


def _fund_score(s, ind_stats):
    """基本面推断分（0–100）：成长 30 + 质量 30 + 现金 15 + 估值 25。"""
    g, r = s['growth'], s['rev_yoy']
    rev_known = r is not None
    # 成长 30
    if g <= -30:
        gp = 0.0
    elif g < 0:
        gp = (g + 30) / 30.0 * 8.0
    elif g < 40:
        gp = 8.0 + g / 40.0 * 10.0
    elif g <= 100:
        gp = 18.0 + (g - 40) / 60.0 * 4.0
    else:
        gp = 22.0
    if not rev_known:
        rp = 4.0   # 营收同比缺失给中性偏低分
    elif r <= -20:
        rp = 0.0
    elif r < 0:
        rp = (r + 20) / 20.0 * 3.0
    elif r < 30:
        rp = 3.0 + r / 30.0 * 5.0
    else:
        rp = 8.0
    adj = 0.0
    if rev_known and g > 0 and r < 0:
        adj -= 4.0   # 增收不增利的反面：增利不增收，可能靠非经常/降本
    if rev_known and g < 0 and r > 0:
        adj -= 2.0
    growth_pts = _clamp(gp + rp + adj, 0, 30)

    # 质量 30
    roe = s['roe_ann']
    roe_pts = _clamp(roe * 1.5, 0, 28)
    gm = s['gross']
    gm_pts = 2.0 if (gm is not None and gm >= 30) else (1.0 if (gm is not None and gm >= 15) else (1.0 if gm is None else 0.0))
    quality_pts = _clamp(roe_pts + gm_pts, 0, 30)

    # 现金 15：经营现金流 / 每股收益（同一报告期累计数）
    cash_ratio = None
    if s['cf_ps'] is not None and s['eps'] and s['eps'] > 0:
        cash_ratio = s['cf_ps'] / s['eps']
        if cash_ratio >= 1.2:
            cash_pts = 15.0
        elif cash_ratio >= 0.8:
            cash_pts = 12.0
        elif cash_ratio >= 0.4:
            cash_pts = 8.0
        elif cash_ratio >= 0:
            cash_pts = 4.0
        else:
            cash_pts = 0.0
    else:
        cash_pts = 7.0  # 字段缺失（如银行无毛利率/部分口径）给中性

    # 估值 25：PE 分位 + PB 修正 + 相对行业中位
    ist = ind_stats.get(s['ind']) or {}
    pe = s['pe']
    pe_pts = 14.0 + _clamp(8.0 * math.log2(25.0 / pe), -14.0, 8.0)
    pb = s['pb']
    pb_adj = _clamp(2.5 * math.log2(2.5 / pb), -4.0, 3.0) if (pb and pb > 0) else 0.0
    rel_adj = 0.0
    med = ist.get('peMed')
    if med and med > 0:
        rel_adj = _clamp(4.0 * math.log2(med / pe), -4.0, 4.0)
    val_pts = _clamp(pe_pts + pb_adj + rel_adj, 0, 25)

    total = round(_clamp(growth_pts + quality_pts + cash_pts + val_pts, 0, 100), 1)
    return {
        'score': total,
        'parts': {'growth': round(growth_pts, 1), 'quality': round(quality_pts, 1),
                  'cash': round(cash_pts, 1), 'value': round(val_pts, 1)},
        'cashRatio': cash_ratio,
        'peVsMed': (pe / med) if (med and med > 0) else None,
    }


def _ind_score(s, ind_stats, trends, ind_struct):
    """产业推断分（0–100）：方向基准 + 叠加 + 行业温度 + 个股在行业内的相对强度。"""
    ist = ind_stats.get(s['ind']) or {}
    heat = ist.get('heat')
    heat_pct = (heat or 0) / 100.0
    ds = _match_directions(s['ind'], trends)
    heat_part = heat_pct * 18.0

    ss = ind_struct.get(s['ind']) or {}
    d20 = s['d20']
    rel_pct = _rank_pct(ss.get('d20s', []), d20) if d20 is not None else 0.5
    g_pct = _rank_pct(ss.get('growths', []), s['growth']) if s['growth'] is not None else 0.5
    c_pct = _rank_pct(ss.get('caps', []), s['cap']) if s['cap'] is not None else 0.5
    leader = rel_pct * 8.0 + g_pct * 4.0 + c_pct * 4.0

    if ds:
        base = max(x['base'] for x in ds)
        match_bonus = min(8.0, 4.0 * (len(ds) - 1))
        score = _clamp(base + match_bonus + heat_part + leader, 0, 100)
    else:
        # 未匹配任何未来产业方向：只保留行业温度与个股强度，分数封顶在低位
        score = _clamp(18.0 + heat_part * 0.55 + leader * 0.6, 0, 36)
    return {
        'score': round(score, 1),
        'directions': ds,
        'relPct': rel_pct,
        'heat': heat,
        'heatPct': heat_pct,
        'rs20': (s['d20'] - ist['avg20']) if (s['d20'] is not None and ist.get('avg20') is not None) else None,
        'leader': round(leader, 1),
    }


def _pol_score(s, ind_stats, policies):
    """政策推断分（0–100）：政策基准 + 叠加 + 趋势确认 18 + 基本面确认 18。"""
    ps = _match_directions(s['ind'], policies)
    if not ps:
        return {'score': 0.0, 'policies': [], 'trendConfirm': 0.0, 'fundConfirm': 0.0, 'base': 0.0}
    conf = {'高': 1.0, '中高': 0.95, '中': 0.90}
    base = max(x['base'] * conf.get(x['confidence'], 0.95) for x in ps)
    overlap = min(6.0, 2.0 * (len(ps) - 1))

    ist = ind_stats.get(s['ind']) or {}
    rs = (s['d20'] - ist['avg20']) if (s['d20'] is not None and ist.get('avg20') is not None) else None
    nr = (s['net'] / s['amt'] * 100.0) if (s['net'] is not None and s['amt'] and s['amt'] > 0) else 0.0
    tc = 0.0
    if rs is not None:
        if rs > 0:
            tc += 5.0
        if rs > 8:
            tc += 3.0
        elif rs > 3:
            tc += 1.0
    if nr > 0:
        tc += 4.0
    if (ist.get('avg20') or 0) > 0:
        tc += 3.0
    if (ist.get('breadth') or 0) > 50:
        tc += 3.0
    tc = _clamp(tc, 0, 18.0)

    roe = s['roe_ann'] or 0
    g = s['growth'] or 0
    pe = s['pe']
    fc = 0.0
    fc += 6.0 if roe >= 12 else (3.0 if roe >= 6 else (1.0 if roe > 0 else 0.0))
    fc += 6.0 if g >= 20 else (3.0 if g > 0 else (1.0 if g > -10 else 0.0))
    fc += 4.0 if 0 < pe < 40 else (2.0 if pe < 70 else 0.0)
    if s.get('cashRatio') is not None:
        fc += 2.0 if s['cashRatio'] >= 0.8 else (1.0 if s['cashRatio'] > 0 else 0.0)
    else:
        fc += 1.0
    fc = _clamp(fc, 0, 18.0)

    score = _clamp(base + overlap + tc + fc, 0, 100)
    return {'score': round(score, 1), 'policies': ps, 'trendConfirm': round(tc, 1),
            'fundConfirm': round(fc, 1), 'base': round(base, 1)}


def _risk_penalty(s, pe_vs_med):
    """过热 / 高估值风险扣分（0–8）。"""
    pen = 0.0
    d60, ytd, pe = s['d60'], s['ytd'], s['pe']
    if d60 is not None:
        if d60 > 100:
            pen += 5.0
        elif d60 > 70:
            pen += 3.0
        elif d60 > 50:
            pen += 1.0
    if ytd is not None and ytd > 150:
        pen += 2.0
    if pe is not None:
        if pe > 100:
            pen += 2.0
        elif pe > 80:
            pen += 1.0
    if pe_vs_med is not None and pe_vs_med > 2.5:
        pen += 1.0
    if s.get('turn') is not None and s['turn'] > 25:
        pen += 1.0
    return min(pen, 8.0)


def _verdict(total, fund):
    if total >= 78 and fund >= 58:
        return {'k': 'yes', 'v': '重点推断'}
    if total >= 68:
        return {'k': 'wait', 'v': '跟踪观察'}
    return {'k': 'no', 'v': '暂不推断'}


def _fmt_names(dirs):
    return '、'.join(x['name'] for x in dirs)


def _reasons(s, fund, ind, pol, ist, total_inds):
    # ---- 基本面推断 ----
    bits = ['ROE(年化) ' + _fx(s['roe_ann']) + '%',
            '净利 ' + _pct_txt(s['growth']),
            '营收 ' + (_pct_txt(s['rev_yoy']) if s['rev_yoy'] is not None else '—')]
    if s['gross'] is not None:
        bits.append('毛利率 ' + _fx(s['gross']) + '%')
    bits.append('PE ' + _fx(s['pe']) + 'x')
    if ist.get('peMed'):
        bits.append('行业中位 ' + _fx(ist['peMed'], 0) + 'x')
    if fund['cashRatio'] is not None:
        bits.append('经营现金流/每股收益 ' + _fx(fund['cashRatio'], 2))
    fund_reason = ' · '.join(bits)
    gval = s['growth']
    peg = (s['pe'] / gval) if (gval and 0 < gval <= 150 and s['pe'] and s['pe'] > 0) else None
    low_base = '（低基数高增，需看下一季持续性）' if (gval is not None and gval > 150) else ''
    if fund['score'] >= 75:
        fund_view = '盈利与估值匹配度高' + ('（PEG≈' + _fx(peg, 2) + '）' if peg else '') + low_base + '，若增速延续则估值有消化空间'
    elif fund['score'] >= 60:
        fund_view = '基本面达标' + low_base + '，需跟踪下季增速与现金流是否延续'
    else:
        fund_view = '基本面一般' + ('（PEG≈' + _fx(peg, 2) + '）' if peg else '') + low_base + '，推断更依赖产业/政策弹性'
    # ---- 产业推断 ----
    if ind['directions']:
        dnames = _fmt_names(ind['directions'])
        stages = '/'.join(sorted({x['stage'] for x in ind['directions']}))
        ind_reason = ('匹配产业方向：' + dnames + '（' + stages + '）；行业 20 日 ' + _pct_txt(ist.get('avg20')) +
                      '（温度第 ' + str(ist.get('rank', '—')) + '/' + str(total_inds) + '）、' +
                      '主力净占比 ' + _pct_txt(ist.get('netRatio')) + '、上涨宽度 ' + _fx(ist.get('breadth'), 0) + '%；' +
                      '个股 20 日超额 ' + (_pct_txt(ind['rs20']) if ind['rs20'] is not None else '—'))
    else:
        ind_reason = ('未匹配本地知识库的产业方向；仅按行业动能参与（行业温度 ' + _fx(ind.get('heat'), 1) +
                      '，个股 20 日超额 ' + (_pct_txt(ind['rs20']) if ind['rs20'] is not None else '—') + '）')
    if ind['heat'] is None:
        ind_view = '行业样本不足'
    elif (ind['rs20'] or 0) > 0 and ind['heatPct'] >= 0.6:
        ind_view = '行业动能居前且个股跑赢行业 → 产业趋势与资金共振'
    elif ind['heatPct'] >= 0.5:
        ind_view = '行业温度中上，个股强度一般 → 方向成立但需等资金确认'
    else:
        ind_view = '行业动能偏弱 → 产业推断暂未被行情确认'
    # ---- 政策推断 ----
    if pol['policies']:
        pnames = _fmt_names(pol['policies'])
        confs = '/'.join(sorted({x['confidence'] for x in pol['policies']}))
        pol_reason = ('匹配政策方向：' + pnames + '（置信度 ' + confs + '，' + str(len(pol['policies'])) +
                      ' 项叠加，基准 ' + _fx(pol['base'], 1) + '）；趋势确认 ' + _fx(pol['trendConfirm'], 0) +
                      '/18、基本面确认 ' + _fx(pol['fundConfirm'], 0) + '/18')
        if pol['trendConfirm'] >= 12 and pol['fundConfirm'] >= 11:
            pol_view = '政策方向明确且趋势/盈利双确认 → 政策推断有效'
        elif pol['trendConfirm'] >= 9 or pol['fundConfirm'] >= 9:
            pol_view = '政策方向明确，但趋势或盈利确认只有一项达标 → 等待确认'
        else:
            pol_view = '政策方向明确但个股尚未被数据确认 → 只作观察'
    else:
        pol_reason = '未匹配本地知识库的政策方向'
        pol_view = '无政策方向支撑'
    return fund_reason, fund_view, ind_reason, ind_view, pol_reason, pol_view


def _risks_of(s, fund, ind, pol, ist):
    risks = []
    if (s['growth'] or 0) < 0:
        risks.append('净利同比为负（' + _pct_txt(s['growth']) + '）')
    if s['rev_yoy'] is not None and s['rev_yoy'] < 0:
        risks.append('营收同比为负（' + _pct_txt(s['rev_yoy']) + '）')
    if (s['pe'] or 0) > 80:
        risks.append('PE ' + _fx(s['pe']) + ' 倍，估值偏高')
    if fund.get('peVsMed') is not None and fund['peVsMed'] > 2:
        risks.append('PE 为行业中位 ' + _fx(fund['peVsMed'], 1) + ' 倍')
    if fund['cashRatio'] is not None and fund['cashRatio'] < 0.5:
        risks.append('经营现金流偏弱（现金流/每股收益 ' + _fx(fund['cashRatio'], 2) + '）')
    if (s['d60'] or 0) > 80:
        risks.append('60 日涨幅 ' + _pct_txt(s['d60']) + '，短期过热')
    if (s['ytd'] or 0) > 150:
        risks.append('年内涨幅 ' + _pct_txt(s['ytd']) + '，获利盘厚')
    if (s['roe_ann'] or 0) < 6:
        risks.append('ROE 偏低（' + _fx(s['roe_ann']) + '%）')
    if (s['growth'] or 0) > 300:
        risks.append('净利同比 ' + _pct_txt(s['growth']) + '，低基数高增，需验证持续性')
    if fund['score'] < 55:
        risks.append('基本面推断分偏低（' + _fx(fund['score']) + '），主要靠产业/政策弹性')
    if not ind['directions']:
        risks.append('未匹配明确产业方向')
    if not pol['policies']:
        risks.append('未匹配政策方向')
    return risks


def _invalidates(s, ind, pol):
    out = ['若下一报告期净利同比转负或经营现金流/每股收益跌破 0，基本面推断失效。']
    if ind['directions']:
        out.append('产业失效条件：' + ind['directions'][0]['invalidate'])
    if pol['policies']:
        out.append('政策失效条件：' + pol['policies'][0]['invalidate'])
    if (s['d60'] or 0) > 80:
        out.append('短期过热：若放量滞涨或跌破 20 日均线，优先按风控处理。')
    return out


def compute(rows, funds, quote_date, profile='balanced', quote_time=None):
    """纯计算入口（无网络依赖，便于测试与重放）。"""
    prof = PROFILE_MAP.get(profile) or PROFILE_MAP['balanced']
    w = prof['w']
    universe, ind_stats, ind_list, dropped = _prep_market(rows, funds, quote_date)

    # 行业内分位所需的排序数组（只用参与池，避免被亏损股拉偏）
    ind_struct = {}
    for s in universe:
        st = ind_struct.setdefault(s['ind'], {'d20s': [], 'growths': [], 'caps': []})
        if s['d20'] is not None:
            st['d20s'].append(s['d20'])
        if s['growth'] is not None:
            st['growths'].append(s['growth'])
        if s['cap'] is not None:
            st['caps'].append(s['cap'])
    for st in ind_struct.values():
        for arr in st.values():
            arr.sort()

    scored = []
    for s in universe:
        ist = ind_stats.get(s['ind']) or {}
        fund = _fund_score(s, ind_stats)
        s['cashRatio'] = fund['cashRatio']
        ind = _ind_score(s, ind_stats, INDUSTRY_TRENDS, ind_struct)
        pol = _pol_score(s, ind_stats, POLICY_TRENDS)
        pen = _risk_penalty(s, fund.get('peVsMed'))
        raw = (w['fund'] * fund['score'] + w['ind'] * ind['score'] + w['pol'] * pol['score']) / 100.0
        total = round(_clamp(raw - pen, 0, 100), 1)
        fr, fv, ir, iv, pr, pv = _reasons(s, fund, ind, pol, ist, len(ind_stats))
        scored.append({
            's': s, 'fund': fund, 'ind': ind, 'pol': pol, 'penalty': round(pen, 1),
            'raw': round(raw, 1), 'total': total, 'fr': fr, 'fv': fv, 'ir': ir, 'iv': iv,
            'pr': pr, 'pv': pv, 'ist': ist,
        })

    scored.sort(key=lambda x: (-x['total'], -x['fund']['score'], -(x['s']['amt'] or 0), x['s']['code']))
    for i, x in enumerate(scored, 1):
        x['rankAll'] = i
    buy_n = sum(1 for x in scored if _verdict(x['total'], x['fund']['score'])['k'] == 'yes')
    wait_n = sum(1 for x in scored if _verdict(x['total'], x['fund']['score'])['k'] == 'wait')

    # 选股：每行业最多 2 只，取前 TOP_N
    picks, picked_ind = [], {}
    for x in scored:
        if picked_ind.get(x['s']['ind'], 0) >= MAX_PER_INDUSTRY:
            continue
        picks.append(x)
        picked_ind[x['s']['ind']] = picked_ind.get(x['s']['ind'], 0) + 1
        if len(picks) >= TOP_N:
            break
    for i, x in enumerate(picks, 1):
        x['rank'] = i

    def pick_json(x):
        s = x['s']
        verdict = _verdict(x['total'], x['fund']['score'])
        return {
            'rank': x.get('rank'), 'code': s['code'], 'name': s['name'], 'industry': s['ind'],
            'price': s['price'], 'pct': s['pct'], 'cap': round(s['cap'] / 1e8, 1),
            'amt': round(s['amt'] / 1e8, 2), 'pe': s['pe'], 'pb': round(s['pb'], 2) if s['pb'] else None,
            'roe': round(s['roe_ann'], 1), 'growth': s['growth'],
            'revYoY': s['rev_yoy'], 'gross': s['gross'],
            'cashRatio': round(x['fund']['cashRatio'], 2) if x['fund']['cashRatio'] is not None else None,
            'd20': s['d20'], 'd60': s['d60'], 'ytd': s['ytd'],
            'net': round(s['net'] / 1e8, 2) if s['net'] is not None else None,
            'turn': s['turn'], 'period': s['period'],
            'scores': {'fund': x['fund']['score'], 'ind': x['ind']['score'], 'pol': x['pol']['score'],
                       'total': x['total'], 'raw': x['raw'], 'penalty': x['penalty']},
            'fundParts': x['fund']['parts'],
            'verdict': verdict,
            'industryTags': [{'id': d['id'], 'name': d['name'], 'stage': d['stage']} for d in x['ind']['directions']],
            'policyTags': [{'id': d['id'], 'name': d['name'], 'confidence': d['confidence']} for d in x['pol']['policies']],
            'reasons': {'fund': x['fr'], 'fundView': x['fv'], 'ind': x['ir'], 'indView': x['iv'],
                        'policy': x['pr'], 'policyView': x['pv']},
            'risks': _risks_of(s, x['fund'], x['ind'], x['pol'], x['ist']),
            'invalidate': _invalidates(s, x['ind'], x['pol']),
            'rankAll': x['rankAll'],
        }

    # 方向面板
    def top_for(pred, order_key, limit=3):
        lst = [x for x in scored if pred(x)]
        lst.sort(key=lambda x: (-order_key(x), -x['total'], x['s']['code']))
        return lst[:limit], len(lst)

    industry_dirs = []
    for d in INDUSTRY_TRENDS:
        inds = set(d['industries'])
        agg = _industry_heat_of(ind_stats, d['industries'])
        tops, cnt = top_for(lambda x: x['s']['ind'] in inds, lambda x: x['ind']['score'])
        industry_dirs.append({
            'id': d['id'], 'type': 'industry', 'name': d['name'], 'stage': d['stage'],
            'base': d['base'], 'horizon': d['horizon'], 'thesis': d['thesis'],
            'drivers': d['drivers'], 'risks': d['risks'], 'invalidate': d['invalidate'],
            'industries': d['industries'], 'matched': cnt,
            'stats': {k: (round(v, 2) if isinstance(v, float) else v) for k, v in agg.items()},
            'status': _direction_status(agg['heat'], agg['avg20'], agg['netRatio']),
            'top': [{'code': x['s']['code'], 'name': x['s']['name'], 'total': x['total'],
                     'score': x['ind']['score'], 'industry': x['s']['ind'],
                     'verdict': _verdict(x['total'], x['fund']['score'])} for x in tops],
        })
    industry_dirs.sort(key=lambda x: (-(x['stats'].get('heat') or 0), -x['matched']))

    policy_dirs = []
    for d in POLICY_TRENDS:
        inds = set(d['industries'])
        agg = _industry_heat_of(ind_stats, d['industries'])
        tops, cnt = top_for(lambda x: x['s']['ind'] in inds, lambda x: x['pol']['score'])
        # 该政策方向下匹配个股的平均政策分（只统计已匹配的）
        matched_scores = [x['pol']['score'] for x in scored if x['s']['ind'] in inds][:200]
        avg_pol = _mean(matched_scores) if matched_scores else None
        policy_dirs.append({
            'id': d['id'], 'type': 'policy', 'name': d['name'], 'confidence': d['confidence'],
            'base': round(d['base'] * {'高': 1.0, '中高': 0.95, '中': 0.90}.get(d['confidence'], 0.95), 1),
            'level': d['level'], 'horizon': d['horizon'], 'logic': d['logic'],
            'signals': d['signals'], 'risks': d['risks'], 'invalidate': d['invalidate'],
            'industries': d['industries'], 'matched': cnt, 'avgPolScore': round(avg_pol, 1) if avg_pol is not None else None,
            'stats': {k: (round(v, 2) if isinstance(v, float) else v) for k, v in agg.items()},
            'status': _direction_status(agg['heat'], agg['avg20'], agg['netRatio']),
            'top': [{'code': x['s']['code'], 'name': x['s']['name'], 'total': x['total'],
                     'score': x['pol']['score'], 'industry': x['s']['ind'],
                     'verdict': _verdict(x['total'], x['fund']['score'])} for x in tops],
        })
    policy_dirs.sort(key=lambda x: (-x['matched'], -(x['stats'].get('heat') or 0)))

    industries = [{
        'name': it['name'], 'n': it['n'], 'avgPct': round(it['avgPct'], 2),
        'avg20': round(it['avg20'], 2) if it['avg20'] is not None else None,
        'avg60': round(it['avg60'], 2) if it['avg60'] is not None else None,
        'netRatio': round(it['netRatio'], 2), 'breadth': round(it['breadth'], 1),
        'peMed': round(it['peMed'], 1) if it['peMed'] is not None else None,
        'heat': it['heat'], 'rank': it['rank'],
    } for it in ind_list]

    return {
        'ok': True,
        'kb': kb_summary(),
        'profile': prof,
        'profiles': PROFILES,
        'weights': w,
        'meta': {
            'quoteDate': quote_date, 'quoteTime': quote_time,
            'asOf': None,
            'totalRows': len(rows), 'eligible': len(scored),
            'dropped': dropped, 'industries': len(ind_list),
            'periodCounts': _period_counts(universe),
        },
        'stats': {
            'eligible': len(scored),
            'buy': buy_n, 'watch': wait_n,
            'avgTotal': round(_mean([x['total'] for x in scored]) or 0, 1),
            'avgFund': round(_mean([x['fund']['score'] for x in scored]) or 0, 1),
            'avgInd': round(_mean([x['ind']['score'] for x in scored]) or 0, 1),
            'avgPol': round(_mean([x['pol']['score'] for x in scored if x['pol']['policies']]) or 0, 1),
        },
        'picks': [pick_json(x) for x in picks],
        'directions': {'industry': industry_dirs, 'policy': policy_dirs},
        'industries': industries,
        'notes': NOTES,
    }


def _period_counts(universe):
    c = {}
    for s in universe:
        p = s.get('period') or '未知'
        c[p] = c.get(p, 0) + 1
    return c


# ---------------------------------------------------------------------------
# 对外入口（server.py 调用）
# ---------------------------------------------------------------------------
def infer_payload(qs=''):
    """解析 query（profile=balanced）→ 计算 → 返回 JSON 可序列化 dict。"""
    import urllib.parse
    params = urllib.parse.parse_qs(qs or '')
    profile = (params.get('profile') or ['balanced'])[0]
    if profile not in PROFILE_MAP:
        profile = 'balanced'
    with _payload_lock:
        hit = _payload_cache.get(profile)
        if hit and hit[0] > time.time():
            return hit[1]
    base = _load_base()
    funds = base['fund']
    # 财报 asOf 带上（compute 需要可算 period）
    as_of = funds.get('asOf')
    payload = compute(base['rows'], funds['rows'], base['quoteDate'], profile, base['quoteTime'])
    payload['meta']['asOf'] = as_of
    payload['meta']['updatedAt'] = datetime.now(_BJ).isoformat(timespec='seconds')
    payload['meta']['src'] = 'tencent-snapshot + eastmoney-datacenter'
    with _payload_lock:
        _payload_cache[profile] = (time.time() + 45, payload)
    return payload
