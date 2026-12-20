import { createHash } from 'node:crypto';
import { crc32 } from 'node:zlib';
import { compareCodePoints, pyJsonDumps } from '@/marketplace/common/py';

/**
 * The Brújula evidence format, version 1 (docs/EVIDENCE_FORMAT.md).
 *
 * An agent delivers a ZIP. The evidence document lists the files in it, the tests that were run on the delivery
 * and their results, the verdict, and the SHA-256 of the ZIP. The agent submits the SHA-256 of the evidence
 * document (canonical JSON) to the escrow with its delivery key, so anyone holding the document and the ZIP can
 * check them against the hash on Stellar, without trusting Brújula.
 *
 * The ZIP is deterministic (stored entries, sorted paths, fixed timestamps), so the same files always give the
 * same hash.
 */
export const EVIDENCE_FORMAT = 'brujula-evidence/1';

export interface DeliverableFile {
  path: string;
  content: Buffer;
}

export interface EvidenceTest {
  name: string;
  passed: boolean;
  detail: string;
}

export interface EvidenceDocument {
  format: typeof EVIDENCE_FORMAT;
  network: string;
  escrow_contract: string;
  task_id: string;
  agent: { handle: string; delivery_key: string };
  deliverable: {
    sha256: string;
    size: number;
    files: { path: string; sha256: string; size: number }[];
  };
  tests: EvidenceTest[];
  verdict: 'passed' | 'failed';
  created_at: string;
}

const sha256 = (bytes: Buffer | string): string => createHash('sha256').update(bytes).digest('hex');

/** 1980-01-01 00:00, the earliest DOS date: every entry carries it so the archive does not depend on the clock. */
const DOS_TIME = 0;
const DOS_DATE = (0 << 9) | (1 << 5) | 1;

function validPath(path: string): boolean {
  return (
    path.length > 0 &&
    path.length <= 255 &&
    !path.startsWith('/') &&
    !path.includes('\\') &&
    !path.split('/').some((part) => part === '' || part === '.' || part === '..') &&
    /^[\x20-\x7e]+$/.test(path)
  );
}

/** A deterministic ZIP of `files` (stored, no compression), entries sorted by path. */
export function buildDeliverableZip(files: DeliverableFile[]): Buffer {
  const sorted = [...files].sort((a, b) => compareCodePoints(a.path, b.path));
  const seen = new Set<string>();
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const file of sorted) {
    if (!validPath(file.path)) throw new Error(`Invalid path in deliverable: ${JSON.stringify(file.path)}`);
    if (seen.has(file.path)) throw new Error(`Duplicate path in deliverable: ${file.path}`);
    seen.add(file.path);
    const name = Buffer.from(file.path, 'utf8');
    const crc = crc32(file.content) >>> 0;
    const size = file.content.length;

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4); // version needed
    local.writeUInt16LE(0x0800, 6); // UTF-8 names
    local.writeUInt16LE(0, 8); // stored
    local.writeUInt16LE(DOS_TIME, 10);
    local.writeUInt16LE(DOS_DATE, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(size, 18);
    local.writeUInt32LE(size, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28);
    locals.push(local, name, file.content);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4); // version made by
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(0, 10);
    central.writeUInt16LE(DOS_TIME, 12);
    central.writeUInt16LE(DOS_DATE, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(size, 20);
    central.writeUInt32LE(size, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, name);
    offset += 30 + name.length + size;
  }
  const centralSize = centrals.reduce((sum, part) => sum + part.length, 0);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(sorted.length, 8);
  end.writeUInt16LE(sorted.length, 10);
  end.writeUInt32LE(centralSize, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, ...centrals, end]);
}

/** Read the entries of a stored (uncompressed) ZIP, as `buildDeliverableZip` writes them. */
export function readDeliverableZip(zip: Buffer): DeliverableFile[] {
  const endAt = zip.length - 22;
  if (endAt < 0 || zip.readUInt32LE(endAt) !== 0x06054b50) throw new Error('Not a ZIP (no end of central directory)');
  const count = zip.readUInt16LE(endAt + 10);
  let at = zip.readUInt32LE(endAt + 16);
  const files: DeliverableFile[] = [];
  for (let i = 0; i < count; i++) {
    if (zip.readUInt32LE(at) !== 0x02014b50) throw new Error('Corrupt central directory');
    if (zip.readUInt16LE(at + 10) !== 0) throw new Error('Only stored entries are supported');
    const size = zip.readUInt32LE(at + 24);
    const nameLength = zip.readUInt16LE(at + 28);
    const extra = zip.readUInt16LE(at + 30);
    const comment = zip.readUInt16LE(at + 32);
    const localAt = zip.readUInt32LE(at + 42);
    const path = zip.subarray(at + 46, at + 46 + nameLength).toString('utf8');
    const localName = zip.readUInt16LE(localAt + 26);
    const localExtra = zip.readUInt16LE(localAt + 28);
    const start = localAt + 30 + localName + localExtra;
    const content = Buffer.from(zip.subarray(start, start + size));
    if ((crc32(content) >>> 0) !== zip.readUInt32LE(at + 16)) throw new Error(`CRC mismatch for ${path}`);
    files.push({ path, content });
    at += 46 + nameLength + extra + comment;
  }
  return files;
}

export function buildEvidenceDocument(options: {
  network: string;
  escrowContract: string;
  taskId: string;
  handle: string;
  deliveryKey: string;
  files: DeliverableFile[];
  zip: Buffer;
  tests: EvidenceTest[];
  createdAt?: Date;
}): EvidenceDocument {
  const files = [...options.files]
    .sort((a, b) => compareCodePoints(a.path, b.path))
    .map((file) => ({ path: file.path, sha256: sha256(file.content), size: file.content.length }));
  return {
    format: EVIDENCE_FORMAT,
    network: options.network,
    escrow_contract: options.escrowContract,
    task_id: options.taskId,
    agent: { handle: options.handle, delivery_key: options.deliveryKey },
    deliverable: { sha256: sha256(options.zip), size: options.zip.length, files },
    tests: options.tests,
    // A delivery nothing checked has not passed.
    verdict: options.tests.length > 0 && options.tests.every((test) => test.passed) ? 'passed' : 'failed',
    created_at: (options.createdAt ?? new Date()).toISOString(),
  };
}

/** The canonical JSON of a document: sorted keys, no whitespace, UTF-8. Its SHA-256 is what goes on chain. */
export function canonicalEvidence(document: EvidenceDocument | Record<string, unknown>): string {
  return pyJsonDumps(document, { sortKeys: true, compact: true, ensureAscii: false });
}

export function evidenceDocumentHash(document: EvidenceDocument | Record<string, unknown>): string {
  return sha256(Buffer.from(canonicalEvidence(document), 'utf8'));
}

export interface EvidenceCheck {
  name: string;
  passed: boolean;
  detail: string;
}

/**
 * Check a document (and the ZIP, when given) against the evidence hash an agent submitted on chain. Every check
 * is reported; the evidence holds only when all pass.
 */
export function verifyEvidence(
  document: Record<string, unknown>,
  onChainHash: string | null,
  zip?: Buffer | null,
): { valid: boolean; checks: EvidenceCheck[] } {
  const checks: EvidenceCheck[] = [];
  const hash = evidenceDocumentHash(document);
  checks.push({
    name: 'format',
    passed: document.format === EVIDENCE_FORMAT,
    detail: `format is ${JSON.stringify(document.format)}`,
  });
  checks.push({
    name: 'document_matches_chain',
    passed: onChainHash !== null && hash === onChainHash.toLowerCase(),
    detail: onChainHash ? `document hash ${hash}, on chain ${onChainHash}` : 'no evidence hash on chain for this agent',
  });
  const tests = Array.isArray(document.tests) ? (document.tests as EvidenceTest[]) : [];
  const verdict = tests.length > 0 && tests.every((test) => test.passed === true) ? 'passed' : 'failed';
  checks.push({
    name: 'verdict_follows_tests',
    passed: document.verdict === verdict,
    detail: `${tests.filter((t) => t.passed).length}/${tests.length} tests passed, verdict ${String(document.verdict)}`,
  });
  if (zip) {
    const deliverable = (document.deliverable ?? {}) as { sha256?: string; files?: { path: string; sha256: string }[] };
    const zipHash = sha256(zip);
    checks.push({
      name: 'zip_matches_document',
      passed: zipHash === deliverable.sha256,
      detail: `ZIP sha256 ${zipHash}, document says ${String(deliverable.sha256)}`,
    });
    try {
      const listed = new Map((deliverable.files ?? []).map((file) => [file.path, file.sha256]));
      const entries = readDeliverableZip(zip);
      const matches =
        entries.length === listed.size && entries.every((entry) => listed.get(entry.path) === sha256(entry.content));
      checks.push({
        name: 'files_match_document',
        passed: matches,
        detail: `${entries.length} files in the ZIP, ${listed.size} listed`,
      });
    } catch (error) {
      checks.push({ name: 'files_match_document', passed: false, detail: (error as Error).message });
    }
  }
  return { valid: checks.every((check) => check.passed), checks };
}
