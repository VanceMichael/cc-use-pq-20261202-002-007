import {createServer} from 'node:http';
import type {IncomingMessage, ServerResponse} from 'node:http';
import {Access} from './access.js';
import type {Actor} from './access.js';
import {DeskError, fail, id, instant, object} from './input.js';
import type {Instant,Json} from './input.js';
import type {Store, Unit, View} from './store.js';

type Command = (tx: Unit, input: Json) => unknown;
type Query = (view: View, actor: Actor, key: string, search: URLSearchParams, now: Instant) => unknown;
type PublicQuery = (view: View, key: string) => unknown;

export interface Routes {
  commands: Readonly<Record<string, Command>>;
  queries: Readonly<Record<string, Query>>;
  publicQueries: Readonly<Record<string, PublicQuery>>;
}

function response(res: ServerResponse, code: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(payload);
}

async function jsonBody(req: IncomingMessage): Promise<Json> {
  const header = req.headers['content-type']?.split(';')[0]?.trim().toLowerCase();
  if (header !== 'application/json') {
    req.resume();
    fail('content_type', '写入请求必须为 application/json', 415);
  }
  const maximum = 256 * 1024;
  const size = Number(req.headers['content-length']);
  if (Number.isFinite(size) && size > maximum) {
    req.resume();
    fail('body_limit', '请求超出允许大小', 413);
  }
  let count = 0;
  let overflow = false;
  const chunks: Buffer[] = [];
  for await (const entry of req) {
    const bytes = Buffer.isBuffer(entry) ? entry : Buffer.from(entry);
    count += bytes.length;
    if (count > maximum) {
      overflow = true;
    } else {
      chunks.push(bytes);
    }
  }
  if (overflow) {
    fail('body_limit', '请求超出允许大小', 413);
  }
  let value: unknown;
  try {
    value = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    fail('invalid_json', '请求正文不是有效的 JSON', 400);
  }
  return object(value);
}

function lookup<T>(table: Readonly<Record<string, T>>, key: string): T {
  if (!Object.hasOwn(table, key)) {
    fail('route_not_found', '没有对应的办理入口', 404);
  }
  return table[key]!;
}

export function pageArguments(search: URLSearchParams): {after: number; limit: number} {
  const after = search.get('after') ?? '0';
  const limit = search.get('limit') ?? '30';
  if (!/^\d{1,15}$/.test(after) || !/^\d{1,3}$/.test(limit) ||
      Number(limit) < 1 || Number(limit) > 100) {
    fail('invalid_page', '历史查询游标或页大小无效', 422);
  }
  return {after: Number(after), limit: Number(limit)};
}

function pieces(value: string): string[] {
  try {
    const parts = value.split('/').slice(1).map(decodeURIComponent);
    if (parts.some(part => part.includes('/') || part.length > 150)) {
      fail('route_not_found', '路径格式无效', 404);
    }
    return parts;
  } catch (error) {
    if (error instanceof DeskError) {
      throw error;
    }
    fail('route_not_found', '路径格式无效', 404);
  }
}

export function api(store: Store, access: Access, routes: Routes, clock: () => Instant) {
  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (req.method === 'GET' && url.pathname === '/health') {
        return response(res, 200, {service: 'commissioned-lot-desk', ready: true});
      }
      const [group, name = '', key = '', ...extra] = pieces(url.pathname);
      if (extra.length) {
        fail('route_not_found', '没有对应的办理入口', 404);
      }
      if (req.method === 'GET' && group === 'trace' && key) {
        const action = lookup(routes.publicQueries, name);
        return response(res, 200, store.read(view => action(view, key)));
      }
      if (req.method === 'POST' && group === 'commands' && !key) {
        const actor = access.authenticate(req.headers.authorization);
        const action = lookup(routes.commands, name);
        const {request, ...input} = await jsonBody(req);
        const requestId = id({request}, 'request');
        const at = instant(clock());
        const result = store.execute(actor, at, requestId, name, input, tx => action(tx, input));
        return response(res, 200, result);
      }
      if (req.method === 'GET' && group === 'desk') {
        const actor = access.authenticate(req.headers.authorization);
        const action = lookup(routes.queries, name);
        const at = instant(clock());
        return response(res, 200, store.read(view => action(view, actor, key, url.searchParams, at)));
      }
      fail('route_not_found', '没有对应的办理入口', 404);
    } catch(error) {
      if (error instanceof DeskError) {
        return response(res, error.status, {error: error.code, message: error.message});
      }
      console.error(error instanceof Error ? error.message : '运行失败');
      return response(res, 500, {error: 'internal', message: '办理失败，记录未变更'});
    }
  });
  server.requestTimeout = 15_000;
  server.headersTimeout = 10_000;
  return server;
}
