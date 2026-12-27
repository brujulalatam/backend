import type { Page } from '@brujula/http';

export type CallerKind = 'wallet' | 'person' | 'bot';

/** One call to the API: who did what, and how it ended. Never what was sent or answered. */
export interface Operation {
  id: string;
  request_id: string;
  operation: string;
  method: string;
  caller: { kind: CallerKind; id: string } | null;
  target: string | null;
  status: number;
  code: string;
  duration_ms: number;
  at: string;
}

export interface OperationFilters {
  operation?: string;
  caller?: string;
  target?: string;
  code?: string;
  failed?: boolean;
  since?: string;
  until?: string;
}

export type OperationsPage = Page<Operation>;

export interface OperationSummary {
  operation: string;
  calls: number;
  failed: number;
  average_ms: number;
  slowest_ms: number;
  last_at: string;
}
