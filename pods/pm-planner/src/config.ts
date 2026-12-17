import { PyError, pyRepr, pyStrip } from '@/py';

/** `int(text)` as Python parses it (surrounding whitespace, sign, `_` between digits). */
export function pyInt(text: string): number {
  const trimmed = pyStrip(text);
  if (!/^[+-]?\d+(_\d+)*$/.test(trimmed)) {
    throw new PyError(`invalid literal for int() with base 10: ${pyRepr(text)}`);
  }
  return Number.parseInt(trimmed.replace(/_/g, ''), 10);
}

/** `float(text)` as Python parses it. */
export function pyFloat(text: string): number {
  const trimmed = pyStrip(text);
  const lower = trimmed.toLowerCase();
  const special = /^([+-]?)(inf|infinity|nan)$/.exec(lower);
  if (special) {
    if (special[2] === 'nan') return Number.NaN;
    return special[1] === '-' ? -Infinity : Infinity;
  }
  const digits = '\\d+(?:_\\d+)*';
  const pattern = new RegExp(`^[+-]?(?:${digits}(?:\\.(?:${digits})?)?|\\.${digits})(?:[eE][+-]?${digits})?$`);
  if (!pattern.test(trimmed)) {
    throw new PyError(`could not convert string to float: ${pyRepr(text)}`);
  }
  return Number(trimmed.replace(/_/g, ''));
}

/** Everything the planner reads from the environment. */
export interface PlannerConfig {
  apiKey: string;
  baseUrl: string;
  model: string;
  /**
   * A plan runs long: objective, two scope lists, milestones, tasks with
   * dependencies, risks, open questions and done criteria, in the user's
   * language. Truncation is the most likely failure and the quietest, so the
   * ceiling is generous and `length` is checked for explicitly.
   */
  maxTokens: number;
  /** Low, not zero: the same brief twice should not produce two unrelated plans. */
  temperature: number;
  /** Context budget: going over it is reported rather than silently truncating the last file. */
  maxContextChars: number;
  maxFileChars: number;
}

export const MIN_BRIEF_CHARS = 12;

/** Reads the environment like the original module constants (invalid numbers fail at startup). */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): PlannerConfig {
  return {
    apiKey: env.OPENROUTER_API_KEY ?? '',
    baseUrl: env.LLM_BASE_URL ?? 'https://openrouter.ai/api/v1',
    model: env.LLM_MODEL ?? 'google/gemini-2.0-flash-001',
    maxTokens: pyInt(env.PM_MAX_TOKENS ?? '8000'),
    temperature: pyFloat(env.PM_TEMPERATURE ?? '0.3'),
    maxContextChars: pyInt(env.PM_MAX_CONTEXT_CHARS ?? '200000'),
    maxFileChars: pyInt(env.PM_MAX_FILE_CHARS ?? '60000'),
  };
}
