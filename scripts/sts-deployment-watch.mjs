// Monitor of the STS Worker outside STS (services/sts README, Cloudflare deploy tokens, setup
// step 7). STS's own window check cannot report a change to the STS Worker of its environment, so
// this job, run by GitHub on a schedule, lists the Cloudflare deployments of `sts` and
// `sts-staging` and reports each one that no STS deploy job of this repository made.
//
// `watch` reads Cloudflare with a token that holds only Workers Scripts Read, and GitHub with the
// job's own token (actions: read). The window opens at the previous successful scheduled run's
// start less five minutes, and the run skips the deployments the newest successful check logged as
// handled: reported or acknowledged. A quiet run therefore carries its receipts forward, so two
// runs never page for one deployment, while a deployment that check did not list is still inside
// the overlap and still reported. A run that cannot check fails, and `health` pages once for that
// outage. `health` uses only the job's GitHub token: it pages when the watch has had no successful
// scheduled run on main for 45 minutes, once per episode, so a revoked Cloudflare token, a
// disabled schedule or a broken workflow cannot silence the watch.

import { Buffer } from 'node:buffer';
import { appendFileSync } from 'node:fs';

export const CLOUDFLARE_ACCOUNT_ID = 'e115e769bcdd4c3d66af59d3332cb394';

/** The STS Worker script of each environment, as named in services/sts/wrangler.jsonc. */
export const STS_SCRIPTS = { production: 'sts', staging: 'sts-staging' };

/** The workflows that deploy Workers, and the environment each deploys to (null: either). */
export const DEPLOY_WORKFLOWS = {
  '.github/workflows/deploy-production.yml': 'production',
  '.github/workflows/deploy-staging.yml': 'staging',
  '.github/workflows/deploy-workers.yml': null,
};

/** A job deploying STS: `Deploy services/sts`, or the same under a calling job's name. */
const STS_DEPLOY_JOB = /(^|\/ )Deploy services\/sts$/;

/**
 * The only legitimate deploy of each environment, as services/sts/policy names it: the policy
 * that admits the job, and the workflow that runs it.
 */
export const DEPLOY_OWNER =
  'the `Deploy services/sts` job of `deploy-production.yml` (policy `ci-deploy-cloud`) or ' +
  '`deploy-staging.yml` (policy `ci-deploy-cloud-staging`), or a `deploy-workers.yml` dispatch';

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

/** `health` alerts when the last successful scheduled watch run on main started longer ago. */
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
 * The log line the next run reads back as its ledger. JSON, so a Cloudflare-supplied deployment id
 * cannot forge one, and both outcomes count: an `acknowledged` line carries a receipt through a run
 * that had nothing new to post, so the run after it still suppresses that deployment.
 */
export const LEDGER_PREFIX = 'sts-watch-ledger: ';
const LEDGER_OUTCOMES = ['reported', 'acknowledged'];
const LEDGER_KEY = /^(production|staging):[0-9A-Za-z._-]{1,128}$/;

/** A log larger than this is skipped: a repeated page is cheaper than reading an unbounded file. */
const MAX_LOG_BYTES = 4 * 1024 * 1024;

/** Where GitHub's job-log endpoint redirects: a signed Azure Blob. No other host is followed. */
const LOG_HOSTS = ['github.com', 'githubusercontent.com', 'blob.core.windows.net'];

/**
 * Newest first. The watch's window and health's staleness take only scheduled successes, so a
 * dispatch or a re-run never keeps the scheduled lane alive or shortens its window. Receipts come
 * from the newest successful check of any event (LAST_SUCCESS), and health's episode lookback from
 * any completed run, because the page that ended the episode may have come from a dispatch or a
 * re-run.
 */
const LAST_SUCCESS = 'status=success&branch=main&per_page=1';
const LAST_SCHEDULE_SUCCESS = 'status=success&branch=main&event=schedule&per_page=1';
const LAST_COMPLETED = 'status=completed&branch=main&per_page=1';

/**
 * Where this run's window opens: the previous successful scheduled run's start less the overlap,
 * else the default window, never more than the maximum back. `clamped` says deployments older than
 * the window may have gone unchecked; a successful check that started at or after the floor
 * (`lastCheckStartedAt`) already covered that older span, so it is not reported twice.
 */
export function windowStart(now, previousSuccessStartedAt, lastCheckStartedAt = null) {
  const floor = now - MAX_WINDOW_MS;
  if (previousSuccessStartedAt === null) return { since: now - DEFAULT_WINDOW_MS, clamped: false };
  const since = previousSuccessStartedAt - WINDOW_OVERLAP_MS;
  if (since >= floor) return { since, clamped: false };
  return { since: floor, clamped: !(lastCheckStartedAt !== null && lastCheckStartedAt >= floor) };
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
 * The STS deploy jobs of the given runs: `{ environment, from, to, url }`, each a time span (ms)
 * a deployment made by that job falls in. `environment` is null for a run of the manual workflow,
 * whose target the API does not show.
 */
export function deployJobSpans(runs, now) {
  const spans = [];
  for (const { run, jobs } of runs) {
    if (!(run.path in DEPLOY_WORKFLOWS)) continue;
    for (const job of jobs) {
      if (!STS_DEPLOY_JOB.test(job.name) || !job.started_at) continue;
      if (NOT_RUNNING_JOB_STATUSES.includes(job.status)) continue;
      if (job.status === 'completed' && !RAN_JOB_CONCLUSIONS.includes(job.conclusion)) continue;
      spans.push({
        environment: DEPLOY_WORKFLOWS[run.path],
        from: Date.parse(job.started_at) - JOB_MARGIN_BEFORE_MS,
        to: (job.completed_at ? Date.parse(job.completed_at) : now) + JOB_MARGIN_AFTER_MS,
        url: job.html_url,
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

/**
 * Each deployment created at or after `since` that is not a `wrangler deploy` inside an STS
 * deploy job span of its environment. `deployments` is `{ environment, script, deployment }`.
 * A deployment listed twice (it can appear in two reads of one window) is reported once.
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
    if (!byWrangler) return true;
    return !spans.some(
      span =>
        (span.environment === null || span.environment === environment) &&
        created >= span.from &&
        created <= span.to
    );
  });
}

/** Cloudflare-supplied text for a Slack mrkdwn field: no markup, no code-span breakout. */
export function escapeMrkdwn(value) {
  return String(value ?? 'unknown')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/[`*_~]/g, '')
    .slice(0, 120);
}

/** The Slack message for the unexpected deployments, and for a clamped window. */
export function slackPayload({ found, clamped, since }, runUrl) {
  const lines = found.map(({ script, deployment }) => {
    const by = deployment.annotations?.['workers/triggered_by'];
    return `• ${script} deployment ${escapeMrkdwn(deployment.id)} at ${escapeMrkdwn(deployment.created_on)}, source ${escapeMrkdwn(deployment.source)}, triggered by ${escapeMrkdwn(by)}`;
  });
  if (clamped) {
    lines.push(
      `• The previous successful watch run is older than 7 days: deployments before ${new Date(since).toISOString()} were not checked. Compare them by hand in the dashboard (<${WATCH_STALE_RUNBOOK}|coverage-loss runbook>).`
    );
  }
  const text =
    found.length > 0
      ? `bot: STS Worker deployment that no STS deploy job made (${found.length}). Check it now: a replaced STS Worker can read every bundle and the Cloudflare minting token.`
      : 'bot: STS deployment watch could not check its whole window.';
  const nextStep =
    found.length > 0
      ? `First action: compare the deployed Worker version and timestamp with the canonical deploy job — ${DEPLOY_OWNER}; contact the STS incident owner immediately if they do not match. Containment is the incident owner's decision. Runbook: <${UNEXPECTED_DEPLOY_RUNBOOK}|unexpected STS deployment>`
      : `First action: compare the \`sts\` and \`sts-staging\` deployments before ${new Date(since).toISOString()} in the Cloudflare dashboard with the \`Deploy services/sts\` jobs of that window. Only ${DEPLOY_OWNER} may deploy STS. Runbook: <${WATCH_STALE_RUNBOOK}|watch coverage loss>`;
  return {
    text,
    blocks: [
      { type: 'header', text: { type: 'plain_text', text: 'STS deployment watch' } },
      { type: 'section', text: { type: 'mrkdwn', text: `${text}\n${lines.join('\n')}` } },
      { type: 'section', text: { type: 'mrkdwn', text: nextStep } },
      { type: 'section', text: { type: 'mrkdwn', text: `<${runUrl}|Watch run>` } },
    ],
  };
}

/** The Slack message for a stale watch or a failed health check, with its first action. */
export function healthPayload({ reason, workflowUrl }, runUrl) {
  const text =
    reason === 'stale'
      ? `bot: STS deployment watch has had no successful scheduled run on main for 45 minutes; STS deployments are unchecked: ${workflowUrl}\nFirst action: open the newest failed watch run, fix its error (a rotated, deleted or expired STS_WATCH_CLOUDFLARE_TOKEN is the usual cause), then confirm the next run is green. This page repeats only after a successful run ends the episode. Runbook: ${WATCH_STALE_RUNBOOK}`
      : `bot: STS deployment watch health check failed, so it cannot tell whether STS deployments are checked: ${runUrl}\nFirst action: open this run, fix its error, and re-run it. Runbook: ${WATCH_STALE_RUNBOOK}`;
  return { text };
}

/** Whether the watch is stale: no successful scheduled run on main within `STALE_AFTER_MS`. */
export function isStale(now, lastSuccessStartedAt, workflowCreatedAt) {
  if (lastSuccessStartedAt !== null) return now - lastSuccessStartedAt > STALE_AFTER_MS;
  return now - workflowCreatedAt > STALE_AFTER_MS;
}

function requireEnv(env, names) {
  for (const name of names) if (!env[name]) throw new Error(`${name} is not set`);
}

async function getJson(fetchImpl, url, headers) {
  const response = await fetchImpl(url, {
    headers,
    redirect: 'error',
    signal: AbortSignal.timeout(20_000),
  });
  if (!response.ok) throw new Error(`GET ${new URL(url).pathname} answered ${response.status}`);
  return response.json();
}

function github(env) {
  return {
    api: `${env.GITHUB_API_URL ?? 'https://api.github.com'}/repos/${env.GITHUB_REPOSITORY}`,
    headers: { authorization: `Bearer ${env.GITHUB_TOKEN}`, accept: 'application/vnd.github+json' },
  };
}

/** The most recent run of one workflow that matches the query, or null. */
async function lastRun(fetchImpl, gh, workflow, query) {
  const body = await getJson(
    fetchImpl,
    `${gh.api}/actions/workflows/${workflow}/runs?${query}`,
    gh.headers
  );
  return body.workflow_runs?.[0] ?? null;
}

/** One job of one run, or null, from a jobs URL the caller builds. */
async function jobOf(fetchImpl, gh, jobsUrl, jobName) {
  const body = await getJson(fetchImpl, jobsUrl, gh.headers);
  return (body.jobs ?? []).find(item => item.name === jobName) ?? null;
}

/** The last completed health check: an earlier attempt of this run, else the last completed run. */
async function previousHealthCheck(env, fetchImpl, gh) {
  if (env.GITHUB_RUN_ID) {
    const run = await getJson(fetchImpl, `${gh.api}/actions/runs/${env.GITHUB_RUN_ID}`, gh.headers);
    if ((run.run_attempt ?? 1) > 1) {
      const previous = await getJson(
        fetchImpl,
        `${gh.api}/actions/runs/${run.id}/attempts/${run.run_attempt - 1}`,
        gh.headers
      );
      if (previous.conclusion)
        return {
          runStartedAt: previous.run_started_at,
          jobsUrl: `${gh.api}/actions/runs/${run.id}/attempts/${previous.run_attempt}/jobs?filter=all&per_page=100`,
        };
    }
  }
  const last = await lastRun(fetchImpl, gh, HEALTH_WORKFLOW, LAST_COMPLETED);
  return last
    ? {
        runStartedAt: last.run_started_at,
        jobsUrl: `${gh.api}/actions/runs/${last.id}/jobs?filter=all&per_page=100`,
      }
    : null;
}

/**
 * Whether a page for the current episode is delivered and still outstanding. The previous check
 * proves it when its Notify Slack step, its plain-text fallback, or the marker step a suppressed
 * run leaves behind succeeded — the marker is what carries the receipt through quiet runs. A
 * scheduled watch success after that check started ended its episode, so it does not cover the
 * current one. An unreadable history is not proof, so the caller pages.
 */
async function pageOutstanding(env, fetchImpl, gh, lastScheduledSuccessStart) {
  const previous = await previousHealthCheck(env, fetchImpl, gh);
  if (!previous) return false;
  const previousStart = previous.runStartedAt ? Date.parse(previous.runStartedAt) : null;
  if (
    lastScheduledSuccessStart !== null &&
    previousStart !== null &&
    lastScheduledSuccessStart > previousStart
  )
    return false;
  const job = await jobOf(fetchImpl, gh, previous.jobsUrl, HEALTH_JOB);
  return [HEALTH_NOTIFY_STEP, HEALTH_FALLBACK_STEP, HEALTH_MARKER_STEP].some(
    name => job?.steps?.find(step => step.name === name)?.conclusion === 'success'
  );
}

/**
 * The last successful check before this attempt, and where its jobs are listed: an earlier
 * attempt of this run that succeeded (a re-run), else the newest successful run on main, from any
 * event. `null` on the first run, or when no successful run exists. This is the receipt source
 * only; the window's watermark stays on the scheduled lane.
 */
async function lastCheck(env, fetchImpl, gh) {
  if (env.GITHUB_RUN_ID) {
    const run = await getJson(fetchImpl, `${gh.api}/actions/runs/${env.GITHUB_RUN_ID}`, gh.headers);
    if ((run.run_attempt ?? 1) > 1) {
      const previous = await getJson(
        fetchImpl,
        `${gh.api}/actions/runs/${run.id}/attempts/${run.run_attempt - 1}`,
        gh.headers
      );
      if (previous.conclusion === 'success')
        return {
          startedAt: previous.run_started_at,
          jobsUrl: `${gh.api}/actions/runs/${run.id}/attempts/${previous.run_attempt}/jobs?filter=all&per_page=100`,
        };
    }
  }
  const last = await lastRun(fetchImpl, gh, WATCH_WORKFLOW, LAST_SUCCESS);
  return last
    ? {
        startedAt: last.run_started_at,
        jobsUrl: `${gh.api}/actions/runs/${last.id}/jobs?filter=all&per_page=100`,
      }
    : null;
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
 * A ledger line the script itself wrote: the runner's timestamp, the marker, and exactly the two
 * JSON fields. Arbitrary log text (a Slack payload echo, a Cloudflare value) cannot match it, and
 * JSON keeps a deployment id from ending the line.
 */
const LEDGER_LINE =
  /^\uFEFF?\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3,9}Z sts-watch-ledger: (\{.*\})$/;

/** The key of one ledger line, or null when it is not the exact shape the script writes. */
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
  return entry.key;
}

/**
 * The deployment keys the last check handled, from its job log (the only read-only record of a
 * step's output). Both `reported` and `acknowledged` count, so a quiet run carries its receipts
 * forward. `null` when the log cannot be read: the caller then repeats the overlap, which can page
 * twice but can never skip a deployment.
 */
async function handledKeys(fetchImpl, gh, jobsUrl) {
  try {
    const job = await jobOf(fetchImpl, gh, jobsUrl, WATCH_JOB);
    if (!job?.id) return null;
    const text = await getLogText(fetchImpl, gh, `${gh.api}/actions/jobs/${job.id}/logs`);
    if (text === null) return null;
    const keys = new Set();
    for (const line of text.split('\n')) {
      const key = ledgerEntry(line.replace(/\r$/, ''));
      if (key !== null) keys.add(key);
    }
    return keys;
  } catch {
    return null;
  }
}

/** The ledger of one check: every candidate it saw, reported or acknowledged (id-less ones except). */
export function ledgerEntries(candidates, found) {
  const reported = new Set(found.map(deploymentKey).filter(key => key !== null));
  return candidates
    .map(deploymentKey)
    .filter(key => key !== null)
    .map(key => ({ key, outcome: reported.has(key) ? 'reported' : 'acknowledged' }));
}

/** One watch run. Returns the outputs it writes: `found`, `clamped` and, when either, `payload`. */
export async function watch({ env, fetch: fetchImpl, now }) {
  requireEnv(env, ['CLOUDFLARE_TOKEN', 'GITHUB_TOKEN', 'GITHUB_REPOSITORY', 'GITHUB_RUN_ID']);
  const gh = github(env);
  // The window stays on the scheduled lane: a dispatch or a re-run never shortens it, so its
  // receipts can only suppress a deployment the window still contains. The ledger source below is
  // the newest successful check, whatever started it.
  const watermark = await lastRun(fetchImpl, gh, WATCH_WORKFLOW, LAST_SCHEDULE_SUCCESS);
  const lastStart = watermark?.run_started_at ? Date.parse(watermark.run_started_at) : null;
  const ledger = await lastCheck(env, fetchImpl, gh);
  const { since, clamped } = windowStart(
    now,
    lastStart,
    ledger?.startedAt ? Date.parse(ledger.startedAt) : null
  );

  const deployments = [];
  for (const [environment, script] of Object.entries(STS_SCRIPTS)) {
    const body = await getJson(
      fetchImpl,
      `https://api.cloudflare.com/client/v4/accounts/${CLOUDFLARE_ACCOUNT_ID}/workers/scripts/${script}/deployments`,
      { authorization: `Bearer ${env.CLOUDFLARE_TOKEN}` }
    );
    if (body.success !== true || !Array.isArray(body.result?.deployments)) {
      throw new Error(`Cloudflare deployments of ${script} could not be read`);
    }
    for (const deployment of body.result.deployments)
      deployments.push({ environment, script, deployment });
  }

  const created = new Date(since - RUN_LOOKBACK_MS).toISOString();
  const runs = [];
  for (const path of Object.keys(DEPLOY_WORKFLOWS)) {
    const file = path.split('/').pop();
    const list = await getJson(
      fetchImpl,
      `${gh.api}/actions/workflows/${file}/runs?created=%3E%3D${encodeURIComponent(created)}&per_page=100`,
      gh.headers
    );
    for (const run of runsToCheck(list.workflow_runs ?? [], since, env.GITHUB_REPOSITORY)) {
      const jobs = await getJson(
        fetchImpl,
        `${gh.api}/actions/runs/${run.id}/jobs?filter=all&per_page=100`,
        gh.headers
      );
      runs.push({ run, jobs: jobs.jobs ?? [] });
    }
  }

  const candidates = unexpectedDeployments(deployments, deployJobSpans(runs, now), since);
  const handled = ledger ? await handledKeys(fetchImpl, gh, ledger.jobsUrl) : new Set();
  if (ledger && handled === null)
    console.log(
      'the previous check log could not be read; a deployment in the overlap may be reported twice'
    );
  const found = candidates.filter(item => {
    const key = deploymentKey(item);
    return key === null || !handled?.has(key);
  });
  const entries = ledgerEntries(candidates, found);
  const acknowledged = entries.filter(entry => entry.outcome === 'acknowledged').length;
  const checked = deployments.filter(
    item => Date.parse(item.deployment.created_on) >= since
  ).length;
  console.log(
    `checked ${checked} deployment(s) since ${new Date(since).toISOString()} against ${runs.length} deploy run(s); unexpected: ${found.length}; acknowledged: ${acknowledged}${clamped ? '; window clamped to 7 days' : ''}`
  );
  for (const entry of entries) console.log(`${LEDGER_PREFIX}${JSON.stringify(entry)}`);
  if (clamped)
    console.log('::warning::The window was clamped to 7 days; older deployments were not checked.');
  const runUrl = `${env.GITHUB_SERVER_URL ?? 'https://github.com'}/${env.GITHUB_REPOSITORY}/actions/runs/${env.GITHUB_RUN_ID}`;
  const outputs = { found: String(found.length), clamped: String(clamped) };
  if (found.length > 0 || clamped)
    outputs.payload = JSON.stringify(slackPayload({ found, clamped, since }, runUrl));
  return outputs;
}

/** One health run. `notify` pages; `alreadyPaged` carries the receipt through a quiet run. */
export async function health({ env, fetch: fetchImpl, now }) {
  requireEnv(env, ['GITHUB_TOKEN', 'GITHUB_REPOSITORY']);
  const gh = github(env);
  const workflow = await getJson(
    fetchImpl,
    `${gh.api}/actions/workflows/${WATCH_WORKFLOW}`,
    gh.headers
  );
  const last = await lastRun(fetchImpl, gh, WATCH_WORKFLOW, LAST_SCHEDULE_SUCCESS);
  const lastStart = last?.run_started_at ? Date.parse(last.run_started_at) : null;
  const stale = isStale(now, lastStart, Date.parse(workflow.created_at));
  const outstanding = stale ? await pageOutstanding(env, fetchImpl, gh, lastStart) : false;
  const notify = stale && !outstanding;
  const alreadyPaged = stale && outstanding;
  console.log(
    `last successful scheduled watch run on main: ${last?.run_started_at ?? 'none'}; stale: ${stale}; page now: ${notify}; page outstanding: ${alreadyPaged}`
  );
  return { stale: String(stale), notify: String(notify), alreadyPaged: String(alreadyPaged) };
}

/**
 * The outputs of a health run that could not decide. It stays quiet when a page is outstanding and
 * leaves the marker step to carry that; otherwise it pages. An unreadable history pages, because a
 * missing receipt must not silence the episode.
 */
export async function healthFailure({ env, fetch: fetchImpl }) {
  const server = env.GITHUB_SERVER_URL ?? 'https://github.com';
  const runUrl = `${server}/${env.GITHUB_REPOSITORY}/actions/runs/${env.GITHUB_RUN_ID}`;
  try {
    const gh = github(env);
    const last = await lastRun(fetchImpl, gh, WATCH_WORKFLOW, LAST_SCHEDULE_SUCCESS);
    const lastStart = last?.run_started_at ? Date.parse(last.run_started_at) : null;
    if (await pageOutstanding(env, fetchImpl, gh, lastStart)) return { alreadyPaged: 'true' };
  } catch {
    // Unreadable history: page.
  }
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
      // so the next run repeats its window, and health pages once when the outage crosses 45
      // minutes. Health's own failure is paged here unless the previous run already paged it.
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
