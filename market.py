"""行情数据层：DoH 穿透、东财/腾讯双源、市场列表/指数、涨停快照。

从 server.py 拆出（Phase 3），保持函数签名与行为完全不变。
全局缓存（_dns_cache/_http_cache/_tencent_cache 等）在本模块内共享单例。
"""
import concurrent.futures
import datetime
import http.client
import json
import math
import os
import socket
import ssl
import threading
import time
import urllib.parse
import urllib.request

from store import db_conn
from evaluation import BEIJING, closed_index, stock_bars

DOH_URL = 'https://223.5.5.5/resolve'
MARKET_HOST = 'push2.eastmoney.com'
FAKE_NETS = ('198.18.', '198.19.', '0.0.0.0', '127.')
TENCENT_RANK = ('https://proxy.finance.qq.com/cgi/cgi-bin/rank/hs/getBoardRankList'
                '?board_code=aStock&sort_type=PriceRatio&direct=down&offset=%d&count=%d')
TENCENT_QUOTE = 'https://qt.gtimg.cn/q=%s'
INDEX_CODES = 'sh000001,sz399001,sz399006,sh000300'
_cache_lock = threading.Lock()
_tencent_fetch_lock = threading.Lock()
_limitup_fetch_lock = threading.Lock()
_dns_cache = {}     # host -> (ip, expire_ts)
_http_cache = {}    # path -> (payload_bytes, expire_ts)
_tencent_cache = {}  # {'at': ts, 'rows': [...], 'total': n}
_em_block_until = {'ts': 0}   # 东财接口失败后的熔断时间（60 秒内直接走备用源）


class _PinnedHTTPSConnection(http.client.HTTPSConnection):
    """连到指定 IP，但 TLS 握手仍用真实域名做 SNI 与证书校验。"""

    def __init__(self, host, ip, port=443, timeout=8):
        super().__init__(host, port, timeout=timeout)
        self._ip = ip

    def connect(self):
        sock = socket.create_connection((self._ip, self.port), self.timeout)
        self.sock = self._context.wrap_socket(sock, server_hostname=self.host)


def _is_fake(ip):
    return any(ip.startswith(p) for p in FAKE_NETS)


def resolve_real(host, ttl=600):
    """走 DoH 拿真实 IPv4；跳过 fake-ip 段。结果缓存 10 分钟。"""
    with _cache_lock:
        hit = _dns_cache.get(host)
        if hit and hit[1] > time.time():
            return hit[0]
    ip = None
    try:
        req = urllib.request.Request(
            DOH_URL + '?name=' + urllib.parse.quote(host) + '&type=A',
            headers={'Accept': 'application/dns-json'})
        with urllib.request.urlopen(req, timeout=5) as r:
            data = json.loads(r.read().decode('utf-8', 'replace'))
        for ans in data.get('Answer') or []:
            ipv4 = ans.get('data') or ''
            if ans.get('type') == 1 and not _is_fake(ipv4):
                ip = ipv4
                break
    except Exception:
        ip = None
    if not ip:
        # DoH 不通时退回系统解析，同样过滤假地址
        try:
            for info in socket.getaddrinfo(host, 443, socket.AF_INET):
                cand = info[4][0]
                if not _is_fake(cand):
                    ip = cand
                    break
        except Exception:
            pass
    if not ip:
        raise ValueError('无法解析 %s 的真实地址（可能是 VPN 的 fake-ip 拦截）' % host)
    with _cache_lock:
        _dns_cache[host] = (ip, time.time() + ttl)
    return ip


def _em_get(path, timeout):
    """按域名直连（让 VPN 按域名规则路由，fake-ip 也能正确映射）。"""
    conn = http.client.HTTPSConnection(MARKET_HOST, 443, timeout=timeout)
    try:
        conn.request('GET', path, headers={
            'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/145.0 Safari/537.36',
            'Referer': 'https://quote.eastmoney.com/',
            'Accept': '*/*',
        })
        resp = conn.getresponse()
        raw = resp.read()
        if resp.status != 200:
            raise ValueError('行情接口返回 HTTP %d' % resp.status)
        return raw
    finally:
        conn.close()


def fetch_quote_host(path, timeout=10, cache_ttl=8):
    """向东方财富行情主机发 GET，返回去掉 JSONP 包裹的原始字节。

    优先按域名直连（尊重 VPN 的域名分流规则，如 push2 的 DIRECT）；
    域名失败时退回 DoH 解析真实 IP + SNI 固定域名（应对 fake-ip 劫持）。"""
    key = path
    with _cache_lock:
        hit = _http_cache.get(key)
        if hit and hit[1] > time.time():
            return hit[0]
    try:
        raw = _em_get(path, timeout)
    except Exception:
        ip = resolve_real(MARKET_HOST)
        conn = _PinnedHTTPSConnection(MARKET_HOST, ip, timeout=timeout)
        try:
            conn.request('GET', path, headers={
                'Host': MARKET_HOST,
                'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/145.0 Safari/537.36',
                'Referer': 'https://quote.eastmoney.com/',
                'Accept': '*/*',
            })
            resp = conn.getresponse()
            raw = resp.read()
            if resp.status != 200:
                raise ValueError('行情接口返回 HTTP %d' % resp.status)
        finally:
            conn.close()
    # 去掉 cb(...) 包裹，统一返回纯 JSON
    text = raw.decode('utf-8', 'replace').strip()
    if text.startswith('{') or text.startswith('['):
        body = text.encode('utf-8')
    elif '(' in text and text.endswith(');'):
        body = text[text.index('(') + 1:-2].encode('utf-8')
    else:
        raise ValueError('行情接口返回了非 JSON 内容')
    if cache_ttl:
        with _cache_lock:
            if len(_http_cache) > 300:
                _http_cache.clear()
            _http_cache[key] = (body, time.time() + cache_ttl)
    return body


# ---------------------------------------------------------------------------
# 备用行情源：腾讯财经
#
# 什么时候用：东方财富 push2 接口在当前网络被拦（TLS 能握手、根路径能通，
# 唯独 /api/qt/* 返回空响应）时，自动切到腾讯。
#
# 覆盖度：腾讯榜单接口一次给全 A 股 4600+ 只，字段比东财只多不少——
#   现价/涨跌幅/成交额/换手/量比/振幅/PE(TTM)/总市值/流通市值、
#   近 60 日涨幅 zdf_d60、年内涨幅 zdf_y、主力净流入 zljlr、主力 5 日流入。
# 缺：当日最高/最低/开盘（只影响 D2 的「收盘位置」一项，退化为中性 0.5）、
#     ROE/净利同比/行业（行业退化为板块：主板/创业板/科创板）。
# 做法：把腾讯字段翻译成东财的 f2/f3/f6… 字段名，前端解析逻辑一行不用改。
# ---------------------------------------------------------------------------

_EM_TYPE_TO_BOARD = {
    'GP-A': '主板', 'GP-A-CYB': '创业板', 'GP-A-KCB': '科创板', 'GP-A-BJ': '北交所',
}


def _f(v, default=0.0):
    try:
        x = float(v)
        return x if math.isfinite(x) else default
    except (TypeError, ValueError):
        return default


def _tencent_rank_page(offset, count=200):
    req = urllib.request.Request(
        TENCENT_RANK % (offset, count),
        headers={'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) '
                               'AppleWebKit/537.36 (KHTML, like Gecko) Chrome/145.0 Safari/537.36',
                 'Referer': 'https://gu.qq.com/'})
    with urllib.request.urlopen(req, timeout=10) as r:
        data = json.loads(r.read().decode('utf-8', 'replace'))
    d = data.get('data') or {}
    return d.get('rank_list') or [], int(d.get('total') or 0)


def _rank_to_em(item):
    """腾讯榜单行 → 东财 clist 行（字段名对齐前端 parseRow）。"""
    raw = str(item.get('code') or '')
    code = raw[2:] if raw[:2] in ('sh', 'sz') else raw
    price = _f(item.get('zxj'))
    pct = _f(item.get('zdf'), None)
    net = _f(item.get('zljlr'), None)
    buy5 = _f(item.get('zllr_d5'), None)
    sell5 = _f(item.get('zllc_d5'), None)
    # 五日累计包含今天，先扣掉当日净额，避免同一笔资金重复确认。
    prior = (buy5 - sell5 - net) if None not in (buy5, sell5, net) else None
    prev = price - _f(item.get('zd'))
    board = _EM_TYPE_TO_BOARD.get(str(item.get('stock_type')), '主板')
    return {
        'f2': price,                        # 现价
        'f3': pct,                          # 涨跌幅 %
        'f6': _f(item.get('turnover')) * 1e4,   # 成交额（万元 → 元）
        'f7': _f(item.get('zf')),           # 振幅 %
        'f8': _f(item.get('hsl')),          # 换手率 %
        'f10': _f(item.get('lb')),          # 量比
        'f12': code,
        'f14': item.get('name') or '',
        'f15': price,                       # 腾讯榜单无最高价，退化为现价
        'f16': price,                       # 同上，收盘位置按中性 0.5 处理
        'f17': prev,                        # 今开缺失，用昨收占位（仅展示用）
        'f18': prev,                        # 昨收
        'f20': _f(item.get('zsz')) * 1e8,   # 总市值（亿 → 元）
        'f21': _f(item.get('ltsz')) * 1e8,  # 流通市值
        'd5': _f(item.get('zdf_d5'), None),
        'd20': _f(item.get('zdf_d20'), None),
        'priorNet': prior * 1e4 if prior is not None else None,
        'f24': _f(item.get('zdf_d60'), None),     # 近 60 日涨幅 %
        'f25': _f(item.get('zdf_y'), None),       # 年内涨幅 %
        'f26': None,                           # 上市日期缺失
        'f37': None,                           # ROE 缺失（质量分退化为中性）
        'f46': None,                           # 净利同比缺失
        'f62': net * 1e4 if net is not None else None, # 主力净流入（万元 → 元）
        'f100': board,                      # 行业退化为板块
        'f115': _f(item.get('pe_ttm'), None),     # PE(TTM)
    }


def tencent_snapshot(ttl=60):
    """全市场快照（腾讯源），缓存 ttl 秒。返回 (rows, total)。"""
    now = time.time()
    with _cache_lock:
        if _tencent_cache.get('rows') and _tencent_cache.get('at', 0) + ttl > now:
            return _tencent_cache['rows'], _tencent_cache['total']
    with _tencent_fetch_lock:
        now = time.time()
        with _cache_lock:
            if _tencent_cache.get('rows') and _tencent_cache.get('at', 0) + ttl > now:
                return _tencent_cache['rows'], _tencent_cache['total']
        first, total = _tencent_rank_page(0, 200)
        rows = [_rank_to_em(x) for x in first]
        pages = max(1, (total + 199) // 200)
        if pages > 1:
            with concurrent.futures.ThreadPoolExecutor(max_workers=6) as ex:
                futs = [ex.submit(_tencent_rank_page, i * 200, 200) for i in range(1, pages)]
                for i, fut in enumerate(futs, 1):
                    try:
                        page, count = fut.result()
                    except Exception:
                        page, count = _tencent_rank_page(i * 200, 200)
                    if count != total or not page:
                        raise ValueError('腾讯行情分页发生变化，请刷新')
                    rows.extend(_rank_to_em(x) for x in page)
        if total <= 0 or len(rows) != total:
            raise ValueError('腾讯行情返回不完整')
        seen, out = set(), []
        for r in rows:
            if not r['f12'] or r['f12'] in seen:
                continue
            seen.add(r['f12'])
            if r['f2'] > 0:
                out.append(r)
        # 涨幅排序在翻页期间会变动。小幅重复可去重，明显缺页不能冒充完整行情。
        if len(seen) < total * 0.98 or not out:
            raise ValueError('腾讯行情重复过多或缺少价格')
        with _cache_lock:
            _tencent_cache.update({'at': time.time(), 'rows': out, 'total': len(out)})
        return out, len(out)


def _tencent_index_payload():
    """腾讯指数行情 → 东财 ulist.np 结构（f2/f3/f6/f12/f14/f124）。"""
    req = urllib.request.Request(
        TENCENT_QUOTE % INDEX_CODES,
        headers={'Referer': 'https://gu.qq.com/', 'User-Agent': 'Mozilla/5.0'})
    with urllib.request.urlopen(req, timeout=8) as r:
        text = r.read().decode('gbk', 'replace')
    diff = []
    for line in text.split(';'):
        line = line.strip()
        if not line.startswith('v_') or '="' not in line:
            continue
        body = line.split('="', 1)[1].rstrip('"')
        p = body.split('~')
        if len(p) < 40:
            continue
        ts = None
        stamp = p[30] if len(p) > 30 else ''
        if len(stamp) >= 14 and stamp[:8].isdigit():
            try:
                import datetime as _dt
                d = _dt.datetime.strptime(stamp[:14], '%Y%m%d%H%M%S')
                ts = int(d.replace(tzinfo=_dt.timezone(_dt.timedelta(hours=8))).timestamp())
            except Exception:
                ts = None
        diff.append({
            'f2': _f(p[3]), 'f3': _f(p[32]), 'f6': _f(p[37]) * 1e4,
            'f12': p[2], 'f14': p[1], 'f124': ts,
        })
    return {'rc': 0, 'data': {'total': len(diff), 'diff': diff, 'src': 'tencent'}}


# 数据源优先级：tencent = 腾讯财经优先（东财不可达网络下的默认）；
# eastmoney = 东财优先（正常网络）。任一侧失败都会自动切另一侧。
PRIMARY_SOURCE = 'eastmoney'


def _em_list(qs):
    # 瞬时抖动重试一次：一次失败就熔断 60 秒会把整批数据打成腾讯源
    try:
        body = fetch_quote_host('/api/qt/clist/get?' + qs, timeout=8, cache_ttl=8)
    except Exception:
        time.sleep(0.2)
        body = fetch_quote_host('/api/qt/clist/get?' + qs, timeout=8, cache_ttl=0)
    obj = json.loads(body.decode('utf-8', 'replace'))
    data = obj.get('data')
    if not isinstance(data, dict):
        raise ValueError('东财行情列表返回为空')
    data['src'] = 'eastmoney'
    return obj


def _tx_list(pn, pz):
    rows, total = tencent_snapshot()
    start = (pn - 1) * pz
    return {'rc': 0, 'data': {
        'total': total, 'diff': rows[start:start + pz], 'src': 'tencent',
    }}


_DEFAULT_INDEX_QS = 'fltt=2&secids=1.000001,0.399001,0.399006,1.000300&fields=f2,f3,f6,f12,f14,f124'


def _em_index(qs):
    params = urllib.parse.parse_qs(qs or '')
    if not params.get('secids'):
        qs = _DEFAULT_INDEX_QS + ('&' + qs if qs else '')
    body = fetch_quote_host('/api/qt/ulist.np/get?' + qs, timeout=6, cache_ttl=8)
    obj = json.loads(body.decode('utf-8', 'replace'))
    data = obj.get('data')
    if not isinstance(data, dict) or not data.get('diff'):
        raise ValueError('东财指数返回为空')
    data['src'] = 'eastmoney'
    return obj


def market_list_payload(qs):
    """统一入口：按 PRIMARY_SOURCE 决定先后，失败自动切换另一侧。

    选股引擎会显式传 src=em / src=tx：整批数据必须来自同一侧，
    否则东财行（有 ROE/PB/上市日期）和腾讯行（没有）混在一起，
    中长线档的财务门槛会误杀全部标的。
    """
    params = urllib.parse.parse_qs(qs)
    pn = max(1, int(_f((params.get('pn') or ['1'])[0], 1)))
    pz = max(1, min(200, int(_f((params.get('pz') or ['100'])[0], 100))))
    want = (params.get('src') or [''])[0].lower()
    if want == 'tx':
        return _tx_list(pn, pz)
    if want == 'em':
        return _em_list(qs)      # 显式指定时绕过 60 秒熔断，失败直接报错由前端整批换源

    if PRIMARY_SOURCE == 'tencent':
        try:
            return _tx_list(pn, pz)
        except Exception:
            pass
        return _em_list(qs)

    with _cache_lock:
        blocked = time.time() < _em_block_until['ts']
    if not blocked:
        try:
            return _em_list(qs)
        except Exception:
            with _cache_lock:
                _em_block_until['ts'] = time.time() + 60
    return _tx_list(pn, pz)


def market_index_payload(qs):
    if PRIMARY_SOURCE == 'tencent':
        try:
            return _tencent_index_payload()
        except Exception:
            pass
        return _em_index(qs)

    with _cache_lock:
        blocked = time.time() < _em_block_until['ts']
    if not blocked:
        try:
            return _em_index(qs)
        except Exception:
            with _cache_lock:
                _em_block_until['ts'] = time.time() + 60
    return _tencent_index_payload()


# ============================================================
# 涨停地图 · 全市场实时聚合接口
# 一次请求返回涨跌家数 / 涨停跌停名单 / 涨跌幅分布 / 行业资金 / 指数。
# 所有数字由实时行情快照现算，前端不再内置任何写死常量。
# 口径说明：快照无逐笔盘口，故「封单额」不可得，改用主力净流入（f62）
# 衡量资金强度；连板数同理无历史 K 线，不做编造，按涨幅分层展示。
# ============================================================
_LIMITUP_TTL = 20  # 秒；与行情源缓存错开，保证刷新有感知
_limitup_cache = {'at': 0, 'payload': None}


def _limit_board(code, name):
    """按板块返回涨停幅度阈值（%）。ST 5%，科创/创业 20%，北交 30%，其余 10%。"""
    name = name or ''
    if 'ST' in name.upper():
        return 5.0
    c = str(code)
    if c[:2] in ('68', '30'):
        return 20.0
    if c[:1] in ('8', '4', '9'):
        return 30.0
    return 10.0


def limitup_snapshot_payload():
    now = time.time()
    with _cache_lock:
        if _limitup_cache['payload'] and now - _limitup_cache['at'] < _LIMITUP_TTL:
            out = dict(_limitup_cache['payload'])
            out['cached'] = True
            return out
    with _limitup_fetch_lock:
        now = time.time()
        with _cache_lock:
            if _limitup_cache['payload'] and now - _limitup_cache['at'] < _LIMITUP_TTL:
                out = dict(_limitup_cache['payload'])
                out['cached'] = True
                return out
        return _compute_limitup_snapshot(now)


def _compute_limitup_snapshot(now):
    rows, total = tencent_snapshot()

    up = down = flat = 0
    lu, ld = [], []
    dist = {'limitUp': 0, 'gt7': 0, '5to7': 0, '2to5': 0, '0to2': 0,
            'flat': 0, '0to2dn': 0, '2to5dn': 0, '5to7dn': 0, 'lt7dn': 0, 'limitDown': 0}
    amount = 0.0

    for r in rows:
        pct = r.get('f3')
        if not isinstance(pct, (int, float)):
            continue
        amount += _f(r.get('f6'))
        if pct > 0.005:
            up += 1
        elif pct < -0.005:
            down += 1
        else:
            flat += 1

        thr = _limit_board(r.get('f12'), r.get('f14'))
        is_lu = pct >= thr - 0.15
        is_ld = pct <= -thr + 0.15
        if is_lu:
            dist['limitUp'] += 1
        elif is_ld:
            dist['limitDown'] += 1
        elif pct > 7:
            dist['gt7'] += 1
        elif pct > 5:
            dist['5to7'] += 1
        elif pct > 2:
            dist['2to5'] += 1
        elif pct > 0:
            dist['0to2'] += 1
        elif pct == 0:
            dist['flat'] += 1
        elif pct > -2:
            dist['0to2dn'] += 1
        elif pct > -5:
            dist['2to5dn'] += 1
        elif pct > -7:
            dist['5to7dn'] += 1
        else:
            dist['lt7dn'] += 1

        net = _f(r.get('f62'), None)
        item = {
            'code': r.get('f12'), 'name': r.get('f14'),
            'price': _f(r.get('f2')), 'pct': pct,
            'turnover': _f(r.get('f8')), 'fcap': _f(r.get('f21')) / 1e8,
            'amount': _f(r.get('f6')) / 1e8, 'inflow': net / 1e8 if net is not None else None,
            'ind': r.get('f100') or '其他', 'board': thr,
        }
        if is_lu:
            lu.append(item)
        if is_ld:
            ld.append(item)

    lu.sort(key=lambda x: (-x['pct'], x['inflow'] is None, -(x['inflow'] or 0)))
    ld.sort(key=lambda x: (x['pct'], x['inflow'] is None, x['inflow'] or 0))

    # 行业（板块）资金：按 f100 聚合涨停数与主力净流入
    ind_map = {}
    for r in rows:
        key = r.get('f100') or '其他'
        a = ind_map.setdefault(key, {'name': key, 'n': 0, 'lu': 0, 'inflow': 0.0, 'pctSum': 0.0, 'cnt': 0})
        a['n'] += 1
        a['inflow'] += _f(r.get('f62')) / 1e8
        if isinstance(r.get('f3'), (int, float)):
            a['pctSum'] += r['f3']
            a['cnt'] += 1
    for d in lu:
        if d['ind'] in ind_map:
            ind_map[d['ind']]['lu'] += 1
    sectors = [dict(v, pct=(v['pctSum'] / v['cnt'] if v['cnt'] else 0))
               for v in ind_map.values() if v['n'] >= 3]
    sectors.sort(key=lambda x: -x['inflow'])

    # 资金净流入 TOP（替代不可得的封单额）
    inflow_top = sorted(
        [{'code': r.get('f12'), 'name': r.get('f14'), 'pct': _f(r.get('f3')),
          'inflow': _f(r.get('f62')) / 1e8, 'fcap': _f(r.get('f21')) / 1e8,
          'ind': r.get('f100') or '其他'}
         for r in rows if isinstance(r.get('f3'), (int, float)) and r['f3'] > 0 and _f(r.get('f62')) > 0],
        key=lambda x: -x['inflow'])[:12]

    payload = {
        'ok': True, 'at': time.strftime('%Y-%m-%d %H:%M:%S', time.localtime(now)),
        'ts': int(now), 'src': 'tencent', 'cached': False,
        'total': total, 'covered': len(rows),
        'up': up, 'down': down, 'flat': flat,
        'limitUp': len(lu), 'limitDown': len(ld),
        'upRatio': round(up / max(1, up + down + flat) * 100, 1),
        'amount': amount / 1e8, 'dist': dist,
        'list': lu, 'downList': ld[:12],
        'sectors': sectors[:12], 'inflowTop': inflow_top,
    }
    with _cache_lock:
        _limitup_cache.update({'at': now, 'payload': payload})
    return payload


# ============================================================
# 东财涨停 / 炸板 / 跌停池（连板数 · 封单额 · 炸板率的唯一可靠来源）
# ------------------------------------------------------------
# 自建推断（"连续出现在涨停名单的天数"）只能猜连板，样本不足就只能显示未知。
# 东财这三个池子直接给 lbc（连板数）、fund（封单额）、zbc（炸板次数）——
# 抓得到就用它，抓不到才退回推断，绝不拿"未知"当结论。
# ============================================================
ZT_POOL_HOST = 'push2ex.eastmoney.com'
ZT_POOL_UT = '7eea3edcaed734bea9cbfc24409ed989'
# kind -> (接口名, 排序参数)
ZT_POOL_KINDS = {
    'zt': ('getTopicZTPool', 'fbt%3Aasc'),   # 涨停池
    'zb': ('getTopicZBPool', 'fbt%3Aasc'),   # 炸板池
    'dt': ('getTopicDTPool', 'fund%3Aasc'),  # 跌停池
}
_ZT_POOL_LIVE_TTL = 30      # 当日缓存 30 秒，盘中要能刷新
_ZT_POOL_HIST_TTL = 3600    # 历史日期不会变，缓存 1 小时
_zt_pool_cache = {}         # (kind, 'YYYYMMDD') -> (at_ts, payload)
_zt_pool_lock = threading.Lock()


def _fbt_str(v):
    """东财首封时间 92500 → '09:25'。"""
    try:
        return str(int(v)).zfill(6)[:2] + ':' + str(int(v)).zfill(6)[2:4]
    except Exception:
        return ''


def _pool_row(p):
    """规范化一条池子记录。

    单位陷阱（踩过一次）：东财这个接口的价格字段 p 是**厘**，不是分。
    九阳股份 38.56 元返回 38560，克来机电 18.60 元返回 18600，
    除以 100 会让所有价格放大 10 倍——看不见还好，一买入就是十倍成本。
    金额类字段（fund/amount/ltsz）是元，换手 hs 是百分数，都不用动。
    """
    zttj = p.get('zttj') or {}
    try:
        days = int(zttj.get('days')) if zttj.get('days') else None
        ct = int(zttj.get('ct')) if zttj.get('ct') else None
    except Exception:
        days = ct = None
    return {
        'code': str(p.get('c') or ''), 'name': p.get('n') or '',
        'price': round((p.get('p') or 0) / 1000.0, 2),     # 厘 → 元
        'pct': round(p.get('zdp') or 0, 2),
        'board': int(p.get('lbc') or 1),                  # 连板数（真实字段）
        'fund': round((p.get('fund') or 0) / 1e8, 2),     # 封单额（亿）
        'amount': round((p.get('amount') or 0) / 1e8, 2), # 成交额（亿）
        'fcap': round((p.get('ltsz') or 0) / 1e8, 2),     # 流通市值（亿）
        'turnover': round(p.get('hs') or 0, 2),           # 换手率 %
        'zbc': int(p.get('zbc') or 0),                    # 炸板次数
        'fbt': _fbt_str(p.get('fbt')),                    # 首次封板时间
        'ind': p.get('hybk') or '其他',                    # 行业板块
        'zt_days': days, 'zt_ct': ct,                     # 涨停统计（N 天 M 板）
    }


def em_pool(kind='zt', day=None, force=False):
    """抓东财涨停/炸板/跌停池。day='YYYYMMDD'，默认今天。

    返回 {'ok','date','total','list','map','max_board','ladder','error'}。
    ok=False 表示接口不可用（网络/反爬），调用方必须退到推断或明确提示，
    绝不能当成"今天没有涨停"——空池和抓不到是两件事。
    """
    kind = kind if kind in ZT_POOL_KINDS else 'zt'
    today = time.strftime('%Y%m%d')
    day = day or today
    is_today = (day == today)
    ttl = _ZT_POOL_LIVE_TTL if is_today else _ZT_POOL_HIST_TTL
    now = time.time()

    with _zt_pool_lock:
        hit = _zt_pool_cache.get((kind, day))
        if hit and not force and now - hit[0] < ttl:
            return hit[1]

    path, sort = ZT_POOL_KINDS[kind]
    url = ('https://%s/%s?ut=%s&dpt=wz.ztzt&Pageindex=0&pagesize=300'
           '&sort=%s&date=%s' % (ZT_POOL_HOST, path, ZT_POOL_UT, sort, day))
    rows, err = None, ''
    for _try in range(2):
        try:
            req = urllib.request.Request(url, headers={
                'User-Agent': ('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) '
                               'AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120 Safari/537.36'),
                'Referer': 'https://quote.eastmoney.com/',
                'Accept': '*/*',
            })
            raw = urllib.request.urlopen(req, timeout=8).read().decode('utf-8', 'ignore')
            j = json.loads(raw)
            if j.get('rc') not in (0, None):
                err = 'rc=%s' % j.get('rc')
                time.sleep(0.15)
                continue
            rows = ((j.get('data') or {}).get('pool')) or []
            err = ''
            break
        except Exception as e:
            err = '%s: %s' % (type(e).__name__, e)
            rows = None
            time.sleep(0.15)

    if rows is None:
        return {'ok': False, 'date': day, 'total': 0, 'list': [], 'map': {},
                'max_board': 0, 'ladder': [], 'error': err or 'pool unreachable'}

    items = [_pool_row(p) for p in rows if p.get('c')]
    ladder = {}
    for it in items:
        ladder[it['board']] = ladder.get(it['board'], 0) + 1
    payload = {
        'ok': True, 'date': day, 'total': len(items), 'list': items,
        'map': {it['code']: it for it in items},
        'max_board': max([it['board'] for it in items] or [0]),
        'ladder': [{'board': k, 'n': ladder[k]} for k in sorted(ladder, reverse=True)],
        'error': '',
    }
    with _zt_pool_lock:
        _zt_pool_cache[(kind, day)] = (time.time(), payload)
    return payload


def zt_broken_rate(lu_total, zb_total):
    """炸板率 = 炸板数 / (涨停数 + 炸板数)。短线情绪最灵敏的指标之一：
    封住的封住了，炸的炸开了，比值越高说明追高越危险。"""
    try:
        lu_total = int(lu_total or 0)
        zb_total = int(zb_total or 0)
    except Exception:
        return None
    if lu_total + zb_total <= 0:
        return None
    return round(zb_total * 100.0 / (lu_total + zb_total), 1)


def _recent_trade_days(n=15):
    """最近 n 个自然日（含今天）的 YYYYMMDD 列表，倒序。周末直接跳过。"""
    from datetime import date as _d, timedelta as _td
    out, cur = [], _d.today()
    while len(out) < n and len(out) < 40:
        if cur.weekday() < 5:
            out.append(cur.strftime('%Y%m%d'))
        cur = cur - _td(days=1)
    return out


def zt_pool_backfill(days=15, force=False):
    """把最近若干交易日的涨停/炸板/跌停池补进 zt_daily，让情绪趋势立刻有历史。

    接口支持按日期回溯，所以历史不必靠"每天点一次"慢慢攒。
    已存在的日期默认跳过（force=True 才重写），可重复调用。
    返回 {'ok','added','days'}。
    """
    want = _recent_trade_days(days)
    if not want:
        return {'ok': False, 'added': 0, 'days': [], 'error': 'no trade day'}
    with db_conn() as c:
        have = {r[0] for r in c.execute(
            'SELECT date FROM zt_daily WHERE date >= ?', (want[-1][:4] + '-01-01',)).fetchall()}
    todo = [d for d in want if force or ('%s-%s-%s' % (d[:4], d[4:6], d[6:])) not in have]
    if not todo:
        return {'ok': True, 'added': 0, 'days': [], 'error': ''}

    def _one(day):
        zt = em_pool('zt', day)
        if not zt.get('ok'):
            return None
        return day, zt, em_pool('zb', day), em_pool('dt', day)

    results = []
    with concurrent.futures.ThreadPoolExecutor(max_workers=4) as ex:
        for r in ex.map(_one, todo):
            if r:
                results.append(r)

    added = 0
    with db_conn() as c:
        for day, zt, zb, dt in results:
            ds = '%s-%s-%s' % (day[:4], day[4:6], day[6:])
            lu_n = zt.get('total') or 0
            zb_n = (zb.get('total') or 0) if zb.get('ok') else 0
            ld_n = (dt.get('total') or 0) if dt.get('ok') else 0
            if lu_n <= 0 and ld_n <= 0:
                continue                      # 非交易日（节假日）返回空池，跳过
            br = zt_broken_rate(lu_n, zb_n)
            # 历史回补拿不到全市场涨跌比，用 None 表示未知，不塞 0 冒充
            emotion = dragon_emotion_label(lu_n, ld_n, zt.get('max_board') or 0, None, br)
            c.execute('''INSERT OR REPLACE INTO zt_daily
                (date, limit_up, limit_down, up_ratio, amount, max_board,
                 board_ladder, sector_top, emotion, lu_codes, broken, broken_rate)
                VALUES (?,?,?,?,?,?,?,?,?,?,?,?)''', (
                ds, lu_n, ld_n, None, 0, zt.get('max_board') or 0,
                json.dumps(zt.get('ladder') or [], ensure_ascii=False), '[]',
                emotion,
                json.dumps([x['code'] for x in (zt.get('list') or [])], ensure_ascii=False),
                zb_n, br))
            added += 1
        c.commit()
    return {'ok': True, 'added': added, 'days': [r[0] for r in results], 'error': ''}


# ============================================================
# 龙头战法 · 情绪数据落库与选股
# ------------------------------------------------------------
# 涨停名单、连板数、封单额、炸板次数全部取自东财池子（真实字段）；
# 资金净流入、流通市值等补充字段取自腾讯全市场扫描。
# 连板数不靠推断——推断只在东财池不可用时兜底，并在前端明确标注。
# ============================================================

_ths_reason_cache = {}


def _ths_reasons(date_str=None):
    """同花顺涨停池 → {6位代码: 涨停原因}。

    东财池只给行业（hybk），给不出"为什么涨停"。同花顺的 reason_type
    是人工归因的题材标签（如"算力+存储新品+战略合作"），短线最看这个。
    拿不到就返回空字典，前端不显示这一列，不编造原因。
    """
    # 周末 / 节假日直接传当天会拿到空数组，向前回溯最多 4 天找最近交易日
    days = [date_str] if date_str else [
        (datetime.date.today() - datetime.timedelta(days=i)).strftime('%Y%m%d')
        for i in range(4)
    ]
    out = {}
    for d in days:
        hit = _ths_reason_cache.get(d)
        if hit and time.time() - hit[0] < 300:
            return hit[1]
        base = ('https://data.10jqka.com.cn/dataapi/limit_up/limit_up_pool?page=%d&limit=200'
                '&field=199112,10,9001,330323,330324,330325,9002,330329,133971,133970,'
                '1968584,3475914,9003,9004&filter=HS,GEM2STAR&order_field=330324&order_type=0'
                '&date=' + d)
        try:
            for page in (1, 2, 3):
                req = urllib.request.Request(base % page, headers={
                    'User-Agent': ('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) '
                                   'AppleWebKit/537.36 Chrome/120 Safari/537.36'),
                    'Referer': 'https://data.10jqka.com.cn/',
                })
                with urllib.request.urlopen(req, timeout=10) as r:
                    j = json.loads(r.read().decode('utf-8', 'replace'))
                data = j.get('data') or {}
                info = data.get('info') or []
                for it in info:
                    code = str(it.get('code') or '')
                    reason = it.get('reason_type')
                    if code and reason:
                        out[code] = reason
                total = ((data.get('page') or {}).get('total') or 0)
                if len(out) >= total or not info:
                    break
        except Exception:
            out = {}
        if out:
            _ths_reason_cache[d] = (time.time(), out)
            return out
    return {}


def dragon_analog():
    """同景矩阵：当前"阶段 + 连续第几天"在历史上对应什么样的次日。

    短线真正要的不是"今天多少度"，而是"上次这个位置之后怎么走的"。
    样本不足 2 个时明说样本数，不给伪结论。
    """
    with db_conn() as c:
        rows = [dict(r) for r in c.execute('''SELECT date, limit_up, limit_down,
            max_board, broken_rate, temperature, stage, emotion FROM zt_daily
            ORDER BY date ASC''').fetchall()]
    if len(rows) < 3:
        return {'ok': False, 'error': '历史不足 3 天', 'cells': [], 'current': None}
    for r in rows:
        if r.get('stage') is None:
            t, s = dragon_temperature(r.get('limit_up'), r.get('limit_down'),
                                      r.get('max_board'), r.get('broken_rate'), None)
            r['temperature'], r['stage'] = t, s
    streak, prev = 0, None
    for r in rows:
        st = r.get('stage') or '—'
        streak = streak + 1 if st == prev else 1
        r['streak'] = streak
        prev = st

    buckets = {}
    for i in range(len(rows) - 1):
        cur, nxt = rows[i], rows[i + 1]
        key = (cur.get('stage') or '—', min(cur.get('streak'), 4))
        b = buckets.setdefault(key, {'n': 0, 'lu_delta': 0, 'temp_delta': 0, 'up': 0})
        d_lu = (nxt.get('limit_up') or 0) - (cur.get('limit_up') or 0)
        d_t = (nxt.get('temperature') or 0) - (cur.get('temperature') or 0)
        b['n'] += 1
        b['lu_delta'] += d_lu
        b['temp_delta'] += d_t
        if d_t > 0:
            b['up'] += 1
    cells = []
    for (stage, st), b in buckets.items():
        cells.append({
            'stage': stage, 'streak': st, 'n': b['n'],
            'avg_lu_delta': round(b['lu_delta'] / b['n'], 1),
            'avg_temp_delta': round(b['temp_delta'] / b['n'], 1),
            'up_rate': round(b['up'] * 100.0 / b['n'], 0),
        })
    cells.sort(key=lambda x: (x['stage'], x['streak']))
    last = rows[-1]
    cur_key = (last.get('stage') or '—', min(last.get('streak'), 4))
    current = next((x for x in cells if (x['stage'], x['streak']) == cur_key), None)
    return {'ok': True, 'cells': cells, 'current': current,
            'stage': last.get('stage'), 'streak': last.get('streak'),
            'samples': len(rows) - 1}


def dragon_temperature(lu, ld, max_board, broken_rate, prev_avg=None):
    """短线情绪温度 0–100，六阶段（冰点/启动/发酵/高潮/过热/退潮）。

    借鉴 lianban-local 的加权口径，但权重按我们已有的真实字段重定：
    涨停 25 + 高度 18 + 封板质量 20 + 跌停惩罚 15 + 昨涨停表现 22。
    温度是"现在适不适合出手"的单一刻度，不是涨跌预测。
    """
    try:
        lu, ld = int(lu or 0), int(ld or 0)
        max_board = int(max_board or 0)
        br = float(broken_rate) if broken_rate is not None else 50.0
    except (TypeError, ValueError):
        lu, ld, max_board, br = 0, 0, 0, 50.0
    t_lu = min(25.0, lu / 100.0 * 25)
    t_board = min(18.0, max_board / 8.0 * 18)
    t_seal = max(0.0, (1 - br / 100.0) * 20)
    t_ld = max(0.0, 15 - ld / 5.0 * 15)
    if prev_avg is None:
        t_prev = 11.0                     # 未知按中性偏保守处理
    else:
        t_prev = max(0.0, min(22.0, (float(prev_avg) + 5) / 15.0 * 22))
    total = round(max(0.0, min(100.0, t_lu + t_board + t_seal + t_ld + t_prev)), 1)
    # 退潮是状态覆盖，不是温度区间：大面积跌停或炸板失控时无论分数多少都不该出手
    if ld >= 20 or br >= 55:
        stage = '退潮'
    # 封板质量和跌停惩罚两项最低仍贡献约 10+15 分，阈值按实际分布定，
    # 否则"只有几只涨停、炸板过半"会被误判成启动。
    elif total < 28:
        stage = '冰点'
    elif total < 40:
        stage = '启动'
    elif total < 60:
        stage = '发酵'
    elif total < 78:
        stage = '高潮'
    else:
        stage = '过热'
    return total, stage


def dragon_matrix(days=10):
    """近 N 日数据矩阵：每天一行，前端做红绿渐变横排。"""
    with db_conn() as c:
        rows = c.execute('''SELECT date, limit_up, limit_down, max_board, broken_rate,
            up_ratio, amount, emotion, temperature, stage, promotion FROM zt_daily
            ORDER BY date DESC LIMIT ?''', (min(30, max(3, int(days or 10))),)).fetchall()
    out = []
    for r in rows:
        d = dict(r)
        # 历史记录落库时还没有温度字段，按同样公式补算，保证矩阵不断档
        if d.get('temperature') is None:
            t, s = dragon_temperature(d.get('limit_up'), d.get('limit_down'),
                                      d.get('max_board'), d.get('broken_rate'), None)
            d['temperature'], d['stage'] = t, s
            d['calc'] = True
        out.append(d)
    out.reverse()
    return out


def dragon_sector_rps(limit=10):
    """板块 RPS5 / RPS20：用历史 sector_top 的上榜天数和涨停数做强度排名。

    RPS 是横截面百分位，不是绝对收益——反映的是"最近资金更认哪个方向"。
    """
    with db_conn() as c:
        rows = c.execute('''SELECT date, sector_top FROM zt_daily
            ORDER BY date DESC LIMIT 20''').fetchall()
    agg = {}
    # 老数据里混着"主板/创业板"这类上市板，不是题材方向，排掉
    skip = ('主板', '创业板', '科创板', '北交所', '沪深京')
    for i, r in enumerate(rows):
        try:
            secs = json.loads(r['sector_top']) if r['sector_top'] else []
        except Exception:
            secs = []
        for s in secs:
            name = s.get('name')
            if not name or name in skip:
                continue
            a = agg.setdefault(name, {'name': name, 'days5': 0, 'days20': 0,
                                      'lu5': 0, 'lu20': 0, 'fund': 0.0})
            lu = s.get('lu') or 0
            a['days20'] += 1
            a['lu20'] += lu
            a['fund'] += s.get('fund') or 0
            if i < 5:
                a['days5'] += 1
                a['lu5'] += lu
    arr = list(agg.values())
    if not arr:
        return []
    for key, tag in (('lu5', 'rps5'), ('lu20', 'rps20')):
        vals = sorted(set(a[key] for a in arr), reverse=True)
        pos = {v: i for i, v in enumerate(vals)}
        for a in arr:
            a[tag] = round((1 - pos[a[key]] / max(1, len(vals) - 1)) * 100) if len(vals) > 1 else 50
    arr.sort(key=lambda x: (-x['rps5'], -x['rps20']))
    for a in arr:
        a['fund'] = round(a['fund'], 2)
    return arr[:limit]


def dragon_emotion_label(lu, ld, max_board, up_ratio=None, broken_rate=None):
    """把当日情绪映射成五阶段之一：冰点/启动/发酵/高潮/退潮。

    判定顺序有讲究：先认退潮（大面积跌停 / 炸板率失控 / 普跌），
    再认高潮，最后才是冰点与发酵——弱市里涨停家数会被短暂拉高，
    提前判成"发酵"会让人在最危险的时候加仓。
    up_ratio / broken_rate 允许为 None（历史回补拿不到全市场涨跌比）。
    """
    try:
        lu = int(lu or 0)
        ld = int(ld or 0)
        max_board = int(max_board or 0)
    except Exception:
        lu, ld, max_board = 0, 0, 0
    ur = 50 if up_ratio is None else up_ratio
    try:
        br = None if broken_rate is None else float(broken_rate)
    except Exception:
        br = None

    # 退潮：跌停明显、普跌，或炸板率失控（追高就套）
    if ld >= 20 or (ld >= 12 and ur < 35):
        return '退潮'
    # 炸板率单独判退潮要很谨慎：40–60% 常常只是"高位分歧"，
    # 真正致命的是七成以上冲高回落，那时候接力盘已经不敢进场了。
    if br is not None and br >= 70 and lu >= 20:
        return '退潮'
    if lu >= 80 or max_board >= 6:
        return '高潮'
    if lu < 15 or (max_board and max_board <= 2 and lu < 30):
        return '冰点'
    if lu < 30 and max_board <= 3:
        return '启动'
    return '发酵'


def dragon_score(item, board_num, sector_lu):
    """首板/连板候选打分（0-100）。因子按涨停战法的实际判断顺序排：

    封单额 / 封成比（封得死不死）> 连板高度（市场认可度）> 换手（分歧大小）
    > 流通盘（拉得动吗）> 板块联动（有没有人跟）> 主力资金（是不是真买）。

    封单额与封成比现在来自东财涨停池的真实字段 fund，不再用资金流替代；
    只有池子抓不到（fund 为 None）时才跳过这两项，不拿假数据充数。
    """
    s = 40.0
    fund = item.get('fund')                   # 封单额（亿）；None = 该数据源没给
    amount = item.get('amount') or 0          # 成交额（亿）
    inflow = item.get('inflow')               # 主力净流入（亿）；None = 未知
    turnover = item.get('turnover') or 0      # %
    fcap = item.get('fcap') or 0              # 亿元
    zbc = item.get('zbc') or 0                # 炸板次数

    if fund is not None:
        if fund >= 3: s += 18
        elif fund >= 1.5: s += 14
        elif fund >= 0.8: s += 10
        elif fund >= 0.3: s += 6
        elif fund > 0: s += 2
        else: s -= 6
        # 封成比 = 封单 / 成交额：>1 说明想买的比卖的多，封得极死
        if amount > 0:
            ratio = fund / amount
            if ratio >= 1: s += 12
            elif ratio >= 0.5: s += 9
            elif ratio >= 0.25: s += 5
            elif ratio > 0: s += 2
    if inflow is not None:
        if inflow >= 2: s += 14
        elif inflow >= 1: s += 9
        elif inflow >= 0.5: s += 5
        elif inflow > 0: s += 2
        elif inflow < 0: s -= 8               # 净流出还涨停，封板质量差
    if 3 <= turnover <= 20: s += 12
    elif turnover > 30: s -= 6                # 换手过高，分歧大
    elif 0 < turnover < 1: s += 4
    if 20 <= fcap <= 200: s += 10             # 中小盘优先
    elif 0 < fcap < 20: s += 5
    elif fcap > 500: s -= 6                   # 大盘股连板难
    s += min(10, board_num * 3)               # 连板高度加分
    s += min(8, sector_lu * 2)                # 板块联动加分
    s -= min(12, zbc * 4)                     # 炸过板，封板不牢
    return round(max(0, min(100, s)), 1)


def dragon_snapshot(user_id):
    """抓一次实时快照 → 算分数 → 落库 → 返回本次结果。

    涨停名单、连板数（lbc）、封单额（fund）、炸板次数（zbc）取自东财涨停池，
    不再用「连续出现在涨停名单的天数」去猜；资金流/流通市值取自腾讯全市场扫描。
    东财池不可用时才退回推断，并标 board_source='inferred'，前端据此标注口径。
    """
    payload = limitup_snapshot_payload()
    if not payload.get('ok'):
        return {'ok': False, 'error': '行情快照获取失败'}

    now_bj = datetime.datetime.now(BEIJING)
    today = now_bj.date().isoformat()
    today_ymd = today.replace('-', '')
    if now_bj.weekday() >= 5 or (now_bj.hour, now_bj.minute) < (9, 30):
        return {'ok': False, 'error': '请在交易日开盘后生成清单'}
    lu = payload.get('list') or []
    tx_map = {x.get('code'): x for x in lu if x.get('code')}

    # 历史不足时先补齐：东财池接口支持按日期回溯，一次并发拉 15 个交易日，
    # 情绪趋势才不是"一根柱子"。已有日期会跳过，重复点不会重复拉。
    backfill = {'ok': True, 'added': 0}
    try:
        with db_conn() as c:
            n_hist = c.execute('SELECT COUNT(*) FROM zt_daily').fetchone()[0]
        if n_hist < 8:
            backfill = zt_pool_backfill(15)
    except Exception as e:
        backfill = {'ok': False, 'added': 0, 'error': str(e)}

    # 东财三池：涨停（连板/封单）、炸板（炸板率）、跌停
    pool = em_pool('zt', today_ymd)
    zb = em_pool('zb', today_ymd)
    dt = em_pool('dt', today_ymd)
    pool_ok = bool(pool.get('ok') and pool.get('list'))
    zb_n = (zb.get('total') or 0) if zb.get('ok') else None
    dt_n = (dt.get('total') or 0) if dt.get('ok') else None

    # ---- 连板推断：只作为东财池不可用时的兜底，不再承担主路径 ----
    from datetime import date as _date
    with db_conn() as c:
        daily_rows = c.execute('''
            SELECT date, lu_codes FROM zt_daily WHERE date < ?
            ORDER BY date DESC LIMIT 15
        ''', (today,)).fetchall()
        user_pick_dates = {}
        for r in c.execute('''
            SELECT DISTINCT code, date FROM zt_picks WHERE user_id=? AND date < ?
            ORDER BY date DESC
        ''', (user_id, today)).fetchall():
            user_pick_dates.setdefault(r['code'], set()).add(r['date'])

    snap_days = []
    for r in daily_rows:
        codes = None
        if r['lu_codes']:
            try:
                codes = set(json.loads(r['lu_codes']))
            except Exception:
                codes = None
        snap_days.append((r['date'], codes))
    history_days = len(snap_days)

    def _gap_days(d1, d2):
        try:
            return abs((_date.fromisoformat(d1) - _date.fromisoformat(d2)).days)
        except Exception:
            return 999

    def board_of(code):
        """兜底推断返回 (连板数, 是否真实)。样本不足返回 (1, False)，
        前端显示「1 板?」并标注"按历史推断"，不写「未知」。"""
        if not history_days:
            return 1, False
        if _gap_days(today, snap_days[0][0]) > 10:
            return 1, False
        n = 1
        prev_d = today
        for d_str, lu_set in snap_days:
            if _gap_days(prev_d, d_str) > 10:
                break
            hit = (code in lu_set) if lu_set is not None else (d_str in user_pick_dates.get(code, ()))
            if not hit:
                break
            n += 1
            prev_d = d_str
        return min(n, 12), True

    if pool_ok:
        rows = pool['list']
        # 腾讯板块名与东财行业名不对应。按同一份完整涨停池计算行业联动。
        sec_map = {}
        for r in rows:
            if r.get('ind') and r['ind'] != '其他':
                sec_map[r['ind']] = sec_map.get(r['ind'], 0) + 1
        board_source = 'eastmoney'
    else:
        rows = [{'code': x.get('code'), 'name': x.get('name'), 'ind': x.get('ind'),
                 'price': x.get('price'), 'pct': x.get('pct'),
                 'turnover': x.get('turnover'), 'fcap': x.get('fcap'),
                 'amount': x.get('amount'), 'fund': None, 'zbc': 0,
                 'fbt': '', 'board': None}
                for x in lu if x.get('code')]
        sec_map = {}  # 主板和创业板不是行业
        board_source = 'inferred'

    picks = []
    for r in rows:
        code = r.get('code')
        if not code:
            continue
        tx = tx_map.get(code) or {}
        real_board = r.get('board')
        if real_board:
            bn, board_known = int(real_board), True
        else:
            bn, board_known = board_of(code)
        ind = r.get('ind') or tx.get('ind') or '其他'
        item = {
            'fund': r.get('fund'),
            'amount': r.get('amount') if r.get('amount') is not None else tx.get('amount'),
            'inflow': tx.get('inflow'),
            'turnover': r.get('turnover') or tx.get('turnover'),
            'fcap': r.get('fcap') or tx.get('fcap'),
            'zbc': r.get('zbc') or 0,
        }
        sc = dragon_score(item, bn, max(0, sec_map.get(ind, 0) - 1))
        fund = item['fund']
        amt = item['amount'] or 0
        ratio = round(fund / amt, 2) if (fund is not None and amt > 0) else None
        inflow = item['inflow']
        zbc = item['zbc']

        reasons = []
        if fund is not None and fund >= 1: reasons.append('封单 %.2f 亿' % fund)
        if ratio is not None and ratio >= 0.5: reasons.append('封成比 %.1f·封得死' % ratio)
        if board_known and bn > 1: reasons.append('%d 连板' % bn)
        if 3 <= (item['turnover'] or 0) <= 20: reasons.append('换手健康')
        if 20 <= (item['fcap'] or 0) <= 200: reasons.append('中小盘易连板')
        if sec_map.get(ind, 0) >= 3: reasons.append('板块联动')
        if zbc >= 2: reasons.append('炸板 %d 次·封板不牢' % zbc)
        if inflow is not None and inflow < 0: reasons.append('主力净流出·封板质量差')

        # 风险分组：主力净流出，或炸板 ≥4 次（反复开板说明封不住，
        # 炸 1–2 次只是正常换手，只扣分不降级）。
        risk = (inflow is not None and inflow < 0) or zbc >= 4
        if not reasons: reasons.append('首板' if bn <= 1 else '连板')
        picks.append({
            'code': code, 'name': r.get('name') or tx.get('name'), 'ind': ind,
            'price': r.get('price') or tx.get('price'),
            'pct': r.get('pct') if r.get('pct') is not None else tx.get('pct'),
            'turnover': item['turnover'], 'fcap': item['fcap'],
            'amount': item['amount'], 'inflow': inflow,
            'fund': fund, 'fund_ratio': ratio, 'zbc': zbc,
            'fbt': r.get('fbt') or '',
            'score': sc, 'board_num': bn, 'board_known': board_known,
            'flag': 'risk' if risk else 'pick',
            'reason': '、'.join(reasons[:4]),
        })
    picks.sort(key=lambda x: (-x['score'], -x['board_num'], x['code']))
    normal = [p for p in picks if p['flag'] == 'pick'][:10]
    risk = [p for p in picks if p['flag'] == 'risk']
    picks = normal + risk

    if pool_ok:
        max_board = max(pool.get('max_board') or 1,
                        max([p['board_num'] for p in picks] or [1]))
    else:
        max_board = max([p['board_num'] for p in picks] or [1])

    # 涨停/跌停家数用东财池（口径权威，不含"ST 涨 5% 被当涨停"的误判），
    # 拿不到才退回腾讯全市场扫描；涨跌比仍用腾讯（全市场分布，不受涨跌停口径影响）。
    lu_n = (pool.get('total') or 0) if pool_ok else (payload.get('limitUp') or 0)
    ld_n = dt_n if (pool_ok and dt_n is not None) else (payload.get('limitDown') or 0)
    br = zt_broken_rate(lu_n, zb_n) if zb_n is not None else None

    if pool_ok:
        emotion = dragon_emotion_label(lu_n, ld_n, max_board, payload.get('upRatio'), br)
    else:
        up_r = payload.get('upRatio') or 0
        if ld_n >= 20 or (ld_n >= 12 and up_r < 35):
            emotion = '退潮'
        else:
            emotion = '冰点' if lu_n < 20 else ('启动' if lu_n < 40 else ('发酵' if lu_n < 70 else '高潮'))

    # 连板推断与昨日涨停统计需要全集，不能只存截断后的前十名。
    all_codes = sorted({r['code'] for r in rows if r.get('code')})
    with db_conn() as c:
        c.execute('''INSERT OR REPLACE INTO zt_daily
            (date, limit_up, limit_down, up_ratio, amount, max_board,
             board_ladder, sector_top, emotion, lu_codes, broken, broken_rate)
            VALUES (?,?,?,?,?,?,?,?,?,?,?,?)''', (
            today, lu_n, ld_n,
            payload.get('upRatio') or 0, payload.get('amount') or 0,
            max_board,
            json.dumps(pool.get('ladder') if pool_ok else [], ensure_ascii=False),
            json.dumps(_industry_of_pool(pool), ensure_ascii=False),
            emotion, json.dumps(all_codes, ensure_ascii=False),
            zb_n or 0, br))
        c.execute('DELETE FROM zt_picks WHERE date=? AND user_id=?', (today, user_id))
        for p in picks:
            c.execute('''INSERT INTO zt_picks
                (date, user_id, code, name, ind, price, pct, turnover, fcap,
                 amount, inflow, score, board_num, board_known, flag, reason,
                 fund, zbc, fbt)
                VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)''', (
                today, user_id, p['code'], p['name'], p['ind'], p['price'],
                p['pct'], p['turnover'], p['fcap'], p['amount'], p['inflow'],
                p['score'], p['board_num'], 1 if p.get('board_known') else 0,
                p.get('flag', 'pick'), p['reason'],
                p.get('fund'), p.get('zbc') or 0, p.get('fbt') or ''))
        c.commit()

    return {'ok': True, 'date': today, 'emotion': emotion,
            'limit_up': lu_n, 'limit_down': ld_n,
            'up_ratio': payload.get('upRatio') or 0,
            'amount': payload.get('amount') or 0,
            'max_board': max_board, 'picks': picks,
            'broken': zb_n, 'broken_rate': br,
            'ladder': pool.get('ladder') or [],
            'board_source': board_source,
            'backfill': backfill}


# ============================================================
# 龙头战法 · 一屏概览（市场温度 / 行业热力 / 昨日涨停今日表现）
# ------------------------------------------------------------
# 参照同花顺"涨停聚焦"与雪球"每日市场简报"：按决策顺序排，
# 先看温度、再看主线、再看梯队，最后才是个股。
# ============================================================

def _batch_quotes(codes):
    """腾讯批量报价 → {6位代码: {price(元), pct(%), name}}。

    东财 push2 在本网络下不可达，腾讯 qt.gtimg.cn 一直可用；
    p[3] 是元、p[32] 是涨幅百分数——这里不再做单位换算，
    上次把分当元那次教训够深刻了。
    """
    syms = []
    for c in (codes or []):
        c = str(c or '')
        if c[:1] == '6': syms.append('sh' + c)
        elif c[:1] in ('0', '3'): syms.append('sz' + c)
    out = {}
    for i in range(0, len(syms), 60):
        part = syms[i:i + 60]
        try:
            req = urllib.request.Request(TENCENT_QUOTE % ','.join(part), headers={
                'Referer': 'https://gu.qq.com/', 'User-Agent': 'Mozilla/5.0'})
            with urllib.request.urlopen(req, timeout=8) as r:
                text = r.read().decode('gbk', 'replace')
        except Exception:
            continue
        for line in text.split(';'):
            line = line.strip()
            if not line.startswith('v_') or '="' not in line:
                continue
            p = line.split('="', 1)[1].rstrip('"').split('~')
            if len(p) < 33:
                continue
            try:
                out[p[2]] = {'name': p[1], 'price': _f(p[3]), 'pct': _f(p[32]),
                             'high': _f(p[33]) if len(p) > 33 else None}
            except Exception:
                continue
    return out


def _industry_of_pool(pool, limit=12):
    """东财涨停池的 hybk 行业字段 → 行业热力。

    腾讯快照只给"主板/创业板"两个上市板分类，做不出主线；
    涨停池的 hybk 才是真实行业，这是合并两个模块的关键数据。
    """
    if not pool.get('ok'):
        return []
    ind = {}
    for r in (pool.get('list') or []):
        k = r.get('ind') or '其他'
        a = ind.setdefault(k, {'name': k, 'lu': 0, 'fund': 0.0, 'codes': []})
        a['lu'] += 1
        a['fund'] += r.get('fund') or 0
        a['codes'].append(r.get('code'))
    out = [{'name': k, 'lu': v['lu'], 'fund': round(v['fund'], 2), 'codes': v['codes']}
           for k, v in ind.items()]
    out.sort(key=lambda x: (-x['lu'], -x['fund']))
    return out[:limit]


def _yesterday_lu_perf():
    """雪球式情绪量化：昨天涨停的股票，今天平均涨了多少。

    这是判断接力意愿最直接的指标——涨停家数只是"量"，
    昨涨停今天的盈亏才是"质"。名单取自真实落库的 lu_codes，
    行情取自腾讯批量报价；拿不到就明确返回 ok=False，不编数字。
    """
    today = time.strftime('%Y-%m-%d')
    with db_conn() as c:
        row = c.execute('''SELECT date, lu_codes FROM zt_daily
            WHERE date < ? AND lu_codes IS NOT NULL AND lu_codes != '[]'
            ORDER BY date DESC LIMIT 1''', (today,)).fetchone()
    base = {'ok': False, 'date': None, 'count': 0, 'avg_pct': None,
            'win_rate': None, 'limit_again': 0, 'down_n': 0, 'items': []}
    if not row:
        return base
    try:
        codes = [str(x) for x in (json.loads(row['lu_codes']) or []) if x][:100]
    except Exception:
        codes = []
    if not codes:
        return dict(base, date=row['date'])
    quotes = _batch_quotes(codes)
    pcts = [quotes[c]['pct'] for c in codes if c in quotes and quotes[c].get('pct') is not None]
    if not pcts:
        return dict(base, date=row['date'])
    avg = sum(pcts) / len(pcts)
    return {
        'ok': True, 'date': row['date'], 'count': len(pcts),
        'avg_pct': round(avg, 2),
        'win_rate': round(len([p for p in pcts if p > 0]) * 100.0 / len(pcts), 1),
        'limit_again': len([p for p in pcts if p >= 9.8]),
        'down_n': len([p for p in pcts if p < 0]),
        'items': [{'code': c, 'name': quotes[c].get('name', ''),
                   'pct': quotes[c].get('pct')}
                  for c in codes if c in quotes][:8],
    }


def dragon_overview():
    """一屏概览，一次请求拿全：市场温度 + 行业热力 + 连板梯队 + 昨涨停表现。"""
    payload = limitup_snapshot_payload()
    pool = em_pool('zt')
    zb = em_pool('zb')
    dt = em_pool('dt')
    lu_n = (pool.get('total') if pool.get('ok') else payload.get('limitUp')) or 0
    ld_n = ((dt.get('total') or 0) if dt.get('ok') else (payload.get('limitDown') or 0)) or 0
    zb_n = (zb.get('total') or 0) if zb.get('ok') else 0
    br = zt_broken_rate(lu_n, zb_n)
    yst = _yesterday_lu_perf()
    promotion = (round(yst['limit_again'] * 100.0 / yst['count'], 1)
                 if yst.get('ok') and yst.get('count') else None)
    temp, stage = dragon_temperature(lu_n, ld_n,
                                     (pool.get('max_board') if pool.get('ok') else 0) or 0,
                                     br, yst.get('avg_pct') if yst.get('ok') else None)
    today = time.strftime('%Y-%m-%d')
    with db_conn() as c:
        c.execute('UPDATE zt_daily SET temperature=?, stage=?, promotion=? WHERE date=?',
                  (temp, stage, promotion, today))
        c.commit()
    return {
        'ok': True,
        'date': today,
        'at': payload.get('at'),
        'temperature': temp, 'stage': stage, 'promotion': promotion,
        'market': {
            'limit_up': lu_n, 'limit_down': ld_n,
            'up_ratio': payload.get('upRatio') or 0,
            'amount': payload.get('amount') or 0,
            'dist': payload.get('dist') or {},
            'broken': zb_n, 'broken_rate': br,
            'src': payload.get('src'),
        },
        'sectors': _industry_of_pool(pool),
        'rps': dragon_sector_rps(),
        'matrix': dragon_matrix(10),
        'reasons': _ths_reasons(),
        'analog': dragon_analog(),
        'ladder': (pool.get('ladder') or []) if pool.get('ok') else [],
        'yesterday': yst,
    }


def dragon_list(user_id, date=None, days=1):
    """查某个用户的候选清单，默认最近一日。"""
    with db_conn() as c:
        if date:
            rows = c.execute('SELECT * FROM zt_picks WHERE user_id=? AND date=? ORDER BY score DESC',
                             (user_id, date)).fetchall()
        else:
            rows = c.execute('''SELECT * FROM zt_picks WHERE user_id=? AND date >=
                (SELECT MAX(date) FROM zt_picks WHERE user_id=?) ORDER BY score DESC''',
                (user_id, user_id)).fetchall()
        return [{k: r[k] for k in r.keys() if k != 'user_id'} for r in rows]


# ============================================================
# 明日关注清单：收盘定版 + 次日回验
# ------------------------------------------------------------
# 定版后不允许修改——否则命中率是自欺欺人。
# 次日自动回验个股命中、方向命中、追买高点收益。
# ============================================================

def _watch_stats(rows):
    """命中率统计：个股=次日收涨，方向=同行业次日有涨停。"""
    rows = [dict(r) for r in (rows or []) if r['verified_at'] and r['next_pct'] is not None]
    if not rows:
        return {'count': 0, 'stock_rate': None, 'dir_rate': None,
                'avg_next': None, 'avg_high': None}
    def avg(key):
        vals = [r[key] for r in rows if r.get(key) is not None]
        return round(sum(vals) / len(vals), 2) if vals else None
    dirs = [r for r in rows if r.get('hit_direction') is not None]
    return {
        'count': len(rows),
        'stock_rate': round(sum(1 for r in rows if r.get('hit_stock') == 1) * 100.0 / len(rows), 1),
        'dir_rate': round(sum(r['hit_direction'] for r in dirs) * 100.0 / len(dirs), 1) if dirs else None,
        'avg_next': avg('next_pct'),
        'avg_high': avg('next_high_pct'),
    }


def dragon_seal(user_id, top=5):
    """按当日选股引擎评分定版明日关注清单（幂等，已有则不覆盖）。"""
    now = datetime.datetime.now(BEIJING)
    today = now.date().isoformat()
    if (now.hour, now.minute) < (15, 10) or today not in closed_index(now):
        return {'ok': False, 'error': '请在当日收盘数据就绪后（北京时间 15:10 起）定版'}
    with db_conn() as c:
        c.execute('BEGIN IMMEDIATE')
        old = c.execute('SELECT * FROM dragon_watch WHERE date=? ORDER BY score DESC',
                        (today,)).fetchall()
        if old:
            return {'ok': True, 'sealed': True, 'already': True, 'date': today,
                    'count': len(old), 'picks': [dict(r) for r in old],
                    'stats': _watch_stats(c.execute(
                        'SELECT * FROM dragon_watch WHERE verified_at IS NOT NULL ORDER BY date DESC LIMIT 20'
                    ).fetchall())}
        picks = c.execute('''SELECT * FROM zt_picks
            WHERE user_id=? AND date=? AND flag='pick' ORDER BY score DESC LIMIT ?''',
            (user_id, today, min(10, max(3, int(top or 5))))).fetchall()
        if not picks:
            return {'ok': False, 'error': '当日还没有候选清单，先点「生成今日清单」'}
        for p in picks:
            c.execute('''INSERT OR IGNORE INTO dragon_watch
                (date, code, name, ind, score, board_num, base_price, reason, sealed)
                VALUES (?,?,?,?,?,?,?,?,1)''',
                (today, p['code'], p['name'], p['ind'], p['score'],
                 p['board_num'], p['price'], p['reason']))
        c.commit()
        rows = c.execute('SELECT * FROM dragon_watch WHERE date=? ORDER BY score DESC',
                         (today,)).fetchall()
    return {'ok': True, 'sealed': True, 'already': False, 'date': today,
            'count': len(rows), 'picks': [dict(r) for r in rows], 'stats': None}


def dragon_verify():
    """回验最近一个已定版但未验证的交易日；没有新待验则返回历史统计。"""
    now = datetime.datetime.now(BEIJING)
    with db_conn() as c:
        pending = c.execute('''SELECT date, code, ind FROM dragon_watch
            WHERE verified_at IS NULL AND date < ? ORDER BY date DESC''',
            (now.date().isoformat(),)).fetchall()
    if not pending:
        return {'ok': True, 'new': False, 'stats': dragon_watch_list()['stats']}
    days = sorted(closed_index(now))
    next_day = dict(zip(days, days[1:]))
    groups = {}
    for row in pending:
        if row['date'] in next_day:
            groups.setdefault(row['date'], []).append(row)
    # 有停牌时跳过不可算的记录，保留待验状态。从新到旧处理首个可回验的批次。
    available = []
    for d, rows in groups.items():
        target = next_day[d]
        with concurrent.futures.ThreadPoolExecutor(max_workers=4) as ex:
            quotes = ex.map(stock_bars, [r['code'] for r in rows])
            available = [(r,b) for r,b in zip(rows,quotes) if d in b and target in b]
        if available:
            break
    if not available:
        return {'ok': True, 'new': False, 'stats': dragon_watch_list()['stats']}
    pool = em_pool('zt', target.replace('-', ''))
    hot = {r['ind'] for r in pool.get('list', []) if r.get('ind')}
    updates = []
    for row, bars in available:
        base = bars[d][1]
        pct = round((bars[target][1]/base-1)*100, 2)
        hp = round((bars[target][2]/base-1)*100, 2)
        direction = None
        if hot and row['ind'] not in (None, '', '其他', '主板', '创业板', '科创板'):
            direction = int(row['ind'] in hot)
        updates.append((target, pct, hp, int(pct>0), direction, now.isoformat(), d, row['code']))
    with db_conn() as c:
        c.executemany('''UPDATE dragon_watch SET verify_date=?, next_pct=?, next_high_pct=?,
            hit_stock=?, hit_direction=?, verified_at=? WHERE date=? AND code=? AND verified_at IS NULL''', updates)
        c.commit()
        done = [dict(r) for r in c.execute('''SELECT * FROM dragon_watch
            WHERE verified_at IS NOT NULL ORDER BY date DESC LIMIT 20''').fetchall()]
        batch = [r for r in done if r['date'] == d]
    return {'ok': True, 'new': bool(updates), 'date': d, 'batch': batch,
            'history': done, 'stats': _watch_stats(done)}


def dragon_watch_list(limit=20):
    """定版清单 + 回验历史，一并返回给看板。"""
    with db_conn() as c:
        rows = c.execute('''SELECT * FROM dragon_watch ORDER BY date DESC, score DESC LIMIT ?''',
                         (min(60, max(5, int(limit or 20))),)).fetchall()
        done = [dict(r) for r in c.execute('''SELECT * FROM dragon_watch
            WHERE verified_at IS NOT NULL ORDER BY date DESC LIMIT 20''').fetchall()]
    return {'ok': True, 'picks': [dict(r) for r in rows], 'stats': _watch_stats(done)}


def dragon_emotion_series(days=30):
    """情绪序列：给看板画趋势用。带上炸板率，趋势才有"封板质量"这一维。"""
    with db_conn() as c:
        rows = c.execute('''SELECT date, limit_up, limit_down, up_ratio, amount,
            max_board, emotion, board_ladder, broken, broken_rate FROM zt_daily
            ORDER BY date DESC LIMIT ?''', (days,)).fetchall()
    return [{k: r[k] for k in r.keys()} for r in rows]


# ---------------- 股票搜索建议（名称 / 拼音 / 代码） ----------------
# 浏览器直连 searchapi.eastmoney.com 会被跨域拦，且各家网关对该域名不一定放行，
# 这里由后端代取。股票名称基本不变，缓存 1 小时足够。
