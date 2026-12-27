import { Logger } from '@nestjs/common';
import { ApiError, type ErrorCode, ERROR_CODES, type RawAnswer } from '@brujula/http';
import type { Response } from 'express';
import { errorWithType } from '@/marketplace/common/py';

/** One event of a stream, in the `data:` line of `text/event-stream`. */
export interface StreamEvent {
  type: 'log' | 'progress' | 'tool_call' | 'delivered' | 'complete' | 'error';
  message: string;
  /** Only in an `error`: one of the codes of the API. */
  code?: ErrorCode;
  data: unknown;
  at: string;
}

/** An answer that arrives in parts while the work goes on. Whoever stops listening does not stop the work. */
export class EventStream {
  private static readonly logger = new Logger('EventStream');

  private constructor(private readonly response: Response) {}

  /** Opens the stream, runs the work and closes it. Work that breaks ends in an `error` event. */
  static async run(response: Response, work: (stream: EventStream) => Promise<void>): Promise<void> {
    response.status(200);
    response.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    response.setHeader('Cache-Control', 'no-cache');
    // Or nginx would hold the events back until its buffer is full.
    response.setHeader('X-Accel-Buffering', 'no');
    response.flushHeaders();
    const stream = new EventStream(response);
    await work(stream).catch((error: unknown) => {
      if (error instanceof ApiError) return stream.fail(error.code, error.data);
      EventStream.logger.error(errorWithType(error));
      stream.fail('internal_error');
    });
    response.end();
  }

  send(type: Exclude<StreamEvent['type'], 'error'>, message: string, data: unknown = null): void {
    this.write({ type, message, data, at: new Date().toISOString() });
  }

  fail(code: ErrorCode, data: unknown = null): void {
    this.write({ type: 'error', code, message: ERROR_CODES[code].message, data, at: new Date().toISOString() });
  }

  private write(event: StreamEvent): void {
    if (!this.response.writableEnded && !this.response.destroyed) this.response.write(`data: ${JSON.stringify(event)}\n\n`);
  }
}

/** How a stream is documented. */
export function eventStream(events: string, last: Pick<StreamEvent, 'message' | 'data'>): RawAnswer {
  const event: StreamEvent = { type: 'complete', ...last, at: '2026-12-27T14:05:00.000Z' };
  return {
    contentType: 'text/event-stream',
    description: `${events} Each event is a \`data:\` line with \`{ type, message, data, at }\`; an \`error\` also has a \`code\`.`,
    example: `data: ${JSON.stringify(event)}\n\n`,
  };
}
