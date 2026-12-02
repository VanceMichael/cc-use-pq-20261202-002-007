import assert from 'node:assert/strict';
import test from 'node:test';
import {bench, loadBody, ready, receiver, release, receiptBody} from './harness.js';
import type {Dispatch} from '../src/market/dispatch.js';
import type {Recall} from '../src/market/recallScope.js';
import type {Handover, Isolation, Disposal} from '../src/market/custody.js';

interface CorrectionRow {
  id: string; ordinal: number; fromScope: Recall['scope']; toScope: Recall['scope'];
  reason: string; basis: string; evidence: string[];
}
interface ContactRow {id: string; channel: string; target: string; at: string; reference?: string}
interface SettlementRow {
  lot: string; accountedFor: boolean; requiredUnits: number; satisfiedUnits: number;
  pendingUnits: number; outstandingUnits: number; blockers: string[];
}
interface RecallView {
  recall: Recall; originalScope: Recall['scope'];
  corrections: CorrectionRow[]; contacts: ContactRow[];
  settlement: SettlementRow[];
  physical: unknown[];
}
interface PhysicalLedger {
  lot: string;
  records: {isolations: Isolation[]; handovers: Handover[]; disposals: Disposal[]};
  chains: Array<{root: Isolation; status: string; confirmedUnits: number; pendingUnits: number; heldUnits: number}>;
  recalls?: Array<{recall: {id: string; status: string}; settlement: SettlementRow}>;
}
interface PublicTrace {
  advice: string; restricted: boolean;
  activeNotices: Array<{id: string}>;
  notices: Array<{id: string; status: string}>;
  dispositions: Array<{kind: string; id: string; state?: string; voided?: unknown}>;
}

async function seedScenario(h: Awaited<ReturnType<typeof bench>>) {
  const seed = await ready(h);
  const lot = await release(h, seed);
  await receiver(h);
  const dispatch = await h.command<Dispatch>('warehouse', 'dispatch', loadBody(lot, 60, 'D1'));
  const signed = await h.command<Dispatch>('recipient', 'sign-dispatch', receiptBody(h, dispatch, lot, 60, 0));
  return {seed, lot, dispatch, signed};
}

test('两份通知并行：范围订正保留原通知与联系记录，门店隔离移交同一实物，分别结案且不互相解禁', async t => {
  const h = await bench();
  t.after(h.dispose);
  const {seed, lot} = await seedScenario(h);

  const cSource = await h.command<Recall>('brand', 'raise-recall', {
    recall: 'C1', scope: {kind: 'source', supplier: 'grower', ref: 'S1'}, reason: '供方原料问题',
  });
  const cArt = await h.command<Recall>('brand', 'raise-recall', {
    recall: 'C2', scope: {kind: 'artwork', ref: seed.artwork.id}, reason: '部分包装标签印错',
  });
  assert.equal(cSource.originalScope?.kind, 'source');
  assert.equal(cArt.originalScope?.kind, 'artwork');

  // 当时发给门店的联系记录。
  const contactBody = {
    contact: 'CC1', recall: 'C2', channel: 'phone', target: 'market-门店收货组',
    at: h.at(), content: '电话通知暂停销售并就地隔离', reference: 'contact-log-007',
  };
  const contact = await h.command<ContactRow>('brand', 'record-recall-contact', contactBody, 'cc1-key');
  assert.equal(contact.target, 'market-门店收货组');

  // 门店按可区分包装段分别出具隔离凭证（同一份货、两个段）。
  const isoBad = await h.command<Isolation>('recipient', 'record-isolation', {
    isolation: 'ISO-BAD', lot: lot.id, dispatch: 'D1', units: 20, segment: 'SEG-MISPRINT',
    reference: 'STORE-ISO-BAD', reason: '印错包装段', at: h.advance(),
  });
  const isoOk = await h.command<Isolation>('recipient', 'record-isolation', {
    isolation: 'ISO-OK', lot: lot.id, dispatch: 'D1', units: 40, segment: 'SEG-CORRECT',
    reference: 'STORE-ISO-OK', reason: '复核为未命中的正确包装段', at: h.at(),
  });

  // 召回负责人依据复核证据订正 C2：排除能明确区分的未命中包装段。
  const corrected = await h.command<Recall>('brand', 'correct-recall', {
    recall: 'C2', version: cArt.revision, correction: 'K1',
    scope: {kind: 'artwork', ref: seed.artwork.id, excludeSegments: ['SEG-CORRECT']},
    reason: '复核清点确认 SEG-CORRECT 段标签未印错，予以排除',
    basis: 'review-doc-007', evidence: ['proof-L1'],
  });
  assert.equal(corrected.revision, 2);
  assert.deepEqual(corrected.scope.excludeSegments, ['SEG-CORRECT']);
  assert.equal(corrected.originalScope?.kind, 'artwork');
  assert.equal(corrected.originalScope && 'excludeSegments' in corrected.originalScope ?
    corrected.originalScope.excludeSegments : undefined, undefined);

  // 门店把同一份货交给工厂集中处理：移交链引用原隔离凭证，数量随链移动。
  const hoBad = await h.command<Handover>('recipient', 'handover-stock', {
    handover: 'HO-BAD', lot: lot.id, source: 'ISO-BAD', version: isoBad.revision,
    units: 20, toOrg: 'mill', reference: 'HANDOVER-BAD', at: h.advance(),
  });
  const hoOkBody = {
    handover: 'HO-OK', lot: lot.id, source: 'ISO-OK', version: isoOk.revision,
    units: 40, toOrg: 'mill', reference: 'HANDOVER-OK', at: h.at(),
  };
  const hoOk = await h.command<Handover>('recipient', 'handover-stock', hoOkBody, 'ho-ok-key');
  // 同一请求编号重发返回原回执，不产生第二笔移交。
  const hoOkReplay = await h.command<Handover>('recipient', 'handover-stock', hoOkBody, 'ho-ok-key');
  assert.deepEqual(hoOkReplay, hoOk);

  // 工厂集中销毁两个段，凭据各自只加计一次。
  const dpBadBody = {
    disposal: 'DP-BAD', lot: lot.id, custody: 'HO-BAD', version: hoBad.revision,
    units: 20, action: 'destroyed', segment: 'SEG-MISPRINT',
    reference: 'DEST-BAD', occurredAt: h.advance(),
  };
  const dpBad = await h.command<Disposal>('warehouse', 'record-disposal', dpBadBody, 'dp-bad-key');
  assert.equal(dpBad.state, 'confirmed');
  const dpOk = await h.command<Disposal>('warehouse', 'record-disposal', {
    disposal: 'DP-OK', lot: lot.id, custody: 'HO-OK', version: hoOk.revision,
    units: 40, action: 'destroyed', segment: 'SEG-CORRECT',
    reference: 'DEST-OK', occurredAt: h.at(),
  });
  assert.equal(dpOk.state, 'confirmed');
  const dpBadReplay = await h.command<Disposal>('warehouse', 'record-disposal', dpBadBody, 'dp-bad-key');
  assert.deepEqual(dpBadReplay, dpBad);

  // 品牌回查 C2：原范围、更正依据、联系记录都在；C2 只需覆盖 20 件错印段。
  const c2 = await h.get<RecallView>('/desk/recall/C2', 'brand');
  assert.equal(c2.corrections.length, 1);
  assert.equal(c2.corrections[0]?.basis, 'review-doc-007');
  assert.deepEqual(c2.corrections[0]?.evidence, ['proof-L1']);
  assert.equal(c2.corrections[0]?.fromScope.kind, 'artwork');
  assert.deepEqual(c2.corrections[0]?.toScope.excludeSegments, ['SEG-CORRECT']);
  assert.equal(c2.contacts.length, 1);
  assert.equal(c2.contacts[0]?.reference, 'contact-log-007');
  assert.equal(c2.originalScope && 'excludeSegments' in c2.originalScope ?
    c2.originalScope.excludeSegments : undefined, undefined);
  const history = await h.get<{corrections: CorrectionRow[]; contacts: ContactRow[]}>('/desk/recall-history/C2', 'brand');
  assert.equal(history.corrections.length, 1);
  assert.equal(history.contacts.length, 1);
  const historyStore = await h.get<{corrections: CorrectionRow[]}>('/desk/recall-corrections/C2', 'recipient');
  assert.equal(historyStore.corrections[0]?.basis, 'review-doc-007');
  const s2 = c2.settlement[0]!;
  assert.equal(s2.accountedFor, true);
  assert.equal(s2.requiredUnits, 20);
  assert.equal(s2.satisfiedUnits, 20);

  // C1（原料）仍覆盖全部 60 件，同一套实物链全部满足。
  const c1 = await h.get<RecallView>('/desk/recall/C1', 'brand');
  const s1 = c1.settlement[0]!;
  assert.equal(s1.accountedFor, true);
  assert.equal(s1.requiredUnits, 60);
  assert.equal(s1.satisfiedUnits, 60);

  // 门店用同一实物记录核对两封通知的不同进度；外部品牌看不到。
  const storeC1 = await h.get<RecallView>('/desk/recall/C1', 'recipient');
  const storeC2 = await h.get<RecallView>('/desk/recall/C2', 'recipient');
  assert.equal(storeC1.recall.id, 'C1');
  assert.equal(storeC1.settlement[0]?.satisfiedUnits, 60);
  assert.equal(storeC2.corrections.length, 1);
  const storeQueue = await h.get<Array<{id: string; unresolved: number}>>('/desk/recalls', 'recipient');
  assert.ok(storeQueue.some(q => q.id === 'C1' && q.unresolved === 0));
  assert.ok(storeQueue.some(q => q.id === 'C2' && q.unresolved === 0));
  const physStore = await h.get<PhysicalLedger>('/desk/physical/L1', 'recipient');
  assert.equal(physStore.records.isolations.length, 2);
  assert.equal(physStore.records.handovers.length, 2);
  assert.equal(physStore.records.disposals.length, 2);
  assert.deepEqual(physStore.chains.map(c => [c.root.id, c.status, c.confirmedUnits]),
    [['ISO-BAD', 'complete', 20], ['ISO-OK', 'complete', 40]]);
  // 同一份实物记录上，两封通知呈现不同进度：C2 订正后只需 20 件错印段，C1 仍覆盖 60 件。
  const progressByRecall = Object.fromEntries((physStore.recalls ?? []).map(r => [r.recall.id, r.settlement]));
  assert.equal(progressByRecall['C2']?.requiredUnits, 20);
  assert.equal(progressByRecall['C2']?.satisfiedUnits, 20);
  assert.equal(progressByRecall['C1']?.requiredUnits, 60);
  assert.equal(progressByRecall['C1']?.satisfiedUnits, 60);
  assert.equal((await h.call('/desk/physical/L1', 'outside')).status, 404);

  // 先结案 C2：只结案 C2，C1 仍生效，批次仍受限。
  const closed2 = await h.command<Recall>('brand', 'close-recall', {
    recall: 'C2', version: corrected.revision, document: 'close-C2-doc',
  });
  assert.equal(closed2.status, 'closed');
  assert.deepEqual(closed2.finalLotIds, ['L1']);
  const pubWhileC1 = await h.get<PublicTrace>('/trace/lot/L1');
  assert.equal(pubWhileC1.restricted, true);
  assert.deepEqual(pubWhileC1.activeNotices.map(n => n.id), ['C1']);
  assert.equal(pubWhileC1.notices.length, 2);
  assert.ok(pubWhileC1.dispositions.some(d => d.kind === 'disposal' && d.id === 'DP-BAD' && d.state === 'confirmed'));
  assert.ok(pubWhileC1.dispositions.some(d => d.kind === 'isolation' && d.id === 'ISO-OK'));

  // C1 未齐时不能被 C2 的结案顺带处理；这里 C1 实物已齐，独立结案。
  const c1Fresh = await h.get<RecallView>('/desk/recall/C1', 'brand');
  const closed1 = await h.command<Recall>('brand', 'close-recall', {
    recall: 'C1', version: c1Fresh.recall.revision, document: 'close-C1-doc',
  });
  assert.equal(closed1.status, 'closed');

  // 重启后订正、联系、移交、处置与公开查询一致。
  await h.reboot();
  const pubAfter = await h.get<PublicTrace>('/trace/lot/L1');
  assert.equal(pubAfter.restricted, false);
  assert.deepEqual(pubAfter.notices.map(n => [n.id, n.status]).sort(), [['C1', 'closed'], ['C2', 'closed']]);
  const c2AfterReboot = await h.get<RecallView>('/desk/recall/C2', 'brand');
  assert.equal(c2AfterReboot.corrections.length, 1);
  assert.equal(c2AfterReboot.contacts.length, 1);
  const physAfter = await h.get<PhysicalLedger>('/desk/physical/L1', 'brand');
  assert.equal(physAfter.records.isolations.length, 2);
  assert.equal(physAfter.records.handovers.length, 2);
  assert.equal(physAfter.records.disposals.length, 2);
  // 同一件实物没有被算成两件交回：链上终点处置合计仍是 60。
  assert.equal(physAfter.chains.reduce((n, c) => n + c.confirmedUnits, 0), 60);
});

test('销毁先于运输签收且上一凭据指向相邻箱时保管待核，复核后才能结案', async t => {
  const h = await bench();
  t.after(h.dispose);
  const seed = await ready(h);
  const lot = await release(h, seed);
  await receiver(h);
  // 发货 60 件但运输签收录入尚未发生。
  const dispatch = await h.command<Dispatch>('warehouse', 'dispatch', loadBody(lot, 60, 'D1'));
  await h.command<Recall>('brand', 'raise-recall', {
    recall: 'C1', scope: {kind: 'source', supplier: 'grower', ref: 'S1'}, reason: '供方原料问题',
  });
  // 门店隔离凭证指向 BOX-07。
  const iso = await h.command<Isolation>('recipient', 'record-isolation', {
    isolation: 'ISO-1', lot: lot.id, dispatch: 'D1', units: 60, segment: 'BOX-07',
    reference: 'ISO-REF-1', reason: '门店隔离待核箱段', at: h.at(),
  });
  // 销毁确认先于运输签收，且处置凭据写的是相邻箱 BOX-08：先保持保管待核。
  const pendingBody = {
    disposal: 'DP-1', lot: lot.id, custody: 'ISO-1', units: 60,
    action: 'destroyed', segment: 'BOX-08', reference: 'DEST-REF-1', occurredAt: h.at(),
  };
  const pending = await h.command<Disposal>('recipient', 'record-disposal', pendingBody);
  assert.equal(pending.state, 'pending_verification');
  assert.equal(pending.pendingReason, 'destruction_before_receipt');

  const before = await h.get<RecallView>('/desk/recall/C1', 'brand');
  assert.equal(before.settlement[0]?.accountedFor, false);
  assert.ok(before.settlement[0]?.blockers.some(b => b.includes('保管待核')));
  await h.rejected('brand', 'close-recall',
    {recall: 'C1', version: before.recall.revision, document: 'close-too-early'}, 409, 'recall_open_items');

  // 补运输签收录入（60 件全收）。
  const signed = await h.command<Dispatch>('recipient', 'sign-dispatch',
    receiptBody(h, dispatch, lot, 60, 0));
  assert.equal(signed.state, 'signed');
  // 召回负责人复核签收与箱段后，待核处置转确认。
  const verified = await h.command<Disposal>('brand', 'verify-disposal', {
    evidence: 'DP-1', version: pending.revision, note: '核对签收记录与箱号，确认并非相邻箱',
  });
  assert.equal(verified.state, 'confirmed');
  const after = await h.get<RecallView>('/desk/recall/C1', 'brand');
  assert.equal(after.settlement[0]?.accountedFor, true);
  assert.equal(after.settlement[0]?.satisfiedUnits, 60);
  await h.command<Recall>('brand', 'close-recall',
    {recall: 'C1', version: after.recall.revision, document: 'close-after-verify'});

  // 待核状态轨迹在实物台账中保留。
  const phys = await h.get<PhysicalLedger>('/desk/physical/L1', 'brand');
  const dp = phys.records.disposals.find(d => d.id === 'DP-1');
  assert.equal(dp?.state, 'confirmed');
  assert.ok(dp?.verified?.by === 'brand');
  assert.equal(phys.records.isolations[0]?.id, iso.id);
});

test('证据作废不删除原隔离证据，进度随之回退；补登处置后同一实物仍只计一次', async t => {
  const h = await bench();
  t.after(h.dispose);
  const {lot} = await seedScenario(h);
  await h.command<Recall>('brand', 'raise-recall', {
    recall: 'C1', scope: {kind: 'artwork', ref: 'mark-1'}, reason: '标签召回',
  });
  const iso = await h.command<Isolation>('recipient', 'record-isolation', {
    isolation: 'ISO-1', lot: lot.id, dispatch: 'D1', units: 60, segment: 'SEG-A',
    reference: 'ISO-VOID-1', reason: '门店整批隔离', at: h.at(),
  });
  const ho = await h.command<Handover>('recipient', 'handover-stock', {
    handover: 'HO-1', lot: lot.id, source: 'ISO-1', version: iso.revision,
    units: 60, toOrg: 'mill', reference: 'HO-VOID-1', at: h.advance(),
  });
  const dp = await h.command<Disposal>('warehouse', 'record-disposal', {
    disposal: 'DP-1', lot: lot.id, custody: 'HO-1', version: ho.revision,
    units: 60, action: 'destroyed', segment: 'SEG-A', reference: 'DEST-VOID-1', occurredAt: h.advance(),
  });
  const ok = await h.get<RecallView>('/desk/recall/C1', 'brand');
  assert.equal(ok.settlement[0]?.accountedFor, true);

  // 作废销毁凭据：记录保留并带作废标记，保管节点余额恢复，可重新处置。
  const voided = await h.command('brand', 'void-evidence', {
    evidence: 'DP-1', kind: 'disposal', version: dp.revision, reason: '销毁凭证与实际箱段不符，作废重登',
  }) as {voided?: {reason: string}};
  assert.equal(voided.voided?.reason, '销毁凭证与实际箱段不符，作废重登');
  await h.rejected('brand', 'void-evidence',
    {evidence: 'DP-1', kind: 'disposal', version: dp.revision + 1, reason: '再次作废'}, 409, 'evidence_voided');

  const dp2 = await h.command<Disposal>('warehouse', 'record-disposal', {
    disposal: 'DP-2', lot: lot.id, custody: 'HO-1', version: ho.revision,
    units: 60, action: 'destroyed', segment: 'SEG-A', reference: 'DEST-VOID-2', occurredAt: h.advance(),
  });
  assert.equal(dp2.state, 'confirmed');
  const retried = await h.get<RecallView>('/desk/recall/C1', 'brand');
  assert.equal(retried.settlement[0]?.accountedFor, true);
  assert.equal(retried.settlement[0]?.satisfiedUnits, 60);

  // 作废根隔离证据：原证据仍可查，但整条链失去有效来源，结案被拦截。
  await h.command('brand', 'void-evidence', {
    evidence: 'ISO-1', kind: 'isolation', version: iso.revision, reason: '隔离凭证本身登记错误，作废',
  });
  const phys = await h.get<PhysicalLedger>('/desk/physical/L1', 'brand');
  assert.equal(phys.records.isolations.length, 1);
  assert.ok(phys.records.isolations[0]?.voided);
  assert.equal(phys.chains[0]?.status, 'void');
  const blocked = await h.get<RecallView>('/desk/recall/C1', 'brand');
  assert.equal(blocked.settlement[0]?.accountedFor, false);
  await h.rejected('brand', 'close-recall',
    {recall: 'C1', version: blocked.recall.revision, document: 'close-void'}, 409, 'recall_open_items');

  // 无关委托方不能作废本批次证据（授权边界）；门店作为移交发出方仍可回查台账。
  await h.rejected('outside', 'void-evidence',
    {evidence: 'HO-1', kind: 'handover', version: ho.revision, reason: '越权作废'}, 404, 'not_found');
  const storeLedger = await h.get<PhysicalLedger>('/desk/physical/L1', 'recipient');
  assert.equal(storeLedger.records.handovers[0]?.id, 'HO-1');
});

test('订正命令的别名入口与查询别名可用，重复订正留痕', async t => {
  const h = await bench();
  t.after(h.dispose);
  const {seed} = await seedScenario(h);
  const c = await h.command<Recall>('brand', 'raise-recall', {
    recall: 'C9', scope: {kind: 'artwork', ref: seed.artwork.id}, reason: '标签复核',
  });
  // 别名命令名 amend-recall + 顶层 excludes 对象数组。
  const amended = await h.command<Recall>('brand', 'amend-recall', {
    recall: 'C9', version: c.revision, correction: 'K9',
    reason: '排除相邻正确印段', excludes: [{segment: 'SEG-X', units: 10}], basis: 'evidence-9',
  });
  assert.deepEqual(amended.scope.excludeSegments, ['SEG-X']);
  const queue = await h.get<Array<{id: string; scope?: Recall['scope']}>>('/desk/recalls', 'brand');
  assert.ok(queue.some(row => row.id === 'C9' && row.scope?.excludeSegments?.[0] === 'SEG-X'));
  const viaCustody = await h.get<PhysicalLedger>('/desk/custody/L1', 'brand');
  assert.equal(viaCustody.lot, 'L1');
  // 未提供任何变化的订正被拒绝。
  await h.rejected('brand', 'correct-recall', {
    recall: 'C9', version: amended.revision, reason: '没有变化', scope: amended.scope,
  }, 409, 'correction_unchanged');
});
