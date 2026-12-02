import assert from 'node:assert/strict';
import {bench,loadBody,lotTrace,ready,receiver,release,receiptBody} from './harness.js';
import type {Dispatch} from '../src/market/dispatch.js';

const h=await bench();
try {
  const seed=await ready(h);
  const lot=await release(h,seed);
  await receiver(h);
  const dispatch=await h.command<Dispatch>('warehouse','dispatch',loadBody(lot,30),'dispatch-first');
  const signed=await h.command<Dispatch>('recipient','sign-dispatch',receiptBody(h,dispatch,lot,30,0));
  assert.equal(signed.arrival?.lines[0]?.received,30);
  assert.equal((await lotTrace(h)).inventory.shippable,30);
  await h.command('brand','raise-recall',{recall:'C1',scope:{kind:'artwork',ref:seed.artwork.id},reason:'标签印件复核'});
  const publicLot=await h.get<{
    lot:string; product:string; producedAt:string; releasedAt:string;
    advice:string; label:{lines:string[]}; restricted:boolean;
    activeNotices:Array<{id:string}>;
    notices:Array<{id:string;status:string}>;
    dispositions:Array<{kind:string;id:string;units:number}>;
  }>('/trace/lot/'+lot.id);
  assert.equal(publicLot.advice,'停止销售并联系委托方');
  assert.equal(publicLot.label.lines.length,2);
  assert.equal(publicLot.restricted,true);
  assert.deepEqual(publicLot.activeNotices.map(n=>n.id),['C1']);
  assert.equal(publicLot.dispositions.length,0);
  const current=(await lotTrace(h)).lot;
  await h.command('warehouse','confirm-containment',{
    recall:'C1',lot:lot.id,version:current.revision,containment:'P1',units:30,manifest:'physical-inventory',
  });
  await h.command('recipient','file-recovery',{
    recovery:'RC1',dispatch:dispatch.id,lot:lot.id,version:2,units:30,location:'destination',
    action:'secured',occurredAt:h.at(),reference:'local-proof',
  });
  await h.command('brand','close-recall',{recall:'C1',version:1,document:'closed-proof'});
  await h.reboot();
  // 稳定的批次标签与召回提示在重启后保持一致；新增的受限状态与历史处置随结案演进。
  const after=await h.get<typeof publicLot>('/trace/lot/'+lot.id);
  for (const key of ['lot','product','producedAt','releasedAt','advice','label'] as const) {
    assert.deepEqual(after[key],publicLot[key],'公开追溯稳定字段不一致：'+key);
  }
  assert.equal(after.restricted,false,'唯一通知已结案，当前不再受限');
  assert.deepEqual(after.notices.map(n=>[n.id,n.status]),[['C1','closed']]);
  assert.ok(after.dispositions.some(d=>d.kind==='recovery'&&d.id==='RC1'&&d.units===30),
    '公开查询应保留已确认的历史处置');
  assert.deepEqual(await h.command('warehouse','dispatch',loadBody(lot,30),'dispatch-first'),dispatch);
  const status=await h.get<{recall:{status:string};progress:{accountedFor:boolean}[]}>('/desk/recall/C1','brand');
  assert.equal(status.recall.status,'closed');
  assert.equal(status.progress[0]?.accountedFor,true);
  console.log(JSON.stringify({
    lot:lot.id,received:signed.arrival?.lines[0]?.received,
    checks:['签署委托并双签标签','检验放行及门店签收','按实物结清召回','重启后凭证和追溯一致','公开查询区分当前受限与历史处置'],
  }));
} finally {
  await h.dispose();
}
