import type { MigrationSet } from '@brujula/database';

const operationsTable = `
CREATE TABLE api_operations (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  request_id TEXT NOT NULL,
  operation TEXT NOT NULL,
  method TEXT NOT NULL,
  caller_kind TEXT,
  caller_id TEXT,
  target TEXT,
  status INTEGER NOT NULL,
  code TEXT NOT NULL,
  duration_ms INTEGER NOT NULL,
  at TIMESTAMPTZ NOT NULL
);
CREATE INDEX idx_api_operations_at ON api_operations(at DESC);
CREATE INDEX idx_api_operations_operation ON api_operations(operation, at DESC);
CREATE INDEX idx_api_operations_caller ON api_operations(caller_id, at DESC);
`;

/** The record of operations. Forward-only, like every migration here. */
export const operationsMigrations: MigrationSet = {
  module: 'operations',
  migrations: [{ name: '0001_operations', sql: operationsTable }],
};
