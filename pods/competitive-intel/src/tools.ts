import type { PodContext } from '@/context';
import { handleIntel } from '@/intel';

export type ToolHandler = (ctx: PodContext, params: unknown) => Promise<unknown>;

/** The agent name reported by `ping`. */
export const AGENT = 'competitive-intel';

/** Tool name → handler. `ping` is answered by the request handler itself. */
export const TOOLS = new Map<string, ToolHandler>([['intel', handleIntel]]);
