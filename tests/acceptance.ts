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
  const publicLot=await h.get<{advice:string;label:{lines:string[]}}>('/trace/lot/'+lot.id);
  assert.equal(publicLot.advice,'停止销售并联系委托方');
  assert.equal(publicLot.label.lines.length,2);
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
  assert.deepEqual(await h.get('/trace/lot/'+lot.id),publicLot);
  assert.deepEqual(await h.command('warehouse','dispatch',loadBody(lot,30),'dispatch-first'),dispatch);
  const status=await h.get<{recall:{status:string};progress:{accountedFor:boolean}[]}>('/desk/recall/C1','brand');
  assert.equal(status.recall.status,'closed');
  assert.equal(status.progress[0]?.accountedFor,true);
  console.log(JSON.stringify({
    lot:lot.id,received:signed.arrival?.lines[0]?.received,
    checks:['签署委托并双签标签','检验放行及门店签收','按实物结清召回','重启后凭证和追溯一致'],
  }));
} finally {
  await h.dispose();
}
