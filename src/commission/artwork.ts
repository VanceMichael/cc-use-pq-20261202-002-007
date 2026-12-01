import type {Entity, Unit, View} from '../core/store.js';
import {canonical} from '../core/store.js';
import {digest, member, role} from '../core/access.js';
import type {Actor} from '../core/access.js';
import {fail, id, object, text, version} from '../core/input.js';
import type {Instant, Json} from '../core/input.js';
import type {Party} from './registry.js';
import {agreementParties} from './agreement.js';
import type {AgreementVersion} from './agreement.js';

interface LabelParty {
  name: string;
  address: string;
}
interface Panel {
  product: string;
  lines: [string, string];
  customerContact: string;
}

export interface Artwork extends Entity {
  agreementVersion: string;
  brand: string;
  plant: string;
  brandContactRevision: number;
  plantContactRevision: number;
  brandParty: LabelParty;
  plantParty: LabelParty;
  panel: Panel;
  fingerprint: string;
  draftedAt: Instant;
  brandSign?: {by: string; at: Instant};
  plantSign?: {by: string; at: Instant};
  retired?: {at: Instant; by: string; reason: string};
}

function partyLabel(value: Party): LabelParty {
  return {name: value.name, address: value.address};
}

function legalSide(item: Json, side: 'brand' | 'plant') {
  const value = object(item[side]);
  const heading = text(value, 'heading', 20);
  const allowed = side === 'brand' ? ['委托方', '委托单位'] : ['受托方', '受托单位'];
  if (!allowed.includes(heading)) {
    fail('label_heading', '标签主体名称必须能直接区分委托和受托', 422);
  }
  return {heading, name: text(value, 'name'), address: text(value, 'address', 240)};
}

export function createArtwork(tx: Unit, body: Json): Artwork {
  role(tx.actor, 'brand');
  const source = tx.require<AgreementVersion>('agreementVersion', text(body, 'agreementVersion', 120));
  member(tx.actor, source.brand);
  const brand = tx.require<Party>('party', source.brand);
  const plant = tx.require<Party>('party', source.plant);
  const brandLine = legalSide(body, 'brand');
  const plantLine = legalSide(body, 'plant');
  if (brandLine.name !== brand.name || brandLine.address !== brand.address ||
      plantLine.name !== plant.name || plantLine.address !== plant.address ||
      text(body, 'customerContact', 100) !== brand.contact) {
    fail('label_party_conflict', '双方名称、地址或委托方联系方式与登记不符', 422);
  }
  const panel: Panel = {
    product: source.terms.product,
    lines: [
      brandLine.heading + ' ' + brandLine.name + '，' + brandLine.address,
      plantLine.heading + ' ' + plantLine.name + '，' + plantLine.address,
    ],
    customerContact: brand.contact,
  };
  const fingerprint = digest(canonical({
    agreementVersion: source.id, panel, brandRevision: brand.revision, plantRevision: plant.revision,
  }));
  const next = tx.insert<Artwork>('artwork', {
    id: id(body, 'artwork'), revision: 1, agreementVersion: source.id, brand: brand.id, plant: plant.id,
    brandContactRevision: brand.revision, plantContactRevision: plant.revision,
    brandParty: partyLabel(brand), plantParty: partyLabel(plant), panel, fingerprint, draftedAt: tx.at,
  });
  tx.audit({kind: 'artwork.drafted', subject: next.id, orgs: agreementParties(next),
    detail: {agreementVersion: source.id, fingerprint}});
  return next;
}

export function artworkFresh(view: View, artwork: Artwork): boolean {
  const brand = view.require<Party>('party', artwork.brand);
  const plant = view.require<Party>('party', artwork.plant);
  return artwork.brandContactRevision === brand.revision && artwork.plantContactRevision === plant.revision;
}

export function approveArtwork(tx: Unit, body: Json): Artwork {
  role(tx.actor, 'brand', 'plant');
  const actorRole = tx.actor.role;
  const item = tx.require<Artwork>('artwork', id(body, 'artwork'));
  member(tx.actor, item[actorRole === 'brand' ? 'brand' : 'plant']);
  tx.assertVersion(item, version(body));
  if (item.retired || !artworkFresh(tx, item) || text(body, 'fingerprint') !== item.fingerprint) {
    fail('artwork_outdated', '标签内容变更或停用，请重新核对');
  }
  const prop = actorRole === 'brand' ? 'brandSign' : 'plantSign';
  if (item[prop]) {
    fail('artwork_already_signed', '该方已确认过这份标签');
  }
  const next = tx.change('artwork', item, {[prop]: {by: tx.actor.id, at: tx.at}});
  tx.audit({kind: 'artwork.approved', subject: item.id, orgs: agreementParties(item),
    detail: {party: actorRole, fingerprint: item.fingerprint, complete: Boolean(next.brandSign && next.plantSign)}});
  return next;
}

export function retireArtwork(tx: Unit, body: Json): Artwork {
  role(tx.actor, 'brand', 'plant');
  const item = tx.require<Artwork>('artwork', id(body, 'artwork'));
  member(tx.actor, item[tx.actor.role === 'brand' ? 'brand' : 'plant']);
  tx.assertVersion(item, version(body));
  if (item.retired) {
    fail('artwork_outdated', '这份标签已经停用');
  }
  const retired = {at: tx.at, by: tx.actor.id, reason: text(body, 'reason', 300)};
  const next = tx.change('artwork', item, {retired});
  tx.audit({kind: 'artwork.retired', subject: item.id, orgs: agreementParties(item), detail: retired});
  return next;
}

export function approvedArtwork(view: View, artworkId: string, agreementVersion: string, at: Instant): Artwork {
  const item = view.require<Artwork>('artwork', artworkId);
  if (item.agreementVersion !== agreementVersion || item.retired ||
      !item.brandSign || !item.plantSign || item.brandSign.at > at || item.plantSign.at > at ||
      !artworkFresh(view, item)) {
    fail('artwork_not_approved', '标签未获双方确认、已停用或与当前委托版本不符');
  }
  return item;
}

export function artworkView(view: View, actor: Actor, artworkId: string) {
  const item = view.require<Artwork>('artwork', artworkId);
  member(actor, ...agreementParties(item));
  return {...item, fresh: artworkFresh(view, item)};
}
