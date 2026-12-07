/**
 * The production operator-script allowlist. Only scripts whose output the runner can reduce to
 * allowlisted counts belong here: the runner never replays child output.
 */
import { resolve, sep } from 'node:path';

export class OperatorArgumentError extends Error {
  name = 'OperatorArgumentError';
}

const fail = message => {
  throw new OperatorArgumentError(message);
};

const ISO =
  /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}(?::[0-9]{2}(?:\.[0-9]{1,6})?)?(?:Z|[+-][0-9]{2}:[0-9]{2})$/;

function assertIso(value, name) {
  if (!ISO.test(value) || Number.isNaN(Date.parse(value))) fail(`invalid ${name}`);
  return value;
}

function assertInteger(value, name, min, max) {
  if (!/^[0-9]{1,10}$/.test(value)) fail(`invalid ${name}`);
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) fail(`invalid ${name}`);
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
      if (inline !== undefined) fail(`${name} takes no value`);
      if (flags.has(name)) fail(`${name} given twice`);
      flags.set(name, true);
      continue;
    }
    if (!values.includes(name)) fail(`unknown flag ${name}`);
    if (flags.has(name)) fail(`${name} given twice`);
    let value = inline;
    if (value === undefined) {
      value = args[index + 1];
      index += 1;
      if (value === undefined || value.startsWith('--')) fail(`${name} requires a value`);
    }
    if (value === '') fail(`${name} requires a value`);
    flags.set(name, value);
  }
  if (positional.length > positionals) fail(`unexpected argument ${positional[positionals]}`);
  return { positional, flags };
}

function noArgs(args) {
  scanArgs(args);
  return [];
}

function required(flags, name) {
  const value = flags.get(name);
  if (value === undefined) fail(`${name} is required`);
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
];

const NOTIFY_KEYS = [
  'mode',
  'cutoverAt',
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

function parseNotify(stdout) {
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
    const safe = {};
    for (const key of NOTIFY_KEYS) {
      if (key === 'mode') safe.mode = 'dry-run';
      else if (typeof parsed[key] === 'string') safe[key] = parsed[key];
      else if (Number.isInteger(parsed[key])) safe[key] = parsed[key];
      else safe[key] = null;
    }
    if (safe.cutoverAt === null) throw new Error('missing cutoverAt');
    return safe;
  }
  throw new Error('no notification summary');
}

export const SCRIPTS = {
  'check-production-db-startup': {
    lane: { 'dry-run': 'read' },
    install: 'db',
    description: 'Read-only production database startup probe.',
    build: args => ['exec', 'tsx', 'scripts/check-production-db-startup.ts', ...noArgs(args)],
    parse: stdout => {
      if (!/^Production database startup smoke check passed\.$/m.test(stdout)) {
        throw new Error('startup check did not pass');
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
      const cutoverAt = assertIso(required(flags, '--cutover-at'), '--cutover-at');
      if (Date.parse(cutoverAt) <= Date.now()) fail('--cutover-at must be in the future');
      const stateDir = context.stateDir;
      if (typeof stateDir !== 'string' || !stateDir.startsWith('/')) {
        fail('state directory was not allocated');
      }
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
    description: 'Count (dry-run) or revoke device sessions for a secret rotation.',
    build: (args, mode) => {
      const { flags } = scanArgs(args, {
        booleans: ['--execute', '--yes'],
        values: ['--created-before', '--batch-size'],
      });
      const createdBefore = assertIso(required(flags, '--created-before'), '--created-before');
      const batchSize = flags.get('--batch-size');
      if (flags.has('--execute') || flags.has('--yes')) {
        fail('the runner adds --execute --yes for apply; do not pass them');
      }
      return [
        ...webScript('src/scripts/d2026-11-25_revoke-device-sessions-for-secret-rotation.ts'),
        `--created-before=${createdBefore}`,
        ...(batchSize === undefined
          ? []
          : [`--batch-size=${assertInteger(batchSize, '--batch-size', 1, 10_000)}`]),
        ...(mode === 'apply' ? ['--execute', '--yes'] : []),
      ];
    },
    parse: stdout => {
      const createdBefore = /^Created before: (\S+)$/m.exec(stdout)?.[1];
      if (createdBefore === undefined) throw new Error('missing createdBefore');
      const mode = /^Mode: (execute|dry run)$/m.exec(stdout)?.[1];
      if (mode === undefined) throw new Error('missing mode');
      const live =
        /^Live device sessions to revoke: (\d+) \(app: (\d+), device-auth: (\d+)\)$/m.exec(stdout);
      if (live === null) throw new Error('missing live session counts');
      const revoked = /^Revoked: (\d+) in (\d+) batches$/m.exec(stdout);
      const remaining = /^Live device sessions remaining before cutoff: (\d+)$/m.exec(stdout);
      const total = /^Sessions with reason secret_rotation: (\d+)$/m.exec(stdout);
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
      if (match === null) throw new Error('missing backfill summary');
      return { alreadyComplete: false, backfilledOrganizations: Number(match[1]) };
    },
  },
};

/** Scope of a script's install: only the selected workspace closure. */
export function installFilters(scriptId) {
  const script = SCRIPTS[scriptId];
  if (script === undefined) fail(`unknown script_id ${scriptId}`);
  return script.install === 'db'
    ? ['--filter', '@kilocode/db...', '--filter', 'kilocode-monorepo']
    : ['--filter', 'web...', '--filter', 'kilocode-monorepo'];
}

export function buildCommand(scriptId, mode, args, context = {}) {
  const script = SCRIPTS[scriptId];
  if (script === undefined) fail(`unknown script_id ${scriptId}`);
  if (!Object.hasOwn(script.lane, mode)) fail(`${scriptId} does not allow mode ${mode}`);
  return script.build(args, mode, context);
}

export function parseOutput(scriptId, stdout) {
  const script = SCRIPTS[scriptId];
  if (script === undefined) fail(`unknown script_id ${scriptId}`);
  return script.parse(stdout);
}

export function laneForMode(mode) {
  if (mode === 'dry-run') return 'read';
  if (mode === 'apply') return 'write';
  fail(`unknown mode ${mode}`);
}

/** Validate the allocated state directory is a private directory under RUNNER_TEMP. */
export function stateDirProblem(stateDir, tempRoot) {
  if (typeof tempRoot !== 'string' || !tempRoot.startsWith('/')) return 'RUNNER_TEMP is missing';
  const root = resolve(tempRoot);
  const dir = resolve(stateDir);
  const marker = new RegExp(`^${root.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}${sep}`);
  return marker.test(dir) ? null : '--state-dir must be under RUNNER_TEMP';
}
