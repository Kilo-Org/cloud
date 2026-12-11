import { createHash } from 'node:crypto';
import { readFile, rename, writeFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { getModelVariants } from '@kilocode/app-shared/model-variants';
import * as z from 'zod';
import { BenchmarkPairSchema, benchmarkPairKey } from '@kilocode/auto-routing-contracts';
import type { DeciderCase } from '../datasets/decider-cases';
import { materializeLongContext } from '../datasets/long-context';
import { parseKiloRunEvents } from '../kilo-events';
import { createDeciderJudge } from '../decider-judge';
import { gradeDeciderOutput } from '../grading';
import { OPENROUTER_APP_TITLE, OPENROUTER_HTTP_REFERER } from '../openrouter';
import { OfflineSweepSchema, type OfflineSweep } from './schema';
import {
  containerTtftMs,
  requestDirectSweepCompletion,
  selectSweepCases,
  summarizeSweep,
} from './sweep';

const catalogSchema = z.object({
  data: z.array(
    z.object({
      id: z.string().min(1),
      opencode: z
        .object({
          variants: z.record(z.string(), z.record(z.string(), z.unknown())).optional(),
          reasoning_options: z.array(z.unknown()).nullable().catch(null).optional(),
          ai_sdk_provider: z.string().nullable().catch(null).optional(),
        })
        .optional(),
    })
  ),
});
const containerResponseSchema = z.object({
  exitCode: z.number().int(),
  durationMs: z.number().nonnegative(),
  stdoutLines: z.array(z.string()),
  timedOut: z.boolean().optional(),
});

const FINAL_ANSWER_SUFFIX =
  '\n\nIMPORTANT: Your final message must contain ONLY the answer in the exact requested format - no explanations, no preamble, no extra words.';

type SweepResult = OfflineSweep['pairs'][number]['results'][number];

function caseSplit(caseId: string): SweepResult['split'] {
  return createHash('sha256').update(caseId).digest().readUInt8(0) % 2 === 0 ? 'train' : 'heldOut';
}

export type OfflineSweepRun = {
  sweep: OfflineSweep;
  out: string;
  mode: 'sweep' | 'summarize';
};

export async function runOfflineSweep(
  argv: string[],
  env: NodeJS.ProcessEnv = process.env
): Promise<OfflineSweepRun> {
  const { values } = parseArgs({
    args: argv,
    options: {
      pairs: { type: 'string' },
      catalog: { type: 'string', default: 'live' },
      reps: { type: 'string', default: '1' },
      concurrency: { type: 'string', default: '16' },
      suite: { type: 'string', default: 'efficient' },
      'container-url': { type: 'string' },
      'cli-api-url': { type: 'string' },
      'concurrency-agentic': { type: 'string', default: '1' },
      'max-usd': { type: 'string' },
      out: { type: 'string' },
      resume: { type: 'string' },
      'summarize-only': { type: 'boolean', default: false },
      'skip-agentic': { type: 'boolean', default: false },
    },
  });
  if (values['summarize-only']) {
    if (!values.resume || !values.out) {
      throw new Error(
        'Usage: sweep:offline --summarize-only --resume sweep.json --out corrected.json'
      );
    }
    const sweep = OfflineSweepSchema.parse(JSON.parse(await readFile(values.resume, 'utf8')));
    sweep.summaries = summarizeSweep(sweep.pairs);
    await writeFile(`${values.out}.partial`, `${JSON.stringify(sweep, null, 2)}\n`);
    await rename(`${values.out}.partial`, values.out);
    return { sweep, out: values.out, mode: 'summarize' };
  }
  if (!values.pairs || !values.out || values['max-usd'] === undefined) {
    throw new Error(
      'Usage: sweep:offline --suite efficient|frontier --pairs pairs.json --catalog live|file.json --reps 1 --concurrency 16 --container-url http://localhost:3000 --cli-api-url <gateway-url> --concurrency-agentic 1 --max-usd <n> --out sweep.json [--resume sweep.json]'
    );
  }
  const reps = z.coerce.number().int().positive().parse(values.reps);
  const concurrency = z.coerce.number().int().positive().parse(values.concurrency);
  const suite = z.enum(['efficient', 'frontier']).parse(values.suite);
  const agenticConcurrency = z.coerce
    .number()
    .int()
    .positive()
    .parse(values['concurrency-agentic']);
  const cases = selectSweepCases(suite).filter(
    benchCase => !values['skip-agentic'] || benchCase.taskType !== 'agentic_execution'
  );
  const containerUrl = values['container-url'] ? new URL(values['container-url']) : null;
  const cliApiUrl = values['cli-api-url'] ?? env.KILO_CLI_API_URL;
  const kiloToken = env.KILO_TOKEN;
  if (cases.some(benchCase => benchCase.taskType === 'agentic_execution')) {
    if (!containerUrl || !cliApiUrl || !kiloToken) {
      throw new Error(
        'Agentic cases require --container-url, --cli-api-url (or KILO_CLI_API_URL), and KILO_TOKEN'
      );
    }
    z.url().parse(cliApiUrl);
  }
  const maxUsd = z.coerce.number().nonnegative().parse(values['max-usd']);
  const apiKey = env.OPENROUTER_API_KEY;
  if (!apiKey) throw new Error('OPENROUTER_API_KEY is required');
  const attributionHeaders = {
    'HTTP-Referer': OPENROUTER_HTTP_REFERER,
    'X-Title': OPENROUTER_APP_TITLE,
  };
  const pairs = z
    .array(BenchmarkPairSchema)
    .min(1)
    .parse(JSON.parse(await readFile(values.pairs, 'utf8')));
  const pairKeys = new Set(pairs.map(benchmarkPairKey));
  if (pairKeys.size !== pairs.length) throw new Error('Pairs must be unique');
  const catalogPath = values.catalog ?? 'live';
  let catalog: z.infer<typeof catalogSchema>;
  if (catalogPath === 'live') {
    const response = await fetch('https://app.kilo.ai/api/openrouter/models', {
      signal: AbortSignal.timeout(30_000),
    });
    if (!response.ok) throw new Error(`Catalog request failed: HTTP ${response.status}`);
    catalog = catalogSchema.parse(await response.json());
  } else {
    catalog = catalogSchema.parse(JSON.parse(await readFile(catalogPath, 'utf8')));
  }
  const catalogModels = new Map(catalog.data.map(model => [model.id, model]));
  const fragments = pairs.map(pair => {
    const model = catalogModels.get(pair.model);
    if (!model) throw new Error(`Model missing from catalog: ${pair.model}`);
    if (pair.variant === null) return {};
    const fragment = getModelVariants(model.opencode)?.[pair.variant];
    if (!fragment) throw new Error(`Variant missing from catalog: ${benchmarkPairKey(pair)}`);
    return fragment;
  });
  const previous = values.resume
    ? OfflineSweepSchema.parse(JSON.parse(await readFile(values.resume, 'utf8')))
    : null;
  if (previous && (previous.suite ?? 'efficient') !== suite) {
    throw new Error('Resume sweep must use the same suite');
  }
  if (
    previous &&
    (previous.pairs.length !== pairs.length ||
      previous.pairs.some(pair => !pairKeys.has(benchmarkPairKey(pair))))
  ) {
    throw new Error('Resume sweep must have the same model/variant pairs');
  }
  const previousPairs = new Map(previous?.pairs.map(pair => [benchmarkPairKey(pair), pair]) ?? []);
  const sweep: OfflineSweep = {
    startedAt: previous?.startedAt ?? new Date().toISOString(),
    suite,
    truncated: false,
    costUsd: previous?.costUsd ?? 0,
    graderCostUsd: previous?.graderCostUsd ?? 0,
    pairs: pairs.map(pair => ({
      ...pair,
      results: previousPairs.get(benchmarkPairKey(pair))?.results ?? [],
    })),
    summaries: [],
  };
  const casesById = new Map(cases.map(benchCase => [benchCase.id, benchCase]));
  const jobs: { pairIndex: number; benchCase: DeciderCase; rep: number }[] = [];
  for (const [pairIndex, pair] of sweep.pairs.entries()) {
    const done = new Set<string>();
    for (const result of pair.results) {
      const benchCase = casesById.get(result.caseId);
      const key = JSON.stringify([result.caseId, result.rep]);
      if (
        !benchCase ||
        result.rep >= reps ||
        result.routeKey !== `${benchCase.taskType}/${benchCase.subtaskType}` ||
        result.split !== caseSplit(result.caseId) ||
        done.has(key)
      ) {
        throw new Error('Resume sweep has incompatible or duplicate case results');
      }
      done.add(key);
    }
    for (let rep = 0; rep < reps; rep++) {
      for (const benchCase of cases) {
        if (!done.has(JSON.stringify([benchCase.id, rep])))
          jobs.push({ pairIndex, benchCase, rep });
      }
    }
  }
  let unknownCost = sweep.pairs.some(pair => pair.results.some(result => result.costUsd === null));
  if (unknownCost) sweep.truncated = true;
  const budgetAvailable = () => {
    if (!unknownCost && sweep.costUsd + sweep.graderCostUsd < maxUsd) return true;
    sweep.truncated = true;
    return false;
  };
  const baseJudge = createDeciderJudge({ apiKey, attributionHeaders });
  const judge: typeof baseJudge = async input => {
    if (!budgetAvailable()) throw new Error('Sweep budget exhausted before grading');
    const result = await baseJudge(input);
    sweep.graderCostUsd += result.costUsd;
    return result;
  };
  let writes = Promise.resolve();
  const out = values.out;
  const checkpoint = () => {
    sweep.summaries = summarizeSweep(sweep.pairs);
    const snapshot = `${JSON.stringify(sweep, null, 2)}\n`;
    writes = writes.then(async () => {
      await writeFile(`${out}.partial`, snapshot);
      await rename(`${out}.partial`, out);
    });
    return writes;
  };
  await checkpoint();
  let completed = 0;
  let stopping = false;
  const worker = async (pool: typeof jobs) => {
    while (!stopping && pool.length > 0) {
      if (!budgetAvailable()) return;
      const job = pool.pop();
      if (!job) return;
      const { pairIndex, benchCase, rep } = job;
      const pair = sweep.pairs[pairIndex];
      let ttftMs: number | null = null;
      let directLatencyMs: number | null = null;
      let modelCostUsd: number | null = null;
      let graderCostUsd = 0;
      let score: number | null = null;
      let error: string | null = null;
      let output: string | null = null;
      const prompts = benchCase.longContext ? materializeLongContext(benchCase) : benchCase;
      const agentic = benchCase.taskType === 'agentic_execution';
      const body = agentic
        ? JSON.stringify({
            model: pair.model,
            prompt: `${prompts.systemPrompt}\n\n${prompts.userPrompt}${FINAL_ANSWER_SUFFIX}`,
            kiloToken,
            kiloApiUrl: cliApiUrl,
            orgId: env.KILO_ORG_ID ?? null,
            timeoutMs: 180_000,
            variant: pair.variant,
          })
        : null;
      const started = performance.now();
      const startedWall = Date.now();
      if (!agentic) {
        const result = await requestDirectSweepCompletion({
          model: pair.model,
          fragment: fragments[pairIndex],
          systemPrompt: prompts.systemPrompt,
          userPrompt: prompts.userPrompt,
          apiKey,
          attributionHeaders,
          budgetAvailable,
        });
        modelCostUsd = result.costUsd;
        ttftMs = result.ttftMs;
        directLatencyMs = result.latencyMs;
        output = result.output;
        error = result.error;
        if (modelCostUsd !== null) sweep.costUsd += modelCostUsd;
        if (output === '') {
          score = 0;
          output = null;
        }
      }
      if (agentic) {
        if (!budgetAvailable()) {
          error = 'Sweep budget exhausted before request';
        } else {
          try {
            if (!containerUrl) throw new Error('Agentic cases require a container URL');
            const response = await fetch(new URL('/run', containerUrl), {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body,
              signal: AbortSignal.timeout(195_000 * agenticConcurrency),
            });
            if (!response.ok) {
              await response.body?.cancel();
              error = `Container returned HTTP ${response.status}`;
            } else {
              const result = containerResponseSchema.parse(await response.json());
              const parsed = parseKiloRunEvents(result.stdoutLines);
              modelCostUsd = parsed.costUsd;
              ttftMs = containerTtftMs(result.stdoutLines, startedWall);
              if (modelCostUsd !== null) sweep.costUsd += modelCostUsd;
              if (result.timedOut || result.exitCode !== 0) {
                error = result.timedOut
                  ? 'Container CLI timed out'
                  : `Container CLI exited ${result.exitCode}`;
              } else {
                output = parsed.text;
                error = modelCostUsd === null ? 'usage_missing' : null;
                if (output.length === 0) {
                  score = 0;
                  error = 'Container response is missing answer content';
                  output = null;
                }
              }
            }
          } catch {
            error = 'Container transport or body read failed';
          }
        }
      }
      if (error === 'Sweep budget exhausted before request') {
        sweep.truncated = true;
        return;
      }
      if (modelCostUsd === null) {
        unknownCost = true;
        sweep.truncated = true;
      }
      const latencyMs = directLatencyMs ?? performance.now() - started;
      if (output !== null) {
        const grade = await gradeDeciderOutput(benchCase.check, {
          userPrompt: prompts.userPrompt,
          output,
          judge,
        });
        score = grade.score;
        graderCostUsd = grade.costUsd;
        error = grade.score === null ? 'grader_failed' : (grade.graderError ?? error);
      }
      pair.results.push({
        caseId: benchCase.id,
        rep,
        routeKey: `${benchCase.taskType}/${benchCase.subtaskType}`,
        split: caseSplit(benchCase.id),
        score,
        costUsd: modelCostUsd,
        graderCostUsd,
        latencyMs,
        ttftMs,
        error,
        output,
      });
      completed++;
      if (completed % 200 === 0) {
        try {
          await checkpoint();
        } catch (writeError) {
          stopping = true;
          throw writeError;
        }
      }
    }
  };
  const directJobs = jobs.filter(job => job.benchCase.taskType !== 'agentic_execution').reverse();
  const agenticJobs = jobs.filter(job => job.benchCase.taskType === 'agentic_execution').reverse();
  const results = await Promise.allSettled([
    ...Array.from({ length: Math.min(concurrency, directJobs.length) }, () => worker(directJobs)),
    ...Array.from({ length: Math.min(agenticConcurrency, agenticJobs.length) }, () =>
      worker(agenticJobs)
    ),
  ]);
  await checkpoint();
  for (const result of results) {
    if (result.status === 'rejected') throw result.reason;
  }
  return { sweep, out, mode: 'sweep' };
}
