"""选股补充数据。行情源没有行业和财报时，按证券代码关联已披露数据。"""
from concurrent.futures import ThreadPoolExecutor
from datetime import date, datetime, timedelta, timezone
import json
import math
import threading
import time
import urllib.parse
import urllib.request

_BJ = timezone(timedelta(hours=8))
_lock = threading.Lock()
_cache = {}


def _page(report, columns, condition, page):
    query = urllib.parse.urlencode(dict(
        reportName=report, columns=columns, filter=condition, pageNumber=page,
        pageSize=1000, sortColumns='SECUCODE', sortTypes='1'))
    req = urllib.request.Request('https://datacenter-web.eastmoney.com/api/data/v1/get?' + query,
                                 headers={'User-Agent': 'Mozilla/5.0'})
    with urllib.request.urlopen(req, timeout=8) as response:
        result = json.load(response).get('result')
    if not result or not result.get('data'):
        raise ValueError('财务数据页为空')
    return result


def _table(report, columns, condition):
    def read(n):
        return _page(report, columns, condition, n)
    first = read(1)
    pages = int(first['pages'])
    if not 1 <= pages <= 30:
        raise ValueError('财务分页数量异常')
    rows = first['data'][:]
    with ThreadPoolExecutor(max_workers=4) as ex:
        for part in ex.map(read, range(2, pages + 1)):
            rows.extend(part['data'])
    if len(rows) != first['count'] or len({r['SECUCODE'] for r in rows}) != len(rows):
        raise ValueError('财务数据分页不完整或重复')
    return rows


def _number(value):
    return value if type(value) in (int, float) and math.isfinite(value) else None


def _date(value):
    try:
        return date.fromisoformat(str(value)[:10])
    except ValueError:
        return None


def _merge(reports, listings, today):
    # 只关联沪深 A 股，避免同一机构其它证券的上市日覆盖 A 股。
    out = {}
    for row in listings:
        code, listed = row['SECURITY_CODE'], _date(row['LISTING_DATE'])
        if listed and listed <= today and row['SECUCODE'] == code + ('.SH' if code.startswith('6') else '.SZ'):
            out[code] = {'listed': int(listed.strftime('%Y%m%d'))}
    for row in reports:
        code = row['SECURITY_CODE']
        if code not in out or row['SECUCODE'] != code + ('.SH' if code.startswith('6') else '.SZ'):
            continue
        end, notice, update = map(_date, (row['REPORTDATE'], row['NOTICE_DATE'], row['UPDATE_DATE']))
        # 公告只有日期，保守地次日才纳入。最新报表不等于历史时点的财报。
        if not end or not notice or not end <= notice < today or (today - end).days > 200:
            continue
        if update and update >= today:
            continue
        out[code].update(roe=_number(row['WEIGHTAVG_ROE']), growth=_number(row['SJLTZ']),
                         bps=_number(row['BPS']), industry=row['BOARD_NAME'],
                         period=end.isoformat(), disclosed=max(notice, update or notice).isoformat())
    return out


def picker_fundamentals():
    """只缓存当天完成的批次，不把请求参数或当前报表当作历史数据库。"""
    today = datetime.now(_BJ).date()
    with _lock:
        if _cache.get('day') == today and _cache['until'] > time.monotonic():
            return _cache['result']
        listings = _table('RPT_F10_BASIC_ORGINFO', 'SECURITY_CODE,SECUCODE,LISTING_DATE',
                          '(SECURITY_TYPE in ("深交所主板A股","上交所主板A股","深交所创业板A股","上交所科创板A股"))')
        reports = _table('RPT_LICO_FN_CPD',
                         'SECURITY_CODE,SECUCODE,REPORTDATE,NOTICE_DATE,UPDATE_DATE,WEIGHTAVG_ROE,SJLTZ,BPS,BOARD_NAME',
                         '(ISNEW="1")(SECURITY_TYPE_CODE="058001001")')
        result = {'asOf': today.isoformat(), 'rows': _merge(reports, listings, today)}
        _cache.update(day=today, until=time.monotonic() + 3600, result=result)
        return result
