#!/usr/bin/env node
// The commit of the deployment that serves an environment, for the app gate.
//
// The stage job stamps every deployment it creates with `-m kiloCommitSha=<sha>`
// and a promotion moves the project's aliases to that deployment. This script
// reads back what Vercel actually serves so the gate diffs an app's inputs from
// its live deployment instead of from a release record a workflow wrote.
//
// Resolution never asks for "the newest deployment": a dashboard rollback or a
// promote that is still settling leaves an older deployment serving traffic,
// and diffing from the wrong (newer) commit could skip a stage that must happen.
//
// Serving is proved by a domain, never by an alias list: a deployment counts as
// serving only when a real domain of the environment resolves to it through
// `GET /v13/deployments/{idOrUrl}` (the documented lookup by id or hostname).
// An empty or stale `alias` list on a deployment proves nothing.
//
// - production: `GET /v9/projects/{idOrName}` returns `targets.production`, the
//   deployment the project's production target points at. The verified,
//   non-redirecting production domains of the project
//   (`GET /v9/projects/{idOrName}/domains`) all have to resolve to it, and the
//   deployment has to agree on project, `target: "production"` and `READY`.
// - any other environment: it is a custom environment.
//   `GET /v9/projects/{idOrName}/custom-environments` returns the environment
//   with its `domains`; each verified, non-redirecting domain of that
//   environment has to resolve to one `READY` deployment of the same project and
//   the same custom environment id.
//
// Two further checks say whether the build still matches the project:
// - a project environment variable for that target changed after the serving
//   deployment was created (`GET /v10/projects/{idOrName}/env`, metadata only:
//   timestamps and targets; the value is never requested or read);
// - the project itself changed after the serving deployment was created (the
//   project `updatedAt`). A production deployment whose own succeeded `promote`
//   alias request explains a tightly bounded `updatedAt` bump is discounted; any
//   other project change, including a pre-promote settings edit, a late edit, a
//   rollback, a different deployment, a failed alias job, or a custom
//   environment, still stages the app with `project-changed-after-live`.
// Either one stages the app.
//
// Two configuration changes leave no timestamp this selector can see: a deleted
// environment variable, and a variable shared from the team rather than stored
// on the project. A build can therefore predate them without being noticed;
// redeploy from the Vercel dashboard, or push any commit touching the app, to
// rebuild with the current configuration.
//
// The commit is the deployment's `meta.kiloCommitSha`, which this pipeline sets
// at upload. A deployment without it (created by hand, or by a workflow that
// does not stamp) is not attributed. When Vercel also recorded
// `meta.githubCommitSha`, it has to name the same commit.
//
// The deployment also has to have been built by the staging workflow revision
// that is running now: `meta.kiloWorkflowSha` must equal the fingerprint this
// script is given. The stamp covers the reusable `stage-vercel-deployment.yml`
// and its CLI installer at the caller's workflow revision, not the candidate
// checkout. A CLI pin change or rollback makes deployments stamped by a
// different workflow revision ineligible. A missing or different stamp or no
// fingerprint yields no commit.
//
// Any missing deployment, unreadable response, disagreement, state other than
// `READY`, missing domain, missing or different workflow stamp, or commit that
// is not a 40-character SHA yields no commit on stdout and exit status 0, so the
// caller stages the app. Only a usage error exits 2.
//
// Usage: node scripts/vercel-live-commit.mjs --project <idOrName> --environment <env>
//          --workflow-sha <sha256 fingerprint of the running stage workflow>
// Environment: VERCEL_PROJECT_TOKEN (required), VERCEL_ORG_ID (team, optional).
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const COMMIT = /^[0-9a-f]{40}$/;
// The workflow fingerprint is a sha512 hex digest (128 chars; legacy 64-char sha256 accepted during rollout).
const FINGERPRINT = /^[0-9a-f]{64}(?:[0-9a-f]{64})?$/;

// One page per 100 entries, five pages per list: a project with more has a
// shape this selector does not understand, and staging (no commit) is safe.
const PAGE = 100;
const MAX_PAGES = 5;

const text = value => (typeof value === 'string' ? value : '');
const targets = env => {
  const target = env?.target;
  if (Array.isArray(target)) return target.map(text).filter(Boolean);
  return text(target) ? [text(target)] : [];
};
const isNumber = value => typeof value === 'number' && Number.isFinite(value);

/** Whether a deployment is the serving deployment and which commit it built. */
function deploymentCommit(deployment, expected) {
  if (!deployment || typeof deployment !== 'object') {
    return { sha: '', reason: 'deployment-unreadable' };
  }
  if (expected.id && text(deployment.id) !== expected.id) {
    return { sha: '', reason: 'deployment-id-mismatch' };
  }
  if (expected.projectId && text(deployment.projectId) !== expected.projectId) {
    return { sha: '', reason: 'deployment-project-mismatch' };
  }
  if (
    expected.customEnvironmentId &&
    text(deployment.customEnvironment?.id) !== expected.customEnvironmentId
  ) {
    return { sha: '', reason: 'deployment-custom-environment-mismatch' };
  }
  if (expected.target && text(deployment.target) !== expected.target) {
    return { sha: '', reason: 'deployment-target-mismatch' };
  }
  if (text(deployment.readyState) !== 'READY') {
    return { sha: '', reason: `deployment-not-ready:${text(deployment.readyState) || 'unknown'}` };
  }
  const sha = text(deployment.meta?.kiloCommitSha).trim();
  if (!COMMIT.test(sha)) {
    return { sha: '', reason: sha ? 'live-commit-not-a-sha' : 'no-live-commit' };
  }
  const github = text(deployment.meta?.githubCommitSha).trim();
  if (github && github !== sha) {
    return { sha: '', reason: 'deployment-github-commit-mismatch' };
  }
  const workflow = text(deployment.meta?.kiloWorkflowSha).trim();
  if (!workflow) return { sha: '', reason: 'workflow-stamp-missing' };
  if (workflow !== expected.workflowSha) {
    return { sha: '', reason: 'workflow-stamp-mismatch' };
  }
  return { sha, reason: 'live-commit' };
}

// A production domain serves the app: verified, not a redirect, not scoped to a
// branch or a custom environment.
const servesProduction = domain =>
  domain?.verified === true &&
  !text(domain.redirect) &&
  !text(domain.gitBranch) &&
  !text(domain.customEnvironmentId);

// A custom environment's domain serves that environment.
const servesCustomEnvironment = (domain, custom) => {
  if (domain?.verified !== true || text(domain.redirect)) return false;
  const owner = text(domain.customEnvironmentId);
  return !owner || owner === custom.id;
};

async function readDomainPages({ project, query, read }) {
  const domains = [];
  let since = null;
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const params = new URLSearchParams(query);
    if (since) params.set('since', String(since));
    params.set('limit', String(PAGE));
    const body = await read(
      `/v9/projects/${encodeURIComponent(project)}/domains?${params.toString()}`
    );
    if (body.error) return { error: body.error };
    if (!Array.isArray(body.value?.domains)) return { error: 'domains-unreadable' };
    domains.push(...body.value.domains);
    const next = body.value.pagination?.next;
    if (!isNumber(next)) return { domains };
    since = next;
  }
  return { error: 'domains-pagination-exceeded' };
}

async function readEnvironmentVariables({ project, read }) {
  const body = await read(`/v10/projects/${encodeURIComponent(project)}/env`);
  if (body.error) return { error: body.error };
  const envs = Array.isArray(body.value) ? body.value : body.value?.envs;
  if (!Array.isArray(envs)) return { error: 'env-unreadable' };
  return { envs };
}

// Whether an environment variable row is project configuration. Vercel-managed
// system variables are not: their timestamps can move without any build input
// changing, and their values come from the platform either way.
const isConfigurationVariable = env => env?.system !== true && text(env?.type) !== 'system';

// The newest change to an environment variable that applies to `matches`.
function newestEnvironmentChange(envs, matches) {
  let newest = 0;
  for (const env of envs) {
    if (!isConfigurationVariable(env) || !matches(env)) continue;
    for (const stamp of [env?.updatedAt, env?.createdAt]) {
      if (isNumber(stamp) && stamp > newest) newest = stamp;
    }
  }
  return newest;
}

// How long after a promotion request Vercel may still move `updatedAt` for that
// promotion itself. A later `updatedAt` is a real settings change.
const PROMOTE_COMPLETION_WINDOW_MS = 60_000;

// Whether `lastAliasRequest` records a settled promotion of `deployment`. Only a
// succeeded (or status-omitted) `promote` requested after the deployment was
// created and no later than the observed project update explains `updatedAt`.
function isPromotionOfLiveDeployment(project, deployment) {
  if (text(deployment?.target) !== 'production') return false;
  const request = project?.lastAliasRequest;
  if (!request || typeof request !== 'object') return false;
  if (text(request.type) !== 'promote') return false;
  const deploymentId = text(deployment.id);
  if (!deploymentId || text(request.toDeploymentId) !== deploymentId) return false;
  const status = text(request.jobStatus).toLowerCase();
  if (status && status !== 'succeeded') return false;
  if (!isNumber(request.requestedAt)) return false;
  if (request.requestedAt < deployment.createdAt) return false;
  // A project update strictly before the promotion request is a real settings
  // change that happened before the promotion, not the promotion itself.
  if (project.updatedAt < request.requestedAt) return false;
  return project.updatedAt - request.requestedAt <= PROMOTE_COMPLETION_WINDOW_MS;
}

// A project setting changed after the live build. A matching promotion of a
// production deployment discounts the promotion's own `updatedAt` bump; every
// other change stages again with `project-changed-after-live`.
function projectChangedAfterLive(project, deployment) {
  if (!isNumber(project?.updatedAt) || !isNumber(deployment?.createdAt)) return false;
  if (project.updatedAt <= deployment.createdAt) return false;
  return !isPromotionOfLiveDeployment(project, deployment);
}

const environmentChangedAfterLive = (envs, deployment, matches) => {
  if (!isNumber(deployment?.createdAt)) return true;
  return newestEnvironmentChange(envs, matches) > deployment.createdAt;
};

// The project's production target, proved by the production domains it serves.
async function productionCommit({ project, read, workflowSha }) {
  const body = await read(`/v9/projects/${encodeURIComponent(project)}`);
  if (body.error) return { sha: '', reason: `read-failed:${body.error}` };
  const projectBody = body.value;

  const target = projectBody?.targets?.production;
  const id = text(target?.id);
  if (!id) return { sha: '', reason: 'no-production-target' };
  const state = text(target.readyState);
  if (state !== 'READY') {
    return { sha: '', reason: `production-target-not-ready:${state || 'unknown'}` };
  }

  const resolved = await read(`/v13/deployments/${encodeURIComponent(id)}`);
  if (resolved.error) return { sha: '', reason: `read-failed:${resolved.error}` };
  const deployment = resolved.value;
  const committed = deploymentCommit(deployment, {
    id,
    projectId: text(projectBody.id),
    target: 'production',
    workflowSha,
  });
  if (!committed.sha) return committed;

  const domains = await readDomainPages({
    project,
    query: { production: 'true', redirects: 'false', verified: 'true' },
    read,
  });
  if (domains.error) return { sha: '', reason: `read-failed:${domains.error}` };
  const serving = domains.domains.filter(servesProduction);
  if (serving.length === 0) return { sha: '', reason: 'no-production-domain' };
  for (const domain of serving) {
    const served = await read(`/v13/deployments/${encodeURIComponent(domain.name)}`);
    if (served.error) return { sha: '', reason: `read-failed:${served.error}` };
    if (text(served.value?.id) !== id) {
      return { sha: '', reason: `production-domain-mismatch:${domain.name}` };
    }
  }

  const environment = await readEnvironmentVariables({ project, read });
  if (environment.error) return { sha: '', reason: `read-failed:${environment.error}` };
  if (
    environmentChangedAfterLive(environment.envs, deployment, env =>
      targets(env).includes('production')
    )
  ) {
    return { sha: '', reason: 'environment-changed-after-live' };
  }
  if (projectChangedAfterLive(projectBody, deployment)) {
    return { sha: '', reason: 'project-changed-after-live' };
  }
  return { sha: committed.sha, reason: 'production-deployment' };
}

// The current deployment of a custom environment, proved by the environment's
// own domains.
async function customEnvironmentCommit({ project, environment, read, workflowSha }) {
  const body = await read(`/v9/projects/${encodeURIComponent(project)}`);
  if (body.error) return { sha: '', reason: `read-failed:${body.error}` };
  const projectBody = body.value;

  const listed = await read(`/v9/projects/${encodeURIComponent(project)}/custom-environments`);
  if (listed.error) return { sha: '', reason: `read-failed:${listed.error}` };
  const environments = Array.isArray(listed.value?.environments) ? listed.value.environments : [];
  const custom = environments.find(
    candidate =>
      candidate && (text(candidate.slug) === environment || text(candidate.id) === environment)
  );
  if (!custom) return { sha: '', reason: 'no-custom-environment' };
  if (!text(custom.id)) return { sha: '', reason: 'custom-environment-id-missing' };

  const domains = (Array.isArray(custom.domains) ? custom.domains : []).filter(domain =>
    servesCustomEnvironment(domain, custom)
  );
  if (domains.length === 0) return { sha: '', reason: 'no-custom-environment-domain' };

  let serving = null;
  for (const domain of domains) {
    const resolved = await read(`/v13/deployments/${encodeURIComponent(domain.name)}`);
    if (resolved.error) return { sha: '', reason: `read-failed:${resolved.error}` };
    const deployment = resolved.value;
    const committed = deploymentCommit(deployment, {
      projectId: text(projectBody.id),
      customEnvironmentId: text(custom.id),
      workflowSha,
    });
    if (!committed.sha) {
      // Name the domain whose deployment did not match, not only the cause.
      return { sha: '', reason: `${committed.reason}:${domain.name}` };
    }
    if (serving && text(deployment.id) !== text(serving.id)) {
      return { sha: '', reason: `custom-environment-ambiguous:${domain.name}` };
    }
    serving = deployment;
  }

  // A deployment that has since been promoted serves production, not this
  // environment, whatever the environment's domain still says.
  if (text(serving?.target) === 'production') {
    return { sha: '', reason: 'custom-environment-deployment-promoted' };
  }

  const environmentVariables = await readEnvironmentVariables({ project, read });
  if (environmentVariables.error) {
    return { sha: '', reason: `read-failed:${environmentVariables.error}` };
  }
  if (
    environmentChangedAfterLive(
      environmentVariables.envs,
      serving,
      env =>
        (Array.isArray(env?.customEnvironmentIds) &&
          env.customEnvironmentIds.map(text).includes(text(custom.id))) ||
        targets(env).includes(text(custom.id)) ||
        targets(env).includes(text(custom.slug))
    )
  ) {
    return { sha: '', reason: 'environment-changed-after-live' };
  }
  if (projectChangedAfterLive(projectBody, serving)) {
    return { sha: '', reason: 'project-changed-after-live' };
  }
  return deploymentCommit(serving, { workflowSha });
}

/**
 * The commit the given environment serves, or an empty commit with the reason.
 * `get(path)` performs one authenticated API read and returns its JSON body; a
 * read that throws, or a body that is not the documented shape, yields no
 * commit and the caller stages that app. `workflowSha` is the sha256 of the
 * staging workflow that is running: a deployment built by another revision does
 * not name a commit the caller may diff from.
 */
export async function liveCommit({ project, environment, get, workflowSha }) {
  if (!project) return { sha: '', reason: 'no-project' };
  if (!FINGERPRINT.test(String(workflowSha ?? ''))) {
    return { sha: '', reason: 'no-workflow-fingerprint' };
  }
  const read = async path => {
    try {
      return { value: await get(path) };
    } catch (error) {
      return { error: `${path}: ${error?.message ?? error}` };
    }
  };
  if (environment === 'production') {
    return productionCommit({ project, read, workflowSha });
  }
  return customEnvironmentCommit({ project, environment, read, workflowSha });
}

async function main(argv) {
  const options = {};
  for (let index = 0; index < argv.length; index += 1) {
    if (!argv[index].startsWith('--')) continue;
    const name = argv[index].slice(2);
    const value = argv[index + 1];
    if (value !== undefined && !value.startsWith('--')) {
      options[name] = value;
      index += 1;
    }
  }

  const project = options.project ?? '';
  const environment = options.environment ?? 'production';
  const workflowSha = options['workflow-sha'] ?? '';
  const token = process.env.VERCEL_PROJECT_TOKEN ?? '';
  if (!project || !token || !FINGERPRINT.test(workflowSha)) {
    console.error(
      'usage: vercel-live-commit.mjs --project <idOrName> --environment <env> --workflow-sha <sha256> (needs VERCEL_PROJECT_TOKEN)'
    );
    return 2;
  }

  const team = process.env.VERCEL_ORG_ID
    ? `teamId=${encodeURIComponent(process.env.VERCEL_ORG_ID)}`
    : '';
  const get = async path => {
    const separator = path.includes('?') ? '&' : '?';
    const url = `https://api.vercel.com${path}${team ? `${separator}${team}` : ''}`;
    const response = await fetch(url, {
      headers: { authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(15000),
    });
    if (!response.ok) throw new Error(`http ${response.status} for ${path}`);
    return response.json();
  };

  let live;
  try {
    live = await liveCommit({ project, environment, get, workflowSha });
  } catch (error) {
    console.error(`live read failed: ${error?.message ?? error}`);
    return 0;
  }

  console.error(`live ${environment}: ${live.reason}${live.sha ? ` (${live.sha})` : ''}`);
  if (live.sha) process.stdout.write(`${live.sha}\n`);
  return 0;
}

// A checkout reached through a symlink has a different argv path from the
// module's real path; compare the real paths so the script still runs.
const real = path => {
  try {
    return realpathSync(path);
  } catch {
    return '';
  }
};
if (real(process.argv[1]) === real(fileURLToPath(import.meta.url))) {
  process.exitCode = await main(process.argv.slice(2));
}
