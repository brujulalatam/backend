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
