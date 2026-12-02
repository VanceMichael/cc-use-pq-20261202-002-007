import type {Entity, Unit, View} from '../core/store.js';
import type {Actor} from '../core/access.js';
import {member, owns, role} from '../core/access.js';
import {boundedTime, choice, fail, id, instant, integer, list, object, optionalText, text, unique, version} from '../core/input.js';
import type {Instant,Json} from '../core/input.js';
import {agreementParties} from '../commission/agreement.js';
import {availableForRelease} from '../plant/lots.js';
import type {Lot} from '../plant/lots.js';
import type {Receiver} from './receivers.js';
import {recallsFor} from './recallScope.js';
import {holdUnits} from './holds.js';

export interface VoidMark {
  at: Instant;
  by: string;
  reason: string;
}

export interface LoadLine {
  lot: string;
  qty: number;
}

interface ReceiptLine {
  lot: string;
  received: number;
  short: number;
  refused: number;
}

export interface Dispatch extends Entity {
  brand: string;
  plant: string;
  receiver: string;
  destination: string;
  destinationCode: string;
  sealedAt: Instant;
  docket: string;
  lines: LoadLine[];
  state: 'in-transit' | 'signed' | 'cancelled';
  arrival?: {
    signedAt: Instant;
    signedBy: string;
    code: string;
    lines: ReceiptLine[];
  };
  cancellation?: {at: Instant; reason: string};
}

export interface RecoveryEntry extends Entity {
  dispatch: string;
  lot: string;
  units: number;
  location: 'plant' | 'destination';
  action: 'secured' | 'destroyed';
  occurredAt: Instant;
  reference: string;
  reportedBy: string;
  /** 实物段/箱号；用于把处置凭据与相邻箱的隔离凭据区分开。 */
  segment?: string;
  /** 销毁先于运输签收且箱号不能明确对应时，先保管待核，不计入结案。 */
  state?: 'confirmed' | 'pending_verification';
  pendingReason?: string;
  verified?: {at: Instant; by: string; note?: string};
  /** 证据作废后记录保留，但不再参与数量加计。 */
  voided?: VoidMark;
}

export function recoveryFor(view: View, dispatch: string, lot: string) {
  return view.all<RecoveryEntry>('recovery').filter(item => item.dispatch === dispatch && item.lot === lot);
}

/** 参与召回核对的处置凭据：已确认且未作废；保管待核与已作废记录不加计。 */
export function countedRecoveryFor(view: View, dispatch: string, lot: string) {
  return recoveryFor(view, dispatch, lot).filter(item => !item.voided && item.state !== 'pending_verification');
}

export function shippingParties(item: Dispatch): string[] {
  return [item.brand, item.plant, item.destination];
}

function arrivedQuantity(line: LoadLine, dispatch: Dispatch): number {
  if (dispatch.state === 'cancelled') {
    return 0;
  }
  return dispatch.arrival?.lines.find(item => item.lot === line.lot)?.received ?? line.qty;
}

export function exposure(view: View, lotId: string) {
  return view.all<Dispatch>('dispatch').flatMap(dispatch => {
    const line = dispatch.lines.find(item => item.lot === lotId);
    return line && dispatch.state !== 'cancelled' ? [{
      dispatch: dispatch.id,
      destination: dispatch.destination,
      capacity: arrivedQuantity(line, dispatch),
      sent: line.qty,
      received: dispatch.arrival?.lines.find(item => item.lot === lotId)?.received ?? null,
      unresolved: dispatch.arrival?.lines.find(item => item.lot === lotId)?.short ?? line.qty,
    }] : [];
  });
}

export function stock(view: View, lot: Lot) {
  const rows = exposure(view, lot.id);
  const allocated = rows.reduce((sum, row) => sum + row.sent, 0);
  const returned = view.all<RecoveryEntry>('recovery').filter(row => row.lot === lot.id &&
    row.location === 'plant' && row.action === 'secured').reduce((sum, row) => sum + row.units, 0);
  const held = holdUnits(view, lot.id);
  const affected = recallsFor(view, lot).length > 0;
  const unassigned = lot.produced - allocated - held;
  return {produced: lot.produced, allocated, held, returnedInIsolation: returned,
    unassigned, affected, shippable: lot.disposition === 'released' && !affected ? unassigned : 0};
}

function sealLines(tx: Unit, body: Json, receiver: Receiver): LoadLine[] {
  return unique(list(body, 'lines', 80).map(value => {
    const row = object(value);
    const lot = tx.require<Lot>('lot', id(row, 'lot'));
    const qty = integer(row, 'qty', 1, lot.produced);
    owns(tx.actor, lot.plant, 'warehouse');
    tx.assertVersion(lot, version(row));
    if (lot.brand !== receiver.brand || lot.disposition !== 'released') {
      fail('dispatch_lot', '批次必须已放行且归本收货方对应的委托方');
    }
    availableForRelease(tx, lot, tx.at);
    if (qty > stock(tx, lot).shippable) {
      fail('stock_unavailable', '批次数量不足，或已有召回限制');
    }
    return {lot: lot.id, qty};
  }), row => row.lot);
}

export function dispatchStock(tx: Unit, body: Json): Dispatch {
  role(tx.actor, 'warehouse');
  const receiver = tx.require<Receiver>('receiver', id(body, 'receiver'));
  if (receiver.suspended || tx.actor.org === receiver.destination) {
    fail('receiver_inactive', '该接收方当前不接受新出货');
  }
  const docket = id(body, 'docket');
  if (tx.all<Dispatch>('dispatch').some(row => row.plant === tx.actor.org && row.docket === docket)) {
    fail('dispatch_docket_used', '发货单编号已使用');
  }
  const item = tx.insert<Dispatch>('dispatch', {
    id: id(body, 'dispatch'), revision: 1, brand: receiver.brand, plant: tx.actor.org,
    receiver: receiver.id, destination: receiver.destination, destinationCode: receiver.code,
    state: 'in-transit', docket, lines: sealLines(tx, body, receiver), sealedAt: tx.at,
  });
  for (const line of item.lines) {
    tx.change('lot', tx.require<Lot>('lot', line.lot), {});
    tx.audit({kind: 'distribution.dispatched', subject: line.lot, orgs: agreementParties(item),
      detail: {dispatch: item.id, docket, qty: line.qty}});
  }
  return item;
}

export function signDispatch(tx: Unit, body: Json): Dispatch {
  const item = tx.require<Dispatch>('dispatch', id(body, 'dispatch'));
  owns(tx.actor, item.destination, 'warehouse');
  tx.assertVersion(item, version(body));
  if (item.state !== 'in-transit') {
    fail('dispatch_state', '当前发货单不可签收');
  }
  const signedAt = instant(body.signedAt);
  boundedTime(signedAt, item.sealedAt, tx.at);
  const code = id(body, 'code');
  if (tx.all<Dispatch>('dispatch').some(row => row.destination === tx.actor.org && row.arrival?.code === code)) {
    fail('receipt_exists', '接收回执编号已使用');
  }
  const lines = unique(list(body, 'lines', 80).map(value => {
    const row = object(value);
    const lot = id(row, 'lot');
    const sent = item.lines.find(line => line.lot === lot);
    if (!sent) {
      fail('unknown_line', '签收行找不到对应的发货行', 422);
    }
    const received = integer(row, 'received', 0, sent.qty);
    const refused = integer(row, 'refused', 0, sent.qty);
    if (received + refused > sent.qty) {
      fail('receipt_quantity', '签收及拒收数量超过出货数', 422);
    }
    return {lot, received, refused, short: sent.qty - received - refused};
  }), row => row.lot);
  if (lines.length !== item.lines.length) {
    fail('incomplete_receipt', '签收单须逐行给出已收、拒收或未收到数量', 422);
  }
  if (lines.some(line => {
    const prior = recoveryFor(tx, item.id, line.lot);
    const atDestination = prior.filter(p => p.location === 'destination').reduce((sum, p) => sum + p.units, 0);
    const atPlant = prior.filter(p => p.location === 'plant').reduce((sum, p) => sum + p.units, 0);
    const sent = item.lines.find(item => item.lot === line.lot)!.qty;
    return line.received < atDestination || sent < line.received + atPlant;
  })) {
    fail('receipt_recovery_conflict', '签收数量和已登记的实物处置彼此冲突');
  }
  const arrival = {signedAt, signedBy: tx.actor.id, code, lines};
  const next = tx.change('dispatch', item, {state: 'signed', arrival});
  for (const line of lines) {
    tx.audit({kind: 'distribution.receipt-confirmed', subject: line.lot, orgs: agreementParties(item),
      detail: {dispatch: item.id, code, ...line}});
  }
  tx.audit({kind: 'distribution.signed', subject: item.id, orgs: shippingParties(item),
    detail: {code, signedAt, lines}});
  return next;
}

export function cancelDispatch(tx: Unit, body: Json): Dispatch {
  const current = tx.require<Dispatch>('dispatch', id(body, 'dispatch'));
  owns(tx.actor, current.plant, 'warehouse');
  tx.assertVersion(current, version(body));
  if (current.state !== 'in-transit' ||
      tx.all<RecoveryEntry>('recovery').some(entry => entry.dispatch === current.id)) {
    fail('dispatch_state', '已有实物签收或处置，不能撤销出货记录');
  }
  const cancellation = {at: tx.at, reason: text(body, 'reason', 300)};
  const next = tx.change('dispatch', current, {state: 'cancelled', cancellation});
  for (const line of current.lines) {
    tx.change('lot', tx.require<Lot>('lot', line.lot), {});
    tx.audit({kind: 'distribution.allocation-reverted', subject: line.lot, orgs: agreementParties(current),
      detail: {dispatch: current.id, units: line.qty}});
  }
  tx.audit({kind: 'distribution.cancelled', subject: current.id, orgs: shippingParties(current), detail: cancellation});
  return next;
}

export function fileRecovery(tx: Unit, body: Json): RecoveryEntry {
  role(tx.actor, 'warehouse');
  const dispatch = tx.require<Dispatch>('dispatch', id(body, 'dispatch'));
  const location = choice(body, 'location', ['plant', 'destination']);
  member(tx.actor, dispatch[location]);
  tx.assertVersion(dispatch, version(body));
  const lotId = id(body, 'lot');
  const lot = tx.require<Lot>('lot', lotId);
  const line = dispatch.lines.find(item => item.lot === lotId);
  if (!line || dispatch.state === 'cancelled' || !recallsFor(tx, lot).some(r => r.status === 'active')) {
    fail('recovery_missing_scope', '只能对召回中的有效发货行登记处置');
  }
  const prior = recoveryFor(tx, dispatch.id, lotId);
  const arrival = dispatch.arrival?.lines.find(item => item.lot === lotId);
  if (location === 'destination' && !arrival) {
    fail('receipt_required', '接收方需先确认实际签收数量');
  }
  const units = integer(body, 'units', 1, line.qty);
  const action = choice(body, 'action', ['secured', 'destroyed']);
  const segment = optionalText(body, 'segment', 80);
  const recorded = prior.reduce((sum, row) => sum + row.units, 0);
  const locationCount = prior.filter(row => row.location === location).reduce((sum, row) => sum + row.units, 0);
  const locationLimit = arrival
    ? location === 'plant' ? line.qty - arrival.received : arrival.received
    : line.qty;
  if (recorded + units > line.qty || locationCount + units > locationLimit) {
    fail('recovery_quantity', '处置数超过该记录可核对的未处置数量');
  }
  const occurredAt = instant(body.occurredAt);
  boundedTime(occurredAt, dispatch.sealedAt, tx.at);
  const reference = id(body, 'reference');
  if (tx.all<RecoveryEntry>('recovery').some(entry => entry.reference === reference &&
      tx.require<Dispatch>('dispatch', entry.dispatch)[entry.location] === tx.actor.org)) {
    fail('recovery_reference', '该处置凭证已经登记');
  }
  // 销毁确认早于运输签收录入，且上一张实物凭据（同发货行最近凭据）的箱段不能明确对应时，
  // 先保持保管待核：记录照存、编号照占，但不参与召回数量加计。
  const signedAt = dispatch.arrival?.signedAt;
  const beforeReceipt = !dispatch.arrival || (signedAt !== undefined && occurredAt < signedAt);
  const previous = prior.filter(row => !row.voided)
    .sort((a, b) => a.occurredAt.localeCompare(b.occurredAt) || a.id.localeCompare(b.id)).at(-1);
  const segmentUncertain = !segment || !previous?.segment || segment !== previous.segment;
  const pending = action === 'destroyed' && beforeReceipt && segmentUncertain;
  const entry = tx.insert<RecoveryEntry>('recovery', {
    id: id(body, 'recovery'), revision: 1, dispatch: dispatch.id, lot: lotId, units, location, action,
    occurredAt, reference, reportedBy: tx.actor.id,
    ...(segment ? {segment} : {}),
    ...(pending ? {state: 'pending_verification' as const, pendingReason: 'destruction_before_receipt'} : {state: 'confirmed' as const}),
  });
  tx.change('dispatch', dispatch, {});
  tx.audit({kind: pending ? 'distribution.recovery-pending' : 'distribution.recovered', subject: lotId,
    orgs: agreementParties(lot),
    detail: {dispatch: dispatch.id, entry: entry.id, units, location, action,
      ...(pending ? {state: 'pending_verification', reason: 'destruction_before_receipt', segment} : {})}});
  return entry;
}

export function dispatchView(view: View, actor: Actor, dispatchId: string) {
  const item = view.require<Dispatch>('dispatch', dispatchId);
  member(actor, ...shippingParties(item));
  return {
    ...item,
    disposition: item.lines.map(line => {
      const lot = view.require<Lot>('lot', line.lot);
      return {
        lot: line.lot,
        stopSale: recallsFor(view, lot).length > 0,
        recovered: recoveryFor(view, item.id, line.lot),
      };
    }),
  };
}
