import { describe, expect, it } from 'vitest';
import { choiceFor } from '@/reports/fixes.store';
import type { FixOutcome, ReportFix } from '@/types';

describe('picks on a finding outcome', () => {
  const outcome = (fields: Partial<FixOutcome>): FixOutcome => ({ findingId: 'f1', status: 'human', note: 'n', ...fields });
  const fix = (id: string, status: ReportFix['status'], outcomes: FixOutcome[]): ReportFix =>
    ({ id, status, findingIds: ['f1'], outcomes, pull: null }) as unknown as ReportFix;
  const options = [
    { title: 'Pin by digest', detail: 'Exact, needs updates by hand.' },
    { title: 'Pin by tag', detail: 'Simple, still mutable.' },
  ];
  const change = { diff: '--- a/Dockerfile\n+++ b/Dockerfile\n@@ -1 +1 @@\n-FROM node:22\n+FROM node:22@sha256:abc\n', edits: [{ path: 'Dockerfile', find: 'FROM node:22', replace: 'FROM node:22@sha256:abc' }] };

  it('copies the option or the change from the newest finished outcome of the finding', () => {
    const fixes = [fix('3', 'running', []), fix('2', 'done', [outcome({ options, change })]), fix('1', 'done', [outcome({ options: [options[1]!] })])];
    expect(choiceFor(fixes, 'f1', { option: 2, fromFix: '2' })).toEqual({ kind: 'option', number: 2, title: 'Pin by tag', detail: 'Simple, still mutable.' });
    expect(choiceFor(fixes, 'f1', { apply: true, fromFix: '2' })).toEqual({ kind: 'apply', fromFix: '2', diff: change.diff, edits: change.edits });
    // The page showed fix 1's outcome, and fix 2 answered the finding since: nothing to act on.
    expect(choiceFor(fixes, 'f1', { option: 1, fromFix: '1' })).toBeNull();
  });

  it('refuses a pick the newest outcome does not offer', () => {
    expect(choiceFor([fix('2', 'done', [outcome({ options })])], 'f1', { option: 3, fromFix: '2' })).toBeNull();
    expect(choiceFor([fix('2', 'done', [outcome({ options })])], 'f1', { apply: true, fromFix: '2' })).toBeNull();
    // A newer outcome replaces the one the page showed: its options are gone.
    expect(choiceFor([fix('2', 'done', [outcome({ status: 'failed' })]), fix('1', 'done', [outcome({ options, change })])], 'f1', { option: 1, fromFix: '1' })).toBeNull();
    expect(choiceFor([fix('1', 'done', [outcome({ options })])], 'f9', { option: 1, fromFix: '1' })).toBeNull();
  });
});
