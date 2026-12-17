import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { safePathMatch } from '@/common/path-match';

/** Reads `.dockerignore` patterns (trimmed, without blank lines and comments). Empty when missing. */
export function parseDockerignore(projectDir: string): string[] {
  let content: string;
  try {
    content = readFileSync(join(projectDir, '.dockerignore'), 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return [];
    }
    throw err;
  }

  const patterns: string[] = [];
  for (const raw of content.split('\n')) {
    const line = raw.trim();
    if (line === '' || line.startsWith('#')) {
      continue;
    }
    patterns.push(line);
  }
  return patterns;
}

/**
 * Reports whether a slash-separated relative path is excluded by the patterns. Later patterns
 * win; `!pattern` re-includes a path.
 */
export function matchesPattern(path: string, patterns: readonly string[]): boolean {
  if (patterns.length === 0) {
    return false;
  }

  let matched = false;
  for (const raw of patterns) {
    const isNegation = raw.startsWith('!');
    const pattern = isNegation ? raw.slice(1) : raw;
    if (matchSinglePattern(path, pattern)) {
      matched = !isNegation;
    }
  }
  return matched;
}

function trimPrefix(value: string, prefix: string): string {
  return value.startsWith(prefix) ? value.slice(prefix.length) : value;
}

function trimSuffix(value: string, suffix: string): string {
  return suffix !== '' && value.endsWith(suffix) ? value.slice(0, -suffix.length) : value;
}

function matchSinglePattern(pathInput: string, patternInput: string): boolean {
  let pattern = trimPrefix(patternInput, './');
  pattern = trimSuffix(pattern, '/');
  const path = trimSuffix(pathInput, '/');

  if (pattern.startsWith('**/')) {
    const suffix = pattern.slice(3);
    if (matchWithGlob(path, suffix)) {
      return true;
    }
    if (path.endsWith(`/${suffix}`) || path.includes(`/${suffix}/`)) {
      return true;
    }
    const parts = path.split('/');
    for (let i = 0; i < parts.length; i++) {
      if (matchWithGlob(parts.slice(i).join('/'), suffix)) {
        return true;
      }
    }
    return false;
  }

  const doubleStar = pattern.indexOf('/**/');
  if (doubleStar !== -1) {
    const prefix = pattern.slice(0, doubleStar);
    const suffix = pattern.slice(doubleStar + 4);
    if (!path.startsWith(`${prefix}/`) && path !== prefix) {
      return false;
    }
    const rest = trimPrefix(path, `${prefix}/`);
    return matchSinglePattern(rest, `**/${suffix}`);
  }

  if (pattern.endsWith('/**')) {
    const prefix = pattern.slice(0, -3);
    return path.startsWith(`${prefix}/`) || path === prefix;
  }

  if (!pattern.includes('/') && !pattern.includes('*') && !pattern.includes('?')) {
    if (path.split('/').some((part) => part === pattern)) {
      return true;
    }
  }

  if (matchWithGlob(path, pattern)) {
    return true;
  }

  if (!pattern.includes('/')) {
    if (path.split('/').some((part) => matchWithGlob(part, pattern))) {
      return true;
    }
  }

  return false;
}

/** Go `filepath.Base` on a slash-separated path. */
function goBase(input: string): string {
  if (input === '') {
    return '.';
  }
  let path = input;
  while (path.length > 0 && path.endsWith('/')) {
    path = path.slice(0, -1);
  }
  if (path === '') {
    return '/';
  }
  const slash = path.lastIndexOf('/');
  return slash === -1 ? path : path.slice(slash + 1);
}

function matchWithGlob(path: string, pattern: string): boolean {
  if (safePathMatch(pattern, path)) {
    return true;
  }
  if (!pattern.includes('/')) {
    return safePathMatch(pattern, goBase(path));
  }
  return false;
}
