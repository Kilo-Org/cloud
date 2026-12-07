#!/usr/bin/env node
/**
 * Strict runner for one allowlisted production operator script.
 *
 * The workflow (`.github/workflows/prod-operator-script.yml`) has already received a short-lived
 * Postgres lease from STS and passes it as `DATABASE_URL` with `DB_LEASE_TARGET` and
 * `DB_LEASE_ROLE_NAME`. This runner:
 * - validates the script id, mode, lane, arguments, timeout, TTL, reason, and the lease's target
 *   and role-name prefix against `./registry.mjs`;
 * - runs the child with `spawnSync` and `shell: false`, with `NODE_ENV=production`,
 *   `POSTGRES_URL`/`POSTGRES_SCRIPT_URL` from the lease, and CI tokens removed from its env;
 * - redacts connection URLs, lease passwords, and bearer tokens from output before writing the
 *   `operator-run-summary.json` artifact and `$GITHUB_STEP_SUMMARY`.
 */
import { spawnSync } from 'node:child_process';
import { appendFileSync, writeFileSync } from 'node:fs';
import {
  buildCommand,
  installFilters,
  laneForMode,
  OperatorArgumentError,
  SCRIPTS,
} from './registry.mjs';

const SUMMARY_FILE = 'operator-run-summary.json';
const DB_LEASE_MIN_TTL_SECONDS = 300;
const DB_LEASE_MAX_TTL_SECONDS = 1800;
const STATEMENT_TIMEOUT_MIN_MS = 5_000;
const STATEMENT_TIMEOUT_MAX_MS = 1_800_000;
const MAX_ARGS = 32;
const MAX_ARG_LENGTH = 512;
const MAX_OUTPUT_CHARS = 40_000;
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;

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
  process.stderr.write(`prod-operator: ${message}\n`);
  process.exit(1);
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
  if (parsed.length > MAX_ARGS)
    throw new OperatorArgumentError(`--args-json exceeds ${MAX_ARGS} arguments`);
  return parsed.map(value => {
    if (typeof value !== 'string') {
      throw new OperatorArgumentError('--args-json entries must be strings');
    }
    if (value.length === 0 || value.length > MAX_ARG_LENGTH) {
      throw new OperatorArgumentError('--args-json entry length is out of bounds');
    }
    if (CONTROL_CHARS.test(value)) {
      throw new OperatorArgumentError('--args-json entry contains a control character');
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
  if (raw.length === 0 || raw.length > 500) {
    throw new OperatorArgumentError('--reason must be 1..500 characters');
  }
  if (!/^[\x20-\x7e]+$/.test(raw)) {
    throw new OperatorArgumentError('--reason must be printable ASCII');
  }
  return raw;
}

function validLease(databaseUrl, lane, roleName) {
  if (typeof databaseUrl !== 'string' || !databaseUrl.startsWith('postgresql://')) {
    throw new OperatorArgumentError('DATABASE_URL is missing or not a postgresql:// URL');
  }
  const lease = LEASE[lane];
  const rolePattern = new RegExp(`^${lease.prefix}[0-9]{1,20}_[a-z0-9]{12}$`);
  if (typeof roleName !== 'string' || !rolePattern.test(roleName)) {
    throw new OperatorArgumentError('DB_LEASE_ROLE_NAME does not match the job lane');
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
  return url;
}

function makeRedactor(databaseUrl, url) {
  const secrets = [
    databaseUrl,
    decodeURIComponent(url.password),
    process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN,
    process.env.GITHUB_TOKEN,
    process.env.GH_TOKEN,
    process.env.NPM_TOKEN,
    process.env.NODE_AUTH_TOKEN,
  ].filter(value => typeof value === 'string' && value.length >= 8);
  return value => {
    let text = String(value);
    for (const secret of secrets) text = text.split(secret).join('[redacted]');
    text = text.replace(/postgres(?:ql)?:\/\/[^\s"'`]+/gi, 'postgresql://[redacted]');
    text = text.replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, 'Bearer [redacted]');
    return text;
  };
}

function tail(text) {
  const redacted = text ?? '';
  return redacted.length <= MAX_OUTPUT_CHARS ? redacted : redacted.slice(-MAX_OUTPUT_CHARS);
}

function writeSummary(summary) {
  try {
    writeFileSync(SUMMARY_FILE, `${JSON.stringify(summary, null, 2)}\n`);
  } catch (error) {
    process.stderr.write(`prod-operator: could not write ${SUMMARY_FILE}: ${String(error)}\n`);
  }
  const stepSummary = process.env.GITHUB_STEP_SUMMARY;
  if (typeof stepSummary !== 'string' || stepSummary === '') return;
  const lines = [
    `## Production operator script: ${summary.scriptId ?? 'unknown'}`,
    '',
    `- mode: \`${summary.mode ?? 'unknown'}\``,
    `- lane: \`${summary.lane ?? 'unknown'}\``,
    `- status: \`${summary.status}\``,
    `- exit code: \`${summary.exitCode ?? 'n/a'}\``,
    `- reason: ${summary.reason ?? '(missing)'}`,
    '',
  ];
  if (summary.error !== undefined) lines.push(`> ${summary.error}`, '');
  if (summary.stdoutTail) lines.push('```text', summary.stdoutTail, '```', '');
  if (summary.stderrTail) lines.push('```text', summary.stderrTail, '```', '');
  try {
    appendFileSync(stepSummary, `${lines.join('\n')}\n`);
  } catch (error) {
    process.stderr.write(`prod-operator: could not append the step summary: ${String(error)}\n`);
  }
}

function childEnvironment(databaseUrl) {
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
  return child;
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

  const reason = validateReason(options['--reason'] ?? '');
  const statementTimeoutMs = integerInRange(
    options['--statement-timeout-ms'] ?? '',
    '--statement-timeout-ms',
    STATEMENT_TIMEOUT_MIN_MS,
    STATEMENT_TIMEOUT_MAX_MS
  );
  const leaseTtlSeconds = integerInRange(
    options['--lease-ttl-seconds'] ?? '',
    '--lease-ttl-seconds',
    DB_LEASE_MIN_TTL_SECONDS,
    DB_LEASE_MAX_TTL_SECONDS
  );
  const args = parseArgsJson(options['--args-json'] ?? '');

  const base = {
    scriptId,
    mode,
    lane,
    reason,
    statementTimeoutMs,
    leaseTtlSeconds,
    startedAt: new Date().toISOString(),
  };

  let url;
  let command;
  try {
    const leaseTarget = process.env.DB_LEASE_TARGET;
    if (leaseTarget !== LEASE[lane].target) {
      throw new OperatorArgumentError('DB_LEASE_TARGET does not match the job lane');
    }
    url = validLease(process.env.DATABASE_URL, lane, process.env.DB_LEASE_ROLE_NAME);
    command = buildCommand(scriptId, mode, args, {
      tempRoot: process.env.RUNNER_TEMP ?? '',
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    writeSummary({
      ...base,
      status: 'refused',
      exitCode: null,
      error: message,
      command: [],
    });
    fail(message);
  }

  const redact = makeRedactor(process.env.DATABASE_URL, url);
  const child = spawnSync('pnpm', command, {
    shell: false,
    encoding: 'utf8',
    env: childEnvironment(process.env.DATABASE_URL),
    maxBuffer: 20 * 1024 * 1024,
    timeout: Math.max(60_000, leaseTtlSeconds * 1000 - 60_000),
    killSignal: 'SIGTERM',
  });

  const stdout = tail(child.stdout);
  const stderr = tail(child.stderr);
  const summary = {
    ...base,
    status: 'ran',
    finishedAt: new Date().toISOString(),
    exitCode: child.status,
    signal: child.signal ?? null,
    timedOut: child.error?.code === 'ETIMEDOUT',
    error: child.error === undefined ? undefined : redact(child.error.message),
    command: ['pnpm', ...command].map(redact),
    stdoutTail: redact(stdout),
    stderrTail: redact(stderr),
  };
  writeSummary(summary);

  process.stdout.write(redact(child.stdout ?? ''));
  process.stderr.write(redact(child.stderr ?? ''));
  if (child.error !== undefined) {
    process.stderr.write(`prod-operator: child failed: ${redact(child.error.message)}\n`);
    process.exit(1);
  }
  if (summary.timedOut) process.exit(124);
  process.exit(child.status ?? 1);
}

try {
  main();
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  writeSummary({ status: 'refused', exitCode: null, error: message, command: [] });
  fail(message);
}
