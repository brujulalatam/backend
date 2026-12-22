/**
 * Shapes the dashboard gets from `/v1/code-review/*` (Contract B in docs/ARCHITECTURE.md) and the bot
 * sends to `/v1/bot/*` (Contract C, docs/bot-api.md). They mirror Lyzard's own types.
 */

export type Language = 'en' | 'es';
export type Severity = 'critical' | 'major' | 'minor' | 'nit';
export type Verdict = 'approve' | 'comment' | 'request_changes';

export interface WebUser {
  id: number;
  login: string;
  name: string | null;
  avatarUrl: string;
}

/** `pending`: on the waitlist. `blocked`: an admin refused or withdrew access. */
export type AccessStatus = 'pending' | 'approved' | 'blocked';

export interface AccessView {
  status: AccessStatus;
  admin: boolean;
  /** People on the waitlist; always 0 for someone who is not an admin. */
  pending: number;
}

/** One person in the admins' access list. */
export interface AccessPerson {
  user: WebUser;
  status: AccessStatus;
  requestedAt: string;
  decidedAt: string | null;
  decidedBy: string | null;
  /** Accounts and organizations they installed Lyzard on. */
  installations: string[];
}

export interface WebRepo {
  installationId: number;
  owner: string;
  name: string;
  private: boolean;
  archived: boolean;
  description: string | null;
  defaultBranch: string;
  /** The signed-in user can push: admin, maintain or write. */
  canWrite: boolean;
  htmlUrl: string;
}

export interface WebPull {
  number: number;
  title: string;
  author: string;
  headRef: string;
  draft: boolean;
  updatedAt: string;
  htmlUrl: string;
}

/** Where a state or report is recorded on Stellar (the bot fills it in). */
export interface AnchorInfo {
  network: string;
  seq: number;
  txHash?: string | null;
  txUrl: string | null;
  contractId?: string | null;
  contractUrl?: string | null;
}

/** A summary of the latest dashboard comment Lyzard saved on a pull request, sent by the bot. */
export interface PullStatus {
  owner: string;
  repo: string;
  number: number;
  headSha: string | null;
  review: { sha: string; at: string; verdict: Verdict; error: string | null } | null;
  openFindings: Record<Severity, number>;
  reviewingSha: string | null;
  paused: boolean;
  ciFailures: number;
  commentId: number | null;
  commentUrl: string | null;
  anchor: AnchorInfo | null;
  updatedAt: string;
}

/** An open pull request with Lyzard's status on it (null when Lyzard never saved a dashboard there). */
export interface WebPullWithStatus extends WebPull {
  lyzard: PullStatus | null;
}

export type ProjectStatus = 'queued' | 'running' | 'done' | 'failed';
export type ProjectRisk = 'low' | 'medium' | 'high';

export interface ProjectFinding {
  id: string;
  path: string;
  startLine: number;
  endLine: number;
  severity: Severity;
  category: string;
  title: string;
  explanation: string;
  recommendation: string;
}

export interface ProjectResult {
  summary: string;
  architecture: string;
  strengths: string[];
  risk: ProjectRisk;
  findings: ProjectFinding[];
  recommendations: string[];
}

export interface Usage {
  model: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  costUsd: number;
  route?: { tier: string; reason: string; adjustments: string[]; attempts: number };
}

export interface ProjectReport {
  id: string;
  owner: string;
  repo: string;
  branch: string;
  sha: string | null;
  requestedBy: string;
  language: Language;
  status: ProjectStatus;
  progress: { step: string; part: number; parts: number } | null;
  createdAt: string;
  finishedAt: string | null;
  error: string | null;
  coverage: { filesRead: number; filesTotal: number; charsRead: number; charsTotal: number } | null;
  result: ProjectResult | null;
  usage: Usage | null;
  anchor: AnchorInfo | null;
}

export interface RepositoryView {
  repo: WebRepo;
  /** The default branch first, the rest alphabetically. */
  branches: string[];
  pulls: WebPullWithStatus[];
  /** Newest first, at most 30. */
  reports: ProjectReport[];
  /** The default project budget in characters (`.lyzard.yml` `project.max_context_chars` can change it). */
  maxContextChars: number;
}

/** Whether a finished report still matches its record on Stellar; null while unknown or unfinished. */
export type AnchorCheck = 'verified' | 'mismatch' | 'unrecorded' | null;

export type FixStatus = 'queued' | 'running' | 'done' | 'failed';

/**
 * What a fix did with one finding: changed the code (`fixed`), left it to a person (`human`), found
 * it is not a problem (`not-a-problem`), or could not produce a change that applies (`failed`).
 */
export type FixOutcomeStatus = 'fixed' | 'human' | 'not-a-problem' | 'failed';

/** A way to resolve a finding that needs a person, one of up to three Lyzard offers. */
export interface FixOption {
  title: string;
  /** What it does and what it costs, as inline Markdown. */
  detail: string;
}

/** One search-and-replace edit of a prepared change; an empty `find` creates the file. */
export interface FixEdit {
  path: string;
  find: string;
  replace: string;
}

/**
 * A change Lyzard wrote to files CI or the build run on their own: it is not committed until a
 * person has seen `diff` and applies it. The bot then builds the diff again from `edits` on the
 * branch and commits them only when it equals `diff`, so what is committed is what was read.
 */
export interface PreparedChange {
  /** A unified diff of `edits` against the branch Lyzard read, for a person to read before applying. */
  diff: string;
  edits: FixEdit[];
}

export interface FixOutcome {
  findingId: string;
  status: FixOutcomeStatus;
  /** One or two sentences from Lyzard: what changed, or why not. */
  note: string;
  /** Only with `human`: up to three ways to resolve it, for a person to pick one. */
  options?: FixOption[];
  /** Only with `human`: the change Lyzard wrote but left for a person to apply. */
  change?: PreparedChange;
}

/**
 * What a person picked for the one finding of a fix, copied from the outcome Lyzard gave it: an
 * option to carry out, or a prepared change to commit as it is.
 */
export type FixChoice =
  | { kind: 'option'; number: number; title: string; detail: string }
  | { kind: 'apply'; fromFix: string; diff: string; edits: FixEdit[] };

/**
 * A request to fix findings of a finished project report: Lyzard changes the code on a new branch and
 * opens one pull request against the report's branch, which it then reviews like any other.
 */
export interface ReportFix {
  id: string;
  reportId: string;
  owner: string;
  repo: string;
  /** `finding`: one finding; `all`: every finding of the report not fixed or being fixed yet. */
  scope: 'finding' | 'all';
  findingIds: string[];
  status: FixStatus;
  requestedBy: string;
  language: Language;
  createdAt: string;
  finishedAt: string | null;
  error: string | null;
  /** Big fixes are written in parts; null while queued and once finished. */
  progress: { part: number; parts: number } | null;
  /** The pull request with the fixes; null until it is opened, and when nothing could be fixed. */
  pull: { number: number; url: string; branch: string } | null;
  outcomes: FixOutcome[];
  usage: Usage | null;
  /** Set for a fix of one finding made from a pick on its outcome; null or absent otherwise. */
  choice?: FixChoice | null;
}
