import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** backend/pods, resolved from this file (src/config or dist/config) up to the workspace root. */
export function defaultPodsDir(): string {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..', 'pods');
}

/** MCP_META_PODS_DIR, else backend/pods. Replaces `${PODS_DIR}` in manifests. */
export function podsDir(env: NodeJS.ProcessEnv = process.env): string {
  return env.MCP_META_PODS_DIR ? path.resolve(env.MCP_META_PODS_DIR) : defaultPodsDir();
}

/** MCP_META_DATA_DIR, else $HOME/.mcp-meta like Go (holds registry.db for marketplace deploys). */
export function dataDir(env: NodeJS.ProcessEnv = process.env): string {
  if (env.MCP_META_DATA_DIR) return env.MCP_META_DATA_DIR;
  return path.join(env.HOME || os.homedir(), '.mcp-meta');
}
