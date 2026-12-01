import type {Entity, Unit, View} from '../core/store.js';
import {member, owns, role} from '../core/access.js';
import type {Actor} from '../core/access.js';
import {boundedTime, choice, fail, id, instant, text, version} from '../core/input.js';
import type {Instant, Json} from '../core/input.js';
import {agreementParties} from '../commission/agreement.js';
import type {Lot} from './lots.js';

type Category = 'material' | 'measurement' | 'package' | 'storage';

interface Remedy {
  summary: string;
  document: string;
  performedAt: Instant;
  recordedAt: Instant;
  operator: string;
}

interface Decision {
  verdict: 'accept' | 'return';
  note: string;
  remedyDocument: string;
  reviewer: string;
  at: Instant;
}

export interface Deviation extends Entity {
  lot: string;
  plant: string;
  brand: string;
  category: Category;
  observedAt: Instant;
  recordedAt: Instant;
  reportedBy: string;
  observation: string;
  state: 'open' | 'under-review' | 'corrected';
  remedy?: Remedy;
  decision?: Decision;
  reviewed: Array<{remedy: Remedy; decision: Decision}>;
}

export function reportDeviation(tx: Unit, input: Json): Deviation {
  const lot = tx.require<Lot>('lot', id(input, 'lot'));
  owns(tx.actor, lot.plant, 'plant', 'lab');
  tx.assertVersion(lot, version(input));
  if (lot.disposition !== 'open') {
    fail('lot_closed', '只有尚未放行或拒绝的批次可报告生产偏差');
  }
  const observedAt = instant(input.observedAt);
  boundedTime(observedAt, lot.producedAt, tx.at);
  const item = tx.insert<Deviation>('deviation', {
    id: id(input, 'deviation'), revision: 1, lot: lot.id, brand: lot.brand, plant: lot.plant,
    category: choice(input, 'category', ['material', 'measurement', 'package', 'storage']),
    observedAt, recordedAt: tx.at, reportedBy: tx.actor.id, observation: text(input, 'observation', 500),
    state: 'open', reviewed: [],
  });
  tx.change('lot', lot, {});
  tx.audit({kind: 'deviation.reported', subject: lot.id, orgs: agreementParties(lot),
    detail: {id: item.id, category: item.category, observedAt}});
  return item;
}

function activeLot(tx: Unit, item: Deviation): Lot {
  const lot = tx.require<Lot>('lot', item.lot);
  if (lot.disposition !== 'open') {
    fail('lot_closed', '该生产批次已结束办理');
  }
  return lot;
}

export function submitRemedy(tx: Unit, input: Json): Deviation {
  const item = tx.require<Deviation>('deviation', id(input, 'deviation'));
  owns(tx.actor, item.plant, 'plant');
  tx.assertVersion(item, version(input));
  const lot = activeLot(tx, item);
  if (item.state !== 'open') {
    fail('deviation_state', '当前偏差不可提交整改结果');
  }
  const performedAt = instant(input.performedAt);
  const previous = item.reviewed.at(-1);
  boundedTime(performedAt, previous?.decision.at ?? item.observedAt, tx.at);
  const document = id(input, 'document');
  if (item.reviewed.some(row => row.remedy.document === document)) {
    fail('remedy_document_used', '退回的整改资料应使用新的记录编号');
  }
  const remedy = {summary: text(input, 'summary', 500), document, performedAt,
    recordedAt: tx.at, operator: tx.actor.id};
  const next = tx.change('deviation', item, {state: 'under-review', remedy});
  tx.change('lot', lot, {});
  tx.audit({kind: 'deviation.remedy-submitted', subject: lot.id, orgs: agreementParties(lot),
    detail: {id: item.id, document, performedAt}});
  return next;
}

export function reviewRemedy(tx: Unit, input: Json): Deviation {
  const item = tx.require<Deviation>('deviation', id(input, 'deviation'));
  owns(tx.actor, item.brand, 'brand');
  tx.assertVersion(item, version(input));
  const lot = activeLot(tx, item);
  if (item.state !== 'under-review' || !item.remedy || item.remedy.document !== id(input, 'document')) {
    fail('deviation_state', '审核意见必须指向当前待审核的整改材料');
  }
  const verdict = choice(input, 'verdict', ['accept', 'return']);
  const decision = {verdict, note: text(input, 'note', 400), remedyDocument: item.remedy.document,
    reviewer: tx.actor.id, at: tx.at};
  const next = tx.change('deviation', item, {
    state: verdict === 'accept' ? 'corrected' : 'open',
    remedy: verdict === 'accept' ? item.remedy : undefined,
    decision, reviewed: [...item.reviewed, {remedy: item.remedy, decision}],
  });
  tx.change('lot', lot, {});
  tx.audit({kind: 'deviation.reviewed', subject: lot.id, orgs: agreementParties(lot),
    detail: {id: item.id, ...decision}});
  return next;
}

export function lotDeviations(view: View, lotId: string): Deviation[] {
  return view.all<Deviation>('deviation').filter(item => item.lot === lotId)
    .sort((left, right) => left.observedAt.localeCompare(right.observedAt) || left.id.localeCompare(right.id));
}

export function latestRemedy(view: View, lotId: string): Instant | undefined {
  const rows = lotDeviations(view, lotId);
  if (rows.some(deviation => deviation.state !== 'corrected')) {
    fail('unresolved_deviation', '批次仍有尚未审核通过的生产偏差');
  }
  return rows.flatMap(deviation => deviation.remedy ? [deviation.remedy.performedAt] : [])
    .sort().at(-1);
}

export function deviationDesk(view: View, actor: Actor) {
  role(actor, 'brand', 'plant', 'lab');
  const side = actor.role === 'brand' ? 'brand' : 'plant';
  return view.all<Deviation>('deviation').filter(item =>
    item[side] === actor.org && item.state !== 'corrected' &&
    view.require<Lot>('lot', item.lot).disposition === 'open',
  ).map(item => ({deviation: item, next: item.state === 'open' ? 'submit-remedy' : 'review-remedy'}))
    .sort((a, b) => a.deviation.observedAt.localeCompare(b.deviation.observedAt));
}

export function deviationView(view: View, actor: Actor, key: string) {
  const item = view.require<Deviation>('deviation', key);
  member(actor, ...agreementParties(item));
  return item;
}
