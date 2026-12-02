import type {View, Entity} from '../core/store.js';
import type {Instant,Json} from '../core/input.js';
import {aliased, id, object, choice, fail} from '../core/input.js';
import type {Lot} from '../plant/lots.js';

export type Scope =
  | {kind: 'lot'; ref: string; segments?: string[]; excludeSegments?: string[]}
  | {kind: 'artwork'; ref: string; segments?: string[]; excludeSegments?: string[]}
  | {kind: 'source'; ref: string; supplier: string; segments?: string[]; excludeSegments?: string[]};

export interface Recall extends Entity {
  brand: string;
  /** 发起通知时的原始范围，范围订正后仍保留，供追溯核对。 */
  originalScope?: Scope;
  scope: Scope;
  reason: string;
  raisedAt: Instant;
  raisedBy: string;
  status: 'active' | 'closed';
  finalLotIds?: string[];
  closed?: {by: string; at: Instant; document: string};
}

function segmentRefs(value: unknown, field: string): string[] {
  if (value === undefined || value === null) {
    return [];
  }
  if (!Array.isArray(value) || value.length < 1 || value.length > 50) {
    fail('invalid_list', '列表长度无效：' + field, 422);
  }
  return value.map((entry, index) => {
    const candidate = typeof entry === 'string' ? entry
      : entry && typeof entry === 'object' ? (entry as Json).segment ?? (entry as Json).ref ?? (entry as Json).id
      : undefined;
    if (typeof candidate !== 'string' || !candidate.trim() || candidate.trim().length > 80 ||
        /[\u0000-\u001f\u007f]/u.test(candidate)) {
      fail('invalid_field', '包装段标识无效：' + field + '[' + index + ']', 422);
    }
    return candidate.trim();
  });
}

function readSegmentRules(scope: Json): Pick<Scope, 'segments' | 'excludeSegments'> {
  const segments = segmentRefs(scope.segments ?? scope.includeSegments, 'segments');
  const excludeSegments = segmentRefs(
    scope.excludeSegments ?? scope.excludes ?? scope.exclude, 'excludeSegments',
  );
  return {
    ...(segments.length ? {segments} : {}),
    ...(excludeSegments.length ? {excludeSegments} : {}),
  };
}

export function readScope(value: unknown): Scope {
  const scope = object(value);
  const kind = choice(scope, 'kind', ['lot', 'artwork', 'source']);
  const ref = id(scope, 'ref');
  const rules = readSegmentRules(scope);
  if (kind === 'source') {
    return {kind, ref, supplier: id(scope, 'supplier'), ...rules};
  }
  return {kind, ref, ...rules};
}

/**
 * 订正命令可以只给排除段（excludes/excludeSegments），在原范围上叠加段级规则，
 * 也可以给一份完整 scope。返回订正后的完整范围。
 */
export function nextScope(current: Scope, body: Json): Scope {
  const normalized = aliased(body, {
    scope: ['scope'],
    excludeSegments: ['excludeSegments', 'excludes', 'exclude', 'excludedSegments'],
    segments: ['segments', 'includeSegments', 'includedSegments'],
  });
  const extraExclude = segmentRefs(normalized.excludeSegments, 'excludeSegments');
  const extraInclude = segmentRefs(normalized.segments, 'segments');
  if (normalized.scope !== undefined) {
    const parsed = readScope(normalized.scope);
    return {
      ...parsed,
      ...(extraInclude.length ? {segments: uniqueStrings([...(parsed.segments ?? []), ...extraInclude])} : {}),
      ...(extraExclude.length ? {excludeSegments: uniqueStrings([...(parsed.excludeSegments ?? []), ...extraExclude])} : {}),
    };
  }
  return {
    ...current,
    ...(extraInclude.length ? {segments: uniqueStrings([...(current.segments ?? []), ...extraInclude])} : {}),
    ...(extraExclude.length ? {excludeSegments: uniqueStrings([...(current.excludeSegments ?? []), ...extraExclude])} : {}),
  };
}

export function uniqueStrings(values: string[]): string[] {
  return [...new Set(values)];
}

/** 实物段是否落在召回的段级口径内：有包含清单时必须命中；排除清单始终优先。 */
export function segmentMatchesScope(scope: Scope, segment: string | undefined): boolean {
  if (segment && scope.excludeSegments?.includes(segment)) {
    return false;
  }
  if (scope.segments?.length) {
    return Boolean(segment && scope.segments.includes(segment));
  }
  return true;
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

export function activeRecallsFor(view: View, lot: Lot): Recall[] {
  return recallsFor(view, lot).filter(item => item.status === 'active');
}
