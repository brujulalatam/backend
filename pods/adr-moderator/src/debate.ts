import type { ModeratorConfig } from '@/config';
import { applyString, fieldValues, goJson, isObject, type JsonObject } from '@/gojson';

export interface Turn {
  agent: string;
  round: number;
  content: string;
}

export interface Cost {
  total_tokens_in: number;
  total_tokens_out: number;
  estimated_cost_usd: number;
}

/** Writes a JSON-RPC progress notification (no id); mcp-meta forwards it as an SSE progress event. */
export type ProgressEmitter = (agent: string, round: number, content: string) => Promise<void>;

const MAX_ROUNDS = 3;

const CONCESSION_MARKERS = [
  'i concede',
  "you're right",
  'you are right',
  'fair point, i agree',
  'i must agree',
  'i have to agree',
  'the advocate makes a compelling case',
  'the advocate is correct',
  'i cannot disagree',
  'i stand corrected',
];

/** Go's strings.ToLower maps U+0130 to a single 'i'; JavaScript adds a combining dot. */
function goToLower(text: string): string {
  return text.replace(/\u0130/g, 'i').toLowerCase();
}

export function hasConcession(text: string): boolean {
  const lower = goToLower(text);
  return CONCESSION_MARKERS.some((marker) => lower.includes(marker));
}

function sortKeys(object: JsonObject): JsonObject {
  return Object.fromEntries(Object.keys(object).sort().map((key) => [key, object[key]]));
}

function describeFetchError(error: unknown): string {
  if (error instanceof Error) {
    const cause = (error as Error & { cause?: unknown }).cause;
    if (cause instanceof Error && cause.message) return cause.message;
    return error.message;
  }
  return String(error);
}

/** Decodes the /v1/execute answer like the Go struct `{Result map[string]any; Error string}`. */
export function parseExecuteResponse(body: string): { result: JsonObject | null; error: string } {
  let data: unknown;
  try {
    data = JSON.parse(body);
  } catch {
    return { result: null, error: '' };
  }
  if (!isObject(data)) return { result: null, error: '' };
  let result: JsonObject | null = null;
  for (const candidate of fieldValues(data, 'result')) {
    if (candidate === null) result = null;
    else if (isObject(candidate)) result = { ...(result ?? {}), ...candidate };
  }
  return { result, error: applyString('', data, 'error') };
}

/** Calls another pod through mcp-meta's POST /v1/execute. The HTTP status is not checked, as in the original. */
export async function callPod(config: ModeratorConfig, tool: string, args: JsonObject): Promise<JsonObject | null> {
  const url = `${config.mcpURL}/v1/execute`;
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (config.apiKey !== '') headers['X-API-Key'] = config.apiKey;

  let response: Response;
  try {
    response = await globalThis.fetch(url, {
      method: 'POST',
      headers,
      body: goJson({ arguments: sortKeys(args), tool }),
    });
  } catch (error) {
    throw new Error(`call ${tool}: Post "${url}": ${describeFetchError(error)}`, { cause: error });
  }
  // Body read errors are ignored, as io.ReadAll's were.
  const data = await response.text().catch(() => '');
  const parsed = parseExecuteResponse(data);
  if (parsed.error !== '') throw new Error(`call ${tool}: ${parsed.error}`);
  return parsed.result;
}

function asString(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export async function runDebate(
  question: string,
  config: ModeratorConfig,
  emitProgress: ProgressEmitter,
): Promise<JsonObject> {
  const transcript: Turn[] = [];
  const cost: Cost = { total_tokens_in: 0, total_tokens_out: 0, estimated_cost_usd: 0 };
  let concessionDetected = false;

  const addCost = (result: JsonObject | null): void => {
    const tokensIn = result?.tokens_in;
    if (typeof tokensIn === 'number') cost.total_tokens_in += Math.trunc(tokensIn);
    const tokensOut = result?.tokens_out;
    if (typeof tokensOut === 'number') cost.total_tokens_out += Math.trunc(tokensOut);
  };

  for (let round = 1; round <= MAX_ROUNDS; round++) {
    // Advocate argues
    const advocateArgs: JsonObject = { question };
    if (round > 1) {
      // Pass the skeptic's last response
      let lastSkeptic = '';
      for (let i = transcript.length - 1; i >= 0; i--) {
        if (transcript[i].agent === 'skeptic') {
          lastSkeptic = transcript[i].content;
          break;
        }
      }
      advocateArgs.opponent_said = lastSkeptic;
    }

    let advocateResult: JsonObject | null;
    try {
      advocateResult = await callPod(config, 'adr-advocate.argue', advocateArgs);
    } catch (error) {
      return { error: `advocate round ${round}: ${message(error)}` };
    }
    const advocateArg = asString(advocateResult?.argument);
    addCost(advocateResult);
    transcript.push({ agent: 'advocate', round, content: advocateArg });
    await emitProgress('advocate', round, advocateArg);

    // Skeptic challenges
    const skepticArgs: JsonObject = { proposal: advocateArg };
    if (round > 1) skepticArgs.opponent_said = advocateArg;

    let skepticResult: JsonObject | null;
    try {
      skepticResult = await callPod(config, 'adr-skeptic.challenge', skepticArgs);
    } catch (error) {
      return { error: `skeptic round ${round}: ${message(error)}` };
    }
    const skepticArg = asString(skepticResult?.argument);
    addCost(skepticResult);
    transcript.push({ agent: 'skeptic', round, content: skepticArg });
    await emitProgress('skeptic', round, skepticArg);

    // Check for concession
    if (hasConcession(skepticArg) || hasConcession(advocateArg)) {
      concessionDetected = true;
      break;
    }
  }

  // Build transcript text for decision maker
  const transcriptText = transcript.map((turn) => `[${turn.agent.toUpperCase()}, round ${turn.round}]\n${turn.content}\n\n`).join('');

  // Decision maker
  let decisionResult: JsonObject | null;
  try {
    decisionResult = await callPod(config, 'adr-decision-maker.decide', { question, transcript: transcriptText });
  } catch (error) {
    return { error: `decision maker: ${message(error)}` };
  }
  const decision = asString(decisionResult?.decision);
  addCost(decisionResult);
  await emitProgress('decision-maker', 0, decision);

  // Writer
  let writerResult: JsonObject | null;
  try {
    writerResult = await callPod(config, 'adr-writer.write', { question, transcript: transcriptText, decision });
  } catch (error) {
    return { error: `writer: ${message(error)}` };
  }
  const adr = asString(writerResult?.adr);
  addCost(writerResult);

  // Ingest decision into Hebbian knowledge graph; failures are ignored.
  try {
    await callPod(config, 'hebbian.ingest', { question, answer: decision });
  } catch {
    // ignored, as in the original
  }

  // Cost estimate (deepseek pricing: ~$0.14/M input, ~$0.28/M output)
  cost.estimated_cost_usd = cost.total_tokens_in * 0.00000014 + cost.total_tokens_out * 0.00000028;

  return {
    adr,
    concession_detected: concessionDetected,
    cost,
    decision,
    question,
    rounds: Math.trunc(transcript.length / 2),
    transcript,
  };
}
