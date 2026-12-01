import type {Entity, Unit, View} from '../core/store.js';
import type {Actor} from '../core/access.js';
import {role, member} from '../core/access.js';
import {boundedTime, datePlus, day, fail, id, integer, instant, list, text, unique, utcDay, version} from '../core/input.js';
import type {Json, Instant} from '../core/input.js';
import type {Party} from './registry.js';
import type {AgreementVersion} from './agreement.js';

interface Calendar extends Entity {
  offsetMinutes: number;
  working: string[];
  holidays: string[];
}

interface Filing extends Entity {
  agreementVersion: string;
  reporter: string;
  reporterRole: 'brand' | 'plant';
  county: string;
  sentAt: Instant;
  dueOn: string;
  offsetMinutes: number;
  calendarRevision: number;
  document: string;
  state: 'sent' | 'accepted' | 'returned';
  decision?: {respondedAt: Instant; note: string; reference: string};
  resubmissions: Array<{at: Instant; document: string; state: 'returned'; decision: Filing['decision']}>;
}

function calendarFor(view: View, county: string): Calendar {
  return view.find<Calendar>('calendar', county) ?? {
    id: county, revision: 0, offsetMinutes: 480, working: [], holidays: [],
  };
}

function weekdays(date: string): boolean {
  const weekday = new Date(date + 'T00:00:00.000Z').getUTCDay();
  return weekday >= 1 && weekday <= 5;
}

export function dueDate(signedAt: Instant, calendar: Calendar): string {
  let cursor = utcDay(signedAt, calendar.offsetMinutes);
  let remaining = 10;
  while (remaining) {
    cursor = datePlus(cursor, 1);
    const working = calendar.working.includes(cursor) ||
      (weekdays(cursor) && !calendar.holidays.includes(cursor));
    remaining -= Number(working);
  }
  return cursor;
}

export function setCalendar(tx: Unit, body: Json) {
  role(tx.actor, 'regulator');
  const county = tx.actor.org;
  const current = calendarFor(tx, county);
  tx.assertVersion(current, integer(body, 'version', 0, Number.MAX_SAFE_INTEGER));
  const working = unique((body.working === undefined ? [] : list(body, 'working', 730)).map(day), x => x);
  const holidays = unique((body.holidays === undefined ? [] : list(body, 'holidays', 730)).map(day), x => x);
  if (working.some(value => holidays.includes(value))) {
    fail('calendar_overlap', '同一天不能同时设为工作日和休息日', 422);
  }
  const patch = {offsetMinutes: integer(body, 'offsetMinutes', -720, 840), working, holidays};
  const next = current.revision === 0 ? tx.insert<Calendar>('calendar', {id: county, revision: 1, ...patch})
    : tx.change('calendar', current, patch);
  tx.audit({kind: 'filing.calendar-changed', subject: county, orgs: [county], detail: {revision: next.revision}});
  return next;
}

function filingId(versionId: string, side: 'brand' | 'plant'): string {
  return versionId + '.' + side;
}

export function fileReport(tx: Unit, body: Json): Filing {
  role(tx.actor, 'brand', 'plant');
  const side = tx.actor.role === 'brand' ? 'brand' : 'plant';
  const snapshot = tx.require<AgreementVersion>('agreementVersion', text(body, 'agreementVersion', 120));
  member(tx.actor, snapshot[side]);
  const party = tx.require<Party>('party', tx.actor.org);
  const key = filingId(snapshot.id, side);
  const existing = tx.find<Filing>('filing', key);
  const sentAt = instant(body.sentAt);
  boundedTime(sentAt, snapshot.issuedAt, tx.at);
  const document = text(body, 'document', 260);
  const calendar = calendarFor(tx, party.county);
  const next = existing ? resubmit(tx, existing, body, sentAt, document) : tx.insert<Filing>('filing', {
    id: key, revision: 1, agreementVersion: snapshot.id, reporter: party.id, reporterRole: side,
    county: party.county, sentAt, dueOn: dueDate(snapshot.issuedAt, calendar),
    calendarRevision: calendar.revision, offsetMinutes: calendar.offsetMinutes, document,
    state: 'sent', resubmissions: [],
  });
  tx.audit({kind: existing ? 'filing.resubmitted' : 'filing.sent', subject: snapshot.agreementId,
    orgs: [party.id, party.county], detail: {version: snapshot.id, side, sentAt, filing: next.id}});
  return next;
}

function resubmit(tx: Unit, existing: Filing, body: Json, sentAt: Instant, document: string): Filing {
  tx.assertVersion(existing, version(body));
  if (existing.state !== 'returned' || !existing.decision) {
    fail('filing_state', '只有退回的材料可以重新提交');
  }
  boundedTime(sentAt, existing.decision.respondedAt, tx.at);
  return tx.change('filing', existing, {
    document, sentAt, state: 'sent', decision: undefined,
    resubmissions: [...existing.resubmissions, {
      at: existing.sentAt, document: existing.document, state: 'returned', decision: existing.decision,
    }],
  });
}

export function decideReport(tx: Unit, body: Json): Filing {
  role(tx.actor, 'regulator');
  const item = tx.require<Filing>('filing', text(body, 'filing', 130));
  member(tx.actor, item.county);
  tx.assertVersion(item, version(body));
  if (item.state !== 'sent' || (body.state !== 'accepted' && body.state !== 'returned')) {
    fail('filing_state', '只能对待处理申报登记收件结果');
  }
  const respondedAt = instant(body.respondedAt);
  boundedTime(respondedAt, item.sentAt, tx.at);
  const decision = {respondedAt, note: text(body, 'note', 260), reference: id(body, 'reference')};
  const next = tx.change('filing', item, {state: body.state, decision});
  const snapshot = tx.require<AgreementVersion>('agreementVersion', item.agreementVersion);
  tx.audit({kind: 'filing.' + next.state, subject: snapshot.agreementId, orgs: [item.reporter, item.county],
    detail: {filing: item.id, revision: next.revision, respondedAt, reference: decision.reference}});
  return next;
}

export function filingDesk(view: View, actor: Actor, at: Instant) {
  role(actor, 'brand', 'plant', 'regulator');
  const jurisdiction = actor.role === 'regulator';
  const parties = new Map(view.all<Party>('party').map(party => [party.id, party]));
  const filings = new Map(view.all<Filing>('filing').map(filing => [filing.id, filing]));
  return view.all<AgreementVersion>('agreementVersion').flatMap(snapshot =>
    (['brand', 'plant'] as const).flatMap(side => {
      const party = parties.get(snapshot[side]);
      if (!party || (jurisdiction ? party.county !== actor.org : party.id !== actor.org)) {
        return [];
      }
      const key = filingId(snapshot.id, side);
      const filing = filings.get(key);
      const calendar = calendarFor(view, party.county);
      const dueOn = filing?.dueOn ?? dueDate(snapshot.issuedAt, calendar);
      const today = utcDay(at, filing?.offsetMinutes ?? calendar.offsetMinutes);
      return [{
        key, agreementVersion: snapshot.id, party: party.id, side, county: party.county,
        dueOn, open: filing?.state !== 'accepted', state: filing?.state ?? 'missing',
        overdue: today > dueOn && filing?.state !== 'accepted',
        sentLate: filing ? utcDay(filing.sentAt, filing.offsetMinutes) > dueOn : null,
        filing,
      }];
    }),
  ).sort((a, b) => a.dueOn.localeCompare(b.dueOn) || a.key.localeCompare(b.key));
}
