import type {View} from '../core/store.js';
import type {Actor} from '../core/access.js';
import {member, role} from '../core/access.js';
import type {Instant} from '../core/input.js';
import {agreementParties, signedVersions} from './agreement.js';
import type {Agreement, AgreementVersion} from './agreement.js';
import type {Party, Permit} from './registry.js';
import {permitCovers} from './registry.js';
import type {Artwork} from './artwork.js';
import {artworkFresh} from './artwork.js';
import type {Lot} from '../plant/lots.js';
import {stock} from '../market/dispatch.js';
import {inScope} from '../market/recallScope.js';
import type {Recall} from '../market/recallScope.js';

function qualification(view: View, contract: AgreementVersion, at: Instant) {
  return (['brand', 'plant'] as const).flatMap(side => {
    const permitId = side === 'brand' ? contract.terms.brandPermit : contract.terms.plantPermit;
    const permit = view.find<Permit>('permit', permitId);
    if (permitCovers(view, permitId, contract[side], contract.terms.category, at)) {
      return [];
    }
    return [{
      side,
      permit: permitId,
      status: !permit ? 'missing' : permit.revoked && permit.revoked.effectiveAt <= at ? 'revoked'
        : permit.validUntil <= at ? 'expired' : permit.validFrom > at ? 'future' : 'scope',
      validUntil: permit?.validUntil,
    }];
  });
}

function lotNotice(view: View, lot: Lot, at: Instant, artworks: Map<string, Artwork>, recalls: Recall[]) {
  if (lot.disposition === 'rejected') {
    return null;
  }
  const contract = view.require<AgreementVersion>('agreementVersion', lot.agreementVersion);
  const art = artworks.get(lot.artwork);
  const produced = qualification(view, contract, lot.producedAt);
  const now = qualification(view, contract, at);
  const recallIds = recalls.filter(item => inScope(item, lot)).map(value => value.id);
  const labelStatus = !art ? 'missing' : art.retired ? 'retired' :
    !artworkFresh(view, art) ? 'contact-changed' : 'valid';
  const capacity = stock(view, lot);
  if (!produced.length && !now.length && !recallIds.length && labelStatus === 'valid') {
    return null;
  }
  return {
    lot: lot.id,
    lotStatus: lot.disposition,
    lotRevision: lot.revision,
    agreementVersion: contract.id,
    artwork: lot.artwork,
    labelStatus,
    produced,
    now,
    recallIds,
    allocated: capacity.allocated,
    held: capacity.held,
    next: lot.disposition === 'open' ? 'review-before-release'
      : capacity.allocated > 0 ? 'review-shipments' : 'check-retained-stock',
  };
}

export function complianceDesk(view: View, actor: Actor, at: Instant) {
  role(actor, 'brand', 'plant');
  const side = actor.role === 'brand' ? 'brand' : 'plant';
  const agreements = view.all<Agreement>('agreement').filter(item => item[side] === actor.org);
  const artworks = new Map(view.all<Artwork>('artwork').map(value => [value.id, value]));
  const recalls = view.all<Recall>('recall');
  const lots = view.all<Lot>('lot').filter(item => item[side] === actor.org);
  return {
    at,
    agreements: agreements.map(item => {
      const signed = signedVersions(view, item.id).filter(version => version.issuedAt <= at &&
        version.terms.validFrom <= at).at(-1);
      return {
        id: item.id,
        state: item.state,
        effective: signed?.id ?? null,
        concerns: signed ? qualification(view, signed, at) : [],
        expired: Boolean(signed && signed.terms.validUntil <= at),
      };
    }),
    lots: lots.flatMap(item => {
      const notice = lotNotice(view, item, at, artworks, recalls);
      return notice ? [notice] : [];
    }),
  };
}

export function relationshipEvidence(view: View, actor: Actor, contractId: string) {
  const contract = view.require<AgreementVersion>('agreementVersion', contractId);
  if (actor.role === 'regulator') {
    const local = agreementParties(contract).map(org => view.require<Party>('party', org))
      .filter(party => party.county === actor.org);
    member(actor, ...local.map(party => party.county));
    return {
      agreementVersion: contract.id,
      category: contract.terms.category,
      issuedAt: contract.issuedAt,
      reporters: local.map(({id, type, county}) => ({id, type, county})),
      parties: agreementParties(contract).map(org => {
        const {id, name, type} = view.require<Party>('party', org);
        return {id, name, type};
      }),
    };
  }
  role(actor, 'brand', 'plant');
  member(actor, ...agreementParties(contract));
  return {contract, labelProofs: view.all<Artwork>('artwork').filter(row => row.agreementVersion === contract.id)
    .map(row => ({id: row.id, fingerprint: row.fingerprint, approved: Boolean(row.brandSign && row.plantSign),
      retired: Boolean(row.retired), fresh: artworkFresh(view, row)}))};
}
