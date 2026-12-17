import type { ChatClient } from '@/llm';
import type { InterPodClient } from '@/runtime';

/** What a tool handler needs: the model client and the inter-pod channel. */
export interface PodContext {
  client: ChatClient;
  pods: InterPodClient;
  model: string;
}
