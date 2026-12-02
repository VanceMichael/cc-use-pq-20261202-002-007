import type {View} from '../core/store.js';
import type {Actor} from '../core/access.js';
import {member,role} from '../core/access.js';
import {DeskError,fail,range} from '../core/input.js';
import type {Instant} from '../core/input.js';
import {agreementParties,assertTerms} from '../commission/agreement.js';
import type {AgreementVersion} from '../commission/agreement.js';
import {artworkFresh} from '../commission/artwork.js';
import {authorities,availableForRelease} from '../plant/lots.js';
import type {Lot} from '../plant/lots.js';
import {clearanceSummary} from '../plant/clearance.js';
import {lotDeviations} from '../plant/deviations.js';
import {dispatchView,stock} from './dispatch.js';
import type {Dispatch} from './dispatch.js';
import {activeHolds} from './holds.js';
import {activeRecallsFor,recallsFor} from './recallScope.js';
import {canSeePhysical,dispositionHistory,physicalLedger} from './custody.js';

function qualification(view:View,lot:Lot,at:Instant) {
  try {
    availableForRelease(view,lot,at);
    return null;
  } catch(error) {
    if(error instanceof DeskError) {
      return {code:error.code,message:error.message};
    }
    throw error;
  }
}

export function publicLot(view:View,lotId:string) {
  const lot=view.find<Lot>('lot',lotId);
  if(!lot?.release) {
    fail('not_found','没有可查询的放行批次',404);
  }
  const {artwork,contract}=authorities(view,lot);
  const notices=recallsFor(view,lot);
  const active=activeRecallsFor(view,lot);
  const recalled=notices.length>0;
  const dispositions=dispositionHistory(view,lot.id);
  const activeRecallBrief=active.map(item=>({id:item.id,reason:item.reason,scope:item.scope,raisedAt:item.raisedAt}));
  return {
    lot:lot.id,product:contract.terms.product,producedAt:lot.producedAt,
    releasedAt:lot.release.at,label:artwork.panel,
    advice:recalled?'停止销售并联系委托方':'可查询',
    // 007：公开查询明确当前是否仍受生效通知限制，并保留历史通知与处置凭据。
    restricted:active.length>0,
    currentlyRestricted:active.length>0,
    activeNotices:activeRecallBrief,
    activeRecalls:activeRecallBrief,
    notices:notices.map(item=>({id:item.id,status:item.status,reason:item.reason,raisedAt:item.raisedAt,
      scope:item.scope,corrected:Boolean(item.originalScope && JSON.stringify(item.originalScope)!==JSON.stringify(item.scope))})),
    dispositions,
    history:dispositions,
  };
}

export function caseDesk(view:View,actor:Actor,at:Instant) {
  role(actor,'brand','plant','lab','warehouse');
  if(actor.role==='warehouse') {
    const dispatches=view.all<Dispatch>('dispatch').filter(row=>row.destination===actor.org);
    const received=dispatches.map(row=>dispatchView(view,actor,row.id));
    const pending=received.filter(row=>row.state!=='cancelled' &&
      (row.state==='in-transit'||row.disposition.some(line=>line.stopSale)));
    const ownStock=view.all<Lot>('lot').filter(row=>row.plant===actor.org&&row.disposition==='released')
      .map(lot=>{
        const reason=qualification(view,lot,at);
        const inventory=stock(view,lot);
        return {lot:lot.id,revision:lot.revision,inventory:{...inventory,shippable:reason?0:inventory.shippable},reason};
      });
    return {pendingReceipts:pending,ownStock};
  }
  const side=actor.role==='brand'?'brand':'plant';
  return view.all<Lot>('lot').filter(lot=>lot[side]===actor.org&&lot.disposition==='open')
    .map(lot=>{
      const result=clearanceSummary(view,lot);
      const reason=qualification(view,lot,at);
      const deviations=lotDeviations(view,lot.id);
      const next=reason?'resolve-authorization':deviations.some(row=>row.state!=='corrected')?'resolve-deviation':
        result.lastResult==='failed'?'investigate-test':
        result.lastResult==='pending'?'submit-inspection':!result.packaging.length?'check-packaging':'brand-review';
      return {lot:lot.id,revision:lot.revision,producedAt:lot.producedAt,next,reason};
    }).sort((a,b)=>a.producedAt.localeCompare(b.producedAt)||a.lot.localeCompare(b.lot));
}

export function traceLot(view:View,actor:Actor,lotId:string,at:Instant) {
  role(actor,'brand','plant','lab','warehouse');
  const lot=view.require<Lot>('lot',lotId);
  if (actor.role==='warehouse') {
    if (!canSeePhysical(view,actor,lot)) {
      fail('not_found','记录不存在',404);
    }
  } else {
    member(actor,...agreementParties(lot));
  }
  const {contract,artwork}=authorities(view,lot);
  const reason=qualification(view,lot,at);
  const inventory=stock(view,lot);
  return {
    lot,
    release:clearanceSummary(view,lot),
    inventory:{...inventory,shippable:reason?0:inventory.shippable},
    releaseBlock:reason,
    currentLabelMatches:artworkFresh(view,artwork),
    contractedProduct:contract.terms.product,
    holds:activeHolds(view,lot.id),
    deviations:lotDeviations(view,lot.id),
    recalls:recallsFor(view,lot).map(item=>({id:item.id,status:item.status,reason:item.reason,
      scope:item.scope,originalScope:item.originalScope??item.scope})),
    custody:physicalLedger(view,actor,lotId),
    dispositions:dispositionHistory(view,lot.id),
  };
}

interface ActivityBucket {
  day: string;
  fabricated: number;
  released: number;
  rejected: number;
  dispatched: number;
  received: number;
  short: number;
  refused: number;
}

function dayBucket(buckets:Map<string,ActivityBucket>,when:Instant) {
  const day=when.slice(0,10);
  let bucket=buckets.get(day);
  if(!bucket){
    bucket={day,fabricated:0,released:0,rejected:0,dispatched:0,received:0,short:0,refused:0};
    buckets.set(day,bucket);
  }
  return bucket;
}

export function activity(view:View,actor:Actor,from:unknown,until:unknown) {
  role(actor,'brand','plant');
  const interval=range(from,until);
  const during=(at:Instant)=>interval.from<=at && at<interval.until;
  const buckets=new Map<string,ActivityBucket>();
  const side=actor.role==='brand'?'brand':'plant';
  for(const lot of view.all<Lot>('lot').filter(row=>row[side]===actor.org)){
    if(during(lot.producedAt)){
      dayBucket(buckets,lot.producedAt).fabricated+=lot.produced;
    }
    if(lot.release && during(lot.release.at)){
      dayBucket(buckets,lot.release.at).released+=lot.produced;
    }
    if(lot.rejection && during(lot.rejection.at)){
      dayBucket(buckets,lot.rejection.at).rejected+=lot.produced;
    }
  }
  for(const dispatch of view.all<Dispatch>('dispatch').filter(row=>row[side]===actor.org&&row.state!=='cancelled')){
    if(during(dispatch.sealedAt)){
      dayBucket(buckets,dispatch.sealedAt).dispatched+=dispatch.lines.reduce((n,l)=>n+l.qty,0);
    }
    if(dispatch.arrival && during(dispatch.arrival.signedAt)){
      const bucket=dayBucket(buckets,dispatch.arrival.signedAt);
      for(const line of dispatch.arrival.lines){
        bucket.received+=line.received;
        bucket.short+=line.short;
        bucket.refused+=line.refused;
      }
    }
  }
  return {interval,clock:'UTC',buckets:[...buckets.values()].sort((a,b)=>a.day.localeCompare(b.day))};
}

export function agreementCapacity(view:View,actor:Actor,contractId:string,at:Instant) {
  const contract=view.require<AgreementVersion>('agreementVersion',contractId);
  member(actor,...agreementParties(contract));
  const lots=view.all<Lot>('lot').filter(row=>row.agreementVersion===contractId);
  const used=lots.reduce((sum,row)=>sum+row.produced,0);
  let active=true;
  try {
    assertTerms(view,contract,at);
  } catch(error){
    if(!(error instanceof DeskError)){
      throw error;
    }
    active=false;
  }
  return {
    version:contractId,ceiling:contract.terms.maxUnits,used,unused:contract.terms.maxUnits-used,
    qualifiedNow:active,byDisposition:Object.fromEntries((['open','released','rejected'] as const)
      .map(state=>[state,lots.filter(row=>row.disposition===state).reduce((n,row)=>n+row.produced,0)])),
  };
}
