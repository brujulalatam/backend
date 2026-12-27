import type { WorkerInfo } from '@/bot/state.store';

export interface JobCount {
  type: string;
  status: string;
  count: number;
  /** When the oldest of them was queued. */
  oldest: string | null;
}

/** How the queue and the workers are, for the operators. */
export interface BotStatus {
  jobs: JobCount[];
  workers: (WorkerInfo & { seenAt: string })[];
}
