import { readdirSync, statSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';

/** `filepath.ErrBadPattern`. */
export class BadPatternError extends Error {
  constructor() {
    super('syntax error in pattern');
    this.name = 'BadPatternError';
  }
}

const SEPARATOR = '/';

/**
 * Port of Go's `path.Match` (the `filepath.Match` behaviour on Unix): `*` matches any sequence
 * of non-`/` characters, `?` one non-`/` character, `[...]` a character class (`^` negates,
 * `a-z` ranges) and `\` escapes. Throws `BadPatternError` for a malformed pattern.
 */
export function pathMatch(pattern: string, name: string): boolean {
  let pat = Array.from(pattern);
  let str = Array.from(name);

  patternLoop: while (pat.length > 0) {
    const scanned = scanChunk(pat);
    const star = scanned.star;
    const chunk = scanned.chunk;
    pat = scanned.rest;

    if (star && chunk.length === 0) {
      // Trailing * matches the rest of the string unless it has a separator.
      return !str.includes(SEPARATOR);
    }

    const first = matchChunk(chunk, str);
    if (first.ok && (first.rest.length === 0 || pat.length > 0)) {
      str = first.rest;
      continue;
    }

    if (star) {
      // Look for a match skipping i+1 characters; a star cannot skip the separator.
      for (let i = 0; i < str.length && str[i] !== SEPARATOR; i++) {
        const attempt = matchChunk(chunk, str.slice(i + 1));
        if (attempt.ok) {
          if (pat.length === 0 && attempt.rest.length > 0) {
            continue;
          }
          str = attempt.rest;
          continue patternLoop;
        }
      }
    }

    // Before returning false, check that the remainder of the pattern is valid.
    while (pat.length > 0) {
      const next = scanChunk(pat);
      pat = next.rest;
      matchChunk(next.chunk, []);
    }
    return false;
  }

  return str.length === 0;
}

function scanChunk(pattern: string[]): { star: boolean; chunk: string[]; rest: string[] } {
  let star = false;
  let start = 0;
  while (start < pattern.length && pattern[start] === '*') {
    start++;
    star = true;
  }
  const pat = pattern.slice(start);
  let inRange = false;
  let i: number;
  scan: for (i = 0; i < pat.length; i++) {
    switch (pat[i]) {
      case '\\':
        if (i + 1 < pat.length) {
          i++;
        }
        break;
      case '[':
        inRange = true;
        break;
      case ']':
        inRange = false;
        break;
      case '*':
        if (!inRange) {
          break scan;
        }
        break;
    }
  }
  return { star, chunk: pat.slice(0, i), rest: pat.slice(i) };
}

/** Throws `BadPatternError` when the chunk is malformed, even if the match already failed. */
function matchChunk(chunkInput: string[], input: string[]): { rest: string[]; ok: boolean } {
  let chunk = chunkInput;
  let s = input;
  let failed = false;

  while (chunk.length > 0) {
    if (!failed && s.length === 0) {
      failed = true;
    }
    switch (chunk[0]) {
      case '[': {
        let r = '';
        if (!failed) {
          r = s[0] as string;
          s = s.slice(1);
        }
        chunk = chunk.slice(1);
        let negated = false;
        if (chunk.length > 0 && chunk[0] === '^') {
          negated = true;
          chunk = chunk.slice(1);
        }
        let match = false;
        let nrange = 0;
        for (;;) {
          if (chunk.length > 0 && chunk[0] === ']' && nrange > 0) {
            chunk = chunk.slice(1);
            break;
          }
          const lo = getEsc(chunk);
          chunk = lo.rest;
          let hi = lo.char;
          if (chunk[0] === '-') {
            const hiEsc = getEsc(chunk.slice(1));
            hi = hiEsc.char;
            chunk = hiEsc.rest;
          }
          const code = r.codePointAt(0) ?? -1;
          if ((lo.char.codePointAt(0) as number) <= code && code <= (hi.codePointAt(0) as number)) {
            match = true;
          }
          nrange++;
        }
        if (match === negated) {
          failed = true;
        }
        break;
      }
      case '?':
        if (!failed) {
          if (s[0] === SEPARATOR) {
            failed = true;
          }
          s = s.slice(1);
        }
        chunk = chunk.slice(1);
        break;
      case '\\':
        chunk = chunk.slice(1);
        if (chunk.length === 0) {
          throw new BadPatternError();
        }
        if (!failed) {
          if (chunk[0] !== s[0]) {
            failed = true;
          }
          s = s.slice(1);
        }
        chunk = chunk.slice(1);
        break;
      default:
        if (!failed) {
          if (chunk[0] !== s[0]) {
            failed = true;
          }
          s = s.slice(1);
        }
        chunk = chunk.slice(1);
        break;
    }
  }
  if (failed) {
    return { rest: [], ok: false };
  }
  return { rest: s, ok: true };
}

function getEsc(chunkInput: string[]): { char: string; rest: string[] } {
  let chunk = chunkInput;
  if (chunk.length === 0 || chunk[0] === '-' || chunk[0] === ']') {
    throw new BadPatternError();
  }
  if (chunk[0] === '\\') {
    chunk = chunk.slice(1);
    if (chunk.length === 0) {
      throw new BadPatternError();
    }
  }
  const char = chunk[0] as string;
  const rest = chunk.slice(1);
  if (rest.length === 0) {
    throw new BadPatternError();
  }
  return { char, rest };
}

/** `pathMatch` that returns false instead of throwing on a malformed pattern. */
export function safePathMatch(pattern: string, name: string): boolean {
  try {
    return pathMatch(pattern, name);
  } catch {
    return false;
  }
}

/** Reports whether the path contains any of the glob meta characters (`*?[`). */
export function hasGlobMeta(path: string): boolean {
  return /[*?[]/.test(path);
}

/**
 * Port of Go's `filepath.Glob`: returns the names of all files matching the pattern (the
 * directory part may contain meta characters too). Results are sorted per directory, like Go.
 * Throws `BadPatternError` for a malformed pattern.
 */
export function glob(pattern: string): string[] {
  if (!hasGlobMeta(pattern)) {
    try {
      statSync(pattern);
      return [pattern];
    } catch {
      return [];
    }
  }

  const dir = dirname(pattern);
  const file = basename(pattern);
  // Validate the file part even when the directory has no entries.
  pathMatch(file, '');

  if (!hasGlobMeta(dir) || dir === pattern) {
    return globInDir(dir, file);
  }

  const matches: string[] = [];
  for (const parent of glob(dir)) {
    matches.push(...globInDir(parent, file));
  }
  return matches;
}

function globInDir(dir: string, pattern: string): string[] {
  let entries: string[];
  try {
    if (!statSync(dir).isDirectory()) {
      return [];
    }
    entries = readdirSync(dir);
  } catch {
    return [];
  }
  entries.sort();
  return entries.filter((name) => pathMatch(pattern, name)).map((name) => join(dir, name));
}
