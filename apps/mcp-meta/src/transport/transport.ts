import type { Context } from '@/common/context';
import type { Request, Response } from '@/jsonrpc/jsonrpc';

/** Anything that turns a JSON-RPC request into a response (undefined for notifications). */
export interface RpcHandler {
  handle(ctx: Context, req: Request): Promise<Response | undefined>;
}

export interface Transport {
  /** Serves until the context is done or the input ends. */
  start(ctx: Context, handler: RpcHandler): Promise<void>;
  shutdown(ctx: Context): Promise<void>;
}
