import type { PodContext } from '@/context';
import { handleResearch } from '@/research';

export type ToolHandler = (ctx: PodContext, params: unknown) => Promise<unknown>;

/** The agent name reported by `ping`. */
export const AGENT = 'research-agent';

/** Tool name → handler. `ping` is answered by the request handler itself. */
export const TOOLS = new Map<string, ToolHandler>([['research', handleResearch]]);
