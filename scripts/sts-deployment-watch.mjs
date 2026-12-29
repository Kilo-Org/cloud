// Monitor of the STS Worker outside STS (services/sts README, Cloudflare deploy tokens, setup
// step 7). STS's own window check cannot report a change to the STS Worker of its environment, so
// this job, run by GitHub on a schedule, lists the Cloudflare deployments of `sts` and
// `sts-staging` and reports each one that no STS deploy job of this repository made.
//
// `watch` reads Cloudflare with a token that holds Workers Scripts Read, Workers Routes Read,
// Workers Custom Domains Read, Zone DNS Read and Zone Firewall Services Read, and GitHub with the
// job's own token (actions: read). The window opens at the start of the newest automatic (attempt
// 1) scheduled success less five minutes, and the run skips the deployments the newest successful
// check logged as handled: reported or acknowledged. A quiet run therefore carries its receipts
// forward, while a deployment that check did not list is still inside the overlap and reported. A
// run that cannot check fails, and `health` pages once for that outage. `health` uses only the
// job's GitHub token: it pages when the watch has had no automatic scheduled success for 45
// minutes, once per episode, tied to the scheduled success id it observed.

import { Buffer } from 'node:buffer';
import { appendFileSync, readFileSync } from 'node:fs';

const cloudflareCatalog = JSON.parse(
  readFileSync(
    new URL('../services/sts/src/policy/cloudflare-catalog.json', import.meta.url),
    'utf8'
  )
);
const catalogString = (record, key, label) => {
  const value = record?.[key];
  if (typeof value !== 'string' || value.length === 0) {
    throw new Error(`cloudflare-catalog.json has no ${label}`);
  }
  return value;
};
const stsReservedEntry = Object.entries(cloudflareCatalog.reservedScriptTags ?? {}).find(
  ([, entry]) => entry?.ownerWorkload === 'ci-deploy-sts'
);
if (stsReservedEntry === undefined) {
  throw new Error('cloudflare-catalog.json has no reserved script tag for ci-deploy-sts');
}

export const CLOUDFLARE_ACCOUNT_ID = 'e115e769bcdd4c3d66af59d3332cb394';

/** The STS Worker script of each environment, as named in services/sts/wrangler.jsonc. */
export const STS_SCRIPTS = { production: 'sts', staging: 'sts-staging' };

/**
 * Same-account integrity surface outside STS (watchdog v2). STS reaches `sts.kilo-sts.dev` by a
 * Worker Custom Domain on its dedicated `kilo-sts.dev` zone, so no Workers route may intercept
 * that hostname: routes run before Custom Domains. The zone id and the pinned script `tag` (the
 * tag `ci-deploy-sts` may write, services/sts/src/policy/... scriptTags) are overridable by env:
 * `STS_WATCH_ZONE_ID` and `STS_WATCH_EXPECTED_SCRIPT_TAG`. A recreated STS script answers with a
 * new tag. The route, Custom Domain, DNS, WAF and script-tag checks always run unconditionally.
 */
export const STS_HOSTNAME = 'sts.kilo-sts.dev';
export const KILO_STS_ZONE_ID = catalogString(
  cloudflareCatalog.productionZones,
  'kilo-sts.dev',
  'kilo-sts.dev production zone'
);
const RETIRED_SHARED_ZONE_ID = catalogString(
  cloudflareCatalog.productionZones,
  'kiloapps.io',
  'kiloapps.io production zone'
);
const DEDICATED_ZONE_APEX = 'kilo-sts.dev';
const ALLOWED_APEX_CAA_CONTENTS = new Set(['0 issue "letsencrypt.org"', '0 issue "pki.goog"']);
const SLACK_SECTION_MAX_CHARS = 2900;
export const PINNED_STS_SCRIPT_TAG = stsReservedEntry[0];
/**
 * Minted production STS deploy tokens are named `sts-production-<workload>-<runId>-<slot>`,
 * bound to a compiled production `cloudflare-deploy` policy's exact TTL, permission groups, zones,
 * and script tags. `sts-staging` is retired and never exempted.
 */
const STS_PRODUCTION_TOKEN_NAME =
  /^sts-production-([a-z0-9][a-z0-9_-]*)-([0-9]{1,20})-([0-9]{1,10})$/;
const DEFAULT_CLOUDFLARE_DEPLOY_TTL_SECONDS = 3600;
const DEPLOY_TOKEN_EXPIRY_TOLERANCE_MS = 2 * 60_000;
const WORKERS_SCRIPTS_WRITE_GROUP_ID = catalogString(
  cloudflareCatalog.permissionGroups?.workersScriptsWrite,
  'id',
  'workersScriptsWrite permission group id'
);
const INDIVIDUAL_WORKERS_EDITOR_GROUP_ID = catalogString(
  cloudflareCatalog.perWorkerScriptsGroup,
  'id',
  'perWorkerScriptsGroup id'
);

function buildEffectiveGrantScope(grant, hasScriptTags, scriptName = null) {
  const byScript = grant.permissionGroupsByScript;
  const narrowedGroupIds =
    scriptName !== null && byScript && Object.hasOwn(byScript, scriptName)
      ? new Set(byScript[scriptName])
      : null;
  const effectiveGroups = (grant.permissionGroups ?? []).filter(
    group => narrowedGroupIds === null || narrowedGroupIds.has(group.id)
  );
  const accountGroupIds = new Set(
    effectiveGroups
      .filter(
        group =>
          group.scope === 'account' &&
          (!hasScriptTags || group.id !== WORKERS_SCRIPTS_WRITE_GROUP_ID)
      )
      .map(group => group.id)
  );
  const zoneGroupIds = new Set(
    effectiveGroups.filter(group => group.scope === 'zone').map(group => group.id)
  );
  const zonesByScript = grant.zonesByScript;
  const zones =
    zoneGroupIds.size === 0
      ? new Set()
      : scriptName !== null && zonesByScript && Object.hasOwn(zonesByScript, scriptName)
        ? new Set(zonesByScript[scriptName])
        : new Set(grant.zones ?? []);
  return { accountGroupIds, zoneGroupIds, zones };
}

export function buildProductionDeployWorkloadGrants(compiled) {
  const grants = new Map();
  for (const policy of Object.values(compiled)) {
    if (!Array.isArray(policy?.environments) || !policy.environments.includes('production')) {
      continue;
    }
    const grant = Array.isArray(policy?.dynamic)
      ? policy.dynamic.find(entry => entry?.grant === 'cloudflare-deploy')
      : null;
    if (!grant) continue;
    const ttlSeconds =
      grant.ttlSeconds === undefined ? DEFAULT_CLOUDFLARE_DEPLOY_TTL_SECONDS : grant.ttlSeconds;
    if (
      typeof ttlSeconds !== 'number' ||
      !Number.isFinite(ttlSeconds) ||
      ttlSeconds <= 0 ||
      ttlSeconds > DEFAULT_CLOUDFLARE_DEPLOY_TTL_SECONDS
    ) {
      throw new Error(`Invalid cloudflare-deploy ttlSeconds for workload ${policy.workload}`);
    }
    const hasScriptTags = Boolean(grant.scriptTags && Object.keys(grant.scriptTags).length > 0);
    const workerGroup = grant.permissionGroups?.find(group => group.scope === 'worker');
    const baseScope = buildEffectiveGrantScope(grant, hasScriptTags);
    const scopeByScriptTag = new Map();
    for (const [scriptName, tag] of Object.entries(grant.scriptTags ?? {})) {
      scopeByScriptTag.set(tag, buildEffectiveGrantScope(grant, hasScriptTags, scriptName));
    }
    grants.set(policy.workload, {
      ttlSeconds,
      accountGroupIds: baseScope.accountGroupIds,
      zoneGroupIds: baseScope.zoneGroupIds,
      zones: baseScope.zones,
      scriptTags: new Set(Object.values(grant.scriptTags ?? {})),
      workerGroupId: workerGroup ? workerGroup.id : INDIVIDUAL_WORKERS_EDITOR_GROUP_ID,
      requireAllScripts: workerGroup !== undefined,
      scopeByScriptTag,
      hasScriptTags,
      allowAllScripts: grant.allowAllScripts === true,
    });
  }
  return grants;
}

function loadProductionDeployWorkloadGrants() {
  const compiled = JSON.parse(
    readFileSync(
      new URL('../services/sts/src/policy/compiled.generated.json', import.meta.url),
      'utf8'
    )
  );
  return buildProductionDeployWorkloadGrants(compiled);
}

export const STS_DEPLOY_WORKLOAD_GRANTS = loadProductionDeployWorkloadGrants();

/**
 * Whether an active account API token matches a real ephemeral production STS deploy token:
 * exact `sts-production-<workload>-<runId>-<slot>` name for a compiled production
 * `cloudflare-deploy` workload, bounded `not_before`/`expires_on` lifetime within that workload's
 * `ttlSeconds` (+2 min tolerance), and Cloudflare `policies` strictly within that workload's grant.
 * Fail closed on any missing, malformed, over-long, or over-privileged field.
 */
export function isEphemeralStsDeployToken(token, now, workloadGrants = STS_DEPLOY_WORKLOAD_GRANTS) {
  if (!token || typeof token.name !== 'string') return false;
  const match = STS_PRODUCTION_TOKEN_NAME.exec(token.name);
  if (!match) return false;
  const grant = workloadGrants.get(match[1]);
  if (!grant) return false;

  const expires = parseTimestampMs(token.expires_on);
  const notBefore = parseTimestampMs(token.not_before);
  if (expires === null || notBefore === null) return false;
  if (!(expires > now)) return false;

  const ttlSeconds = grant.ttlSeconds;
  if (
    typeof ttlSeconds !== 'number' ||
    !Number.isFinite(ttlSeconds) ||
    ttlSeconds <= 0 ||
    ttlSeconds > DEFAULT_CLOUDFLARE_DEPLOY_TTL_SECONDS
  ) {
    return false;
  }
  const maxWindowMs = ttlSeconds * 1000 + DEPLOY_TOKEN_EXPIRY_TOLERANCE_MS;
  if (!Number.isFinite(maxWindowMs) || maxWindowMs <= 0) return false;
  if (expires - notBefore <= 0 || expires - notBefore > maxWindowMs) return false;
  if (expires - now > maxWindowMs) return false;
  if (notBefore > now + DEPLOY_TOKEN_EXPIRY_TOLERANCE_MS) return false;
  if (token.issued_on !== undefined && token.issued_on !== null) {
    const issuedOn = parseTimestampMs(token.issued_on);
    if (issuedOn === null || expires - issuedOn > maxWindowMs) return false;
  }

  if (!Array.isArray(token.policies) || token.policies.length === 0) return false;
  const accountKey = `com.cloudflare.api.account.${CLOUDFLARE_ACCOUNT_ID}`;
  const zonePrefix = 'com.cloudflare.api.account.zone.';
  const scriptPrefix = 'com.cloudflare.edge.worker.script.';

  const selectedScriptTags = new Set();
  const accountGroupIdsSeen = [];
  const zonePoliciesSeen = [];

  for (const policy of token.policies) {
    if (!policy || typeof policy !== 'object' || policy.effect !== 'allow') return false;
    if (!Array.isArray(policy.permission_groups) || policy.permission_groups.length === 0) {
      return false;
    }
    const groupIds = [];
    for (const group of policy.permission_groups) {
      if (!group || typeof group.id !== 'string' || group.id === '') return false;
      groupIds.push(group.id);
    }
    const resources = policy.resources;
    if (!resources || typeof resources !== 'object' || Array.isArray(resources)) return false;
    const resourceEntries = Object.entries(resources);
    if (resourceEntries.length === 0) return false;

    if (resourceEntries.length === 1 && resourceEntries[0][0] === accountKey) {
      const resourceValue = resourceEntries[0][1];
      if (resourceValue === '*') {
        accountGroupIdsSeen.push(...groupIds);
        continue;
      }
      if (
        resourceValue &&
        typeof resourceValue === 'object' &&
        !Array.isArray(resourceValue) &&
        grant.hasScriptTags
      ) {
        const scriptEntries = Object.entries(resourceValue);
        if (scriptEntries.length === 0) return false;
        if (groupIds.length !== 1 || groupIds[0] !== grant.workerGroupId) return false;
        for (const [scriptKey, scriptVal] of scriptEntries) {
          if (!scriptKey.startsWith(scriptPrefix) || scriptVal !== '*') return false;
          const tag = scriptKey.slice(scriptPrefix.length);
          if (!grant.scriptTags.has(tag)) return false;
          selectedScriptTags.add(tag);
        }
        continue;
      }
      return false;
    }

    if (resourceEntries.every(([key, value]) => key.startsWith(zonePrefix) && value === '*')) {
      zonePoliciesSeen.push({
        zones: resourceEntries.map(([key]) => key.slice(zonePrefix.length)),
        groupIds,
      });
      continue;
    }
    return false;
  }

  // Enforce cross-policy script-tag invariants and narrow account/zone scope to the selected
  // script whenever a single script tag is bound.
  let effectiveScope = grant;
  if (grant.hasScriptTags) {
    if (selectedScriptTags.size === 0) return false;
    if (grant.requireAllScripts && selectedScriptTags.size !== grant.scriptTags.size) return false;
    if (!grant.allowAllScripts && selectedScriptTags.size !== 1) return false;
    if (selectedScriptTags.size === 1 && grant.scopeByScriptTag) {
      const [onlyTag] = selectedScriptTags;
      const narrowed = grant.scopeByScriptTag.get(onlyTag);
      if (!narrowed) return false;
      effectiveScope = narrowed;
    }
  }

  if (!accountGroupIdsSeen.every(id => effectiveScope.accountGroupIds.has(id))) return false;
  for (const zonePolicy of zonePoliciesSeen) {
    if (!zonePolicy.zones.every(zoneId => effectiveScope.zones.has(zoneId))) return false;
    if (!zonePolicy.groupIds.every(id => effectiveScope.zoneGroupIds.has(id))) return false;
  }
  return true;
}

/**
 * `sts-staging` is retired, so Cloudflare answers 404 for its deployments: the script is absent and
 * has zero deployments, not unreadable. A recreated `sts-staging` answers 200 and its deployments
 * are reported like any other.
 */
const RETIRED_ENVIRONMENTS = new Set(['staging']);

const PIN_WORKFLOW = '.github/workflows/worker-version-deploy.yml';
const PIN_JOB = 'deploy-sts / Deploy services/sts';
const PIN_DEPLOY_STEP = 'Deploy and verify the pinned version';
const PIN_RECEIPT = /^Record STS deployment ([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/;

/** The workflows that deploy Workers, and the environment each deploys to (null: either). */
export const DEPLOY_WORKFLOWS = {
  '.github/workflows/deploy-production.yml': 'production',
  '.github/workflows/deploy-workers.yml': 'production',
  [PIN_WORKFLOW]: 'production',
};

/** A job deploying STS: `Deploy services/sts`, or the same under a calling job's name. */
const STS_DEPLOY_JOB = /(^|\/ )Deploy services\/sts$/;

/**
 * The normal STS deploy and the authorized production pin path.
 */
export const DEPLOY_OWNER =
  'the `Deploy services/sts` job of `deploy-production.yml` (policy `ci-deploy-sts`), ' +
  'a production `deploy-workers.yml` dispatch, ' +
  'or a production pin from `worker-version-deploy.yml` (policy `ci-deploy-sts`)';

/** The public runbook for each page, and the first action it opens with. */
export const UNEXPECTED_DEPLOY_RUNBOOK =
  'https://github.com/Kilo-Org/cloud/blob/main/services/sts/README.md#unexpected-sts-deployment-runbook';
export const WATCH_STALE_RUNBOOK =
  'https://github.com/Kilo-Org/cloud/blob/main/services/sts/README.md#sts-deployment-watch-stale-runbook';

/**
 * What a deploy job's `wrangler deploy` leaves on the Cloudflare deployment. Cloudflare records no
 * author for an API token, so a `wrangler deploy` with any other token looks the same; only a
 * deployment made another way (the dashboard, a rollback, a secret change) is told apart by this.
 */
export const CI_DEPLOYMENT = { source: 'wrangler', triggeredBy: 'deployment' };

/** Slack between a job's clock and Cloudflare's, on each side of the job's run time. */
export const JOB_MARGIN_BEFORE_MS = 60_000;
export const JOB_MARGIN_AFTER_MS = 120_000;

/** How far before the window a deploy run may have been created and still deploy in it. */
export const RUN_LOOKBACK_MS = 6 * 60 * 60_000;

/** The first run looks back this far; no run looks back further than the maximum. */
export const DEFAULT_WINDOW_MS = 24 * 60 * 60_000;
export const MAX_WINDOW_MS = 7 * 24 * 60 * 60_000;

/**
 * The previous successful scheduled run's start, less this, opens the window: the overlap re-reads
 * what its check may have missed. The ledger, not the window, suppresses a deployment it already
 * handled.
 */
export const WINDOW_OVERLAP_MS = 5 * 60_000;

/** `health` alerts when the last automatic scheduled success started longer ago. */
export const STALE_AFTER_MS = 45 * 60_000;

/** The workflows this script drives, and the job and step names the GitHub jobs API reports. */
const WATCH_WORKFLOW = 'sts-deployment-watch.yml';
const HEALTH_WORKFLOW = 'sts-deployment-watch-health.yml';
export const WATCH_JOB = 'watch';
export const HEALTH_JOB = 'health';
export const HEALTH_NOTIFY_STEP = 'Notify Slack';
export const HEALTH_FALLBACK_STEP = 'Notify Slack of a failed check';
/** A suppressed run still records that the episode is paged, so the next run does not page again. */
export const HEALTH_MARKER_STEP = 'Keep the page outstanding';

/**
 * JSON receipts keep a Cloudflare-supplied id from forging a log line. `reported` and
 * `acknowledged` are handled deployments; `pending` records one deferral, not a handled one.
 */
export const LEDGER_PREFIX = 'sts-watch-ledger: ';
const LEDGER_OUTCOMES = ['reported', 'acknowledged', 'pending'];
const LEDGER_KEY = /^(production|staging|integrity):[0-9A-Za-z._-]{1,128}$/;

/**
 * The health receipt: the scheduled-success id a run observed, and what it decided. It is printed
 * by the script on every run, so the next run can tie its receipt to the same episode even when the
 * matching step was suppressed.
 */
export const HEALTH_RECEIPT_PREFIX = 'sts-health-receipt: ';
const HEALTH_OUTCOMES = ['paged', 'quiet', 'armed'];
const HEALTH_WATERMARK = /^([0-9]{1,20}|unknown)$/;

/** A log larger than this is skipped: a repeated page is cheaper than reading an unbounded file. */
const MAX_LOG_BYTES = 4 * 1024 * 1024;

/** Where GitHub's job-log endpoint redirects: a signed Azure Blob. No other host is followed. */
const LOG_HOSTS = ['github.com', 'githubusercontent.com', 'blob.core.windows.net'];

/**
 * Newest first, unfiltered, and paged to the seven-day floor: after an Actions outage GitHub's
 * filtered run index (`branch=`, `event=`, `status=`) served pages hours stale while the unfiltered
 * one was current, so the history is read here and filtered client-side. GitHub caps a page at 100
 * runs; the page bound keeps a pathological history bounded. Attempt and receipt reads are separate
 * caps: five attempt reads, five receipt rows, three receipts.
 */
const RUNS_PAGE = 'per_page=100';
const RUNS_PER_PAGE = 100;
const MAX_RUN_PAGES = 30;
const isMainRun = run => run.head_branch === 'main';
const isScheduledMainRun = run => run.event === 'schedule' && isMainRun(run);
const SCHEDULE_ATTEMPT_READS = 5;
const HEALTH_RECEIPT_ROWS = 5;
const MAX_RECEIPT_CHECKS = 3;

/** One page of a workflow's unfiltered run history, newest first. */
function runsPageUrl(gh, workflow, page) {
  return `${gh.api}/actions/workflows/${workflow}/runs?${RUNS_PAGE}&page=${page}`;
}

/** A coverage-loss page keyed to its blind interval, so a manual check does not repeat it. */
export const COVERAGE_PREFIX = 'sts-watch-coverage: ';

/**
 * Where this run's window opens. With an automatic scheduled success, its start less the overlap,
 * clamped to the 7-day floor; `clamped` says deployments older than the window may have gone
 * unchecked, and a successful check that started at or after the floor already covered that span.
 * With no automatic success in the inspected history (`exhausted`), or none at all, the default
 * window opens and the blind earlier interval is reported: `clampReason` names why.
 */
export function windowStart(
  now,
  previousSuccessStartedAt,
  { lastCheckStartedAt = null, workflowCreatedAt = null, exhausted = false } = {}
) {
  const floor = now - MAX_WINDOW_MS;
  if (exhausted) {
    // Retained history is searched to the 7-day floor; a workflow younger than the default
    // window has no earlier interval to report.
    if (workflowCreatedAt !== null && workflowCreatedAt > now - DEFAULT_WINDOW_MS)
      return { since: now - DEFAULT_WINDOW_MS, clamped: false, clampReason: null, floor };
    return { since: floor, clamped: true, clampReason: 'exhausted', floor };
  }
  if (previousSuccessStartedAt === null) {
    const blind = workflowCreatedAt !== null && workflowCreatedAt < now - DEFAULT_WINDOW_MS;
    return {
      since: now - DEFAULT_WINDOW_MS,
      clamped: blind,
      clampReason: blind ? 'no-baseline' : null,
      floor,
    };
  }
  const since = previousSuccessStartedAt - WINDOW_OVERLAP_MS;
  if (since >= floor) return { since, clamped: false, clampReason: null, floor };
  const covered = lastCheckStartedAt !== null && lastCheckStartedAt >= floor;
  return { since: floor, clamped: !covered, clampReason: covered ? null : 'old-success', floor };
}

/** Events a deploy run on main starts from; a fork's pull request starts none of them. */
export const DEPLOY_RUN_EVENTS = [
  'push',
  'schedule',
  'workflow_dispatch',
  'workflow_run',
  'workflow_call',
];

/**
 * Runs that may hold a deploy job overlapping the window: runs of this repository on main, from a
 * deploy event, last updated after the window opened. A run on another branch, or from a fork,
 * could otherwise make a span that hides an STS deployment.
 */
export function runsToCheck(runs, since, repository) {
  return runs.filter(
    run =>
      run.head_branch === 'main' &&
      run.head_repository?.full_name === repository &&
      DEPLOY_RUN_EVENTS.includes(run.event) &&
      !(Date.parse(run.updated_at) + JOB_MARGIN_AFTER_MS < since)
  );
}

/** A job that has not started running deploys nothing, whatever its `started_at` says. */
const NOT_RUNNING_JOB_STATUSES = ['queued', 'waiting', 'pending', 'requested'];

/** A finished job that ran its steps; a cancelled, skipped or timed-out one gives no span. */
const RAN_JOB_CONCLUSIONS = ['success', 'failure'];

/**
 * The STS deploy jobs of the given runs: their environment and a time span (ms). The production
 * deploy and a manual `deploy-workers.yml` dispatch both target production. A pin can only
 * account for the exact deployment it recorded; its job name and elapsed time alone do not
 * establish that it changed STS.
 */
export function deployJobSpans(runs, now) {
  const spans = [];
  for (const { run, jobs } of runs) {
    if (!(run.path in DEPLOY_WORKFLOWS)) continue;
    for (const job of jobs) {
      const pinned = run.path === PIN_WORKFLOW;
      if (!job.started_at || NOT_RUNNING_JOB_STATUSES.includes(job.status)) continue;
      let from = Date.parse(job.started_at) - JOB_MARGIN_BEFORE_MS;
      let pin;
      if (pinned) {
        if (
          run.event !== 'workflow_dispatch' ||
          !run.html_url ||
          job.name !== PIN_JOB ||
          job.run_id !== run.id ||
          job.run_attempt !== run.run_attempt
        )
          continue;
        const receipt = job.steps?.find(
          step => step.conclusion === 'success' && PIN_RECEIPT.test(step.name)
        );
        const runUrl = `${run.html_url}/attempts/${run.run_attempt}`;
        if (receipt) {
          pin = { deploymentId: PIN_RECEIPT.exec(receipt.name)[1], runUrl };
        } else {
          const deploy = job.steps?.find(step => step.name === PIN_DEPLOY_STEP);
          if (
            run.status !== 'in_progress' ||
            job.status !== 'in_progress' ||
            !deploy?.started_at ||
            !(deploy.status === 'in_progress' || RAN_JOB_CONCLUSIONS.includes(deploy.conclusion))
          )
            continue;
          from = Date.parse(deploy.started_at) - JOB_MARGIN_BEFORE_MS;
          pin = { pending: true, runUrl };
        }
      } else {
        if (!STS_DEPLOY_JOB.test(job.name)) continue;
        if (job.status === 'completed' && !RAN_JOB_CONCLUSIONS.includes(job.conclusion)) continue;
      }
      spans.push({
        environment: DEPLOY_WORKFLOWS[run.path],
        from,
        to: (job.completed_at ? Date.parse(job.completed_at) : now) + JOB_MARGIN_AFTER_MS,
        url: job.html_url,
        ...pin,
      });
    }
  }
  return spans;
}

/** The ledger key of a deployment, or null when Cloudflare did not give it an id (never dedupe). */
function deploymentKey({ environment, deployment }) {
  return deployment.id === undefined || deployment.id === null
    ? null
    : `${environment}:${deployment.id}`;
}

function inDeploySpan(span, environment, created) {
  return (
    (span.environment === null || span.environment === environment) &&
    created >= span.from &&
    created <= span.to
  );
}

function pinMessageMatches(deployment, runUrl) {
  const message = deployment.annotations?.['workers/message'];
  return typeof message === 'string' && message.startsWith(`${runUrl}: `);
}

/**
 * Each deployment at or after `since` that is neither a normal `wrangler deploy` in an STS deploy
 * span nor the exact deployment recorded by a pin job. Report each seen deployment only once.
 */
export function unexpectedDeployments(deployments, spans, since) {
  const reported = new Set();
  return deployments.filter(item => {
    const { environment, deployment } = item;
    const key = deploymentKey(item);
    if (key !== null) {
      if (reported.has(key)) return false;
      reported.add(key);
    }
    const created = Date.parse(deployment.created_on);
    if (!(created >= since)) return false;
    const byWrangler =
      deployment.source === CI_DEPLOYMENT.source &&
      deployment.annotations?.['workers/triggered_by'] === CI_DEPLOYMENT.triggeredBy;
    return !spans.some(span => {
      if (span.pending || !inDeploySpan(span, environment, created)) return false;
      if (span.deploymentId === undefined) return byWrangler;
      return deployment.id === span.deploymentId && pinMessageMatches(deployment, span.runUrl);
    });
  });
}

/** Cloudflare-supplied text for a Slack mrkdwn field: no markup, no code-span breakout. */
export function escapeMrkdwn(value, maxLength = 120) {
  return String(value ?? 'unknown')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/[`*_~]/g, '')
    .slice(0, maxLength);
}

/** A ledger-safe, stable part of an integrity key, derived from Cloudflare-supplied text. */
function ledgerKeyPart(value) {
  const part = String(value ?? 'unknown')
    .replace(/[^0-9A-Za-z._-]/g, '-')
    .slice(0, 100);
  return part === '' ? 'unknown' : part;
}

/**
 * Whether a Workers route pattern can intercept `hostname`. Patterns are globs (`*`
 * crosses labels and paths) and may carry a scheme (`https://sts.kilo-sts.dev/oauth*`) or a
 * path scope (`sts.kilo-sts.dev/v1/*`): any path on a host glob matching the hostname
 * intercepts it, because a route on that host runs before the Custom Domain. So the scheme
 * is stripped, the pattern is split on its first `/`, and only the host glob is matched
 * (case-insensitively) against the hostname: `sts.kilo-sts.dev/*`, `*.kilo-sts.dev/token*`,
 * `*sts.kilo-sts.dev*` and `*` all match `sts.kilo-sts.dev`, while `other.kilo-sts.dev/*` and
 * `evil-sts.kilo-sts.dev/*` do not.
 */
export function routeInterceptsHostname(pattern, hostname) {
  if (typeof pattern !== 'string' || pattern === '' || typeof hostname !== 'string') return false;
  const stripped = pattern.replace(/^(?:https?|\*):\/\//i, '');
  const slash = stripped.indexOf('/');
  const hostGlob = slash === -1 ? stripped : stripped.slice(0, slash);
  if (hostGlob === '') return false;
  const glob = new RegExp(
    `^${hostGlob
      .toLowerCase()
      .split('*')
      .map(part => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
      .join('.*')}$`
  );
  return glob.test(hostname.toLowerCase());
}

/** Whether a Workers route pattern can intercept the primary STS hostname. */
export function routeInterceptsSts(pattern) {
  return routeInterceptsHostname(pattern, STS_HOSTNAME);
}

/**
 * The same-account integrity findings of one read of the Cloudflare account: a Workers route
 * that can intercept the STS hostname, a Custom Domain that is missing, duplicated or points
 * elsewhere, an STS script tag other than the pinned one, and an active account API token that
 * is neither allowlisted nor an ephemeral STS deploy token. STS never has a Workers route (it
 * is reached by Custom Domain), so every intercepting route is a finding, whatever it points
 * at. An ephemeral STS token carries the `sts-<environment>-` name prefix and an expiry (STS
 * always sets one); a same-named token without an expiry is not one STS handed over.
 * `tokens` is null when the token check is not configured.
 * `zone` is the dedicated-zone read (`{ dnsRecords, wafRules }`): that zone is single-purpose,
 * so a DNS record of any other name, an unproxied record for the hostname, or a WAF custom
 * rule that skips or allows is a finding.
 */
export function integrityFindings({
  routes,
  domains,
  scriptTag,
  expectedTag,
  tokens,
  allowedTokenIds,
  now,
  zone = null,
}) {
  const findings = [];
  const seen = new Set();
  const add = (kind, keyPart, message) => {
    const key = `integrity:${kind}-${ledgerKeyPart(keyPart)}`;
    if (seen.has(key)) return;
    seen.add(key);
    findings.push({ kind, key, message });
  };
  for (const route of routes ?? []) {
    if (!routeInterceptsHostname(route.pattern, STS_HOSTNAME)) continue;
    add(
      'route',
      route.id ?? route.pattern,
      `Workers route ${route.pattern} can intercept ${STS_HOSTNAME} and points to ${route.script ?? 'no Worker'} (route id ${route.id ?? 'unknown'}); routes run before Custom Domains`
    );
  }
  if (zone !== null) {
    let hasRecord = false;
    for (const record of zone.dnsRecords ?? []) {
      // Cloudflare always lists the apex NS and SOA records; they can never be proxied and
      // name the zone, not a stray hostname, so they are not findings. Allowlisted apex CAA
      // records restrict which CAs may issue certificates for the zone; unexpected apex CAA
      // values or any non-apex NS/CAA record still raise a finding.
      const normalizedName = record.name.toLowerCase().replace(/\.$/, '');
      if (
        normalizedName === DEDICATED_ZONE_APEX &&
        (record.type === 'NS' ||
          record.type === 'SOA' ||
          (record.type === 'CAA' &&
            ALLOWED_APEX_CAA_CONTENTS.has(
              String(record.content ?? '')
                .trim()
                .toLowerCase()
            )))
      )
        continue;
      if (
        record.name.toLowerCase() === STS_HOSTNAME &&
        (record.type === 'A' || record.type === 'AAAA' || record.type === 'CNAME')
      )
        hasRecord = true;
      if (record.name.toLowerCase() !== STS_HOSTNAME)
        add(
          'dns-record',
          `${STS_HOSTNAME}-${record.id ?? record.name}`,
          `DNS record ${record.name} (id ${record.id ?? 'unknown'}) exists in the dedicated STS zone of ${STS_HOSTNAME}; only that hostname may`
        );
      else if (record.type !== 'A' && record.type !== 'AAAA' && record.type !== 'CNAME')
        add(
          'dns-record',
          `${STS_HOSTNAME}-${record.id ?? record.name}`,
          `DNS record ${STS_HOSTNAME} (id ${record.id ?? 'unknown'}) in the dedicated STS zone has unexpected type ${record.type ?? 'unknown'}; only A, AAAA or CNAME may`
        );
      else if (record.proxied !== true)
        add(
          'dns-unproxied',
          `${STS_HOSTNAME}-${record.id ?? record.name}`,
          `DNS record ${STS_HOSTNAME} (id ${record.id ?? 'unknown'}) in the dedicated STS zone is not proxied; traffic can bypass Cloudflare`
        );
    }
    if (!hasRecord)
      add(
        'dns-missing',
        STS_HOSTNAME,
        `No A, AAAA or CNAME DNS record for ${STS_HOSTNAME} exists in the dedicated STS zone; ${STS_HOSTNAME} does not resolve in that zone`
      );
    for (const rule of zone.wafRules ?? []) {
      if (rule.enabled === false || rule.disabled === true) continue;
      if (rule.action !== 'skip' && rule.action !== 'allow') continue;
      add(
        'waf-rule',
        `${STS_HOSTNAME}-${rule.id ?? rule.action}`,
        `WAF custom rule (id ${rule.id ?? 'unknown'}) in the dedicated STS zone of ${STS_HOSTNAME} has action ${rule.action}; skip and allow can exempt traffic from the firewall`
      );
    }
  }
  const targetDomains = domains ? domains.filter(domain => domain.hostname === STS_HOSTNAME) : null;
  if (targetDomains !== null && targetDomains.length === 0) {
    add(
      'custom-domain-missing',
      STS_HOSTNAME,
      `Worker Custom Domain ${STS_HOSTNAME} is missing; ${STS_HOSTNAME} does not resolve to the sts Worker`
    );
  } else if (targetDomains !== null) {
    if (targetDomains.length > 1)
      add(
        'custom-domain-duplicate',
        targetDomains.map(domain => domain.id).join('-'),
        `${targetDomains.length} Worker Custom Domains claim ${STS_HOSTNAME} (${targetDomains.map(domain => domain.service).join(', ')}); exactly one, to sts, may`
      );
    for (const domain of targetDomains)
      if (domain.service !== STS_SCRIPTS.production)
        add(
          'custom-domain',
          domain.id ?? domain.service,
          `Worker Custom Domain ${STS_HOSTNAME} points to ${domain.service} (id ${domain.id ?? 'unknown'}), not sts`
        );
  }
  if (scriptTag !== expectedTag)
    add(
      'script-tag',
      scriptTag ?? 'missing',
      `sts script tag is ${scriptTag ?? 'missing'} != ${expectedTag} (deleted and recreated)`
    );
  if (tokens !== null) {
    const allowed = new Set(allowedTokenIds ?? []);
    for (const token of tokens) {
      if (typeof token.status === 'string' && token.status !== 'active') continue;
      const expires = parseTimestampMs(token.expires_on);
      if (expires !== null && expires <= now) continue;
      if (allowed.has(token.id)) continue;
      if (isEphemeralStsDeployToken(token, now)) continue;
      add(
        'token',
        token.id,
        `active account API token ${token.name} (id ${token.id}) is not allowlisted and is not an ephemeral STS deploy token`
      );
    }
  }
  return findings;
}

/** The Slack message for the unexpected deployments, and for a clamped window. */
export function slackPayload({ found, clamped, clampReason, since, integrity = [] }, runUrl) {
  const lines = found.map(({ script, deployment }) => {
    const by = deployment.annotations?.['workers/triggered_by'];
    return `• ${script} deployment ${escapeMrkdwn(deployment.id)} at ${escapeMrkdwn(deployment.created_on)}, source ${escapeMrkdwn(deployment.source)}, triggered by ${escapeMrkdwn(by)}`;
  });
  for (const finding of integrity) lines.push(`• ${escapeMrkdwn(finding.message, 300)}`);
  if (clamped) {
    const why =
      clampReason === 'exhausted'
        ? 'No automatic scheduled success was found in the inspected history (20 runs, 5 attempts)'
        : clampReason === 'no-baseline'
          ? 'No earlier successful scheduled run exists to open the window from'
          : 'The previous successful scheduled run is older than 7 days';
    lines.push(
      `• ${why}: deployments before ${new Date(since).toISOString()} were not checked. Compare them by hand in the dashboard (<${WATCH_STALE_RUNBOOK}|coverage-loss runbook>).`
    );
  }
  const text =
    found.length > 0
      ? `bot: STS Worker deployment that no STS deploy job made (${found.length}). Check it now: a replaced STS Worker can read every bundle and the Cloudflare minting token.`
      : integrity.length > 0
        ? `bot: STS same-account integrity check found tampering (${integrity.length}). Check it now: a route, Custom Domain, script tag or account token outside STS can replace or intercept the STS Worker.`
        : 'bot: STS deployment watch could not check its whole window.';
  const nextStep =
    found.length > 0
      ? `First action: compare the deployed Worker version and timestamp with the canonical deploy job — ${DEPLOY_OWNER}; contact the STS incident owner immediately if they do not match. Containment is the incident owner's decision. Runbook: <${UNEXPECTED_DEPLOY_RUNBOOK}|unexpected STS deployment>`
      : integrity.length > 0
        ? `First action: compare each finding with the Cloudflare dashboard (Workers routes and Custom Domains of the kiloapps.io zone, the sts script tag, and account API tokens) and contact the STS incident owner immediately if it does not match. Containment is the incident owner's decision. Runbook: <${UNEXPECTED_DEPLOY_RUNBOOK}|unexpected STS deployment>`
        : `First action: compare the \`sts\` and \`sts-staging\` deployments before ${new Date(since).toISOString()} in the Cloudflare dashboard with the \`Deploy services/sts\` jobs of that window. Only ${DEPLOY_OWNER} may deploy STS. Runbook: <${WATCH_STALE_RUNBOOK}|watch coverage loss>`;
  const bodyBlocks = [];
  let current = text;
  for (const line of lines) {
    const candidate = `${current}\n${line}`;
    if (candidate.length > SLACK_SECTION_MAX_CHARS && current.length > 0) {
      bodyBlocks.push({ type: 'section', text: { type: 'mrkdwn', text: current } });
      current = line;
    } else {
      current = candidate;
    }
  }
  bodyBlocks.push({ type: 'section', text: { type: 'mrkdwn', text: current } });
  return {
    text,
    blocks: [
      { type: 'header', text: { type: 'plain_text', text: 'STS deployment watch' } },
      ...bodyBlocks,
      { type: 'section', text: { type: 'mrkdwn', text: nextStep } },
      { type: 'section', text: { type: 'mrkdwn', text: `<${runUrl}|Watch run>` } },
    ],
  };
}

/** The Slack message for a stale watch or a failed health check, with its first action. */
export function healthPayload({ reason, workflowUrl }, runUrl) {
  const text =
    reason === 'stale'
      ? `bot: STS deployment watch has had no automatic scheduled success on main for 45 minutes, or cannot identify one in its inspected history; STS deployments may be unchecked: ${workflowUrl}\nFirst action: open the newest failed watch run and inspect its error. Hand a missing or expired watch token to the STS owner. Confirm that the next automatic scheduled run succeeds. Runbook: ${WATCH_STALE_RUNBOOK}`
      : `bot: STS deployment watch health check failed, so it cannot tell whether STS deployments are checked: ${runUrl}\nFirst action: open this run, fix its error, and re-run it. Runbook: ${WATCH_STALE_RUNBOOK}`;
  return { text };
}

/** Whether the watch is stale: no successful scheduled run on main within `STALE_AFTER_MS`. */
export function isStale(now, lastSuccessStartedAt, workflowCreatedAt) {
  if (lastSuccessStartedAt !== null) return now - lastSuccessStartedAt > STALE_AFTER_MS;
  return now - workflowCreatedAt > STALE_AFTER_MS;
}

/** The receipt line a health run prints; the next run reads it back from the job log. */
export function healthReceiptLine({ watermark, outcome, verified }) {
  return `${HEALTH_RECEIPT_PREFIX}${JSON.stringify({ watermark, outcome, verified })}`;
}

const HEALTH_RECEIPT_LINE =
  /^\uFEFF?\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3,9}Z sts-health-receipt: (\{.*\})$/;

/** The last health receipt in a job log, or null when there is none or it is not the exact shape. */
export function healthReceipt(text) {
  const lines = text.split('\n');
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const match = HEALTH_RECEIPT_LINE.exec(lines[index].replace(/\r$/, ''));
    if (!match) continue;
    let entry;
    try {
      entry = JSON.parse(match[1]);
    } catch {
      continue;
    }
    if (entry === null || typeof entry !== 'object') continue;
    if (Object.keys(entry).length !== 3) continue;
    if (typeof entry.watermark !== 'string' || !HEALTH_WATERMARK.test(entry.watermark)) continue;
    if (!HEALTH_OUTCOMES.includes(entry.outcome)) continue;
    if (typeof entry.verified !== 'boolean') continue;
    return entry;
  }
  return null;
}

function requireEnv(env, names) {
  for (const name of names) if (!env[name]) throw new Error(`${name} is not set`);
}

/** A 404 the caller allowed, kept distinct from a JSON body of `null`. */
const NOT_FOUND = Symbol('not-found');

async function getJson(fetchImpl, url, headers, { allowNotFound = false } = {}) {
  const response = await fetchImpl(url, {
    headers,
    redirect: 'error',
    signal: AbortSignal.timeout(20_000),
  });
  if (allowNotFound && response.status === 404) return NOT_FOUND;
  if (!response.ok) throw new Error(`GET ${new URL(url).pathname} answered ${response.status}`);
  return response.json();
}

function github(env) {
  return {
    api: `${env.GITHUB_API_URL ?? 'https://api.github.com'}/repos/${env.GITHUB_REPOSITORY}`,
    headers: { authorization: `Bearer ${env.GITHUB_TOKEN}`, accept: 'application/vnd.github+json' },
  };
}

/** Deploy-span inventory reads the run's historical jobs, as the deploy workflows ran them. */
function runJobsUrl(gh, runId) {
  return `${gh.api}/actions/runs/${runId}/jobs?filter=all&per_page=100`;
}

/** Receipts read one exact attempt: no run-level listing can mix in another attempt's result. */
function jobsUrlFor(gh, runId, attempt) {
  return `${gh.api}/actions/runs/${runId}/attempts/${attempt}/jobs?per_page=100`;
}

/** Only follow a canonical attempt reference, never a URL supplied by Cloudflare. */
async function pinnedAttempts(fetchImpl, gh, env, deployments, since) {
  const prefix = `${env.GITHUB_SERVER_URL ?? 'https://github.com'}/${env.GITHUB_REPOSITORY}/actions/runs/`;
  const seen = new Set();
  const attempts = [];
  for (const { environment, deployment } of deployments) {
    if (environment !== 'production' || !(Date.parse(deployment.created_on) >= since)) continue;
    const message = deployment.annotations?.['workers/message'];
    if (typeof message !== 'string' || !message.startsWith(prefix)) continue;
    const ref = /^([1-9]\d*)\/attempts\/([1-9]\d*): /.exec(message.slice(prefix.length));
    if (!ref || seen.has(ref[0])) continue;
    seen.add(ref[0]);
    const [, id, attempt] = ref;
    const run = await attemptOf(fetchImpl, gh, id, attempt, { allowNotFound: true });
    if (
      run === NOT_FOUND ||
      run?.path !== PIN_WORKFLOW ||
      run.event !== 'workflow_dispatch' ||
      String(run.id) !== id ||
      String(run.run_attempt) !== attempt ||
      run.html_url !== `${prefix}${id}` ||
      runsToCheck([run], since, env.GITHUB_REPOSITORY).length === 0
    )
      continue;
    const body = await getJson(fetchImpl, jobsUrlFor(gh, id, attempt), gh.headers);
    attempts.push({ run, jobs: body.jobs ?? [] });
  }
  return attempts;
}

/** One job of one attempt, or null. */
async function jobOf(fetchImpl, gh, jobsUrl, jobName) {
  const body = await getJson(fetchImpl, jobsUrl, gh.headers);
  return (body.jobs ?? []).find(item => item.name === jobName) ?? null;
}

async function attemptOf(fetchImpl, gh, runId, attempt, options) {
  return getJson(
    fetchImpl,
    `${gh.api}/actions/runs/${runId}/attempts/${attempt}`,
    gh.headers,
    options
  );
}

/**
 * The newest scheduled run whose automatic attempt 1 concluded success. Rerun rows are not
 * trusted for the scheduled lane, so their attempt 1 is read (bounded); a failure there is not a
 * baseline, even when a later rerun succeeded. The unfiltered history is paged until a success is
 * found, the history ends, or the page bound is reached; a page is never cut short by a timestamp,
 * because the listing is ordered by creation and a queued run can start after one created later.
 * `exhausted` says no automatic success was found (the scan may have stopped at the bound), and
 * `none` says the whole history was read and holds no scheduled run at all.
 */
export async function scheduledWatermark(fetchImpl, gh) {
  let scheduled = 0;
  let complete = false;
  let reads = 0;
  for (let page = 1; page <= MAX_RUN_PAGES; page += 1) {
    const body = await getJson(fetchImpl, runsPageUrl(gh, WATCH_WORKFLOW, page), gh.headers);
    const pageRows = body.workflow_runs ?? [];
    for (const pageRow of pageRows) {
      if (!isScheduledMainRun(pageRow)) continue;
      scheduled += 1;
      let automatic;
      if ((pageRow.run_attempt ?? 1) === 1) {
        // Only a finished first attempt can supply the baseline; an in-progress one cannot.
        if (pageRow.status !== 'completed' || pageRow.conclusion !== 'success') continue;
        automatic = { conclusion: pageRow.conclusion, run_started_at: pageRow.run_started_at };
      } else {
        // A rerun row, even in progress, keeps its completed attempt 1 as the scheduled record.
        if (reads >= SCHEDULE_ATTEMPT_READS) return { exhausted: true, rows: scheduled };
        reads += 1;
        try {
          automatic = await attemptOf(fetchImpl, gh, pageRow.id, 1);
        } catch {
          // An unreadable attempt 1 is an unknown watermark, never an older row's success.
          return { exhausted: true, rows: scheduled };
        }
      }
      if (automatic?.conclusion === 'success')
        return { id: String(pageRow.id), startedAt: automatic.run_started_at, rows: scheduled };
    }
    if (pageRows.length < RUNS_PER_PAGE) {
      complete = true;
      break;
    }
  }
  if (!scheduled && complete) return { none: true };
  return { exhausted: true, rows: scheduled };
}

/**
 * A job log as text, or null: a redirect outside GitHub's log hosts (the target is a signed Blob,
 * which needs no credentials), a log over the size bound, or a failed read.
 */
async function getLogText(fetchImpl, gh, url) {
  const signal = AbortSignal.timeout(20_000);
  const first = await fetchImpl(url, { headers: gh.headers, redirect: 'manual', signal });
  let response = first;
  if (first.status >= 300 && first.status < 400) {
    const location = first.headers?.get?.('location');
    if (!location) return null;
    let target;
    try {
      target = new URL(location);
    } catch {
      return null;
    }
    if (target.protocol !== 'https:') return null;
    if (!LOG_HOSTS.some(host => target.hostname === host || target.hostname.endsWith(`.${host}`)))
      return null;
    // The Blob URL carries its own signature; send it no credentials.
    response = await fetchImpl(target.href, { redirect: 'error', signal });
  }
  if (!response.ok) return null;
  const length = Number(response.headers?.get?.('content-length'));
  if (Number.isFinite(length) && length > MAX_LOG_BYTES) return null;
  return readBounded(response, MAX_LOG_BYTES);
}

/** The body, or null once it grows past `limit`: the header can be absent or wrong. */
async function readBounded(response, limit) {
  const reader = response.body?.getReader?.();
  if (!reader) {
    const text = await response.text();
    return Buffer.byteLength(text) > limit ? null : text;
  }
  const chunks = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > limit) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks).toString('utf8');
}

/**
 * A watch ledger line the script itself wrote: the runner's timestamp, the marker, and exactly the
 * two JSON fields. Arbitrary log text cannot match it, and JSON keeps a deployment id from ending
 * the line.
 */
const LEDGER_LINE =
  /^\uFEFF?\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3,9}Z sts-watch-ledger: (\{.*\})$/;

/** A ledger entry, or null when it is not the exact shape the script writes. */
function ledgerEntry(line) {
  const match = LEDGER_LINE.exec(line);
  if (!match) return null;
  let entry;
  try {
    entry = JSON.parse(match[1]);
  } catch {
    return null;
  }
  if (entry === null || typeof entry !== 'object') return null;
  if (Object.keys(entry).length !== 2) return null;
  if (typeof entry.key !== 'string' || !LEDGER_KEY.test(entry.key)) return null;
  if (!LEDGER_OUTCOMES.includes(entry.outcome)) return null;
  return entry;
}

/**
 * The deployment keys the last check handled, from its job log (the only read-only record of a
 * step's output). Both `reported` and `acknowledged` count, so a quiet run carries its receipts
 * forward. `null` when the log cannot be read: the caller then repeats the overlap, which can page
 * twice but can never skip a deployment.
 */
const COVERAGE_LINE =
  /^\uFEFF?\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3,9}Z sts-watch-coverage: (\{.*\})$/;
const COVERAGE_KEY = /^(exhausted|no-baseline|old-success):[0-9A-Za-z:.+_-]{1,80}$/;

/** The blind interval a coverage page covers; stable for as long as that gap is the same. */
export function coverageKey({ clampReason, previousStart, workflowCreatedAt }) {
  if (clampReason === 'exhausted' || clampReason === 'no-baseline')
    return `${clampReason}:${workflowCreatedAt ?? 'unknown'}`;
  if (clampReason === 'old-success') return `old-success:${new Date(previousStart).toISOString()}`;
  return null;
}

/** The key and covered-up-to time of one coverage line, or null when it is not that exact shape. */
function coverageEntry(line) {
  const match = COVERAGE_LINE.exec(line);
  if (!match) return null;
  let entry;
  try {
    entry = JSON.parse(match[1]);
  } catch {
    return null;
  }
  if (entry === null || typeof entry !== 'object') return null;
  if (Object.keys(entry).length !== 2) return null;
  if (typeof entry.key !== 'string' || !COVERAGE_KEY.test(entry.key)) return null;
  if (typeof entry.checkedThrough !== 'number' || !Number.isFinite(entry.checkedThrough))
    return null;
  return { key: entry.key, checkedThrough: entry.checkedThrough };
}

/**
 * The watch receipts of one check, from its job log: the deployments it handled and the coverage
 * pages it posted. `null` when the log cannot be read: the caller then repeats the overlap and the
 * coverage page, which can page twice but can never skip a deployment.
 */
async function checkReceipt(fetchImpl, gh, jobsUrl) {
  try {
    const job = await jobOf(fetchImpl, gh, jobsUrl, WATCH_JOB);
    if (!job?.id) return null;
    const text = await getLogText(fetchImpl, gh, `${gh.api}/actions/jobs/${job.id}/logs`);
    if (text === null) return null;
    const keys = new Set();
    const pending = new Set();
    const coverage = [];
    for (const raw of text.split('\n')) {
      const line = raw.replace(/\r$/, '');
      const entry = ledgerEntry(line);
      if (entry !== null) (entry.outcome === 'pending' ? pending : keys).add(entry.key);
      const blind = coverageEntry(line);
      if (blind !== null) coverage.push(blind);
    }
    return { keys, pending, coverage };
  } catch {
    return null;
  }
}

/** The ledger of one check: each id-bearing candidate is reported, acknowledged or pending. */
export function ledgerEntries(candidates, found, pending) {
  const reported = new Set(found.map(deploymentKey).filter(key => key !== null));
  return candidates
    .map(deploymentKey)
    .filter(key => key !== null)
    .map(key => ({
      key,
      outcome: reported.has(key) ? 'reported' : pending?.has(key) ? 'pending' : 'acknowledged',
    }));
}

/**
 * The receipt source: the newest successful attempt by its own start time, among this run's
 * earlier successful attempts (past failed middle ones) and the newest successful rows, so a late
 * rerun of an older run can supply it too. Bounded reads, deduped, newest first; a read failure
 * yields no receipt.
 */
async function lastCheck(env, fetchImpl, gh) {
  const candidates = [];
  const run = await getJson(fetchImpl, `${gh.api}/actions/runs/${env.GITHUB_RUN_ID}`, gh.headers);
  const attempt = run.run_attempt ?? 1;
  let attemptReads = 0;
  for (let number = attempt - 1; number >= 1 && attemptReads < MAX_RECEIPT_CHECKS; number -= 1) {
    attemptReads += 1;
    try {
      const earlier = await attemptOf(fetchImpl, gh, run.id, number);
      if (earlier.conclusion === 'success')
        candidates.push({
          id: run.id,
          attempt: earlier.run_attempt,
          startedAt: earlier.run_started_at,
        });
    } catch {
      // An unreadable attempt is skipped; the newest successful delivery still wins.
    }
  }
  const body = await getJson(
    fetchImpl,
    `${gh.api}/actions/workflows/${WATCH_WORKFLOW}/runs?status=success&branch=main&per_page=20`,
    gh.headers
  );
  // Every bounded row is considered; a late rerun deep in the list must not be dropped early.
  for (const row of body.workflow_runs ?? [])
    candidates.push({ id: row.id, attempt: row.run_attempt ?? 1, startedAt: row.run_started_at });
  const seen = new Set();
  const unique = candidates.filter(item => {
    const key = `${item.id}:${item.attempt}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  unique.sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt));
  const chosen = unique[0];
  return chosen
    ? { startedAt: chosen.startedAt, jobsUrl: jobsUrlFor(gh, chosen.id, chosen.attempt) }
    : null;
}

/**
 * Up to three previous health checks, newest first: this run's earlier attempts, then the newest
 * completed runs on main, whatever their event (a manual run delivers the same page and receipt).
 * The unfiltered history is paged until enough rows are read. A failed middle attempt is retained
 * so an earlier delivered receipt can be found after it.
 */
async function priorHealthChecks(env, fetchImpl, gh) {
  const candidates = [];
  let attemptReads = 0;
  if (env.GITHUB_RUN_ID) {
    const run = await getJson(fetchImpl, `${gh.api}/actions/runs/${env.GITHUB_RUN_ID}`, gh.headers);
    const attempt = run.run_attempt ?? 1;
    for (let number = attempt - 1; number >= 1 && attemptReads < MAX_RECEIPT_CHECKS; number -= 1) {
      attemptReads += 1;
      try {
        const earlier = await attemptOf(fetchImpl, gh, run.id, number);
        if (earlier.conclusion === 'success' || earlier.conclusion === 'failure')
          candidates.push({ id: run.id, attempt: number, startedAt: earlier.run_started_at });
      } catch {
        // An unreadable attempt is skipped; an older delivery may still be found.
      }
    }
  }
  let completed = 0;
  for (let page = 1; page <= MAX_RUN_PAGES && completed < HEALTH_RECEIPT_ROWS; page += 1) {
    const body = await getJson(fetchImpl, runsPageUrl(gh, HEALTH_WORKFLOW, page), gh.headers);
    const pageRows = body.workflow_runs ?? [];
    // The whole page is kept: a rerun later by creation can be newest by attempt start, and the
    // sort below must see it before the receipt reads are cut to three.
    for (const row of pageRows) {
      if (!isMainRun(row) || row.status !== 'completed') continue;
      if (row.conclusion !== 'success' && row.conclusion !== 'failure') continue;
      candidates.push({ id: row.id, attempt: row.run_attempt ?? 1, startedAt: row.run_started_at });
      completed += 1;
    }
    if (pageRows.length < RUNS_PER_PAGE) break;
  }
  const seen = new Set();
  const unique = candidates.filter(item => {
    const key = `${item.id}:${item.attempt}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  unique.sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt));
  return unique.slice(0, MAX_RECEIPT_CHECKS);
}

/** One check's attempt-scoped job: its strict receipt and whether a Slack step delivered it. */
async function receiptOf(fetchImpl, gh, check) {
  try {
    const job = await jobOf(fetchImpl, gh, jobsUrlFor(gh, check.id, check.attempt), HEALTH_JOB);
    if (!job?.id) return null;
    const log = await getLogText(fetchImpl, gh, `${gh.api}/actions/jobs/${job.id}/logs`);
    const receipt = log === null ? null : healthReceipt(log);
    if (!receipt) return null;
    const delivered = [HEALTH_NOTIFY_STEP, HEALTH_FALLBACK_STEP].some(
      name => job.steps?.find(step => step.name === name)?.conclusion === 'success'
    );
    return { receipt, delivered };
  } catch {
    return null;
  }
}

/**
 * The outstanding page for the current episode, or null. Walks back at most three checks, so an
 * earlier delivered receipt survives a failed middle attempt, and stops at an armed receipt or a
 * different watermark id, so an intervening newer success resets it. `paged` needs that attempt's
 * delivered Slack success; `quiet` needs verification. With no current watermark (the read failed),
 * a verified receipt still holds.
 */
async function priorHealthReceipt(env, fetchImpl, gh, currentWatermarkId) {
  for (const check of await priorHealthChecks(env, fetchImpl, gh)) {
    const state = await receiptOf(fetchImpl, gh, check);
    if (!state) continue;
    const { receipt } = state;
    if (receipt.outcome === 'armed') return null;
    if (currentWatermarkId !== null && receipt.watermark !== currentWatermarkId) return null;
    if (receipt.outcome === 'paged' && state.delivered) return receipt;
    if (receipt.outcome === 'quiet' && receipt.verified === true) return receipt;
    // A paged receipt whose Slack step failed, or an unverified quiet one, proves nothing; an
    // older delivered receipt for the same episode may still exist.
  }
  return null;
}

/**
 * Reads the same-account integrity surface and returns its findings. Every read is fail-closed,
 * like the deployments read: a non-200 (getJson throws), `success !== true`, or a result of the
 * wrong shape throws, so the run fails and health pages the outage — a read failure is never
 * quiet. The Workers Routes, Custom Domains, DNS, WAF (a 404 entrypoint is an empty ruleset),
 * and script-tag checks always run unconditionally and fail closed on any Cloudflare read error.
 * The token check runs when `STS_WATCH_ALLOWED_TOKEN_IDS` is set (comma-separated allowlist).
 * `STS_WATCH_ZONE_ID` and `STS_WATCH_EXPECTED_SCRIPT_TAG` override the pinned defaults when set.
 */
async function readIntegrityFindings(env, fetchImpl, now) {
  if (env.STS_WATCH_ZONE_ID === RETIRED_SHARED_ZONE_ID)
    throw new Error('STS_WATCH_ZONE_ID must not point to the retired shared zone');
  const headers = { authorization: `Bearer ${env.CLOUDFLARE_TOKEN}` };
  const account = `https://api.cloudflare.com/client/v4/accounts/${CLOUDFLARE_ACCOUNT_ID}`;
  const zoneId = env.STS_WATCH_ZONE_ID || KILO_STS_ZONE_ID;
  const expectedTag = env.STS_WATCH_EXPECTED_SCRIPT_TAG || PINNED_STS_SCRIPT_TAG;
  const cfList = async (url, what) => {
    const body = await getJson(fetchImpl, url, headers);
    if (body?.success !== true || !Array.isArray(body.result))
      throw new Error(`Cloudflare ${what} could not be read`);
    return body.result;
  };
  // A missing or non-numeric paging total is malformed paging information, not the end of the
  // list: fail closed instead of silently stopping after page 1. Some Cloudflare endpoints (such
  // as `/workers/domains`) omit `total_pages` and return `total_count` + `per_page` instead.
  const totalPagesOf = (body, what) => {
    const info = body.result_info;
    const totalPages = info?.total_pages;
    if (totalPages !== undefined) {
      if (!Number.isInteger(totalPages) || totalPages < 1)
        throw new Error(`Cloudflare ${what} could not be read`);
      return totalPages;
    }
    const totalCount = info?.total_count;
    const perPage = info?.per_page;
    if (
      !Number.isInteger(totalCount) ||
      totalCount < 0 ||
      !Number.isInteger(perPage) ||
      perPage < 1
    )
      throw new Error(`Cloudflare ${what} could not be read`);
    return Math.max(1, Math.ceil(totalCount / perPage));
  };
  const routes = await cfList(
    `https://api.cloudflare.com/client/v4/zones/${encodeURIComponent(zoneId)}/workers/routes`,
    'routes of the dedicated STS zone'
  );
  for (const route of routes)
    if (typeof route?.pattern !== 'string')
      throw new Error('Cloudflare routes of the dedicated STS zone could not be read');
  const dnsRecords = [];
  for (let page = 1; page <= 20; page += 1) {
    const url = `https://api.cloudflare.com/client/v4/zones/${encodeURIComponent(zoneId)}/dns_records?page=${page}&per_page=100`;
    const body = await getJson(fetchImpl, url, headers);
    if (body?.success !== true || !Array.isArray(body.result))
      throw new Error('Cloudflare DNS records of the dedicated STS zone could not be read');
    for (const record of body.result)
      if (typeof record?.name !== 'string' || typeof record?.type !== 'string')
        throw new Error('Cloudflare DNS records of the dedicated STS zone could not be read');
    dnsRecords.push(...body.result);
    const totalPages = totalPagesOf(body, 'DNS records of the dedicated STS zone');
    if (page >= totalPages) break;
    if (page === 20)
      throw new Error('Cloudflare DNS records of the dedicated STS zone could not be read');
  }
  const wafBody = await getJson(
    fetchImpl,
    `https://api.cloudflare.com/client/v4/zones/${encodeURIComponent(zoneId)}/rulesets/phases/http_request_firewall_custom/entrypoint`,
    headers,
    { allowNotFound: true }
  );
  let wafRules = [];
  if (wafBody !== NOT_FOUND) {
    if (wafBody?.success !== true || !Array.isArray(wafBody.result?.rules))
      throw new Error('Cloudflare WAF rules of the dedicated STS zone could not be read');
    wafRules = wafBody.result.rules;
    for (const rule of wafRules)
      if (typeof rule?.action !== 'string')
        throw new Error('Cloudflare WAF rules of the dedicated STS zone could not be read');
  }
  const zone = { dnsRecords, wafRules };
  const domains = [];
  for (let page = 1; page <= 20; page += 1) {
    const url = `${account}/workers/domains?page=${page}&per_page=100`;
    const body = await getJson(fetchImpl, url, headers);
    if (body?.success !== true || !Array.isArray(body.result))
      throw new Error('Cloudflare Worker Custom Domains could not be read');
    for (const domain of body.result)
      if (typeof domain?.hostname !== 'string' || typeof domain?.service !== 'string')
        throw new Error('Cloudflare Worker Custom Domains could not be read');
    domains.push(...body.result);
    const totalPages = totalPagesOf(body, 'Worker Custom Domains');
    if (page >= totalPages) break;
    if (page === 20) throw new Error('Cloudflare Worker Custom Domains could not be read');
  }
  // The tag comes from the script LIST endpoint: `GET /workers/scripts` answers
  // `{ success: true, result: [{ id, tag, ... }] }` (services/sts listScripts). The
  // single-script download endpoint carries no `tag`. An absent `sts` entry, or a non-string
  // tag, is a missing tag (null), reported as a finding — not a read failure.
  const scripts = await cfList(`${account}/workers/scripts`, 'sts script list');
  const stsScript = scripts.find(entry => entry?.id === STS_SCRIPTS.production);
  const scriptTag = typeof stsScript?.tag === 'string' ? stsScript.tag : null;
  let tokens = null;
  let allowedTokenIds = [];
  if (env.STS_WATCH_ALLOWED_TOKEN_IDS) {
    allowedTokenIds = env.STS_WATCH_ALLOWED_TOKEN_IDS.split(',')
      .map(id => id.trim())
      .filter(id => id !== '');
    tokens = [];
    for (let page = 1; page <= 20; page += 1) {
      const url = `${account}/tokens?page=${page}&per_page=100&include_expired=true`;
      const body = await getJson(fetchImpl, url, headers);
      if (body?.success !== true || !Array.isArray(body.result))
        throw new Error('Cloudflare account API tokens could not be read');
      for (const token of body.result)
        if (typeof token?.id !== 'string' || typeof token?.name !== 'string')
          throw new Error('Cloudflare account API tokens could not be read');
      tokens.push(...body.result);
      const totalPages = totalPagesOf(body, 'account API tokens');
      if (page >= totalPages) break;
      if (page === 20) throw new Error('Cloudflare account API tokens could not be read');
    }
  }
  return integrityFindings({
    routes,
    domains,
    scriptTag,
    expectedTag,
    tokens,
    allowedTokenIds,
    now,
    zone,
  });
}

/** One watch run. Returns the outputs it writes: `found`, `clamped` and, when either, `payload`. */
export async function watch({ env, fetch: fetchImpl, now }) {
  requireEnv(env, ['CLOUDFLARE_TOKEN', 'GITHUB_TOKEN', 'GITHUB_REPOSITORY', 'GITHUB_RUN_ID']);
  const gh = github(env);
  const scheduled = await scheduledWatermark(fetchImpl, gh);
  const previousStart = scheduled.startedAt ? Date.parse(scheduled.startedAt) : null;
  const exhausted = scheduled.exhausted === true;
  let workflowCreatedAt = null;
  if (previousStart === null) {
    const workflow = await getJson(
      fetchImpl,
      `${gh.api}/actions/workflows/${WATCH_WORKFLOW}`,
      gh.headers
    );
    workflowCreatedAt = workflow.created_at ? Date.parse(workflow.created_at) : null;
  }
  const options = { workflowCreatedAt, exhausted };
  const base = windowStart(now, previousStart, options);
  const since = base.since;

  const deployments = [];
  for (const [environment, script] of Object.entries(STS_SCRIPTS)) {
    const body = await getJson(
      fetchImpl,
      `https://api.cloudflare.com/client/v4/accounts/${CLOUDFLARE_ACCOUNT_ID}/workers/scripts/${script}/deployments`,
      { authorization: `Bearer ${env.CLOUDFLARE_TOKEN}` },
      { allowNotFound: RETIRED_ENVIRONMENTS.has(environment) }
    );
    if (body === NOT_FOUND) continue;
    if (body?.success !== true || !Array.isArray(body.result?.deployments)) {
      throw new Error(`Cloudflare deployments of ${script} could not be read`);
    }
    for (const deployment of body.result.deployments)
      deployments.push({ environment, script, deployment });
  }

  // Same-account integrity (routes, Custom Domains, script tag, optional token inventory):
  // fail-closed like the deployments read above.
  const integrity = await readIntegrityFindings(env, fetchImpl, now);

  // Deploy runs only attribute in-window deployments: with none, no GitHub run is read.
  const checked = deployments.filter(
    item => Date.parse(item.deployment.created_on) >= since
  ).length;
  const runs = [];
  if (checked > 0) {
    const created = new Date(since - RUN_LOOKBACK_MS).toISOString();
    for (const path of Object.keys(DEPLOY_WORKFLOWS)) {
      if (path === PIN_WORKFLOW) continue;
      const file = path.split('/').pop();
      const list = await getJson(
        fetchImpl,
        `${gh.api}/actions/workflows/${file}/runs?created=%3E%3D${encodeURIComponent(created)}&per_page=100`,
        gh.headers
      );
      for (const run of runsToCheck(list.workflow_runs ?? [], since, env.GITHUB_REPOSITORY)) {
        if (run.path !== path) continue;
        const jobs = await getJson(fetchImpl, runJobsUrl(gh, run.id), gh.headers);
        runs.push({ run, jobs: jobs.jobs ?? [] });
      }
    }
    runs.push(...(await pinnedAttempts(fetchImpl, gh, env, deployments, since)));
  }
  const spans = deployJobSpans(runs, now);
  const pendingSpans = spans.filter(span => span.pending);
  const candidates = unexpectedDeployments(deployments, spans, since);
  const coverage = base.clamped
    ? {
        key: coverageKey({ clampReason: base.clampReason, previousStart, workflowCreatedAt }),
        checkedThrough: now,
      }
    : null;

  let check = null;
  if (candidates.length > 0 || base.clamped || integrity.length > 0) {
    try {
      check = await lastCheck(env, fetchImpl, gh);
    } catch {
      check = null;
    }
  }
  const checkStart = check?.startedAt ? Date.parse(check.startedAt) : null;
  const { clamped: clampedByWindow, clampReason } = windowStart(now, previousStart, {
    ...options,
    lastCheckStartedAt: checkStart,
  });
  const receipt = check ? await checkReceipt(fetchImpl, gh, check.jobsUrl) : null;
  if (check && receipt === null)
    console.log(
      'the previous check log could not be read; a deployment in the overlap may be reported twice'
    );
  const clamped =
    clampedByWindow &&
    !(
      coverage !== null &&
      receipt?.coverage?.some(entry => entry.key === coverage.key && entry.checkedThrough >= since)
    );
  if (coverage !== null) console.log(`${COVERAGE_PREFIX}${JSON.stringify(coverage)}`);
  const handled = receipt?.keys ?? null;
  const pending = new Set();
  const found = candidates.filter(item => {
    const key = deploymentKey(item);
    if (key === null) return true;
    if (handled?.has(key)) return false;
    const created = Date.parse(item.deployment.created_on);
    // Only defer inside the overlap so the next check will still see this deployment. A
    // prior pending receipt is one deferral, not a checked deployment or another grace period.
    if (
      created >= now - WINDOW_OVERLAP_MS &&
      (check === null || receipt !== null) &&
      !receipt?.pending.has(key) &&
      pendingSpans.some(
        span =>
          inDeploySpan(span, item.environment, created) &&
          pinMessageMatches(item.deployment, span.runUrl)
      )
    ) {
      pending.add(key);
      return false;
    }
    return true;
  });
  const foundIntegrity = integrity.filter(finding => !handled?.has(finding.key));
  const entries = ledgerEntries(candidates, found, pending);
  const reportedIntegrity = new Set(foundIntegrity.map(finding => finding.key));
  for (const finding of integrity)
    entries.push({
      key: finding.key,
      outcome: reportedIntegrity.has(finding.key) ? 'reported' : 'acknowledged',
    });
  const acknowledged = entries.filter(entry => entry.outcome === 'acknowledged').length;
  console.log(
    `checked ${checked} deployment(s) since ${new Date(since).toISOString()} against ${runs.length} deploy run(s); unexpected: ${found.length}; integrity findings: ${foundIntegrity.length}; acknowledged: ${acknowledged}; awaiting pin receipt: ${pending.size}${clamped ? `; window clamped (${clampReason})` : ''}`
  );
  for (const entry of entries) console.log(`${LEDGER_PREFIX}${JSON.stringify(entry)}`);
  if (clamped)
    console.log(
      `::warning::The window was clamped (${clampReason}); older deployments were not checked.`
    );
  const runUrl = `${env.GITHUB_SERVER_URL ?? 'https://github.com'}/${env.GITHUB_REPOSITORY}/actions/runs/${env.GITHUB_RUN_ID}`;
  const outputs = {
    found: String(found.length),
    clamped: String(clamped),
    integrity: String(foundIntegrity.length),
  };
  if (found.length > 0 || clamped || foundIntegrity.length > 0)
    outputs.payload = JSON.stringify(
      slackPayload({ found, clamped, clampReason, since, integrity: foundIntegrity }, runUrl)
    );
  return outputs;
}

function parseTimestampMs(value) {
  if (typeof value !== 'string' || value === '') return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

/** One health run. `notify` pages; `alreadyPaged` carries the receipt through a quiet run. */
export async function health({ env, fetch: fetchImpl, now }) {
  requireEnv(env, ['GITHUB_TOKEN', 'GITHUB_REPOSITORY']);
  const gh = github(env);
  const scheduled = await scheduledWatermark(fetchImpl, gh);
  const currentId = scheduled.id ?? null;
  const lastSuccessStartedAt = parseTimestampMs(scheduled.startedAt);
  let stale = scheduled.exhausted === true;
  if (!stale) {
    // The workflow's age decides only before its first automatic success: read it only then.
    let workflowCreatedAt = null;
    if (lastSuccessStartedAt === null) {
      const workflow = await getJson(
        fetchImpl,
        `${gh.api}/actions/workflows/${WATCH_WORKFLOW}`,
        gh.headers
      );
      workflowCreatedAt = parseTimestampMs(workflow?.created_at);
    }
    stale = isStale(now, lastSuccessStartedAt, workflowCreatedAt);
  }
  let trusted = null;
  if (stale) {
    try {
      trusted = await priorHealthReceipt(env, fetchImpl, gh, currentId);
    } catch {
      trusted = null;
    }
  }
  const notify = stale && !trusted;
  const alreadyPaged = stale && Boolean(trusted);
  const watermark = alreadyPaged
    ? trusted.watermark
    : currentId === null
      ? 'unknown'
      : String(currentId);
  console.log(
    `last automatic scheduled success on main: ${scheduled.startedAt ?? 'none'}; stale: ${stale}; page now: ${notify}; page outstanding: ${alreadyPaged}`
  );
  console.log(
    healthReceiptLine({
      watermark,
      outcome: alreadyPaged ? 'quiet' : notify ? 'paged' : 'armed',
      verified: stale,
    })
  );
  return { stale: String(stale), notify: String(notify), alreadyPaged: String(alreadyPaged) };
}

/**
 * The outputs of a health run that could not decide. The receipt is read first: a verified one
 * still holds when the scheduled read is failing, without retrying it. With no receipt, the
 * scheduled id opens a page; an unreadable history pages, because a missing receipt must not
 * silence the episode.
 */
export async function healthFailure({ env, fetch: fetchImpl }) {
  const gh = github(env);
  const server = env.GITHUB_SERVER_URL ?? 'https://github.com';
  const runUrl = `${server}/${env.GITHUB_REPOSITORY}/actions/runs/${env.GITHUB_RUN_ID}`;
  // The scheduled read is attempted once: if it succeeds, the receipt must match that exact id,
  // so a newly observed success resets it; only a failed read falls back to no id comparison.
  let readOk = false;
  let currentId = null;
  try {
    const scheduled = await scheduledWatermark(fetchImpl, gh);
    readOk = true;
    currentId = scheduled.id ?? null;
  } catch {
    // A failed read must not block the receipt; a verified page still holds.
  }
  let trusted = null;
  try {
    trusted = await priorHealthReceipt(env, fetchImpl, gh, readOk ? currentId : null);
  } catch {
    trusted = null;
  }
  if (trusted) {
    console.log(
      healthReceiptLine({ watermark: trusted.watermark, outcome: 'quiet', verified: true })
    );
    return { alreadyPaged: 'true' };
  }
  const watermark = currentId ?? 'unknown';
  console.log(healthReceiptLine({ watermark, outcome: 'paged', verified: true }));
  return {
    notify: 'true',
    payload: JSON.stringify(healthPayload({ reason: 'failed' }, runUrl)),
  };
}

function writeOutputs(outputs) {
  if (!process.env.GITHUB_OUTPUT) throw new Error('GITHUB_OUTPUT is not set');
  for (const [key, value] of Object.entries(outputs))
    appendFileSync(process.env.GITHUB_OUTPUT, `${key}=${value}\n`);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const mode = process.argv[2];
  const job = mode === 'watch' ? watch : mode === 'health' ? health : null;
  if (!job) {
    console.error('::error::usage: node scripts/sts-deployment-watch.mjs watch|health');
    process.exit(2);
  }
  const env = process.env;
  const server = env.GITHUB_SERVER_URL ?? 'https://github.com';
  const runUrl = `${server}/${env.GITHUB_REPOSITORY}/actions/runs/${env.GITHUB_RUN_ID}`;
  job({ env, fetch: globalThis.fetch, now: Date.now() })
    .then(outputs => {
      if (mode === 'health' && outputs.notify === 'true') {
        const workflowUrl = `${server}/${env.GITHUB_REPOSITORY}/actions/workflows/${WATCH_WORKFLOW}`;
        outputs.payload = JSON.stringify(healthPayload({ reason: 'stale', workflowUrl }, runUrl));
      }
      writeOutputs(outputs);
    })
    .catch(async error => {
      console.error(`::error::${error.message}`);
      // The watch's failures are the health job's to page: a run that cannot check still fails,
      // so the next run repeats its window, and health pages once the outage crosses 45 minutes.
      // Health's own failure checks its receipt before retrying the failing scheduled read.
      if (mode === 'health') {
        try {
          writeOutputs(await healthFailure({ env, fetch: globalThis.fetch }));
        } catch (writeError) {
          console.error(`::error::${writeError.message}`);
        }
      }
      process.exitCode = 1;
    });
}
