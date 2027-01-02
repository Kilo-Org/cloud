import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { parse as parseJsonc } from 'jsonc-parser';
import { z } from 'zod';
import {
  DEPLOY_INTENT_LEASE_ID,
  DEPLOY_INTENT_TOKEN_PREFIX,
  DISPATCH_LEASE_ID,
  OPERATOR_PAUSE_PREFIX,
} from '../src/scheduler-dispatch-lock.js';
import { BENCHMARK_CONTAINER_BUDGET } from '../node_modules/@kilocode/auto-routing-contracts/src/benchmark-budget.mjs';

const directory = fileURLToPath(new URL('..', import.meta.url));
const config = fileURLToPath(new URL('../wrangler.jsonc', import.meta.url));
const token = randomUUID();
const abort = new AbortController();
const startedAt = Date.now();
let phase = 'configuration';
let failure;
let deadlineTimer;
const transientRenewalFailures = new Set([
  'command_failed',
  'command_start_failed',
  'command_timeout',
  'invalid_d1_response',
]);
const COMMAND_OUTPUT_LINES = 40;
const COMMAND_OUTPUT_BYTES = 16_384;

const keepTail = (current, chunk) => {
  const next = current + chunk;
  return next.length > COMMAND_OUTPUT_BYTES ? next.slice(-COMMAND_OUTPUT_BYTES) : next;
};

function redact(text) {
  const values = [
    token,
    ...Object.entries(process.env)
      .filter(
        ([name, value]) => value.length >= 6 && /TOKEN|SECRET|KEY|PASSWORD|CREDENTIAL/i.test(name)
      )
      .map(([, value]) => value),
  ].sort((a, b) => b.length - a.length);
  let output = text;
  for (const value of values) output = output.split(value).join('[redacted]');
  return output.replace(
    /\b([a-z0-9_]*(?:token|secret|password|key)|authorization)\s*([:=])\s*(['"]?)(?:Bearer\s+)?[^\s'"]{6,}\3/gi,
    (_, name, separator, quote) => `${name}${separator}${quote}[redacted]${quote}`
  );
}

function printCommandOutput(error) {
  const output = error?.output;
  if (output === undefined) return;
  for (const stream of ['stdout', 'stderr']) {
    const lines = output[stream].trimEnd().split('\n').slice(-COMMAND_OUTPUT_LINES);
    if (lines.length === 1 && lines[0] === '') continue;
    process.stderr.write(`--- wrangler ${stream} (last ${lines.length} lines) ---\n`);
    process.stderr.write(`${redact(lines.join('\n'))}\n`);
  }
  process.stderr.write('--- end wrangler output ---\n');
}

class DeploymentError extends Error {
  constructor(code) {
    super(code);
    this.code = code;
  }
}

function report(event, fields = {}) {
  console.log(
    JSON.stringify({
      event: `benchmark_deploy_${event}`,
      phase,
      elapsedMs: Date.now() - startedAt,
      ...fields,
    })
  );
}

function stop(code) {
  failure ??= new DeploymentError(code);
  abort.abort();
}

function duration(name, fallback) {
  const raw = process.env[`BENCHMARK_DEPLOY_${name}_MS`];
  const value = raw === undefined ? fallback : Number(raw);
  if (!Number.isSafeInteger(value) || value <= 0 || value > 2_147_483_647) {
    throw new DeploymentError('invalid_configuration');
  }
  return value;
}

function runWrangler(args, timeoutMs, signal = abort.signal, capture = false) {
  if (signal.aborted) return Promise.reject(failure ?? new DeploymentError('interrupted'));
  return new Promise((resolve, reject) => {
    const child = spawn('wrangler', ['--config', config, '--env', '', ...args], {
      cwd: directory,
      env: { ...process.env, CI: '1', CLOUDFLARE_ENV: '' },
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: true,
    });
    let stdout = '';
    let stdoutTail = '';
    let stderrTail = '';
    let commandFailure;
    let killTimer;
    const commandError = code => {
      const error = new DeploymentError(code);
      error.output = { stdout: stdoutTail, stderr: stderrTail };
      return error;
    };
    const terminate = code => {
      commandFailure ??= commandError(code);
      const kill = signalName => {
        if (child.pid === undefined) return;
        try {
          process.kill(-child.pid, signalName);
        } catch (error) {
          if (error?.code !== 'ESRCH') child.kill(signalName);
        }
      };
      kill('SIGTERM');
      killTimer ??= setTimeout(() => kill('SIGKILL'), 1000);
    };
    const onAbort = () => terminate(failure?.code ?? 'interrupted');
    const timer = setTimeout(() => terminate('command_timeout'), timeoutMs);
    signal.addEventListener('abort', onAbort, { once: true });
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', chunk => {
      stdoutTail = keepTail(stdoutTail, chunk);
      if (!capture) return;
      if (stdout.length + chunk.length > 1_048_576) terminate('invalid_d1_response');
      else stdout += chunk;
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', chunk => {
      stderrTail = keepTail(stderrTail, chunk);
    });
    child.on('error', () => {
      commandFailure ??= commandError('command_start_failed');
    });
    child.on('close', code => {
      clearTimeout(timer);
      clearTimeout(killTimer);
      signal.removeEventListener('abort', onAbort);
      if (commandFailure) reject(commandFailure);
      else if (code !== 0) reject(commandError('command_failed'));
      else resolve(stdout);
    });
  });
}

const d1Response = z
  .array(z.object({ success: z.literal(true), results: z.array(z.unknown()) }))
  .length(1);
const leaseRows = z.array(z.object({ lease_until: z.number().int().positive() })).max(1);
const ownerRows = z
  .array(z.object({ token: z.string().nullable(), lease_until: z.number().int() }))
  .max(1);
const CONTAINER_INPUTS_PREFIX = 'container-inputs:';
const MAX_TIMER_MS = 2_147_483_647;
const sqlString = value => `'${value.replaceAll("'", "''")}'`;
const occupancyRows = z
  .array(
    z.object({
      queued: z.number().int().nonnegative(),
      active: z.number().int().nonnegative(),
      expired: z.number().int().nonnegative(),
    })
  )
  .length(1);
const appliedMigrationRows = z.array(z.object({ name: z.string() }));
const queueProducer = z
  .object({
    binding: z.string().min(1),
    queue: z.string().min(1),
  })
  .passthrough();
const queueConsumer = z
  .object({
    queue: z.string().min(1),
    max_concurrency: z.number().int().positive(),
  })
  .passthrough();
const workerConfig = z.object({
  name: z.string().min(1),
  containers: z
    .array(
      z
        .object({
          class_name: z.string().min(1),
          name: z.string().min(1).optional(),
          image: z.string().min(1),
          image_build_context: z.string().min(1).optional(),
          max_instances: z.number().int().positive(),
        })
        .passthrough()
    )
    .min(1),
  d1_databases: z
    .array(
      z
        .object({
          binding: z.string().min(1),
          migrations_dir: z.string().min(1).optional(),
        })
        .passthrough()
    )
    .length(1),
  queues: z
    .object({
      producers: z.array(queueProducer),
      consumers: z.array(queueConsumer),
    })
    .passthrough(),
});
const isoTime = z
  .string()
  .transform(value => Date.parse(value))
  .pipe(z.number().finite());
const workerDeployments = z.array(
  z.object({
    created_on: isoTime,
    versions: z.array(z.object({ version_id: z.string().min(1), percentage: z.number() })),
  })
);

function soleVersion(deployments, maxCreatedAt = Infinity) {
  let newest;
  for (const deployment of deployments ?? []) {
    if (
      deployment.created_on <= maxCreatedAt &&
      (newest === undefined || deployment.created_on > newest.created_on)
    ) {
      newest = deployment;
    }
  }
  return newest?.versions.length === 1 && newest.versions[0].percentage === 100
    ? newest.versions[0].version_id
    : undefined;
}
const workerVersion = z.object({
  annotations: z.object({ 'workers/message': z.string().optional() }).passthrough().optional(),
});
const containerApplications = z.array(
  z.object({ id: z.string().min(1), name: z.string(), updated_at: isoTime })
);
const containerApplication = z.object({ active_rollout_id: z.string().nullish() });

function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    return `{${Object.keys(value)
      .sort()
      .map(key => `${JSON.stringify(key)}:${canonicalJson(value[key])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value);
}

function filesUnder(root) {
  const entries = readdirSync(root, { withFileTypes: true }).sort((a, b) =>
    a.name < b.name ? -1 : a.name > b.name ? 1 : 0
  );
  return entries.flatMap(entry => {
    const path = join(root, entry.name);
    return statSync(path).isDirectory() ? filesUnder(path) : [path];
  });
}

/**
 * Hashes everything `wrangler deploy` turns into the container application: the
 * `containers` configuration, each local image's Dockerfile (which may sit outside
 * its build context) and every file in that build context.
 */
function loadWorkerConfig() {
  const errors = [];
  const parsed = workerConfig.safeParse(
    parseJsonc(readFileSync(config, 'utf8'), errors, { allowTrailingComma: true })
  );
  if (errors.length > 0 || !parsed.success) throw new DeploymentError('invalid_configuration');
  const container = parsed.data.containers.find(
    entry => entry.class_name === 'BenchRunnerContainer'
  );
  const jobsProducer = parsed.data.queues.producers.find(
    producer => producer.binding === 'BENCH_QUEUE'
  );
  const jobsConsumer = parsed.data.queues.consumers.find(
    consumer => consumer.queue === jobsProducer?.queue
  );
  if (
    container?.max_instances !== BENCHMARK_CONTAINER_BUDGET ||
    jobsConsumer?.max_concurrency !== BENCHMARK_CONTAINER_BUDGET
  ) {
    throw new DeploymentError('invalid_configuration');
  }
  const hash = createHash('sha256').update(canonicalJson(parsed.data.containers));
  const base = dirname(config);
  const addFile = (role, file) => {
    const content = readFileSync(file);
    hash.update(`\0${role}\0${relative(base, file)}\0${content.length}\0`).update(content);
  };
  for (const container of parsed.data.containers) {
    const image = resolve(base, container.image);
    if (!existsSync(image)) continue;
    addFile('image', image);
    const context = container.image_build_context
      ? resolve(base, container.image_build_context)
      : dirname(image);
    for (const file of filesUnder(context)) addFile('context', file);
  }
  const [d1] = parsed.data.d1_databases;
  const migrationsDirectory = resolve(base, d1.migrations_dir ?? 'migrations');
  let migrationNames;
  try {
    migrationNames = readdirSync(migrationsDirectory).filter(name => name.endsWith('.sql'));
  } catch {
    throw new DeploymentError('invalid_configuration');
  }
  return {
    hash: hash.digest('hex'),
    applications: new Set(
      parsed.data.containers.map(
        container => container.name ?? `${parsed.data.name}-${container.class_name}`
      )
    ),
    d1Binding: d1.binding,
    migrationNames,
  };
}

function isD1AuthPropagationError(error) {
  if (!(error instanceof DeploymentError) || error.code !== 'command_failed') return false;
  const combined = `${error.output?.stdout ?? ''}\n${error.output?.stderr ?? ''}`;
  return (
    /Authentication error\s*\[code:\s*10000\]/i.test(combined) ||
    (/"code"\s*:\s*10000\b/.test(combined) && /Authentication error/i.test(combined))
  );
}

async function executeOnce(d1Binding, sql, timeoutMs, signal = abort.signal) {
  const stdout = await runWrangler(
    ['d1', 'execute', d1Binding, '--remote', '--json', '--command', sql],
    timeoutMs,
    signal,
    true
  );
  try {
    return d1Response.parse(JSON.parse(stdout))[0].results;
  } catch {
    throw new DeploymentError('invalid_d1_response');
  }
}

async function deploy() {
  if (process.argv.length !== 2) throw new DeploymentError('unsupported_arguments');
  const lockTimeoutMs = duration('LOCK_TIMEOUT', 60_000);
  const drainTimeoutMs = duration('DRAIN_TIMEOUT', 1_200_000);
  const leaseMs = duration('LEASE', 120_000);
  const pollMs = duration('POLL_INTERVAL', 5_000);
  const commandTimeoutMs = duration('COMMAND_TIMEOUT', 30_000);
  const migrationTimeoutMs = duration('MIGRATION_TIMEOUT', 300_000);
  const deployTimeoutMs = duration('DEPLOY_TIMEOUT', 600_000);
  const rolloutTimeoutMs = duration('ROLLOUT_TIMEOUT', 900_000);
  const authReadyTimeoutMs = duration('AUTH_READY_TIMEOUT', 60_000);
  const renewalMs = Math.floor(leaseMs / 4);
  const safetyMs = Math.min(1_000, Math.floor(leaseMs / 10));
  if (commandTimeoutMs >= leaseMs / 2 || renewalMs < 1 || safetyMs < 1) {
    throw new DeploymentError('invalid_configuration');
  }
  const inputs = loadWorkerConfig();
  const migrationNames = inputs.migrationNames;
  let d1Ready = false;
  let d1AuthDeadline;
  const authDeadline = () => (d1AuthDeadline ??= Date.now() + authReadyTimeoutMs);
  const execute = async (
    sql,
    timeoutMs,
    signal = abort.signal,
    retryUntil = undefined,
    hardDeadline = undefined
  ) => {
    const effectiveRetryUntil =
      retryUntil === undefined ? authDeadline() : Math.min(authDeadline(), retryUntil);
    let retryAttempt = 0;
    let lastAuthError;
    while (true) {
      let attemptTimeoutMs = timeoutMs;
      if (hardDeadline !== undefined) {
        attemptTimeoutMs = Math.min(attemptTimeoutMs, hardDeadline - Date.now());
      }
      if (retryAttempt > 0) {
        attemptTimeoutMs = Math.min(attemptTimeoutMs, effectiveRetryUntil - Date.now());
      }
      if (attemptTimeoutMs <= 0) {
        throw lastAuthError ?? new DeploymentError('command_timeout');
      }
      try {
        const rows = await executeOnce(inputs.d1Binding, sql, attemptTimeoutMs, signal);
        d1Ready = true;
        return rows;
      } catch (error) {
        const remainingRetryMs = effectiveRetryUntil - Date.now();
        if (
          retryAttempt > 0 &&
          lastAuthError !== undefined &&
          error instanceof DeploymentError &&
          error.code === 'command_timeout' &&
          remainingRetryMs <= 0
        ) {
          throw lastAuthError;
        }
        if (
          d1Ready ||
          signal.aborted ||
          !isD1AuthPropagationError(error) ||
          remainingRetryMs <= 0
        ) {
          throw error;
        }
        lastAuthError = error;
        retryAttempt += 1;
        const waitMs = Math.min(pollMs, 2_000, remainingRetryMs);
        report('d1_auth_retry', { waitMs });
        await sleep(waitMs, undefined, { signal });
        if (
          Date.now() >= effectiveRetryUntil ||
          (hardDeadline !== undefined && Date.now() >= hardDeadline)
        ) {
          throw error;
        }
      }
    }
  };
  let attempted = false;
  let deployed = false;
  let intentSet = false;
  const intentToken = `${DEPLOY_INTENT_TOKEN_PREFIX}${token}`;
  let pauseToken;
  let maintenance;
  let renewal;
  const maintenanceAbort = new AbortController();
  const clearIntent = async () => {
    if (!intentSet) return;
    intentSet = false;
    try {
      await executeOnce(
        inputs.d1Binding,
        `UPDATE scheduler_dispatch_lock SET token = NULL, lease_until = 0
        WHERE id = ${DEPLOY_INTENT_LEASE_ID} AND token = ${sqlString(intentToken)}`,
        commandTimeoutMs,
        new AbortController().signal
      );
      report('deploy_intent_cleared');
    } catch {
      report('deploy_intent_clear_failed', { recovery: 'intent_expiry' });
    }
  };
  const lossCode = () => {
    if (pauseToken === undefined) return deployed ? 'deployed_lease_unverified' : 'lease_lost';
    return deployed ? 'deployed_operator_pause_unverified' : 'operator_pause_lost';
  };
  const acceptLease = rows => {
    const parsed = leaseRows.safeParse(rows);
    if (!parsed.success) throw new DeploymentError('invalid_d1_response');
    const until = parsed.data[0]?.lease_until;
    if (until === undefined) return false;
    const remainingMs = until - Date.now() - safetyMs;
    if (remainingMs <= 0) throw new DeploymentError(lossCode());
    clearTimeout(deadlineTimer);
    deadlineTimer = setTimeout(() => stop(lossCode()), Math.min(remainingMs, MAX_TIMER_MS));
    return true;
  };
  const renewOnce = async () => {
    const now = Date.now();
    const sql =
      pauseToken === undefined
        ? `UPDATE scheduler_dispatch_lock SET lease_until = ${now + leaseMs}
        WHERE id = ${DISPATCH_LEASE_ID} AND token = '${token}' AND lease_until > ${now} RETURNING lease_until`
        : `SELECT lease_until FROM scheduler_dispatch_lock
        WHERE id = ${DISPATCH_LEASE_ID} AND token = ${sqlString(pauseToken)} AND lease_until > ${now}`;
    if (!acceptLease(await execute(sql, commandTimeoutMs))) throw new DeploymentError(lossCode());
  };
  const renew = () => {
    renewal ??= (async () => {
      while (true) {
        if (abort.signal.aborted) throw failure;
        try {
          await renewOnce();
          report(pauseToken === undefined ? 'lease_renewed' : 'operator_pause_retained');
          return;
        } catch (error) {
          if (
            abort.signal.aborted ||
            !(error instanceof DeploymentError) ||
            !transientRenewalFailures.has(error.code)
          ) {
            throw error;
          }
          report('lease_renewal_retry', { reason: error.code });
          await sleep(Math.min(pollMs, renewalMs), undefined, { signal: abort.signal });
        }
      }
    })()
      .catch(error => {
        if (!maintenanceAbort.signal.aborted) stop(lossCode());
        throw failure ?? error;
      })
      .finally(() => {
        renewal = undefined;
      });
    return renewal;
  };
  const executeBeforeDeadline = async (sql, deadline, reason) => {
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) throw new DeploymentError(reason);
    try {
      return await execute(
        sql,
        Math.min(commandTimeoutMs, remainingMs),
        abort.signal,
        deadline,
        deadline
      );
    } catch (error) {
      if (
        error instanceof DeploymentError &&
        error.code === 'command_timeout' &&
        Date.now() >= deadline
      ) {
        throw new DeploymentError(reason);
      }
      throw error;
    }
  };
  const readJson = async (args, schema, timeoutMs) => {
    try {
      const parsed = schema.safeParse(
        JSON.parse(await runWrangler(args, timeoutMs, abort.signal, true))
      );
      return parsed.success ? parsed.data : undefined;
    } catch (error) {
      if (abort.signal.aborted) throw failure ?? error;
      return undefined;
    }
  };
  const trackedApplications = async timeoutMs => {
    const applications = await readJson(
      ['containers', 'list', '--json'],
      containerApplications,
      timeoutMs
    );
    if (applications === undefined) return undefined;
    const tracked = applications.filter(application => inputs.applications.has(application.name));
    return tracked.length === inputs.applications.size ? tracked : null;
  };
  /**
   * The container inputs the running containers were last rolled out from: the
   * marker of the Worker version that was live when the container application last
   * changed. A deploy whose image build, push or rollout never reached the
   * application leaves it unchanged, so its marker is never trusted. Anything
   * unreadable or ambiguous is unknown.
   */
  const markerOf = async versionId => {
    const version = await readJson(
      ['versions', 'view', versionId, '--json'],
      workerVersion,
      commandTimeoutMs
    );
    const message = version?.annotations?.['workers/message'];
    return message?.startsWith(CONTAINER_INPUTS_PREFIX)
      ? message.slice(CONTAINER_INPUTS_PREFIX.length)
      : undefined;
  };
  const listDeployments = async () =>
    readJson(['deployments', 'list', '--json'], workerDeployments, commandTimeoutMs);
  const rolledOutVersionId = async deploymentsSnapshot => {
    const tracked = await trackedApplications(commandTimeoutMs);
    if (!tracked) return undefined;
    const changedAt = Math.min(...tracked.map(application => application.updated_at));
    const deployments =
      deploymentsSnapshot === undefined ? await listDeployments() : deploymentsSnapshot;
    return deployments ? soleVersion(deployments, changedAt) : undefined;
  };
  /**
   * A deploy that failed after its Worker version went live leaves new code beside
   * the previous container image. When this deploy's marker is the live version and
   * the containers never took it, re-run the container step once: `wrangler deploy`
   * is the only command that applies the container configuration, and with the
   * image already pushed it only restarts the rollout.
   */
  const recoverHalfApplied = async error => {
    const deployments = await listDeployments();
    const liveVersionId = deployments ? soleVersion(deployments) : undefined;
    const appliedVersionId = await rolledOutVersionId(deployments ?? []);
    const liveMarker = liveVersionId === undefined ? undefined : await markerOf(liveVersionId);
    const appliedMarker =
      appliedVersionId === undefined
        ? undefined
        : appliedVersionId === liveVersionId
          ? liveMarker
          : await markerOf(appliedVersionId);
    const state = marker =>
      marker === undefined ? 'unknown' : marker === inputs.hash ? 'ours' : 'other';
    const liveState = state(liveMarker);
    const appliedState = state(appliedMarker);
    report('deploy_failure_state', { live: liveState, applied: appliedState });
    // Only a positively observed half-apply is re-run: this deploy's code is the
    // live Worker version and the containers are on another image. An unreadable
    // container state may be a rollout still in flight, and re-running would cut
    // it off, so the state is reported and the failure rethrown untouched.
    if (liveState !== 'ours' || appliedState !== 'other') throw error;
    report('half_applied', { rollout: 'rerun' });
    try {
      await runWrangler(deployArgs, deployTimeoutMs);
      await awaitRollout();
      deployed = true;
      report('half_applied', { rollout: 'rerun-ok' });
    } catch (rerun) {
      if (abort.signal.aborted) throw rerun;
      report('half_applied', { rollout: 'rerun-failed' });
      printCommandOutput(rerun);
    }
    throw error;
  };
  const rollingApplications = async timeoutMs => {
    const tracked = await trackedApplications(timeoutMs);
    if (!tracked) return tracked;
    let rolling = 0;
    for (const application of tracked) {
      const state = await readJson(
        ['containers', 'info', application.id, '--json'],
        containerApplication,
        timeoutMs
      );
      if (state === undefined) return undefined;
      if (state.active_rollout_id) rolling += 1;
    }
    return rolling;
  };
  const awaitRollout = async () => {
    const deadline = Date.now() + rolloutTimeoutMs;
    while (true) {
      if (abort.signal.aborted) throw failure;
      const remainingMs = deadline - Date.now();
      const rolling =
        remainingMs > 0
          ? await rollingApplications(Math.min(commandTimeoutMs, remainingMs))
          : undefined;
      if (rolling === null) {
        report('rollout_unobservable');
        return;
      }
      report('rollout_progress', { rolling: rolling ?? null });
      if (rolling === 0) return;
      if (Date.now() >= deadline) {
        report('rollout_wait_timeout');
        return;
      }
      await sleep(Math.min(pollMs, Math.max(1, deadline - Date.now())), undefined, {
        signal: abort.signal,
      });
    }
  };
  const pendingMigrations = async () => {
    try {
      const parsed = appliedMigrationRows.safeParse(
        await execute('SELECT name FROM d1_migrations', commandTimeoutMs)
      );
      if (!parsed.success) return undefined;
      const applied = new Set(parsed.data.map(row => row.name));
      return migrationNames.filter(name => !applied.has(name)).length;
    } catch (error) {
      if (abort.signal.aborted) throw failure ?? error;
      return undefined;
    }
  };
  // The bundle tag lets the deploy gate compare the live version with a later
  // bundle. This Worker builds a container image, which the gate cannot hash, so
  // it deploys every time; the tag still lands on the version it uploads.
  const bundleTag = process.env.WRANGLER_DEPLOY_TAG;
  const deployArgs = ['deploy', '--message', `${CONTAINER_INPUTS_PREFIX}${inputs.hash}`];
  if (bundleTag) deployArgs.push('--tag', bundleTag);
  const deployWithoutRollout = async () => {
    try {
      await runWrangler([...deployArgs, '--containers-rollout', 'none'], deployTimeoutMs);
      return true;
    } catch (error) {
      if (
        abort.signal.aborted ||
        !(error instanceof DeploymentError) ||
        error.code !== 'command_failed'
      ) {
        throw error;
      }
      report('rollout_skip_failed');
      return false;
    }
  };
  try {
    phase = 'plan';
    const rolledOutVersion = await rolledOutVersionId();
    const rolledOut = rolledOutVersion === undefined ? undefined : await markerOf(rolledOutVersion);
    let skipRollout = rolledOut === inputs.hash;
    report('container_inputs', {
      inputs: inputs.hash,
      deployed: rolledOut === undefined ? 'unknown' : skipRollout ? 'unchanged' : 'changed',
    });
    const pending = skipRollout ? await pendingMigrations() : undefined;
    if (skipRollout) report('migrations_pending', { pending: pending ?? 'unknown' });
    if (skipRollout && pending === 0) {
      phase = 'deploy';
      report('started', { containersRollout: 'none', drain: 'skipped' });
      if (await deployWithoutRollout()) {
        report('completed');
        return;
      }
      skipRollout = false;
    }
    phase = 'lock';
    report('waiting_for_lock', { timeoutMs: lockTimeoutMs });
    const lockDeadline = Date.now() + lockTimeoutMs;
    try {
      await executeBeforeDeadline(
        `INSERT INTO scheduler_dispatch_lock (id, token, lease_until)
        VALUES (${DEPLOY_INTENT_LEASE_ID}, ${sqlString(intentToken)}, ${lockDeadline})
        ON CONFLICT (id) DO UPDATE SET token = excluded.token, lease_until = excluded.lease_until`,
        lockDeadline,
        'lock_timeout'
      );
      intentSet = true;
      report('deploy_intent_set');
    } catch (error) {
      if (abort.signal.aborted || !(error instanceof DeploymentError)) throw error;
      if (error.code === 'lock_timeout') throw error;
      if (isD1AuthPropagationError(error) && Date.now() >= lockDeadline) throw error;
      report('deploy_intent_failed', { reason: error.code });
    }
    while (true) {
      if (Date.now() >= lockDeadline) throw new DeploymentError('lock_timeout');
      const now = Date.now();
      attempted = true;
      const rows = await executeBeforeDeadline(
        `INSERT INTO scheduler_dispatch_lock (id, token, lease_until)
        VALUES (${DISPATCH_LEASE_ID}, '${token}', ${now + leaseMs})
        ON CONFLICT (id) DO UPDATE SET token = excluded.token, lease_until = excluded.lease_until
        WHERE scheduler_dispatch_lock.lease_until <= ${now} RETURNING lease_until`,
        lockDeadline,
        'lock_timeout'
      );
      if (acceptLease(rows)) break;
      const owner = ownerRows.safeParse(
        await executeBeforeDeadline(
          `SELECT token, lease_until FROM scheduler_dispatch_lock WHERE id = ${DISPATCH_LEASE_ID}`,
          lockDeadline,
          'lock_timeout'
        )
      );
      if (!owner.success) throw new DeploymentError('invalid_d1_response');
      const current = owner.data[0];
      if (current?.token?.startsWith(OPERATOR_PAUSE_PREFIX) && current.lease_until > Date.now()) {
        pauseToken = current.token;
        acceptLease([{ lease_until: current.lease_until }]);
        break;
      }
      report('lock_contended');
      const holderRemainingMs = Math.max(1, (current?.lease_until ?? 0) - Date.now());
      await sleep(
        Math.min(pollMs, holderRemainingMs, Math.max(1, lockDeadline - Date.now())),
        undefined,
        { signal: abort.signal }
      );
    }
    report(pauseToken === undefined ? 'lock_acquired' : 'operator_pause_retained');
    await clearIntent();
    maintenance = (async () => {
      while (!maintenanceAbort.signal.aborted) {
        try {
          await sleep(renewalMs, undefined, { signal: maintenanceAbort.signal });
          await renew();
        } catch {
          if (!maintenanceAbort.signal.aborted) stop(lossCode());
          break;
        }
      }
    })();
    phase = 'drain';
    const drainDeadline = Date.now() + drainTimeoutMs;
    while (true) {
      if (abort.signal.aborted) throw failure;
      const now = Date.now();
      const rows = await executeBeforeDeadline(
        `SELECT
        COUNT(CASE WHEN status = 'queued' AND lease_until > ${now} THEN 1 END) AS queued,
        COUNT(CASE WHEN status = 'active' THEN 1 END) AS active,
        COUNT(CASE WHEN status = 'queued' AND lease_until <= ${now} THEN 1 END) AS expired
        FROM scheduler_chunks WHERE status IN ('queued', 'active')`,
        drainDeadline,
        'drain_timeout'
      );
      const parsed = occupancyRows.safeParse(rows);
      if (!parsed.success) throw new DeploymentError('invalid_d1_response');
      const [occupancy] = parsed.data;
      report('drain_progress', occupancy);
      if (occupancy.queued === 0 && occupancy.active === 0) break;
      if (Date.now() >= drainDeadline) throw new DeploymentError('drain_timeout');
      await sleep(Math.min(pollMs, Math.max(1, drainDeadline - Date.now())), undefined, {
        signal: abort.signal,
      });
    }
    await renew();
    phase = 'migrations';
    report('started');
    await runWrangler(
      ['d1', 'migrations', 'apply', inputs.d1Binding, '--remote'],
      migrationTimeoutMs
    );
    report('completed');
    await renew();
    phase = 'deploy';
    report('started', { containersRollout: skipRollout ? 'none' : 'configured' });
    try {
      if (!(skipRollout && (await deployWithoutRollout()))) {
        if (skipRollout) await renew();
        await runWrangler(deployArgs, deployTimeoutMs);
      }
    } catch (error) {
      if (!(error instanceof DeploymentError) || error.code !== 'command_failed') throw error;
      phase = 'recover';
      await recoverHalfApplied(error);
    }
    report('completed');
    deployed = true;
    phase = 'rollout';
    await awaitRollout();
    phase = 'verify';
    // A renewal that started before this point already observed the earlier
    // lock. Wait it out, then start a new renewal so the final read is fresh
    // and still retries transient D1 failures.
    await renewal?.catch(() => {});
    try {
      await renew();
    } catch {
      failure = new DeploymentError(lossCode());
      throw failure;
    }
    report(
      pauseToken === undefined ? 'lease_held_through_deploy' : 'operator_pause_held_through_deploy'
    );
  } catch (error) {
    failure ??= error instanceof DeploymentError ? error : new DeploymentError('deployment_failed');
    throw failure;
  } finally {
    const finishedPhase = phase;
    maintenanceAbort.abort();
    abort.abort();
    await maintenance;
    await renewal?.catch(() => {});
    clearTimeout(deadlineTimer);
    await clearIntent();
    if (attempted && pauseToken === undefined) {
      phase = 'release';
      try {
        const rows = await executeOnce(
          inputs.d1Binding,
          `UPDATE scheduler_dispatch_lock SET token = NULL, lease_until = 0
          WHERE id = ${DISPATCH_LEASE_ID} AND token = '${token}' RETURNING id`,
          commandTimeoutMs,
          new AbortController().signal
        );
        report(rows.length === 1 ? 'lock_released' : 'lock_not_owned');
      } catch {
        report('release_failed', { recovery: 'lease_expiry' });
        failure ??= new DeploymentError('release_failed');
      }
    }
    phase = finishedPhase;
  }
  if (failure) throw failure;
}

const onSignal = () => stop('interrupted');
process.on('SIGTERM', onSignal);
process.on('SIGINT', onSignal);
try {
  await deploy();
} catch (error) {
  const reason =
    failure?.code ?? (error instanceof DeploymentError ? error.code : 'deployment_failed');
  report('failed', { reason });
  if (reason === 'command_failed' || reason === 'command_timeout') {
    printCommandOutput(failure ?? error);
  }
  process.exitCode = 1;
} finally {
  clearTimeout(deadlineTimer);
  process.off('SIGTERM', onSignal);
  process.off('SIGINT', onSignal);
}
