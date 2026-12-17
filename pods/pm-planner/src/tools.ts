import { MIN_BRIEF_CHARS } from '@/config';
import type { PodContext } from '@/context';
import { ask } from '@/model';
import { PlanError, renderContext, renderPlan } from '@/plan';
import { PLAN_INSTRUCTION, REVISE_INSTRUCTION } from '@/prompts';
import { type Dict, isDict, isPyInt, pyGet, pyLen, pyOr, pyStripValue, pyTruthy } from '@/py';

async function askOrError(ctx: PodContext, instruction: string, user: string): Promise<Dict | { error: string }> {
  try {
    return await ask(ctx, instruction, user);
  } catch (exc) {
    if (exc instanceof PlanError) return { error: exc.message };
    throw exc;
  }
}

export async function handlePlan(ctx: PodContext, params: Dict): Promise<Dict> {
  const brief = pyStripValue(
    pyOr(pyOr(pyOr(pyGet(params, 'brief'), pyGet(params, 'idea')), pyGet(params, 'message')), ''),
  );
  if (pyLen(brief) < MIN_BRIEF_CHARS) {
    // Rejected here rather than sent to the model. A three-word brief comes
    // back as a plan about nothing, which reads like the product working.
    return { error: `the brief is too short — describe the idea in at least ${MIN_BRIEF_CHARS} characters` };
  }

  const [context, skipped] = renderContext(pyGet(params, 'context_files'), ctx.config);
  const user = context ? `${context}\n\n=== THE IDEA ===\n${brief}` : `=== THE IDEA ===\n${brief}`;

  const plan = await askOrError(ctx, PLAN_INSTRUCTION, user);
  if ('error' in plan) return plan;
  return { plan, skipped_files: skipped };
}

export async function handleRevise(ctx: PodContext, params: Dict): Promise<Dict> {
  const previous = pyGet(params, 'plan');
  if (!isDict(previous) || !pyTruthy(pyGet(previous, 'objective'))) {
    return { error: 'revise needs the plan being revised' };
  }
  const feedback = pyStripValue(pyOr(pyGet(params, 'feedback'), ''));
  if (!feedback) {
    return { error: 'revise needs the feedback that rejected the plan' };
  }

  const [context, skipped] = renderContext(pyGet(params, 'context_files'), ctx.config);
  // The previous plan goes in as readable text, not as JSON: this is the
  // input the model is asked to reconsider rather than to parse.
  const user = [
    context,
    '=== THE PLAN THEY REJECTED ===\n' + renderPlan(previous),
    '=== WHAT THEY SAID ===\n' + feedback,
  ]
    .filter((part) => part !== '')
    .join('\n\n');

  const plan = await askOrError(ctx, REVISE_INSTRUCTION, user);
  if ('error' in plan) return plan;

  const version = pyGet(previous, 'version');
  plan.version = isPyInt(version) && Number(version) > 0 ? Number(version) + 1 : 2;
  plan.revisionOf = { version: isPyInt(version) ? version : 1, feedback };
  return { plan, skipped_files: skipped };
}
