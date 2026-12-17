import type { PlannerConfig } from '@/config';
import type { ChatClient } from '@/llm';

/** What a tool handler needs: the model client and the planner settings. */
export interface PodContext {
  client: ChatClient;
  config: PlannerConfig;
}
