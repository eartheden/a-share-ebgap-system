const test = require('node:test');
const assert = require('node:assert/strict');
const model = require('../picker_model.js');

const date = '2026-12-14';
const quote = {
  f12:'600001', f14:'样本', f2:10, f3:1, f6:5e8, f7:3, f8:3, f10:1.6, f15:10.1, f16:9.8,
  f20:110e8, f23:1.2, f24:8, f25:5, f26:20140203, f37:18, f46:24, f62:5e7, f100:'行业甲', f115:13,
  d5:2, d20:8, priorNet:2e8
};
const weights = Object.fromEntries(Object.entries(model.horizons).map(([k,h])=>[k,h.w]));
const row = overrides => model.parseRow({...quote,...overrides},'eastmoney',null,date);
function run(rows, mode='neutral', floor=0, w=weights) {
  return model.rank(rows,date,model.industries(rows),w,mode,floor,k=>k==='S'?5:3);
}

test('缺失不等于零，净利同比为零仍可正常入选',()=>{
  for (const v of ['-',null,undefined,'',Infinity,'4%']) {
    const r=row({f46:v});
    assert.equal(r.npYoY,null);
    assert.equal(run([r]).pools.L.length,0);
    assert.equal(run([r]).pools.M.length,0);
  }
  assert.equal(run([row({f46:0})]).pools.L.length,1);
});
test('中长线净利降幅上限分别为 30% 和 15%，边界值可入池',()=>{
  for(const [k,cutoff] of [['M',-30],['L',-15]]) {
    assert.equal(run([row({f46:cutoff})]).pools[k].length,1);
    assert.equal(run([row({f46:cutoff-0.01})]).pools[k].length,0);
  }
});
test('腾讯板块不冒充行业，禁止把当天及未来公告用于推荐',()=>{
  const report={listed:20140203, period:'2026-09-30', roe:12, growth:10, industry:'行业乙', bps:5};
  for(const disclosed of [date,'2026-12-15',undefined]){
    const r=model.parseRow(quote,'tencent',{'600001':{...report,disclosed}},date);
    assert.equal(r.ind,'未分类');
    assert.equal(run([r]).pools.M.length,0);
  }
  const r=model.parseRow(quote,'tencent',{'600001':{...report,disclosed:'2026-10-25'}},date);
  assert.equal(r.pb,2);
  assert.equal(r.ind,'行业乙');
  assert.equal(run([r]).pools.L.length,1);
});
test('相同单日表现下，此前四日净流入优于净流出，过热与高波动降分',()=>{
  const score=o=>run([row(o)]).pools.S[0].hs.S;
  for(const o of [{priorNet:-2e8},{d5:30},{d20:40},{f7:10}]) assert.ok(score(o)<score({}));
});
test('并列稳定排序、同行业上限与禁止凑数',()=>{
  const rows=Array.from({length:12},(_,i)=>row({f12:String(600001+i), f100:i<8?'行业甲':'行业乙'}));
  const a=run(rows), b=run(rows.slice().reverse());
  const codes=r=>r.selection.S.picks.map(s=>s.code);
  assert.deepEqual(codes(a),codes(b));
  assert.equal(codes(a).length,4);
  assert.equal(a.selection.L.picks.length,2);
  assert.equal(run(rows,'defense').selection.S.floor,75);
  assert.equal(run(rows,'neutral',99).selection.S.picks.length,0);
  assert.equal(run(rows,'neutral',0,{...weights,S:{}}).selection.S.picks.length,0);
});
test('行业中位数、极端值、同涨幅并列',()=>{
  const rows=[10,20,30,40,50,1000,60].map(f115=>row({f115}));
  const g=model.industries(rows.concat(rows.map(x=>({...x,ind:'行业乙'})))).list;
  assert.equal(g[0].peMed,35);
  assert.equal(g[0].pctl,0.5);
  assert.equal(g[1].pctl,0.5);
});
test('上市年限按交易日，剔除停牌、风险警示、接近涨跌停和缺失关键字段',()=>{
  for (const o of [{f26:20261201},{f14:'*ST样本'},{f6:0},{f24:null},{f62:'-'},{f7:0},{f3:9.9},{f3:-9.9}])
    assert.equal(run([row(o)]).universe.length,0);
  assert.equal(run([row({f26:20260230})]).universe.length,0);
  assert.throws(()=>model.rank([], '2026-02-30'),/交易日无效/);
});
test('确认项缺失使用中性分，分数有界，各周期独立',()=>{
  const r=run([row({priorNet:null,d5:null,f46:-30})]).universe[0];
  assert.equal(r.forward.absorb,50);
  assert.equal(r.forward.head,50);
  assert.ok(r.okHz.S && !r.okHz.L);
  for(const score of [...Object.values(r.hs),...Object.values(r.scores)]) assert.ok(score>=0 && score<=100);
});
