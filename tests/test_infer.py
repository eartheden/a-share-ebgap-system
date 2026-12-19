"""未来推断引擎单元测试（标准库 unittest；不联网）。

覆盖：知识库合法性、打分与过滤规则、综合权重公式、方向/标签一致性、
      权限点升级迁移（老库自动补 view.infer、管理员收回后不被重新授予）。
"""
import os
import sqlite3
import sys
import unittest

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, ROOT)

import auth
import infer
import infer_knowledge as kb


def _row(code, name, price, pct, amt, cap, pe, net=0.0, d20=5.0, d60=10.0, ytd=20.0, turn=3.0):
    return {'f12': code, 'f14': name, 'f2': price, 'f3': pct, 'f6': amt, 'f7': 3.0, 'f8': turn,
            'f10': 1.2, 'f15': price, 'f16': price, 'f17': price, 'f18': price, 'f20': cap,
            'f21': cap, 'f24': d60, 'f25': ytd, 'f26': None, 'f37': None, 'f46': None,
            'f62': net, 'f100': '主板', 'f115': pe, 'd5': 1.0, 'd20': d20, 'priorNet': net * 0.2}


def _fund(listed='2015-01-01', roe=12.0, growth=20.0, rev_yoy=10.0, gross=30.0,
          cf_ps=1.0, eps=1.0, bps=10.0, industry='半导体'):
    return {'listed': listed, 'roe': roe, 'growth': growth, 'rev_yoy': rev_yoy, 'gross': gross,
            'cf_ps': cf_ps, 'eps': eps, 'bps': bps, 'industry': industry,
            'period': '2026-09-30', 'disclosed': '2026-10-25'}


def universe():
    rows, funds = [], {}

    def add(code, name, row, fund):
        rows.append(_row(code, name, **row))
        funds[code] = fund

    # 半导体（命中产业 ai_infra / semi_selfrel，政策 pol_ai_plus / pol_tech_self）
    add('600001', '芯强', dict(price=40, pct=1.2, amt=2e9, cap=6e10, pe=20, net=8e7, d20=12, d60=15),
        _fund(roe=20, growth=60, rev_yoy=40, gross=45, cf_ps=1.3, eps=1.5, bps=12, industry='半导体'))
    add('600002', '芯稳', dict(price=20, pct=0.5, amt=5e8, cap=2e10, pe=30, net=1e7, d20=3, d60=5),
        _fund(roe=12, growth=15, rev_yoy=8, gross=30, cf_ps=0.8, eps=0.8, bps=8, industry='半导体'))
    add('600003', '芯弱', dict(price=10, pct=-1.0, amt=3e8, cap=1e10, pe=80, net=-1e7, d20=-3, d60=-10, ytd=-20),
        _fund(roe=3, growth=-10, rev_yoy=-5, gross=12, cf_ps=-0.1, eps=0.2, bps=5, industry='半导体'))
    add('600004', '芯亏', dict(price=8, pct=0.2, amt=3e8, cap=8e9, pe=-20, net=-5e6),
        _fund(roe=-5, growth=10, rev_yoy=5, gross=10, cf_ps=-0.1, eps=-0.2, bps=2, industry='半导体'))
    add('600005', 'ST芯退', dict(price=5, pct=1.0, amt=4e8, cap=6e9, pe=15),
        _fund(roe=10, growth=10, industry='半导体'))
    add('600006', '芯热', dict(price=30, pct=10.0, amt=1.2e9, cap=3e10, pe=40, net=2e7),
        _fund(roe=10, growth=30, rev_yoy=20, gross=25, cf_ps=0.6, eps=0.7, bps=6, industry='半导体'))
    add('600007', '芯小', dict(price=12, pct=0.6, amt=1e7, cap=5e9, pe=25),
        _fund(roe=8, growth=10, industry='半导体'))
    add('600008', '芯高估', dict(price=50, pct=0.4, amt=4e8, cap=4e10, pe=200),
        _fund(roe=6, growth=10, industry='半导体'))
    add('600009', '芯次新', dict(price=18, pct=0.6, amt=4e8, cap=1e10, pe=25),
        _fund(listed='2026-10-01', roe=10, growth=15, industry='半导体'))

    # 银行（只命中政策 pol_finance_reform，不命中任何产业方向）
    add('601001', '银一', dict(price=6, pct=0.3, amt=1e9, cap=2e11, pe=6, net=3e7, d20=2, d60=4),
        _fund(roe=11, growth=5, rev_yoy=3, gross=None, cf_ps=2.0, eps=0.9, bps=9, industry='银行'))
    add('601002', '银二', dict(price=5, pct=0.2, amt=6e8, cap=1e11, pe=8, net=1e7, d20=1, d60=2),
        _fund(roe=9, growth=-2, rev_yoy=0, gross=None, cf_ps=1.2, eps=0.6, bps=7, industry='银行'))
    add('601003', '银三', dict(price=4.8, pct=-0.2, amt=4e8, cap=8e10, pe=12, net=5e6, d20=-1, d60=-2),
        _fund(roe=6, growth=8, rev_yoy=4, gross=None, cf_ps=0.4, eps=0.4, bps=5, industry='银行'))
    add('601004', '银四', dict(price=6, pct=0.5, amt=1.5e9, cap=3e11, pe=5, net=5e7, d20=3, d60=5),
        _fund(roe=13, growth=12, rev_yoy=6, gross=None, cf_ps=2.2, eps=1.2, bps=10, industry='银行'))

    # 造纸（知识库未覆盖：产业方向不匹配，政策方向也不匹配）
    for i, (code, name) in enumerate([('002001', '纸一'), ('002002', '纸二'), ('002003', '纸三'), ('002004', '纸四')], 1):
        add(code, name, dict(price=12, pct=0.8, amt=4e8, cap=4e10, pe=15, net=1e7, d20=4, d60=8),
            _fund(roe=14, growth=25, rev_yoy=12, gross=28, cf_ps=1.0, eps=0.8, bps=7, industry='造纸'))

    # 食品加工（只命中政策 pol_expand_demand，不命中产业方向）
    for i, (code, name) in enumerate([('603001', '食一'), ('603002', '食二'), ('603003', '食三'), ('603004', '食四')], 1):
        add(code, name, dict(price=18, pct=0.6, amt=5e8, cap=3e10, pe=22, net=1e7, d20=2, d60=6),
            _fund(roe=15, growth=18, rev_yoy=10, gross=35, cf_ps=1.1, eps=0.9, bps=6, industry='食品加工'))
    return rows, funds


class TestKnowledgeBase(unittest.TestCase):
    def test_kb_shape_and_normalization(self):
        self.assertGreaterEqual(len(kb.INDUSTRY_TRENDS), 8)
        self.assertGreaterEqual(len(kb.POLICY_TRENDS), 10)
        ind_ids = [x['id'] for x in kb.INDUSTRY_TRENDS]
        pol_ids = [x['id'] for x in kb.POLICY_TRENDS]
        self.assertEqual(len(ind_ids), len(set(ind_ids)))
        self.assertEqual(len(pol_ids), len(set(pol_ids)))
        self.assertFalse(set(ind_ids) & set(pol_ids))
        for x in kb.INDUSTRY_TRENDS:
            for k in ('id', 'name', 'stage', 'base', 'horizon', 'thesis', 'drivers', 'risks',
                      'invalidate', 'industries'):
                self.assertIn(k, x, k)
            self.assertTrue(x['industries'])
            self.assertTrue(45 <= x['base'] <= 65, x['id'])
            self.assertIn(x['stage'], ('导入期', '成长期', '成熟期'))
            for name in x['industries']:
                self.assertFalse(any(ch in name for ch in 'ⅠⅡⅢⅣ'), name)
        for x in kb.POLICY_TRENDS:
            for k in ('id', 'name', 'confidence', 'base', 'horizon', 'level', 'logic',
                      'signals', 'risks', 'invalidate', 'industries'):
                self.assertIn(k, x, k)
            self.assertTrue(x['industries'])
            self.assertIn(x['confidence'], ('高', '中高', '中'))
            self.assertTrue(45 <= x['base'] <= 65, x['id'])
            for name in x['industries']:
                self.assertFalse(any(ch in name for ch in 'ⅠⅡⅢⅣ'), name)
        s = kb.kb_summary()
        self.assertEqual(s['version'], kb.KB_VERSION)
        self.assertEqual(s['industryCount'], len(kb.INDUSTRY_TRENDS))
        self.assertEqual(s['policyCount'], len(kb.POLICY_TRENDS))

    def test_norm_ind(self):
        self.assertEqual(kb.norm_ind('IT服务Ⅱ'), 'IT服务')
        self.assertEqual(kb.norm_ind('军工电子Ⅱ '), '军工电子')
        self.assertEqual(kb.norm_ind('半导体'), '半导体')
        self.assertEqual(kb.norm_ind(None), '')


class TestInferEngine(unittest.TestCase):
    def setUp(self):
        self.rows, self.funds = universe()
        self.p = infer.compute(self.rows, self.funds, '2026-12-18', 'balanced', '15:00')

    def test_payload_structure(self):
        p = self.p
        for k in ('ok', 'kb', 'profile', 'profiles', 'weights', 'meta', 'stats', 'picks',
                  'directions', 'industries', 'notes'):
            self.assertIn(k, p)
        self.assertTrue(p['ok'])
        self.assertEqual(p['profile']['key'], 'balanced')
        self.assertEqual(p['weights'], {'fund': 40, 'ind': 35, 'pol': 25})
        self.assertEqual(p['meta']['quoteDate'], '2026-12-18')
        self.assertEqual(p['meta']['totalRows'], len(self.rows))
        self.assertEqual(p['meta']['eligible'], 15)
        # 15 只入池、5 个行业 × 每行业最多 2 只 → 最多 8 只，且不超过 TOP_N
        self.assertEqual(len(p['picks']), 8)
        self.assertLessEqual(len(p['picks']), infer.TOP_N)
        self.assertEqual(len(p['directions']['industry']), len(kb.INDUSTRY_TRENDS))
        self.assertEqual(len(p['directions']['policy']), len(kb.POLICY_TRENDS))
        self.assertTrue(p['notes'])

    def test_filters(self):
        dropped = self.p['meta']['dropped']
        self.assertGreaterEqual(dropped.get('非盈利（ROE/EPS/PE ≤ 0）', 0), 1)
        self.assertGreaterEqual(dropped.get('ST/风险警示/退市整理', 0), 1)
        self.assertGreaterEqual(dropped.get('当日涨跌停/接近涨跌停', 0), 1)
        self.assertGreaterEqual(dropped.get('成交额不足 3000 万', 0), 1)
        self.assertGreaterEqual(dropped.get('PE 超过 150 倍', 0), 1)
        self.assertGreaterEqual(dropped.get('上市不足 120 日', 0), 1)
        codes = {x['code'] for x in self.p['picks']}
        for bad in ('600004', '600005', '600006', '600007', '600008', '600009'):
            self.assertNotIn(bad, codes)

    def test_pick_fields_and_order(self):
        picks = self.p['picks']
        totals = [x['scores']['total'] for x in picks]
        self.assertEqual(totals, sorted(totals, reverse=True))
        # 同行业最多 2 只
        counts = {}
        for x in picks:
            counts[x['industry']] = counts.get(x['industry'], 0) + 1
            self.assertLessEqual(counts[x['industry']], infer.MAX_PER_INDUSTRY)
            for key in ('code', 'name', 'industry', 'price', 'scores', 'verdict', 'reasons',
                        'risks', 'invalidate', 'industryTags', 'policyTags'):
                self.assertIn(key, x)
            sc = x['scores']
            for k in ('fund', 'ind', 'pol', 'total', 'raw', 'penalty'):
                self.assertIn(k, sc)
                self.assertTrue(0 <= sc[k] <= 100, (x['code'], k, sc[k]))
            self.assertIn(x['verdict']['k'], ('yes', 'wait', 'no'))
            self.assertTrue(x['reasons']['fund'] and x['reasons']['ind'] and x['reasons']['policy'])
            self.assertTrue(x['invalidate'])
            self.assertIsInstance(x['risks'], list)
            # 综合分公式：加权 − 风险扣分，再裁剪到 0–100
            expected = round(max(0.0, min(100.0, (40 * sc['fund'] + 35 * sc['ind'] + 25 * sc['pol']) / 100.0 - sc['penalty'])), 1)
            self.assertAlmostEqual(sc['total'], expected, places=1)
        self.assertEqual(picks[0]['code'], '600001')
        self.assertEqual(picks[0]['verdict']['k'], 'yes')
        self.assertLessEqual(counts.get('半导体', 0), 2)

    def test_direction_tags_and_scores(self):
        p0 = self.p['picks'][0]
        self.assertEqual({t['id'] for t in p0['industryTags']}, {'ai_infra', 'semi_selfrel'})
        self.assertEqual({t['id'] for t in p0['policyTags']}, {'pol_ai_plus', 'pol_tech_self'})
        # 造纸：不在任何产业/政策方向 → 产业分封顶、政策分 0
        ist, _ = infer._industry_stats([
            {'ind': '造纸', 'price': 12, 'amt': 4e8, 'pct': 0.8, 'net': 1e7, 'd20': 4, 'd60': 8,
             'pe': 15, 'roe_ann': 18, 'growth': 25},
            {'ind': '造纸', 'price': 11, 'amt': 3e8, 'pct': 0.4, 'net': 5e6, 'd20': 3, 'd60': 6,
             'pe': 16, 'roe_ann': 14, 'growth': 20},
            {'ind': '造纸', 'price': 10, 'amt': 2e8, 'pct': 0.1, 'net': 1e6, 'd20': 2, 'd60': 4,
             'pe': 18, 'roe_ann': 12, 'growth': 15},
            {'ind': '造纸', 'price': 9, 'amt': 1e8, 'pct': -0.2, 'net': -1e6, 'd20': 1, 'd60': 2,
             'pe': 20, 'roe_ann': 10, 'growth': 10},
        ])
        paper = {'code': '002001', 'name': '纸一', 'ind': '造纸', 'price': 12, 'pct': 0.8, 'amt': 4e8,
                 'cap': 4e10, 'pe': 15, 'pb': 1.2, 'roe': 14, 'roe_ann': 18.7, 'growth': 25,
                 'rev_yoy': 12, 'gross': 28, 'eps': 0.8, 'cf_ps': 1.0, 'd20': 4, 'd60': 8,
                 'ytd': 20, 'net': 1e7, 'turn': 3.0, 'period': '2026-09-30'}
        ind = infer._ind_score(paper, ist, kb.INDUSTRY_TRENDS, {})
        self.assertEqual(ind['directions'], [])
        self.assertLessEqual(ind['score'], 36)
        pol = infer._pol_score(paper, ist, kb.POLICY_TRENDS)
        self.assertEqual(pol['policies'], [])
        self.assertEqual(pol['score'], 0)
        # 食品加工：只命中政策 pol_expand_demand，不命中产业方向
        food = dict(paper, ind='食品加工', code='603001', name='食一')
        f_ind = infer._ind_score(food, ist, kb.INDUSTRY_TRENDS, {})
        self.assertEqual(f_ind['directions'], [])
        self.assertLessEqual(f_ind['score'], 36)
        f_pol = infer._pol_score(food, ist, kb.POLICY_TRENDS)
        self.assertEqual({x['id'] for x in f_pol['policies']}, {'pol_expand_demand'})
        self.assertGreater(f_pol['score'], 40)

    def test_score_rules_and_verdict(self):
        base = dict(code='600001', name='A', ind='半导体', price=20, amt=5e8, cap=2e10, pe=20, pb=2,
                    roe=12, roe_ann=16, growth=20, rev_yoy=10, gross=30, eps=1.0, cf_ps=1.0,
                    d20=3, d60=10, ytd=10, net=1e7, turn=3.0)
        st = {n: {} for n in ('半导体',)}
        ist = {'半导体': {'peMed': 30, 'heat': 60, 'avg20': 5, 'breadth': 60}}
        f_base = infer._fund_score(dict(base), ist)['score']
        f_grow = infer._fund_score(dict(base, growth=80, rev_yoy=40), ist)['score']
        self.assertGreater(f_grow, f_base)
        f_neg = infer._fund_score(dict(base, growth=-25, rev_yoy=-15), ist)['score']
        self.assertLess(f_neg, f_base)
        f_pe = infer._fund_score(dict(base, pe=90), ist)['score']
        self.assertLess(f_pe, f_base)
        # 增利不增收应有扣分：仅增长相同、营收转负
        f_mix = infer._fund_score(dict(base, growth=20, rev_yoy=-10), ist)['score']
        self.assertLess(f_mix, f_base)
        # 风险扣分
        self.assertGreaterEqual(infer._risk_penalty(dict(base, d60=120), None), 5)
        self.assertLessEqual(infer._risk_penalty(dict(base, d60=200, ytd=300, pe=200, turn=40), 3.0), 8)
        self.assertEqual(infer._risk_penalty(dict(base, d60=5, ytd=10, pe=20, turn=2), None), 0)
        # 判定阈值
        self.assertEqual(infer._verdict(80, 60)['k'], 'yes')
        self.assertEqual(infer._verdict(80, 50)['k'], 'wait')
        self.assertEqual(infer._verdict(70, 90)['k'], 'wait')
        self.assertEqual(infer._verdict(60, 90)['k'], 'no')

    def test_profiles_and_weights(self):
        pv = infer.compute(self.rows, self.funds, '2026-12-18', 'value')
        pg = infer.compute(self.rows, self.funds, '2026-12-18', 'growth')
        pp = infer.compute(self.rows, self.funds, '2026-12-18', 'policy')
        self.assertEqual(pv['weights'], {'fund': 55, 'ind': 25, 'pol': 20})
        self.assertEqual(pg['weights'], {'fund': 25, 'ind': 45, 'pol': 30})
        self.assertEqual(pp['weights'], {'fund': 25, 'ind': 25, 'pol': 50})
        # 同一只票，不同画像下综合分按公式变化
        def score_of(payload, code):
            return next(x['scores'] for x in payload['picks'] if x['code'] == code)
        v = score_of(pv, '600001')
        exp = round((55 * v['fund'] + 25 * v['ind'] + 20 * v['pol']) / 100.0 - v['penalty'], 1)
        self.assertAlmostEqual(v['total'], exp, places=1)
        # 未知画像回退均衡
        px = infer.compute(self.rows, self.funds, '2026-12-18', 'unknown')
        self.assertEqual(px['profile']['key'], 'balanced')

    def test_fallback_without_extended_fields(self):
        """扩展字段缺失时仍可推断：EPS 用 现价÷PE 兜底，营收/现金流记缺失而非编造"""
        funds = {k: {'listed': v['listed'], 'roe': v['roe'], 'growth': v['growth'],
                     'bps': v['bps'], 'industry': v['industry'], 'period': v['period']}
                 for k, v in self.funds.items()}
        p = infer.compute(self.rows, funds, '2026-12-18', 'balanced')
        self.assertEqual(p['meta']['eligible'], 15)
        top = p['picks'][0]
        self.assertIn('营收 —', top['reasons']['fund'])
        self.assertIsNone(top['cashRatio'])
        self.assertTrue(p['picks'])

    def test_industry_stats_and_directions(self):
        p = self.p
        d = next(x for x in p['directions']['industry'] if x['id'] == 'ai_infra')
        self.assertTrue(d['top'])
        self.assertTrue(0 <= d['stats']['heat'] <= 100)
        self.assertGreaterEqual(d['matched'], 2)  # 600001/600002/600003 中至少 2 只入池
        self.assertTrue(d['thesis'] and d['drivers'] and d['risks'] and d['invalidate'])
        names = [x['name'] for x in p['industries']]
        self.assertIn('半导体', names)
        self.assertIn('造纸', names)


class TestPermissionMigration(unittest.TestCase):
    def test_fresh_db_grants_infer(self):
        c = sqlite3.connect(':memory:')
        c.row_factory = sqlite3.Row
        auth.init_schema(c)
        admin = {r[0] for r in c.execute("SELECT perm_code FROM role_permissions WHERE role_code='admin'")}
        member = {r[0] for r in c.execute("SELECT perm_code FROM role_permissions WHERE role_code='member'")}
        self.assertIn('view.infer', admin)
        self.assertIn('view.infer', member)
        self.assertNotIn('view.admin', member)
        self.assertNotIn('api.admin.users', member)
        c.close()

    def test_old_db_upgrade_and_revoke(self):
        c = sqlite3.connect(':memory:')
        c.row_factory = sqlite3.Row
        auth.init_schema(c)
        # 模拟老库：没有 view.infer 权限点，也没有授权
        c.execute("DELETE FROM role_permissions WHERE perm_code='view.infer'")
        c.execute("DELETE FROM permissions WHERE code='view.infer'")
        c.commit()
        auth.init_schema(c)
        for role in ('admin', 'member'):
            got = c.execute("SELECT 1 FROM role_permissions WHERE role_code=? AND perm_code='view.infer'",
                            (role,)).fetchone()
            self.assertTrue(got, '老库升级后 %s 应自动获得 view.infer' % role)
        # 管理员收回后再次启动不应被重新授予
        c.execute("DELETE FROM role_permissions WHERE role_code='member' AND perm_code='view.infer'")
        c.commit()
        auth.init_schema(c)
        got = c.execute("SELECT 1 FROM role_permissions WHERE role_code='member' AND perm_code='view.infer'").fetchone()
        self.assertIsNone(got)
        c.close()


if __name__ == '__main__':
    unittest.main()
