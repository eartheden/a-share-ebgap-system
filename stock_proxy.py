"""个股数据代理层：东财/腾讯行情、K线、财务、估值、搜索建议。

从 server.py 拆出（Phase 3），保持函数签名与行为完全不变。
复用 market 层的 DoH 穿透与缓存工具。
"""
import http.client
import json
import re
import time
import urllib.parse
import urllib.request

from market import (fetch_quote_host, _f, _is_fake, resolve_real,
                    _PinnedHTTPSConnection, _cache_lock, _http_cache,
                    _tx_list, TENCENT_QUOTE)

_SUGGEST_HOST = 'searchapi.eastmoney.com'
_SUGGEST_TOKEN = 'D43BF722C8E33BDC906FB84D85E326E8'
_SUGGEST_TTL = 3600
_suggest_cache = {}


def _suggest_host_get(path, timeout=6):
    conn = http.client.HTTPSConnection(_SUGGEST_HOST, 443, timeout=timeout)
    try:
        conn.request('GET', path, headers={
            'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/145.0 Safari/537.36',
            'Referer': 'https://quote.eastmoney.com/',
            'Accept': '*/*',
        })
        resp = conn.getresponse()
        raw = resp.read()
        if resp.status != 200:
            raise ValueError('搜索接口返回 HTTP %d' % resp.status)
        return raw
    finally:
        conn.close()


def _is_a_share(code):
    """只保留沪深主板 / 创业板 / 科创板，与 stock.js 的 secidOf 口径一致。

    搜索结果里会混进基金、债券、港股、美股、指数，这些前端接不住，
    与其让它搜出来点了报错，不如在源头滤掉。"""
    if not (isinstance(code, str) and len(code) == 6 and code.isdigit()):
        return False
    if code.startswith('900'):   # 沪 B
        return False
    return code[0] in ('0', '3', '6')


def _mkt_label(code):
    if code.startswith('688'):
        return '科创板'
    if code.startswith('6'):
        return '沪市'
    if code[:3] in ('300', '301'):
        return '创业板'
    return '深市'


# ---------------- 个股分析数据代理 ----------------
# stock.js 原来在浏览器里直接 jsonp 东财，一旦本机到东财的直连被 VPN / fake-ip
# 干扰就整页报「数据接口不可达」。改为统一走本机代理：server 侧复用 DoH 解析 +
# SNI 固定域名的兜底通道，浏览器只需要能到 127.0.0.1:8899。
_EM_PROXY_HOSTS = (
    'push2.eastmoney.com',        # 实时行情 / 板块
    'push2his.eastmoney.com',     # 历史 K 线 / 资金流
    'datacenter-web.eastmoney.com',  # 财报 / 估值历史
)


def _upstream_get(url, timeout=12):
    """按 URL 抓东财上游，直连失败退 DoH 固定 IP，返回去掉 JSONP 包裹的纯 JSON。"""
    u = urllib.parse.urlsplit(url)
    host = (u.hostname or '').lower()
    if host not in _EM_PROXY_HOSTS:
        raise ValueError('上游主机不在白名单：%s' % host)
    path = u.path + ('?' + u.query if u.query else '')
    headers = {
        'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/145.0 Safari/537.36',
        'Referer': 'https://quote.eastmoney.com/',
        'Accept': '*/*',
    }
    raw = None
    err = None
    try:
        conn = http.client.HTTPSConnection(host, 443, timeout=timeout)
        try:
            conn.request('GET', path, headers=headers)
            resp = conn.getresponse()
            raw = resp.read()
            if resp.status != 200:
                raise ValueError('%s 返回 HTTP %d' % (host, resp.status))
        finally:
            conn.close()
    except Exception as e:  # noqa: BLE001  直连挂了才走 DoH，别把这类网络异常吞掉不报
        err = e
    if raw is None:
        ip = resolve_real(host)
        conn = _PinnedHTTPSConnection(host, ip, timeout=timeout)
        try:
            conn.request('GET', path, headers=dict(headers, Host=host))
            resp = conn.getresponse()
            raw = resp.read()
            if resp.status != 200:
                raise ValueError('%s(DoH) 返回 HTTP %d' % (host, resp.status))
        finally:
            conn.close()
    text = raw.decode('utf-8', 'replace').strip()
    if text.startswith('{') or text.startswith('['):
        return text.encode('utf-8')
    if '(' in text and text.endswith(');'):
        return text[text.index('(') + 1:-2].encode('utf-8')
    raise ValueError('上游返回非 JSON（%s：%s）' % (host, err or '未知'))


def _tencent_symbol(code):
    return ('sh' if code[0] == '6' else 'sz') + code


def _tencent_quote_em(secid):
    """腾讯实时报价 → 东财 /api/qt/stock/get 的 data 结构。

    只在 push2 的 stock/get 被网络拦截时兜底。字段缩放口径与东财一致
    （价格 ×100、百分比 ×100），前端解析逻辑一行不用改。
    缺行业/概念/ROE 等 F10 字段：ROE 等前端本来就会优先用财报数据，行业标签置空。"""
    if not secid or '.' not in secid:
        raise ValueError('secid 格式错误')
    mkt, code = secid.split('.', 1)
    if mkt not in ('0', '1') or not (len(code) == 6 and code.isdigit()):
        raise ValueError('secid 超出 A 股范围：%s' % secid)
    req = urllib.request.Request(
        TENCENT_QUOTE % _tencent_symbol(code),
        headers={'Referer': 'https://gu.qq.com/', 'User-Agent': 'Mozilla/5.0'})
    with urllib.request.urlopen(req, timeout=8) as r:
        text = r.read().decode('gbk', 'replace')
    body = ''
    for line in text.split(';'):
        line = line.strip()
        if line.startswith('v_' + _tencent_symbol(code)) and '="' in line:
            body = line.split('="', 1)[1].rstrip('"')
            break
    p = body.split('~')
    if len(p) < 50 or not p[3]:
        raise ValueError('腾讯报价返回不完整')

    def x100(v, k=1):
        # k 用于单位换算（万→元、亿→元），无数据统一回 '-'，与东财口径一致
        try:
            return int(round(float(v) * 100 * k))
        except (TypeError, ValueError):
            return '-'

    price = x100(p[3])
    if price == '-' or price <= 0:
        raise ValueError('该代码当前无有效报价（可能停牌或已退市）')
    ts = None
    stamp = p[30] if len(p) > 30 else ''
    if len(stamp) >= 14 and stamp[:8].isdigit():
        import datetime as _dt
        d = _dt.datetime.strptime(stamp[:14], '%Y%m%d%H%M%S')
        ts = int(d.replace(tzinfo=_dt.timezone(_dt.timedelta(hours=8))).timestamp())
    d = {
        'f57': code, 'f58': p[1], 'f59': 2,
        'f43': price, 'f60': x100(p[4]),
        'f46': x100(p[5]), 'f44': x100(p[33] if len(p) > 33 else ''),
        'f45': x100(p[34] if len(p) > 34 else ''),
        'f47': _f(p[36], None),                         # 手，无价格缩放
        'f48': x100(p[37] if len(p) > 37 else '', 100),   # 万 → 元
        'f50': x100(p[49] if len(p) > 49 else ''),        # 量比
        'f86': ts,
        'f116': x100(p[45] if len(p) > 45 else '', 1000000),  # 亿 → 元
        'f117': x100(p[44] if len(p) > 44 else '', 1000000),
        'f162': x100(p[39] if len(p) > 39 else ''),  # PE(TTM)
        'f167': x100(p[46] if len(p) > 46 else ''),  # PB
        'f168': x100(p[38] if len(p) > 38 else ''),  # 换手 %
        'f170': x100(p[32] if len(p) > 32 else ''),  # 涨跌 %
        'f171': x100(p[43] if len(p) > 43 else ''),  # 振幅 %
    }
    # 东财对「无数据」的字段返回 '-'，前端 num() 会归一成 null
    return {'rc': 0, 'data': dict(d, src='tencent')}


def _tencent_ulist_em(secids_param, fltt=2):
    """腾讯批量报价 → 东财 /api/qt/ulist.np/get 的 diff 结构。

    覆盖 push2 的 ulist.np/get 与 stock/get 同样被网络拦截的场景。
    一次请求带全部代码，指数与个股都在同一只返回里。

    关键：单位必须跟请求的 fltt 一致，否则前端会把价格错当 100 倍：
      · fltt=2（picker / 虚拟持仓报价）：东财返回「元」float，直接用腾讯的 p[3]（元）
      · 不带 fltt（live.js 指数行情）：东财返回「分」整数，腾讯 p[3] 要 ×100
    之前这里无条件 ×100，导致 fltt=2 的现价被放大 100 倍，
    虚拟持仓全部误触止盈（4.00 元 → 400 → +9900%）。"""
    secids = [s for s in re.split(r'[,\s]+', secids_param or '') if s]
    syms, ok_secids = [], []
    for s in secids:
        m = re.match(r'^([01])\.(\d{6})$', s)
        if not m:
            continue
        mkt, code = m.group(1), m.group(2)
        syms.append(('sh' if mkt == '1' else 'sz') + code)
        ok_secids.append(s)
    if not syms:
        raise ValueError('secids 无法解析')
    req = urllib.request.Request(
        TENCENT_QUOTE % ','.join(syms),
        headers={'Referer': 'https://gu.qq.com/', 'User-Agent': 'Mozilla/5.0'})
    with urllib.request.urlopen(req, timeout=8) as r:
        text = r.read().decode('gbk', 'replace')

    def conv(v):
        """fltt=2 → 元（float，保留 2 位）；否则 → 分（int）。"""
        try:
            f = float(v)
        except (TypeError, ValueError):
            return '-'
        return round(f, 2) if fltt == 2 else int(round(f * 100))

    rows = []
    for line in text.split(';'):
        line = line.strip()
        if not line.startswith('v_') or '="' not in line:
            continue
        p = line.split('="', 1)[1].rstrip('"').split('~')
        if len(p) < 32 or not p[3]:
            continue
        sym = line[2:line.index('=')].lstrip('v_')
        code = sym[2:]
        ts = None
        stamp = p[30] if len(p) > 30 else ''
        if len(stamp) >= 14 and stamp[:8].isdigit():
            import datetime as _dt
            d = _dt.datetime.strptime(stamp[:14], '%Y%m%d%H%M%S')
            ts = int(d.replace(tzinfo=_dt.timezone(_dt.timedelta(hours=8))).timestamp())
        rows.append({
            'f2': conv(p[3]),            # 现价
            'f3': conv(p[32]),           # 涨跌%
            'f12': code,
            'f14': p[1],
            'f18': conv(p[4]),           # 昨收
            'f124': ts,
            'src': 'tencent',
        })
    if not rows:
        raise ValueError('腾讯批量报价返回为空')
    return {'rc': 0, 'data': {'total': len(rows), 'diff': rows}}


# 东财 klt → 腾讯周期。东财 push2his 在当前网络下不可达，腾讯兜底必须
# 按同一个 klt 取数——之前忽略 klt，导致"周K/月K"实际画的都是日K。
_T_KLINE_KINDS = {
    101: ('fqkline', 'day', True),
    102: ('fqkline', 'week', True),
    103: ('fqkline', 'month', True),
    1: ('mkline', 'm1', False),
    5: ('mkline', 'm5', False),
    15: ('mkline', 'm15', False),
    30: ('mkline', 'm30', False),
    60: ('mkline', 'm60', False),
}


def _kdate(s):
    """腾讯时间戳 202611261500 / 20261126 → 东财日期格式"""
    s = str(s)
    if len(s) == 12 and s.isdigit():
        return '%s-%s-%s %s:%s' % (s[:4], s[4:6], s[6:8], s[8:10], s[10:12])
    if len(s) == 8 and s.isdigit():
        return '%s-%s-%s' % (s[:4], s[4:6], s[6:8])
    return s


# 云端（workbuddy.host 托管）访问腾讯 web.ifzq.gtimg.cn 的 fqkline 会间歇性
# 返回 HTTP 501（同一条 URL 约 25%~60% 成功，本地正常），单次请求不可靠。
# 三个域名返回同一份数据、走不同边缘，失败就换域名重试；全失败再切新浪。
_TX_HOSTS = (
    'https://ifzq.gtimg.cn',                # 裸域名：web.ifzq 的 mkline 会 301
    'https://web.ifzq.gtimg.cn',
    'https://proxy.finance.qq.com/ifzqgtimg',
)
_TX_TRIES = 4          # 每条请求最多尝试次数（轮换域名）
_TX_RETRY_SLEEP = 0.12
_SINA_RETRY_SLEEP = 0.15


def _tx_json_get(path, timeout=8, attempts=_TX_TRIES):
    """按 _TX_HOSTS 轮换请求腾讯 appstock JSON；单次失败换域名重试。"""
    headers = {'Referer': 'https://gu.qq.com/', 'User-Agent': 'Mozilla/5.0'}
    last = None
    for i in range(max(1, attempts)):
        host = _TX_HOSTS[i % len(_TX_HOSTS)]
        try:
            req = urllib.request.Request(host + path, headers=headers)
            with urllib.request.urlopen(req, timeout=timeout) as r:
                return json.loads(r.read().decode('utf-8', 'replace'))
        except Exception as e:  # noqa: BLE001
            last = e
            if i + 1 < attempts:
                time.sleep(_TX_RETRY_SLEEP * (i + 1))
    raise last if last else RuntimeError('腾讯行情接口不可达')


# 新浪 K 线兜底只在腾讯全部重试失败后使用：日/周/月 + 5/15/30/60 分钟。
_SINA_KLINE_SCALES = {5: 5, 15: 15, 30: 30, 60: 60, 101: 240, 102: 1200, 103: 7200}
_sina_qfq_cache = {}   # sym -> (ts, [(date, factor)], {date: factor})


def _sina_qfq_factors(sym):
    """新浪前复权因子：{复权基准日: 因子}，按因子日倒序从 qfq.js 取，缓存 6 小时。"""
    hit = _sina_qfq_cache.get(sym)
    if hit and hit[0] > time.time():
        return hit[1]
    url = 'https://finance.sina.com.cn/realstock/company/%s/qfq.js' % sym
    req = urllib.request.Request(url, headers={
        'Referer': 'https://finance.sina.com.cn/', 'User-Agent': 'Mozilla/5.0'})
    with urllib.request.urlopen(req, timeout=6) as r:
        text = r.read().decode('utf-8', 'replace')
    m = re.search(r'\{.*\}', text, re.S)
    if not m:
        raise ValueError('新浪复权因子为空')
    data = json.loads(m.group(0)).get('data') or []
    pairs = sorted((str(e.get('d')), float(e.get('f') or 1)) for e in data if e.get('d'))
    if not pairs:
        raise ValueError('新浪复权因子为空')
    _sina_qfq_cache[sym] = (time.time() + 21600, pairs)
    return pairs


def _sina_adj_factor(pairs, day):
    """某一根 K 线（日期/时间）对应的复权因子：取 <= 该日的最新因子日。"""
    import bisect
    ds = [p[0] for p in pairs]
    i = bisect.bisect_right(ds, day) - 1
    return pairs[i][1] if i >= 0 else 1.0


def _sina_period_start(day, back_days):
    """周 K 的基准日回退到本周起点附近（除权日落在周末尾时仍用旧因子）。"""
    import datetime as _dt
    try:
        d = _dt.date.fromisoformat(day[:10]) - _dt.timedelta(days=back_days)
        return d.isoformat()
    except ValueError:
        return day


def _sina_kline(secid, lmt=240, fqt=1, klt=101):
    """新浪 K 线 → 东财 /api/qt/stock/kline/get 的 klines 结构（腾讯源全挂时的末级兜底）。"""
    m = re.match(r'^([01])\.(\d{6})$', secid or '')
    if not m:
        raise ValueError('secid 无法解析')
    sym = ('sh' if m.group(1) == '1' else 'sz') + m.group(2)
    try:
        klt = int(klt or 101)
    except (TypeError, ValueError):
        klt = 101
    scale = _SINA_KLINE_SCALES.get(klt)
    if not scale:
        raise ValueError('新浪 K 线不支持该周期（klt=%s）' % klt)
    n = max(1, min(1023, int(lmt or 240)))
    url = ('https://money.finance.sina.com.cn/quotes_service/api/json_v2.php/'
           'CN_MarketData.getKLineData?symbol=%s&scale=%d&ma=no&datalen=%d' % (sym, scale, n))
    rows = None
    last = None
    for i in range(3):
        try:
            req = urllib.request.Request(url, headers={
                'Referer': 'https://finance.sina.com.cn/', 'User-Agent': 'Mozilla/5.0'})
            with urllib.request.urlopen(req, timeout=8) as r:
                txt = r.read().decode('utf-8', 'replace').strip()
            rows = json.loads(txt)
            break
        except Exception as e:  # noqa: BLE001
            last = e
            time.sleep(_SINA_RETRY_SLEEP * (i + 1))
    if not rows:
        raise last if last else ValueError('新浪 K 线返回为空')
    # 日/周/月的前复权：新浪原始价 / 因子（与腾讯等比口径差异 <0.6%，仅兜底用）
    pairs = None
    if int(fqt or 0) == 1 and klt in (101, 102, 103):
        try:
            pairs = _sina_qfq_factors(sym)
        except Exception:  # noqa: BLE001  因子拿不到就退回不复权，别让整条链路挂掉
            pairs = None
    klines = []
    for row in rows:
        try:
            day = str(row.get('day') or '')
            if len(day) >= 16 and ':' in day:
                day = day[:16]
            elif len(day) >= 10:
                day = day[:10]
            if not day:
                continue
            o, h, l, c = (float(row['open']), float(row['high']),
                          float(row['low']), float(row['close']))
            adj_day = day
            if pairs and klt == 102:
                adj_day = _sina_period_start(day, 6)
            elif pairs and klt == 103:
                adj_day = day[:8] + '01'
            f = _sina_adj_factor(pairs, adj_day) if pairs else 1.0
            if f and f != 1.0:
                o, h, l, c = o / f, h / f, l / f, c / f
            vol = float(row.get('volume') or 0) / 100.0   # 股 → 手（东财/腾讯口径）
            klines.append(','.join([
                day, '%.3f' % o, '%.3f' % c, '%.3f' % h, '%.3f' % l,
                '%.0f' % round(vol), '', '', '', '', '']))
        except (KeyError, TypeError, ValueError):
            continue
    if not klines:
        raise ValueError('新浪 K 线返回为空（klt=%s）' % klt)
    return {'rc': 0, 'data': {'code': m.group(2), 'klines': klines,
                              'src': 'sina', 'klt': klt, 'adjusted': bool(pairs)}}


def _tencent_kline(secid, lmt=240, fqt=1, klt=101):
    """腾讯 K 线 → 东财 /api/qt/stock/kline/get 的 klines 结构。

    klt: 1/5/15/30/60 分钟、101 日、102 周、103 月。
    分钟线不复权；日/周/月按 fqt=1 取前复权（qfqday/qfqweek/qfqmonth）。
    云端偶发 501：_tx_json_get 内已轮换域名重试。
    """
    m = re.match(r'^([01])\.(\d{6})$', secid or '')
    if not m:
        raise ValueError('secid 无法解析')
    sym = ('sh' if m.group(1) == '1' else 'sz') + m.group(2)
    try:
        klt = int(klt or 101)
    except (TypeError, ValueError):
        klt = 101
    kind, key, _fq = _T_KLINE_KINDS.get(klt, _T_KLINE_KINDS[101])
    n = max(1, min(1000, int(lmt or 240)))
    if kind == 'mkline':
        path = '/appstock/app/kline/mkline?param=%s,%s,,%d' % (sym, key, n)
        data_key = key
    else:
        qfq = int(fqt or 0) == 1
        data_key = ('qfq' if qfq else '') + key
        path = ('/appstock/app/fqkline/get?param=%s,%s,,,%d,%s'
                % (sym, key, n, 'qfq' if qfq else ''))
    j = _tx_json_get(path)
    node = (j.get('data') or {}).get(sym) or {}
    rows = node.get(data_key) or node.get(key) or []
    klines = []
    for row in rows:
        if len(row) < 6:
            continue
        # 东财 klines: 日期,开,收,高,低,成交量,成交额,振幅,涨跌幅,涨跌额,换手率
        klines.append(','.join([_kdate(row[0]), str(row[1]), str(row[2]),
                                str(row[3]), str(row[4]), str(row[5]), '', '', '', '', '']))
    if not klines:
        raise ValueError('腾讯 K 线返回为空（klt=%s）' % klt)
    return {'rc': 0, 'data': {'code': m.group(2), 'klines': klines,
                              'src': 'tencent', 'klt': klt, 'adjusted': data_key != key and bool(node.get(data_key))}}


def _tencent_trends(secid):
    """腾讯分时 → 东财 /api/qt/stock/trends2/get 的 trends 结构。

    东财每项：'YYYY-MM-DD HH:MM,价格,累计量(手),累计额,均价'；
    腾讯 minute/query 给 'HHMM 价 累计量 累计额'，
    均价用 累计额/(累计量×100) 算回来（A 股 1 手 = 100 股）。
    """
    m = re.match(r'^([01])\.(\d{6})$', secid or '')
    if not m:
        raise ValueError('secid 无法解析')
    sym = ('sh' if m.group(1) == '1' else 'sz') + m.group(2)
    j = _tx_json_get('/appstock/app/minute/query?code=' + sym)
    node = (j.get('data') or {}).get(sym) or {}
    qt = (node.get('qt') or {}).get(sym) or []
    try:
        pre = float(qt[4]) if len(qt) > 4 else 0.0
    except (TypeError, ValueError):
        pre = 0.0
    blob = node.get('data') or {}
    day = _kdate(str(blob.get('date') or time.strftime('%Y%m%d')))
    trends = []
    for line in (blob.get('data') or []):
        a = str(line).split()
        if len(a) < 3:
            continue
        t = a[0]
        if len(t) == 4 and t.isdigit():
            t = t[:2] + ':' + t[2:]
        avg = ''
        try:
            vol, amt = float(a[2]), float(a[3])
            if vol > 0 and amt > 0:
                avg = '%.3f' % (amt / (vol * 100))
        except (TypeError, ValueError):
            pass
        trends.append(','.join([day + ' ' + t, a[1], a[2],
                                a[3] if len(a) > 3 else '', avg]))
    if not trends:
        raise ValueError('腾讯分时返回为空')
    return {'rc': 0, 'data': {'code': m.group(2), 'preClose': pre,
                              'prePrice': pre, 'trends': trends, 'src': 'tencent'}}


def stock_proxy_payload(qs):
    params = urllib.parse.parse_qs(qs or '')
    url = (params.get('u') or [''])[0]
    if not url.startswith('https://'):
        return {'ok': False, 'error': '缺少或非法的 u 参数'}, 400
    # 同一 URL 短缓存：切回页面重绘、连续分析时省掉重复上游请求
    with _cache_lock:
        hit = _http_cache.get(url)
        if hit and hit[1] > time.time():
            return hit[0], 200
    try:
        body = _upstream_get(url)
    except Exception as e:  # noqa: BLE001
        # 实时报价在部分网络下被拦（直连 + DoH 都不通），切腾讯兜底并翻译成东财字段
        if 'secid=' in url and '/api/qt/stock/get' in url:
            m = re.search(r'secid=([0-9]+\.[0-9]{6})', url)
            if m:
                try:
                    body = json.dumps(_tencent_quote_em(m.group(1)), ensure_ascii=False).encode('utf-8')
                except Exception as e2:  # noqa: BLE001
                    return {'ok': False, 'error': '数据接口不可达（东财与备用源均失败：%s / %s）' % (e, e2)}, 502
            else:
                return {'ok': False, 'error': '数据接口不可达：%s' % e}, 502
        elif '/api/qt/ulist.np/get' in url and 'secids=' in url:
            m = re.search(r'secids=([^&]+)', url)
            mf = re.search(r'[?&]fltt=(\d+)', url)
            fltt = int(mf.group(1)) if mf else 1   # 东财缺省 fltt=1（分）
            try:
                body = json.dumps(_tencent_ulist_em(
                    urllib.parse.unquote(m.group(1)) if m else '', fltt=fltt
                ), ensure_ascii=False).encode('utf-8')
            except Exception as e2:  # noqa: BLE001
                return {'ok': False, 'error': '行情接口不可达（东财与备用源均失败：%s / %s）' % (e, e2)}, 502
        elif '/api/qt/clist/get' in url:
            # 全市场列表兜底：腾讯快照本来就是 clist 的 diff 结构，按 pn/pz 切片即可
            m_pn = re.search(r'[?&]pn=(\d+)', url)
            m_pz = re.search(r'[?&]pz=(\d+)', url)
            try:
                pn = max(1, int(m_pn.group(1))) if m_pn else 1
                pz = max(1, min(200, int(m_pz.group(1)))) if m_pz else 100
                body = json.dumps(_tx_list(pn, pz), ensure_ascii=False).encode('utf-8')
            except Exception as e2:  # noqa: BLE001
                return {'ok': False, 'error': '行情接口不可达（东财与备用源均失败：%s / %s）' % (e, e2)}, 502
        elif '/api/qt/stock/kline/get' in url:
            # K 线兜底：必须透传 klt，否则"周K/月K/分钟K"全被当成日线
            m_sid = re.search(r'secid=([0-9]+\.[0-9]{6})', url)
            m_lmt = re.search(r'[?&]lmt=(\d+)', url)
            m_fqt = re.search(r'[?&]fqt=(\d+)', url)
            m_klt = re.search(r'[?&]klt=(\d+)', url)
            kw = dict(
                lmt=int(m_lmt.group(1)) if m_lmt else 240,
                fqt=int(m_fqt.group(1)) if m_fqt else 1,
                klt=int(m_klt.group(1)) if m_klt else 101,
            )
            sid = m_sid.group(1) if m_sid else ''
            # 腾讯多域名重试都失败时，再用新浪 K 线兜底（前复权按新浪因子换算）
            try:
                body = json.dumps(_tencent_kline(sid, **kw), ensure_ascii=False).encode('utf-8')
            except Exception as e2:  # noqa: BLE001
                try:
                    body = json.dumps(_sina_kline(sid, **kw), ensure_ascii=False).encode('utf-8')
                except Exception as e3:  # noqa: BLE001
                    return {'ok': False, 'error': 'K 线接口不可达（东财与备用源均失败：%s / 腾讯：%s；新浪：%s）'
                            % (e, e2, e3)}, 502
        elif '/api/qt/stock/trends2/get' in url:
            # 分时兜底：东财 trends2 与 push2his 同域，同样常被网络拦
            m = re.search(r'secid=([0-9]+\.[0-9]{6})', url)
            if not m:
                return {'ok': False, 'error': '分时接口缺少合法 secid'}, 400
            try:
                body = json.dumps(_tencent_trends(m.group(1)), ensure_ascii=False).encode('utf-8')
            except Exception as e2:  # noqa: BLE001
                return {'ok': False, 'error': '分时接口不可达（东财与备用源均失败：%s / %s）' % (e, e2)}, 502
        else:
            return {'ok': False, 'error': '数据接口不可达：%s' % e}, 502
    with _cache_lock:
        if len(_http_cache) > 300:
            _http_cache.clear()
        _http_cache[url] = (body, time.time() + 30)
    return body, 200


# ============================================================
# 秒级 K 线：腾讯当日逐笔 → N 秒 OHLC
# ------------------------------------------------------------
# 腾讯逐笔每页 70 笔、约 3 秒一笔（Level-1 快照，不是 Level-2 毫秒逐笔），
# 单只活跃股全日约 69 页。接口给的是 HH:MM:SS，所以最细只能做到 3 秒柱。
# 盘中只看最近几页，用二分找最后一页，避免每次从头翻 69 页。
# ============================================================
_TICK_URL = 'https://stock.gtimg.cn/data/index.php'
_tick_cache = {}       # (sym, sec, pages) -> (ts, payload)
_tick_last = {}        # sym -> (ts, last_page)


def _tencent_tick_page(sym, page):
    """取第 page 页逐笔；翻过末页时腾讯返回空内容 → None。"""
    url = '%s?appn=detail&action=data&c=%s&p=%d' % (_TICK_URL, sym, page)
    req = urllib.request.Request(url, headers={
        'Referer': 'https://gu.qq.com/',
        'User-Agent': ('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) '
                       'AppleWebKit/537.36 Chrome/120 Safari/537.36'),
    })
    # 腾讯偶发连接抖动（冒烟测试里遇到过一次 502），短重试两次再放弃
    txt = ''
    last_err = None
    for attempt in range(3):
        try:
            with urllib.request.urlopen(req, timeout=6) as r:
                txt = r.read().decode('gbk', 'replace').strip()
            break
        except Exception as e:  # noqa: BLE001
            last_err = e
            time.sleep(0.12 * (attempt + 1))
    else:
        raise last_err if last_err else RuntimeError('逐笔分页读取失败')
    if not txt:
        return None
    m = re.fullmatch(r'v_detail_data_%s=\[(\d+),"([^"]*)"\];?' % re.escape(sym), txt)
    if not m or int(m.group(1)) != page or not m.group(2):
        return None
    rows = []
    for item in m.group(2).split('|'):
        p = item.split('/')
        if len(p) < 7:
            continue
        try:
            rows.append({
                'seq': int(p[0]), 'time': p[1], 'price': float(p[2]),
                'change': float(p[3]), 'vol': float(p[4]),
                'amt': float(p[5]), 'side': p[6],
            })
        except (TypeError, ValueError):
            continue
    return rows or None


def _tencent_tick_last_page(sym):
    """二分找最后一页有数据的页码。结果缓存 20 秒（盘中会缓慢增长）。"""
    hit = _tick_last.get(sym)
    if hit and time.time() - hit[0] < 60:
        return hit[1]
    lo, hi = 0, 300
    try:
        while lo < hi:
            mid = (lo + hi + 1) // 2
            if _tencent_tick_page(sym, mid):
                lo = mid
            else:
                hi = mid - 1
    except Exception:
        return -1
    if lo < 0 or not _tencent_tick_page(sym, lo):
        return -1
    _tick_last[sym] = (time.time(), lo)
    return lo


def _aggregate_ticks(rows, sec):
    """按 N 秒分桶聚合成 OHLC 柱。"""
    bars = {}
    for r in rows:
        try:
            h, m, s = [int(x) for x in r['time'].split(':')]
        except Exception:
            continue
        t = h * 3600 + m * 60 + s
        key = (t // sec) * sec
        p = r['price']
        b = bars.get(key)
        if b is None:
            bars[key] = {'t': key, 'o': p, 'h': p, 'l': p, 'c': p,
                         'v': r['vol'], 'a': r['amt'], 'n': 1}
        else:
            b['h'] = max(b['h'], p)
            b['l'] = min(b['l'], p)
            b['c'] = p
            b['v'] += r['vol']
            b['a'] += r['amt']
            b['n'] += 1
    out = []
    for key in sorted(bars):
        b = bars[key]
        h, rem = divmod(key, 3600)
        m, s = divmod(rem, 60)
        out.append({
            't': '%02d:%02d:%02d' % (h, m, s),
            'o': round(b['o'], 3), 'h': round(b['h'], 3),
            'l': round(b['l'], 3), 'c': round(b['c'], 3),
            'v': int(b['v']), 'amt': round(b['a'], 2), 'n': b['n'],
        })
    return out


def stock_ticks_payload(qs):
    """秒级 K 线：sec ∈ {3,6,15,30}，pages = 拉取最近几页（每页 70 笔）。"""
    params = urllib.parse.parse_qs(qs or '')
    code = re.sub(r'\D', '', (params.get('code') or [''])[0])
    if len(code) != 6:
        return {'ok': False, 'error': '缺少 6 位股票代码'}, 400
    sym = ('sh' if code[0] == '6' else 'sz') + code
    try:
        sec = int((params.get('sec') or ['3'])[0])
    except (TypeError, ValueError):
        sec = 3
    if sec not in (3, 6, 15, 30):
        sec = 3
    try:
        pages = min(20, max(2, int((params.get('pages') or ['8'])[0])))
    except (TypeError, ValueError):
        pages = 8

    key = (sym, sec, pages)
    hit = _tick_cache.get(key)
    if hit and time.time() - hit[0] < 5:
        return hit[1], 200

    last = _tencent_tick_last_page(sym)
    if last < 0:
        return {'ok': False, 'error': '腾讯逐笔暂无数据（非交易时段或该股停牌）'}, 502
    start = max(0, last - pages + 1)
    rows = []
    # 并行拉页：串行 10 页要 3 秒以上，3 秒级刷新根本等不起。
    # map 保序，返回后按原页码拼接，不会把逐笔时间打乱。
    import concurrent.futures
    with concurrent.futures.ThreadPoolExecutor(max_workers=4) as ex:
        try:
            chunks = list(ex.map(lambda pg: _tencent_tick_page(sym, pg),
                                 range(start, last + 1)))
        except Exception as e:  # noqa: BLE001
            return {'ok': False, 'error': '逐笔分页失败：%s' % e}, 502
    for chunk in chunks:
        if chunk:
            rows.extend(chunk)
    if not rows:
        return {'ok': False, 'error': '逐笔数据为空'}, 502
    payload = {
        'ok': True, 'code': code, 'src': 'tencent', 'sec': sec,
        'count': len(rows), 'last_page': last,
        'range': [rows[0]['time'], rows[-1]['time']],
        'bars': _aggregate_ticks(rows, sec),
    }
    _tick_cache[key] = (time.time(), payload)
    if len(_tick_cache) > 120:
        _tick_cache.clear()
    return payload, 200


# ============================================================
# 逐笔意图：买卖单量能分档 + Delta + 主力行为推断
# ------------------------------------------------------------
# 参考 order-flow 的通行做法：Delta = 主动买入额 − 主动卖出额，
# 再与价格方向对照区分「推进 / 吸收 / 背离 / 衰竭」。
# A 股 Level-1 逐笔只有 B/S/M 方向和成交金额，没有 Level-2 挂单簿，
# 所以做不了 footprint / sweep；结论一律标"推断"，不当成事实。
# ============================================================
_TIER_DEF = [
    ('超大单', 1e6, float('inf')),
    ('大单', 2e5, 1e6),
    ('中单', 5e4, 2e5),
    ('小单', 0, 5e4),
]
_intent_cache = {}     # (sym, pages) -> (ts, payload)


def _analyze_intent(rows):
    """从逐笔记录算分档量能、Delta 序列和行为信号。"""
    tiers = {}
    for name, lo, hi in _TIER_DEF:
        tiers[name] = {'name': name, 'buy': 0.0, 'sell': 0.0,
                       'buy_n': 0, 'sell_n': 0, 'net': 0.0}
    buy_total = sell_total = 0.0
    biggest = {'buy': None, 'sell': None}
    for r in rows:
        amt = r.get('amt') or 0
        side = r.get('side')
        if side not in ('B', 'S'):
            continue
        for name, lo, hi in _TIER_DEF:
            if lo <= amt < hi:
                t = tiers[name]
                if side == 'B':
                    t['buy'] += amt; t['buy_n'] += 1
                    buy_total += amt
                    if biggest['buy'] is None or amt > biggest['buy']['amt']:
                        biggest['buy'] = {'time': r['time'], 'price': r['price'],
                                          'amt': round(amt, 2), 'vol': r['vol']}
                else:
                    t['sell'] += amt; t['sell_n'] += 1
                    sell_total += amt
                    if biggest['sell'] is None or amt > biggest['sell']['amt']:
                        biggest['sell'] = {'time': r['time'], 'price': r['price'],
                                           'amt': round(amt, 2), 'vol': r['vol']}
                break

    for t in tiers.values():
        t['buy'] = round(t['buy'], 2)
        t['sell'] = round(t['sell'], 2)
        t['net'] = round(t['buy'] - t['sell'], 2)

    # 按分钟聚合 Delta 与价格变化（逐笔时间精度只有秒，分钟桶足够看形态）
    by_min = {}
    for r in rows:
        key = str(r.get('time') or '')[:5]
        if len(key) != 5:
            continue
        d = by_min.setdefault(key, {'buy': 0.0, 'sell': 0.0,
                                    'first': r['price'], 'last': r['price'], 'n': 0})
        if r.get('side') == 'B':
            d['buy'] += r.get('amt') or 0
        elif r.get('side') == 'S':
            d['sell'] += r.get('amt') or 0
        d['last'] = r['price']
        d['n'] += 1

    cum = 0.0
    series = []
    for t in sorted(by_min):
        d = by_min[t]
        delta = d['buy'] - d['sell']
        cum += delta
        pct = (d['last'] / d['first'] - 1) * 100 if d['first'] else 0
        series.append({'t': t, 'delta': round(delta, 2), 'cum': round(cum, 2),
                       'pct': round(pct, 2), 'n': d['n']})

    # 行为信号：价量同向=推进，价量背离=吸收/出货
    avg_abs = sum(abs(x['delta']) for x in series) / max(1, len(series))
    threshold = max(5e4, avg_abs * 0.6)     # 低于此量级的噪声不算信号
    signals = []
    for x in series[-30:]:
        if abs(x['delta']) < threshold:
            continue
        if x['pct'] >= 0.25 and x['delta'] > 0:
            kind, label = 'initiative_buy', '主动买入推进'
        elif x['pct'] >= 0.25 and x['delta'] < 0:
            kind, label = 'distribution', '上涨中卖出·拉高出货嫌疑'
        elif x['pct'] <= -0.25 and x['delta'] > 0:
            kind, label = 'absorption_buy', '下跌中买入·低位吸筹'
        elif x['pct'] <= -0.25 and x['delta'] < 0:
            kind, label = 'initiative_sell', '主动卖出打压'
        else:
            kind, label = 'stalemate', '大单僵持'
        signals.append({'t': x['t'], 'kind': kind, 'label': label,
                        'delta': x['delta'], 'pct': x['pct']})

    net = buy_total - sell_total
    if net > 0 and buy_total > sell_total * 1.2:
        conclusion = '主动买盘占优'
    elif net < 0 and sell_total > buy_total * 1.2:
        conclusion = '主动卖盘占优'
    else:
        conclusion = '买卖力量接近'
    # 大单（超大+大）方向比总量更能代表主力
    big_buy = tiers['超大单']['buy'] + tiers['大单']['buy']
    big_sell = tiers['超大单']['sell'] + tiers['大单']['sell']
    if big_buy > big_sell * 1.5 and big_buy > 1e6:
        conclusion += ' · 大单偏向买入'
    elif big_sell > big_buy * 1.5 and big_sell > 1e6:
        conclusion += ' · 大单偏向卖出'

    return {
        'tiers': list(tiers.values()),
        'buy_total': round(buy_total, 2), 'sell_total': round(sell_total, 2),
        'net': round(net, 2), 'conclusion': conclusion,
        'big_buy': round(big_buy, 2), 'big_sell': round(big_sell, 2),
        'biggest': biggest, 'series': series, 'signals': signals,
    }


def _tencent_prev_close(sym):
    """腾讯快照取昨收（p[4]），分时图的对称轴。"""
    try:
        req = urllib.request.Request('https://qt.gtimg.cn/q=' + sym, headers={
            'Referer': 'https://gu.qq.com/', 'User-Agent': 'Mozilla/5.0'})
        with urllib.request.urlopen(req, timeout=6) as r:
            text = r.read().decode('gbk', 'replace')
        m = re.search(r'v_%s="([^"]*)"' % re.escape(sym), text)
        if m:
            p = m.group(1).split('~')
            if len(p) > 4:
                return float(p[4])
    except Exception:
        pass
    return 0.0


_timeline_cache = {}   # sym -> (ts, payload)


def stock_timeline_payload(qs):
    """当日秒级分时：腾讯逐笔全量 → 价格/均价/累计量点序列。

    东财 trends2 只有 1 分钟粒度，换成逐笔后约 3 秒一个点。
    首次要翻全日约 69 页（4 线程并行），结果缓存 30 秒。
    """
    params = urllib.parse.parse_qs(qs or '')
    code = re.sub(r'\D', '', (params.get('code') or [''])[0])
    if len(code) != 6:
        return {'ok': False, 'error': '缺少 6 位股票代码'}, 400
    sym = ('sh' if code[0] == '6' else 'sz') + code
    hit = _timeline_cache.get(sym)
    if hit and time.time() - hit[0] < 30:
        return hit[1], 200

    last = _tencent_tick_last_page(sym)
    if last < 0:
        return {'ok': False, 'error': '腾讯逐笔暂无数据（非交易时段或该股停牌）'}, 502
    import concurrent.futures
    with concurrent.futures.ThreadPoolExecutor(max_workers=4) as ex:
        try:
            chunks = list(ex.map(lambda pg: _tencent_tick_page(sym, pg), range(0, last + 1)))
        except Exception as e:  # noqa: BLE001
            return {'ok': False, 'error': '逐笔分页失败：%s' % e}, 502
    rows = [r for chunk in chunks if chunk for r in chunk]
    if not rows:
        return {'ok': False, 'error': '逐笔数据为空'}, 502

    pre = _tencent_prev_close(sym)
    pts = []
    cum_vol = 0.0       # 股（腾讯 vol 是手，×100）
    cum_amt = 0.0       # 元
    for r in rows:
        cum_vol += (r.get('vol') or 0) * 100
        cum_amt += (r.get('amt') or 0)
        avg = cum_amt / cum_vol if cum_vol > 0 else r['price']
        pts.append({
            't': r['time'], 'p': round(r['price'], 3),
            'v': int(r.get('vol') or 0), 'a': round(r.get('amt') or 0, 2),
            'avg': round(avg, 3), 'side': r.get('side', ''),
        })
    payload = {
        'ok': True, 'code': code, 'src': 'tencent', 'pre': round(pre, 3),
        'date': time.strftime('%Y-%m-%d'), 'n': len(pts),
        'range': [pts[0]['t'], pts[-1]['t']], 'points': pts,
    }
    _timeline_cache[sym] = (time.time(), payload)
    return payload, 200


_panel_cache = {}      # sym -> (ts, payload)


def _f(v, d=0.0):
    """腾讯字段容错转 float。"""
    try:
        x = float(v)
        return x if x == x else d
    except (TypeError, ValueError):
        return d


def stock_panels_payload(qs):
    """盘口 + 最近成交：五档挂单（腾讯快照）+ 最近 20 笔逐笔。

    分时图右侧要同时看到「挂单队列」和「刚成交了什么」——
    挂单看意愿，成交看动作。腾讯这个快照是 Level-1（每 3 秒一次切片），
    五档之外看不到，逐笔也只有 B/S/M 方向，不是真实委托队列，界面里要标注。
    """
    params = urllib.parse.parse_qs(qs or '')
    code = re.sub(r'\D', '', (params.get('code') or [''])[0])
    if len(code) != 6:
        return {'ok': False, 'error': '缺少 6 位股票代码'}, 400
    sym = ('sh' if code[0] == '6' else 'sz') + code
    hit = _panel_cache.get(sym)
    if hit and time.time() - hit[0] < 3:
        return hit[1], 200

    req = urllib.request.Request(TENCENT_QUOTE % sym, headers={
        'Referer': 'https://gu.qq.com/', 'User-Agent': 'Mozilla/5.0'})
    try:
        with urllib.request.urlopen(req, timeout=6) as r:
            text = r.read().decode('gbk', 'replace')
    except Exception as e:  # noqa: BLE001
        return {'ok': False, 'error': '盘口获取失败：%s' % e}, 502

    body = ''
    for line in text.split(';'):
        line = line.strip()
        if line.startswith('v_' + sym) and '="' in line:
            body = line.split('="', 1)[1].rstrip('"')
            break
    p = body.split('~')
    if len(p) < 35 or not p[3]:
        return {'ok': False, 'error': '盘口返回不完整（可能停牌或代码无效）'}, 502

    pre = _f(p[4])
    last = _f(p[3])
    bids, asks = [], []
    for i in range(5):
        bids.append({'p': _f(p[9 + i * 2]), 'v': int(_f(p[10 + i * 2]))})
        asks.append({'p': _f(p[19 + i * 2]), 'v': int(_f(p[20 + i * 2]))})
    bid_vol = sum(b['v'] for b in bids)
    ask_vol = sum(a['v'] for a in asks)
    tot = bid_vol + ask_vol
    ratio = (bid_vol - ask_vol) / tot * 100 if tot else 0.0

    deals = []
    try:
        lastpg = _tencent_tick_last_page(sym)
        rows = _tencent_tick_page(sym, lastpg) if lastpg is not None and lastpg >= 0 else None
        for r in (rows or [])[-18:]:
            deals.append({'t': r['time'], 'p': round(r['price'], 3),
                          'v': int(r['vol']), 'side': r.get('side', '')})
        deals.reverse()
    except Exception:  # noqa: BLE001
        deals = []

    payload = {
        'ok': True, 'code': code, 'name': p[1], 'src': 'tencent',
        'pre': round(pre, 3), 'last': round(last, 3),
        'open': round(_f(p[5]), 3), 'high': round(_f(p[33]), 3), 'low': round(_f(p[34]), 3),
        'vol': int(_f(p[6])), 'amt': round(_f(p[37]) * 10000, 2),
        'chg': round(last - pre, 3) if pre else 0.0,
        'pct': round((last / pre - 1) * 100, 3) if pre else 0.0,
        'limitUp': round(_f(p[47]), 3), 'limitDown': round(_f(p[48]), 3),
        'bids': bids, 'asks': asks,
        'bidVol': bid_vol, 'askVol': ask_vol, 'ratio': round(ratio, 2),
        'deals': deals, 'at': p[30] if len(p) > 30 else '',
    }
    _panel_cache[sym] = (time.time(), payload)
    if len(_panel_cache) > 120:
        _panel_cache.clear()
    return payload, 200


def stock_intent_payload(qs):
    """逐笔意图分析，默认取最近 30 页（约 2100 笔 / 1 小时）。"""
    params = urllib.parse.parse_qs(qs or '')
    code = re.sub(r'\D', '', (params.get('code') or [''])[0])
    if len(code) != 6:
        return {'ok': False, 'error': '缺少 6 位股票代码'}, 400
    sym = ('sh' if code[0] == '6' else 'sz') + code
    try:
        pages = min(40, max(10, int((params.get('pages') or ['30'])[0])))
    except (TypeError, ValueError):
        pages = 30
    key = (sym, pages)
    hit = _intent_cache.get(key)
    if hit and time.time() - hit[0] < 30:
        return hit[1], 200

    last = _tencent_tick_last_page(sym)
    if last < 0:
        return {'ok': False, 'error': '腾讯逐笔暂无数据（非交易时段或该股停牌）'}, 502
    start = max(0, last - pages + 1)
    import concurrent.futures
    with concurrent.futures.ThreadPoolExecutor(max_workers=4) as ex:
        try:
            chunks = list(ex.map(lambda pg: _tencent_tick_page(sym, pg),
                                 range(start, last + 1)))
        except Exception as e:  # noqa: BLE001
            return {'ok': False, 'error': '逐笔分页失败：%s' % e}, 502
    rows = [r for chunk in chunks if chunk for r in chunk]
    if not rows:
        return {'ok': False, 'error': '逐笔数据为空'}, 502

    payload = {
        'ok': True, 'code': code, 'src': 'tencent',
        'count': len(rows), 'range': [rows[0]['time'], rows[-1]['time']],
        **_analyze_intent(rows),
    }
    _intent_cache[key] = (time.time(), payload)
    if len(_intent_cache) > 40:
        _intent_cache.clear()
    return payload, 200


def stock_fflow_payload(qs):
    """个股资金流历史 → 东财 fflow/daykline 的 klines 结构。

    东财 push2 / push2his 的 fflow 接口在当前网络下都不可达，
    资金面因此整块空掉。新浪 MoneyFlow 实测稳定，字段口径：
      netamount = 主力净额（元），r0_net = 超大单净额（元）。
    前端只消费 main 一列，空字符串字段保持结构对齐，不编造数字。
    """
    params = urllib.parse.parse_qs(qs or '')
    secid = (params.get('secid') or [''])[0]
    m = re.match(r'^([01])\.(\d{6})$', secid or '')
    if not m:
        return {'ok': False, 'error': '缺少合法 secid'}, 400
    sym = ('sh' if m.group(1) == '1' else 'sz') + m.group(2)
    try:
        n = min(120, max(20, int((params.get('n') or ['60'])[0])))
    except (TypeError, ValueError):
        n = 60
    url = ('https://vip.stock.finance.sina.com.cn/quotes_service/api/json_v2.php/'
           'MoneyFlow.ssl_qsfx_zjlrqs?daima=%s&num=%d&sort=opendate&asc=0' % (sym, n))
    try:
        req = urllib.request.Request(url, headers={
            'Referer': 'https://finance.sina.com.cn/',
            'User-Agent': ('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) '
                           'AppleWebKit/537.36 Chrome/120 Safari/537.36'),
        })
        with urllib.request.urlopen(req, timeout=10) as r:
            rows = json.loads(r.read().decode('utf-8', 'replace'))
    except Exception as e:  # noqa: BLE001
        return {'ok': False, 'error': '资金流接口不可达：%s' % e}, 502
    if not isinstance(rows, list):
        return {'ok': False, 'error': '资金流接口返回异常'}, 502

    klines = []
    for row in rows:
        day = str(row.get('opendate') or '')
        try:
            main = float(row.get('netamount') or 0)
            huge = float(row.get('r0_net') or 0)
        except (TypeError, ValueError):
            continue
        if not day:
            continue
        # 日期,主力,小单,中单,大单,超大单——后三列新浪不提供，留空
        klines.append(','.join([day, '%.2f' % main, '', '', '', '%.2f' % huge]))
    klines.reverse()  # 新浪倒序，东财 klines 是正序
    if not klines:
        return {'ok': False, 'error': '资金流数据为空'}, 502
    return {'rc': 0, 'data': {'code': m.group(2), 'klines': klines, 'src': 'sina'}}, 200


def stock_suggest_payload(qs):
    params = urllib.parse.parse_qs(qs or '')
    kw = (params.get('q') or params.get('input') or [''])[0].strip()
    try:
        limit = max(1, min(12, int((params.get('limit') or ['8'])[0])))
    except (TypeError, ValueError):
        limit = 8
    if not kw:
        return {'ok': True, 'q': '', 'list': []}

    key = kw.lower()
    with _cache_lock:
        hit = _suggest_cache.get(key)
        if hit and time.time() - hit['at'] < _SUGGEST_TTL:
            return {'ok': True, 'q': kw, 'cached': True, 'list': hit['list'][:limit]}

    path = ('/api/suggest/get?input=%s&type=14&token=%s&count=30'
            % (urllib.parse.quote(kw), _SUGGEST_TOKEN))
    try:
        raw = _suggest_host_get(path)
        data = json.loads(raw.decode('utf-8', 'ignore') or '{}')
    except Exception as e:  # noqa: BLE001
        # 搜索挂掉不该挡住「直接输代码」这条主路径，返回空列表让前端口径降级
        return {'ok': False, 'q': kw, 'list': [], 'error': '搜索服务暂不可用：%s' % e}

    rows = ((data.get('QuotationCodeTable') or {}).get('Data')) or []
    out, seen = [], set()
    for r in rows:
        code = str(r.get('Code') or '').strip()
        name = str(r.get('Name') or '').strip()
        if not name or not _is_a_share(code) or code in seen:
            continue
        seen.add(code)
        out.append({
            'code': code,
            'name': name,
            'pinyin': str(r.get('PinYin') or '').upper(),
            'mkt': _mkt_label(code),
        })

    with _cache_lock:
        _suggest_cache[key] = {'at': time.time(), 'list': out}
        if len(_suggest_cache) > 800:   # 粗暴但够用的容量控制
            _suggest_cache.clear()
    return {'ok': True, 'q': kw, 'list': out[:limit]}


