import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';

/** Outcome of a deployment (Go: deploy.Status). */
export enum DeployStatus {
  Success = 'success',
  Failed = 'failed',
}

/** Smoke-test outcome per tool (Go: deploy.TestResult). */
export interface TestResult {
  ping: boolean;
  /** Tool name → "pass" or "error: ...". */
  tools: Record<string, string>;
}

/** One pipeline step (Go: deploy.StepResult). */
export interface StepResult {
  step: string;
  /** "pass" or "fail". */
  status: string;
  durationMs: number;
  error?: string;
  details?: unknown;
}

/** A persisted deployment (Go: deploy.Record). */
export interface DeployRecord {
  id: string;
  agent: string;
  version: number;
  status: DeployStatus;
  steps: StepResult[] | null;
  failedStep: string;
  error: string;
  manifestYaml: string;
  imageTag: string;
  createdAt: Date;
  durationMs: number;
}

function sortKeys(value: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const key of Object.keys(value).sort()) out[key] = value[key];
  return out;
}

function detailsToJSON(details: unknown): unknown {
  if (details && typeof details === 'object' && 'ping' in details && 'tools' in details) {
    const t = details as TestResult;
    return { ping: t.ping, tools: t.tools === null ? null : sortKeys(t.tools) };
  }
  return details;
}

/** StepResult in Go json tag names and field order. */
export function stepResultToJSON(s: StepResult): Record<string, unknown> {
  const out: Record<string, unknown> = { step: s.step, status: s.status, duration_ms: s.durationMs };
  if (s.error) out.error = s.error;
  if (s.details !== undefined && s.details !== null) out.details = detailsToJSON(s.details);
  return out;
}

function stepsToJSON(steps: StepResult[] | null): unknown {
  return steps === null ? null : steps.map(stepResultToJSON);
}

/** Go marshals time.Time as RFC 3339 with nanoseconds trimmed; records only keep whole seconds. */
export function goTimeJSON(d: Date): string {
  if (Number.isNaN(d.getTime())) return '0001-01-01T00:00:00Z';
  const iso = d.toISOString();
  const ms = iso.slice(20, 23).replace(/0+$/, '');
  return iso.slice(0, 19) + (ms ? '.' + ms : '') + 'Z';
}

/** time.Format(time.RFC3339) in UTC. */
function rfc3339(d: Date): string {
  return d.toISOString().slice(0, 19) + 'Z';
}

/** DeployRecord in Go json tag names and field order. */
export function deployRecordToJSON(r: DeployRecord): Record<string, unknown> {
  const out: Record<string, unknown> = { id: r.id, agent: r.agent, version: r.version, status: r.status, steps: stepsToJSON(r.steps) };
  if (r.failedStep) out.failed_step = r.failedStep;
  if (r.error) out.error = r.error;
  if (r.manifestYaml) out.manifest_yaml = r.manifestYaml;
  if (r.imageTag) out.image_tag = r.imageTag;
  out.created_at = goTimeJSON(r.createdAt);
  out.total_duration_ms = r.durationMs;
  return out;
}

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS deployments (
    id TEXT PRIMARY KEY,
    agent TEXT NOT NULL,
    version INTEGER NOT NULL,
    status TEXT NOT NULL,
    steps_json TEXT,
    failed_step TEXT,
    error TEXT,
    manifest_yaml TEXT,
    image_tag TEXT,
    created_at TEXT NOT NULL,
    duration_ms INTEGER
  );
  CREATE INDEX IF NOT EXISTS idx_deployments_agent ON deployments(agent);
  CREATE INDEX IF NOT EXISTS idx_deployments_agent_version ON deployments(agent, version);
`;

type Row = Record<string, SQLInputValue>;

/** Deployment history in SQLite at <dataDir>/registry.db (Go: deploy.Store, same schema and file). */
export class DeployStore {
  private constructor(
    private readonly db: DatabaseSync,
    readonly dataDir: string,
  ) {}

  /** Opens or creates the database; throws "create data dir: ...", "open database: ..." or "migrate: ...". */
  static open(dataDir: string): DeployStore {
    try {
      mkdirSync(dataDir, { recursive: true, mode: 0o755 });
    } catch (err) {
      throw new Error(`create data dir: ${(err as Error).message}`, { cause: err });
    }
    let db: DatabaseSync;
    try {
      db = new DatabaseSync(path.join(dataDir, 'registry.db'));
    } catch (err) {
      throw new Error(`open database: ${(err as Error).message}`, { cause: err });
    }
    try {
      db.exec(SCHEMA);
    } catch (err) {
      db.close();
      throw new Error(`migrate: ${(err as Error).message}`, { cause: err });
    }
    return new DeployStore(db, dataDir);
  }

  create(record: DeployRecord): void {
    this.db
      .prepare(
        `INSERT INTO deployments (id, agent, version, status, steps_json, failed_step, error, manifest_yaml, image_tag, created_at, duration_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        record.id,
        record.agent,
        record.version,
        record.status,
        JSON.stringify(stepsToJSON(record.steps)),
        record.failedStep,
        record.error,
        record.manifestYaml,
        record.imageTag,
        rfc3339(record.createdAt),
        record.durationMs,
      );
  }

  /** Throws "sql: no rows in result set" when the id is unknown. */
  get(id: string): DeployRecord {
    return this.one(this.db.prepare('SELECT * FROM deployments WHERE id = ?').get(id) as Row | undefined);
  }

  latestByAgent(agent: string): DeployRecord {
    return this.one(this.db.prepare('SELECT * FROM deployments WHERE agent = ? ORDER BY version DESC LIMIT 1').get(agent) as Row | undefined);
  }

  /** Newest first; null when there are none (a nil slice in Go). */
  listByAgent(agent: string): DeployRecord[] | null {
    return this.all(this.db.prepare('SELECT * FROM deployments WHERE agent = ? ORDER BY version DESC').all(agent) as Row[]);
  }

  /** The latest deployment of each agent, newest first. */
  listAll(): DeployRecord[] | null {
    return this.all(
      this.db
        .prepare(
          `SELECT d.* FROM deployments d
           INNER JOIN (
             SELECT agent, MAX(version) as max_version
             FROM deployments GROUP BY agent
           ) latest ON d.agent = latest.agent AND d.version = latest.max_version
           ORDER BY d.created_at DESC`,
        )
        .all() as Row[],
    );
  }

  nextVersion(agent: string): number {
    try {
      const row = this.db.prepare('SELECT MAX(version) AS max_version FROM deployments WHERE agent = ?').get(agent) as Row | undefined;
      const max = row?.max_version;
      if (max === null || max === undefined) return 1;
      return Number(max) + 1;
    } catch {
      return 1;
    }
  }

  delete(agent: string): void {
    this.db.prepare('DELETE FROM deployments WHERE agent = ?').run(agent);
  }

  agentDir(agent: string, version: number): string {
    return path.join(this.dataDir, agent, `v${version}`);
  }

  close(): void {
    this.db.close();
  }

  private one(row: Row | undefined): DeployRecord {
    if (!row) throw new Error('sql: no rows in result set');
    return scanRow(row);
  }

  private all(rows: Row[]): DeployRecord[] | null {
    if (rows.length === 0) return null;
    return rows.map(scanRow);
  }
}

function text(v: SQLInputValue, column: string): string {
  if (v === null || v === undefined) throw new Error(`sql: Scan error on column "${column}": converting NULL to string is unsupported`);
  return String(v);
}

function parseSteps(json: string): StepResult[] | null {
  let raw: unknown;
  try {
    raw = JSON.parse(json);
  } catch {
    return null;
  }
  if (!Array.isArray(raw)) return null;
  return raw.map((s: Record<string, unknown>) => {
    const step: StepResult = {
      step: typeof s.step === 'string' ? s.step : '',
      status: typeof s.status === 'string' ? s.status : '',
      durationMs: typeof s.duration_ms === 'number' ? s.duration_ms : 0,
    };
    if (typeof s.error === 'string' && s.error !== '') step.error = s.error;
    if (s.details !== undefined && s.details !== null) step.details = s.details;
    return step;
  });
}

function scanRow(row: Row): DeployRecord {
  const createdAt = new Date(text(row.created_at, 'created_at'));
  return {
    id: text(row.id, 'id'),
    agent: text(row.agent, 'agent'),
    version: Number(row.version),
    status: text(row.status, 'status') as DeployStatus,
    steps: parseSteps(text(row.steps_json, 'steps_json')),
    failedStep: text(row.failed_step, 'failed_step'),
    error: text(row.error, 'error'),
    manifestYaml: text(row.manifest_yaml, 'manifest_yaml'),
    imageTag: text(row.image_tag, 'image_tag'),
    createdAt: Number.isNaN(createdAt.getTime()) ? new Date(NaN) : createdAt,
    durationMs: row.duration_ms === null || row.duration_ms === undefined ? 0 : Number(row.duration_ms),
  };
}
