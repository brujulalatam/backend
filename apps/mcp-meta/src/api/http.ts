import type { IncomingMessage, ServerResponse } from 'node:http';
import { Context } from '@/common/context';
import { decodeFirstJson } from '@/common/go-json';

/** Per-request state the Go server kept in r.Context() and r.RemoteAddr. */
interface RequestState {
  ctx: Context;
  /** Client IP used for the auth fail tracker, the /metrics gate and logs. */
  ip: string;
  /** "ip:port" as Go's r.RemoteAddr. */
  remoteAddr: string;
}

const STATE = Symbol('mcpMetaRequestState');

type StatefulRequest = IncomingMessage & { [STATE]?: RequestState };

function normalizeIp(addr: string | undefined): string {
  if (!addr) return '';
  return addr.startsWith('::ffff:') && addr.includes('.') ? addr.slice('::ffff:'.length) : addr;
}

function firstHeader(req: IncomingMessage, name: string): string {
  const v = req.headers[name];
  if (Array.isArray(v)) return v[0] ?? '';
  return v ?? '';
}

/**
 * Creates the request context, cancelled when the response closes (Go cancels r.Context() when the client goes away or
 * the handler returns). With trustProxy the client IP comes from X-Real-IP or the last X-Forwarded-For hop.
 */
export function initRequestState(req: IncomingMessage, res: ServerResponse, trustProxy: boolean): RequestState {
  const [ctx, cancel] = Context.background().withCancel();
  res.once('close', cancel);
  const socketIp = normalizeIp(req.socket.remoteAddress);
  const port = req.socket.remotePort ?? 0;
  let ip = socketIp;
  if (trustProxy) {
    const realIp = firstHeader(req, 'x-real-ip').trim();
    const forwarded = firstHeader(req, 'x-forwarded-for')
      .split(',')
      .map((s) => s.trim())
      .filter((s) => s !== '');
    if (realIp !== '') ip = realIp;
    else if (forwarded.length > 0) ip = forwarded[forwarded.length - 1];
  }
  const remoteAddr = socketIp.includes(':') ? `[${socketIp}]:${port}` : `${socketIp}:${port}`;
  const state: RequestState = { ctx, ip, remoteAddr };
  (req as StatefulRequest)[STATE] = state;
  return state;
}

function state(req: IncomingMessage): RequestState {
  const s = (req as StatefulRequest)[STATE];
  if (!s) throw new Error('request state not initialized');
  return s;
}

export function requestContext(req: IncomingMessage): Context {
  return state(req).ctx;
}

export function setRequestContext(req: IncomingMessage, ctx: Context): void {
  state(req).ctx = ctx;
}

export function clientIp(req: IncomingMessage): string {
  return state(req).ip;
}

export function remoteAddr(req: IncomingMessage): string {
  return state(req).remoteAddr;
}

/** r.URL.Path: the decoded path without the query. */
export function urlPath(req: IncomingMessage): string {
  const raw = (req.url ?? '/').split('?')[0];
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

/** The escaped path, used for Go's path cleaning. */
export function rawPath(req: IncomingMessage): string {
  return (req.url ?? '/').split('?')[0];
}

export function rawQuery(req: IncomingMessage): string {
  const url = req.url ?? '/';
  const i = url.indexOf('?');
  return i < 0 ? '' : url.slice(i + 1);
}

/** r.URL.Query().Get(name). */
export function queryParam(req: IncomingMessage, name: string): string {
  return new URLSearchParams(rawQuery(req)).get(name) ?? '';
}

export async function readBody(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks);
}

/** The Go server's parseJSON: decodes the first JSON value of the body. */
export async function readJsonBody(req: IncomingMessage): Promise<unknown> {
  return decodeFirstJson((await readBody(req)).toString('utf8'));
}

export function header(req: IncomingMessage, name: string): string {
  return firstHeader(req, name.toLowerCase());
}
