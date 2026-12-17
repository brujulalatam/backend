import { accessSync, constants, statSync } from 'node:fs';
import { delimiter, extname, isAbsolute, join } from 'node:path';

function isExecutableFile(path: string): boolean {
  try {
    if (!statSync(path).isFile()) {
      return false;
    }
    if (process.platform === 'win32') {
      return true;
    }
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Port of Go's `exec.LookPath`: searches `PATH` for an executable named `file` (on Windows also
 * trying each `PATHEXT` extension). Returns the full path or `''` when it is not found. A name
 * with a path separator is checked directly.
 */
export function lookPath(file: string): string {
  const extensions =
    process.platform === 'win32' && extname(file) === ''
      ? (process.env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD').split(';').filter((ext) => ext !== '')
      : [''];

  const candidates = (base: string): string[] => extensions.map((ext) => `${base}${ext}`);

  if (file.includes('/') || file.includes('\\') || isAbsolute(file)) {
    return candidates(file).find(isExecutableFile) ?? '';
  }

  for (const dir of (process.env.PATH ?? '').split(delimiter)) {
    const base = join(dir === '' ? '.' : dir, file);
    const found = candidates(base).find(isExecutableFile);
    if (found) {
      return found;
    }
  }
  return '';
}
