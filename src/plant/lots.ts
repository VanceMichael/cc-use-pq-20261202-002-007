import type {Entity, Unit, View} from '../core/store.js';
import {member, owns, role} from '../core/access.js';
import type {Actor} from '../core/access.js';
import {boundedTime, fail, id, instant, integer, list, object, text, unique, version} from '../core/input.js';
import type {Instant, Json} from '../core/input.js';
import {agreementParties, assertTerms, currentAgreement} from '../commission/agreement.js';
import type {Agreement, AgreementVersion} from '../commission/agreement.js';
import {approvedArtwork} from '../commission/artwork.js';
import type {Artwork} from '../commission/artwork.js';

export interface SourceLot {
  supplier: string;
  supplierLot: string;
  material: string;
  quantityGrams: number;
}
export interface Lot extends Entity {
  agreementId: string;
  agreementVersion: string;
  artwork: string;
  artworkFingerprint: string;
  brand: string;
  plant: string;
  produced: number;
  producedAt: Instant;
  bookedAt: Instant;
  sources: SourceLot[];
  disposition: 'open' | 'released' | 'rejected';
  release?: {at: Instant; by: string; inspection: string; packagingProof: string};
  rejection?: {at: Instant; by: string; reason: string};
}

export interface PackagingProof extends Entity {
  lot: string;
  printRun: string;
  artworkFingerprint: string;
  printed: number;
  applied: number;
  destroyed: number;
  retained: number;
  witnessedAt: Instant;
  operator: string;
  statement: string;
}

function sourceLots(body: Json): SourceLot[] {
  return unique(list(body, 'sources', 200).map(value => {
    const row = object(value);
    return {supplier: id(row, 'supplier'), supplierLot: id(row, 'supplierLot'),
      material: id(row, 'material'), quantityGrams: integer(row, 'quantityGrams', 1, 1_000_000_000)};
  }), row => JSON.stringify([row.supplier, row.supplierLot, row.material]));
}

export function authorities(view: View, lot: Lot) {
  return {
    contract: view.require<AgreementVersion>('agreementVersion', lot.agreementVersion),
    artwork: view.require<Artwork>('artwork', lot.artwork),
  };
}

export function availableForRelease(view: View, lot: Lot, at: Instant): void {
  const {contract} = authorities(view, lot);
  assertTerms(view, contract, lot.producedAt);
  assertTerms(view, contract, at);
  approvedArtwork(view, lot.artwork, lot.agreementVersion, at);
}

export function openLot(tx: Unit, body: Json): Lot {
  role(tx.actor, 'plant');
  const agreementId = id(body, 'agreement');
  const agreement = tx.require<Agreement>('agreement', agreementId);
  member(tx.actor, agreement.plant);
  const producedAt = instant(body.producedAt);
  const contract = currentAgreement(tx, agreementId, producedAt);
  assertTerms(tx, contract, tx.at);
  boundedTime(producedAt, contract.issuedAt, tx.at);
  if (text(body, 'agreementVersion') !== contract.id) {
    fail('outdated_agreement', '批次生产时间对应另一份已签版本');
  }
  const artwork = approvedArtwork(tx, id(body, 'artwork'), contract.id, producedAt);
  const produced = integer(body, 'produced', 1, 2_000_000);
  const reserved = tx.all<Lot>('lot').filter(lot => lot.agreementVersion === contract.id)
    .reduce((sum, lot) => sum + lot.produced, 0);
  if (reserved + produced > contract.terms.maxUnits) {
    fail('agreement_capacity', '登记产量超过该委托版本的上限');
  }
  const item = tx.insert<Lot>('lot', {
    id: id(body, 'lot'), revision: 1, agreementId, agreementVersion: contract.id, artwork: artwork.id,
    artworkFingerprint: artwork.fingerprint, brand: contract.brand, plant: contract.plant,
    produced, producedAt, bookedAt: tx.at, sources: sourceLots(body), disposition: 'open',
  });
  tx.audit({kind: 'lot.opened', subject: item.id, orgs: agreementParties(item),
    detail: {producedAt, produced, contract: contract.id, artwork: artwork.id}});
  return item;
}

export function addPackagingProof(tx: Unit, body: Json): PackagingProof {
  const lot = tx.require<Lot>('lot', id(body, 'lot'));
  owns(tx.actor, lot.plant, 'plant');
  tx.assertVersion(lot, version(body));
  if (lot.disposition !== 'open') {
    fail('lot_closed', '当前批次不能补交包装清点');
  }
  const artworkFingerprint = text(body, 'artworkFingerprint');
  if (artworkFingerprint !== lot.artworkFingerprint) {
    fail('wrong_artwork', '实贴标签与已锁定标签不符');
  }
  const printed = integer(body, 'printed', 1, 3_000_000);
  const applied = integer(body, 'applied', 1, lot.produced);
  const retained = integer(body, 'retained', 0, printed);
  const destroyed = integer(body, 'destroyed', 0, printed);
  if (applied !== lot.produced || applied + retained + destroyed !== printed) {
    fail('packaging_balance', '领用、实贴、销毁、留存的标签数量不平', 422);
  }
  const witnessedAt = instant(body.witnessedAt);
  boundedTime(witnessedAt, lot.producedAt, tx.at);
  const printRun = id(body, 'printRun');
  if (tx.all<PackagingProof>('packaging').some(p => p.printRun === printRun &&
      tx.require<Lot>('lot', p.lot).plant === lot.plant)) {
    fail('print_run_used', '这次标签印制记录已经用于另一笔清点');
  }
  const proof = tx.insert<PackagingProof>('packaging', {
    id: id(body, 'proof'), revision: 1, lot: lot.id, printRun, artworkFingerprint,
    printed, applied, retained, destroyed, witnessedAt, operator: tx.actor.id,
    statement: text(body, 'statement', 400),
  });
  tx.change('lot', lot, {});
  tx.audit({kind: 'lot.packaging-checked', subject: lot.id, orgs: agreementParties(lot),
    detail: {proof: proof.id, printRun, applied, retained, destroyed}});
  return proof;
}

export function rejectLot(tx: Unit, body: Json): Lot {
  const item = tx.require<Lot>('lot', id(body, 'lot'));
  owns(tx.actor, item.brand, 'brand');
  tx.assertVersion(item, version(body));
  if (item.disposition !== 'open') {
    fail('lot_closed', '只能对未放行的批次作出拒绝决定');
  }
  const rejection = {at: tx.at, by: tx.actor.id, reason: text(body, 'reason', 300)};
  const next = tx.change('lot', item, {disposition: 'rejected', rejection});
  tx.audit({kind: 'lot.rejected', subject: item.id, orgs: agreementParties(item), detail: rejection});
  return next;
}

export function lotSources(view: View, actor: Actor, supplier: string, supplierLot: string) {
  role(actor, 'plant', 'brand');
  const lots = view.all<Lot>('lot')
    .filter(lot => agreementParties(lot).includes(actor.org) &&
      lot.sources.some(source => source.supplier === supplier && source.supplierLot === supplierLot));
  return lots.map(({id, plant, artwork, agreementVersion, produced, producedAt, disposition}) =>
    ({id, plant, artwork, agreementVersion, produced, producedAt, disposition}));
}
