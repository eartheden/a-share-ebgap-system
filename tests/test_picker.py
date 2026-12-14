"""真实服务同一套解析、存档和到期验证逻辑。行情与日期使用固定样本。"""
from concurrent.futures import ThreadPoolExecutor
from datetime import date, datetime
import json
import os
import tempfile
import unittest
from unittest.mock import patch

import ai_core
import evaluation
import market
import picker_data
import store


class Inputs(unittest.TestCase):
    def test_flow(self):
        row = market._rank_to_em(dict(code='sz000001', zllr_d5='110', zllc_d5='80', zljlr='12'))
        self.assertEqual(row['priorNet'], 180000)
        self.assertIsNone(row['f24'])
        self.assertIsNone(market._rank_to_em({})['f62'])
        self.assertIsNone(market._rank_to_em({'zljlr': 12})['priorNet'])

    def test_incomplete_snapshot_not_cached(self):
        with patch.object(market, '_tencent_cache', {}), patch.object(
                market, '_tencent_rank_page', return_value=([{'code':'600001', 'zxj':5}], 2)):
            with self.assertRaises(ValueError):
                market.tencent_snapshot()
            self.assertFalse(market._tencent_cache)

    def test_notice_and_revision(self):
        listing = dict(SECURITY_CODE='600001', SECUCODE='600001.SH', LISTING_DATE='2000-01-01')
        report = dict(listing, REPORTDATE='2026-09-30', NOTICE_DATE='2026-10-12',
                      UPDATE_DATE=None, WEIGHTAVG_ROE=8, SJLTZ=0, BPS=2, BOARD_NAME='样本')
        def merged(**changes):
            return picker_data._merge([dict(report, **changes)], [listing], date(2026,12,14))['600001']
        self.assertEqual(merged()['growth'], 0)
        self.assertNotIn('roe', merged(NOTICE_DATE='2026-12-14'))
        self.assertNotIn('roe', merged(UPDATE_DATE='2026-12-15'))
        self.assertNotIn('roe', merged(REPORTDATE='2026-03-31'))

    def test_ai_prompt(self):
        text = ai_core.build_user_prompt({'picks':[{'roe':0, 'npYoY':None, 'pe':None}]})
        self.assertIn('净利同比 —', text)
        self.assertIn('ROE +0.0%', text)
        self.assertIn('PE —', text)

    def test_missing_flow_is_not_outflow(self):
        quote = dict(f3=10, f12='600001',f14='样本')
        with patch.object(market,'tencent_snapshot',return_value=([quote],1)), \
             patch.object(market,'_limitup_cache',{}):
            snap = market._compute_limitup_snapshot(1)
        self.assertIsNone(snap['list'][0]['inflow'])
        self.assertFalse(snap['inflowTop'])
        self.assertEqual(market.dragon_score({'inflow':0},1,0),market.dragon_score({},1,0))

    def test_dragon_no_bonus_for_missing(self):
        self.assertEqual(market.dragon_score({}, 1, 0), 43)
        self.assertGreater(market.dragon_score({}, 1, 3), 43)


class Archive(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        db = patch.object(store, 'DB', os.path.join(tmp.name,'test.db'))
        db.start()
        self.addCleanup(db.stop)
        store.db_init()

    def test_first_signal_preserved(self):
        def write(price, user):
            store.advice_upsert(dict(date='2026-12-01', version='4.0', settings={'minScore': 60 + price},
                                     picks=[dict(code='600001', hz='S', price=price)]), user)
        write(10,1)
        write(11,2)
        store.db_init()
        write(12,1)
        row = store.advice_get(user_id=1)[0]
        self.assertEqual(row['initial']['picks'][0]['price'],10)
        self.assertEqual(row['picks'][0]['price'],12)
        self.assertEqual(row['initial']['settings']['minScore'],70)
        self.assertEqual(store.advice_get(user_id=2)[0]['initial']['picks'][0]['price'],11)
        with self.assertRaises(ValueError):
            write(float('inf'),1)

    def test_simultaneous_paper_orders(self):
        with ThreadPoolExecutor(max_workers=4) as ex:
            orders = list(ex.map(lambda _:store.paper_buy(dict(code='600001',buy_price=10),1), range(6)))
        self.assertEqual(sum(not o['duplicate'] for o in orders),1)
        self.assertEqual(len(store.paper_list(1)),1)

    def test_dragon_skips_suspension_and_weekend(self):
        fri, mon, tue = '2026-12-04', '2026-12-07', '2026-12-08'
        with store.db_conn() as c:
            c.executemany('INSERT INTO dragon_watch(date,code,ind) VALUES (?,?,?)',
                          [(fri,'600001','甲'),(mon,'600002','乙')])
            c.commit()
        bars = {fri:(10,10,10),mon:(10,10.5,10.8),tue:(10,9,10)}
        with patch('market.datetime.datetime', wraps=datetime) as cls, \
             patch.object(market,'closed_index',return_value=bars), \
             patch.object(market,'em_pool',return_value={'list':[{'ind':'甲'}]}), \
             patch.object(market,'stock_bars',side_effect=lambda code: bars if code=='600001' else {}):
            cls.now.return_value = datetime(2026,12,9,15,30)
            result = market.dragon_verify()
            self.assertFalse(market.dragon_verify()['new'])
        row = result['batch'][0]
        self.assertEqual((row['verify_date'],row['next_pct'],row['next_high_pct']),(mon,5,8))
        self.assertEqual(result['stats']['count'],1)
        self.assertEqual(result['stats']['dir_rate'],100)

    def test_dragon_full_history(self):
        pool = [dict(code=str(600001+i), price=10, board=1, ind='甲') for i in range(15)]
        with patch('market.datetime.datetime', wraps=datetime) as cls, \
             patch.object(market, 'zt_pool_backfill', return_value={}), \
             patch.object(market, 'limitup_snapshot_payload',return_value={'ok':True}), \
             patch.object(market, 'em_pool',return_value=dict(ok=True, list=pool, total=15)):
            cls.now.return_value = datetime(2026,12,14,15,30)
            snap = market.dragon_snapshot(1)
        self.assertEqual(len(snap['picks']),10)
        with store.db_conn() as conn:
            self.assertEqual(len(json.loads(conn.execute('SELECT lu_codes FROM zt_daily').fetchone()[0])),15)


class Evaluation(unittest.TestCase):
    days=['2026-12-04','2026-12-07','2026-12-08','2026-12-09','2026-12-10','2026-12-11']
    def setUp(self):
        self.index = {day:(100,101,102,98,1000) for day in self.days}
        self.stock = {day:(10,10,11,9,500) for day in self.days}
        self.stock[self.days[-1]] = (10,10.5,11,9,500)

    def test_horizon(self):
        records = [dict(date=self.days[i],initial=dict(version=v,
                    recorded_at=datetime.fromisoformat(self.days[i]).replace(tzinfo=evaluation.BEIJING).timestamp(),
                    picks=[dict(hz='S',code='600001')]))
                   for i,v in [(0,'4.0'),(1,'4.0'),(0,'3.0')]]
        with patch.object(evaluation,'advice_get',return_value=records), \
             patch.object(evaluation,'closed_index',return_value=self.index), \
             patch.object(evaluation,'stock_bars',return_value=self.stock):
            data = evaluation.evaluate(1,'S','4.0')
        self.assertEqual((data['count'],data['pending'],data['net'],data['excess']),(1,1,4.8,3.8))

    def test_unavailable_history(self):
        day = self.days[0]
        record = dict(date=day, initial=dict(version='4.0',
                      recorded_at=datetime.fromisoformat(day).replace(tzinfo=evaluation.BEIJING).timestamp(),
                      picks=[dict(hz='S', code='600001')]))
        with patch.object(evaluation, 'advice_get', return_value=[record]), \
             patch.object(evaluation, 'closed_index', side_effect=[{}, self.index]), \
             patch.object(evaluation, 'stock_bars', return_value={}):
            with self.assertRaises(ValueError):
                evaluation.evaluate(1, 'S', '4.0')
            data = evaluation.evaluate(1, 'S', '4.0')
        self.assertEqual((data['unavailable'], data['excluded'], data['count']), (1, 0, 0))
        self.assertIsNone(data['net'])

    def test_exclude_late_archive(self):
        records = [dict(date=self.days[0], initial=dict(version='4.0',
                   recorded_at=datetime(2026,12,7,tzinfo=evaluation.BEIJING).timestamp(),
                   picks=[dict(hz='S',code='600001')]))]
        with patch.object(evaluation, 'advice_get',return_value=records):
            data = evaluation.evaluate(1,'S','4.0')
        self.assertEqual((data['count'],data['excluded'],data['net']),(0,1,None))

    def test_no_fill(self):
        for key, value in [(1, (11,11,11,11,5)), (5,(9,9,9,9,5)), (1,None)]:
            bars=self.stock.copy()
            if value:
                bars[self.days[key]]=value
            else:
                del bars[self.days[key]]
            self.assertIsNone(evaluation.measure('600001',bars,self.index,self.days,0,5))

    def test_no_raw_price_substitution(self):
        with patch.object(evaluation,'_cache',{}), patch('stock_proxy._tencent_kline',
             return_value={'data':dict(klines=['2026-12-04,8,9,10,7,6'],adjusted=False)}):
            self.assertFalse(evaluation.stock_bars('600001'))
            self.assertIn(self.days[0],evaluation.daily('1.000300'))

    def test_no_intraday_close(self):
        with patch.object(evaluation,'daily',return_value=self.index):
            self.assertNotIn(self.days[-1],evaluation.closed_index(datetime(2026,12,11,14)))
            self.assertIn(self.days[-1],evaluation.closed_index(datetime(2026,12,11,16)))
