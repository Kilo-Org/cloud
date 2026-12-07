#!/usr/bin/env node
/**
 * Strict runner for one allowlisted production operator script.
 *
 * It never replays child output. A child result is reduced to the allowlisted counts its
 * registry parser returns; a failure records only a fixed classification. The summary always
 * carries the lease identity so the STS audit row can be correlated with the artifact.
 */
import { spawnSync } from 'node:child_process';
import { appendFileSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  buildCommand,
  installFilters,
  laneForMode,
  OperatorArgumentError,
  parseOutput,
  SCRIPTS,
  stateDirProblem,
} from './registry.mjs';

const SUMMARY_FILE = 'operator-run-summary.json';
const DB_LEASE_MIN_TTL_SECONDS = 300;
const DB_LEASE_MAX_TTL_SECONDS = 1800;
const STATEMENT_TIMEOUT_MIN_MS = 5_000;
const STATEMENT_TIMEOUT_MAX_MS = 1_800_000;
const MAX_CHILD_MS = 22 * 60 * 1000;
const REVOKE_MARGIN_MS = 120_000;
const MIN_CHILD_MS = 10_000;
const MIN_REMAINING_MS = 30_000;
const MAX_ARGS = 32;
const MAX_ARG_LENGTH = 512;
let summaryWritten = false;
const LEASE = {
  read: { target: 'app-readonly', prefix: 'kilo_ro_' },
  write: { target: 'app-dml', prefix: 'kilo_op_' },
};
const CLI_FLAGS = {
  '--print-install-args': 'boolean',
  '--script-id': 'value',
  '--mode': 'value',
  '--lane': 'value',
  '--args-json': 'value',
  '--statement-timeout-ms': 'value',
  '--lease-ttl-seconds': 'value',
  '--reason': 'value',
};

function fail(message) {
  process.stderr.write(`prod-operator: ${sanitize(message)}\n`);
  process.exit(1);
}

/** Refusal text is untrusted only in theory; still strip control characters and workflow tokens. */
function sanitize(message) {
  let printable = '';
  for (const char of String(message)) {
    const code = char.codePointAt(0) ?? 0;
    printable += code <= 0x1f || code === 0x7f ? ' ' : char;
  }
  return printable.replace(/::/g, ':').replace(/\s+/g, ' ').trim().slice(0, 300);
}

function markdown(value) {
  return String(value).replace(/[\\`*_{}[\]()#+.!|>~-]/g, '\\$&');
}

function parseCli(argv) {
  const options = {};
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const equals = arg.indexOf('=');
    const name = equals === -1 ? arg : arg.slice(0, equals);
    const kind = CLI_FLAGS[name];
    if (kind === undefined) fail(`unknown flag ${name}`);
    if (kind === 'boolean') {
      if (equals !== -1) fail(`${name} takes no value`);
      options[name] = true;
      continue;
    }
    let value = equals === -1 ? undefined : arg.slice(equals + 1);
    if (value === undefined) {
      value = argv[index + 1];
      index += 1;
      if (value === undefined || value.startsWith('--')) fail(`${name} requires a value`);
    }
    if (value === '') fail(`${name} requires a value`);
    options[name] = value;
  }
  return options;
}

function parseArgsJson(raw) {
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new OperatorArgumentError('--args-json is not valid JSON');
  }
  if (!Array.isArray(parsed)) throw new OperatorArgumentError('--args-json must be an array');
  if (parsed.length > MAX_ARGS) throw new OperatorArgumentError(`--args-json exceeds ${MAX_ARGS}`);
  return parsed.map(value => {
    if (typeof value !== 'string') throw new OperatorArgumentError('args must be strings');
    if (value.length === 0 || value.length > MAX_ARG_LENGTH) {
      throw new OperatorArgumentError('argument length is out of bounds');
    }
    if ([...value].some(char => (char.codePointAt(0) ?? 0) <= 0x1f || char === '\u007f')) {
      throw new OperatorArgumentError('argument has a control character');
    }
    return value;
  });
}

function integerInRange(raw, name, min, max) {
  if (!/^[0-9]{1,10}$/.test(raw)) throw new OperatorArgumentError(`invalid ${name}`);
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new OperatorArgumentError(`invalid ${name}`);
  }
  return value;
}

function validateReason(raw) {
  if (raw.length === 0 || raw.length > 500 || !/^[\x20-\x7e]+$/.test(raw)) {
    throw new OperatorArgumentError('--reason must be 1..500 printable ASCII characters');
  }
  return raw;
}

function leaseDetails(databaseUrl, lane) {
  if (typeof databaseUrl !== 'string' || !databaseUrl.startsWith('postgresql://')) {
    throw new OperatorArgumentError('DATABASE_URL is missing or not a postgresql:// URL');
  }
  const lease = LEASE[lane];
  const roleName = process.env.DB_LEASE_ROLE_NAME;
  const rolePattern = new RegExp(`^${lease.prefix}[0-9]{1,20}_[a-z0-9]{12}$`);
  if (typeof roleName !== 'string' || !rolePattern.test(roleName)) {
    throw new OperatorArgumentError('DB_LEASE_ROLE_NAME does not match the job lane');
  }
  if (process.env.DB_LEASE_TARGET !== lease.target) {
    throw new OperatorArgumentError('DB_LEASE_TARGET does not match the job lane');
  }
  let url;
  try {
    url = new URL(databaseUrl);
  } catch {
    throw new OperatorArgumentError('DATABASE_URL is not a valid URL');
  }
  if (decodeURIComponent(url.username) !== roleName) {
    throw new OperatorArgumentError('DATABASE_URL role does not match DB_LEASE_ROLE_NAME');
  }
  const leaseId = process.env.DB_LEASE_ID;
  if (typeof leaseId !== 'string' || !/^[0-9a-f-]{36}$/i.test(leaseId)) {
    throw new OperatorArgumentError('DB_LEASE_ID is not a UUID');
  }
  const expiresAt = process.env.DB_LEASE_EXPIRES_AT;
  if (typeof expiresAt !== 'string' || Number.isNaN(Date.parse(expiresAt))) {
    throw new OperatorArgumentError('DB_LEASE_EXPIRES_AT is not a timestamp');
  }
  const effectiveTtlSeconds = integerInRange(
    process.env.DB_LEASE_TTL_SECONDS ?? '',
    'DB_LEASE_TTL_SECONDS',
    DB_LEASE_MIN_TTL_SECONDS,
    DB_LEASE_MAX_TTL_SECONDS
  );
  const effectiveStatementTimeoutMs = integerInRange(
    process.env.DB_LEASE_STATEMENT_TIMEOUT_MS ?? '',
    'DB_LEASE_STATEMENT_TIMEOUT_MS',
    STATEMENT_TIMEOUT_MIN_MS,
    STATEMENT_TIMEOUT_MAX_MS
  );
  return {
    leaseId,
    target: lease.target,
    roleName,
    expiresAt: new Date(expiresAt).toISOString(),
    effectiveTtlSeconds,
    effectiveStatementTimeoutMs,
  };
}

function childEnvironment(databaseUrl, statementTimeoutMs) {
  const child = { ...process.env };
  for (const key of Object.keys(child)) {
    if (
      /^(ACTIONS_|GITHUB_|INPUT_|OPERATOR_|STS_|DB_LEASE_|POSTGRES_)/.test(key) ||
      key === 'DATABASE_URL' ||
      key === 'USE_PRODUCTION_DB' ||
      key === 'PGPASSWORD' ||
      key === 'PGPASSFILE' ||
      key === 'PGOPTIONS' ||
      key === 'GH_TOKEN' ||
      key === 'NPM_TOKEN' ||
      key === 'NODE_AUTH_TOKEN'
    ) {
      delete child[key];
    }
  }
  child.NODE_ENV = 'production';
  child.POSTGRES_URL = databaseUrl;
  child.POSTGRES_SCRIPT_URL = databaseUrl;
  child.POSTGRES_CONNECT_TIMEOUT = '30000';
  child.OPERATOR_STATEMENT_TIMEOUT_MS = String(statementTimeoutMs);
  return child;
}

function writeSummary(summary) {
  summaryWritten = true;
  try {
    writeFileSync(SUMMARY_FILE, `${JSON.stringify(summary, null, 2)}\n`);
  } catch {
    process.stderr.write(`prod-operator: could not write ${SUMMARY_FILE}\n`);
  }
  const stepSummary = process.env.GITHUB_STEP_SUMMARY;
  if (typeof stepSummary !== 'string' || stepSummary === '') return;
  const lines = [
    `## Production operator script: ${markdown(summary.scriptId ?? 'unknown')}`,
    '',
    `- mode: \`${markdown(summary.mode ?? 'unknown')}\``,
    `- lane: \`${markdown(summary.lane ?? 'unknown')}\``,
    `- status: \`${markdown(summary.status ?? 'unknown')}\``,
    `- lease: ${markdown(summary.lease?.leaseId ?? 'n/a')}`,
    `- exit code: \`${summary.exitCode ?? 'n/a'}\``,
    `- parse: \`${markdown(summary.parseStatus ?? 'n/a')}\``,
    `- reason: ${markdown(summary.reason ?? '(missing)')}`,
    '',
  ];
  if (summary.result !== undefined && summary.result !== null) {
    lines.push('```json', JSON.stringify(summary.result, null, 2), '```', '');
  }
  try {
    appendFileSync(stepSummary, `${lines.join('\n')}\n`);
  } catch {
    process.stderr.write('prod-operator: could not append the step summary\n');
  }
}

function main() {
  const options = parseCli(process.argv.slice(2));
  const scriptId = options['--script-id'];
  if (typeof scriptId !== 'string') fail('--script-id is required');
  if (!Object.hasOwn(SCRIPTS, scriptId)) fail(`unknown script_id ${scriptId}`);

  if (options['--print-install-args'] === true) {
    for (const key of Object.keys(options)) {
      if (key !== '--print-install-args' && key !== '--script-id') {
        fail(`${key} is not accepted with --print-install-args`);
      }
    }
    process.stdout.write(`args=${installFilters(scriptId).join(' ')}\n`);
    return;
  }

  const mode = options['--mode'];
  if (mode !== 'dry-run' && mode !== 'apply') fail('--mode must be dry-run or apply');
  const lane = options['--lane'];
  if (lane !== 'read' && lane !== 'write') fail('--lane must be read or write');
  if (laneForMode(mode) !== lane) fail(`mode ${mode} cannot run in lane ${lane}`);
  const script = SCRIPTS[scriptId];
  if (!Object.hasOwn(script.lane, mode)) fail(`${scriptId} does not allow mode ${mode}`);
  if (script.lane[mode] !== lane) fail(`${scriptId} ${mode} runs in the ${script.lane[mode]} lane`);

  const requestedTtlSeconds = integerInRange(
    options['--lease-ttl-seconds'] ?? '',
    '--lease-ttl-seconds',
    DB_LEASE_MIN_TTL_SECONDS,
    DB_LEASE_MAX_TTL_SECONDS
  );
  const requestedStatementTimeoutMs = integerInRange(
    options['--statement-timeout-ms'] ?? '',
    '--statement-timeout-ms',
    STATEMENT_TIMEOUT_MIN_MS,
    STATEMENT_TIMEOUT_MAX_MS
  );
  const args = parseArgsJson(options['--args-json'] ?? '');

  const base = {
    scriptId,
    mode,
    lane,
    requestedTtlSeconds,
    requestedStatementTimeoutMs,
    reason: validateReason(options['--reason'] ?? ''),
    startedAt: new Date().toISOString(),
  };

  let lease;
  let command;
  let stateDir = null;
  try {
    lease = leaseDetails(process.env.DATABASE_URL, lane);
    if (lease.effectiveTtlSeconds > requestedTtlSeconds) {
      throw new OperatorArgumentError('effective lease TTL is above the request');
    }
    if (lease.effectiveStatementTimeoutMs > requestedStatementTimeoutMs) {
      throw new OperatorArgumentError('effective statement timeout is above the request');
    }
    if (scriptId === 'notify-auto-routing-pool-users-dry-run') {
      const root = realpathSync(process.env.RUNNER_TEMP || tmpdir());
      stateDir = mkdtempSync(join(root, 'prod-operator-state-'));
      if (stateDirProblem(stateDir, root) !== null) {
        throw new OperatorArgumentError('state directory is not private under RUNNER_TEMP');
      }
    }
    command = buildCommand(scriptId, mode, args, { stateDir });
  } catch (error) {
    writeSummary({
      ...base,
      status: 'refused',
      exitCode: null,
      parseStatus: 'unparsed',
      error: sanitize(error instanceof Error ? error.message : String(error)),
      command: [],
      lease: lease ?? null,
    });
    fail(error instanceof Error ? error.message : String(error));
  }

  const remainingMs = Date.parse(lease.expiresAt) - Date.now() - REVOKE_MARGIN_MS;
  if (remainingMs < MIN_REMAINING_MS) {
    writeSummary({
      ...base,
      status: 'refused',
      exitCode: null,
      parseStatus: 'unparsed',
      error: 'lease has less than 30s left',
      command: [],
      lease,
    });
    fail('lease has less than 30s left; revoke it and request a new lease');
  }
  const timeoutMs = Math.max(MIN_CHILD_MS, Math.min(remainingMs, MAX_CHILD_MS));

  let child;
  try {
    child = spawnSync('pnpm', command, {
      shell: false,
      encoding: 'utf8',
      env: childEnvironment(process.env.DATABASE_URL, lease.effectiveStatementTimeoutMs),
      maxBuffer: 20 * 1024 * 1024,
      timeout: timeoutMs,
      killSignal: 'SIGTERM',
    });
  } catch {
    child = { status: null, signal: null, error: { code: 'SPAWN_FAILED' } };
  } finally {
    if (stateDir !== null) rmSync(stateDir, { recursive: true, force: true });
  }

  const timedOut = child.error?.code === 'ETIMEDOUT';
  let parseStatus = 'unparsed';
  let result = null;
  if (child.status === 0 && child.error === undefined) {
    try {
      result = parseOutput(scriptId, child.stdout ?? '');
      parseStatus = 'parsed';
    } catch {
      parseStatus = 'unparsed';
    }
  }
  const summary = {
    ...base,
    status: 'ran',
    finishedAt: new Date().toISOString(),
    durationMs: Date.now() - Date.parse(base.startedAt),
    exitCode: child.status,
    signal: child.signal ?? null,
    timedOut,
    parseStatus,
    result,
    command: ['pnpm', ...command],
    lease,
  };
  writeSummary(summary);

  if (child.error !== undefined) process.exit(1);
  if (timedOut) process.exit(124);
  if (child.status !== 0) process.exit(child.status ?? 1);
  if (parseStatus !== 'parsed') process.exit(1);
  process.exit(0);
}

try {
  main();
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  if (!summaryWritten) {
    writeSummary({
      status: 'refused',
      exitCode: null,
      parseStatus: 'unparsed',
      error: sanitize(message),
      command: [],
    });
  }
  fail(message);
}
