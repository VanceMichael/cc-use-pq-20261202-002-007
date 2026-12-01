import type {Unit, View, Entity} from '../core/store.js';
import {canonical} from '../core/store.js';
import {digest, member, role} from '../core/access.js';
import type {Actor} from '../core/access.js';
import {boundedTime, fail, id, instant, integer, list, object, text, unique, version} from '../core/input.js';
import type {Json, Instant} from '../core/input.js';
import {requirePermit, capacity, permitCovers} from './registry.js';
import type {Party} from './registry.js';

export interface Metric {
  name: string;
  unit: string;
  minimum: number;
  maximum: number;
}
export interface Terms {
  product: string;
  category: string;
  brandPermit: string;
  plantPermit: string;
  validFrom: Instant;
  validUntil: Instant;
  maxUnits: number;
  metrics: Metric[];
}
type Signoff = {by: string; at: Instant; fingerprint: string};
export interface Agreement extends Entity {
  brand: string;
  plant: string;
  terms: Terms;
  fingerprint: string;
  state: 'proposed' | 'signed' | 'ended';
  proposedAt: Instant;
  brandSign: Signoff;
  plantSign?: Signoff;
  ended?: {at: Instant; reason: string; by: string};
}
export interface AgreementVersion extends Entity {
  agreementId: string;
  contractRevision: number;
  issuedAt: Instant;
  terms: Terms;
  fingerprint: string;
  brand: string;
  plant: string;
  brandSign: Signoff;
  plantSign: Signoff;
}

export function termsFrom(value: unknown): Terms {
  const row = object(value);
  const metrics = unique(list(row, 'metrics', 30).map(value => {
    const item = object(value);
    const minimum = integer(item, 'minimum', -1_000_000);
    const maximum = integer(item, 'maximum', minimum);
    return {name: id(item, 'name'), unit: text(item, 'unit', 30), minimum, maximum};
  }), metric => metric.name);
  const validFrom = instant(row.validFrom);
  const validUntil = instant(row.validUntil);
  if (validFrom >= validUntil) {
    fail('terms_dates', '委托起止时间无效', 422);
  }
  return {
    product: text(row, 'product', 130), category: id(row, 'category'),
    brandPermit: id(row, 'brandPermit'), plantPermit: id(row, 'plantPermit'),
    validFrom, validUntil, maxUnits: capacity(row), metrics: metrics.sort((a, b) => a.name.localeCompare(b.name)),
  };
}

export function agreementParties(value: {brand: string; plant: string}): string[] {
  return [value.brand, value.plant];
}

function validateParties(view: View, brandId: string, plantId: string) {
  const brand = view.require<Party>('party', brandId);
  const plant = view.require<Party>('party', plantId);
  if (brand.type !== 'brand' || plant.type !== 'plant') {
    fail('wrong_party_kind', '委托方和受托方必须具备对应角色', 422);
  }
  return {brand, plant};
}

export function assertTerms(view: View, value: {brand: string; plant: string; terms: Terms}, at: Instant): void {
  const {terms} = value;
  if (at < terms.validFrom || at >= terms.validUntil) {
    fail('agreement_period', '当前办理时间超出委托区间');
  }
  requirePermit(view, terms.brandPermit, value.brand, terms.category, at);
  requirePermit(view, terms.plantPermit, value.plant, terms.category, at);
}

function makeSignoff(tx: Unit, fingerprint: string): Signoff {
  return {by: tx.actor.id, at: tx.at, fingerprint};
}

export function proposeAgreement(tx: Unit, body: Json): Agreement {
  role(tx.actor, 'brand');
  const brand = tx.actor.org;
  const plant = id(body, 'plant');
  validateParties(tx, brand, plant);
  const terms = termsFrom(body.terms);
  const fingerprint = digest(canonical({brand, plant, terms}));
  const effective = tx.at > terms.validFrom ? tx.at : terms.validFrom;
  assertTerms(tx, {brand, plant, terms}, effective);
  const item = tx.insert<Agreement>('agreement', {
    id: id(body, 'agreement'), revision: 1, brand, plant, terms, fingerprint,
    proposedAt: tx.at, brandSign: makeSignoff(tx, fingerprint), state: 'proposed',
  });
  tx.audit({kind: 'agreement.proposed', subject: item.id, orgs: agreementParties(item),
    detail: {fingerprint, category: terms.category}});
  return item;
}

export function signAgreement(tx: Unit, body: Json): AgreementVersion {
  role(tx.actor, 'plant');
  const item = tx.require<Agreement>('agreement', id(body, 'agreement'));
  member(tx.actor, item.plant);
  tx.assertVersion(item, version(body));
  if (item.state !== 'proposed' || text(body, 'fingerprint') !== item.fingerprint) {
    fail('proposal_mismatch', '签署必须对应待签的委托内容');
  }
  boundedTime(item.proposedAt, item.brandSign.at, tx.at);
  assertTerms(tx, item, tx.at > item.terms.validFrom ? tx.at : item.terms.validFrom);
  const plantSign = makeSignoff(tx, item.fingerprint);
  const next = tx.change('agreement', item, {state: 'signed', plantSign});
  const snapshot = tx.insert<AgreementVersion>('agreementVersion', {
    id: item.id + '.' + next.revision, revision: 1, agreementId: item.id, contractRevision: next.revision,
    issuedAt: tx.at, terms: item.terms, fingerprint: item.fingerprint, brand: item.brand, plant: item.plant,
    brandSign: item.brandSign, plantSign,
  });
  tx.audit({kind: 'agreement.signed', subject: item.id, orgs: agreementParties(item),
    detail: {version: snapshot.id, fingerprint: snapshot.fingerprint}});
  return snapshot;
}

export function amendAgreement(tx: Unit, body: Json): Agreement {
  role(tx.actor, 'brand');
  const item = tx.require<Agreement>('agreement', id(body, 'agreement'));
  member(tx.actor, item.brand);
  tx.assertVersion(item, version(body));
  if (item.state === 'ended') {
    fail('agreement_ended', '终止后的委托不能变更');
  }
  const terms = termsFrom(body.terms);
  const fingerprint = digest(canonical({brand: item.brand, plant: item.plant, terms}));
  if (fingerprint === item.fingerprint) {
    fail('unchanged', '委托条款没有变化', 422);
  }
  assertTerms(tx, {...item, terms}, tx.at > terms.validFrom ? tx.at : terms.validFrom);
  const next = tx.change('agreement', item, {
    terms, fingerprint, proposedAt: tx.at, brandSign: makeSignoff(tx, fingerprint),
    plantSign: undefined, state: 'proposed',
  });
  tx.audit({kind: 'agreement.amended', subject: item.id, orgs: agreementParties(item),
    detail: {proposalRevision: next.revision, fingerprint, reason: text(body, 'reason', 300)}});
  return next;
}

export function endAgreement(tx: Unit, body: Json): Agreement {
  role(tx.actor, 'brand', 'plant');
  const item = tx.require<Agreement>('agreement', id(body, 'agreement'));
  member(tx.actor, tx.actor.role === 'brand' ? item.brand : item.plant);
  tx.assertVersion(item, version(body));
  if (item.state === 'ended') {
    fail('agreement_ended', '该委托已终止');
  }
  const ended = {at: tx.at, reason: text(body, 'reason', 300), by: tx.actor.id};
  const next = tx.change('agreement', item, {state: 'ended', ended});
  tx.audit({kind: 'agreement.ended', subject: item.id, orgs: agreementParties(item), detail: ended});
  return next;
}

export function signedVersions(view: View, agreementId: string): AgreementVersion[] {
  return view.all<AgreementVersion>('agreementVersion')
    .filter(value => value.agreementId === agreementId)
    .sort((left, right) => left.contractRevision - right.contractRevision);
}

export function currentAgreement(view: View, agreementId: string, at: Instant): AgreementVersion {
  const current = view.require<Agreement>('agreement', agreementId);
  if (current.state === 'ended') {
    fail('agreement_ended', '委托已经终止');
  }
  const signed = signedVersions(view, agreementId).filter(item =>
    item.issuedAt <= at && item.terms.validFrom <= at,
  ).at(-1);
  if (!signed) {
    fail('agreement_unsigned', '没有生效的双方签署版本');
  }
  assertTerms(view, signed, at);
  return signed;
}

export function agreementView(view: View, actor: Actor, agreementId: string, at: Instant) {
  const current = view.require<Agreement>('agreement', agreementId);
  member(actor, ...agreementParties(current));
  const versions = signedVersions(view, agreementId).map(item => ({
    ...item,
    qualified: permitCovers(view, item.terms.brandPermit, item.brand, item.terms.category, at) &&
      permitCovers(view, item.terms.plantPermit, item.plant, item.terms.category, at),
  }));
  return {current, versions};
}
