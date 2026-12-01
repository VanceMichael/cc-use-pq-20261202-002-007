import type {Entity, Unit, View} from '../core/store.js';
import {owns} from '../core/access.js';
import {fail, id, integer, text, version} from '../core/input.js';
import type {Instant,Json} from '../core/input.js';
import {agreementParties} from '../commission/agreement.js';
import type {Lot} from '../plant/lots.js';

export interface StockHold extends Entity {
  lot: string;
  at: Instant;
  units: number;
  reason: string;
  placedBy: string;
  lifted?: {at: Instant; by: string; reason: string};
}

export function activeHolds(view: View, lot: string): StockHold[] {
  return view.all<StockHold>('stockHold').filter(row => row.lot === lot && !row.lifted);
}

export function holdUnits(view: View, lot: string) {
  return activeHolds(view, lot).reduce((total, hold) => total + hold.units, 0);
}

export function placeHold(tx: Unit, body: Json, available: (lot: Lot) => number): StockHold {
  const lot = tx.require<Lot>('lot', id(body, 'lot'));
  owns(tx.actor, lot.brand, 'brand');
  tx.assertVersion(lot, version(body));
  const units = integer(body, 'units', 1, lot.produced);
  if (lot.disposition !== 'released' || units > available(lot)) {
    fail('hold_exceeds_stock', '库存隔离不能超过当前未分拨、未隔离数量');
  }
  const hold = tx.insert<StockHold>('stockHold', {
    id: id(body, 'hold'), revision: 1, lot: lot.id, at: tx.at, units,
    placedBy: tx.actor.id, reason: text(body, 'reason', 300),
  });
  tx.change('lot', lot, {});
  tx.audit({kind: 'stock.held', subject: lot.id, orgs: agreementParties(lot),
    detail: {hold: hold.id, units, reason: hold.reason}});
  return hold;
}

export function liftHold(tx: Unit, body: Json): StockHold {
  const hold = tx.require<StockHold>('stockHold', id(body, 'hold'));
  const lot = tx.require<Lot>('lot', hold.lot);
  owns(tx.actor, lot.brand, 'brand');
  tx.assertVersion(hold, version(body));
  if (hold.lifted) {
    fail('hold_lifted', '该隔离已解除');
  }
  const lifted = {at: tx.at, by: tx.actor.id, reason: text(body, 'reason', 300)};
  const next = tx.change('stockHold', hold, {lifted});
  tx.change('lot', lot, {});
  tx.audit({kind: 'stock.hold-lifted', subject: lot.id, orgs: agreementParties(lot), detail: {hold: hold.id, ...lifted}});
  return next;
}
