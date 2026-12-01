import type {Entity,Unit,View} from '../core/store.js';
import type {Actor} from '../core/access.js';
import {member,owns,role} from '../core/access.js';
import {fail,id,integer,text,version} from '../core/input.js';
import type {Instant,Json} from '../core/input.js';
import {agreementParties} from '../commission/agreement.js';
import type {Lot} from '../plant/lots.js';
import {exposure,recoveryFor,stock} from './dispatch.js';
import {inScope,readScope} from './recallScope.js';
import type {Recall} from './recallScope.js';

interface Containment extends Entity {
  recall: string;
  lot: string;
  plant: string;
  confirmedAt: Instant;
  units: number;
  manifest: string;
  operator: string;
}

function affected(view: View, recall: Recall) {
  return view.all<Lot>('lot').filter(lot => inScope(recall,lot));
}

export function raiseRecall(tx: Unit, body: Json): Recall {
  role(tx.actor,'brand');
  const draft: Recall = {
    id: id(body,'recall'), revision: 1, brand: tx.actor.org, scope: readScope(body.scope),
    reason: text(body,'reason',300), raisedAt: tx.at, raisedBy: tx.actor.id, status:'active',
  };
  const rows = affected(tx,draft);
  if (!rows.length) {
    fail('empty_recall','选择的范围内没有本企业批次',422);
  }
  const item=tx.insert<Recall>('recall',draft);
  tx.audit({kind:'recall.raised',subject:item.id,orgs:[item.brand,...rows.map(lot=>lot.plant)],
    detail:{scope:item.scope,initialLotIds:rows.map(lot=>lot.id)}});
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

function lotProgress(view:View,recall:Recall,lot:Lot) {
  const expected=factoryUnits(view,lot);
  const containment=view.all<Containment>('containment')
    .filter(row=>row.recall===recall.id&&row.lot===lot.id)
    .filter(row=>row.units===expected);
  const destinations=exposure(view,lot.id).map(row=>{
    const entries=recoveryFor(view,row.dispatch,lot.id);
    const resolved=entries.reduce((sum,item)=>sum+item.units,0);
    return {...row,resolved,outstanding:row.sent-resolved,receiptIds:entries.map(item=>item.id)};
  });
  return {
    lot:lot.id,plant:lot.plant,expectedAtPlant:expected,containment,
    destinations,accountedFor:containment.length>0&&destinations.every(row=>row.outstanding===0),
  };
}

export function closeRecall(tx:Unit,body:Json):Recall {
  const item=tx.require<Recall>('recall',id(body,'recall'));
  owns(tx.actor,item.brand,'brand');
  tx.assertVersion(item,version(body));
  if(item.status!=='active'){
    fail('recall_closed','已经结案的召回不能重复结案');
  }
  const rows=affected(tx,item);
  const unresolved=rows.map(lot=>lotProgress(tx,item,lot)).filter(row=>!row.accountedFor);
  if(unresolved.length){
    fail('recall_open_items','仍有未确认的库存或发货行：'+unresolved.map(row=>row.lot).join('、'));
  }
  const closed={by:tx.actor.id,at:tx.at,document:id(body,'document')};
  const finalLotIds=rows.map(row=>row.id);
  const next=tx.change('recall',item,{status:'closed',finalLotIds,closed});
  tx.audit({kind:'recall.closed',subject:item.id,orgs:[item.brand,...rows.map(row=>row.plant)],
    detail:{...closed,lotIds:finalLotIds}});
  return next;
}

export function recallView(view:View,actor:Actor,recallId:string) {
  role(actor,'brand','warehouse','plant');
  const item=view.require<Recall>('recall',recallId);
  const rows=affected(view,item);
  if(actor.role==='brand') {
    member(actor,item.brand);
    return {recall:item,progress:rows.map(row=>lotProgress(view,item,row))};
  }
  const local=rows.filter(row=>row.plant===actor.org);
  if(!local.length) {
    fail('not_found','记录不存在',404);
  }
  const {id,reason,raisedAt,status}=item;
  return {recall:{id,reason,raisedAt,status},progress:local.map(row=>lotProgress(view,item,row))};
}

export function recallQueue(view:View,actor:Actor) {
  role(actor,'brand','warehouse','plant');
  return view.all<Recall>('recall').flatMap(item=>{
    if(item.status!=='active') {
      return [];
    }
    const rows=affected(view,item).filter(row=>actor.role==='brand'?row.brand===actor.org:row.plant===actor.org);
    if(!rows.length) {
      return [];
    }
    const pending=rows.map(row=>lotProgress(view,item,row)).filter(row=>!row.accountedFor);
    return [{id:item.id,raisedAt:item.raisedAt,reason:item.reason,lots:rows.length,unresolved:pending.length}];
  }).sort((a,b)=>a.raisedAt.localeCompare(b.raisedAt)||a.id.localeCompare(b.id));
}
