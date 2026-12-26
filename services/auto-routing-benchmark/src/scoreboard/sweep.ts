import { createHash } from 'node:crypto';
import * as z from 'zod';
import { DECIDER_CASES, FRONTIER_CASES } from '../datasets/decider-cases';
import type { OfflineSweepSummary } from './schema';

type SweepResult = {
  caseId: string;
  rep: number;
  routeKey: string;
  split: 'train' | 'heldOut';
  score: number | null;
  costUsd: number | null;
  graderCostUsd: number;
  latencyMs: number;
  ttftMs?: number | null;
  error: string | null;
  output?: string | null;
};

type SweepPair = {
  model: string;
  variant: string | null;
  results: SweepResult[];
};

/** Canonical sweep result error strings shared by producers, classifiers, and consumers. */
export const SWEEP_ERRORS = {
  budgetExhaustedBeforeRequest: 'Sweep budget exhausted before request',
  usageMissing: 'usage_missing',
  openRouterMissingAnswer: 'OpenRouter response is missing answer content',
  openRouterTransportFailed: 'OpenRouter transport or body read failed',
  containerMissingAnswer: 'Container response is missing answer content',
  containerTransportFailed: 'Container transport or body read failed',
  graderFailed: 'grader_failed',
} as const;

/** Same deterministic train/held-out split the offline sweep uses. */
export function caseSplitForId(caseId: string): 'train' | 'heldOut' {
  return createHash('sha256').update(caseId).digest().readUInt8(0) % 2 === 0 ? 'train' : 'heldOut';
}

export type SweepTokenUsage = {
  promptTokens: number | null;
  completionTokens: number | null;
};

export function selectSweepCases(suite: 'efficient' | 'frontier' = 'efficient') {
  return suite === 'frontier' ? FRONTIER_CASES : DECIDER_CASES;
}

const streamChunkSchema = z.object({
  choices: z
    .array(
      z.object({
        delta: z
          .object({
            content: z.string().nullish(),
            reasoning: z.string().nullish(),
            reasoning_content: z.string().nullish(),
            reasoning_details: z.array(z.unknown()).nullish(),
          })
          .optional(),
      })
    )
    .optional(),
  usage: z
    .object({
      cost: z.number().nonnegative().nullish(),
      is_byok: z.boolean().nullish(),
      cost_details: z
        .object({ upstream_inference_cost: z.number().nonnegative().nullish() })
        .nullish(),
      prompt_tokens: z.number().int().nonnegative().nullish(),
      completion_tokens: z.number().int().nonnegative().nullish(),
    })
    .nullish(),
  error: z.unknown().optional(),
});

export async function readSweepCompletion(
  response: Response,
  startedAt: number,
  now: () => number = () => performance.now()
): Promise<{
  output: string;
  costUsd: number | null;
  ttftMs: number | null;
  tokenUsage?: SweepTokenUsage;
}> {
  if (!response.body) throw new Error('OpenRouter response has no stream');
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let data: string[] = [];
  let output = '';
  let costUsd: number | null = null;
  let byok = false;
  let ttftMs: number | null = null;
  let tokenUsage: SweepTokenUsage | undefined;
  let done = false;
  const consumeEvent = () => {
    if (data.length === 0) return;
    const payload = data.join('\n');
    data = [];
    if (payload === '[DONE]') {
      done = true;
      return;
    }
    const chunk = streamChunkSchema.parse(JSON.parse(payload));
    if (chunk.error != null) throw new Error('OpenRouter stream returned an error');
    for (const choice of chunk.choices ?? []) {
      const delta = choice.delta;
      if (!delta) continue;
      if (
        ttftMs === null &&
        (delta.content ||
          delta.reasoning ||
          delta.reasoning_content ||
          (delta.reasoning_details?.length ?? 0) > 0)
      ) {
        ttftMs = Math.max(0, now() - startedAt);
      }
      output += delta.content ?? '';
    }
    if (chunk.usage) {
      const usage = chunk.usage;
      const upstream = usage.cost_details?.upstream_inference_cost;
      const billingFrame =
        Object.hasOwn(usage, 'cost') ||
        (usage.cost_details != null &&
          Object.hasOwn(usage.cost_details, 'upstream_inference_cost'));
      // BYOK bills the router fee and provider usage separately. Billing frames
      // are cumulative receipts, so do not sum frames or combine partial receipts.
      const wasByok = byok;
      if (usage.is_byok === true) byok = true;
      if (byok) {
        if (billingFrame) {
          costUsd = usage.cost != null && upstream != null ? usage.cost + upstream : null;
        } else if (!wasByok) {
          costUsd = null;
        }
      } else if (billingFrame) {
        costUsd = usage.cost ?? null;
      }
    }
    if (chunk.usage?.prompt_tokens != null || chunk.usage?.completion_tokens != null) {
      tokenUsage = {
        promptTokens: chunk.usage.prompt_tokens ?? tokenUsage?.promptTokens ?? null,
        completionTokens: chunk.usage.completion_tokens ?? tokenUsage?.completionTokens ?? null,
      };
    }
  };
  const consumeLine = (line: string) => {
    const normalized = line.endsWith('\r') ? line.slice(0, -1) : line;
    if (normalized === '') consumeEvent();
    else if (normalized.startsWith('data:')) data.push(normalized.slice(5).replace(/^ /, ''));
  };
  try {
    while (!done) {
      const chunk: ReadableStreamReadResult<Uint8Array> = await reader.read();
      buffer += chunk.done ? decoder.decode() : decoder.decode(chunk.value, { stream: true });
      let newline: number;
      while (!done && (newline = buffer.indexOf('\n')) >= 0) {
        consumeLine(buffer.slice(0, newline));
        buffer = buffer.slice(newline + 1);
      }
      if (chunk.done) break;
    }
    if (!done) {
      if (buffer) consumeLine(buffer);
      consumeEvent();
    }
    if (!done) throw new Error('OpenRouter stream ended before [DONE]');
    return { output, costUsd, ttftMs, ...(tokenUsage ? { tokenUsage } : {}) };
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

export type DirectSweepCompletion = {
  output: string | null;
  costUsd: number | null;
  ttftMs: number | null;
  latencyMs: number;
  error: string | null;
  tokenUsage?: SweepTokenUsage;
};

export async function requestDirectSweepCompletion(input: {
  model: string;
  fragment: Record<string, unknown>;
  systemPrompt: string;
  userPrompt: string;
  apiKey: string;
  attributionHeaders: Record<string, string>;
  budgetAvailable: () => boolean;
  fetchImpl?: typeof fetch;
  beforeRequest?: () => Promise<boolean>;
  onAttemptComplete?: (completion: DirectSweepCompletion) => void;
}): Promise<DirectSweepCompletion> {
  const body = JSON.stringify({
    ...input.fragment,
    model: input.model,
    messages: [
      { role: 'system', content: input.systemPrompt },
      { role: 'user', content: input.userPrompt },
    ],
    stream: true,
    usage: { include: true },
  });
  const started = performance.now();
  const failure = (error: string | null): DirectSweepCompletion => ({
    output: null,
    costUsd: null,
    ttftMs: null,
    latencyMs: performance.now() - started,
    error,
  });
  if (!input.budgetAvailable() || (input.beforeRequest && !(await input.beforeRequest()))) {
    return failure(SWEEP_ERRORS.budgetExhaustedBeforeRequest);
  }
  let error: string | null = null;
  let completed: DirectSweepCompletion | null = null;
  try {
    const response = await (input.fetchImpl ?? fetch)(
      'https://openrouter.ai/api/v1/chat/completions',
      {
        method: 'POST',
        headers: {
          ...input.attributionHeaders,
          Authorization: `Bearer ${input.apiKey}`,
          'Content-Type': 'application/json',
        },
        body,
        redirect: 'manual',
        signal: AbortSignal.timeout(170_000),
      }
    );
    if (!response.ok) {
      await response.body?.cancel();
      error = `OpenRouter returned HTTP ${response.status}`;
    } else {
      const result = await readSweepCompletion(response, started);
      completed = {
        ...result,
        latencyMs: performance.now() - started,
        error:
          result.output.length === 0
            ? SWEEP_ERRORS.openRouterMissingAnswer
            : result.costUsd === null
              ? SWEEP_ERRORS.usageMissing
              : null,
      };
    }
  } catch {
    error = SWEEP_ERRORS.openRouterTransportFailed;
  }
  const outcome = completed ?? failure(error);
  input.onAttemptComplete?.(outcome);
  return outcome;
}

const timedEventSchema = z.object({
  type: z.string(),
  timestamp: z.number().optional(),
  text: z.string().optional(),
  time: z.object({ start: z.number().optional() }).optional(),
  part: z
    .object({
      text: z.string().optional(),
      time: z.object({ start: z.number().optional() }).optional(),
    })
    .optional(),
});

export function containerTtftMs(lines: string[], startedAt: number): number | null {
  for (const line of lines) {
    let json: unknown;
    try {
      json = JSON.parse(line);
    } catch {
      continue;
    }
    const parsed = timedEventSchema.safeParse(json);
    if (!parsed.success) continue;
    const event = parsed.data;
    if (event.type !== 'text' || !(event.part?.text ?? event.text)) continue;
    const timestamp = event.timestamp ?? event.part?.time?.start ?? event.time?.start;
    return timestamp !== undefined && timestamp >= startedAt ? timestamp - startedAt : null;
  }
  return null;
}

export function median(values: number[]): number | null {
  if (values.length === 0) return null;
  values.sort((a, b) => a - b);
  const middle = Math.floor(values.length / 2);
  return values.length % 2 === 0 ? (values[middle - 1] + values[middle]) / 2 : values[middle];
}

export function isGradedSweepResult(
  result: SweepResult
): result is SweepResult & { score: number } {
  return (
    result.score !== null &&
    (result.error === null ||
      result.error === SWEEP_ERRORS.usageMissing ||
      result.error === SWEEP_ERRORS.openRouterMissingAnswer ||
      result.error === SWEEP_ERRORS.containerMissingAnswer)
  );
}
export function summarizeSweepResults(results: readonly SweepResult[]) {
  const graded = results.filter(isGradedSweepResult);
  const costs = graded.flatMap(result => (result.costUsd === null ? [] : [result.costUsd]));
  const latencies = graded.map(result => result.latencyMs);
  const ttfts = graded.flatMap(result => (result.ttftMs == null ? [] : [result.ttftMs]));
  return {
    cases: graded.length,
    pricedCases: costs.length,
    errors: results.length - graded.length,
    accuracy:
      graded.length > 0
        ? graded.reduce((sum, result) => sum + result.score, 0) / graded.length
        : null,
    avgCostUsd: costs.length > 0 ? costs.reduce((sum, cost) => sum + cost, 0) / costs.length : null,
    p50LatencyMs: median(latencies),
    p50TtftMs: median(ttfts),
  };
}

export function summarizeSweep(pairs: readonly SweepPair[]): OfflineSweepSummary[] {
  return pairs.flatMap(pair => {
    const groups = new Map<string, SweepResult[]>();
    for (const result of pair.results) {
      const key = JSON.stringify([result.routeKey, result.split]);
      const group = groups.get(key);
      if (group) group.push(result);
      else groups.set(key, [result]);
    }
    return [...groups.values()].map(results => {
      const metrics = summarizeSweepResults(results);
      return {
        model: pair.model,
        variant: pair.variant,
        routeKey: results[0].routeKey,
        split: results[0].split,
        accuracy: metrics.accuracy,
        cases: metrics.cases,
        errors: metrics.errors,
        avgCostUsd: metrics.avgCostUsd,
        p50LatencyMs: metrics.p50LatencyMs,
        p50TtftMs: metrics.p50TtftMs,
      };
    });
  });
}
