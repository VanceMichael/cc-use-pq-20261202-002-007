import type {Entity,Unit,View} from '../core/store.js';
import type {Actor} from '../core/access.js';
import {member,owns,role} from '../core/access.js';
import {aliased,fail,id,instant,integer,optionalId,optionalText,text,version} from '../core/input.js';
import type {Instant,Json} from '../core/input.js';
import {agreementParties} from '../commission/agreement.js';
import type {Lot} from '../plant/lots.js';
import {exposure,recoveryFor,stock} from './dispatch.js';
import {inScope,nextScope,readScope} from './recallScope.js';
import type {Recall,Scope} from './recallScope.js';
import {canSeePhysical,physicalLedger,settleLotForRecall} from './custody.js';

interface Containment extends Entity {
  recall: string;
  lot: string;
  plant: string;
  confirmedAt: Instant;
  units: number;
  manifest: string;
  operator: string;
  voided?: {at: Instant; by: string; reason: string};
}

/** 召回通知发出时的联系记录（电话/函件/平台等），只追加、可一直回查。 */
export interface RecallContact extends Entity {
  recall: string;
  at: Instant;
  channel: string;
  target: string;
  direction: 'outbound' | 'inbound';
  content?: string;
  reference?: string;
  recordedBy: string;
}

/** 召回范围订正记录：保留原范围、新范围、订正理由与复核依据。 */
export interface RecallCorrection extends Entity {
  recall: string;
  ordinal: number;
  at: Instant;
  by: string;
  fromScope: Scope;
  toScope: Scope;
  reason: string;
  basis: string;
  evidence: string[];
}

function affected(view: View, recall: Recall) {
  return view.all<Lot>('lot').filter(lot => inScope(recall,lot));
}

export function raiseRecall(tx: Unit, body: Json): Recall {
  role(tx.actor,'brand');
  const scope = readScope(body.scope);
  const draft: Recall = {
    id: id(body,'recall'), revision: 1, brand: tx.actor.org,
    originalScope: scope, scope,
    reason: text(body,'reason',300), raisedAt: tx.at, raisedBy: tx.actor.id, status:'active',
  };
  const rows = affected(tx,draft);
  if (!rows.length) {
    fail('empty_recall','选择的范围内没有本企业批次',422);
  }
  const item=tx.insert<Recall>('recall',draft);
  tx.audit({kind:'recall.raised',subject:item.id,orgs:[item.brand,...rows.map(lot=>lot.plant)],
    detail:{scope:item.scope,originalScope:item.originalScope,initialLotIds:rows.map(lot=>lot.id)}});
  return item;
}

function factoryUnits(view: View, lot: Lot) {
  const balances=stock(view,lot);
  return balances.produced-balances.allocated;
}

export function confirmContainment(tx: Unit, body: Json): Containment {
  const recall=tx.require<Recall>('recall',id(body,'recall'));
  const lot=tx.require<Lot>('lot',id(body,'lot'));
  owns(tx.actor,lot.plant,'warehouse');
  tx.assertVersion(lot,version(body));
  if (recall.status!=='active'||!inScope(recall,lot)) {
    fail('not_in_recall','批次不在当前召回范围');
  }
  const units=integer(body,'units',0,lot.produced);
  if (units!==factoryUnits(tx,lot)) {
    fail('containment_quantity','现场清点必须核对未发出的全部批次数量');
  }
  const proof=tx.insert<Containment>('containment',{
    id:id(body,'containment'),revision:1,recall:recall.id,lot:lot.id,plant:lot.plant,
    confirmedAt:tx.at,units,manifest:id(body,'manifest'),operator:tx.actor.id,
  });
  tx.change('lot',lot,{});
  tx.audit({kind:'recall.containment-confirmed',subject:recall.id,orgs:agreementParties(lot),
    detail:{lot:lot.id,evidence:proof.id,units}});
  return proof;
}

/** 旧版厂内清点进度，保持既有字段与判定（历史测试依赖）。 */
function lotProgress(view:View,recall:Recall,lot:Lot) {
  const expected=factoryUnits(view,lot);
  const containment=view.all<Containment>('containment')
    .filter(row=>row.recall===recall.id&&row.lot===lot.id&&!row.voided)
    .filter(row=>row.units===expected);
  const destinations=exposure(view,lot.id).map(row=>{
    const entries=recoveryFor(view,row.dispatch,lot.id).filter(item=>!item.voided&&item.state!=='pending_verification');
    const resolved=entries.reduce((sum,item)=>sum+item.units,0);
    return {...row,resolved,outstanding:row.sent-resolved,receiptIds:entries.map(item=>item.id)};
  });
  return {
    lot:lot.id,plant:lot.plant,expectedAtPlant:expected,containment,
    destinations,accountedFor:containment.length>0&&destinations.every(row=>row.outstanding===0),
  };
}

/* ------------------------------------------------------------------ */
/* 联系记录                                                            */
/* ------------------------------------------------------------------ */

export function recordRecallContact(tx: Unit, body: Json): RecallContact {
  role(tx.actor,'brand');
  const b = aliased(body, {
    contact: ['contact','contactId','id','recordId'],
    recall: ['recall','recallId'],
    at: ['at','contactedAt','sentAt'],
    channel: ['channel','method','via','type'],
    target: ['target','recipient','contactParty','party','to','destination'],
    direction: ['direction','dir'],
    content: ['content','message','summary','note'],
    reference: ['reference','record','document','contactReference'],
  });
  const recall = tx.require<Recall>('recall', id(b,'recall'));
  member(tx.actor, recall.brand);
  if (body.version !== undefined) {
    tx.assertVersion(recall, version(body));
  }
  const at = b.at !== undefined ? instant(b.at) : tx.at;
  if (at < recall.raisedAt || at > tx.at) {
    fail('time_window','联系时间须在通知发出之后且不晚于当前办理时间',422);
  }
  const channel = text(b,'channel',40);
  const target = text(b,'target',120);
  const direction = optionalText(b,'direction',16) === 'inbound' ? 'inbound' : 'outbound';
  const content = optionalText(b,'content',400);
  const reference = optionalId(b,'reference');
  const existing = tx.all<RecallContact>('recall-contact').filter(row=>row.recall===recall.id).length;
  const contactId = optionalId(b,'contact') ?? `CC-${recall.id}-${existing+1}`;
  if (tx.find<RecallContact>('recall-contact', contactId)) {
    fail('already_exists','联系记录编号已登记');
  }
  const record = tx.insert<RecallContact>('recall-contact', {
    id: contactId, revision:1, recall: recall.id, at, channel, target, direction,
    ...(content ? {content} : {}), ...(reference ? {reference} : {}), recordedBy: tx.actor.id,
  });
  tx.audit({kind:'recall.contact-recorded', subject: recall.id, orgs:[recall.brand],
    detail:{contact:record.id,channel,target,direction,at,reference}});
  return record;
}

/* ------------------------------------------------------------------ */
/* 范围订正                                                            */
/* ------------------------------------------------------------------ */

export function correctRecall(tx: Unit, body: Json): Recall {
  role(tx.actor,'brand');
  const b = aliased(body, {
    recall: ['recall','recallId'],
    correction: ['correction','correctionId','id'],
    reason: ['reason','note','correctionReason','summary'],
    basis: ['basis','basisDocument','document','evidenceDocument','correctionBasis'],
  });
  const current = tx.require<Recall>('recall', id(b,'recall'));
  member(tx.actor, current.brand);
  if (body.version !== undefined) {
    tx.assertVersion(current, version(body));
  }
  if (current.status !== 'active') {
    fail('recall_closed','已经结案的召回不能订正范围');
  }
  const toScope = nextScope(current.scope, body);
  if (canonicalScope(toScope) === canonicalScope(current.scope)) {
    fail('correction_unchanged','订正后的范围与原通知一致，无需登记更正');
  }
  const reason = text(b,'reason',300);
  const basis = optionalText(b,'basis',200) ?? '';
  const evidence = readEvidenceList(body);
  const existing = tx.all<RecallCorrection>('recall-correction').filter(row=>row.recall===current.id).length;
  const correctionId = optionalId(b,'correction') ?? `K-${current.id}-${existing+1}`;
  if (tx.find<RecallCorrection>('recall-correction', correctionId)) {
    fail('already_exists','更正记录编号已登记');
  }
  const correction = tx.insert<RecallCorrection>('recall-correction', {
    id: correctionId, revision:1, recall: current.id, ordinal: existing+1, at: tx.at, by: tx.actor.id,
    fromScope: current.scope, toScope, reason, basis, evidence,
  });
  const rows = affected(tx, {...current, scope: toScope});
  const next = tx.change('recall', current, {scope: toScope});
  tx.audit({kind:'recall.scope-corrected', subject: current.id,
    orgs:[current.brand, ...rows.map(lot=>lot.plant)],
    detail:{correction:correction.id,ordinal:correction.ordinal,fromScope:current.scope,toScope,reason,basis,evidence,
      lotIds:rows.map(lot=>lot.id)}});
  return next;
}

function canonicalScope(scope: Scope): string {
  return JSON.stringify(scope, Object.keys(scope).sort());
}

function readEvidenceList(body: Json): string[] {
  const raw = body.evidence ?? body.evidenceIds ?? body.attachments ?? body.basisEvidence;
  if (raw === undefined || raw === null) {
    return [];
  }
  if (typeof raw === 'string') {
    return [raw];
  }
  if (!Array.isArray(raw)) {
    fail('invalid_list','更正依据列表无效：evidence',422);
  }
  return raw.map((entry,index)=>{
    const value = typeof entry === 'string' ? entry :
      entry && typeof entry === 'object' ? ((entry as Json).id ?? (entry as Json).reference ?? (entry as Json).document) : undefined;
    if (typeof value !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,79}$/.test(value)) {
      fail('invalid_identifier','更正依据编号无效：evidence['+index+']',422);
    }
    return value;
  });
}

/* ------------------------------------------------------------------ */
/* 结案与回查                                                          */
/* ------------------------------------------------------------------ */

export function closeRecall(tx:Unit,body:Json):Recall {
  const item=tx.require<Recall>('recall',id(body,'recall'));
  owns(tx.actor,item.brand,'brand');
  tx.assertVersion(item,version(body));
  if(item.status!=='active'){
    fail('recall_closed','已经结案的召回不能重复结案');
  }
  const rows=affected(tx,item);
  const settlements = rows.map(lot=>settleLotForRecall(tx,item,lot));
  const unresolved=settlements.filter(row=>!row.accountedFor);
  if(unresolved.length){
    fail('recall_open_items','仍有未满足的召回处置：'+
      unresolved.map(row=>`${row.lot}（${row.blockers.join('；')}）`).join('、'));
  }
  const closed={by:tx.actor.id,at:tx.at,document:id(body,'document')};
  const finalLotIds=rows.map(row=>row.id);
  const next=tx.change('recall',item,{status:'closed',finalLotIds,closed});
  tx.audit({kind:'recall.closed',subject:item.id,orgs:[item.brand,...rows.map(row=>row.plant)],
    detail:{...closed,lotIds:finalLotIds,settledUnits:settlements.reduce((n,s)=>n+s.satisfiedUnits,0)}});
  return next;
}

function recallHistory(view: View, recallId: string) {
  return {
    corrections: view.all<RecallCorrection>('recall-correction')
      .filter(row=>row.recall===recallId).sort((a,b)=>a.ordinal-b.ordinal||a.at.localeCompare(b.at)),
    contacts: view.all<RecallContact>('recall-contact')
      .filter(row=>row.recall===recallId).sort((a,b)=>a.at.localeCompare(b.at)||a.id.localeCompare(b.id)),
  };
}

function lotAccessible(view: View, actor: Actor, lot: Lot): boolean {
  if (actor.role === 'plant') {
    return lot.plant === actor.org;
  }
  return canSeePhysical(view, actor, lot);
}

function recallPayload(view: View, actor: Actor, item: Recall, rows: Lot[]) {
  const {corrections, contacts} = recallHistory(view, item.id);
  const physical = rows.map(row => physicalLedger(view, actor, row.id));
  return {
    recall: {...item, corrections, contacts},
    originalScope: item.originalScope ?? item.scope,
    corrections,
    contacts,
    progress: rows.map(row => lotProgress(view, item, row)),
    settlement: rows.map(row => settleLotForRecall(view, item, row)),
    physical,
  };
}

export function recallView(view:View,actor:Actor,recallId:string) {
  role(actor,'brand','warehouse','plant');
  const item=view.require<Recall>('recall',recallId);
  if(actor.role==='brand') {
    member(actor,item.brand);
    return recallPayload(view,actor,item,affected(view,item));
  }
  const allRows=affected(view,item);
  const local=allRows.filter(row=>lotAccessible(view,actor,row));
  if(!local.length) {
    fail('not_found','记录不存在',404);
  }
  // 门店与工厂按同一份实物记录核对两封通知的进度；范围订正与联系记录对参与方可见。
  return recallPayload(view,actor,item,local);
}

export function recallQueue(view:View,actor:Actor) {
  role(actor,'brand','warehouse','plant');
  return view.all<Recall>('recall').flatMap(item=>{
    if(item.status!=='active') {
      return [];
    }
    const rows=affected(view,item).filter(row=>actor.role==='brand'?row.brand===actor.org:lotAccessible(view,actor,row));
    if(!rows.length) {
      return [];
    }
    const settlements=rows.map(row=>settleLotForRecall(view,item,row));
    const pending=settlements.filter(row=>!row.accountedFor);
    return [{id:item.id,raisedAt:item.raisedAt,reason:item.reason,
      scope:item.scope,lots:rows.length,unresolved:pending.length,
      outstandingUnits:pending.reduce((n,row)=>n+row.outstandingUnits,0)}];
  }).sort((a,b)=>a.raisedAt.localeCompare(b.raisedAt)||a.id.localeCompare(b.id));
}

/** 单独回查某封通知的原始内容、订正链与联系记录（访问范围与 recall 详情一致）。 */
export function recallHistoryView(view: View, actor: Actor, recallId: string) {
  role(actor,'brand','warehouse','plant');
  const item=view.require<Recall>('recall',recallId);
  if(actor.role==='brand') {
    member(actor,item.brand);
  } else {
    const accessible=affected(view,item).some(row=>lotAccessible(view,actor,row));
    if(!accessible) {
      fail('not_found','记录不存在',404);
    }
  }
  return {recall:item, originalScope:item.originalScope??item.scope, ...recallHistory(view,recallId)};
}
