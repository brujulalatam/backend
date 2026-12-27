import type { Caller } from '@/endpoints/request';

/** One call to the API, as the record keeps it: no bodies, addresses or personal data, only identifiers. */
export interface OperationEntry {
  requestId: string;
  /** `payments.create`. */
  operation: string;
  method: string;
  caller: Caller | null;
  /** What it was about: the identifiers of the address. */
  target: string | null;
  status: number;
  code: string;
  durationMs: number;
  at: Date;
}

/** Who writes the record. The API sets one; without it nothing is recorded. */
export interface OperationRecorder {
  record(entry: OperationEntry): void;
}

export const OPERATION_RECORDER = Symbol('OPERATION_RECORDER');
