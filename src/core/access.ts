import {createHash} from 'node:crypto';
import {fail, id, object, choice, list, text, unique} from './input.js';

const roles = ['registry', 'brand', 'plant', 'lab', 'warehouse', 'regulator'] as const;
export type Role = typeof roles[number];
export interface Actor {
  id: string;
  org: string;
  role: Role;
}

export const digest = (value: string) => createHash('sha256').update(value).digest('hex');

export class Access {
  private readonly actors = new Map<string, Actor>();

  constructor(source: unknown) {
    const values = Array.isArray(source) && source.length === 0 ? [] : list({source}, 'source', 500);
    const records = unique(values.map(value => {
      const row = object(value);
      return {
        actor: {id: id(row, 'id'), org: id(row, 'org'), role: choice(row, 'role', roles)},
        secret: text(row, 'secret', 160),
      };
    }), entry => entry.actor.id);
    for (const entry of records) {
      if (!/^[A-Za-z0-9_-]{24,160}$/.test(entry.secret)) {
        fail('invalid_account', '人员凭据格式无效', 422);
      }
      const key = digest(entry.secret);
      if (this.actors.has(key)) {
        fail('invalid_account', '人员凭据重复', 422);
      }
      this.actors.set(key, Object.freeze(entry.actor));
    }
  }

  authenticate(value: string | undefined): Actor {
    const match = /^Bearer ([A-Za-z0-9_-]{24,160})$/.exec(value ?? '');
    const actor = match?.[1] ? this.actors.get(digest(match[1])) : undefined;
    if (!actor) {
      fail('unauthenticated', '请提供有效凭据', 401);
    }
    return actor;
  }
}

export function role(actor: Actor, ...allowed: readonly Role[]): void {
  if (!allowed.includes(actor.role)) {
    fail('forbidden', '该岗位无权办理此业务', 403);
  }
}

export function member(actor: Actor, ...orgs: readonly string[]): void {
  if (!orgs.includes(actor.org)) {
    fail('not_found', '记录不存在', 404);
  }
}

export function owns(actor: Actor, org: string, ...allowed: Role[]): void {
  role(actor, ...allowed);
  member(actor, org);
}
