import type { Request } from 'express';
import type { ErrorCode, SuccessCode } from '@/answers/catalogue';
import type { AnyEndpoint } from '@/endpoints/endpoint';

/** Who made a call: a wallet, a person signed in with GitHub, or the bot. Only an identifier, never a name. */
export interface Caller {
  kind: 'wallet' | 'person' | 'bot';
  id: string;
}

/** What the API knows about the request it is answering. */
export interface CallState {
  requestId: string;
  startedAt: number;
  /** Set once the request reached an endpoint. */
  endpoint?: AnyEndpoint;
  /** The operation's name in the record: `payments.create`. */
  operation?: string;
  caller?: Caller;
  /** The code of the answer. */
  code?: SuccessCode | ErrorCode;
  /** What was sent, already checked against the endpoint's schemas. */
  input?: { params: unknown; query: unknown; body: unknown };
}

export type ApiRequest = Request & { api?: CallState; rawBody?: Buffer };

export function callOf(request: Request): CallState {
  const typed = request as ApiRequest;
  typed.api ??= { requestId: '', startedAt: Date.now() };
  return typed.api;
}

/** Guards call it once they know who is asking, for the record of operations. */
export function setCaller(request: Request, caller: Caller): void {
  callOf(request).caller = caller;
}

/** `Authorization: Bearer <token>`, or null. */
export function bearerToken(request: Pick<Request, 'headers'>): string | null {
  const header = request.headers.authorization;
  if (typeof header !== 'string') return null;
  return /^Bearer\s+(\S+)$/i.exec(header.trim())?.[1] ?? null;
}
