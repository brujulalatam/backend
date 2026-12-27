import { PG_POOL } from '@brujula/database';
import type { OperationEntry, PageWindow } from '@brujula/http';
import { Inject, Injectable } from '@nestjs/common';
import type { Pool, QueryResultRow } from 'pg';
import type { StoredPage } from '@/marketplace/store/stored-page';
import type { CallerKind, Operation, OperationFilters, OperationSummary } from '@/modules/operations/operations.interfaces';

@Injectable()
export class OperationsStore {
  constructor(@Inject(PG_POOL) private readonly pool: Pool) {}

  /** Writes many at once: one parameter per column, each with a value per entry. */
  async insert(entries: OperationEntry[]): Promise<void> {
    const column = <T>(read: (entry: OperationEntry) => T) => entries.map(read);
    await this.pool.query(
      `INSERT INTO api_operations (request_id, operation, method, caller_kind, caller_id, target, status, code, duration_ms, at)
       SELECT * FROM unnest($1::text[], $2::text[], $3::text[], $4::text[], $5::text[], $6::text[], $7::int[], $8::text[], $9::int[], $10::timestamptz[])`,
      [
        column((entry) => entry.requestId),
        column((entry) => entry.operation),
        column((entry) => entry.method),
        column((entry) => entry.caller?.kind ?? null),
        column((entry) => entry.caller?.id ?? null),
        column((entry) => entry.target),
        column((entry) => entry.status),
        column((entry) => entry.code),
        column((entry) => Math.round(entry.durationMs)),
        column((entry) => entry.at.toISOString()),
      ],
    );
  }

  async list({ limit, offset, ...filters }: PageWindow & OperationFilters): Promise<StoredPage<Operation>> {
    const { where, params } = conditions(filters);
    const [rows, count] = await Promise.all([
      this.pool.query(`SELECT * FROM api_operations ${where} ORDER BY at DESC, id DESC LIMIT $${params.length + 1} OFFSET $${params.length + 2}`, [...params, limit, offset]),
      this.pool.query<{ total: string }>(`SELECT count(*) AS total FROM api_operations ${where}`, params),
    ]);
    return { items: rows.rows.map(operationOf), total: Number(count.rows[0]!.total) };
  }

  async get(id: string): Promise<Operation | null> {
    const { rows } = await this.pool.query('SELECT * FROM api_operations WHERE id = $1', [id]);
    return rows[0] ? operationOf(rows[0]) : null;
  }

  async summary(filters: OperationFilters): Promise<OperationSummary[]> {
    const { where, params } = conditions(filters);
    const { rows } = await this.pool.query(
      `SELECT operation, count(*) AS calls, count(*) FILTER (WHERE status >= 400) AS failed,
              round(avg(duration_ms)) AS average_ms, max(duration_ms) AS slowest_ms, max(at) AS last_at
         FROM api_operations ${where} GROUP BY operation ORDER BY calls DESC, operation`,
      params,
    );
    return rows.map((row) => ({
      operation: String(row.operation),
      calls: Number(row.calls),
      failed: Number(row.failed),
      average_ms: Number(row.average_ms),
      slowest_ms: Number(row.slowest_ms),
      last_at: (row.last_at as Date).toISOString(),
    }));
  }

  /** What changed something is kept for longer than what was only read. */
  async prune(readDays: number, writeDays: number): Promise<number> {
    const result = await this.pool.query(
      `DELETE FROM api_operations
        WHERE at < now() - make_interval(days => $2::int)
           OR (method = 'GET' AND at < now() - make_interval(days => $1::int))`,
      [readDays, writeDays],
    );
    return result.rowCount ?? 0;
  }
}

function conditions(filters: OperationFilters): { where: string; params: unknown[] } {
  const parts: string[] = [];
  const params: unknown[] = [];
  const add = (sql: string, value: unknown) => {
    if (value === undefined) return;
    params.push(value);
    parts.push(sql.replace('?', `$${params.length}`));
  };
  add('operation = ?', filters.operation);
  add('caller_id = ?', filters.caller);
  add('target = ?', filters.target);
  add('code = ?', filters.code);
  add('(status >= 400) = ?', filters.failed);
  add('at >= ?', filters.since);
  add('at < ?', filters.until);
  return { where: parts.length ? `WHERE ${parts.join(' AND ')}` : '', params };
}

function operationOf(row: QueryResultRow): Operation {
  return {
    id: String(row.id),
    request_id: row.request_id,
    operation: row.operation,
    method: row.method,
    caller: row.caller_kind && { kind: row.caller_kind as CallerKind, id: row.caller_id },
    target: row.target,
    status: row.status,
    code: row.code,
    duration_ms: row.duration_ms,
    at: (row.at as Date).toISOString(),
  };
}
