import type {Entity, Unit, View} from '../core/store.js';
import {canonical} from '../core/store.js';
import {digest, owns} from '../core/access.js';
import {boundedTime, fail, id, instant, integer, list, object, text, unique, version} from '../core/input.js';
import type {Instant, Json} from '../core/input.js';
import {agreementParties} from '../commission/agreement.js';
import type {Metric} from '../commission/agreement.js';
import {authorities, availableForRelease} from './lots.js';
import type {Lot, PackagingProof} from './lots.js';
import {latestRemedy} from './deviations.js';

type Reading = {name: string; unit: string; value: number};
type Finding = {name: string; reason: 'below' | 'above'; actual: number; bound: number};

export interface Inspection extends Entity {
  lot: string;
  report: string;
  inspector: string;
  collectedAt: Instant;
  recordedAt: Instant;
  readings: Reading[];
  findings: Finding[];
  fingerprint: string;
}

function readingsOf(body: Json, metrics: Metric[]): {readings: Reading[]; findings: Finding[]} {
  const readings = unique(list(body, 'readings', 30).map(value => {
    const row = object(value);
    return {name: id(row, 'name'), unit: text(row, 'unit', 30), value: integer(row, 'value', -1_000_000)};
  }), item => item.name).sort((a, b) => a.name.localeCompare(b.name));
  if (readings.length !== metrics.length) {
    fail('inspection_coverage', '检验记录必须对应委托中的全部检验项', 422);
  }
  const findings = metrics.flatMap<Finding>(metric => {
    const value = readings.find(item => item.name === metric.name);
    if (!value || value.unit !== metric.unit) {
      fail('inspection_metric', '检验项目或单位与签署的检验口径不符', 422);
    }
    if (value.value < metric.minimum) {
      return [{name: metric.name, reason: 'below', actual: value.value, bound: metric.minimum}];
    }
    if (value.value > metric.maximum) {
      return [{name: metric.name, reason: 'above', actual: value.value, bound: metric.maximum}];
    }
    return [];
  });
  return {readings, findings};
}

export function recordInspection(tx: Unit, body: Json): Inspection {
  const lot = tx.require<Lot>('lot', id(body, 'lot'));
  owns(tx.actor, lot.plant, 'lab');
  tx.assertVersion(lot, version(body));
  if (lot.disposition !== 'open') {
    fail('lot_closed', '已处理的批次不能再替换检验依据');
  }
  const {contract} = authorities(tx, lot);
  const collectedAt = instant(body.collectedAt);
  boundedTime(collectedAt, lot.producedAt, tx.at);
  const previous = latestInspection(tx, lot.id);
  if (previous && previous.collectedAt >= collectedAt) {
    fail('inspection_order', '复检取样必须晚于已有报告的取样时间');
  }
  const {readings, findings} = readingsOf(body, contract.terms.metrics);
  const report = id(body, 'report');
  if (tx.all<Inspection>('inspection').some(item => item.report === report &&
      tx.require<Lot>('lot', item.lot).plant === lot.plant)) {
    fail('inspection_report_used', '该工厂已使用这个出厂检验报告编号');
  }
  const fingerprint = digest(canonical({lot: lot.id, report, collectedAt, readings}));
  const item = tx.insert<Inspection>('inspection', {
    id: id(body, 'inspection'), revision: 1, lot: lot.id, report, inspector: tx.actor.id, collectedAt,
    recordedAt: tx.at, readings, findings, fingerprint,
  });
  tx.change('lot', lot, {});
  tx.audit({kind: 'lot.inspected', subject: lot.id, orgs: agreementParties(lot),
    detail: {inspection: item.id, report, collectedAt, findings}});
  return item;
}

function latestInspection(view: View, lot: string): Inspection | undefined {
  return view.all<Inspection>('inspection').filter(item => item.lot === lot)
    .sort((a, b) => a.collectedAt.localeCompare(b.collectedAt)).at(-1);
}

export function releaseLot(tx: Unit, body: Json): Lot {
  const lot = tx.require<Lot>('lot', id(body, 'lot'));
  owns(tx.actor, lot.brand, 'brand');
  tx.assertVersion(lot, version(body));
  if (lot.disposition !== 'open') {
    fail('lot_closed', '当前批次不能放行');
  }
  availableForRelease(tx, lot, tx.at);
  const inspection = latestInspection(tx, lot.id);
  if (!inspection || inspection.id !== id(body, 'inspection') ||
      inspection.fingerprint !== text(body, 'inspectionFingerprint') || inspection.findings.length) {
    fail('inspection_conflict', '只有当前合格的出厂检验报告可以作为放行依据');
  }
  const remediedAt = latestRemedy(tx, lot.id);
  if (remediedAt && inspection.collectedAt < remediedAt) {
    fail('inspection_before_remedy', '整改前的检验结果不能作为放行依据');
  }
  const proof = tx.require<PackagingProof>('packaging', id(body, 'packagingProof'));
  if (proof.lot !== lot.id || proof.artworkFingerprint !== lot.artworkFingerprint || proof.applied !== lot.produced) {
    fail('packaging_conflict', '包装清点必须对应本批实贴标签和数量');
  }
  if (remediedAt && proof.witnessedAt < remediedAt) {
    fail('packaging_before_remedy', '整改后需要再次确认实贴和清点');
  }
  const release = {at: tx.at, by: tx.actor.id, inspection: inspection.id, packagingProof: proof.id};
  const next = tx.change('lot', lot, {disposition: 'released', release});
  tx.audit({kind: 'lot.released', subject: lot.id, orgs: agreementParties(lot), detail: release});
  return next;
}

export function clearanceSummary(view: View, lot: Lot) {
  const inspections = view.all<Inspection>('inspection').filter(row => row.lot === lot.id)
    .sort((left, right) => left.collectedAt.localeCompare(right.collectedAt));
  const packaging = view.all<PackagingProof>('packaging').filter(row => row.lot === lot.id)
    .sort((left, right) => left.witnessedAt.localeCompare(right.witnessedAt));
  const latest = inspections.at(-1);
  return {
    lastResult: !latest ? 'pending' : latest.findings.length ? 'failed' : 'passed',
    claim: lot.release ?? lot.rejection ?? null,
    inspections, packaging,
  };
}
