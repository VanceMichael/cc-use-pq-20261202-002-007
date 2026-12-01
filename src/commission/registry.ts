import type {Unit, View, Entity} from '../core/store.js';
import type {Actor} from '../core/access.js';
import {member, role} from '../core/access.js';
import {choice, fail, id, instant, integer, list, object, text, unique, version} from '../core/input.js';
import type {Instant, Json} from '../core/input.js';

export interface Party extends Entity {
  type: 'brand' | 'plant';
  name: string;
  address: string;
  contact: string;
  county: string;
  registeredAt: Instant;
}

export interface Permit extends Entity {
  owner: string;
  categories: string[];
  validFrom: Instant;
  validUntil: Instant;
  recordedAt: Instant;
  revoked?: {effectiveAt: Instant; recordedAt: Instant; reason: string};
}

export function createParty(tx: Unit, body: Json): Party {
  role(tx.actor, 'registry');
  const party = tx.insert<Party>('party', {
    id: id(body, 'party'), revision: 1, type: choice(body, 'type', ['brand', 'plant']),
    name: text(body, 'name', 140), address: text(body, 'address', 240), contact: text(body, 'contact', 100),
    county: id(body, 'county'), registeredAt: tx.at,
  });
  tx.audit({kind: 'party.registered', subject: party.id, orgs: [party.id, party.county],
    detail: {type: party.type, county: party.county}});
  return party;
}

export function reviseContact(tx: Unit, body: Json): Party {
  const old = tx.require<Party>('party', id(body, 'party'));
  role(tx.actor, old.type);
  member(tx.actor, old.id);
  tx.assertVersion(old, version(body));
  const address = text(body, 'address', 240);
  const contact = text(body, 'contact', 100);
  if (address === old.address && contact === old.contact) {
    fail('unchanged', '联系方式没有变化', 422);
  }
  const next = tx.change('party', old, {address, contact});
  tx.audit({kind: 'party.contact-revised', subject: old.id, orgs: [old.id, old.county],
    detail: {revision: next.revision, address, contact}});
  return next;
}

export function grantPermit(tx: Unit, body: Json): Permit {
  role(tx.actor, 'registry');
  const owner = tx.require<Party>('party', id(body, 'party'));
  const validFrom = instant(body.validFrom);
  const validUntil = instant(body.validUntil);
  const maximum = 5 * 366 * 86_400_000;
  if (validFrom >= validUntil || Date.parse(validUntil) - Date.parse(validFrom) > maximum) {
    fail('invalid_permit_period', '资质起止区间错误', 422);
  }
  const categories = unique(list(body, 'categories', 40).map(value => id({value}, 'value')), x => x).sort();
  const permit = tx.insert<Permit>('permit', {
    id: id(body, 'permit'), revision: 1, owner: owner.id, categories,
    validFrom, validUntil, recordedAt: tx.at,
  });
  tx.audit({kind: 'permit.granted', subject: permit.id, orgs: [owner.id, owner.county],
    detail: {owner: owner.id, validFrom, validUntil, categories}});
  return permit;
}

export function revokePermit(tx: Unit, body: Json): Permit {
  role(tx.actor, 'registry');
  const permit = tx.require<Permit>('permit', id(body, 'permit'));
  tx.assertVersion(permit, version(body));
  if (permit.revoked) {
    fail('permit_revoked', '该资质已经取消');
  }
  const effectiveAt = instant(body.effectiveAt);
  if (effectiveAt < permit.validFrom || effectiveAt >= permit.validUntil || effectiveAt > tx.at) {
    fail('bad_revocation_time', '取消时间应在资质期内且已经发生', 422);
  }
  const revoked = {effectiveAt, recordedAt: tx.at, reason: text(body, 'reason', 300)};
  const next = tx.change('permit', permit, {revoked});
  const owner = tx.require<Party>('party', permit.owner);
  tx.audit({kind: 'permit.revoked', subject: permit.id, orgs: [owner.id, owner.county],
    detail: revoked});
  return next;
}

export function permitCovers(view: View, permitId: string, owner: string, category: string, at: Instant): boolean {
  const permit = view.find<Permit>('permit', permitId);
  return Boolean(permit && permit.owner === owner && permit.categories.includes(category) &&
    permit.validFrom <= at && at < permit.validUntil &&
    (!permit.revoked || at < permit.revoked.effectiveAt));
}

export function requirePermit(view: View, permitId: string, owner: string, category: string, at: Instant): Permit {
  if (!permitCovers(view, permitId, owner, category, at)) {
    fail('permit_scope', '资质与主体、品类或生效时间不符');
  }
  return view.require<Permit>('permit', permitId);
}

export function partyDetails(view: View, actor: Actor, partyId: string) {
  const party = view.require<Party>('party', partyId);
  if (actor.role === 'regulator') {
    member(actor, party.county);
  } else if (actor.role !== 'registry') {
    member(actor, party.id);
  }
  return {party, permits: view.all<Permit>('permit').filter(permit => permit.owner === party.id)};
}

export function capacity(body: Json) {
  return integer(body, 'maxUnits', 1, 20_000_000);
}
