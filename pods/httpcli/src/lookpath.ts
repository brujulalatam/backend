import { accessSync, constants, statSync } from 'node:fs';
import path from 'node:path';

function isExecutableFile(file: string, platform: NodeJS.Platform): boolean {
  try {
    if (statSync(file).isDirectory()) return false;
    if (platform === 'win32') return true;
    accessSync(file, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * exec.LookPath: the first executable named `name` on PATH. A match that is only reachable through a relative PATH
 * entry is an error in Go (ErrDot), so it yields null instead of searching further.
 */
export function lookPath(name: string, env: NodeJS.ProcessEnv, platform: NodeJS.Platform = process.platform): string | null {
  const pathApi = platform === 'win32' ? path.win32 : path.posix;
  if (platform === 'win32') {
    const extensions = (env.PATHEXT || '.com;.exe;.bat;.cmd')
      .split(';')
      .filter((ext) => ext !== '')
      .map((ext) => ext.toLowerCase());
    const candidates = extensions.some((ext) => name.toLowerCase().endsWith(ext)) ? [name] : extensions.map((ext) => name + ext);
    for (const dir of (env.PATH ?? env.Path ?? '').split(';')) {
      if (dir === '') continue;
      for (const candidate of candidates) {
        const file = pathApi.join(dir, candidate);
        if (isExecutableFile(file, platform)) return pathApi.isAbsolute(file) ? file : null;
      }
    }
    return null;
  }

  if (name.includes('/')) return isExecutableFile(name, platform) ? name : null;
  for (const entry of (env.PATH ?? '').split(':')) {
    const dir = entry === '' ? '.' : entry;
    const file = pathApi.join(dir, name);
    if (isExecutableFile(file, platform)) return pathApi.isAbsolute(file) ? file : null;
  }
  return null;
}

/** The httpcli binary: HTTPCLI_BIN when set, else `http` or `httpcli` on PATH, else '' (calls then fail). */
export function findHttpcli(env: NodeJS.ProcessEnv, platform: NodeJS.Platform = process.platform): string {
  if (env.HTTPCLI_BIN) return env.HTTPCLI_BIN;
  for (const name of ['http', 'httpcli']) {
    const found = lookPath(name, env, platform);
    if (found) return found;
  }
  return '';
}
