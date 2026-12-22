/**
 * Replay the o11y signal detectors over past telemetry and record the
 * webhook payloads production would have sent, without sending anything.
 *
 * Telemetry is read through the internal read proxy via the local
 * `kilo-read apl` command (never a direct Axiom token), with responses
 * cached on disk. The replay clock is enforced inside the replay client
 * (`src/signals/replay-client.ts`): no query can see rows at or after the
 * tick it serves.
 *
 * State starts empty, exactly as production did at go-live: findings stay
 * silent until the baseline completes (14 days of key-sighting backfill in
 * 90-minute slices per tick, plus one elapsed day). At the default
 * 15-minute tick that takes 56 hours of replayed time, so measure a day by
 * starting three days earlier and emitting from the day itself:
 *
 *   pnpm exec tsx services/o11y/scripts/replay-signals.ts \
 *     --start 2026-01-01T00:00:00Z --end 2026-01-05T00:00:00Z \
 *     --emit-from 2026-01-04T00:00:00Z --interval-minutes 15 \
 *     --cache-dir /tmp/o11y-replay-cache --output /tmp/o11y-replay-2026-01-04.jsonl
 *
 * Note the cadence differs from production (5-minute ticks): episode
 * timing (three clean ticks to close) stretches by the interval ratio.
 * Detector thresholds and logic are production's, unmodified.
 *
 * Output (JSON lines): one `{atMs, at, payload}` per webhook payload, one
 * `{atMs, at, incomplete, detectors}` per tick whose reads were incomplete
 * (reported, never counted as quiet), and a final `{kind: "summary", ...}`
 * with ticks run, incomplete ticks and payload counts by detector.
 * Exit codes: 0 complete, 3 completed with incomplete ticks, 1 failed.
 *
 * `--check-data` only reports, per dataset, whether the window has rows.
 * `--output` and `--cache-dir` must be outside this repo: payloads and
 * cached responses derive from production telemetry.
 */
import { execFile } from 'node:child_process';
import { createWriteStream } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import { once } from 'node:events';
import { finished } from 'node:stream/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs, promisify } from 'node:util';

import { z } from 'zod';

import { INTERNAL_READ_PROXY_AXIOM_ALLOWED_DATASETS } from '@kilocode/sts-contracts';

import {
  countDatasetRows,
  createDiskResponseCache,
  createReplayAxiomClient,
  createReplaySignalState,
  runReplayTick,
  type ReplayTransport,
} from '../src/signals/replay-client';
import { SIGNAL_DATASET } from '../src/signals/telemetry';

const execFileAsync = promisify(execFile);
const MINUTE_MS = 60 * 1000;
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');

const USAGE = `Usage:
  tsx services/o11y/scripts/replay-signals.ts --start ISO --end ISO --output PATH --cache-dir DIR [--emit-from ISO] [--interval-minutes N] [--kilo-read PATH]
  tsx services/o11y/scripts/replay-signals.ts --check-data --start ISO --end ISO [--datasets a,b] [--cache-dir DIR] [--kilo-read PATH]`;

function usageError(message: string): never {
  console.error(`${message}\n${USAGE}`);
  process.exit(2);
}

function parseTimeArg(value: string | undefined, flag: string): number {
  if (value === undefined) usageError(`missing ${flag}`);
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) usageError(`${flag} is not a parseable timestamp: ${value}`);
  return ms;
}

function outsideRepo(path: string | undefined, flag: string): string {
  if (path === undefined) usageError(`missing ${flag}`);
  const resolved = resolve(path);
  if (resolved === REPO_ROOT || resolved.startsWith(`${REPO_ROOT}${sep}`)) {
    usageError(`${flag} must be outside the repo: ${path}`);
  }
  return resolved;
}

const KiloReadResultSchema = z.looseObject({
  status: z.string(),
  columns: z.array(z.looseObject({ name: z.string() })).optional(),
  rows: z.array(z.array(z.unknown())).optional(),
  truncated: z.boolean().optional(),
  isPartial: z.boolean().optional(),
});

/** One `kilo-read apl --json` invocation; the CLI owns the proxy token lookup. */
function kiloReadTransport(kiloRead: string): ReplayTransport {
  return async request => {
    let stdout: string;
    try {
      ({ stdout } = await execFileAsync(
        kiloRead,
        [
          'apl',
          request.apl,
          '--start',
          new Date(request.startMs).toISOString(),
          '--end',
          new Date(request.endMs).toISOString(),
          '--max-rows',
          String(request.maxRows),
          '--json',
        ],
        { maxBuffer: 32 * 1024 * 1024 }
      ));
    } catch (error) {
      throw new Error(`kilo-read apl failed (${error instanceof Error ? error.name : 'unknown'})`);
    }
    let body: unknown;
    try {
      body = JSON.parse(stdout);
    } catch {
      throw new Error('kilo-read apl returned non-JSON output');
    }
    const parsed = KiloReadResultSchema.safeParse(body);
    if (!parsed.success || parsed.data.status !== 'ok') {
      throw new Error(
        `kilo-read apl status ${parsed.success ? parsed.data.status : 'unparseable'}`
      );
    }
    return {
      columns: (parsed.data.columns ?? []).map(column => column.name),
      rows: parsed.data.rows ?? [],
      truncated: parsed.data.truncated ?? false,
      isPartial: parsed.data.isPartial ?? false,
    };
  };
}

async function main(): Promise<number> {
  const { values } = parseArgs({
    options: {
      start: { type: 'string' },
      end: { type: 'string' },
      'emit-from': { type: 'string' },
      'interval-minutes': { type: 'string', default: '15' },
      output: { type: 'string' },
      'cache-dir': { type: 'string' },
      'kilo-read': { type: 'string', default: join(homedir(), '.local/bin/kilo-read') },
      datasets: { type: 'string' },
      'check-data': { type: 'boolean', default: false },
    },
  });
  const startMs = parseTimeArg(values.start, '--start');
  const endMs = parseTimeArg(values.end, '--end');
  if (startMs >= endMs) usageError('--start must be before --end');
  const intervalMinutes = Number(values['interval-minutes']);
  if (!Number.isInteger(intervalMinutes) || intervalMinutes < 1) {
    usageError('--interval-minutes must be a positive integer');
  }
  const cache =
    values['cache-dir'] === undefined
      ? undefined
      : createDiskResponseCache(outsideRepo(values['cache-dir'], '--cache-dir'));
  const transport = kiloReadTransport(values['kilo-read']);

  if (values['check-data']) {
    const datasets = (values.datasets ?? SIGNAL_DATASET).split(',').map(name => name.trim());
    const allowed = new Set<string>(INTERNAL_READ_PROXY_AXIOM_ALLOWED_DATASETS);
    for (const dataset of datasets) {
      if (!allowed.has(dataset)) {
        usageError(`dataset is not readable through the proxy: ${dataset}`);
      }
    }
    const client = createReplayAxiomClient({ cutoffMs: () => endMs, transport, cache });
    let exitCode = 0;
    for (const dataset of datasets) {
      try {
        const rowCount = await countDatasetRows(client, dataset, startMs, endMs);
        console.log(JSON.stringify({ dataset, hasRows: rowCount > 0, rowCount }));
      } catch {
        console.log(JSON.stringify({ dataset, hasRows: null, error: 'unavailable' }));
        exitCode = 3;
      }
    }
    return exitCode;
  }

  const outputPath = outsideRepo(values.output, '--output');
  if (cache === undefined) usageError('missing --cache-dir');
  const emitFromMs =
    values['emit-from'] === undefined ? startMs : parseTimeArg(values['emit-from'], '--emit-from');
  if (emitFromMs < startMs || emitFromMs > endMs) {
    usageError('--emit-from must lie inside [--start, --end]');
  }
  await mkdir(dirname(outputPath), { recursive: true });
  const out = createWriteStream(outputPath, { flags: 'w' });
  const writeLine = async (record: Record<string, unknown>) => {
    if (!out.write(`${JSON.stringify(record)}\n`)) await once(out, 'drain');
  };

  let cutoffMs = startMs;
  const client = createReplayAxiomClient({ cutoffMs: () => cutoffMs, transport, cache });
  const state = createReplaySignalState();
  const summary = {
    kind: 'summary' as const,
    start: new Date(startMs).toISOString(),
    end: new Date(endMs).toISOString(),
    emitFrom: new Date(emitFromMs).toISOString(),
    intervalMinutes,
    ticks: 0,
    warmupTicks: 0,
    incompleteTicks: 0,
    incompleteWarmupTicks: 0,
    payloads: 0,
    signalsByDetector: {} as Record<string, number>,
    opensByDetector: {} as Record<string, number>,
  };
  const stepMs = intervalMinutes * MINUTE_MS;
  for (let atMs = startMs; atMs <= endMs; atMs += stepMs) {
    cutoffMs = atMs;
    const tick = await runReplayTick({ client, state, nowMs: atMs });
    const warmup = atMs < emitFromMs;
    if (warmup) summary.warmupTicks += 1;
    else summary.ticks += 1;
    if (!tick.complete) {
      if (warmup) summary.incompleteWarmupTicks += 1;
      else summary.incompleteTicks += 1;
      if (!warmup) {
        await writeLine({
          atMs,
          at: new Date(atMs).toISOString(),
          incomplete: true,
          detectors: tick.detectorStatus,
        });
      }
    }
    if (warmup) continue;
    for (const payload of tick.payloads) {
      summary.payloads += 1;
      summary.signalsByDetector[payload.detectorId] =
        (summary.signalsByDetector[payload.detectorId] ?? 0) + 1;
      if (payload.episode.state === 'open') {
        summary.opensByDetector[payload.detectorId] =
          (summary.opensByDetector[payload.detectorId] ?? 0) + 1;
      }
      await writeLine({ atMs, at: new Date(atMs).toISOString(), payload });
    }
  }
  await writeLine(summary);
  out.end();
  await finished(out);
  console.error(JSON.stringify(summary));
  return summary.incompleteTicks + summary.incompleteWarmupTicks > 0 ? 3 : 0;
}

const entry = process.argv[1];
if (entry !== undefined && import.meta.url === pathToFileURL(resolve(entry)).href) {
  main().then(
    code => {
      process.exitCode = code;
    },
    (error: unknown) => {
      console.error(error instanceof Error ? `${error.name}: ${error.message}` : ' replay failed');
      process.exitCode = 1;
    }
  );
}
