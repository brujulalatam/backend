import { loadConfig } from '@/config';
import { buildStore, processLine } from '@/handlers';
import { type ResearchKnowledgeStore } from '@/knowledge-store';
import { runLineLoop, writeLine } from '@/stdio';

/** Hebbian knowledge pod: JSON-RPC 2.0 over stdio, one request at a time. */
export function runPod(): void {
  let store: ResearchKnowledgeStore | undefined;
  const ready = buildStore(loadConfig()).then((built) => {
    store = built;
  });
  runLineLoop(async (line) => {
    const response = await processLine(store as ResearchKnowledgeStore, line);
    if (response) writeLine(response);
  }, ready);
}
