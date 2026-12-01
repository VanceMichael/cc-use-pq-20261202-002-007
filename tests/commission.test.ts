import assert from 'node:assert/strict';
import test from 'node:test';
import {bench,brandAddress,demoContact,label,labelBody,labBody,lotBody,lotTrace,packingBody,
  proposal,ready,register,release,releaseBody,signedAgreement,signInput,terms} from './harness.js';
import type {Agreement,AgreementVersion} from '../src/commission/agreement.js';
import type {Artwork} from '../src/commission/artwork.js';
import type {Lot,PackagingProof} from '../src/plant/lots.js';
import type {Inspection} from '../src/plant/clearance.js';
import type {Deviation} from '../src/plant/deviations.js';

test('委托生效依赖双方签名、品类范围和准确的版本',async t=>{
  const h=await bench();
  t.after(h.dispose);
  await register(h);
  await h.rejected('brand','propose-agreement',proposal({...terms,category:'fruit'}),409,'permit_scope');
  const proposed=await h.command<Agreement>('brand','propose-agreement',proposal());
  await h.rejected('otherPlant','sign-agreement',signInput(proposed),404,'not_found');
  await h.rejected('plant','sign-agreement',{...signInput(proposed),fingerprint:'another'},409,'proposal_mismatch');
  const confirmed=await h.command<AgreementVersion>('plant','sign-agreement',signInput(proposed),'sign-A1');
  assert.equal(confirmed.contractRevision,2);
  assert.equal(confirmed.brandSign.by,'brand');
  assert.equal(confirmed.plantSign.by,'plant');
  assert.deepEqual(await h.command('plant','sign-agreement',signInput(proposed),'sign-A1'),confirmed);
  await h.rejected('plant','sign-agreement',{...signInput(proposed),fingerprint:'another'},409,'request_conflict','sign-A1');
  assert.equal((await h.call('/desk/agreement/A1','outside')).status,404);
  const evidence=await h.get<{reporters:unknown[];contract?:unknown}>('/desk/relationship/A1.2','north');
  assert.equal(evidence.reporters.length,1);
  assert.equal(evidence.contract,undefined);
});

test('换版生效后新批次绑定新资格，已登记批次保留原口径',async t=>{
  const h=await bench();
  t.after(h.dispose);
  const seed=await ready(h);
  const oldLot=await h.command<Lot>('plant','open-lot',lotBody(h,seed));
  h.advance();
  const change=await h.command<Agreement>('brand','amend-agreement',{
    agreement:'A1',version:2,terms:{...terms,metrics:[{name:'net-mass',unit:'g',minimum:160,maximum:170}]},
    reason:'订明另一承诺范围',
  });
  assert.equal(change.state,'proposed');
  const draftLot=await h.command<Lot>('plant','open-lot',lotBody(h,seed,'L-until-signed'));
  assert.equal(draftLot.agreementVersion,seed.contract.id);
  h.advance();
  const next=await h.command<AgreementVersion>('plant','sign-agreement',signInput(change));
  await h.rejected('plant','open-lot',lotBody(h,seed,'L-stale'),409,'outdated_agreement');
  const nextLabel=await label(h,next.id,'next-label');
  const fresh=await h.command<Lot>('plant','open-lot',lotBody(h,{contract:next,artwork:nextLabel},'L-new'));
  assert.equal(fresh.agreementVersion,next.id);
  const oldInspection=await h.command<Inspection>('lab','record-inspection',labBody(h,oldLot,1,'original'));
  assert.deepEqual(oldInspection.findings,[]);
  await h.rejected('lab','record-inspection',labBody(h,fresh,1,'new'),422,'inspection_coverage');
  const capacity=await h.get<{ceiling:number;used:number}>('/desk/capacity/'+seed.contract.id,'brand');
  assert.deepEqual({ceiling:capacity.ceiling, used:capacity.used},{ceiling:300,used:120});
});

test('地方工作日各自计算，退回和再报保留前一份记录',async t=>{
  const h=await bench();
  t.after(h.dispose);
  const contract=await signedAgreement(h);
  await h.command('north','set-calendar',{
    version:0,offsetMinutes:480,holidays:['2026-02-16'],working:['2026-02-22'],
  });
  await h.command('south','set-calendar',{
    version:0,offsetMinutes:0,holidays:['2026-02-16'],
  });
  type FilingItem={key:string;dueOn:string;state:string;sentLate:boolean|null;overdue:boolean};
  const brand=await h.get<FilingItem[]>('/desk/filings','brand');
  const plant=await h.get<FilingItem[]>('/desk/filings','plant');
  assert.equal(brand[0]?.dueOn,'2026-02-27');
  assert.equal(plant[0]?.dueOn,'2026-03-02');
  assert.equal(brand[0]?.sentLate,null);
  const sentAt=h.advance(15*24*60);
  const first=await h.command<{id:string;revision:number}>('brand','file-report',{
    agreementVersion:contract.id,sentAt,document:'前一版',
  });
  const decision={filing:first.id,version:1,respondedAt:h.advance(),note:'材料尚缺签章',
    reference:'R-01',state:'returned'};
  await h.rejected('south','decide-report',decision,404,'not_found');
  await h.command('north','decide-report',decision);
  const second=await h.command<{state:string;resubmissions:{document:string}[];dueOn:string}>('brand','file-report',{
    agreementVersion:contract.id,version:2,sentAt:h.advance(),document:'补齐版',
  });
  assert.equal(second.state,'sent');
  assert.equal(second.dueOn,'2026-02-27');
  assert.equal(second.resubmissions[0]?.document,'前一版');
  await h.command('north','decide-report',{...decision,version:3,state:'accepted',responseAt:h.advance(),respondedAt:h.at()});
  const readback=await h.get<FilingItem[]>('/desk/filings','north');
  assert.equal(readback.length,1);
  assert.equal(readback[0]?.state,'accepted');
  assert.equal(readback[0]?.sentLate,true);
  assert.equal(readback[0]?.overdue,false);
  assert.equal((await h.get<FilingItem[]>('/desk/filings','plant'))[0]?.state,'missing');
});

test('旧标签不会从新地址反算，未发批次提示失效',async t=>{
  const h=await bench();
  t.after(h.dispose);
  const source=await signedAgreement(h);
  const invalid=labelBody(source.id);
  await h.rejected('brand','create-artwork',{...invalid,brand:{...invalid.brand,heading:'监制'}},422,'label_heading');
  const art=await label(h,source.id);
  const lot=await release(h,{contract:source,artwork:art});
  const before=await h.get<{label:{lines:string[]}}>('/trace/lot/'+lot.id);
  const nextAddress='北县样品路 6 号';
  await h.command('brand','update-contact',{party:'orchard',version:1,address:nextAddress,contact:demoContact});
  const detail=await h.get<Artwork & {fresh:boolean}>('/desk/artwork/'+art.id,'brand');
  assert.equal(detail.fresh,false);
  assert.ok(before.label.lines[0]?.includes(brandAddress));
  assert.deepEqual(await h.get('/trace/lot/'+lot.id),before);
  const status=await lotTrace(h);
  assert.equal(status.inventory.shippable,0);
  assert.equal(status.releaseBlock?.code,'artwork_not_approved');
  await h.rejected('plant','open-lot',lotBody(h,{contract:source,artwork:art},'L2'),409,'artwork_not_approved');
  const refreshed=await label(h,source.id,'new-label',nextAddress);
  const newLot=await h.command<Lot>('plant','open-lot',lotBody(h,{contract:source,artwork:refreshed},'L2'));
  assert.equal(newLot.artwork,'new-label');
});

test('检验、实贴数量与整改材料共同决定是否放行',async t=>{
  const h=await bench();
  t.after(h.dispose);
  const seed=await ready(h);
  const item=await h.command<Lot>('plant','open-lot',lotBody(h,seed));
  const bad=await h.command<Inspection>('lab','record-inspection',labBody(h,item,1,'too-light',149));
  assert.equal(bad.findings[0]?.reason,'below');
  await h.rejected('plant','check-packaging',{...packingBody(h,item,2),retained:11},422,'packaging_balance');
  const proof=await h.command<PackagingProof>('plant','check-packaging',packingBody(h,item,2));
  await h.rejected('brand','release-lot',releaseBody(item,3,bad,proof),409,'inspection_conflict');
  h.advance();
  const passing=await h.command<Inspection>('lab','record-inspection',labBody(h,item,3,'initial-pass'));
  const deviation=await h.command<Deviation>('plant','report-deviation',{
    lot:item.id,version:4,deviation:'dev1',category:'package',observedAt:h.at(),observation:'清点发现印件标签混放',
  });
  await h.rejected('brand','release-lot',releaseBody(item,5,passing,proof),409,'unresolved_deviation');
  const submitted=await h.command<Deviation>('plant','submit-remedy',{
    deviation:deviation.id,version:1,performedAt:h.advance(),document:'fix1',summary:'重新核对留存标签套数',
  });
  const review={deviation:deviation.id,version:submitted.revision,document:'fix1',verdict:'return',
    note:'仍需销毁凭据'};
  const returned=await h.command<Deviation>('brand','review-remedy',review);
  assert.equal(returned.reviewed[0]?.decision.verdict,'return');
  const second=await h.command<Deviation>('plant','submit-remedy',{
    deviation:deviation.id,version:3,performedAt:h.advance(),document:'fix2',summary:'补登销毁凭据',
  });
  await h.rejected('brand','review-remedy',{...review,version:second.revision},409,'deviation_state');
  await h.command('brand','review-remedy',{...review,version:second.revision,document:'fix2',verdict:'accept'});
  await h.rejected('brand','release-lot',releaseBody(item,9,passing,proof),409,'inspection_before_remedy');
  h.advance();
  const updated=await h.command<Inspection>('lab','record-inspection',labBody(h,item,9,'after-fix'));
  await h.rejected('brand','release-lot',releaseBody(item,10,updated,proof),409,'packaging_before_remedy');
  const finalProof=await h.command<PackagingProof>('plant','check-packaging',packingBody(h,item,10,'checked-again'));
  const complete=await h.command<Lot>('brand','release-lot',releaseBody(item,11,updated,finalProof));
  assert.equal(complete.release?.inspection,updated.id);
  assert.equal(complete.release?.packagingProof,finalProof.id);
  assert.equal((await lotTrace(h)).release.inspections.length,3);
});

test('晚登记的资质取消阻拦新放行并保留已有追溯',async t=>{
  const h=await bench();
  t.after(h.dispose);
  const seed=await ready(h);
  await release(h,seed);
  const open=await h.command<Lot>('plant','open-lot',lotBody(h,seed,'L2'));
  h.advance();
  const report=await h.command<Inspection>('lab','record-inspection',labBody(h,open,1,'for-l2'));
  const proof=await h.command<PackagingProof>('plant','check-packaging',packingBody(h,open,2,'for-l2'));
  await h.command('register','revoke-permit',{
    permit:'permit-plant',version:1,effectiveAt:open.producedAt,reason:'模拟资质取消',
  });
  await h.rejected('brand','release-lot',releaseBody(open,3,report,proof),409,'permit_scope');
  const flagged=await h.get<{lots:{lot:string;next:string}[]}>('/desk/compliance','brand');
  assert.deepEqual(flagged.lots.map(row=>[row.lot,row.next]),[['L1','check-retained-stock'],['L2','review-before-release']]);
  const after=await h.get<{lot:string}>('/trace/lot/L1');
  assert.equal(after.lot,'L1');
});
