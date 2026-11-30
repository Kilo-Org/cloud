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
// The current project settings must match the snapshot of the exact serving
// deployment. The list API exposes its build root, which the detail API does
// not. The detail API exposes the environment keys captured for the build and
// runtime. Compare those keys with the complete project and linked team variable
// inventories for this environment. Record creation/update times detect edits
// that keep the same key. Never request decrypted values or use them.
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
// The workflow fingerprint is a sha256 hex digest of the staging workflow.
const FINGERPRINT = /^[0-9a-f]{64}$/;

// One page per 100 entries, five pages per list: a project with more has a
// shape this selector does not understand, and staging (no commit) is safe.
const PAGE = 100;
const MAX_PAGES = 5;

const text = value => (typeof value === 'string' ? value : '');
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

const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const timestamp = value => Number.isSafeInteger(value) && value > 0;
const names = value => Array.isArray(value) && value.every(name => text(name) !== '');

// Require the documented build settings on both sides. In particular, a
// missing root directory is not evidence that Vercel built from the root.
const BUILD_SETTINGS = [
  'buildCommand',
  'framework',
  'installCommand',
  'outputDirectory',
  'rootDirectory',
];

async function buildSettingsDifference(project, deployment, read) {
  if (!text(project.id) || !text(deployment.id) || !timestamp(deployment.createdAt)) {
    return 'build-settings-unreadable';
  }
  const query = new URLSearchParams({
    projectId: project.id,
    since: String(deployment.createdAt - 1),
    until: String(deployment.createdAt + 1),
  });
  const body = await read(`/v7/deployments?${query}`);
  if (body.error) return `read-failed:${body.error}`;
  // Never use the newest deployment, even if the exact deployment is absent.
  const matches = Array.isArray(body.value?.deployments)
    ? body.value.deployments.filter(row => row?.uid === deployment.id)
    : [];
  const [snapshot] = matches;
  if (
    matches.length !== 1 ||
    snapshot.projectId !== project.id ||
    snapshot.createdAt !== deployment.createdAt ||
    !isRecord(snapshot.projectSettings)
  ) {
    return 'build-settings-unreadable';
  }

  const settings = snapshot.projectSettings;
  for (const key of BUILD_SETTINGS) {
    if (project[key] !== null && typeof project[key] !== 'string')
      return 'build-settings-unreadable';
    if (settings[key] !== null && typeof settings[key] !== 'string')
      return 'build-settings-unreadable';
    if (project[key] !== settings[key]) return 'build-settings-changed';
  }
  if (!text(project.nodeVersion) || !text(settings.nodeVersion)) return 'build-settings-unreadable';
  if (project.nodeVersion !== settings.nodeVersion) return 'build-settings-changed';
  for (const [key, type] of [
    ['sourceFilesOutsideRootDirectory', 'boolean'],
    ['commandForIgnoringBuildStep', 'string'],
  ]) {
    if (project[key] === undefined && settings[key] === undefined) continue;
    if (typeof project[key] !== type && !(type === 'string' && project[key] === null)) {
      return 'build-settings-unreadable';
    }
    if (typeof settings[key] !== type && !(type === 'string' && settings[key] === null)) {
      return 'build-settings-unreadable';
    }
    if (project[key] !== settings[key]) return 'build-settings-changed';
  }
  return '';
}

const cursor = value =>
  timestamp(value) ||
  (typeof value === 'string' && /^\d+$/.test(value) && timestamp(Number(value)));

const envPage = (page, count) =>
  page?.count === count &&
  (page.next === null || cursor(page.next)) &&
  (page.prev === null || cursor(page.prev));

async function readSharedEnv(project, read) {
  const rows = [];
  const query = new URLSearchParams({ projectId: project, decrypt: 'false' });
  let until;
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const body = await read(`/v1/env?${query}`);
    if (body.error) return { error: `read-failed:${body.error}` };
    const list = body.value;
    if (
      !Array.isArray(list?.data) ||
      !envPage(list.pagination, list.data.length) ||
      (until === undefined && list.pagination.prev !== null)
    ) {
      break;
    }
    for (const row of list.data) {
      if (!names(row?.projectId)) return { error: 'environment-unreadable' };
      if (!row.projectId.includes(project)) continue;
      if (row.deletedAt != null) {
        if (!timestamp(row.deletedAt)) return { error: 'environment-unreadable' };
        continue;
      }
      rows.push(row);
    }
    const next = list.pagination.next;
    if (next === null) return { rows };
    if (until !== undefined && Number(next) >= until) break;
    // Vercel's shared list pages to older records through `until`.
    until = Number(next);
    query.set('until', String(next));
  }
  return { error: 'environment-unreadable' };
}

async function environmentDifference(project, deployment, custom, read) {
  if (!names(deployment.env) || !names(deployment.build?.env)) return 'environment-unreadable';
  const body = await read(`/v10/projects/${encodeURIComponent(project)}/env?decrypt=false`);
  if (body.error) return `read-failed:${body.error}`;
  const list = body.value;
  if (
    !Array.isArray(list?.envs) ||
    (list.hiddenProductionEnvCount !== undefined && list.hiddenProductionEnvCount !== 0) ||
    (list.pagination === undefined
      ? list.hiddenProductionEnvCount !== 0
      : !envPage(list.pagination, list.envs.length) ||
        list.pagination.next !== null ||
        list.pagination.prev !== null)
  ) {
    return 'environment-unreadable';
  }
  const shared = await readSharedEnv(project, read);
  if (shared.error) return shared.error;

  const built = new Set([...deployment.env, ...deployment.build.env]);
  const localKeys = new Set();
  const sharedKeys = new Set();
  for (const [rows, keys, isShared] of [
    [list.envs, localKeys, false],
    [shared.rows, sharedKeys, true],
  ]) {
    for (const env of rows) {
      const customIds = env?.customEnvironmentIds === undefined ? [] : env.customEnvironmentIds;
      const allCustom = isShared && env?.applyToAllCustomEnvironments === true;
      const target = typeof env?.target === 'string' ? [env.target] : env?.target;
      const targetNames = target === undefined && (customIds?.length || allCustom) ? [] : target;
      if (
        !text(env?.key) ||
        !['encrypted', 'plain', 'secret', 'sensitive', 'system'].includes(env.type) ||
        !names(customIds) ||
        !names(targetNames) ||
        (!customIds.length && !targetNames.length && !allCustom) ||
        targetNames.some(name => !['development', 'preview', 'production'].includes(name)) ||
        (env.system !== undefined && typeof env.system !== 'boolean') ||
        (env.gitBranch != null && typeof env.gitBranch !== 'string') ||
        (env.applyToAllCustomEnvironments !== undefined &&
          (!isShared || typeof env.applyToAllCustomEnvironments !== 'boolean'))
      ) {
        return 'environment-unreadable';
      }
      const applies = custom
        ? allCustom || customIds.includes(custom.id)
        : targetNames.includes('production');
      if (!applies) continue;
      // Vercel resolves a project-level variable before its shared namesake.
      if (isShared && localKeys.has(env.key)) continue;
      if (env.gitBranch || keys.has(env.key)) return 'environment-unreadable';
      keys.add(env.key);
      if (env.system === true || env.type === 'system') continue;
      if (
        !timestamp(env.createdAt) ||
        (env.updatedAt !== undefined &&
          (!timestamp(env.updatedAt) || env.updatedAt < env.createdAt))
      ) {
        return 'environment-unreadable';
      }
      // Even with identical names and targets, a newer record may mean a value edit.
      if ((env.updatedAt ?? env.createdAt) >= deployment.createdAt) return 'environment-changed';
    }
  }
  if (localKeys.size + sharedKeys.size !== built.size) return 'environment-changed';
  for (const keys of [localKeys, sharedKeys]) {
    for (const key of keys) if (!built.has(key)) return 'environment-changed';
  }
  // Deployment key lists do not name the record that supplied a value. An
  // older shared row could have been shadowed by a project row since removed.
  return sharedKeys.size > 0 ? 'environment-source-unverified' : '';
}

async function buildDifference(project, deployment, custom, read) {
  return (
    (await buildSettingsDifference(project, deployment, read)) ||
    environmentDifference(project.id, deployment, custom, read)
  );
}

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

  const difference = await buildDifference(projectBody, deployment, null, read);
  if (difference) return { sha: '', reason: difference };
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

  const difference = await buildDifference(projectBody, serving, custom, read);
  if (difference) return { sha: '', reason: difference };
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
    return response.json().catch(() => {
      throw new Error('invalid JSON');
    });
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
