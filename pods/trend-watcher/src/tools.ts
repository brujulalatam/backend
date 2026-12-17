import type { PodContext } from '@/context';
import { handleWatch } from '@/watch';

export type ToolHandler = (ctx: PodContext, params: unknown) => Promise<unknown>;

/** The agent name reported by `ping`. */
export const AGENT = 'trend-watcher';

/** Tool name → handler. `ping` is answered by the request handler itself. */
export const TOOLS = new Map<string, ToolHandler>([['watch', handleWatch]]);
