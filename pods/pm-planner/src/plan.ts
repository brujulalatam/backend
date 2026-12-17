import {
  type Dict,
  PyError,
  isDict,
  pyGet,
  pyIter,
  pyJoin,
  pyLen,
  pyOr,
  pyStr,
  pyStringSlice,
  pyStrip,
  pyStripValue,
  pyTruthy,
} from '@/py';

/** Something the caller should see, with the reason attached. */
export class PlanError extends PyError {}

// ---------------------------------------------------------------------------
// Context files
// ---------------------------------------------------------------------------

export interface SkippedFile {
  name: string;
  reason: unknown;
}

export interface ContextLimits {
  maxContextChars: number;
  maxFileChars: number;
}

/**
 * Turn the caller's files into prompt text, and say what was left out.
 *
 * `skipped` travels all the way back to the screen: a file that could not be
 * read is a hole in what the plan rests on, and the person who wrote the brief
 * is the only one who can tell whether it mattered.
 */
export function renderContext(files: unknown, limits: ContextLimits): [string, SkippedFile[]] {
  if (!pyTruthy(files)) return ['', []];

  const parts: string[] = [];
  const skipped: SkippedFile[] = [];
  let budget = limits.maxContextChars;

  for (const entry of pyIter(files)) {
    if (!isDict(entry)) {
      skipped.push({ name: pyStringSlice(pyStr(entry), 80), reason: 'not a file object' });
      continue;
    }
    const name = pyStr(pyOr(pyGet(entry, 'name'), 'unnamed'));
    const content = pyGet(entry, 'content');
    if (content === null) {
      skipped.push({ name, reason: pyOr(pyGet(entry, 'reason'), 'no content') });
      continue;
    }
    if (typeof content !== 'string') {
      skipped.push({ name, reason: 'content is not text' });
      continue;
    }
    if (!pyStrip(content)) {
      skipped.push({ name, reason: 'empty' });
      continue;
    }
    const length = pyLen(content);
    if (length > limits.maxFileChars) {
      skipped.push({
        name,
        reason: `${length} characters, over the ${limits.maxFileChars} limit for one file`,
      });
      continue;
    }
    if (length > budget) {
      skipped.push({
        name,
        reason: `the ${limits.maxContextChars}-character context budget was already full`,
      });
      continue;
    }
    budget -= length;
    parts.push(`=== FILE: ${name} ===\n${content}`);
  }

  if (parts.length === 0) return ['', skipped];

  let text = '=== CONTEXT PROVIDED BY THE USER ===\n\n' + parts.join('\n\n');
  if (skipped.length > 0) {
    const names = skipped.map((s) => s.name).join(', ');
    // The model is told too, not just the screen. A plan written as if it
    // had read everything, when it had not, is the failure this prevents.
    text +=
      `\n\n=== NOT READ ===\nThese files were provided but could not be ` +
      `included: ${names}. Do not assume what they contain.`;
  }
  return [text, skipped];
}

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------

/** A list of non-empty strings, or an empty list. Never raises. */
export function texts(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((s): s is string => typeof s === 'string' && pyStrip(s) !== '').map((s) => pyStrip(s));
}

/** Objects that have every required key as a non-empty string. */
export function objects(value: unknown, required: readonly string[]): Dict[] {
  if (!Array.isArray(value)) return [];
  return value.filter(
    (item): item is Dict =>
      isDict(item) && required.every((k) => typeof item[k] === 'string' && pyStrip(item[k] as string) !== ''),
  );
}

const CONSTRAINT_KINDS = new Set(['performance', 'security', 'compatibility', 'other']);

/** `kind in kinds` on a set: lists and dicts are unhashable in Python. */
function isKnownKind(kind: unknown): boolean {
  if (Array.isArray(kind)) throw new PyError("unhashable type: 'list'");
  if (isDict(kind)) throw new PyError("unhashable type: 'dict'");
  return typeof kind === 'string' && CONSTRAINT_KINDS.has(kind);
}

/** Turn the model's arguments into a plan, or say why they are not one. */
export function validate(raw: unknown): Dict {
  if (!isDict(raw)) throw new PlanError("the model's answer was not an object");

  const objective = pyGet(raw, 'objective');
  if (typeof objective !== 'string' || !pyStrip(objective)) {
    throw new PlanError('the plan has no objective');
  }

  const scopeRaw = isDict(pyGet(raw, 'scope')) ? (pyGet(raw, 'scope') as Dict) : {};
  const scope = {
    included: texts(pyGet(scopeRaw, 'included')),
    excluded: texts(pyGet(scopeRaw, 'excluded')),
  };
  const milestones = objects(pyGet(raw, 'milestones'), ['name', 'outcome']);
  const risks = objects(pyGet(raw, 'risks'), ['statement', 'mitigation']);
  const done = texts(pyGet(raw, 'doneCriteria'));

  const tasks: Dict[] = [];
  for (const t of objects(pyGet(raw, 'tasks'), ['id', 'title'])) {
    tasks.push({
      id: pyStrip(t.id as string),
      title: pyStrip(t.title as string),
      milestone: pyStripValue(pyOr(pyGet(t, 'milestone'), '')),
      dependsOn: texts(pyGet(t, 'dependsOn')),
    });
  }

  // What makes a plan actionable, named one by one so the retry can say which
  // part is missing. A document that says what a project covers but not what
  // to do about it is a scope note, not a plan.
  const missing: string[] = [];
  if (milestones.length === 0) missing.push('milestones');
  if (tasks.length === 0) missing.push('tasks');
  if (done.length === 0) missing.push('doneCriteria');
  if (missing.length > 0) {
    throw new PlanError('the plan is missing ' + missing.join(', ') + ' — a plan without those is not actionable');
  }

  const plan: Dict = {
    version: 1,
    objective: pyStrip(objective),
    scope,
    milestones,
    tasks,
    risks,
    openQuestions: texts(pyGet(raw, 'openQuestions')),
    doneCriteria: done,
    status: 'draft',
  };

  // Software-only sections. Absent is the normal case; empty lists would
  // suggest the model considered them and found none, which is different.
  const entities = objects(pyGet(raw, 'entities'), ['name', 'description']);
  if (entities.length > 0) {
    plan.entities = entities.map((e) => ({ name: e.name, description: e.description }));
  }
  const flows = objects(pyGet(raw, 'flows'), ['name']);
  if (flows.length > 0) {
    const kept = flows.map((f) => ({ name: f.name, steps: texts(pyGet(f, 'steps')) }));
    if (kept.some((f) => f.steps.length > 0)) plan.flows = kept;
  }
  const constraintsRaw = pyGet(raw, 'constraints');
  if (Array.isArray(constraintsRaw)) {
    const cons: Dict[] = [];
    for (const c of objects(constraintsRaw, ['statement'])) {
      const kind = pyGet(c, 'kind');
      cons.push({
        // Anything outside the enum collapses to "other" rather than being
        // dropped: the statement is the part that matters.
        kind: isKnownKind(kind) ? kind : 'other',
        statement: c.statement,
      });
    }
    if (cons.length > 0) plan.constraints = cons;
  }

  if ((plan.openQuestions as string[]).length === 0) {
    plan.openQuestions = [
      'This plan declared nothing open, which is almost never true. ' +
        'Read it assuming something was decided without being stated.',
    ];
  }

  return plan;
}

// ---------------------------------------------------------------------------
// Rendering a plan back to the model
// ---------------------------------------------------------------------------

function bullets(value: unknown, line: (item: unknown) => string): string {
  return pyIter(value).map(line).join('\n');
}

/** The plan as prose, for the model to read back. */
export function renderPlan(plan: Dict): string {
  const out = [`Objective: ${pyStr(pyGet(plan, 'objective', ''))}`];
  const scope = pyOr(pyGet(plan, 'scope'), {});
  const inc = pyGet(scope, 'included');
  if (pyTruthy(inc)) out.push('In scope:\n' + bullets(inc, (s) => `- ${pyStr(s)}`));
  const exc = pyGet(scope, 'excluded');
  if (pyTruthy(exc)) out.push('Out of scope:\n' + bullets(exc, (s) => `- ${pyStr(s)}`));
  const ms = pyGet(plan, 'milestones');
  if (pyTruthy(ms)) {
    out.push('Milestones:\n' + bullets(ms, (m) => `- ${pyStr(pyGet(m, 'name'))}: ${pyStr(pyGet(m, 'outcome'))}`));
  }
  const ts = pyGet(plan, 'tasks');
  if (pyTruthy(ts)) {
    out.push(
      'Tasks:\n' +
        bullets(ts, (t) => {
          const dependsOn = pyGet(t, 'dependsOn');
          const after = pyTruthy(dependsOn) ? ` (after ${pyJoin(', ', dependsOn)})` : '';
          return `- [${pyStr(pyGet(t, 'id'))}] ${pyStr(pyGet(t, 'title'))}${after}`;
        }),
    );
  }
  const rs = pyGet(plan, 'risks');
  if (pyTruthy(rs)) {
    out.push('Risks:\n' + bullets(rs, (r) => `- ${pyStr(pyGet(r, 'statement'))} → ${pyStr(pyGet(r, 'mitigation'))}`));
  }
  const oq = pyGet(plan, 'openQuestions');
  if (pyTruthy(oq)) out.push('Open questions:\n' + bullets(oq, (q) => `- ${pyStr(q)}`));
  const dc = pyGet(plan, 'doneCriteria');
  if (pyTruthy(dc)) out.push('Done when:\n' + bullets(dc, (d) => `- ${pyStr(d)}`));
  return out.join('\n\n');
}

