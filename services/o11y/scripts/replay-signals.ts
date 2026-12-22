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
 * 90-minute slices per tick, plus one elapsed day). A run whose lead-in
 * cannot finish the baseline by `--emit-from` is refused, and a measured
 * tick that still runs with an incomplete baseline (backfill failures can
 * delay completion) is reported as `baselineIncomplete` and exits 3: a
 * silent-baseline tick can emit nothing, so counting it as quiet would
 * fabricate a clean result. At the production 5-minute cadence the
 * baseline needs both 224 backfill ticks and 24 elapsed hours, so measure
 * a day with a full day of lead-in:
 *
 *   pnpm exec tsx services/o11y/scripts/replay-signals.ts \
 *     --start 2026-01-03T00:00:00Z --end 2026-01-05T00:00:00Z \
 *     --emit-from 2026-01-04T00:00:00Z \
 *     --cache-dir /tmp/o11y-replay-cache --output /tmp/o11y-replay-2026-01-04.jsonl
 *
 * That run is 576 ticks (288 lead-in + 288 measured). Each tick sends 4-5
 * proxy requests (four detector reads, plus backfill until the baseline
 * completes), up to 7 with release-delta reads — roughly 2,900 requests
 * for the day, at most about 4,050, before bucket splits and retries. The
 * read proxy admits 60 requests per minute per token, so requests are
 * paced at least 1.05s apart (override with `--pace-ms`) and rate-limited
 * attempts retry with backoff: budget at least an hour of wall time for a
 * cold-cache day. Cache hits skip the proxy entirely.
 *
 * The replay runs every production tick, so `--start`, `--emit-from` and
 * `--end` must fall on a 5-minute boundary. `--end` must be at least 30
 * minutes before now: an unsettled window can read short and would then be
 * cached as if complete.
 *
 * Output (JSON lines): one `{atMs, at, payload}` per webhook payload, one
 * `{atMs, at, incomplete, baselineIncomplete, detectors}` per measured tick
 * that could not see fully (reported, never counted as quiet), and a final
 * `{kind: "summary", ...}` with ticks run, incomplete and
 * baseline-incomplete ticks, proxy requests sent, and payload counts by
 * detector. Exit codes: 0 complete, 3 completed with unseen ticks, 1 failed.
 *
 * `--check-data` only reports, per dataset, whether the window has rows.
 * `--output` and `--cache-dir` must be outside this repo: payloads and
 * cached responses derive from production telemetry.
 */
import { execFile } from 'node:child_process';
import { createWriteStream } from 'node:fs';
import { chmod, mkdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { once } from 'node:events';
import { finished } from 'node:stream/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs, promisify } from 'node:util';

import { INTERNAL_READ_PROXY_AXIOM_ALLOWED_DATASETS } from '@kilocode/sts-contracts';

import {
  checkBaselineLeadIn,
  countDatasetRows,
  createDiskResponseCache,
  createPacedTransport,
  createReplayAxiomClient,
  createReplaySignalState,
  INGESTION_MARGIN_MS,
  isWithinDir,
  mergeReplaySourceStatus,
  onTickGrid,
  parseKiloReadResult,
  ReplayTransportError,
  replayWindowSettled,
  resolveRealAncestorPath,
  runReplayTick,
  type ReplayTransport,
} from '../src/signals/replay-client';
import { REFUSAL_SOURCE_IDS, type RefusalSourceId } from '../src/signals/state-types';
import { SIGNAL_DATASET } from '../src/signals/telemetry';
import { SIGNAL_RUN_INTERVAL_MINUTES } from '../src/signals/tick';

const execFileAsync = promisify(execFile);
const MINUTE_MS = 60 * 1000;
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const REAL_REPO_ROOT = resolveRealAncestorPath(REPO_ROOT);

const USAGE = `Usage:
  tsx services/o11y/scripts/replay-signals.ts --start ISO --end ISO --output PATH --cache-dir DIR [--emit-from ISO] [--sources vercel|all] [--pace-ms N] [--kilo-read PATH]
  tsx services/o11y/scripts/replay-signals.ts --check-data --start ISO --end ISO [--datasets a,b] [--cache-dir DIR] [--pace-ms N] [--kilo-read PATH]`;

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
  // Compare real paths (nearest existing ancestor resolved through symlinks), so a
  // symlinked prefix into the repo cannot pass as outside it.
  const resolved = resolveRealAncestorPath(path);
  if (isWithinDir(resolved, REAL_REPO_ROOT)) {
    usageError(`${flag} must be outside the repo: ${path}`);
  }
  return resolved;
}

/**
 * One `kilo-read apl --json` invocation; the CLI owns the proxy token lookup.
 * A failed invocation keeps the first stderr line (the CLI reports the proxy
 * status there, e.g. `Request failed (429): rate_limited (retry after 12s)`),
 * so the paced transport can classify and retry rate limits.
 */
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
      const stderr =
        error !== null && typeof error === 'object' && 'stderr' in error
          ? String(error.stderr)
          : '';
      const firstLine =
        stderr
          .split('\n')
          .map(line => line.trim())
          .find(line => line !== '') ?? (error instanceof Error ? error.name : 'unknown');
      const failure = new ReplayTransportError(`kilo-read apl failed: ${firstLine.slice(0, 200)}`);
      const retryAfter = /retry after (\d+)s/i.exec(stderr);
      if (retryAfter !== null) failure.retryAfterSeconds = Number(retryAfter[1]);
      throw failure;
    }
    return parseKiloReadResult(stdout);
  };
}

async function main(): Promise<number> {
  const { values } = parseArgs({
    options: {
      start: { type: 'string' },
      end: { type: 'string' },
      'emit-from': { type: 'string' },
      'pace-ms': { type: 'string', default: '1050' },
      output: { type: 'string' },
      'cache-dir': { type: 'string' },
      'kilo-read': { type: 'string', default: join(homedir(), '.local/bin/kilo-read') },
      datasets: { type: 'string' },
      sources: { type: 'string', default: 'all' },
      'check-data': { type: 'boolean', default: false },
    },
  });
  const startMs = parseTimeArg(values.start, '--start');
  const endMs = parseTimeArg(values.end, '--end');
  if (startMs >= endMs) usageError('--start must be before --end');
  if (!replayWindowSettled(endMs, Date.now())) {
    usageError(
      `--end must be at least ${INGESTION_MARGIN_MS / MINUTE_MS} minutes before now: an unsettled window can read short and would be cached as complete`
    );
  }
  const paceMs = Number(values['pace-ms']);
  if (!Number.isInteger(paceMs) || paceMs < 0) {
    usageError('--pace-ms must be a non-negative integer');
  }
  const cache =
    values['cache-dir'] === undefined
      ? undefined
      : createDiskResponseCache(outsideRepo(values['cache-dir'], '--cache-dir'));
  const paced = createPacedTransport(kiloReadTransport(values['kilo-read']), {
    minIntervalMs: paceMs,
  });
  const transport = paced.transport;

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

  const sourcesArg = values.sources ?? 'all';
  if (sourcesArg !== 'all' && sourcesArg !== 'vercel') {
    usageError('--sources must be vercel or all');
  }
  const sources: readonly RefusalSourceId[] =
    sourcesArg === 'all' ? REFUSAL_SOURCE_IDS : ['vercel'];
  const outputPath = outsideRepo(values.output, '--output');
  if (cache === undefined) usageError('missing --cache-dir');
  const emitFromMs =
    values['emit-from'] === undefined ? startMs : parseTimeArg(values['emit-from'], '--emit-from');
  if (emitFromMs < startMs || emitFromMs > endMs) {
    usageError('--emit-from must lie inside [--start, --end]');
  }
  if (!onTickGrid(startMs, emitFromMs, endMs)) {
    usageError('--start, --emit-from and --end must fall on a 5-minute boundary');
  }
  const stepMs = SIGNAL_RUN_INTERVAL_MINUTES * MINUTE_MS;
  const leadIn = checkBaselineLeadIn({ startMs, emitFromMs, stepMs });
  if (!leadIn.ok) usageError(leadIn.reason);
  await mkdir(dirname(outputPath), { recursive: true });
  const out = createWriteStream(outputPath, { flags: 'w', mode: 0o600 });
  await once(out, 'open');
  // `w` keeps a pre-existing file's wider mode; payloads derive from production telemetry.
  await chmod(outputPath, 0o600);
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
    sources: sourcesArg,
    sourceStatus: {} as Record<string, string>,
    ticks: 0,
    warmupTicks: 0,
    incompleteTicks: 0,
    incompleteWarmupTicks: 0,
    baselineIncompleteTicks: 0,
    transportCalls: 0,
    payloads: 0,
    signalsByDetector: {} as Record<string, number>,
    opensByDetector: {} as Record<string, number>,
  };
  for (let atMs = startMs; atMs <= endMs; atMs += stepMs) {
    cutoffMs = atMs;
    const tick = await runReplayTick({ client, state, nowMs: atMs, sources });
    summary.sourceStatus = mergeReplaySourceStatus(summary.sourceStatus, tick.sourceStatus);
    const warmup = atMs < emitFromMs;
    if (warmup) summary.warmupTicks += 1;
    else summary.ticks += 1;
    if (!tick.complete) {
      if (warmup) summary.incompleteWarmupTicks += 1;
      else summary.incompleteTicks += 1;
    }
    // A measured tick under an incomplete baseline can emit nothing: report it
    // like an incomplete read, never as a quiet tick.
    if (!warmup && (!tick.complete || !tick.baselineComplete)) {
      if (!tick.baselineComplete) summary.baselineIncompleteTicks += 1;
      await writeLine({
        atMs,
        at: new Date(atMs).toISOString(),
        incomplete: !tick.complete,
        baselineIncomplete: !tick.baselineComplete,
        detectors: tick.detectorStatus,
        sources: tick.sourceStatus,
      });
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
  summary.transportCalls = paced.callCount();
  await writeLine(summary);
  out.end();
  await finished(out);
  console.error(JSON.stringify(summary));
  return summary.incompleteTicks + summary.incompleteWarmupTicks + summary.baselineIncompleteTicks >
    0
    ? 3
    : 0;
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
