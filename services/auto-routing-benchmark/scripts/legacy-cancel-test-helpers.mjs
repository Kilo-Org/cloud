import assert from 'node:assert/strict';
import {
  copyFileSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  CANCEL_ERROR,
  CHANGED_BY_DESIGN,
  EXIT,
  LEAN_MAX_SCOPED_ROWS,
  LEAN_SUMMED_FIELDS,
  PARKED_REQUESTED_AT,
  SCHEMA_TABLES_EXPECTED,
  buildStatements,
  lockGuardSql,
  parseArgs,
  runLegacyCancel,
  schemaCheckSql,
  stateSql,
} from './legacy-cancel.mjs';

const migrations = new URL('../migrations/', import.meta.url);
const OPERATOR = 'operator-pause-userpay';
const LEASE_HORIZON_MS = 14 * 24 * 3600_000;
const ENGINE = 'efficient:v1:6649fed2';

/**
 * The live schema is everything through 0037. 0038 is this branch's own unapplied
 * migration, so it is excluded: the operation must work on today's database, and every
 * fixture here proves it does.
 */
let liveMigrations;
function liveMigrationNames() {
  liveMigrations ??= readdirSync(migrations)
    .filter(name => name.endsWith('.sql') && name < '0038')
    .sort();
  return liveMigrations;
}

function migrate(sqlite) {
  for (const name of liveMigrationNames()) {
    sqlite.exec(readFileSync(new URL(name, migrations), 'utf8'));
  }
}

// Every fixture used to replay all live migrations (~350ms each, 51 fixtures). Build the
// finished schema once and copy it per test instead of spending ~18s of CPU replaying it.
let migratedTemplate;
function migratedDatabase() {
  if (migratedTemplate !== undefined) return migratedTemplate;
  const directory = mkdtempSync(join(tmpdir(), 'legacy-cancel-template-'));
  const path = join(directory, 'template.sqlite');
  const sqlite = new DatabaseSync(path);
  sqlite.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000');
  migrate(sqlite);
  sqlite.close();
  process.once('exit', () => rmSync(directory, { recursive: true, force: true }));
  migratedTemplate = path;
  return path;
}

migratedDatabase();

function fixture() {
  const directory = mkdtempSync(join(tmpdir(), 'legacy-cancel-'));
  const path = join(directory, 'benchmark.sqlite');
  copyFileSync(migratedTemplate, path);
  const sqlite = new DatabaseSync(path);
  sqlite.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000');
  return {
    directory,
    path,
    sqlite,
    close() {
      sqlite.close();
      rmSync(directory, { recursive: true, force: true });
    },
  };
}

function holdOperatorLease(sqlite, token = OPERATOR, leaseUntil = Date.now() + LEASE_HORIZON_MS) {
  sqlite
    .prepare(
      `INSERT INTO scheduler_dispatch_lock (id, token, lease_until) VALUES (1, ?, ?)
       ON CONFLICT (id) DO UPDATE SET token = excluded.token, lease_until = excluded.lease_until`
    )
    .run(token, leaseUntil);
}

function insertDeciderRun(sqlite, { id, status = 'running', purpose = 'platform', startedAt }) {
  sqlite
    .prepare(
      `INSERT INTO benchmark_runs (id, router, kind, status, started_at, completed_at, error,
         min_accuracy, switch_cost_factor, best_accuracy_switch_threshold, max_concurrency,
         benchmark_user_id, benchmark_org_id, repetitions, engine_identity, purpose,
         measurement_revision, accuracy_noise_band, frontier_min_accuracy_delta)
       VALUES (?, 'efficient', 'decider', ?, ?, NULL, NULL, 0.9, 1, 0.05, 250,
         'bench-user', 'bench-org', 1, ?, ?, 3, 0.05, 0)`
    )
    .run(id, status, startedAt ?? '2026-11-20T06:00:00.000Z', ENGINE, purpose);
  sqlite
    .prepare(
      `INSERT INTO run_models (run_id, model, variant, enqueued, reasoning_effort)
       VALUES (?, 'vendor/model', 'high', 1, 'high')`
    )
    .run(id);
  return id;
}

function insertProfile(
  sqlite,
  { model, variant = 'high', status, runId = null, failureClass = null }
) {
  sqlite
    .prepare(
      `INSERT INTO benchmark_profiles (router, model, variant, engine_identity, repetitions, status,
         run_id, failure_reason, failure_class, invalidated_at, requested_at, updated_at,
         completed_at, platform_requested, user_requested)
       VALUES ('efficient', ?, ?, ?, 1, ?, ?, NULL, ?, NULL, ?, ?, ?, 1, 1)`
    )
    .run(
      model,
      variant,
      ENGINE,
      status,
      runId,
      failureClass,
      '2026-11-20T05:00:00.000Z',
      '2026-11-20T05:00:00.000Z',
      status === 'ready' ? '2026-11-20T05:30:00.000Z' : null
    );
}

function insertChunk(
  sqlite,
  { runId, model = 'vendor/model', variant = 'high', rep = 0, chunk, status, attempts = 0, slot }
) {
  sqlite
    .prepare(
      `INSERT INTO scheduler_chunks (id, run_id, model, variant, providers, rep, chunk, case_ids,
         status, token, slot, lease_until, available_at, attempts)
       VALUES (?, ?, ?, ?, '[]', ?, ?, '["case-a","case-b"]', ?, ?, ?, 0, 0, ?)`
    )
    .run(
      JSON.stringify([runId, model, variant, rep, chunk]),
      runId,
      model,
      variant,
      rep,
      chunk,
      status,
      status === 'queued' || status === 'active' ? 'claim-token' : null,
      status === 'active' ? (slot ?? chunk + 100) : null,
      attempts
    );
}

function insertSummary(sqlite, { runId, accuracy = 0.8, cases = 46 }) {
  sqlite
    .prepare(
      `INSERT INTO model_summaries (run_id, model, variant, route_key, accuracy, avg_latency_ms,
         cases, errors, timeouts, costed_cases, carried)
       VALUES (?, 'vendor/model', 'high', 'route/a', ?, 1000, ?, 0, 0, ?, 0)`
    )
    .run(runId, accuracy, cases, cases);
}

function insertCaseResult(sqlite, { runId, caseId, score, costUsd = 0.01 }) {
  sqlite
    .prepare(
      `INSERT INTO case_results (run_id, model, variant, case_id, route_key, score, latency_ms,
         cost_usd, error, rep, timed_out, prompt_revision)
       VALUES (?, 'vendor/model', 'high', ?, 'route/a', ?, 500, ?, NULL, 0, 0, 3)`
    )
    .run(runId, caseId, score, costUsd);
}

function insertRoutingTable(sqlite, { runId, publishedAt = '2026-11-20T05:00:00.000Z' }) {
  sqlite
    .prepare(
      `INSERT INTO routing_tables (run_id, router, published_at, generated_at, min_accuracy,
         switch_cost_factor, best_accuracy_switch_threshold, source)
       VALUES (?, 'efficient', ?, ?, 0.9, 1, 0.05, 'platform')`
    )
    .run(runId, publishedAt, publishedAt);
}

function insertLaneFailure(sqlite, { runId, chunk = 0 }) {
  sqlite
    .prepare(
      `INSERT INTO run_lane_failures (run_id, model, variant, rep, chunk, shard, failed_at, failure_class)
       VALUES (?, 'vendor/model', 'high', 0, ?, 0, '2026-11-20T05:00:00.000Z', 'unknown')`
    )
    .run(runId, chunk);
}

function insertExecution(sqlite, { runId, caseId = 'case-a' }) {
  sqlite
    .prepare(
      `INSERT INTO scheduler_executions (run_id, model, variant, rep, case_id, token, started_at, prompt_revision)
       VALUES (?, 'vendor/model', 'high', 0, ?, 'exec-token', 0, 3)`
    )
    .run(runId, caseId);
}

function insertPendingOutput(sqlite, { runId, caseId = 'case-a' }) {
  sqlite
    .prepare(
      `INSERT INTO pending_decider_outputs (run_id, model, variant, case_id, rep, payload, prompt_revision, grading_token, grading_lease_until)
       VALUES (?, 'vendor/model', 'high', ?, 0, '{}', 3, NULL, 0)`
    )
    .run(runId, caseId);
}

function insertRemeasure(
  sqlite,
  {
    model,
    variant = 'high',
    runId = null,
    requestedAt = '2026-11-20T04:00:00.000Z',
    claimedAt = null,
  }
) {
  sqlite
    .prepare(
      `INSERT INTO profile_remeasures (router, model, variant, engine_identity, repetitions, run_id, requested_at, claimed_at)
       VALUES ('efficient', ?, ?, ?, 1, ?, ?, ?)`
    )
    .run(model, variant, ENGINE, runId, requestedAt, claimedAt);
}

function insertSubscription(sqlite) {
  sqlite
    .prepare(
      `INSERT INTO benchmark_subscriptions (router, owner_type, owner_id, revision, snapshot, updated_at)
       VALUES ('efficient', 'platform', 'platform', 'rev-1', '{}', '2026-11-20T04:00:00.000Z')`
    )
    .run();
}

async function run(sqlitePath, argv) {
  const { createLocalExecutor } = await import('./legacy-cancel.mjs');
  const lines = [];
  const executor = createLocalExecutor(sqlitePath);
  const code = await runLegacyCancel({
    argv: [...argv, '--local-file', sqlitePath],
    executor,
    log: line => lines.push(line),
  });
  const events = lines
    .filter(line => line.startsWith('{'))
    .map(line => JSON.parse(line))
    .map(event => ({ ...event, event: event.event.slice('legacy_cancel_'.length) }));
  return { code, lines, events, last: name => events.filter(event => event.event === name).at(-1) };
}

const BASE_ARGS = ['--expect-token', OPERATOR, '--min-remaining-ms', '600000'];

/**
 * A run that looks like the two stuck production runs: claimed profiles, a mix of finished
 * and unfinished chunks, executed paid calls, graded results and a pending late output.
 * Plus, in the same database, a fully completed run that must not move by a byte.
 */
function seed(sqlite) {
  holdOperatorLease(sqlite);

  insertDeciderRun(sqlite, { id: 'run-live-a', purpose: 'platform' });
  insertProfile(sqlite, { model: 'vendor/live-a', status: 'running', runId: 'run-live-a' });
  insertProfile(sqlite, { model: 'vendor/live-b', status: 'running', runId: 'run-live-a' });
  insertChunk(sqlite, {
    runId: 'run-live-a',
    model: 'vendor/live-a',
    chunk: 0,
    status: 'completed',
  });
  insertChunk(sqlite, {
    runId: 'run-live-a',
    model: 'vendor/live-a',
    chunk: 1,
    status: 'active',
    attempts: 2,
  });
  insertChunk(sqlite, {
    runId: 'run-live-a',
    model: 'vendor/live-b',
    chunk: 0,
    status: 'queued',
    attempts: 1,
  });
  insertChunk(sqlite, { runId: 'run-live-a', model: 'vendor/live-b', chunk: 1, status: 'pending' });
  insertCaseResult(sqlite, { runId: 'run-live-a', caseId: 'case-a', score: 1 });
  insertExecution(sqlite, { runId: 'run-live-a' });
  insertPendingOutput(sqlite, { runId: 'run-live-a' });
  insertRemeasure(sqlite, {
    model: 'vendor/live-a',
    runId: 'run-live-a',
    claimedAt: '2026-11-20T06:00:00.000Z',
  });

  // Second live run, user purpose, its own claim.
  insertDeciderRun(sqlite, {
    id: 'run-live-b',
    purpose: 'user',
    startedAt: '2026-11-20T07:00:00.000Z',
  });
  insertProfile(sqlite, { model: 'vendor/live-c', status: 'running', runId: 'run-live-b' });
  insertChunk(sqlite, {
    runId: 'run-live-b',
    model: 'vendor/live-c',
    chunk: 0,
    status: 'active',
    attempts: 1,
  });
  insertCaseResult(sqlite, { runId: 'run-live-b', caseId: 'case-a', score: 0 });

  // A terminal run that still owns stale runnable chunks — the case the correction names.
  insertDeciderRun(sqlite, {
    id: 'run-terminal',
    status: 'failed',
    startedAt: '2026-11-19T00:00:00.000Z',
  });
  insertChunk(sqlite, { runId: 'run-terminal', model: 'vendor/term', chunk: 0, status: 'pending' });
  insertChunk(sqlite, {
    runId: 'run-terminal',
    model: 'vendor/term',
    chunk: 1,
    status: 'queued',
    attempts: 3,
  });

  // Completed run: must stay byte-identical, including its ready profile and artifact.
  insertDeciderRun(sqlite, {
    id: 'run-done',
    status: 'completed',
    startedAt: '2026-11-18T00:00:00.000Z',
  });
  sqlite
    .prepare(
      "UPDATE benchmark_runs SET completed_at = '2026-11-18T06:00:00.000Z' WHERE id = 'run-done'"
    )
    .run();
  insertChunk(sqlite, { runId: 'run-done', model: 'vendor/done', chunk: 0, status: 'completed' });
  insertCaseResult(sqlite, { runId: 'run-done', caseId: 'case-a', score: 1, costUsd: 0.42 });
  insertSummary(sqlite, { runId: 'run-done', accuracy: 0.8125, cases: 46 });
  insertRoutingTable(sqlite, { runId: 'run-done' });
  insertProfile(sqlite, { model: 'vendor/done', status: 'ready', runId: 'run-done' });
  insertLaneFailure(sqlite, { runId: 'run-done' });
  insertRemeasure(sqlite, { model: 'vendor/done', requestedAt: '2026-11-20T03:00:00.000Z' });

  // A ready profile whose run_id still points at a run that is later cancelled: the
  // `run_id IN (…)` bug would park this row and destroy a published measurement.
  insertProfile(sqlite, { model: 'vendor/ready-claimed', status: 'ready', runId: 'run-live-a' });

  // An already-failed profile: the count must never move.
  insertProfile(sqlite, { model: 'vendor/failed', status: 'failed', failureClass: 'unknown' });
  insertProfile(sqlite, {
    model: 'vendor/ready-authoritative',
    status: 'ready',
    runId: 'run-done',
  });
  insertSubscription(sqlite);
}

export {
  assert,
  copyFileSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
  tmpdir,
  dirname,
  join,
  DatabaseSync,
  CANCEL_ERROR,
  CHANGED_BY_DESIGN,
  EXIT,
  LEAN_MAX_SCOPED_ROWS,
  LEAN_SUMMED_FIELDS,
  PARKED_REQUESTED_AT,
  SCHEMA_TABLES_EXPECTED,
  buildStatements,
  lockGuardSql,
  parseArgs,
  runLegacyCancel,
  schemaCheckSql,
  stateSql,
  migrations,
  OPERATOR,
  LEASE_HORIZON_MS,
  ENGINE,
  liveMigrations,
  liveMigrationNames,
  migrate,
  migratedTemplate,
  migratedDatabase,
  fixture,
  holdOperatorLease,
  insertDeciderRun,
  insertProfile,
  insertChunk,
  insertSummary,
  insertCaseResult,
  insertRoutingTable,
  insertLaneFailure,
  insertExecution,
  insertPendingOutput,
  insertRemeasure,
  insertSubscription,
  BASE_ARGS,
  seed,
  run,
};
