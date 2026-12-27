import { Inject, Injectable, Logger } from '@nestjs/common';
import type { RecordReader } from '@/ledger/record-reader';
import { reportDigest } from '@/reports/report';
import type { StoredReport } from '@/reports/reports.store';
import { RECORD_READER } from '@/tokens';
import type { AnchorCheck } from '@/types';

const CACHE_MS = 5 * 60_000;
const MAX_CACHED = 1000;

/**
 * Whether a finished report still says what the bot recorded on Stellar: the stored ledger key is read
 * from the PR-state contract and its digest compared with the report's (Lyzard's report page check).
 */
@Injectable()
export class AnchorService {
  private readonly logger = new Logger('CodeReviewAnchor');
  private readonly cache = new Map<string, { at: number; check: AnchorCheck }>();

  constructor(@Inject(RECORD_READER) private readonly reader: RecordReader | null) {}

  async check(stored: StoredReport): Promise<AnchorCheck> {
    const { report, ledgerKey } = stored;
    if (report.status !== 'done' || !report.result) return null;
    if (!this.reader || !ledgerKey) return 'unrecorded';
    // Keyed by the digest too: a report changed in the database is checked again at once.
    const digest = reportDigest(report);
    const cacheKey = `${report.id}:${ledgerKey}:${digest}`;
    const cached = this.cache.get(cacheKey);
    if (cached && Date.now() - cached.at < CACHE_MS) return cached.check;
    const record = await this.reader.read(Buffer.from(ledgerKey, 'hex')).catch((error: Error) => {
      this.logger.warn(`could not read the record of report ${report.id} on the ledger: ${error.message}`);
      return undefined;
    });
    if (record === undefined) return null;
    const check: AnchorCheck = !record ? 'unrecorded' : record.digest === digest ? 'verified' : 'mismatch';
    this.cache.set(cacheKey, { at: Date.now(), check });
    if (this.cache.size > MAX_CACHED) this.cache.delete(this.cache.keys().next().value!);
    return check;
  }
}
