/**
 * The production operator-script registry: the only scripts
 * `.github/workflows/prod-operator-script.yml` may run, the mode and lease lane each one
 * allows, its strict argument grammar, and how it is invoked. The runner
 * (`scripts/prod-operator/run.mjs`) and its tests read this file; it has no side effects.
 *
 * Every entry below is a pure database script that needs no external API credential beyond the
 * short-lived Postgres lease. A script that needs an external secret must first opt into a scoped
 * STS bundle (see docs/prod-operator-scripts.md) before it is added here.
 */

import { resolve, sep } from 'node:path';

export class OperatorArgumentError extends Error {
  name = 'OperatorArgumentError';
}

const fail = message => {
  throw new OperatorArgumentError(message);
};

const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const SAFE_SLUG = /^[A-Za-z0-9][A-Za-z0-9._:@/+=~-]{0,199}$/;
const SAFE_TEXT = /^[\x20-\x7e]{1,500}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ISO =
  /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}(?::[0-9]{2}(?:\.[0-9]{1,6})?)?(?:Z|[+-][0-9]{2}:[0-9]{2})$/;

function assertPattern(value, name, pattern) {
  if (typeof value !== 'string' || !pattern.test(value)) fail(`invalid ${name}`);
  return value;
}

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

/**
 * Scans `args` for the flags an entry allows. Positionals are returned in order and bounded by
 * `positionals`; every other argument must be one of `booleans` or `values`. This runs with
 * `shell: false`, so nothing here is shell syntax, but the allowlist still refuses anything the
 * script does not document.
 */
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

function optionalId(flags, name, pattern = SAFE_ID) {
  const value = flags.get(name);
  return value === undefined ? undefined : assertPattern(value, name, pattern);
}

function pairs(...entries) {
  return entries.flatMap(([name, value]) => (value === undefined ? [] : [name, String(value)]));
}

const root = (...args) => ['exec', ...args];
const webScript = path => ['--filter', 'web', 'script', path];
const webRun = (folder, name) => ['--filter', 'web', 'script:run', folder, name];

/** `.github/workflows/prod-operator-script.yml` `script_id` choices, in registry order. */
export const SCRIPT_IDS = [
  'check-production-db-startup',
  'kiloclaw-org-trial-expiry-inventory',
  'kiloclaw-terminal-renewal-failure',
  'kiloclaw-subscription-alignment',
  'backfill-github-installations',
  'notify-auto-routing-pool-users-dry-run',
  'backfill-compute-spend-alerts',
  'backfill-free-trial-end-at',
  'revoke-device-sessions-for-secret-rotation',
  'remove-discord-integration-row',
];

/**
 * Each entry's `lane` maps every mode it allows to the job lane that runs it. `dry-run` is
 * read-only and uses the `app-readonly` lease; `apply` may write and uses `app-dml`.
 */
export const SCRIPTS = {
  'check-production-db-startup': {
    lane: { 'dry-run': 'read' },
    install: 'db',
    description: 'Read-only production database startup probe.',
    build: args => [...root('tsx', 'scripts/check-production-db-startup.ts'), ...noArgs(args)],
  },
  'kiloclaw-org-trial-expiry-inventory': {
    lane: { 'dry-run': 'read' },
    install: 'web',
    description: 'Read-only KiloClaw organization trial-expiry inventory.',
    build: args => {
      const { flags } = scanArgs(args, { values: ['--as-of'] });
      const asOf = flags.get('--as-of');
      return [
        ...webRun('db', 'kiloclaw-organization-trial-expiry-inventory'),
        ...pairs(['--as-of', asOf === undefined ? undefined : assertIso(asOf, '--as-of')]),
      ];
    },
  },
  'kiloclaw-terminal-renewal-failure': {
    lane: { 'dry-run': 'read', apply: 'write' },
    install: 'db',
    description:
      'Inspect (list) or resolve/waive/retry-message KiloClaw terminal renewal failures.',
    build: (args, mode) => {
      const { positional, flags } = scanArgs(args, {
        positionals: 1,
        values: [
          '--subscription-id',
          '--limit',
          '--renewal-boundary',
          '--actor-id',
          '--reason',
          '--run-id',
          '--user-id',
        ],
      });
      const command = positional[0];
      const subscriptionId = optionalId(flags, '--subscription-id');
      if (mode === 'dry-run') {
        if (command !== 'list') fail('dry-run requires the list command');
        const limit = flags.get('--limit');
        return [
          ...root('tsx', 'scripts/kiloclaw-terminal-renewal-failure.ts'),
          'list',
          ...pairs(
            ['--subscription-id', subscriptionId],
            ['--limit', limit === undefined ? undefined : assertInteger(limit, '--limit', 1, 1000)]
          ),
        ];
      }
      if (!['resolve', 'waive', 'retry-message'].includes(command)) {
        fail('apply requires resolve, waive or retry-message');
      }
      const resolved = assertPattern(
        required(flags, '--subscription-id'),
        '--subscription-id',
        SAFE_ID
      );
      const boundary = assertIso(required(flags, '--renewal-boundary'), '--renewal-boundary');
      const common = pairs(['--subscription-id', resolved], ['--renewal-boundary', boundary]);
      if (command === 'retry-message') {
        const runId = optionalId(flags, '--run-id', UUID);
        const userId = optionalId(flags, '--user-id');
        for (const allowed of ['--actor-id', '--reason']) {
          if (flags.has(allowed)) fail(`${allowed} is not accepted by retry-message`);
        }
        return [
          ...root('tsx', 'scripts/kiloclaw-terminal-renewal-failure.ts'),
          'retry-message',
          ...common,
          ...pairs(['--run-id', runId], ['--user-id', userId]),
        ];
      }
      const actorId = assertPattern(required(flags, '--actor-id'), '--actor-id', SAFE_ID);
      const reason = assertPattern(required(flags, '--reason'), '--reason', SAFE_TEXT);
      for (const forbidden of ['--run-id', '--user-id', '--limit']) {
        if (flags.has(forbidden)) fail(`${forbidden} is not accepted by ${command}`);
      }
      return [
        ...root('tsx', 'scripts/kiloclaw-terminal-renewal-failure.ts'),
        command,
        ...common,
        '--actor-id',
        actorId,
        '--reason',
        reason,
      ];
    },
  },
  'kiloclaw-subscription-alignment': {
    lane: { 'dry-run': 'read', apply: 'write' },
    install: 'web',
    description: 'Audit/preview (dry-run) or apply KiloClaw subscription drift repairs.',
    build: (args, mode) => {
      const { positional, flags } = scanArgs(args, {
        positionals: 1,
        booleans: ['--confirm-sandboxes-destroyed', '--confirm-cancel-credit-access', '--bulk'],
      });
      const readCommands = [
        'audit',
        'preview-missing-personal',
        'preview-duplicates',
        'preview-org',
        'preview-org-replacement',
        'preview-changelog-baseline',
        'preview-multi-row-all-destroyed',
        'preview-personal-destroyed-current-access',
        'preview-org-destroyed-current-chain',
      ];
      const writeCommands = [
        'repair-detached',
        'apply-missing-personal',
        'apply-duplicates',
        'apply-org',
        'apply-org-replacement',
        'apply-changelog-baseline',
        'apply-multi-row-all-destroyed',
        'apply-personal-destroyed-current-access',
        'apply-org-destroyed-current-chain',
      ];
      const command = positional[0];
      if (mode === 'apply' && command === undefined) {
        fail('apply requires an explicit command');
      }
      const allowed = mode === 'dry-run' ? readCommands : writeCommands;
      if (command !== undefined && !allowed.includes(command)) {
        fail(`${command} is not accepted in ${mode}`);
      }
      if (flags.has('--confirm-sandboxes-destroyed') && command !== 'apply-duplicates') {
        fail('--confirm-sandboxes-destroyed is only accepted by apply-duplicates');
      }
      if (
        flags.has('--confirm-cancel-credit-access') &&
        command !== 'apply-personal-destroyed-current-access'
      ) {
        fail(
          '--confirm-cancel-credit-access is only accepted by apply-personal-destroyed-current-access'
        );
      }
      if (
        flags.has('--bulk') &&
        !['apply-missing-personal', 'apply-multi-row-all-destroyed'].includes(command)
      ) {
        fail('--bulk is only accepted by apply-missing-personal and apply-multi-row-all-destroyed');
      }
      return [
        ...webRun('db', 'kiloclaw-subscription-alignment'),
        ...(command === undefined ? [] : [command]),
        ...(flags.has('--confirm-sandboxes-destroyed') ? ['--confirm-sandboxes-destroyed'] : []),
        ...(flags.has('--confirm-cancel-credit-access') ? ['--confirm-cancel-credit-access'] : []),
        ...(flags.has('--bulk') ? ['--bulk'] : []),
      ];
    },
  },
  'backfill-github-installations': {
    lane: { 'dry-run': 'read', apply: 'write' },
    install: 'web',
    description: 'Report role reconciliation (dry-run) or backfill GitHub installation roles.',
    build: (args, mode) => {
      const { flags } = scanArgs(args, { values: ['--reportRoles', '--limit', '--cursor'] });
      const reportRoles = flags.get('--reportRoles');
      if (mode === 'dry-run') {
        if (reportRoles !== 'true') fail('dry-run requires --reportRoles=true');
      } else if (reportRoles !== undefined) {
        fail('apply does not accept --reportRoles');
      }
      const limit = flags.get('--limit');
      const cursor = flags.get('--cursor');
      return [
        ...webScript('src/scripts/backfill-github-installations.ts'),
        ...(mode === 'dry-run' ? ['--reportRoles=true'] : []),
        ...pairs(
          ['--limit', limit === undefined ? undefined : assertInteger(limit, '--limit', 1, 500)],
          ['--cursor', cursor === undefined ? undefined : assertPattern(cursor, '--cursor', UUID)]
        ),
      ];
    },
  },
  'notify-auto-routing-pool-users-dry-run': {
    lane: { 'dry-run': 'read' },
    install: 'web',
    description: 'Read-only dry run of the auto-routing pool notification plan.',
    build: (args, _mode, context) => {
      const { flags } = scanArgs(args, { values: ['--cutover-at', '--state-dir'] });
      if (flags.has('--send')) fail('--send is not accepted by this script');
      const cutoverAt = assertIso(required(flags, '--cutover-at'), '--cutover-at');
      if (Date.parse(cutoverAt) <= Date.now()) fail('--cutover-at must be in the future');
      const stateDir = assertPattern(
        required(flags, '--state-dir'),
        '--state-dir',
        /^\/[A-Za-z0-9._\-/]{1,300}$/
      );
      const tempRoot = context.tempRoot;
      if (typeof tempRoot !== 'string' || !tempRoot.startsWith('/')) {
        fail('RUNNER_TEMP is missing');
      }
      const resolvedRoot = resolve(tempRoot);
      const resolvedStateDir = resolve(stateDir);
      if (!resolvedStateDir.startsWith(`${resolvedRoot}${sep}`)) {
        fail('--state-dir must be an absolute path under RUNNER_TEMP');
      }
      return [
        ...webScript('src/scripts/notify-auto-routing-pool-users.ts'),
        '--cutover-at',
        cutoverAt,
        '--state-dir',
        resolvedStateDir,
      ];
    },
  },
  'backfill-compute-spend-alerts': {
    lane: { apply: 'write' },
    install: 'web',
    description: 'Apply the compute spend alert backfill (optionally after one scope).',
    build: args => {
      const { positional } = scanArgs(args, { positionals: 1 });
      const afterScope = positional[0];
      return [
        ...webScript('src/scripts/backfill-compute-spend-alerts.ts'),
        ...(afterScope === undefined ? [] : [assertPattern(afterScope, 'afterScope', SAFE_SLUG)]),
      ];
    },
  },
  'backfill-free-trial-end-at': {
    lane: { apply: 'write' },
    install: 'web',
    description: 'Apply the free_trial_end_at backfill.',
    build: args => [...webRun('db', 'backfill-free-trial-end-at'), ...noArgs(args)],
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
      if (mode === 'dry-run') {
        if (flags.has('--execute') || flags.has('--yes')) fail('dry-run does not accept --execute');
      } else if (!flags.has('--execute') || !flags.has('--yes')) {
        fail('apply requires --execute --yes');
      }
      const createdBefore = flags.get('--created-before');
      const batchSize = flags.get('--batch-size');
      return [
        ...webScript('src/scripts/d2026-11-25_revoke-device-sessions-for-secret-rotation.ts'),
        ...(mode === 'apply' ? ['--execute', '--yes'] : []),
        ...pairs(
          [
            '--created-before',
            createdBefore === undefined ? undefined : assertIso(createdBefore, '--created-before'),
          ],
          [
            '--batch-size',
            batchSize === undefined
              ? undefined
              : assertInteger(batchSize, '--batch-size', 1, 10_000),
          ]
        ),
      ];
    },
  },
  'remove-discord-integration-row': {
    lane: { 'dry-run': 'read', apply: 'write' },
    install: 'web',
    description: 'Remove one Discord integration row (dry-run unless --execute).',
    build: (args, mode) => {
      const { flags } = scanArgs(args, { booleans: ['--execute'], values: ['--integration-id'] });
      const integrationId = assertPattern(
        required(flags, '--integration-id'),
        '--integration-id',
        UUID
      );
      if (mode === 'dry-run' && flags.has('--execute')) fail('dry-run does not accept --execute');
      if (mode === 'apply' && !flags.has('--execute')) fail('apply requires --execute');
      return [
        ...webScript('src/scripts/d2026-11-22_remove-discord-integration-row.ts'),
        `--integration-id=${integrationId}`,
        ...(mode === 'apply' ? ['--execute'] : []),
      ];
    },
  },
};

/** The install scope for one script: only the workspaces its command can import. */
export function installFilters(scriptId) {
  const script = SCRIPTS[scriptId];
  if (script === undefined) fail(`unknown script_id ${scriptId}`);
  return script.install === 'db'
    ? ['--filter', '@kilocode/db...', '--filter', 'kilocode-monorepo']
    : ['--filter', 'web...', '--filter', 'kilocode-monorepo'];
}

/** Builds the full `pnpm` argv for one validated invocation. */
export function buildCommand(scriptId, mode, args, context = {}) {
  const script = SCRIPTS[scriptId];
  if (script === undefined) fail(`unknown script_id ${scriptId}`);
  if (!Object.hasOwn(script.lane, mode)) {
    fail(`${scriptId} does not allow mode ${mode}`);
  }
  return script.build(args, mode, context);
}

/** The lane a mode runs in; a job that disagrees with this must not start. */
export function laneForMode(mode) {
  if (mode === 'dry-run') return 'read';
  if (mode === 'apply') return 'write';
  fail(`unknown mode ${mode}`);
}
