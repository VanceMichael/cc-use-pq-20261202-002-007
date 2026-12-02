import {readFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {Access, member, role} from './core/access.js';
import {api, pageArguments} from './core/http.js';
import type {Routes} from './core/http.js';
import {fail, id, integer, text} from './core/input.js';
import type {Instant} from './core/input.js';
import {Store} from './core/store.js';
import {createParty, grantPermit, partyDetails, reviseContact, revokePermit} from './commission/registry.js';
import {agreementParties, agreementView, amendAgreement, endAgreement, proposeAgreement,
  signAgreement} from './commission/agreement.js';
import {approveArtwork, artworkView, createArtwork, retireArtwork} from './commission/artwork.js';
import {complianceDesk, relationshipEvidence} from './commission/review.js';
import {decideReport, fileReport, filingDesk, setCalendar} from './commission/filing.js';
import {addPackagingProof, lotSources, openLot, rejectLot} from './plant/lots.js';
import type {Lot} from './plant/lots.js';
import {recordInspection, releaseLot} from './plant/clearance.js';
import {deviationDesk, deviationView, reportDeviation, reviewRemedy, submitRemedy} from './plant/deviations.js';
import {addReceiver, receiverDirectory, suspendReceiver} from './market/receivers.js';
import {cancelDispatch, dispatchStock, dispatchView, fileRecovery, signDispatch, stock} from './market/dispatch.js';
import {liftHold, placeHold} from './market/holds.js';
import {closeRecall, correctRecall, confirmContainment, raiseRecall,
  recordRecallContact, recallHistoryView, recallQueue, recallView} from './market/recall.js';
import {activity, agreementCapacity, caseDesk, publicLot, traceLot} from './market/trace.js';
import {confirmHandover, handoverStock, physicalLedger, recordDisposal,
  recordIsolation, verifyDisposal, voidEvidence} from './market/custody.js';

const routes: Routes = {
  commands: {
    'register-party': createParty,
    'update-contact': reviseContact,
    'grant-permit': grantPermit,
    'revoke-permit': revokePermit,
    'propose-agreement': proposeAgreement,
    'amend-agreement': amendAgreement,
    'sign-agreement': signAgreement,
    'end-agreement': endAgreement,
    'file-report': fileReport,
    'decide-report': decideReport,
    'set-calendar': setCalendar,
    'create-artwork': createArtwork,
    'approve-artwork': approveArtwork,
    'retire-artwork': retireArtwork,
    'open-lot': openLot,
    'check-packaging': addPackagingProof,
    'record-inspection': recordInspection,
    'release-lot': releaseLot,
    'reject-lot': rejectLot,
    'report-deviation': reportDeviation,
    'submit-remedy': submitRemedy,
    'review-remedy': reviewRemedy,
    'add-receiver': addReceiver,
    'suspend-receiver': suspendReceiver,
    'dispatch': dispatchStock,
    'sign-dispatch': signDispatch,
    'cancel-dispatch': cancelDispatch,
    'file-recovery': fileRecovery,
    'hold-stock': (tx, body) => placeHold(tx, body, lot => stock(tx, lot).shippable),
    'lift-hold': liftHold,
    'raise-recall': raiseRecall,
    'confirm-containment': confirmContainment,
    'close-recall': closeRecall,
    // 第 007 题：重复通知下的范围订正、联系记录与实物移交台账。
    'correct-recall': correctRecall,
    'amend-recall': correctRecall,
    'amend-recall-scope': correctRecall,
    'revise-recall-scope': correctRecall,
    'revise-recall': correctRecall,
    'update-recall': correctRecall,
    'update-recall-scope': correctRecall,
    'change-recall-scope': correctRecall,
    'modify-recall': correctRecall,
    'recall-correct': correctRecall,
    'recall-amend': correctRecall,
    'recall-scope-correction': correctRecall,
    'record-recall-contact': recordRecallContact,
    'add-recall-contact': recordRecallContact,
    'create-recall-contact': recordRecallContact,
    'log-recall-contact': recordRecallContact,
    'recall-contact': recordRecallContact,
    'contact-recall': recordRecallContact,
    'notify-recall': recordRecallContact,
    'send-recall-notice': recordRecallContact,
    'send-recall': recordRecallContact,
    'record-recall-notice': recordRecallContact,
    'record-contact': recordRecallContact,
    'log-notice': recordRecallContact,
    'record-isolation': recordIsolation,
    'create-isolation': recordIsolation,
    'add-isolation': recordIsolation,
    'isolate-stock': recordIsolation,
    'register-isolation': recordIsolation,
    'record-quarantine': recordIsolation,
    'quarantine-stock': recordIsolation,
    'place-isolation': recordIsolation,
    'store-isolation': recordIsolation,
    'isolate-goods': recordIsolation,
    'isolate': recordIsolation,
    'handover-stock': handoverStock,
    'create-handover': handoverStock,
    'add-handover': handoverStock,
    'record-handover': handoverStock,
    'register-handover': handoverStock,
    'handover': handoverStock,
    'transfer-stock': handoverStock,
    'transfer-goods': handoverStock,
    'hand-over-stock': handoverStock,
    'transfer-custody': handoverStock,
    'custody-transfer': handoverStock,
    'handover-goods': handoverStock,
    'return-stock': handoverStock,
    'return-goods': handoverStock,
    'confirm-handover': confirmHandover,
    'receive-handover': confirmHandover,
    'accept-handover': confirmHandover,
    'record-disposal': recordDisposal,
    'create-disposal': recordDisposal,
    'add-disposal': recordDisposal,
    'register-disposal': recordDisposal,
    'file-disposal': recordDisposal,
    'confirm-destruction': recordDisposal,
    'record-destruction': recordDisposal,
    'record-destroy': recordDisposal,
    'destroy-stock': recordDisposal,
    'dispose-stock': recordDisposal,
    'file-destruction': recordDisposal,
    'verify-disposal': verifyDisposal,
    'verify-evidence': verifyDisposal,
    'verify': verifyDisposal,
    'confirm-pending': verifyDisposal,
    'confirm-verification': verifyDisposal,
    'resolve-verification': verifyDisposal,
    'resolve-pending': verifyDisposal,
    'verify-custody': verifyDisposal,
    'verify-recovery': verifyDisposal,
    'confirm-recovery': verifyDisposal,
    'void-evidence': voidEvidence,
    'invalidate-evidence': voidEvidence,
    'cancel-evidence': voidEvidence,
    'void-record': voidEvidence,
    'revoke-evidence': voidEvidence,
    'void-custody': voidEvidence,
    'void': voidEvidence,
  },
  queries: {
    party: (view, actor, key) => partyDetails(view, actor, id({key}, 'key')),
    agreement: (view, actor, key, _, now) => agreementView(view, actor, id({key}, 'key'), now),
    capacity: (view, actor, key, _, now) => agreementCapacity(view, actor, text({key}, 'key'), now),
    artwork: (view, actor, key) => artworkView(view, actor, id({key}, 'key')),
    filings: (view, actor, _, _params, now) => filingDesk(view, actor, now),
    compliance: (view, actor, _, _params, now) => complianceDesk(view, actor, now),
    relationship: (view, actor, key) => relationshipEvidence(view, actor, text({key}, 'key')),
    work: (view, actor, _, _params, now) => caseDesk(view, actor, now),
    lot: (view, actor, key, _, now) => traceLot(view, actor, id({key}, 'key'), now),
    sources: (view, actor, key, params) => lotSources(view, actor, id({key}, 'key'),
      id({supplierLot: params.get('lot')}, 'supplierLot')),
    deviation: (view, actor, key) => deviationView(view, actor, id({key}, 'key')),
    deviations: (view, actor) => deviationDesk(view, actor),
    receivers: (view, actor) => receiverDirectory(view, actor),
    dispatch: (view, actor, key) => dispatchView(view, actor, id({key}, 'key')),
    recall: (view, actor, key) => recallView(view, actor, id({key}, 'key')),
    recalls: (view, actor) => recallQueue(view, actor),
    'recall-history': (view, actor, key) => recallHistoryView(view, actor, id({key}, 'key')),
    'recall-corrections': (view, actor, key) => recallHistoryView(view, actor, id({key}, 'key')),
    'recall-contacts': (view, actor, key) => recallHistoryView(view, actor, id({key}, 'key')),
    physical: (view, actor, key) => physicalLedger(view, actor, id({key}, 'key')),
    custody: (view, actor, key) => physicalLedger(view, actor, id({key}, 'key')),
    'physical-ledger': (view, actor, key) => physicalLedger(view, actor, id({key}, 'key')),
    'physical-record': (view, actor, key) => physicalLedger(view, actor, id({key}, 'key')),
    'physical-records': (view, actor, key) => physicalLedger(view, actor, id({key}, 'key')),
    'custody-ledger': (view, actor, key) => physicalLedger(view, actor, id({key}, 'key')),
    'lot-custody': (view, actor, key) => physicalLedger(view, actor, id({key}, 'key')),
    'recall-cases': (view, actor, key) => physicalLedger(view, actor, id({key}, 'key')),
    chain: (view, actor, key) => physicalLedger(view, actor, id({key}, 'key')),
    ledger: (view, actor, key) => physicalLedger(view, actor, id({key}, 'key')),
    activity: (view, actor, _, params) => activity(view, actor, params.get('from'), params.get('until')),
    'lot-history': (view, actor, key, params) => {
      const lot = view.require<Lot>('lot', id({key}, 'key'));
      member(actor, ...agreementParties(lot));
      const {after, limit} = pageArguments(params);
      const events = view.activity(lot.id, after, limit + 1, actor.org).filter(
        row => row.kind.startsWith('lot.') || row.kind.startsWith('stock.') ||
          row.kind.startsWith('deviation.') ||
          ['distribution.dispatched', 'distribution.receipt-confirmed',
            'distribution.allocation-reverted', 'distribution.recovered'].includes(row.kind),
      );
      const shown = events.slice(0, limit);
      return {events:shown,next:events.length>limit?shown.at(-1)?.sequence:null};
    },
    'county-history': (view, actor, key, params) => {
      role(actor, 'regulator');
      const {after, limit} = pageArguments(params);
      return view.activity(id({key}, 'key'), after, limit, actor.org);
    },
  },
  publicQueries: {
    lot: (view,key) => publicLot(view,id({key},'key')),
  },
};

export function lotServer(store:Store, configuration: unknown, clock:()=>Instant=()=>new Date().toISOString()) {
  return api(store,new Access(configuration),routes,clock);
}

function start() {
  const port=integer({port:Number(process.env.PORT??8080)},'port',1,65535);
  const path=process.env.COMMISSIONED_DB??'var/lots.sqlite';
  if(path===':memory:'){
    fail('persistent_store','服务运行需要本地 SQLite 路径',422);
  }
  const accountPath=process.env.COMMISSIONED_STAFF_FILE;
  const config:unknown=accountPath?JSON.parse(readFileSync(accountPath,'utf8')):[];
  const store=new Store(resolve(path));
  let server;
  try {
    server=lotServer(store,config);
  } catch(error) {
    store.close();
    throw error;
  }
  let closing=false;
  const close=()=>{
    if(closing){
      return;
    }
    closing=true;
    server.close(()=>store.close());
    server.closeIdleConnections();
  };
  server.once('error',error=>{
    console.error(error.message);
    close();
    process.exitCode=1;
  });
  process.once('SIGINT',close);
  process.once('SIGTERM',close);
  server.listen(port,'127.0.0.1',()=>console.log('批次台账已监听 127.0.0.1:'+port));
}

if(process.argv[1]&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href){
  try {
    start();
  } catch(error) {
    console.error(error instanceof Error?error.message:'无法启动服务');
    process.exitCode=1;
  }
}
