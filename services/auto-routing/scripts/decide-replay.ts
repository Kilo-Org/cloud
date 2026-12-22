import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import {
  AUTO_ROUTING_PRODUCTION_ORIGIN,
  detectRequiredInputModalities,
  estimateRoutingTokens,
  MirrorPayloadSchema,
  normalizeClassifierInput,
  type MirrorPayload,
} from '@kilocode/auto-routing-contracts';
import {
  CLASSIFIER_CASES,
  type ClassifierCase,
} from '../../auto-routing-benchmark/src/datasets/classifier-cases';
import type { Dist, ReplayMetrics } from '../../auto-routing-benchmark/src/scoreboard/schema';

type ChatBody = {
  model: string;
  stream: boolean;
  messages: { role: 'system' | 'user' | 'assistant'; content: string }[];
  tools?: {
    type: 'function';
    function: {
      name: string;
      description: string;
      parameters: { type: 'object'; properties: { path: { type: 'string' } }; required: string[] };
    };
  }[];
};

type Scenario = keyof ReplayMetrics['scenarios'];
type Samples = { durations: number[]; errors: number; costUsd: number };

function positiveInteger(value: string, flag: string): number {
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number < 1) {
    throw new Error(`${flag} must be a positive integer`);
  }
  return number;
}

export function chatBody(testCase: ClassifierCase): ChatBody {
  const { input } = testCase;
  if (!input.userPromptPrefix) throw new Error('Golden case is missing a user prompt');
  return {
    model: input.requestedModel,
    stream: input.stream,
    messages: [
      ...(input.systemPromptPrefix
        ? [{ role: 'system' as const, content: input.systemPromptPrefix }]
        : []),
      { role: 'user', content: input.userPromptPrefix },
    ],
    ...(input.hasTools
      ? {
          tools: [
            {
              type: 'function' as const,
              function: {
                name: 'read_file',
                description: 'Read a file in the workspace',
                parameters: {
                  type: 'object' as const,
                  properties: { path: { type: 'string' as const } },
                  required: ['path'],
                },
              },
            },
          ],
        }
      : {}),
  };
}

export function decidePayload(
  body: ChatBody,
  identity: { userId: string; sessionId: string; machineId: string }
): MirrorPayload {
  const input = normalizeClassifierInput('chat_completions', body);
  if (!input) throw new Error('Could not normalize the synthetic request');
  const requiredInputModalities = detectRequiredInputModalities(body);
  const promptTokensEstimate = estimateRoutingTokens(body);
  return MirrorPayloadSchema.parse({
    input,
    ...identity,
    organizationId: null,
    clientRequestId: null,
    mode: null,
    userAgent: 'auto-routing-decide-replay',
    bodyBytes: Buffer.byteLength(JSON.stringify(body)),
    ...(requiredInputModalities.length > 0 || promptTokensEstimate > 0
      ? {
          constraints: {
            ...(requiredInputModalities.length > 0 ? { requiredInputModalities } : {}),
            ...(promptTokensEstimate > 0 ? { promptTokensEstimate } : {}),
          },
        }
      : {}),
  });
}

function distribution(durations: number[]): Dist {
  const sorted = durations.toSorted((a, b) => a - b);
  const percentile = (fraction: number): number | null =>
    sorted[Math.ceil(sorted.length * fraction) - 1] ?? null;
  return { n: sorted.length, p50: percentile(0.5), p90: percentile(0.9), p99: percentile(0.99) };
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      url: { type: 'string', default: 'http://127.0.0.1:8810' },
      sessions: { type: 'string', default: '36' },
      concurrency: { type: 'string', default: '3' },
      'turn-gap-ms': { type: 'string', default: '1000' },
      out: { type: 'string', default: 'replay.json' },
      'user-id': { type: 'string' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  if (values.help) {
    console.log(
      'Usage: pnpm --filter auto-routing replay --user-id <dev-user-id> [--url http://127.0.0.1:8810] [--sessions 36] [--concurrency 3] [--turn-gap-ms 1000] [--out replay.json]\n' +
        'Set AUTO_ROUTING_DECIDE_STS_TOKEN to an AI Gateway STS service token scoped to auto-routing:decide. Use https://auto-routing.kiloapps.io or a numeric loopback origin without proxy settings. Each session sends cold, warm_new_turn, and exact_repeat requests in order, waiting between turns outside the timed region. Requests time out after 30 seconds. An auth refusal aborts the run without writing a report.'
    );
    return;
  }
  const token = process.env.AUTO_ROUTING_DECIDE_STS_TOKEN?.trim();
  if (!token) throw new Error('AUTO_ROUTING_DECIDE_STS_TOKEN must be set');
  const userId = values['user-id']?.trim() ?? '';
  if (!userId) throw new Error('--user-id is required; pass a seeded local user ID');
  const sessions = positiveInteger(values.sessions, '--sessions');
  const concurrency = positiveInteger(values.concurrency, '--concurrency');
  const turnGapMs = Number(values['turn-gap-ms']);
  if (!Number.isSafeInteger(turnGapMs) || turnGapMs < 0 || turnGapMs > 2_147_483_647) {
    throw new Error('--turn-gap-ms must be an integer between 0 and 2147483647');
  }
  const url = new URL(values.url);
  const loopback =
    (url.protocol === 'http:' || url.protocol === 'https:') &&
    (url.hostname === '127.0.0.1' || url.hostname === '[::1]');
  if (
    (!loopback && url.origin !== AUTO_ROUTING_PRODUCTION_ORIGIN) ||
    url.username ||
    url.password ||
    url.pathname !== '/' ||
    url.search ||
    url.hash
  ) {
    throw new Error('--url must be https://auto-routing.kiloapps.io or a numeric loopback origin');
  }
  if (
    loopback &&
    Object.keys(process.env).some(name =>
      /^(?:NODE_USE_ENV_PROXY|(?:HTTPS?|ALL)_PROXY)$/i.test(name)
    )
  ) {
    throw new Error('Loopback replay requires proxy environment variables to be unset');
  }
  const target = url.origin;
  const startedAt = new Date().toISOString();
  const samples: Record<Scenario, Samples> = {
    cold: { durations: [], errors: 0, costUsd: 0 },
    warm_new_turn: { durations: [], errors: 0, costUsd: 0 },
    exact_repeat: { durations: [], errors: 0, costUsd: 0 },
  };
  const abort = new AbortController();

  async function measure(scenario: Scenario, payload: string): Promise<void> {
    const started = performance.now();
    let failed = false;
    try {
      const response = await fetch(`${target}/decide`, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: payload,
        signal: AbortSignal.any([abort.signal, AbortSignal.timeout(30_000)]),
        redirect: 'error',
      });
      if (response.status === 401 || response.status === 403) {
        abort.abort(
          new Error(`/decide refused the scoped STS credential (HTTP ${response.status})`)
        );
        abort.signal.throwIfAborted();
      }
      failed = !response.ok;
      if (response.ok) {
        const result: unknown = await response.json();
        if (
          typeof result === 'object' &&
          result !== null &&
          'cost' in result &&
          typeof result.cost === 'number' &&
          Number.isFinite(result.cost) &&
          result.cost >= 0
        ) {
          samples[scenario].costUsd += result.cost;
        } else {
          failed = true;
        }
      } else {
        await response.arrayBuffer();
      }
    } catch {
      abort.signal.throwIfAborted();
      failed = true;
    }
    samples[scenario].durations.push(performance.now() - started);
    if (failed) samples[scenario].errors += 1;
  }

  async function replaySession(index: number): Promise<void> {
    const caseIndex = Math.floor((index * CLASSIFIER_CASES.length) / sessions);
    const firstCase = CLASSIFIER_CASES[caseIndex];
    const nextCase = CLASSIFIER_CASES[(caseIndex + 1) % CLASSIFIER_CASES.length];
    if (!firstCase || !nextCase?.input.userPromptPrefix) {
      throw new Error('Golden cases must contain at least two user prompts');
    }
    const identity = { userId, sessionId: randomUUID(), machineId: randomUUID() };
    const body = chatBody(firstCase);
    await measure('cold', JSON.stringify(decidePayload(body, identity)));
    await delay(turnGapMs, undefined, { signal: abort.signal });
    body.messages.push(
      { role: 'assistant', content: 'The requested work is complete. What should I work on next?' },
      { role: 'user', content: nextCase.input.userPromptPrefix }
    );
    const warmPayload = JSON.stringify(decidePayload(body, identity));
    await measure('warm_new_turn', warmPayload);
    await delay(turnGapMs, undefined, { signal: abort.signal });
    await measure('exact_repeat', warmPayload);
  }

  let nextSession = 0;
  await Promise.all(
    Array.from({ length: Math.min(concurrency, sessions) }, async () => {
      while (nextSession < sessions) {
        await replaySession(nextSession++);
      }
    })
  );
  const scenarioMetrics = (scenario: Scenario) => ({
    ...distribution(samples[scenario].durations),
    errors: samples[scenario].errors,
    costUsd: samples[scenario].costUsd,
  });
  const result: ReplayMetrics = {
    kind: 'replay',
    target,
    startedAt,
    sessions,
    turnGapMs,
    scenarios: {
      cold: scenarioMetrics('cold'),
      warm_new_turn: scenarioMetrics('warm_new_turn'),
      exact_repeat: scenarioMetrics('exact_repeat'),
    },
  };
  await mkdir(dirname(values.out), { recursive: true });
  await writeFile(values.out, `${JSON.stringify(result, null, 2)}\n`);
  console.log(`Wrote replay metrics to ${values.out}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : 'Replay failed');
    process.exitCode = 1;
  });
}
