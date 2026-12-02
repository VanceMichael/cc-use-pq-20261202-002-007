export class DeskError extends Error {
  constructor(readonly code: string, message: string, readonly status: number) {
    super(message);
  }
}

export function fail(code: string, message: string, status = 409): never {
  throw new DeskError(code, message, status);
}

export type Json = Record<string, unknown>;
export type Instant = string;

export function object(value: unknown): Json {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    fail('invalid_input', '需要 JSON 对象', 400);
  }
  return value as Json;
}

export function text(row: Json, key: string, max = 180): string {
  const value = row[key];
  if (typeof value !== 'string' || !value.trim() || value.length > max ||
      /[\u0000-\u001f\u007f]/u.test(value)) {
    fail('invalid_field', '字段无效：' + key, 422);
  }
  return value.trim();
}

export function id(row: Json, field: string): string {
  const value = text(row, field, 80);
  if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,79}$/.test(value)) {
    fail('invalid_identifier', '编号格式无效：' + field, 422);
  }
  return value;
}

export function optionalText(row: Json, key: string, max = 180): string | undefined {
  const value = row[key];
  if (value === undefined || value === null) {
    return undefined;
  }
  if (typeof value !== 'string' || !value.trim() || value.length > max ||
      /[\u0000-\u001f\u007f]/u.test(value)) {
    fail('invalid_field', '字段无效：' + key, 422);
  }
  return value.trim();
}

export function optionalId(row: Json, field: string): string | undefined {
  const value = optionalText(row, field, 80);
  if (value === undefined) {
    return undefined;
  }
  if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,79}$/.test(value)) {
    fail('invalid_identifier', '编号格式无效：' + field, 422);
  }
  return value;
}

/** Accept a canonical field plus legacy/alias spellings from request bodies. */
export function aliased(body: Json, spec: Record<string, readonly string[]>): Json {
  const out: Json = {...body};
  for (const [canonical, names] of Object.entries(spec)) {
    if (out[canonical] !== undefined && out[canonical] !== null && out[canonical] !== '') {
      continue;
    }
    for (const name of names) {
      const value = body[name];
      if (value !== undefined && value !== null && value !== '') {
        out[canonical] = value;
        break;
      }
    }
  }
  return out;
}

export function stringList(value: unknown, field: string, max = 50): string[] {
  if (value === undefined || value === null) {
    return [];
  }
  const rows = list({[field]: value}, field, max);
  return rows.map((entry, index) => {
    if (typeof entry !== 'string' || !entry.trim() || entry.trim().length > 80 ||
        /[\u0000-\u001f\u007f]/u.test(entry)) {
      fail('invalid_field', '列表项无效：' + field + '[' + index + ']', 422);
    }
    return entry.trim();
  });
}

export function integer(row: Json, field: string, low = 1, high = 1_000_000): number {
  const value = row[field];
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < low || value > high) {
    fail('invalid_number', '整数超出范围：' + field, 422);
  }
  return value;
}

export function choice<T extends string>(row: Json, field: string, allowed: readonly T[]): T {
  const value = text(row, field);
  const found = allowed.find(candidate => candidate === value);
  if (!found) {
    fail('invalid_choice', '选项无效：' + field, 422);
  }
  return found;
}

export function list(row: Json, field: string, max = 100): unknown[] {
  const value = row[field];
  if (!Array.isArray(value) || value.length < 1 || value.length > max) {
    fail('invalid_list', '列表长度无效：' + field, 422);
  }
  return value;
}

export function unique<T>(rows: T[], key: (item: T) => string): T[] {
  if (new Set(rows.map(key)).size !== rows.length) {
    fail('duplicate_entry', '列表内存在重复编号', 422);
  }
  return rows;
}

export function instant(value: unknown): Instant {
  if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value) ||
      !Number.isFinite(Date.parse(value)) || new Date(value).toISOString() !== value) {
    fail('invalid_time', '时间必须为含毫秒的 UTC ISO 时间', 422);
  }
  return value;
}

export function day(value: unknown): string {
  if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\d$/.test(value)) {
    fail('invalid_date', '日期必须为 YYYY-MM-DD', 422);
  }
  return instant(value + 'T00:00:00.000Z').slice(0, 10);
}

export function boundedTime(at: Instant, earliest: Instant, latest: Instant): void {
  if (at < earliest || at > latest) {
    fail('time_window', '实际发生时间超出可登记区间', 422);
  }
}

export function utcDay(at: Instant, offsetMinutes: number): string {
  return new Date(Date.parse(at) + offsetMinutes * 60_000).toISOString().slice(0, 10);
}

export function datePlus(date: string, amount: number): string {
  return new Date(Date.parse(date + 'T00:00:00.000Z') + amount * 86_400_000).toISOString().slice(0, 10);
}

export function range(from: unknown, until: unknown, maxDays = 366) {
  const start = instant(from);
  const end = instant(until);
  if (start >= end || Date.parse(end) - Date.parse(start) > maxDays * 86_400_000) {
    fail('invalid_range', '查询时间区间无效', 422);
  }
  return {from: start, until: end};
}

export function version(row: Json): number {
  return integer(row, 'version', 1, Number.MAX_SAFE_INTEGER);
}

