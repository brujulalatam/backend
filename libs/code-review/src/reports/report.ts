import { createHash, randomBytes } from 'node:crypto';
import type { ProjectReport } from '@/types';

/** Reports kept per repository; older ones are deleted when a new one starts. */
export const KEEP_PER_REPO = 30;

/** Report ids: a millisecond timestamp and a random suffix (unguessable, sorted by creation). */
export const REPORT_ID = /^\d{17}-[0-9a-f]{6}$/;

/** Lyzard's default `project.max_context_chars`, shown on repository pages. */
export const DEFAULT_PROJECT_MAX_CONTEXT_CHARS = 1_200_000;

let lastStamp = 0;

/** Ids sort in creation order (bumped when two reports start in the same millisecond). */
export function newReportId(now = new Date()): string {
  lastStamp = Math.max(now.getTime(), lastStamp + 1);
  const stamp = new Date(lastStamp).toISOString().replace(/[-:T.Z]/g, '');
  return `${stamp}-${randomBytes(3).toString('hex')}`;
}

/** Lowercase `owner/repo`, the key reports and statuses are stored under. */
export const repoKey = (owner: string, repo: string): string => `${owner}/${repo}`.toLowerCase();

/** JSON with sorted keys, so the same report always hashes the same way. */
function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, item]) => item !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

/**
 * SHA-256 of what the report says (repository, commit and result): the digest the bot records on
 * Stellar. Must stay identical to the bot's `reportDigest` (src/project/store.ts there).
 */
export function reportDigest(report: Pick<ProjectReport, 'owner' | 'repo' | 'branch' | 'sha' | 'result'>): string {
  const subject = { owner: report.owner.toLowerCase(), repo: report.repo.toLowerCase(), branch: report.branch, sha: report.sha, result: report.result };
  return createHash('sha256').update(canonicalJson(subject), 'utf8').digest('hex');
}
