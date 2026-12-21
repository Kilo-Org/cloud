#!/usr/bin/env node
/**
 * Strict runner for one allowlisted production operator script.
 *
 * It never replays child output. A child result is reduced to the allowlisted counts its
 * registry parser returns; a failure records only a fixed classification. The summary always
 * carries the lease identity so the STS audit row can be correlated with the artifact.
 *
 * `--preflight` validates every input, including each script's argument grammar, before the
 * workflow requests a production lease. Every refusal after a lease exists writes the summary
 * with a fixed refusal code; no operator-controlled string reaches stderr or the summary.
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

const DEFAULT_SUMMARY_FILE = 'operator-run-summary.json';
const DB_LEASE_MIN_TTL_SECONDS = 300;
const DB_LEASE_MAX_TTL_SECONDS = 1800;
const STATEMENT_TIMEOUT_MIN_MS = 5_000;
const STATEMENT_TIMEOUT_MAX_MS = 1_800_000;
const MAX_CHILD_MS = 22 * 60 * 1000;
// Four minutes cover the worst-case revoke step budget (120s) plus the summary upload.
const REVOKE_MARGIN_MS = 240_000;
const MIN_CHILD_MS = 10_000;
const MIN_REMAINING_MS = 30_000;
const MAX_ARGS = 32;
const MAX_ARG_LENGTH = 512;
const PREFLIGHT_STATE_DIR = '/preflight-state';
let summaryWritten = false;
let summaryFile = DEFAULT_SUMMARY_FILE;
const LEASE = {
  read: { target: 'app-readonly', prefix: 'kilo_ro_' },
  write: { target: 'app-dml', prefix: 'kilo_op_' },
};
const CLI_FLAGS = {
  '--preflight': 'boolean',
  '--script-id': 'value',
  '--mode': 'value',
  '--lane': 'value',
  '--args-json': 'value',
  '--statement-timeout-ms': 'value',
  '--lease-ttl-seconds': 'value',
  '--reason': 'value',
  '--job-deadline-ms': 'value',
  '--summary-file': 'value',
};

class SummaryWriteError extends Error {}

function refuse(code) {
  process.stderr.write(`prod-operator: refused (${sanitize(code)})\n`);
}

/** Strip control characters and both GitHub workflow-command prefixes. */
function sanitize(message) {
  let printable = '';
  for (const char of String(message)) {
    const code = char.codePointAt(0) ?? 0;
    printable += code <= 0x1f || code === 0x7f ? ' ' : char;
  }
  return printable
    .replace(/::/g, ':')
    .replace(/##\[/g, '#[')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 300);
}

function markdown(value) {
  return sanitize(value).replace(/[\\`*_{}[\]()#+.!|>~-]/g, '\\$&');
}

function parseCli(argv) {
  const options = {};
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const equals = arg.indexOf('=');
    const name = equals === -1 ? arg : arg.slice(0, equals);
    const kind = CLI_FLAGS[name];
    if (kind === undefined) throw new OperatorArgumentError('invalid_flag');
    if (kind === 'boolean') {
      if (equals !== -1) throw new OperatorArgumentError('flag_takes_no_value');
      if (options[name] === true) throw new OperatorArgumentError('duplicate_flag');
      options[name] = true;
      continue;
    }
    if (Object.hasOwn(options, name)) throw new OperatorArgumentError('duplicate_flag');
    let value = equals === -1 ? undefined : arg.slice(equals + 1);
    if (value === undefined) {
      value = argv[index + 1];
      index += 1;
      if (value === undefined || value.startsWith('--')) {
        throw new OperatorArgumentError('missing_flag_value');
      }
    }
    if (value === '') throw new OperatorArgumentError('missing_flag_value');
    options[name] = value;
  }
  return options;
}

function parseArgsJson(raw) {
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new OperatorArgumentError('invalid_args_json');
  }
  if (!Array.isArray(parsed)) throw new OperatorArgumentError('args_not_array');
  if (parsed.length > MAX_ARGS) throw new OperatorArgumentError('too_many_args');
  return parsed.map(value => {
    if (typeof value !== 'string') throw new OperatorArgumentError('invalid_arg');
    if (value.length === 0 || value.length > MAX_ARG_LENGTH) {
      throw new OperatorArgumentError('invalid_arg');
    }
    if ([...value].some(char => (char.codePointAt(0) ?? 0) <= 0x1f || char === '\u007f')) {
      throw new OperatorArgumentError('invalid_arg');
    }
    return value;
  });
}

function integerInRange(raw, min, max, code) {
  if (typeof raw !== 'string' || !/^[0-9]{1,10}$/.test(raw)) {
    throw new OperatorArgumentError(code);
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new OperatorArgumentError(code);
  }
  return value;
}

function epochMs(raw) {
  if (typeof raw !== 'string' || !/^[0-9]{1,15}$/.test(raw)) {
    throw new OperatorArgumentError('invalid_job_deadline');
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new OperatorArgumentError('invalid_job_deadline');
  }
  return value;
}

function validateReason(raw) {
  if (raw.length === 0 || raw.length > 500 || !/^[\x20-\x7e]+$/.test(raw)) {
    throw new OperatorArgumentError('invalid_reason');
  }
  return raw;
}

/** A non-empty printable path; the test suite points this at its own temp directory. */
function validateSummaryFile(raw) {
  if (raw.length === 0 || raw.length > 1024 || !/^[\x20-\x7e]+$/.test(raw)) {
    throw new OperatorArgumentError('invalid_summary_file');
  }
  return raw;
}

function optionalInteger(raw) {
  if (typeof raw !== 'string' || !/^[0-9]{1,10}$/.test(raw)) return null;
  const value = Number(raw);
  return Number.isSafeInteger(value) ? value : null;
}

function leaseDetails(databaseUrl, lane) {
  if (typeof databaseUrl !== 'string' || !databaseUrl.startsWith('postgresql://')) {
    throw new OperatorArgumentError('database_url_invalid');
  }
  const lease = LEASE[lane];
  const roleName = process.env.DB_LEASE_ROLE_NAME;
  const rolePattern = new RegExp(`^${lease.prefix}[0-9]{1,20}_[a-z0-9]{12}$`);
  if (typeof roleName !== 'string' || !rolePattern.test(roleName)) {
    throw new OperatorArgumentError('lease_role_invalid');
  }
  if (process.env.DB_LEASE_TARGET !== lease.target) {
    throw new OperatorArgumentError('lease_target_invalid');
  }
  let url;
  try {
    url = new URL(databaseUrl);
  } catch {
    throw new OperatorArgumentError('database_url_invalid');
  }
  if (decodeURIComponent(url.username) !== roleName) {
    throw new OperatorArgumentError('database_url_role_mismatch');
  }
  const leaseId = process.env.DB_LEASE_ID;
  if (typeof leaseId !== 'string' || !/^[0-9a-f-]{36}$/i.test(leaseId)) {
    throw new OperatorArgumentError('lease_id_invalid');
  }
  const expiresAt = process.env.DB_LEASE_EXPIRES_AT;
  if (typeof expiresAt !== 'string' || Number.isNaN(Date.parse(expiresAt))) {
    throw new OperatorArgumentError('lease_expiry_invalid');
  }
  const effectiveTtlSeconds = integerInRange(
    process.env.DB_LEASE_TTL_SECONDS ?? '',
    DB_LEASE_MIN_TTL_SECONDS,
    DB_LEASE_MAX_TTL_SECONDS,
    'lease_ttl_invalid'
  );
  const effectiveStatementTimeoutMs = integerInRange(
    process.env.DB_LEASE_STATEMENT_TIMEOUT_MS ?? '',
    STATEMENT_TIMEOUT_MIN_MS,
    STATEMENT_TIMEOUT_MAX_MS,
    'lease_timeout_invalid'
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

function leaseSnapshot() {
  const ttl = process.env.DB_LEASE_TTL_SECONDS ?? '';
  const timeout = process.env.DB_LEASE_STATEMENT_TIMEOUT_MS ?? '';
  return {
    leaseId: process.env.DB_LEASE_ID ?? null,
    roleName: process.env.DB_LEASE_ROLE_NAME ?? null,
    target: process.env.DB_LEASE_TARGET ?? null,
    expiresAt: process.env.DB_LEASE_EXPIRES_AT ?? null,
    effectiveTtlSeconds: /^[0-9]{1,10}$/.test(ttl) ? Number(ttl) : null,
    effectiveStatementTimeoutMs: /^[0-9]{1,10}$/.test(timeout) ? Number(timeout) : null,
  };
}

/** The run step carries the issued lease; the preflight step has no `DB_LEASE_ID`. */
function hasIssuedLease() {
  const leaseId = process.env.DB_LEASE_ID;
  return typeof leaseId === 'string' && leaseId !== '';
}

/** Best-effort identity for a refusal that happens before or during input validation. */
function refusalSubject(options) {
  const scriptId = options['--script-id'];
  const mode = options['--mode'];
  const lane = options['--lane'];
  return {
    scriptId:
      typeof scriptId === 'string' && Object.hasOwn(SCRIPTS, scriptId) ? scriptId : 'unknown',
    mode: mode === 'dry-run' || mode === 'apply' ? mode : 'unknown',
    lane: lane === 'read' || lane === 'write' ? lane : 'unknown',
    requestedTtlSeconds: optionalInteger(options['--lease-ttl-seconds']),
    requestedStatementTimeoutMs: optionalInteger(options['--statement-timeout-ms']),
  };
}

function writeRefusedSummary(subject, code, lease) {
  writeSummary({
    scriptId: subject.scriptId,
    mode: subject.mode,
    lane: subject.lane,
    requestedTtlSeconds: subject.requestedTtlSeconds,
    requestedStatementTimeoutMs: subject.requestedStatementTimeoutMs,
    status: 'refused',
    refusalCode: code,
    exitCode: null,
    parseStatus: 'unparsed',
    result: null,
    command: [],
    lease,
  });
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
  try {
    writeFileSync(summaryFile, `${JSON.stringify(summary, null, 2)}\n`);
  } catch {
    throw new SummaryWriteError();
  }
  summaryWritten = true;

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
  ];
  if (summary.status === 'ran') lines.push(`- reason: ${markdown(summary.reason ?? '(missing)')}`);
  if (summary.refusalCode !== undefined) {
    lines.push(`- refusal: \`${markdown(summary.refusalCode)}\``);
  }
  lines.push('');
  if (summary.result !== undefined && summary.result !== null) {
    lines.push('```json', JSON.stringify(summary.result, null, 2), '```', '');
  }
  try {
    appendFileSync(stepSummary, `${lines.join('\n')}\n`);
  } catch {
    process.stderr.write('prod-operator: could not append the step summary\n');
  }
}

/** Validate every input. The notify builder needs a state dir; a placeholder satisfies it here. */
function validateInputs(options) {
  const scriptId = options['--script-id'];
  if (typeof scriptId !== 'string' || !Object.hasOwn(SCRIPTS, scriptId)) {
    throw new OperatorArgumentError('unknown_script');
  }
  const mode = options['--mode'];
  if (mode !== 'dry-run' && mode !== 'apply') {
    throw new OperatorArgumentError('invalid_mode');
  }
  const lane = options['--lane'];
  if (lane !== 'read' && lane !== 'write') {
    throw new OperatorArgumentError('invalid_lane');
  }
  if (laneForMode(mode) !== lane) {
    throw new OperatorArgumentError('mode_lane_mismatch');
  }
  const script = SCRIPTS[scriptId];
  if (!Object.hasOwn(script.lane, mode)) {
    throw new OperatorArgumentError('script_mode_not_allowed');
  }
  if (script.lane[mode] !== lane) {
    throw new OperatorArgumentError('mode_lane_mismatch');
  }

  const requestedTtlSeconds = integerInRange(
    options['--lease-ttl-seconds'] ?? '',
    DB_LEASE_MIN_TTL_SECONDS,
    DB_LEASE_MAX_TTL_SECONDS,
    'invalid_lease_ttl'
  );
  const requestedStatementTimeoutMs = integerInRange(
    options['--statement-timeout-ms'] ?? '',
    STATEMENT_TIMEOUT_MIN_MS,
    STATEMENT_TIMEOUT_MAX_MS,
    'invalid_statement_timeout'
  );
  const reason = validateReason(options['--reason'] ?? '');
  const jobDeadlineMs = epochMs(options['--job-deadline-ms'] ?? '');
  const args = parseArgsJson(options['--args-json'] ?? '');
  buildCommand(scriptId, mode, args, { stateDir: PREFLIGHT_STATE_DIR });

  return {
    scriptId,
    mode,
    lane,
    requestedTtlSeconds,
    requestedStatementTimeoutMs,
    reason,
    jobDeadlineMs,
    args,
  };
}

function emitInstallArgs(scriptId) {
  const line = `args=${installFilters(scriptId).join(' ')}\n`;
  const output = process.env.GITHUB_OUTPUT;
  if (typeof output === 'string' && output !== '') appendFileSync(output, line);
  else process.stdout.write(line);
}

function runChild(validated, lease) {
  const base = {
    scriptId: validated.scriptId,
    mode: validated.mode,
    lane: validated.lane,
    requestedTtlSeconds: validated.requestedTtlSeconds,
    requestedStatementTimeoutMs: validated.requestedStatementTimeoutMs,
    reason: validated.reason,
    startedAt: new Date().toISOString(),
  };
  let stateDir = null;
  try {
    if (lease.effectiveTtlSeconds > validated.requestedTtlSeconds) {
      throw new OperatorArgumentError('lease_ttl_above_request');
    }
    if (lease.effectiveStatementTimeoutMs > validated.requestedStatementTimeoutMs) {
      throw new OperatorArgumentError('lease_timeout_above_request');
    }

    const now = Date.now();
    const remainingLeaseMs = Date.parse(lease.expiresAt) - now - REVOKE_MARGIN_MS;
    const remainingJobMs = validated.jobDeadlineMs - now - REVOKE_MARGIN_MS;
    if (remainingLeaseMs < MIN_REMAINING_MS) {
      throw new OperatorArgumentError('lease_too_close_to_expiry');
    }
    if (remainingJobMs < MIN_REMAINING_MS) {
      throw new OperatorArgumentError('job_deadline_too_close');
    }

    if (validated.scriptId === 'notify-auto-routing-pool-users-dry-run') {
      let root;
      try {
        root = realpathSync(process.env.RUNNER_TEMP || tmpdir());
        stateDir = mkdtempSync(join(root, 'prod-operator-state-'));
      } catch {
        throw new OperatorArgumentError('state_dir_unavailable');
      }
      if (stateDirProblem(stateDir, root) !== null) {
        throw new OperatorArgumentError('state_dir_unavailable');
      }
    }

    const command = buildCommand(validated.scriptId, validated.mode, validated.args, {
      stateDir,
    });
    const timeoutMs = Math.max(
      MIN_CHILD_MS,
      Math.min(remainingLeaseMs, remainingJobMs, MAX_CHILD_MS)
    );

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
    }

    const timedOut = child.error?.code === 'ETIMEDOUT';
    let parseStatus = 'unparsed';
    let result = null;
    // A script may exit non-zero by design (the secret-rotation revocation
    // with `--require-realtime-close` exits 1 while still printing parseable
    // counts): parse those counts into the artifact, but keep returning the
    // child's non-zero status below.
    const parseOnNonZero = SCRIPTS[validated.scriptId]?.parseOnNonZero === true;
    if (child.error === undefined && !timedOut && (child.status === 0 || parseOnNonZero)) {
      try {
        result = parseOutput(validated.scriptId, child.stdout ?? '', { args: validated.args });
        parseStatus = 'parsed';
      } catch {
        parseStatus = 'unparsed';
      }
    }
    writeSummary({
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
    });

    if (child.error !== undefined) return 1;
    if (timedOut) return 124;
    if (child.status !== 0) return child.status ?? 1;
    if (parseStatus !== 'parsed') return 1;
    return 0;
  } catch (error) {
    if (error instanceof SummaryWriteError) {
      refuse('summary_write_failed');
      return 1;
    }
    const code = error instanceof OperatorArgumentError ? error.code : 'internal_error';
    if (!summaryWritten) {
      try {
        writeRefusedSummary(validated, code, lease);
      } catch {
        refuse('summary_write_failed');
        return 1;
      }
    }
    refuse(code);
    return 1;
  } finally {
    if (stateDir !== null) rmSync(stateDir, { recursive: true, force: true });
  }
}

function execute(options) {
  // Capture the issued lease identity before any validation: every refusal below must leave a
  // summary the STS audit row can be matched to, even when the inputs are the thing that fails.
  const leaseSnapshotAtStart = leaseSnapshot();
  let validated;
  try {
    validated = validateInputs(options);
  } catch (error) {
    const code = error instanceof OperatorArgumentError ? error.code : 'internal_error';
    if (!summaryWritten) {
      try {
        writeRefusedSummary(refusalSubject(options), code, leaseSnapshotAtStart);
      } catch {
        refuse('summary_write_failed');
        return 1;
      }
    }
    refuse(code);
    return 1;
  }

  let lease;
  try {
    lease = leaseDetails(process.env.DATABASE_URL, validated.lane);
  } catch (error) {
    const code = error instanceof OperatorArgumentError ? error.code : 'internal_error';
    if (!summaryWritten) {
      try {
        writeRefusedSummary(validated, code, leaseSnapshotAtStart);
      } catch {
        refuse('summary_write_failed');
        return 1;
      }
    }
    refuse(code);
    return 1;
  }
  return runChild(validated, lease);
}

function main() {
  const argv = process.argv.slice(2);
  if (argv.length === 0) {
    refuse('missing_arguments');
    return 1;
  }
  let options;
  try {
    options = parseCli(argv);
  } catch (error) {
    const code = error instanceof OperatorArgumentError ? error.code : 'internal_error';
    // A malformed flag in the run step still happens after STS issued the lease; the artifact must
    // name that lease. The preflight step has no `DB_LEASE_ID`.
    if (hasIssuedLease() && !summaryWritten) {
      try {
        writeRefusedSummary(refusalSubject({}), code, leaseSnapshot());
      } catch {
        refuse('summary_write_failed');
        return 1;
      }
    }
    refuse(code);
    return 1;
  }
  try {
    summaryFile = validateSummaryFile(options['--summary-file'] ?? DEFAULT_SUMMARY_FILE);
  } catch (error) {
    const code = error instanceof OperatorArgumentError ? error.code : 'internal_error';
    refuse(code);
    return 1;
  }
  if (options['--preflight'] === true) {
    try {
      const validated = validateInputs(options);
      emitInstallArgs(validated.scriptId);
      return 0;
    } catch (error) {
      const code = error instanceof OperatorArgumentError ? error.code : 'internal_error';
      refuse(code);
      return 1;
    }
  }
  return execute(options);
}

process.exitCode = main();
