import {DatabaseSync} from 'node:sqlite';
import {mkdirSync} from 'node:fs';
import {dirname} from 'node:path';
import {digest} from './access.js';
import type {Actor} from './access.js';
import {fail} from './input.js';
import type {Instant} from './input.js';

export interface Entity {
  id: string;
  revision: number;
}

export interface Event {
  sequence: number;
  kind: string;
  subject: string;
  orgs: string[];
  actor: string;
  at: Instant;
  detail: Record<string, unknown>;
}

type Audit = Omit<Event, 'sequence' | 'actor' | 'at'>;
type Stored = {revision: number; payload: string};
type Receipt = {intent: string; response: string};

function parse<T>(json: string): T {
  return JSON.parse(json) as T;
}

export function canonical(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return '[' + value.map(canonical).join(',') + ']';
  }
  return '{' + Object.entries(value)
    .sort(([a], [b]) => a < b ? -1 : a === b ? 0 : 1)
    .map(([key, entry]) => JSON.stringify(key) + ':' + canonical(entry))
    .join(',') + '}';
}

export class View {
  constructor(protected readonly db: DatabaseSync) {}

  find<T extends Entity>(kind: string, id: string): T | undefined {
    const row = this.db.prepare('SELECT payload FROM entities WHERE kind=? AND id=?').get(kind, id) as Stored | undefined;
    return row && parse<T>(row.payload);
  }

  require<T extends Entity>(kind: string, key: string): T {
    const value = this.find<T>(kind, key);
    if (!value) {
      fail('not_found', '记录不存在', 404);
    }
    return value;
  }

  all<T extends Entity>(kind: string): T[] {
    const rows = this.db.prepare('SELECT payload FROM entities WHERE kind=? ORDER BY id').all(kind) as Stored[];
    return rows.map(row => parse<T>(row.payload));
  }

  activity(subject: string, after: number, limit: number, org: string): Event[] {
    const rows = this.db.prepare(`
      SELECT a.sequence,a.kind,a.subject,a.actor,a.at,a.payload
      FROM events a JOIN event_parties p ON p.sequence=a.sequence
      WHERE p.org=? AND a.subject=? AND a.sequence>? ORDER BY a.sequence LIMIT ?
    `).all(org, subject, after, limit);
    return rows.map(row => ({
      sequence: Number(row.sequence), kind: String(row.kind), subject: String(row.subject),
      actor: String(row.actor), at: String(row.at), orgs: [org],
      detail: parse(String(row.payload)),
    }));
  }
}

export class Unit extends View {
  private recorded = 0;

  constructor(db: DatabaseSync, readonly actor: Actor, readonly at: Instant) {
    super(db);
  }

  assertVersion(current: Entity, expected: number): void {
    if (current.revision !== expected) {
      fail('stale_revision', '记录已变化，请重新获取版本');
    }
  }

  insert<T extends Entity>(kind: string, row: T): T {
    const result = this.db.prepare(
      'INSERT INTO entities(kind,id,revision,payload) VALUES(?,?,?,?) ON CONFLICT(kind,id) DO NOTHING',
    ).run(kind, row.id, row.revision, JSON.stringify(row));
    if (result.changes !== 1) {
      fail('already_exists', '编号已登记');
    }
    return row;
  }

  change<T extends Entity>(kind: string, previous: T, patch: Partial<Omit<T, 'id' | 'revision'>>): T {
    const next = {...previous, ...patch, revision: previous.revision + 1};
    const result = this.db.prepare(
      'UPDATE entities SET revision=?,payload=? WHERE kind=? AND id=? AND revision=?',
    ).run(next.revision, JSON.stringify(next), kind, previous.id, previous.revision);
    if (result.changes !== 1) {
      fail('stale_revision', '同一记录已有新版本');
    }
    return next;
  }

  audit(value: Audit): void {
    const result = this.db.prepare('INSERT INTO events(kind,subject,actor,at,payload) VALUES(?,?,?,?,?)')
      .run(value.kind, value.subject, this.actor.id, this.at, JSON.stringify(value.detail));
    const addOrg = this.db.prepare('INSERT INTO event_parties(sequence,org) VALUES(?,?)');
    for (const org of new Set(value.orgs)) {
      addOrg.run(result.lastInsertRowid, org);
    }
    this.recorded += 1;
  }

  requireAudit(): void {
    if (!this.recorded) {
      throw new Error('业务写入缺少审计事件');
    }
  }
}

export class Store {
  private readonly db: DatabaseSync;

  constructor(path: string) {
    if (path !== ':memory:') {
      mkdirSync(dirname(path), {recursive: true, mode: 0o700});
    }
    this.db = new DatabaseSync(path);
    this.db.exec(`
      PRAGMA busy_timeout=5000;
      PRAGMA foreign_keys=ON;
      PRAGMA journal_mode=WAL;
      PRAGMA synchronous=FULL;
      CREATE TABLE IF NOT EXISTS entities (
        kind TEXT NOT NULL,
        id TEXT NOT NULL,
        revision INTEGER NOT NULL CHECK(revision > 0),
        payload TEXT NOT NULL,
        PRIMARY KEY(kind,id)
      );
      CREATE TABLE IF NOT EXISTS events (
        sequence INTEGER PRIMARY KEY AUTOINCREMENT,
        kind TEXT NOT NULL,
        subject TEXT NOT NULL,
        actor TEXT NOT NULL,
        at TEXT NOT NULL,
        payload TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS events_subject ON events(subject,sequence);
      CREATE TABLE IF NOT EXISTS event_parties (
        sequence INTEGER NOT NULL REFERENCES events(sequence),
        org TEXT NOT NULL,
        PRIMARY KEY(sequence,org)
      );
      CREATE TABLE IF NOT EXISTS receipts (
        actor TEXT NOT NULL,
        request_key TEXT NOT NULL,
        intent TEXT NOT NULL,
        response TEXT NOT NULL,
        PRIMARY KEY(actor,request_key)
      );
    `);
  }

  read<T>(query: (view: View) => T): T {
    this.db.exec('BEGIN');
    try {
      const result = query(new View(this.db));
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  execute<T>(actor: Actor, at: Instant, key: string, command: string, input: unknown, action: (tx: Unit) => T): T {
    const identity = canonical([actor.org, actor.role, actor.id]);
    const intent = digest(canonical({command, input}));
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const receipt = this.db.prepare('SELECT intent,response FROM receipts WHERE actor=? AND request_key=?')
        .get(identity, key) as Receipt | undefined;
      if (receipt) {
        if (receipt.intent !== intent) {
          fail('request_conflict', '该请求编号已用于其他内容');
        }
        this.db.exec('COMMIT');
        return parse(receipt.response);
      }
      const tx = new Unit(this.db, actor, at);
      const result = action(tx);
      tx.requireAudit();
      this.db.prepare('INSERT INTO receipts(actor,request_key,intent,response) VALUES(?,?,?,?)')
        .run(identity, key, intent, JSON.stringify(result));
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  close() {
    this.db.close();
  }
}
