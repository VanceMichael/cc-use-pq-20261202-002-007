import type {Entity, Unit, View} from '../core/store.js';
import type {Actor} from '../core/access.js';
import {member, role} from '../core/access.js';
import {aliased, boundedTime, fail, id, instant, integer, optionalId, optionalText, text, version} from '../core/input.js';
import type {Instant, Json} from '../core/input.js';
import {agreementParties} from '../commission/agreement.js';
import type {Lot} from '../plant/lots.js';
import {stock} from './dispatch.js';
import type {Dispatch, RecoveryEntry, VoidMark} from './dispatch.js';
import {recoveryFor} from './dispatch.js';
import type {Receiver} from './receivers.js';
import type {Recall, Scope} from './recallScope.js';
import {recallsFor, segmentMatchesScope} from './recallScope.js';

export type {VoidMark};

/** 门店/厂内隔离凭证：证明同一件实物已停止流转，记录永久保留。 */
export interface Isolation extends Entity {
  lot: string;
  /** 产生隔离时的保管机构（门店编号或工厂编号）。 */
  org: string;
  location: 'plant' | 'destination';
  /** 关联的发货单；门店隔离已发货实物时填写。 */
  dispatch?: string;
  /** 实物段/箱号/印段，用于在相邻箱之间明确同一件货。 */
  segment?: string;
  units: number;
  /** 隔离凭证号。 */
  reference: string;
  reason: string;
  at: Instant;
  operator: string;
  /** 该隔离凭证对应的既有处置凭据（如 file-recovery 登记的门店 secured 记录），用于跨台账去重。 */
  sourceEvidence?: string;
  note?: string;
  voided?: VoidMark;
}

/** 实物移交：把隔离/上一手保管的同一件货交给下一保管方，数量随链移动而非重复登记。 */
export interface Handover extends Entity {
  lot: string;
  /** 链上一手凭证编号（隔离凭证或更早的移交单）。 */
  source: string;
  sourceKind: 'isolation' | 'handover';
  fromOrg: string;
  toOrg: string;
  segment?: string;
  units: number;
  reference: string;
  at: Instant;
  operator: string;
  note?: string;
  /** 接收方签收确认（可选，不影响移交事实成立）。 */
  received?: {at: Instant; by: string; reference?: string};
  voided?: VoidMark;
}

/** 销毁/处置确认；身份或时序不能核实的时候进入保管待核。 */
export interface Disposal extends Entity {
  lot: string;
  /** 处置时实物所在的链节点（隔离凭证或移交单）。 */
  custody: string;
  custodyKind: 'isolation' | 'handover';
  org: string;
  dispatch?: string;
  segment?: string;
  units: number;
  action: 'destroyed' | 'secured' | 'processed';
  reference: string;
  occurredAt: Instant;
  reportedBy: string;
  state: 'confirmed' | 'pending_verification';
  pendingReason?: string;
  verified?: {at: Instant; by: string; note?: string};
  voided?: VoidMark;
}

type ChainNode = Isolation | Handover;

interface ContainmentLike extends Entity {
  recall: string;
  lot: string;
  units: number;
  voided?: VoidMark;
}

export interface ChainNodeView {
  kind: 'isolation' | 'handover' | 'disposal';
  id: string;
  revision: number;
  units: number;
  balance: number;
  record: ChainNode | Disposal;
}

export interface ChainSummary {
  root: Isolation;
  nodes: ChainNodeView[];
  confirmedUnits: number;
  pendingUnits: number;
  heldUnits: number;
  voided: boolean;
  status: 'complete' | 'pending' | 'held' | 'void';
}

export interface DispatchSettlement {
  dispatch: string;
  destination: string;
  sent: number;
  required: number;
  receiptReceived: number | null;
  legacyResolved: number;
  chainCovered: number;
  excludedUnits: number;
  covered: number;
  outstanding: number;
  recoveryIds: string[];
}

export interface LotSettlement {
  lot: string;
  plantRequired: number;
  plantContainment: boolean;
  plantChainCovered: number;
  plantExcludedUnits: number;
  dispatchRows: DispatchSettlement[];
  requiredUnits: number;
  satisfiedUnits: number;
  pendingUnits: number;
  outstandingUnits: number;
  accountedFor: boolean;
  blockers: string[];
  chains: ChainSummary[];
}

/* ------------------------------------------------------------------ */
/* 查询辅助                                                            */
/* ------------------------------------------------------------------ */

export function isolations(view: View, lotId?: string): Isolation[] {
  return view.all<Isolation>('isolation').filter(row => !lotId || row.lot === lotId);
}

export function handovers(view: View, lotId?: string): Handover[] {
  return view.all<Handover>('handover').filter(row => !lotId || row.lot === lotId);
}

export function disposals(view: View, lotId?: string): Disposal[] {
  return view.all<Disposal>('disposal').filter(row => !lotId || row.lot === lotId);
}

export function holderOrg(node: ChainNode): string {
  return 'org' in node ? node.org : node.toOrg;
}

export function findChainNode(view: View, id: string): ChainNode | undefined {
  return view.find<Isolation>('isolation', id) ?? view.find<Handover>('handover', id);
}

function requireChainNode(view: View, id: string): ChainNode {
  const node = findChainNode(view, id);
  if (!node) {
    fail('not_found', '实物凭据不存在：' + id, 404);
  }
  return node;
}

function activeHandoversFrom(view: View, nodeId: string): Handover[] {
  return handovers(view).filter(row => row.source === nodeId && !row.voided);
}

function activeDisposalsAt(view: View, nodeId: string): Disposal[] {
  return disposals(view).filter(row => row.custody === nodeId && !row.voided);
}

/** 节点上尚未被有效移交/处置占用的实物数量。 */
export function nodeBalance(view: View, node: ChainNode): number {
  const moved = activeHandoversFrom(view, node.id).reduce((sum, row) => sum + row.units, 0);
  const disposed = activeDisposalsAt(view, node.id).reduce((sum, row) => sum + row.units, 0);
  return node.units - moved - disposed;
}

/** 沿移交链找到根隔离凭证；断链返回 undefined。 */
export function rootIsolation(view: View, node: ChainNode): Isolation | undefined {
  let current: ChainNode = node;
  const guard = new Set<string>();
  while ('source' in current) {
    if (guard.has(current.id)) {
      return undefined;
    }
    guard.add(current.id);
    const parent = findChainNode(view, current.source);
    if (!parent) {
      return undefined;
    }
    current = parent;
  }
  return current;
}

function chainDescendants(view: View, root: Isolation): {nodes: ChainNodeView[]; handovers: Handover[]; disposals: Disposal[]} {
  const nodes: ChainNodeView[] = [{kind: 'isolation', id: root.id, revision: root.revision, units: root.units,
    balance: root.voided ? 0 : nodeBalance(view, root), record: root}];
  const allHandovers = handovers(view, root.lot);
  const allDisposals = disposals(view, root.lot);
  const handoverList: Handover[] = [];
  const disposalList: Disposal[] = [];
  const walk = (parentId: string) => {
    for (const h of allHandovers.filter(row => row.source === parentId)) {
      handoverList.push(h);
      nodes.push({kind: 'handover', id: h.id, revision: h.revision, units: h.units,
        balance: h.voided ? 0 : nodeBalance(view, h), record: h});
      if (!h.voided) {
        walk(h.id);
      }
    }
    for (const d of allDisposals.filter(row => row.custody === parentId)) {
      disposalList.push(d);
      nodes.push({kind: 'disposal', id: d.id, revision: d.revision, units: d.units,
        balance: 0, record: d});
    }
  };
  walk(root.id);
  return {nodes, handovers: handoverList, disposals: disposalList};
}

/** 汇总一条隔离链的去向：已确认处置、待核处置、仍由有效凭证保管的数量。 */
export function summarizeChain(view: View, root: Isolation): ChainSummary {
  const {nodes, handovers: chainHandovers, disposals: chainDisposals} = chainDescendants(view, root);
  // 只有到根的路径上所有移交/保管节点均未作废的处置，才构成有效去向。
  const validDisposals = chainDisposals.filter(d => {
    if (d.voided) {
      return false;
    }
    const node = findChainNode(view, d.custody);
    if (!node) {
      return false;
    }
    const rootFound = rootIsolation(view, node);
    if (!rootFound || rootFound.id !== root.id) {
      return false;
    }
    return pathHasNoVoid(view, node);
  });
  const confirmedUnits = validDisposals.filter(d => d.state === 'confirmed')
    .reduce((sum, d) => sum + d.units, 0);
  const pendingUnits = validDisposals.filter(d => d.state === 'pending_verification')
    .reduce((sum, d) => sum + d.units, 0);
  // 仍由链上有效凭证持有（未被有效处置占用）的数量。
  const heldUnits = nodes
    .filter(n => n.kind !== 'disposal')
    .reduce((sum, n) => sum + Math.max(0, n.balance), 0);
  const voided = Boolean(root.voided) || chainHandovers.some(h => h.voided);
  let status: ChainSummary['status'] = 'held';
  if (root.voided) {
    status = 'void';
  } else if (pendingUnits > 0) {
    status = 'pending';
  } else if (confirmedUnits >= root.units) {
    status = 'complete';
  }
  return {root, nodes, confirmedUnits, pendingUnits, heldUnits, voided, status};
}

function pathHasNoVoid(view: View, node: ChainNode): boolean {
  let current: ChainNode | undefined = node;
  const guard = new Set<string>();
  while (current) {
    if (current.voided || guard.has(current.id)) {
      return false;
    }
    guard.add(current.id);
    current = 'source' in current ? findChainNode(view, current.source) : undefined;
  }
  return true;
}

/** 某机构是否能看到该批次的实物记录（门店经发货行或保管链参与）。 */
export function canSeePhysical(view: View, actor: Actor, lot: Lot): boolean {
  if (actor.role === 'brand') {
    return lot.brand === actor.org;
  }
  if (actor.role === 'plant' || actor.role === 'lab') {
    return lot.plant === actor.org;
  }
  if (actor.role === 'warehouse') {
    if (lot.plant === actor.org) {
      return true;
    }
    if (view.all<Dispatch>('dispatch').some(d => d.destination === actor.org &&
        d.state !== 'cancelled' && d.lines.some(l => l.lot === lot.id))) {
      return true;
    }
    if (isolations(view, lot.id).some(r => r.org === actor.org)) {
      return true;
    }
    if (handovers(view, lot.id).some(h => h.fromOrg === actor.org || h.toOrg === actor.org)) {
      return true;
    }
    if (disposals(view, lot.id).some(d => d.org === actor.org)) {
      return true;
    }
  }
  return false;
}

export function physicalLedger(view: View, actor: Actor, lotId: string) {
  const lot = view.require<Lot>('lot', lotId);
  if (!canSeePhysical(view, actor, lot)) {
    fail('not_found', '记录不存在', 404);
  }
  const roots = isolations(view, lotId);
  const isolationRows = roots.map(withStateAlias);
  const handoverRows = handovers(view, lotId).map(withStateAlias);
  const disposalRows = disposals(view, lotId).map(withStateAlias);
  // 同一份实物记录上，每封通知各自的处置满足进度（品牌与门店据此核对两封通知的差异）。
  const recallProgress = recallsFor(view, lot).map(recall => ({
    recall: {id: recall.id, status: recall.status, reason: recall.reason, scope: recall.scope,
      originalScope: recall.originalScope ?? recall.scope},
    settlement: settleLotForRecall(view, recall, lot),
  }));
  return {
    lot: lot.id, brand: lot.brand, plant: lot.plant,
    isolations: isolationRows,
    handovers: handoverRows,
    disposals: disposalRows,
    records: {
      isolations: isolationRows,
      handovers: handoverRows,
      disposals: disposalRows,
    },
    chains: roots.map(root => summarizeChain(view, root)),
    recalls: recallProgress,
    recallProgress,
    items: dispositionHistory(view, lotId),
  };
}

/** 给证据记录补一个通用 status 别名，便于按状态字段核对（原始 state/voided 不变）。 */
function withStateAlias<T extends Entity & {state?: string; voided?: VoidMark}>(row: T): T & {status: string} {
  const status = row.voided ? 'voided' : row.state ?? 'confirmed';
  return {...row, status};
}

/** 公开/台账用的历史处置时间线（含作废与待核标记，记录不删除）。 */
export interface HistoryItem {
  kind: 'recovery' | 'disposal' | 'isolation' | 'handover';
  id: string;
  at: Instant;
  units: number;
  reference: string;
  action?: string;
  state?: string;
  location?: string;
  segment?: string;
  voided?: VoidMark;
  org?: string;
}

export function dispositionHistory(view: View, lotId: string): HistoryItem[] {
  const items: HistoryItem[] = [
    ...view.all<RecoveryEntry>('recovery').filter(r => r.lot === lotId).map(r => ({
      kind: 'recovery' as const, id: r.id, at: r.occurredAt, units: r.units, reference: r.reference,
      action: r.action, state: r.state ?? 'confirmed', location: r.location, segment: r.segment, voided: r.voided,
    })),
    ...disposals(view, lotId).map(d => ({
      kind: 'disposal' as const, id: d.id, at: d.occurredAt, units: d.units, reference: d.reference,
      action: d.action, state: d.state, segment: d.segment, voided: d.voided, org: d.org,
    })),
    ...isolations(view, lotId).map(i => ({
      kind: 'isolation' as const, id: i.id, at: i.at, units: i.units, reference: i.reference,
      state: i.voided ? 'voided' : 'secured', segment: i.segment, voided: i.voided, org: i.org,
      location: i.location,
    })),
    ...handovers(view, lotId).map(h => ({
      kind: 'handover' as const, id: h.id, at: h.at, units: h.units, reference: h.reference,
      state: h.voided ? 'voided' : h.received ? 'received' : 'transferred',
      segment: h.segment, voided: h.voided, org: h.toOrg,
    })),
  ];
  return items.sort((a, b) => a.at.localeCompare(b.at) || a.id.localeCompare(b.id));
}

/* ------------------------------------------------------------------ */
/* 单封召回 × 单个批次的统一实物核对                                    */
/* ------------------------------------------------------------------ */

function recoveryClaimOverlap(view: View, root: Isolation): boolean {
  if (!root.sourceEvidence) {
    return false;
  }
  const recovery = view.find<RecoveryEntry>('recovery', root.sourceEvidence);
  return Boolean(recovery && !recovery.voided && recovery.state !== 'pending_verification');
}

/**
 * 按同一套实物记录计算某封召回在某批次上的处置满足范围。
 * 链上数量只在“根隔离 → 移交 → 处置”的终点加计一次；与既有 recovery 凭据同源时不重复加计。
 */
export function settleLotForRecall(view: View, recall: Recall, lot: Lot): LotSettlement {
  const balances = stock(view, lot);
  const plantRequired = balances.produced - balances.allocated;

  const containmentRows = view.all<ContainmentLike>('containment')
    .filter(row => row.recall === recall.id && row.lot === lot.id && !row.voided);
  const plantContainment = containmentRows.some(row => row.units === plantRequired);

  const roots = isolations(view, lot.id);
  const chains = roots.map(root => summarizeChain(view, root));

  // 厂内（不关联发货单）的隔离链。
  const plantChains = chains.filter(c => !c.root.dispatch);
  let plantChainCovered = 0;
  let plantExcludedUnits = 0;
  for (const chain of plantChains) {
    if (!segmentMatchesScope(recall.scope, chain.root.segment)) {
      plantExcludedUnits += chain.root.units;
      continue;
    }
    if (chain.root.voided || recoveryClaimOverlap(view, chain.root)) {
      continue;
    }
    plantChainCovered += chain.confirmedUnits + chain.heldUnits;
  }

  // 发货行口径：与既有 exposure 分区保持一致。
  const dispatchRows: DispatchSettlement[] = [];
  const dispatchIds = new Set(view.all<Dispatch>('dispatch')
    .filter(d => d.lines.some(l => l.lot === lot.id) && d.state !== 'cancelled').map(d => d.id));
  for (const dispatchId of dispatchIds) {
    const dispatch = view.require<Dispatch>('dispatch', dispatchId);
    const line = dispatch.lines.find(l => l.lot === lot.id);
    if (!line) {
      continue;
    }
    const arrivalLine = dispatch.arrival?.lines.find(l => l.lot === lot.id);
    const entries = recoveryFor(view, dispatchId, lot.id);
    const counted = entries.filter(e => !e.voided && e.state !== 'pending_verification');
    const legacyResolved = counted.reduce((sum, e) => sum + e.units, 0);

    let chainCovered = 0;
    let excludedUnits = 0;
    for (const chain of chains.filter(c => c.root.dispatch === dispatchId)) {
      if (!segmentMatchesScope(recall.scope, chain.root.segment)) {
        excludedUnits += chain.root.units;
        continue;
      }
      if (chain.root.voided) {
        continue;
      }
      if (recoveryClaimOverlap(view, chain.root)) {
        // 同源既有处置凭据已在 legacyResolved 加计，链只负责展示移交流程。
        continue;
      }
      chainCovered += chain.confirmedUnits + chain.heldUnits;
    }

    const required = Math.max(0, line.qty - excludedUnits);
    const covered = legacyResolved + chainCovered;
    dispatchRows.push({
      dispatch: dispatchId, destination: dispatch.destination, sent: line.qty, required,
      receiptReceived: arrivalLine?.received ?? null,
      legacyResolved, chainCovered, excludedUnits,
      covered, outstanding: Math.max(0, required - covered),
      recoveryIds: entries.map(e => e.id),
    });
  }

  const plantRequiredScoped = Math.max(0, plantRequired - plantExcludedUnits);
  const plantAccounted = plantRequiredScoped === 0 || plantContainment ||
    plantChainCovered >= plantRequiredScoped;

  const blockers: string[] = [];
  let pendingUnits = 0;
  for (const chain of chains) {
    if (segmentMatchesScope(recall.scope, chain.root.segment)) {
      pendingUnits += chain.pendingUnits;
      if (chain.status === 'void') {
        blockers.push(`实物凭据 ${chain.root.id} 已作废，需补登有效处置证据`);
      } else if (chain.pendingUnits > 0) {
        blockers.push(`凭据 ${chain.root.id} 有 ${chain.pendingUnits} 件销毁确认保管待核`);
      }
    }
  }
  if (!plantAccounted) {
    const gap = plantRequiredScoped - (plantContainment ? plantRequiredScoped : plantChainCovered);
    blockers.push(`批次 ${lot.id} 厂内未发出 ${plantRequiredScoped} 件尚未清点隔离（还差 ${Math.max(0, gap)} 件）`);
  }
  for (const row of dispatchRows) {
    if (row.outstanding > 0) {
      blockers.push(`发货单 ${row.dispatch}（${row.destination}）召回口径 ${row.required} 件，尚有 ${row.outstanding} 件处置未核对`);
    }
  }

  const requiredUnits = plantRequiredScoped + dispatchRows.reduce((sum, r) => sum + r.required, 0);
  const satisfiedUnits = Math.min(requiredUnits,
    (plantContainment ? plantRequiredScoped : Math.min(plantChainCovered, plantRequiredScoped)) +
    dispatchRows.reduce((sum, r) => sum + Math.min(r.covered, r.required), 0));
  const outstandingUnits = plantAccounted ? dispatchRows.reduce((sum, r) => sum + r.outstanding, 0)
    : plantRequiredScoped + dispatchRows.reduce((sum, r) => sum + r.outstanding, 0);

  return {
    lot: lot.id, plantRequired, plantContainment, plantChainCovered, plantExcludedUnits,
    dispatchRows, requiredUnits, satisfiedUnits, pendingUnits, outstandingUnits,
    accountedFor: plantAccounted && dispatchRows.every(r => r.outstanding === 0),
    blockers: [...new Set(blockers)], chains,
  };
}

/* ------------------------------------------------------------------ */
/* 写入命令                                                            */
/* ------------------------------------------------------------------ */

function referenceUsed(tx: Unit, kind: 'isolation' | 'handover' | 'disposal', org: string, reference: string): boolean {
  return tx.all<Entity & {reference: string; org?: string; fromOrg?: string}>(kind)
    .some(row => row.reference === reference && (row.org ?? row.fromOrg) === org);
}

export function recordIsolation(tx: Unit, body: Json): Isolation {
  role(tx.actor, 'warehouse');
  const b = aliased(body, {
    isolation: ['isolation', 'isolationId', 'id'],
    lot: ['lot', 'lotId'],
    units: ['units', 'quantity', 'qty'],
    reference: ['reference', 'voucher', 'voucherNo', 'proof', 'evidenceReference'],
    reason: ['reason', 'note', 'summary'],
    at: ['at', 'occurredAt', 'isolatedAt'],
    segment: ['segment', 'box', 'boxId', 'segmentId', 'printSegment'],
    dispatch: ['dispatch', 'dispatchId', 'docket'],
    sourceEvidence: ['sourceEvidence', 'evidence', 'recovery', 'recoveryId', 'voucherId'],
  });
  const lot = tx.require<Lot>('lot', id(b, 'lot'));
  const units = integer(b, 'units', 1, lot.produced);
  const reference = id(b, 'reference');
  const reason = text(b, 'reason', 300);
  const at = b.at !== undefined ? instant(b.at) : tx.at;
  boundedTime(at, lot.producedAt, tx.at);
  const segment = optionalText(b, 'segment', 80);
  const sourceEvidence = optionalId(b, 'sourceEvidence');
  const dispatchId = optionalId(b, 'dispatch');

  const dispatch = dispatchId ? tx.require<Dispatch>('dispatch', dispatchId) : undefined;
  let location: 'plant' | 'destination';
  if (dispatch) {
    if (dispatch.state === 'cancelled' || !dispatch.lines.some(l => l.lot === lot.id)) {
      fail('isolation_dispatch', '隔离凭证只能关联包含本批次的有效发货单');
    }
    if (tx.actor.org === dispatch.destination) {
      location = 'destination';
    } else if (tx.actor.org === dispatch.plant) {
      location = 'plant';
    } else {
      fail('forbidden', '只能由发货单的收货门店或发货工厂登记隔离凭证', 403);
    }
    // 版本字段若随发货单读回则按乐观锁校验；未提供时不强制。
    if (body.version !== undefined) {
      tx.assertVersion(dispatch, version(body));
    }
    const arrivalLine = dispatch.arrival?.lines.find(l => l.lot === lot.id);
    const lineQty = dispatch.lines.find(l => l.lot === lot.id)!.qty;
    const cap = arrivalLine ? arrivalLine.received : lineQty;
    const already = isolations(tx, lot.id)
      .filter(r => r.dispatch === dispatch.id && r.org === tx.actor.org && !r.voided)
      .reduce((sum, r) => sum + r.units, 0);
    if (already + units > cap) {
      fail('isolation_quantity', '隔离数量超过该发货行在本保管方的实物数量');
    }
  } else if (tx.actor.org === lot.plant) {
    location = 'plant';
    const plantHeld = isolations(tx, lot.id).filter(r => !r.dispatch && r.org === lot.plant && !r.voided)
      .reduce((sum, r) => sum + r.units, 0);
    if (plantHeld + units > lot.produced) {
      fail('isolation_quantity', '厂内隔离数量超过批次产量');
    }
  } else {
    const isReceiver = tx.all<Receiver>('receiver')
      .some(r => r.brand === lot.brand && r.destination === tx.actor.org);
    if (!isReceiver) {
      fail('forbidden', '只有批次工厂或已登记收货门店可以登记实物隔离', 403);
    }
    location = 'destination';
    const held = isolations(tx, lot.id).filter(r => r.org === tx.actor.org && !r.voided)
      .reduce((sum, r) => sum + r.units, 0);
    if (held + units > lot.produced) {
      fail('isolation_quantity', '门店隔离数量超过批次数量');
    }
  }
  if (referenceUsed(tx, 'isolation', tx.actor.org, reference)) {
    fail('evidence_reference_used', '该隔离凭证号已经登记');
  }
  if (sourceEvidence) {
    const recovery = tx.find<RecoveryEntry>('recovery', sourceEvidence);
    if (!recovery || recovery.lot !== lot.id) {
      fail('evidence_not_found', '关联的既有处置凭据不存在或不属于本批次', 422);
    }
  }
  const isoId = optionalId(b, 'isolation') ?? `ISO-${lot.id}-${isolations(tx, lot.id).length + 1}`;
  if (tx.find<Isolation>('isolation', isoId)) {
    fail('already_exists', '隔离凭证编号已登记');
  }
  const note = optionalText(b, 'note', 400);
  const record = tx.insert<Isolation>('isolation', {
    id: isoId, revision: 1, lot: lot.id, org: tx.actor.org, location,
    ...(dispatch ? {dispatch: dispatch.id} : {}),
    ...(segment ? {segment} : {}), units, reference, reason, at, operator: tx.actor.id,
    ...(sourceEvidence ? {sourceEvidence} : {}),
    ...(note ? {note} : {}),
  });
  tx.change('lot', lot, {});
  tx.audit({kind: 'custody.isolation-recorded', subject: lot.id,
    orgs: [...new Set([...agreementParties(lot), tx.actor.org, ...(dispatch ? [dispatch.destination] : [])])],
    detail: {isolation: record.id, units, location, reference, segment, dispatch: dispatch?.id}});
  return record;
}

export function handoverStock(tx: Unit, body: Json): Handover {
  role(tx.actor, 'warehouse');
  const b = aliased(body, {
    handover: ['handover', 'handoverId', 'transferId', 'id'],
    source: ['source', 'isolation', 'isolationId', 'evidence', 'custody', 'from'],
    lot: ['lot', 'lotId'],
    units: ['units', 'quantity', 'qty'],
    toOrg: ['toOrg', 'to', 'destination', 'targetOrg', 'receiver'],
    reference: ['reference', 'docket', 'voucher', 'handoverReference'],
    at: ['at', 'handedAt', 'occurredAt'],
    note: ['note', 'reason', 'summary'],
  });
  const sourceId = id(b, 'source');
  const sourceNode = requireChainNode(tx, sourceId);
  const lot = tx.require<Lot>('lot', id(b, 'lot'));
  if (sourceNode.lot !== lot.id) {
    fail('handover_lot', '移交凭据与实物批次不一致');
  }
  if (sourceNode.voided) {
    fail('evidence_voided', '源凭证已作废，不能据此移交实物');
  }
  if (body.version !== undefined) {
    tx.assertVersion(sourceNode, version(body));
  }
  const holder = holderOrg(sourceNode);
  if (tx.actor.org !== holder) {
    fail('forbidden', '只有当前保管方可以移交该实物', 403);
  }
  const toOrg = id(b, 'toOrg');
  if (toOrg === holder) {
    fail('handover_same_org', '移交接收方应与当前保管方不同', 422);
  }
  const knownTarget = tx.find<Entity>('party', toOrg) ||
    (toOrg === lot.plant) ||
    tx.all<Receiver>('receiver').some(r => r.brand === lot.brand && r.destination === toOrg);
  if (!knownTarget) {
    fail('handover_target_unknown', '接收机构未登记为主体、工厂或收货门店', 422);
  }
  const units = integer(b, 'units', 1, sourceNode.units);
  if (units > nodeBalance(tx, sourceNode)) {
    fail('handover_quantity', '移交数量超过该凭据下尚未移交或处置的实物数量');
  }
  const reference = id(b, 'reference');
  if (referenceUsed(tx, 'handover', tx.actor.org, reference)) {
    fail('evidence_reference_used', '该移交凭据号已经登记');
  }
  const at = b.at !== undefined ? instant(b.at) : tx.at;
  boundedTime(at, sourceNode.at, tx.at);
  const segment = optionalText(b, 'segment', 80) ?? ('segment' in sourceNode ? sourceNode.segment : undefined);
  const handoverId = optionalId(b, 'handover') ?? `HO-${lot.id}-${handovers(tx, lot.id).length + 1}`;
  if (tx.find<Handover>('handover', handoverId)) {
    fail('already_exists', '移交单编号已登记');
  }
  const note = optionalText(b, 'note', 400);
  const record = tx.insert<Handover>('handover', {
    id: handoverId, revision: 1, lot: lot.id, source: sourceNode.id,
    sourceKind: 'org' in sourceNode ? 'isolation' : 'handover',
    fromOrg: holder, toOrg,
    ...(segment ? {segment} : {}), units, reference, at, operator: tx.actor.id,
    ...(note ? {note} : {}),
  });
  tx.change('lot', lot, {});
  tx.audit({kind: 'custody.handover-recorded', subject: lot.id,
    orgs: [...new Set([...agreementParties(lot), holder, toOrg])],
    detail: {handover: record.id, source: sourceNode.id, units, fromOrg: holder, toOrg, reference, segment}});
  return record;
}

export function confirmHandover(tx: Unit, body: Json): Handover {
  role(tx.actor, 'warehouse');
  const handover = tx.require<Handover>('handover', id(body, 'handover'));
  if (tx.actor.org !== handover.toOrg) {
    fail('forbidden', '只有接收方可以确认移交签收', 403);
  }
  tx.assertVersion(handover, version(body));
  if (handover.received) {
    fail('handover_received', '该移交已经签收');
  }
  const received = {at: tx.at, by: tx.actor.id, ...(optionalText(body, 'reference', 80) ? {reference: optionalText(body, 'reference', 80)!} : {})};
  const next = tx.change('handover', handover, {received});
  tx.audit({kind: 'custody.handover-received', subject: handover.lot,
    orgs: [...new Set([...agreementParties(tx.require<Lot>('lot', handover.lot)), handover.fromOrg, handover.toOrg])],
    detail: {handover: handover.id, ...received}});
  return next;
}

const DISPOSAL_ACTIONS: Record<string, Disposal['action']> = {
  destroyed: 'destroyed', destroy: 'destroyed', destruction: 'destroyed',
  销毁: 'destroyed',
  secured: 'secured', secure: 'secured', quarantine: 'secured', 隔离: 'secured',
  processed: 'processed', process: 'processed', treated: 'processed', 处理: 'processed',
};

export function recordDisposal(tx: Unit, body: Json): Disposal & {status: string} {
  role(tx.actor, 'warehouse');
  const b = aliased(body, {
    disposal: ['disposal', 'disposalId', 'destructionId', 'id'],
    custody: ['custody', 'node', 'evidence', 'source', 'handover', 'isolation', 'chainNode'],
    lot: ['lot', 'lotId'],
    units: ['units', 'quantity', 'qty'],
    action: ['action', 'disposition', 'kind'],
    reference: ['reference', 'voucher', 'certificate', 'proof'],
    occurredAt: ['occurredAt', 'at', 'destroyedAt', 'disposedAt'],
    segment: ['segment', 'box', 'boxId', 'segmentId', 'printSegment'],
  });
  const lot = tx.require<Lot>('lot', id(b, 'lot'));
  const node = requireChainNode(tx, id(b, 'custody'));
  if (node.lot !== lot.id) {
    fail('disposal_lot', '处置凭据与实物批次不一致');
  }
  if (node.voided) {
    fail('evidence_voided', '保管凭据已作废，不能据此登记处置');
  }
  if (body.version !== undefined) {
    tx.assertVersion(node, version(body));
  }
  const holder = holderOrg(node);
  if (tx.actor.org !== holder) {
    fail('forbidden', '只有当前保管方可以登记该实物的处置', 403);
  }
  const units = integer(b, 'units', 1, node.units);
  if (units > nodeBalance(tx, node)) {
    fail('disposal_quantity', '处置数量超过该凭据下尚未处置的实物数量');
  }
  const rawAction = optionalText(b, 'action', 40) ?? 'destroyed';
  const action = DISPOSAL_ACTIONS[rawAction] ?? (['destroyed', 'secured', 'processed'] as const).find(a => a === rawAction);
  if (!action) {
    fail('invalid_choice', '处置类型无效：action', 422);
  }
  const occurredAt = instant(b.occurredAt);
  boundedTime(occurredAt, node.at, tx.at);
  const segment = optionalText(b, 'segment', 80) ?? ('segment' in node ? node.segment : undefined);
  const reference = id(b, 'reference');
  if (referenceUsed(tx, 'disposal', tx.actor.org, reference)) {
    fail('evidence_reference_used', '该处置凭据号已经登记');
  }

  // 回溯根隔离凭证与关联发货单，判断时序与箱段确定性。
  const root = rootIsolation(tx, node);
  const dispatchId = root?.dispatch;
  const dispatch = dispatchId ? tx.find<Dispatch>('dispatch', dispatchId) : undefined;
  const signedAt = dispatch?.arrival?.signedAt;
  const beforeReceipt = Boolean(dispatch && (!dispatch.arrival || (signedAt !== undefined && occurredAt < signedAt)));
  const rootSegment = root?.segment;
  const segmentUncertain = !segment || !rootSegment || segment !== rootSegment;
  const pending = action === 'destroyed' && beforeReceipt && segmentUncertain;

  const disposalId = optionalId(b, 'disposal') ?? `DP-${lot.id}-${disposals(tx, lot.id).length + 1}`;
  if (tx.find<Disposal>('disposal', disposalId)) {
    fail('already_exists', '处置记录编号已登记');
  }
  const record = tx.insert<Disposal>('disposal', {
    id: disposalId, revision: 1, lot: lot.id, custody: node.id,
    custodyKind: 'org' in node ? 'isolation' : 'handover', org: tx.actor.org,
    ...(dispatchId ? {dispatch: dispatchId} : {}),
    ...(segment ? {segment} : {}), units, action, reference, occurredAt, reportedBy: tx.actor.id,
    state: pending ? 'pending_verification' : 'confirmed',
    ...(pending ? {pendingReason: 'destruction_before_receipt'} : {}),
  });
  tx.change('lot', lot, {});
  tx.audit({kind: pending ? 'custody.disposal-pending' : 'custody.disposal-recorded', subject: lot.id,
    orgs: [...new Set([...agreementParties(lot), tx.actor.org, ...(dispatch ? [dispatch.destination, dispatch.plant] : [])])],
    detail: {disposal: record.id, custody: node.id, units, action, reference, segment,
      ...(pending ? {state: 'pending_verification', reason: 'destruction_before_receipt',
        dispatch: dispatchId, signedAt: signedAt ?? null} : {})}});
  return {...record, status: pending ? 'pending' : 'confirmed'};
}

/** 保管待核的处置经复核（签收与箱段核对完成）后转为确认。 */
export function verifyDisposal(tx: Unit, body: Json): Disposal | RecoveryEntry {
  role(tx.actor, 'brand', 'warehouse', 'plant', 'lab');
  const b = aliased(body, {
    evidence: ['evidence', 'disposal', 'disposalId', 'recovery', 'recoveryId', 'id'],
    kind: ['kind', 'recordKind'],
    note: ['note', 'reason', 'reviewNote'],
  });
  const evidenceId = id(b, 'evidence');
  const kindHint = optionalText(b, 'kind', 20);
  const disposal = tx.find<Disposal>('disposal', evidenceId);
  const recovery = disposal ? undefined : tx.find<RecoveryEntry>('recovery', evidenceId);
  if (!disposal && !recovery) {
    fail('not_found', '待核凭据不存在', 404);
  }
  if (body.version !== undefined && disposal) {
    tx.assertVersion(disposal, version(body));
  }
  if (body.version !== undefined && recovery) {
    tx.assertVersion(recovery, version(body));
  }
  const note = optionalText(b, 'note', 400);
  if (disposal) {
    const lot = tx.require<Lot>('lot', disposal.lot);
    authorizeReview(tx.actor, lot, disposal.org);
    if (disposal.voided) {
      fail('evidence_voided', '已作废凭据不能复核确认');
    }
    if (disposal.state === 'confirmed') {
      fail('disposal_verified', '该处置已经复核确认');
    }
    const verified = {at: tx.at, by: tx.actor.id, ...(note ? {note} : {})};
    const next = tx.change('disposal', disposal, {state: 'confirmed', verified, pendingReason: undefined});
    tx.audit({kind: 'custody.disposal-verified', subject: lot.id, orgs: agreementParties(lot),
      detail: {disposal: disposal.id, ...verified}});
    return next;
  }
  const entry = recovery!;
  const lot = tx.require<Lot>('lot', entry.lot);
  const dispatch = tx.require<Dispatch>('dispatch', entry.dispatch);
  authorizeReview(tx.actor, lot, dispatch[entry.location]);
  if (entry.voided) {
    fail('evidence_voided', '已作废凭据不能复核确认');
  }
  if (entry.state !== 'pending_verification') {
    fail('disposal_verified', '该处置已经确认');
  }
  const verified = {at: tx.at, by: tx.actor.id, ...(note ? {note} : {})};
  const next = tx.change<RecoveryEntry>('recovery', entry, {state: 'confirmed', verified});
  tx.audit({kind: 'custody.recovery-verified', subject: lot.id, orgs: agreementParties(lot),
    detail: {recovery: entry.id, ...verified}});
  return next;
}

function authorizeReview(actor: Actor, lot: Lot, custodianOrg: string): void {
  if (actor.role === 'brand') {
    member(actor, lot.brand);
    return;
  }
  if (actor.role === 'warehouse') {
    member(actor, custodianOrg, lot.plant);
    return;
  }
  if (actor.role === 'plant' || actor.role === 'lab') {
    member(actor, lot.plant);
  }
}

/**
 * 作废既有实物证据（隔离/移交/处置/旧版 recovery/厂内容器清点）。
 * 记录不删除、不隐藏；作废后不再加计，并使后续链上处置失去有效来源。
 */
type EvidenceRow = Entity & {
  lot?: string; voided?: VoidMark; org?: string; fromOrg?: string;
  dispatch?: string; location?: 'plant' | 'destination'; recall?: string;
};

export function voidEvidence(tx: Unit, body: Json): Entity {
  role(tx.actor, 'brand', 'warehouse', 'plant');
  const b = aliased(body, {
    evidence: ['evidence', 'evidenceId', 'id', 'record', 'recordId'],
    kind: ['kind', 'recordKind', 'entity'],
    reason: ['reason', 'basis', 'note'],
  });
  const evidenceId = id(b, 'evidence');
  const reason = text(b, 'reason', 300);
  const kindHint = optionalText(b, 'kind', 20);
  const candidates: Array<{kind: string; row: EvidenceRow}> = [];
  for (const kind of ['isolation', 'handover', 'disposal', 'recovery', 'containment']) {
    if (kindHint && kindHint !== kind &&
        !(kindHint === 'custody' && ['isolation', 'handover', 'disposal'].includes(kind))) {
      continue;
    }
    const row = tx.find<EvidenceRow>(kind, evidenceId);
    if (row) {
      candidates.push({kind, row});
    }
  }
  if (!candidates.length) {
    fail('not_found', '要作废的证据不存在', 404);
  }
  if (candidates.length > 1 && !kindHint) {
    fail('evidence_kind_required', '编号在多类凭据中存在，请用 kind 指定凭据类型', 422);
  }
  const chosen = candidates[0]!;
  const row = chosen.row;
  if (row.voided) {
    fail('evidence_voided', '该证据已经作废');
  }
  if (body.version !== undefined) {
    tx.assertVersion(row, version(body));
  }
  let lot: Lot | undefined;
  if (row.lot) {
    lot = tx.require<Lot>('lot', row.lot);
  }
  // 授权：委托方（批次品牌）或凭据相关保管机构的库房岗位。
  if (tx.actor.role === 'brand') {
    if (!lot || tx.actor.org !== lot.brand) {
      fail('not_found', '记录不存在', 404);
    }
  } else if (tx.actor.role === 'warehouse') {
    const orgs = new Set<string>();
    if (row.org) {
      orgs.add(row.org);
    }
    if (row.fromOrg) {
      orgs.add(row.fromOrg);
    }
    if (lot) {
      orgs.add(lot.plant);
    }
    if (row.dispatch && row.location) {
      const dispatch = tx.find<Dispatch>('dispatch', row.dispatch);
      if (dispatch) {
        orgs.add(dispatch[row.location]);
      }
    }
    if (!orgs.has(tx.actor.org)) {
      fail('forbidden', '只能作废本机构保管或本批次工厂的证据', 403);
    }
  } else {
    if (!lot || tx.actor.org !== lot.plant) {
      fail('not_found', '记录不存在', 404);
    }
  }
  const voided: VoidMark = {at: tx.at, by: tx.actor.id, reason};
  const next = tx.change<EvidenceRow>(chosen.kind, row, {voided});
  tx.audit({kind: 'custody.evidence-voided', subject: row.lot ?? evidenceId,
    orgs: lot ? agreementParties(lot) : [tx.actor.org],
    detail: {kind: chosen.kind, evidence: evidenceId, ...voided}});
  return next;
}
