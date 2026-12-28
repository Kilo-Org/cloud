/**
 * The production operator-script allowlist. Only scripts whose output the runner can reduce to
 * allowlisted counts belong here: the runner never replays child output.
 *
 * Every rejection carries a fixed code. The runner prints only that code, never a flag, value, or
 * child string, so operator input cannot reach GitHub's legacy workflow-command parser.
 */
import { resolve, sep } from 'node:path';

export class OperatorArgumentError extends Error {
  constructor(code) {
    super(code);
    this.name = 'OperatorArgumentError';
    this.code = code;
  }
}

const fail = code => {
  throw new OperatorArgumentError(code);
};

/**
 * Strict ISO-8601 date-time with `Z` or an `HH:MM` offset. `Date.parse` accepts calendar
 * overflows such as `2026-02-30`, so the fields are checked against the real calendar first.
 */
const ISO =
  /^([0-9]{4})-([0-9]{2})-([0-9]{2})T([0-9]{2}):([0-9]{2})(?::([0-9]{2})(?:\.([0-9]{1,6}))?)?(Z|[+-][0-9]{2}:[0-9]{2})$/;

function daysInMonth(year, month) {
  if (month === 2) return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0 ? 29 : 28;
  return month === 4 || month === 6 || month === 9 || month === 11 ? 30 : 31;
}

function assertIso(value) {
  const match = typeof value === 'string' ? ISO.exec(value) : null;
  if (match === null) fail('invalid_timestamp');
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = match[6] === undefined ? 0 : Number(match[6]);
  if (
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > daysInMonth(year, month) ||
    hour > 23 ||
    minute > 59 ||
    second > 59
  ) {
    fail('invalid_timestamp');
  }
  const offset = match[8];
  if (offset !== 'Z') {
    const offsetHour = Number(offset.slice(1, 3));
    const offsetMinute = Number(offset.slice(4, 6));
    if (offsetHour > 23 || offsetMinute > 59) fail('invalid_timestamp');
  }
  if (Number.isNaN(Date.parse(value))) fail('invalid_timestamp');
  return value;
}

function assertInteger(value, min, max) {
  if (!/^[0-9]{1,10}$/.test(value)) fail('invalid_integer');
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) fail('invalid_integer');
  return parsed;
}

function scanArgs(args, { positionals = 0, booleans = [], values = [] } = {}) {
  const positional = [];
  const flags = new Map();
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (!arg.startsWith('--')) {
      positional.push(arg);
      continue;
    }
    const equals = arg.indexOf('=');
    const name = equals === -1 ? arg : arg.slice(0, equals);
    const inline = equals === -1 ? undefined : arg.slice(equals + 1);
    if (booleans.includes(name)) {
      if (inline !== undefined) fail('flag_takes_no_value');
      if (flags.has(name)) fail('duplicate_flag');
      flags.set(name, true);
      continue;
    }
    if (!values.includes(name)) fail('invalid_flag');
    if (flags.has(name)) fail('duplicate_flag');
    let value = inline;
    if (value === undefined) {
      value = args[index + 1];
      index += 1;
      if (value === undefined || value.startsWith('--')) fail('missing_flag_value');
    }
    if (value === '') fail('missing_flag_value');
    flags.set(name, value);
  }
  if (positional.length > positionals) fail('unexpected_argument');
  return { positional, flags };
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const WORKOS_ULID = '[0-9A-HJKMNP-TV-Z]{26}';
const WORKOS_DIRECTORY_ID = new RegExp(`^directory_${WORKOS_ULID}$`);
const WORKOS_ORGANIZATION_ID = new RegExp(`^org_${WORKOS_ULID}$`);

function assertPattern(value, pattern, code) {
  if (!pattern.test(value)) fail(code);
  return value;
}

function noArgs(args) {
  scanArgs(args);
  return [];
}

function required(flags, name) {
  const value = flags.get(name);
  if (value === undefined) fail('missing_required_flag');
  return value;
}

const webScript = path => ['--filter', 'web', 'script', path];
const webRun = (folder, name) => ['--filter', 'web', 'script:run', folder, name];

/** The workflow's `script_id` choices, in registry order. */
export const SCRIPT_IDS = [
  'check-production-db-startup',
  'notify-auto-routing-pool-users-dry-run',
  'revoke-device-sessions-for-secret-rotation',
  'backfill-free-trial-end-at',
  'cleanup-stale-membership-removals',
  'bind-directory-root-organization',
];

const NOTIFY_COUNT_KEYS = [
  'recipients',
  'unreachable',
  'routers',
  'sent',
  'skipped',
  'notSent',
  'ambiguous',
  'remaining',
  'failed',
  'followupRequired',
];

/**
 * Reduce the notify summary to allowlisted counts. The cutover timestamp must be the exact value
 * the runner requested, and every count must be a non-negative safe integer: a string where a
 * count belongs could carry recipient material into the artifact.
 */
function parseNotify(stdout, context) {
  const { flags } = scanArgs(context.args, { values: ['--cutover-at'] });
  const expectedCutoverAt = new Date(assertIso(required(flags, '--cutover-at'))).toISOString();

  for (const line of stdout.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('{')) continue;
    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (typeof parsed !== 'object' || parsed === null || parsed.mode !== 'dry-run') continue;
    if (parsed.cutoverAt !== expectedCutoverAt) fail('notify_cutover_mismatch');
    const safe = { mode: 'dry-run', cutoverAt: expectedCutoverAt };
    for (const key of NOTIFY_COUNT_KEYS) {
      const value = parsed[key];
      if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
        fail('invalid_notify_counts');
      }
      safe[key] = value;
    }
    return safe;
  }
  fail('missing_notify_summary');
}

export const SCRIPTS = {
  'check-production-db-startup': {
    lane: { 'dry-run': 'read' },
    install: 'db',
    description: 'Read-only production database startup probe.',
    build: args => ['exec', 'tsx', 'scripts/check-production-db-startup.ts', ...noArgs(args)],
    parse: stdout => {
      if (!/^Production database startup smoke check passed\.$/m.test(stdout)) {
        fail('startup_check_not_passed');
      }
      return { checkPassed: true };
    },
  },
  'notify-auto-routing-pool-users-dry-run': {
    lane: { 'dry-run': 'read' },
    install: 'web',
    description: 'Read-only dry run of the auto-routing pool notification plan.',
    build: (args, _mode, context) => {
      const { flags } = scanArgs(args, { values: ['--cutover-at'] });
      const cutoverAt = new Date(assertIso(required(flags, '--cutover-at'))).toISOString();
      if (Date.parse(cutoverAt) <= Date.now()) fail('cutover_not_future');
      const stateDir = context.stateDir;
      if (typeof stateDir !== 'string' || !stateDir.startsWith('/')) fail('state_dir_missing');
      return [
        ...webScript('src/scripts/notify-auto-routing-pool-users.ts'),
        '--cutover-at',
        cutoverAt,
        '--state-dir',
        stateDir,
      ];
    },
    parse: parseNotify,
  },
  'revoke-device-sessions-for-secret-rotation': {
    lane: { 'dry-run': 'read', apply: 'write' },
    install: 'web',
    // `--require-realtime-close` exits 1 by design when a close stays
    // unconfirmed; the runner still parses the counts into the artifact so
    // the operator sees them while the run fails.
    parseOnNonZero: true,
    description: 'Count (dry-run) or revoke device sessions for a secret rotation.',
    build: (args, mode, context) => {
      const { flags } = scanArgs(args, {
        booleans: ['--execute', '--yes', '--retry-realtime-closes', '--require-realtime-close'],
        values: ['--created-before', '--batch-size'],
      });
      const createdBefore = assertIso(required(flags, '--created-before'));
      // The child script refuses a future cutoff at parse time; reject it here so a lease is
      // never issued for a run the child would refuse.
      const nowMs = context.nowMs ?? Date.now();
      if (Date.parse(createdBefore) > nowMs) fail('created_before_not_past');
      const batchSize = flags.get('--batch-size');
      if (flags.has('--execute') || flags.has('--yes')) fail('runner_adds_execute');
      return [
        ...webScript('src/scripts/d2026-11-25_revoke-device-sessions-for-secret-rotation.ts'),
        `--created-before=${createdBefore}`,
        ...(batchSize === undefined ? [] : [`--batch-size=${assertInteger(batchSize, 1, 10_000)}`]),
        ...(flags.has('--retry-realtime-closes') ? ['--retry-realtime-closes'] : []),
        // Apply always enforces the realtime-close gate, exactly once, even
        // when the operator did not pass it: a secret-rotation apply must
        // never pass while a revoked session lacks outbox closes.
        ...(flags.has('--require-realtime-close') || mode === 'apply'
          ? ['--require-realtime-close']
          : []),
        ...(mode === 'apply' ? ['--execute', '--yes'] : []),
      ];
    },
    parse: stdout => {
      const createdBefore = /^Created before: (\S+)$/m.exec(stdout)?.[1];
      if (createdBefore === undefined) fail('missing_created_before');
      const mode = /^Mode: (execute|dry run)$/m.exec(stdout)?.[1];
      if (mode === undefined) fail('missing_mode');
      const live =
        /^Live device sessions to revoke: (\d+) \(app: (\d+), device-auth: (\d+)\)$/m.exec(stdout);
      if (live === null) fail('missing_live_session_counts');
      const revoked = /^Revoked: (\d+) in (\d+) batches$/m.exec(stdout);
      const remaining = /^Live device sessions remaining before cutoff: (\d+)$/m.exec(stdout);
      const total = /^Sessions with reason secret_rotation: (\d+)$/m.exec(stdout);
      const unconfirmed =
        /^Unconfirmed realtime device-session closes: session-ingest (\d+), event-service (\d+)$/m.exec(
          stdout
        );
      const enqueued = /^Realtime closes enqueued: (\d+)$/m.exec(stdout);
      const pending = /^Realtime closes pending: (\d+), sending: (\d+), failed: (\d+)$/m.exec(
        stdout
      );
      // Execute runs always print the realtime gate evidence (apply forces
      // --require-realtime-close); missing counters must fail the parse
      // instead of reporting nulls where the gate's evidence belongs.
      if (mode === 'execute' && (unconfirmed === null || enqueued === null || pending === null)) {
        fail('missing_realtime_close_counts');
      }
      return {
        mode: mode === 'execute' ? 'apply' : 'dry-run',
        createdBefore,
        liveSessionsBefore: Number(live[1]),
        appSessionsBefore: Number(live[2]),
        deviceAuthSessionsBefore: Number(live[3]),
        revokedTotal: revoked === null ? null : Number(revoked[1]),
        batches: revoked === null ? null : Number(revoked[2]),
        liveSessionsRemaining: remaining === null ? null : Number(remaining[1]),
        totalSecretRotationRevoked: total === null ? null : Number(total[1]),
        unconfirmedRealtimeClosures:
          unconfirmed === null
            ? null
            : { sessionIngest: Number(unconfirmed[1]), eventService: Number(unconfirmed[2]) },
        realtimeClosesEnqueued: enqueued === null ? null : Number(enqueued[1]),
        realtimeClosesPending: pending === null ? null : Number(pending[1]),
        realtimeClosesSending: pending === null ? null : Number(pending[2]),
        realtimeClosesFailed: pending === null ? null : Number(pending[3]),
      };
    },
  },
  'backfill-free-trial-end-at': {
    lane: { apply: 'write' },
    install: 'web',
    description: 'Apply the free_trial_end_at backfill.',
    build: args => [...webRun('db', 'backfill-free-trial-end-at'), ...noArgs(args)],
    parse: stdout => {
      if (/^✓ All organizations already have free_trial_end_at set\.$/m.test(stdout)) {
        return { alreadyComplete: true, backfilledOrganizations: 0 };
      }
      const match = /^✓ Backfilled free_trial_end_at for (\d+) organizations$/m.exec(stdout);
      if (match === null) fail('missing_backfill_summary');
      return { alreadyComplete: false, backfilledOrganizations: Number(match[1]) };
    },
  },
  'cleanup-stale-membership-removals': {
    lane: { 'dry-run': 'read', apply: 'write' },
    install: 'web',
    description:
      'Count (dry-run) or delete stale organization_membership_removals rows for active members.',
    build: (args, mode, context) => {
      const { flags } = scanArgs(args, {
        booleans: ['--execute', '--yes'],
        values: ['--removed-before'],
      });
      const removedBefore = assertIso(required(flags, '--removed-before'));
      const nowMs = context.nowMs ?? Date.now();
      if (Date.parse(removedBefore) > nowMs) fail('removed_before_not_past');
      if (flags.has('--execute') || flags.has('--yes')) fail('runner_adds_execute');
      return [
        ...webScript('src/scripts/cleanup-stale-membership-removals.ts'),
        `--removed-before=${removedBefore}`,
        ...(mode === 'apply' ? ['--execute', '--yes'] : []),
      ];
    },
    parse: stdout => {
      const removedBefore = /^Removed before: (\S+)$/m.exec(stdout)?.[1];
      if (removedBefore === undefined) fail('missing_removed_before');
      const mode = /^Mode: (execute|dry run)$/m.exec(stdout)?.[1];
      if (mode === undefined) fail('missing_mode');
      const before = /^Stale removal tombstones before: (\d+) \(organizations: (\d+)\)$/m.exec(
        stdout
      );
      if (before === null) fail('missing_stale_removal_counts');
      const deleted = /^Deleted: (\d+)$/m.exec(stdout);
      const remaining = /^Stale removal tombstones remaining before cutoff: (\d+)$/m.exec(stdout);
      if (mode === 'execute' && (deleted === null || remaining === null)) {
        fail('missing_cleanup_outcome');
      }
      return {
        mode: mode === 'execute' ? 'apply' : 'dry-run',
        removedBefore,
        staleRemovalsBefore: Number(before[1]),
        affectedOrganizationsBefore: Number(before[2]),
        deletedTotal: deleted === null ? null : Number(deleted[1]),
        staleRemovalsRemaining: remaining === null ? null : Number(remaining[1]),
      };
    },
  },
  'bind-directory-root-organization': {
    lane: { 'dry-run': 'read', apply: 'write' },
    install: 'web',
    description:
      'Check (dry-run) or bind a WorkOS directory to the SSO-linked root organization whose activation was never applied.',
    build: (args, mode) => {
      const { flags } = scanArgs(args, {
        booleans: ['--execute', '--yes'],
        values: ['--organization-id', '--directory-id', '--workos-organization-id'],
      });
      const organizationId = assertPattern(
        required(flags, '--organization-id'),
        UUID,
        'invalid_organization_id'
      );
      const directoryId = assertPattern(
        required(flags, '--directory-id'),
        WORKOS_DIRECTORY_ID,
        'invalid_directory_id'
      );
      const workOsOrganizationId = assertPattern(
        required(flags, '--workos-organization-id'),
        WORKOS_ORGANIZATION_ID,
        'invalid_workos_organization_id'
      );
      if (flags.has('--execute') || flags.has('--yes')) fail('runner_adds_execute');
      return [
        ...webScript('src/scripts/d2026-12-17_bind-directory-root-organization.ts'),
        `--organization-id=${organizationId}`,
        `--directory-id=${directoryId}`,
        `--workos-organization-id=${workOsOrganizationId}`,
        ...(mode === 'apply' ? ['--execute', '--yes'] : []),
      ];
    },
    parse: stdout => {
      const mode = /^Mode: (execute|dry run)$/m.exec(stdout)?.[1];
      if (mode === undefined) fail('missing_mode');
      const eligible = /^Target root eligible: (yes|no)$/m.exec(stdout)?.[1];
      const alreadyBound = /^Target root already bound: (yes|no)$/m.exec(stdout)?.[1];
      const others = /^Other organizations bound to directory: (\d+)$/m.exec(stdout)?.[1];
      if (eligible === undefined || alreadyBound === undefined || others === undefined) {
        fail('missing_binding_state');
      }
      const updated = /^Updated: ([01])$/m.exec(stdout)?.[1];
      if (mode === 'execute' && updated === undefined) fail('missing_bind_outcome');
      return {
        mode: mode === 'execute' ? 'apply' : 'dry-run',
        targetRootEligible: eligible === 'yes',
        targetRootAlreadyBound: alreadyBound === 'yes',
        otherBoundOrganizations: Number(others),
        updated: updated === undefined ? null : Number(updated),
      };
    },
  },
};

/** Scope of a script's install: only the selected workspace closure. */
export function installFilters(scriptId) {
  const script = SCRIPTS[scriptId];
  if (script === undefined) fail('unknown_script');
  return script.install === 'db'
    ? ['--filter', '@kilocode/db...', '--filter', 'kilocode-monorepo']
    : ['--filter', 'web...', '--filter', 'kilocode-monorepo'];
}

export function buildCommand(scriptId, mode, args, context = {}) {
  const script = SCRIPTS[scriptId];
  if (script === undefined) fail('unknown_script');
  if (!Object.hasOwn(script.lane, mode)) fail('mode_not_allowed');
  return script.build(args, mode, context);
}

export function parseOutput(scriptId, stdout, context = { args: [] }) {
  const script = SCRIPTS[scriptId];
  if (script === undefined) fail('unknown_script');
  return script.parse(stdout, context);
}

export function laneForMode(mode) {
  if (mode === 'dry-run') return 'read';
  if (mode === 'apply') return 'write';
  fail('unknown_mode');
}

/** Validate the allocated state directory is a private directory under RUNNER_TEMP. */
export function stateDirProblem(stateDir, tempRoot) {
  if (typeof tempRoot !== 'string' || !tempRoot.startsWith('/')) return 'RUNNER_TEMP is missing';
  const root = resolve(tempRoot);
  const dir = resolve(stateDir);
  const marker = new RegExp(`^${root.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}${sep}`);
  return marker.test(dir) ? null : '--state-dir must be under RUNNER_TEMP';
}
