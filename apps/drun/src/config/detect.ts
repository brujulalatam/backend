import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { glob } from '@/common/path-match';

export const Language = {
  Go: 'go',
  Node: 'node',
  Python: 'python',
  Rust: 'rust',
  Odin: 'odin',
} as const;
/** A detected project language; `''` when nothing was detected. */
export type Language = (typeof Language)[keyof typeof Language] | '';

const CHECKS: ReadonlyArray<{ lang: Language; files: readonly string[] }> = [
  { lang: Language.Go, files: ['go.mod', 'go.sum'] },
  { lang: Language.Rust, files: ['Cargo.toml', 'Cargo.lock'] },
  { lang: Language.Node, files: ['package.json', 'package-lock.json', 'yarn.lock', 'pnpm-lock.yaml'] },
  { lang: Language.Python, files: ['pyproject.toml', 'requirements.txt', 'setup.py', 'Pipfile'] },
];

/** Detects the project language from marker files (`go.mod`, `package.json`, ...). */
export class Detector {
  constructor(private readonly projectDir: string) {}

  /** The highest-priority language (Go > Rust > Node > Python > Odin), or `''`. */
  detect(): Language {
    for (const check of CHECKS) {
      for (const file of check.files) {
        if (this.fileExists(join(this.projectDir, file))) {
          return check.lang;
        }
      }
    }
    if (this.hasOdinFiles()) {
      return Language.Odin;
    }
    return '';
  }

  /** Every language with marker files, in priority order (Go, Rust, Node, Python, Odin). */
  detectAll(): Language[] {
    const langs: Language[] = [];
    for (const check of CHECKS) {
      if (check.files.some((file) => this.fileExists(join(this.projectDir, file)))) {
        langs.push(check.lang);
      }
    }
    if (this.hasOdinFiles()) {
      langs.push(Language.Odin);
    }
    return langs;
  }

  private fileExists(path: string): boolean {
    return existsSync(path);
  }

  private hasOdinFiles(): boolean {
    try {
      if (glob(join(this.projectDir, '*.odin')).length > 0) {
        return true;
      }
      return glob(join(this.projectDir, 'src', '*.odin')).length > 0;
    } catch {
      return false;
    }
  }
}
