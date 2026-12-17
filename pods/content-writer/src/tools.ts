import type { PodContext } from '@/context';
import { handleWrite } from '@/write';

export type ToolHandler = (ctx: PodContext, params: unknown) => Promise<unknown>;

/** The agent name reported by `ping`. */
export const AGENT = 'content-writer';

/** Tool name → handler. `ping` is answered by the request handler itself. */
export const TOOLS = new Map<string, ToolHandler>([['write', handleWrite]]);
