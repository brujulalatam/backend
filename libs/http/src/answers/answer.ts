import type { ErrorCode, SuccessCode } from '@/answers/catalogue';

/** The one form of every answer, when it goes well and when it does not. */
export interface Answer<T> {
  /** The HTTP status. */
  status: number;
  /** What happened, for whoever develops, in English. */
  message: string;
  /** For programs: an app decides and translates by it, never by `message`. */
  code: SuccessCode | ErrorCode;
  /** What was asked for. In a refusal, null or what explains it. */
  data: T;
}

/** One field that is missing or not valid. */
export interface FieldError {
  /** Where it is, with dots: `shares.0.handle`. */
  field: string;
  code: string;
  message: string;
}

/** A page of a list. */
export interface Page<T> {
  items: T[];
  /** How many there are in total. */
  total: number;
  limit: number;
  offset: number;
}

export function pageOf<T>(items: T[], total: number, window: { limit: number; offset: number }): Page<T> {
  return { items, total, limit: window.limit, offset: window.offset };
}
