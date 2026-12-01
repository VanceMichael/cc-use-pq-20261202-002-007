import assert from 'node:assert/strict';
import test from 'node:test';
import {bench,loadBody,lotBody,lotTrace,ready,receiptBody,receiver,release,terms} from './harness.js';
import type {Dispatch,RecoveryEntry} from '../src/market/dispatch.js';
import type {Recall} from '../src/market/recallScope.js';
import type {Lot} from '../src/plant/lots.js';

test('并发分拨只能兑现一笔，并且重开后允许复读原回执',async t=>{
  const h=await bench();
  t.after(h.dispose);
  const seed=await ready(h);
  const lot=await release(h,seed);
  await receiver(h);
  const load1=loadBody(lot,40,'D1');
  const load2=loadBody(lot,40,'D2');
  const replies=await Promise.all([
    h.post('warehouse','dispatch',load1,'send-1'),
    h.post('warehouse','dispatch',load2,'send-2'),
  ]);
  assert.deepEqual(replies.map(result=>result.status).sort(),[200,409]);
  const winner=replies[0]?.status===200?{input:load1,key:'send-1',reply:replies[0]}:
    {input:load2,key:'send-2',reply:replies[1]};
  assert.ok(winner.reply);
  const first=(await lotTrace(h)).inventory;
  assert.equal(first.allocated,40);
  assert.equal(first.shippable,20);
  await h.reboot();
  const replay=await h.command<Dispatch>('warehouse','dispatch',winner.input,winner.key);
  assert.deepEqual(replay,winner.reply.body);
  assert.equal((await lotTrace(h)).inventory.allocated,40);
  assert.equal((await h.call('/desk/dispatch/'+replay.id,'outside')).status,404);
  const same=await h.get<Dispatch>('/desk/dispatch/'+replay.id,'recipient');
  assert.equal(same.state,'in-transit');
});

test('拒收和少件分别保留，签收后不可撤单且其他接收方看不到',async t=>{
  const h=await bench();
  t.after(h.dispose);
  const lot=await release(h,await ready(h));
  await receiver(h);
  const load=await h.command<Dispatch>('warehouse','dispatch',loadBody(lot,30));
  const receipt=receiptBody(h,load,lot,22,5);
  await h.rejected('recipient','sign-dispatch',{...receipt,lines:[{lot:lot.id,received:28,refused:4}]},422,'receipt_quantity');
  await h.rejected('warehouse','sign-dispatch',receipt,404,'not_found');
  const ack=await h.command<Dispatch>('recipient','sign-dispatch',receipt);
  assert.deepEqual(ack.arrival?.lines,[{lot:'L1',received:22,refused:5,short:3}]);
  assert.equal((await lotTrace(h)).inventory.allocated,30);
  await h.rejected('warehouse','cancel-dispatch',{dispatch:load.id,version:2,reason:'撤错单'},409,'dispatch_state');
  const report=await h.get<{buckets:{received:number;refused:number;short:number}[]}>(
    '/desk/activity?from=2026-02-13T16:00:00.000Z&until=2026-02-14T16:00:00.000Z','brand',
  );
  assert.equal(report.buckets[0]?.received,22);
  assert.equal(report.buckets[0]?.refused,5);
  assert.equal(report.buckets[0]?.short,3);
});

test('隔离量不能重复占用，撤销在途分拨只返还对应库存',async t=>{
  const h=await bench();
  t.after(h.dispose);
  const lot=await release(h,await ready(h));
  await receiver(h);
  const hold=await h.command<{id:string;revision:number}>('brand','hold-stock',{
    lot:lot.id,version:lot.revision,hold:'hold1',units:20,reason:'待复查',
  });
  const held=await lotTrace(h);
  assert.deepEqual([held.inventory.held,held.inventory.shippable],[20,40]);
  await h.rejected('warehouse','dispatch',loadBody(held.lot,41),409,'stock_unavailable');
  const sent=await h.command<Dispatch>('warehouse','dispatch',loadBody(held.lot,30));
  await h.command('warehouse','cancel-dispatch',{dispatch:sent.id,version:sent.revision,reason:'车辆尚未交接'});
  assert.equal((await lotTrace(h)).inventory.shippable,40);
  await h.command('brand','lift-hold',{hold:hold.id,version:hold.revision,reason:'解除检视隔离'});
  assert.equal((await lotTrace(h)).inventory.shippable,60);
  assert.equal((await h.get<Dispatch>('/desk/dispatch/'+sent.id,'brand')).state,'cancelled');
});

test('召回覆盖已发和后登记批次，证据未齐时不能结案',async t=>{
  const h=await bench();
  t.after(h.dispose);
  const seed=await ready(h);
  const lot=await release(h,seed);
  await receiver(h);
  const sent=await h.command<Dispatch>('warehouse','dispatch',loadBody(lot,35));
  const untouched=await release(h,seed,'other','S2');
  const recall=await h.command<Recall>('brand','raise-recall',{
    recall:'C1',scope:{kind:'source',supplier:'grower',ref:'S1'},reason:'供方报告需追查该原料批次',
  });
  assert.equal(recall.status,'active');
  const late=await h.command<Lot>('plant','open-lot',lotBody(h,seed,'L2',20,'S1'));
  const publicView=await h.get<{advice:string;sources?:unknown}>('/trace/lot/'+lot.id);
  assert.equal(publicView.advice,'停止销售并联系委托方');
  assert.equal(publicView.sources,undefined);
  assert.equal((await lotTrace(h,untouched.id)).inventory.shippable,60);
  assert.equal((await lotTrace(h)).inventory.shippable,0);
  const {lines, ...docket}=loadBody((await lotTrace(h)).lot,1,'not-approved-to-send');
  await h.rejected('warehouse','dispatch',{...docket,lines},409,'stock_unavailable');
  const pending=await h.get<{progress:{lot:string;accountedFor:boolean}[]}>('/desk/recall/C1','brand');
  assert.deepEqual(pending.progress.map(row=>[row.lot,row.accountedFor]),[['L1',false],['L2',false]]);
  const close={recall:recall.id,version:recall.revision,document:'close-1'};
  await h.rejected('brand','close-recall',close,409,'recall_open_items');
  await h.command('warehouse','confirm-containment',{
    recall:recall.id,lot:lot.id,version:(await lotTrace(h)).lot.revision,containment:'C1-L1',units:25,manifest:'M1',
  });
  await h.command('warehouse','confirm-containment',{
    recall:recall.id,lot:late.id,version:late.revision,containment:'C1-L2',units:20,manifest:'M2',
  });
  const sign=await h.command<Dispatch>('recipient','sign-dispatch',receiptBody(h,sent,lot,28,5));
  const canSecure={dispatch:sent.id,lot:lot.id,version:sign.revision,location:'destination',action:'secured',
    occurredAt:h.advance(),reference:'at-destination',recovery:'first',units:28};
  await h.rejected('recipient','file-recovery',{...canSecure,units:29},409,'recovery_quantity');
  await h.command('recipient','file-recovery',canSecure);
  await h.rejected('brand','close-recall',close,409,'recall_open_items');
  const remaining={...canSecure,version:3,location:'plant',units:7,recovery:'second',reference:'at-plant'};
  const file=await h.command<RecoveryEntry>('warehouse','file-recovery',remaining,'our-return');
  await h.reboot();
  assert.deepEqual(await h.command<RecoveryEntry>('warehouse','file-recovery',remaining,'our-return'),file);
  const ended=await h.command<Recall>('brand','close-recall',close);
  assert.deepEqual(ended.finalLotIds,['L1','L2']);
  assert.equal(ended.status,'closed');
  assert.equal((await lotTrace(h)).inventory.returnedInIsolation,7);
  assert.equal((await lotTrace(h)).inventory.shippable,0);
});

test('批次容量不会因拒绝放行而退还，临界时间归属保持清楚',async t=>{
  const h=await bench();
  t.after(h.dispose);
  const seed=await ready(h);
  const lot=await h.command<Lot>('plant','open-lot',lotBody(h,seed,'large',terms.maxUnits));
  h.advance();
  const rejected=await h.command<Lot>('brand','reject-lot',{lot:lot.id,version:1,reason:'修整不合格'});
  assert.equal(rejected.disposition,'rejected');
  assert.equal((await h.call('/trace/lot/'+lot.id)).status,404);
  await h.rejected('plant','open-lot',lotBody(h,seed,'new',1),409,'agreement_capacity');
  const history=await h.get<{events:{sequence:number;kind:string}[];next:number|null}>(
    '/desk/lot-history/large?limit=1','brand',
  );
  assert.equal(history.events[0]?.kind,'lot.opened');
  assert.ok(history.next);
  const page=await h.get<typeof history>('/desk/lot-history/large?limit=1&after='+history.next,'brand');
  assert.equal(page.events[0]?.kind,'lot.rejected');
  assert.equal(page.next,null);
  const empty=await h.get<{buckets:unknown[]}>(
    '/desk/activity?from='+h.at()+'&until='+h.advance(),'plant',
  );
  assert.equal(empty.buckets.length,1);
});

test('接口限制错误内容与访问范围，失败请求未占用幂等编号',async t=>{
  const h=await bench();
  t.after(h.dispose);
  const seed=await ready(h);
  const good=lotBody(h,seed);
  assert.equal((await h.call('/desk/work')).status,401);
  assert.equal((await h.call('/commands/open-lot','plant','{')).status,400);
  assert.equal((await h.call('/commands/open-lot','plant',good,'text/plain')).status,415);
  assert.equal((await h.call('/desk/work/extra/path','plant')).status,404);
  assert.equal((await h.call('/commands/constructor','brand',good)).status,404);
  await h.rejected('otherPlant','open-lot',good,404,'not_found');
  await h.rejected('plant','open-lot',{...good,produced:0},422,'invalid_number','correctable');
  const lot=await h.command<Lot>('plant','open-lot',good,'correctable');
  assert.equal(lot.id,'L1');
  assert.equal((await h.call('/desk/lot/L1','outside')).status,404);
  assert.equal((await h.call('/desk/lot-history/L1?limit=0','brand')).status,422);
  assert.equal((await h.call('/trace/lot/L1')).status,404);
  assert.equal((await h.get<{ready:boolean}>('/health')).ready,true);
});
