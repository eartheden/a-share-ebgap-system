"""使用独立的临时数据库和本机随机端口。外部行情接口需要联网。"""
from pathlib import Path
import secrets
import tempfile
import threading
import json
import sys
import urllib.error
import urllib.parse
import urllib.request

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import ai_core
import server
import store

# (名称, 路径, 校验函数, 是否需要登录)
CASES = [
    ('登录页', '/', lambda b: b'<!DOCTYPE html>' in b, False),
    ('auth/me', '/api/auth/me', lambda j: j.get('ok') is True, False),
    ('market/index', '/api/market/index', lambda j: 'data' in j, True),
    ('market/list', '/api/market/list?pn=1&pz=3', lambda j: 'data' in j, True),
    ('market/fundamentals', '/api/market/fundamentals', lambda j: len(j.get('rows', {})) > 1000, True),
    ('market/infer', '/api/market/infer?profile=balanced',
     lambda j: (j.get('ok') is True and len(j.get('picks') or []) >= 3
                and len(((j.get('directions') or {}).get('industry') or [])) >= 8
                and len(((j.get('directions') or {}).get('policy') or [])) >= 10
                and all(x.get('verdict', {}).get('k') in ('yes', 'wait', 'no') for x in (j.get('picks') or []))
                and all(0 <= x.get('scores', {}).get('total', -1) <= 100 for x in (j.get('picks') or []))), True),
    ('advice/evaluation', '/api/advice/evaluation?hz=S', lambda j: j.get('count') == 0 and j.get('days') == 5, True),
    ('market/limitup', '/api/market/limitup', lambda j: j.get('ok') is True, True),
    ('auth/login', '/api/auth/login', lambda j: j.get('ok') is True, False),
    ('paper/list', '/api/paper/list', lambda j: j.get('ok') is True, True),
    ('advice/list', '/api/advice/list?limit=2', lambda j: j.get('ok') is True, True),
    ('dragon/emotion', '/api/dragon/emotion?days=5', lambda j: j.get('ok') is True, True),
    ('dragon/overview', '/api/dragon/overview',
     lambda j: (j.get('ok') is True and 'sectors' in j and 'matrix' in j
                and 'rps' in j and 'reasons' in j and 'analog' in j), True),
    ('dragon/watch', '/api/dragon/watch',
     lambda j: j.get('ok') is True and 'picks' in j and 'stats' in j, True),
    ('dragon/list', '/api/dragon/list', lambda j: j.get('ok') is True, True),
    ('ai/status', '/api/ai/status', lambda j: 'provider' in j, True),
    ('stock/suggest', '/api/stock/suggest?q=600', lambda j: 'list' in j, True),
    ('stock/fflow', '/api/stock/fflow?secid=0.002242&n=30',
     lambda j: j.get('rc') == 0 and 'klines' in (j.get('data') or {}), True),
    ('stock/ticks', '/api/stock/ticks?code=002242&sec=3&pages=4',
     lambda j: j.get('ok') is True and len(j.get('bars') or []) > 0, True),
    ('stock/intent', '/api/stock/intent?code=002242&pages=10',
     lambda j: j.get('ok') is True and 'tiers' in j and 'series' in j, True),
    ('stock/timeline', '/api/stock/timeline?code=002242',
     lambda j: j.get('ok') is True and len(j.get('points') or []) > 100, True),
    ('stock/panels', '/api/stock/panels?code=002242',
     lambda j: (j.get('ok') is True and len(j.get('bids') or []) == 5
                and len(j.get('asks') or []) == 5), True),
]


def call(path, method='GET', body=None, cookie=None):
    data = json.dumps(body).encode() if body is not None else None
    req = urllib.request.Request(BASE + path, data=data, method=method,
                                 headers={'Content-Type': 'application/json',
                                          'Origin': BASE})
    if cookie:
        req.add_header('Cookie', cookie)
    with urllib.request.urlopen(req, timeout=45) as r:
        raw = r.read()
        set_cookie = r.headers.get('Set-Cookie')
        return raw, (set_cookie.split(';')[0] if set_cookie else cookie)


def main():
    ok_n = fail_n = 0
    print('接口冒烟测试 · %s\n' % BASE)
    # 先登录拿 cookie，后续需要鉴权的接口都用它
    try:
        account = dict(username='smokeuser', password=secrets.token_hex(16))
        call('/api/auth/register', 'POST', account)
        raw, cookie = call('/api/auth/login', 'POST', account)
        login_payload = json.loads(raw)
        if not login_payload.get('ok'):
            print('登录失败，无法继续：', login_payload)
            sys.exit(1)
    except Exception as e:
        print('登录异常：', e)
        sys.exit(1)

    for name, path, check, need_auth in CASES:
        try:
            if path == '/api/auth/login':
                payload = login_payload
            else:
                raw, _ = call(path, cookie=cookie if need_auth else None)
                payload = (json.loads(raw)
                           if raw[:1] in (b'{', b'[')
                           else raw)
            good = check(payload)
        except Exception as e:
            good = False
            payload = str(e)
        flag = 'PASS' if good else 'FAIL'
        if good:
            ok_n += 1
        else:
            fail_n += 1
        print('[%s] %-16s %s' % (flag, name, path))
        if not good:
            print('       →', str(payload)[:160])
    print('\n结果 PASS %d / FAIL %d' % (ok_n, fail_n))
    sys.exit(1 if fail_n else 0)


if __name__ == '__main__':
    with tempfile.TemporaryDirectory() as tmp:
        server.DB = store.DB = str(Path(tmp) / 'test.db')
        server.CONF = ai_core.CONF = str(Path(tmp) / 'test.json')
        store.db_init()
        with server.ThreadingHTTPServer(('127.0.0.1', 0), server.Handler) as httpd:
            BASE = 'http://127.0.0.1:%d' % httpd.server_port
            worker = threading.Thread(target=httpd.serve_forever, daemon=True)
            worker.start()
            try:
                main()
            finally:
                httpd.shutdown()
                worker.join()
