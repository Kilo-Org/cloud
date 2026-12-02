import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { jsoncToJson } from '../jsonc.mjs';

const receivers = new Map([
  [
    'services/ai-attribution',
    {
      selectors: ['AI_ATTRIBUTION_ADMIN_CREDENTIAL_ACCEPT'],
      origin: 'https://ai-attribution.kiloapps.io',
    },
  ],
  ['services/auto-routing', { selectors: ['INTERNAL_CREDENTIAL_ACCEPT'] }],
  [
    'services/auto-routing-benchmark',
    {
      selectors: [
        'ADMIN_CREDENTIAL_ACCEPT',
        'CASE_ADMIT_CREDENTIAL_ACCEPT',
        'CLIENT_EVAL_CREDENTIAL_ACCEPT',
      ],
    },
  ],
  [
    'services/cloud-agent-next',
    {
      selectors: ['INTERNAL_CREDENTIAL_ACCEPT', 'INTERNAL_ROUTES_CREDENTIAL_ACCEPT'],
      origin: 'https://cloud-agent-next.kilosessions.ai',
    },
  ],
  ['services/code-review-infra', { selectors: ['BACKEND_CREDENTIAL_ACCEPT'] }],
  ['services/kilo-chat', { selectors: ['INTERNAL_POST_AS_USER_CREDENTIAL_ACCEPT'] }],
  ['services/notifications', { selectors: ['LOW_BALANCE_DISPATCH_CREDENTIAL_ACCEPT'] }],
  ['services/o11y', { selectors: ['ADMIN_CREDENTIAL_ACCEPT', 'API_METRICS_CREDENTIAL_ACCEPT'] }],
  [
    'services/security-auto-analysis',
    {
      selectors: ['INTERNAL_CREDENTIAL_ACCEPT'],
      origin: 'https://security-auto-analysis.kilosessions.ai',
    },
  ],
  ['services/session-ingest', { selectors: ['SESSION_ACCESS_INVALIDATE_CREDENTIAL_ACCEPT'] }],
  [
    'services/session-sync',
    { selectors: ['INTERNAL_CREDENTIAL_ACCEPT'], origin: 'https://session-sync.kiloapps.io' },
  ],
  // services/user-data-export is manually released and excluded by deploy-workers.yml.
  ['services/webhook-agent-ingest', { selectors: ['EXECUTION_CALLBACK_CREDENTIAL_ACCEPT'] }],
]);

function selection({ retained, cohort }) {
  if (!Array.isArray(retained) || !Array.isArray(cohort) || cohort.length > 5) {
    throw new Error('Receiver rollout requires an explicit cohort of at most five Workers');
  }
  const active = new Set();
  for (const member of [...retained, ...cohort]) {
    if (!receivers.has(member) || active.has(member)) {
      throw new Error('Unknown or duplicate Worker in the receiver rollout');
    }
    active.add(member);
  }
  return active;
}

export function prepareWorkerReceivers(worker, environment, rollout, root = '.') {
  if (environment !== 'production') return;
  const active = selection(rollout);
  const directory = realpathSync(resolve(root, worker));
  const member = relative(realpathSync(root), directory);
  const receiver = receivers.get(member);
  if (receiver === undefined) return;

  const paths = [join(directory, 'wrangler.jsonc')];
  const generated = join(directory, 'wrangler.runtime-generated.json');
  if (existsSync(generated)) paths.push(generated);
  for (const path of paths) {
    const config = JSON.parse(jsoncToJson(readFileSync(path, 'utf8')));
    for (const selector of receiver.selectors) {
      const configured = config.vars?.[selector];
      if (configured !== undefined && configured !== 'legacy-only') {
        throw new Error(
          `Configure ${member} ${selector} only through the production receiver cohort`
        );
      }
    }
    if (active.has(member)) {
      const vars = (config.vars ??= {});
      for (const selector of receiver.selectors) vars[selector] = 'legacy-and-sts';
      vars.STS_ENVIRONMENT = 'production';
      if (receiver.origin) vars.STS_RESOURCE_ORIGIN = receiver.origin;
      writeFileSync(path, `${JSON.stringify(config, null, 2)}\n`);
    }
  }
}

const rolloutPath = 'scripts/ci/worker-receiver-cohort.json';

function* changedReceivers(base, rollout) {
  const git = (...args) => execFileSync('git', args, { encoding: 'utf8' });
  const active = selection(rollout);
  const noRelease = base === git('hash-object', '-t', 'tree', '/dev/null').trim();
  const atRevision = revision => selection(JSON.parse(git('show', `${revision}:${rolloutPath}`)));
  const previous =
    !noRelease && git('ls-tree', '--name-only', base, '--', rolloutPath)
      ? atRevision(base)
      : new Set();
  for (const member of rollout.retained) {
    if (!previous.has(member)) {
      throw new Error(`Retained Worker was not in the last complete production rollout: ${member}`);
    }
  }

  // A failed release can still have deployed an individual Worker. Only the
  // complete baseline authorizes retention, but every newer main roster can
  // leave a receiver active. Ignore side-branch commits that were not on main.
  const possiblyApplied = new Set(previous);
  const revisions = git(
    'log',
    '--first-parent',
    '--diff-merges=first-parent',
    '--no-renames',
    '--diff-filter=AM',
    '--no-patch',
    '--format=%H',
    noRelease ? 'HEAD' : `${base}..HEAD`,
    '--',
    rolloutPath
  ).trim();
  if (revisions) {
    for (const revision of revisions.split('\n')) {
      for (const member of atRevision(revision)) possiblyApplied.add(member);
    }
  }

  const added = active.difference(previous);
  const removed = possiblyApplied.difference(active);
  for (const member of removed) {
    if (added.size > 0 && !previous.has(member)) {
      throw new Error(
        `Possible partial receiver rollout for ${member}; complete a cleanup-only production release before adding Workers`
      );
    }
  }
  yield* added;
  yield* removed;
}

if (import.meta.main) {
  const [, , worker, target] = process.argv;
  const rollout = JSON.parse(readFileSync(rolloutPath, 'utf8'));
  if (worker === '--changed') {
    for (const member of changedReceivers(target, rollout)) console.log(member);
  } else {
    prepareWorkerReceivers(worker, target, rollout);
  }
}
