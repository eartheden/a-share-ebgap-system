"""核心逻辑单元测试 · 标准库 unittest（零外部依赖）

覆盖从 server.py 拆出的各层中，最容易在重构时被改坏的逻辑：
- 数据层：建表迁移、多用户同日建议不冲突、持仓隔离
- 情绪/打分：龙头战法的判定边界
- 工具：限流与配置

运行：python3 -m unittest discover -s tests -v
"""
import json
import os
import sys
import tempfile
import unittest

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, ROOT)

import auth
import store
from market import (dragon_emotion_label, dragon_score, _limit_board,
                    zt_broken_rate, _pool_row)
from stock_proxy import _kdate, _T_KLINE_KINDS
from market import dragon_temperature
from ai_core import validate_ai_base


class TestDatabase(unittest.TestCase):
    def test_empty_db_init(self):
        """空库首次启动必须能建完全部表（曾被误报为阻断性 bug）"""
        tmp = tempfile.mkdtemp()
        old = store.DB
        store.DB = os.path.join(tmp, 'fresh.db')
        auth.DB = store.DB
        try:
            store.db_init()
            import sqlite3
            c = sqlite3.connect(store.DB)
            tables = {r[0] for r in c.execute(
                "SELECT name FROM sqlite_master WHERE type='table'")}
            for t in ('users', 'paper_trades', 'daily_advice', 'zt_daily', 'zt_picks'):
                self.assertIn(t, tables, '缺表 ' + t)
            c.close()
        finally:
            store.DB = old
            auth.DB = old

    def test_paper_books_isolated(self):
        """同一只票可以同时进两套账本；同账本重复买入必须幂等；涨停快照原样落库"""
        tmp = tempfile.mkdtemp()
        old = store.DB
        store.DB = os.path.join(tmp, 'books.db')
        try:
            store.db_init()
            base = dict(code='600519', name='贵州茅台', buy_price=1500.0,
                        buy_date='2026-11-30', buy_at=1796000000000,
                        shares=10000, amt=15000000.0, hold='短线 1-3 日')
            a = store.paper_buy(dict(base, source='picker'), 1)
            b = store.paper_buy(dict(base, source='dragon',
                                     meta={'board_num': 3, 'fund': 1.2, 'zbc': 1}), 1)
            self.assertFalse(a['duplicate'])
            self.assertFalse(b['duplicate'])
            self.assertEqual(a['trade']['source'], 'picker')
            self.assertEqual(b['trade']['source'], 'dragon')
            again = store.paper_buy(dict(base, source='dragon'), 1)
            self.assertTrue(again['duplicate'])
            self.assertEqual(again['trade']['id'], b['trade']['id'])
            snap = json.loads(b['trade']['meta'])
            self.assertEqual(snap['board_num'], 3)
            self.assertEqual(len(store.paper_list(1)), 2)
        finally:
            store.DB = old

    def test_daily_advice_composite_pk(self):
        """两个会员同一天写建议不能冲突"""
        tmp = tempfile.mkdtemp()
        old = store.DB
        store.DB = os.path.join(tmp, 'advice.db')
        try:
            store.db_init()
            import sqlite3
            c = sqlite3.connect(store.DB)
            c.execute('''INSERT INTO daily_advice
                (date,user_id,regime,picks) VALUES(?,?,?,?)''',
                ('2026-01-01', 1, 'risk-on', '[]'))
            c.execute('''INSERT INTO daily_advice
                (date,user_id,regime,picks) VALUES(?,?,?,?)''',
                ('2026-01-01', 2, 'risk-off', '[]'))
            c.commit()
            n = c.execute("SELECT COUNT(*) FROM daily_advice WHERE date='2026-01-01'").fetchone()[0]
            self.assertEqual(n, 2)
            c.close()
        finally:
            store.DB = old


class TestEmotion(unittest.TestCase):
    def test_extreme_down_is_ebb(self):
        """极端大跌日必须判退潮，不能被判成冰点"""
        self.assertEqual(dragon_emotion_label(10, 80, 2, 10.0), '退潮')
        self.assertEqual(dragon_emotion_label(67, 68, 2, 11.7), '退潮')

    def test_strong_market(self):
        self.assertEqual(dragon_emotion_label(100, 2, 6, 60.0), '高潮')

    def test_cold_market(self):
        self.assertEqual(dragon_emotion_label(8, 3, 1, 30.0), '冰点')


class TestScoring(unittest.TestCase):
    def test_outflow_penalized(self):
        """主力净流出的涨停股分数必须明显低于净流入的"""
        base = {'inflow': 2.0, 'turnover': 10.0, 'fcap': 80.0}
        bad = dict(base, inflow=-3.0)
        self.assertGreater(dragon_score(base, 1, 0), dragon_score(bad, 1, 0))

    def test_mid_cap_preferred(self):
        small = {'inflow': 1.0, 'turnover': 10.0, 'fcap': 80.0}
        huge = dict(small, fcap=800.0)
        self.assertGreater(dragon_score(small, 1, 0), dragon_score(huge, 1, 0))

    def test_score_bounded(self):
        item = {'inflow': 99.0, 'turnover': 10.0, 'fcap': 80.0}
        self.assertLessEqual(dragon_score(item, 20, 99), 100.0)


class TestBoardThreshold(unittest.TestCase):
    def test_board_types(self):
        self.assertEqual(_limit_board('600519', '贵州茅台'), 10.0)
        self.assertEqual(_limit_board('300750', '宁德时代'), 20.0)
        self.assertEqual(_limit_board('688001', '科创股票'), 20.0)
        self.assertEqual(_limit_board('000001', 'ST某某'), 5.0)


class TestZtPool(unittest.TestCase):
    """东财涨停池：连板数/封单额/炸板次数是这次改造的核心数据，
    单位换错或字段漏取都会让"连板"重新变成假的。"""

    def test_broken_rate(self):
        self.assertEqual(zt_broken_rate(51, 30), 37.0)
        self.assertIsNone(zt_broken_rate(0, 0))

    def test_pool_row_real_sample(self):
        """必须用接口原样返回的数据测，不能用自己编的。

        曾经编了「p=835 表示 8.35 元」去测，结果把东财的厘当成分录进去，
        所有价格放大 10 倍：九阳股份 38.56 元在持仓里变成 385.60 元，
        一天「亏」掉 89%。下面这条是 2026-11-25 涨停池的真实原始记录。
        """
        r = _pool_row({
            'c': '002242', 'm': 0, 'n': '九阳股份', 'p': 38560,
            'zdp': 10.014265060424805, 'amount': 4108991152,
            'ltsz': 29373682500.0, 'tshare': 29421935828.48,
            'hs': 14.17972469329834, 'lbc': 3, 'fbt': 94521, 'lbt': 144515,
            'fund': 274275506, 'zbc': 7, 'hybk': '小家电',
            'zttj': {'days': 7, 'ct': 5},
        })
        self.assertEqual(r['price'], 38.56)      # 厘 → 元；除 100 会得到 385.6
        self.assertEqual(r['board'], 3)
        self.assertEqual(r['fund'], 2.74)
        self.assertEqual(r['amount'], 41.09)
        self.assertEqual(r['fcap'], 293.74)
        self.assertEqual(r['turnover'], 14.18)
        self.assertEqual(r['zbc'], 7)
        self.assertEqual(r['fbt'], '09:45')
        self.assertEqual(r['zt_days'], 7)
        self.assertEqual(r['zt_ct'], 5)

    def test_pool_row_unit(self):
        """同一只票两个交易日的价格差必须等于涨幅，能自证缩放系数没写错"""
        d1 = _pool_row({'c': '603960', 'n': '克来机电', 'p': 18600, 'zdp': 9.99, 'lbc': 4})
        d2 = _pool_row({'c': '603960', 'n': '克来机电', 'p': 20460, 'zdp': 10.0, 'lbc': 1})
        self.assertEqual(d1['price'], 18.60)
        self.assertEqual(d2['price'], 20.46)
        self.assertAlmostEqual(d2['price'] / d1['price'] - 1, 0.10, places=2)

    def test_fund_drives_score(self):
        """封得死的必须比虚板分高：封单 3 亿/成交 1 亿 vs 封单 0.1 亿/成交 10 亿"""
        base = {'turnover': 10.0, 'fcap': 80.0, 'inflow': 1.0}
        dead = dict(base, fund=3.0, amount=1.0)
        weak = dict(base, fund=0.1, amount=10.0)
        self.assertGreater(dragon_score(dead, 1, 0), dragon_score(weak, 1, 0))

    def test_zbc_penalized(self):
        """炸过板的封板质量差，分数必须更低"""
        base = {'turnover': 5.0, 'fcap': 100.0, 'inflow': 0.2, 'fund': 0.2, 'amount': 5.0}
        self.assertLess(dragon_score(dict(base, zbc=3), 1, 0), dragon_score(base, 1, 0))

    def test_no_fund_does_not_crash(self):
        """数据源没给封单额时跳过该项，不能崩也不能当 0 扣分"""
        bare = {'turnover': 8.0, 'fcap': 60.0, 'inflow': 0.5}
        self.assertGreater(dragon_score(bare, 1, 0), 0)


class TestKlinePeriods(unittest.TestCase):
    """K 线周期映射：腾讯兜底曾忽略 klt，导致周K/月K/分钟K全画成日K。"""

    def test_all_periods_mapped(self):
        for k in (101, 102, 103, 1, 5, 15, 30, 60):
            self.assertIn(k, _T_KLINE_KINDS)
        self.assertNotEqual(_T_KLINE_KINDS[101][1], _T_KLINE_KINDS[102][1])
        self.assertNotEqual(_T_KLINE_KINDS[101][1], _T_KLINE_KINDS[103][1])
        self.assertEqual(_T_KLINE_KINDS[5][0], 'mkline')
        self.assertEqual(_T_KLINE_KINDS[101][0], 'fqkline')

    def test_kdate_format(self):
        self.assertEqual(_kdate('202611261500'), '2026-11-26 15:00')
        self.assertEqual(_kdate('20261126'), '2026-11-26')
        self.assertEqual(_kdate('2026-11-26'), '2026-11-26')


class TestTemperature(unittest.TestCase):
    """情绪温度 0-100 与六阶段口径。"""

    def test_ebb_overrides_temperature(self):
        # 大面积跌停时无论其他多好都不该出手
        t, s = dragon_temperature(60, 30, 5, 20, 5)
        self.assertEqual(s, '退潮')
        self.assertTrue(0 <= t <= 100)

    def test_hot_stage(self):
        t, s = dragon_temperature(100, 2, 7, 10, 10)
        self.assertEqual(s, '过热')
        self.assertGreater(t, 75)

    def test_cold_stage(self):
        t, s = dragon_temperature(3, 1, 1, 50, -8)
        self.assertEqual(s, '冰点')


class TestAiBaseValidate(unittest.TestCase):
    """自定义模型接口地址校验：云端成员不能把服务端当内网跳板（盲 SSRF）。"""

    def test_accepts_public_and_localhost(self):
        self.assertEqual(validate_ai_base('https://api.deepseek.com/'), 'https://api.deepseek.com')
        # 本机自建模型（Ollama 等）走 http + 回环，必须保留
        self.assertEqual(validate_ai_base('http://127.0.0.1:11434/v1'), 'http://127.0.0.1:11434/v1')
        self.assertEqual(validate_ai_base('https://dashscope.aliyuncs.com/compatible-mode/v1'),
                         'https://dashscope.aliyuncs.com/compatible-mode/v1')

    def test_rejects_unsafe(self):
        for bad in ('', 'ftp://example.com', 'file:///etc/passwd',
                    'https://user:pw@api.deepseek.com/v1', 'https://169.254.169.254/latest',
                    'http://[fe80::1]/v1', 'https://metadata.tencentyun.com',
                    'http://100.100.100.200/latest', 'https://api.internal/v1',
                    'https:///nohost'):
            with self.assertRaises(ValueError, msg=bad):
                validate_ai_base(bad)


class _FakeResp:
    def __init__(self, payload):
        self._b = payload

    def read(self):
        return self._b

    def __enter__(self):
        return self

    def __exit__(self, *a):
        return False


class TestKlineResilience(unittest.TestCase):
    """K 线取数容错：云端访问腾讯 fqkline 间歇 501，必须换域名重试并能在腾讯全挂时切新浪。"""

    def test_tx_json_rotates_hosts_on_501(self):
        import urllib.error
        import urllib.parse
        from unittest.mock import patch
        import stock_proxy
        calls = []

        def fake_urlopen(req, timeout=0):
            calls.append(req.full_url)
            if len(calls) < 3:
                raise urllib.error.HTTPError(req.full_url, 501, 'Not Implemented', {}, None)
            return _FakeResp(json.dumps({'code': 0, 'data': {}}).encode('utf-8'))

        with patch.object(stock_proxy.urllib.request, 'urlopen', fake_urlopen), \
             patch.object(stock_proxy.time, 'sleep', lambda *_: None):
            j = stock_proxy._tx_json_get('/probe')
        self.assertEqual(j['code'], 0)
        self.assertEqual(len(calls), 3)
        hosts = [urllib.parse.urlsplit(u).netloc for u in calls]
        self.assertEqual(len(set(hosts)), 3, hosts)

    def test_tencent_kline_retries_then_succeeds(self):
        import urllib.error
        from unittest.mock import patch
        import stock_proxy
        payload = {'code': 0, 'data': {'sz002156': {'qfqday': [
            ['2026-12-18', '42.0', '43.0', '43.5', '41.5', '1000.000']]}}}
        calls = []

        def fake_urlopen(req, timeout=0):
            calls.append(req.full_url)
            if len(calls) == 1:
                raise urllib.error.HTTPError(req.full_url, 501, 'Not Implemented', {}, None)
            return _FakeResp(json.dumps(payload).encode('utf-8'))

        with patch.object(stock_proxy.urllib.request, 'urlopen', fake_urlopen), \
             patch.object(stock_proxy.time, 'sleep', lambda *_: None):
            r = stock_proxy._tencent_kline('0.002156', lmt=5, fqt=1, klt=101)
        self.assertEqual(r['data']['src'], 'tencent')
        self.assertEqual(r['data']['klines'],
                         ['2026-12-18,42.0,43.0,43.5,41.5,1000.000,,,,,'])
        self.assertEqual(len(calls), 2)

    def test_sina_kline_parses_and_adjusts(self):
        from unittest.mock import patch
        import stock_proxy
        rows = [
            {'day': '2025-06-03', 'open': '20.0', 'high': '22.0', 'low': '19.0',
             'close': '21.0', 'volume': '123400'},
            {'day': '2026-12-18 15:00:00', 'open': '9.0', 'high': '10.0', 'low': '8.5',
             'close': '10.0', 'volume': '50000'},
        ]
        with patch.object(stock_proxy.urllib.request, 'urlopen',
                          lambda *a, **k: _FakeResp(json.dumps(rows).encode('utf-8'))), \
             patch.object(stock_proxy, '_sina_qfq_factors',
                          return_value=[('2025-01-01', 2.0), ('2026-01-01', 1.0)]):
            r = stock_proxy._sina_kline('0.002156', lmt=10, fqt=1, klt=101)
        kl = r['data']['klines']
        self.assertEqual(r['data']['src'], 'sina')
        self.assertTrue(r['data']['adjusted'])
        self.assertEqual(kl[0], '2025-06-03,10.000,10.500,11.000,9.500,1234,,,,,')
        self.assertEqual(kl[1], '2026-12-18 15:00,9.000,10.000,10.000,8.500,500,,,,,')

    def test_kline_falls_back_to_sina_when_tencent_fails(self):
        import urllib.parse
        from unittest.mock import patch
        import stock_proxy
        u = ('https://push2his.eastmoney.com/api/qt/stock/kline/get?secid=0.002156'
             '&klt=101&fqt=1&lmt=10&_t=ut-fallback')
        qs = 'u=' + urllib.parse.quote(u, safe='')
        with patch.object(stock_proxy, '_http_cache', {}), \
             patch.object(stock_proxy, '_upstream_get', side_effect=RuntimeError('east down')), \
             patch.object(stock_proxy, '_tencent_kline', side_effect=RuntimeError('tx 501')), \
             patch.object(stock_proxy, '_sina_kline',
                          return_value={'rc': 0, 'data': {'src': 'sina', 'klines': []}}) as sn:
            body, code = stock_proxy.stock_proxy_payload(qs)
        self.assertEqual(code, 200)
        self.assertEqual(json.loads(body)['data']['src'], 'sina')
        self.assertTrue(sn.called)
        kw = sn.call_args.kwargs
        self.assertEqual((kw['klt'], kw['fqt'], kw['lmt']), (101, 1, 10))

    def test_sina_unsupported_period_raises(self):
        import stock_proxy
        with self.assertRaises(ValueError):
            stock_proxy._sina_kline('0.002156', lmt=10, fqt=1, klt=1)


if __name__ == '__main__':
    unittest.main(verbosity=2)
