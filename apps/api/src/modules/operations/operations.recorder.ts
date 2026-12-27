import type { OperationEntry, OperationRecorder } from '@brujula/http';
import { Injectable, Logger, type OnApplicationBootstrap, type OnApplicationShutdown } from '@nestjs/common';
import { errorMessage } from '@/marketplace/common/py';
import { OperationsStore } from '@/modules/operations/operations.store';

const FLUSH_MS = 2_000;
const FLUSH_SIZE = 200;
/** While the database does not answer, the newest are dropped: the record never fills the memory. */
const MAX_WAITING = 5_000;
const PRUNE_MS = 6 * 60 * 60 * 1_000;
const READ_DAYS = 7;
const WRITE_DAYS = 90;

/** Writes the record of operations in the background. A request never waits for it, nor fails because of it. */
@Injectable()
export class OperationsRecorder implements OperationRecorder, OnApplicationBootstrap, OnApplicationShutdown {
  private readonly logger = new Logger('Operations');
  private waiting: OperationEntry[] = [];
  private timers: NodeJS.Timeout[] = [];

  constructor(private readonly store: OperationsStore) {}

  onApplicationBootstrap(): void {
    this.timers = [setInterval(() => void this.flush(), FLUSH_MS), setInterval(() => void this.prune(), PRUNE_MS)];
    this.timers.forEach((timer) => timer.unref());
    void this.prune();
  }

  async onApplicationShutdown(): Promise<void> {
    this.timers.forEach((timer) => clearInterval(timer));
    await this.flush();
  }

  record(entry: OperationEntry): void {
    if (this.waiting.length < MAX_WAITING) this.waiting.push(entry);
    if (this.waiting.length === FLUSH_SIZE) void this.flush();
  }

  async flush(): Promise<void> {
    if (!this.waiting.length) return;
    const entries = this.waiting;
    this.waiting = [];
    await this.store.insert(entries).catch((error: unknown) => {
      this.logger.warn(`${entries.length} operations were not written: ${errorMessage(error)}`);
      this.waiting = [...entries, ...this.waiting].slice(0, MAX_WAITING);
    });
  }

  private async prune(): Promise<void> {
    await this.store.prune(READ_DAYS, WRITE_DAYS).catch((error: unknown) => this.logger.warn(`Old operations were not deleted: ${errorMessage(error)}`));
  }
}
