"""固定期限的前向验证。先用沪深 300 的交易日定位，再查个股，停牌不补价。"""
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone
import math
import time

from store import advice_get

BEIJING = timezone(timedelta(hours=8))
WINDOWS = {'S': 5, 'M': 20, 'L': 60}
COST_PCT = 0.20  # 双边费用和滑点合计的情景假设，单位为百分点
_cache = {}


def daily(secid):
    from stock_proxy import _tencent_kline
    now = time.monotonic()
    hit = _cache.get(secid)
    if hit:
        expires, bars = hit
        if now < expires:
            return bars
    data = _tencent_kline(secid, lmt=320, fqt=1)['data']
    if secid != '1.000300' and not data.get('adjusted'):
        raise ValueError('个股缺少前复权行情')
    rows = data['klines']
    bars = {}
    for line in rows:
        day, op, close, high, low, volume, *_ = line.split(',')
        values = tuple(map(float, (op, close, high, low, volume)))
        if all(math.isfinite(v) and v > 0 for v in values):
            bars[day] = values
    if not bars:
        raise ValueError('没有有效日线')
    if len(_cache) >= 512:
        _cache.clear()
    _cache[secid] = (now + 120, bars)
    return bars


def closed_index(now):
    today = now.date().isoformat()
    return {d: bar for d, bar in daily('1.000300').items()
            if d < today or (d == today and (now.hour, now.minute) >= (15, 10))}


def stock_bars(code):
    try:
        return daily(('1.' if code.startswith('6') else '0.') + code)
    except (OSError, ValueError, KeyError, TypeError, IndexError):
        return {}


def measure(code, bars, index, calendar, start, end):
    """下个交易日开盘进，第 N 个交易日收盘出。涨停开和跌停收保守排除。"""
    day, entry, prev, exit_day = (calendar[i] for i in (start, start+1, end-1, end))
    if any(d not in bars for d in (day, entry, prev, exit_day)):
        return None
    threshold = 0.197 if code.startswith(('30', '68')) else 0.097
    if bars[entry][0] / bars[day][1] >= 1+threshold or bars[exit_day][1] / bars[prev][1] <= 1-threshold:
        return None
    net = (bars[exit_day][1] / bars[entry][0] - 1)*100 - COST_PCT
    benchmark = (index[exit_day][1] / index[entry][0] - 1)*100
    return net, net-benchmark


def evaluate(user_id, hz, version):
    if hz not in WINDOWS:
        raise ValueError('请选择短线、中线或长线')
    days = WINDOWS[hz]
    result = dict(ok=True, hz=hz, days=days, version=version, cost=COST_PCT,
                  pending=0, unavailable=0, excluded=0, count=0, dates=0, net=None, excess=None, win=None)
    signals = []
    for row in advice_get(limit=240, user_id=user_id):
        first = row.get('initial')
        if not first or first.get('version') != version:
            continue
        # 只接受服务器在信号当天收到的记录，历史补录不能当作前向样本。
        recorded = first.get('recorded_at')
        if not recorded or datetime.fromtimestamp(recorded, BEIJING).date().isoformat() != row['date']:
            result['excluded'] += sum(p.get('hz') == hz for p in first['picks'])
            continue
        for p in first['picks']:
            if p.get('hz') == hz:
                signals.append((row['date'], p['code']))
    if not signals:
        return result
    index = closed_index(datetime.now(BEIJING))
    if not index:
        raise ValueError('缺少已收盘的沪深300行情')
    calendar = sorted(index)
    positions = {day: i for i, day in enumerate(calendar)}
    batches = {}
    for date, code in signals:
        start = positions.get(date)
        if start is None and calendar and date <= calendar[-1]:
            result['excluded'] += 1
        elif start is None or start + days >= len(calendar):
            result['pending'] += 1
        elif len(batches) < 10 or start in batches:
            batches.setdefault(start, []).append(code)
    codes = sorted({code for group in batches.values() for code in group})
    with ThreadPoolExecutor(max_workers=4) as ex:
        quotes = dict(zip(codes, ex.map(stock_bars, codes)))
    valid = []
    for start, group in batches.items():
        covered = False
        for code in group:
            if not quotes[code]:
                result['unavailable'] += 1
                continue
            point = measure(code, quotes[code], index, calendar, start, start+days)
            if point is None:
                result['excluded'] += 1
            else:
                valid.append(point)
                covered = True
        result['dates'] += int(covered)
    if valid:
        n = len(valid)
        result.update(count=n, net=round(sum(x for x, _ in valid)/n, 2),
                      excess=round(sum(y for _, y in valid)/n, 2),
                      win=round(100*sum(x > 0 for x, _ in valid)/n, 1))
    return result
