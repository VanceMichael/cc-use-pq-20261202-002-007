import type {View, Entity} from '../core/store.js';
import type {Instant,Json} from '../core/input.js';
import {object, choice, id} from '../core/input.js';
import type {Lot} from '../plant/lots.js';

export type Scope =
  | {kind: 'lot'; ref: string}
  | {kind: 'artwork'; ref: string}
  | {kind: 'source'; ref: string; supplier: string};

export interface Recall extends Entity {
  brand: string;
  scope: Scope;
  reason: string;
  raisedAt: Instant;
  raisedBy: string;
  status: 'active' | 'closed';
  finalLotIds?: string[];
  closed?: {by: string; at: Instant; document: string};
}

export function readScope(value: unknown): Scope {
  const scope = object(value);
  const kind = choice(scope, 'kind', ['lot', 'artwork', 'source']);
  const ref = id(scope, 'ref');
  return kind === 'source' ? {kind, ref, supplier: id(scope, 'supplier')} : {kind, ref};
}

export function inScope(item: Recall, lot: Lot): boolean {
  if (item.brand !== lot.brand) {
    return false;
  }
  if (item.status === 'closed') {
    return Boolean(item.finalLotIds?.includes(lot.id));
  }
  const scope = item.scope;
  if (scope.kind === 'artwork') {
    return scope.ref === lot.artwork;
  }
  if (scope.kind === 'lot') {
    return scope.ref === lot.id;
  }
  return lot.sources.some(source => source.supplier === scope.supplier && source.supplierLot === scope.ref);
}

export function recallsFor(view: View, lot: Lot): Recall[] {
  return view.all<Recall>('recall').filter(item => inScope(item, lot));
}
