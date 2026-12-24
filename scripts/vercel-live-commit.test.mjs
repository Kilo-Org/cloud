// The app gate reads what Vercel serves. These fixtures are the response shapes
// of the endpoints the selector reads, so the behaviour is tested against the
// bodies it will really see:
// - GET /v9/projects/{idOrName}
//   https://vercel.com/docs/rest-api/projects/find-a-project-by-id-or-name
//   `targets` maps a target name to the deployment currently assigned to it;
//   `updatedAt` is the project's last update.
// - GET /v13/deployments/{idOrUrl}
//   https://vercel.com/docs/rest-api/deployments/get-a-deployment-by-id-or-url
//   Ready state, target, project, custom environment and `meta`. The deployment
//   list endpoint (GET /v7/deployments) returns no alias at all, which is why
//   the selector never reads it.
// - GET /v9/projects/{idOrName}/domains
//   https://vercel.com/docs/rest-api/projects/retrieve-project-domains-by-project-by-id-or-name
//   `{ domains: [{ name, verified, redirect, gitBranch, customEnvironmentId }],
//   pagination: { count, next, prev } }`. Serving is proved through these.
// - GET /v9/projects/{idOrName}/custom-environments
//   https://vercel.com/docs/rest-api/environment/retrieve-custom-environments
//   `environments[].{ id, slug, domains }`.
// - GET /v10/projects/{idOrName}/env
//   https://vercel.com/docs/rest-api/projects/retrieve-the-environment-variables-of-a-project-by-id-or-name
//   `{ envs: [{ key, target, customEnvironmentIds, createdAt, updatedAt }] }`,
//   metadata only: the selector never asks for `decrypt=true`.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { liveCommit as selectorCommit } from './vercel-live-commit.mjs';

const SHA = 'c0ffee'.repeat(6) + 'c0ff';
const OLDER = 'a11ce'.repeat(8);
const NEWER = 'b0b'.repeat(13) + 'b';
// The fingerprint of the stage workflow a test run assumes is running.
const WORKFLOW = 'f00dface'.repeat(8);
const OTHER_WORKFLOW = 'deadbeef'.repeat(8);

// Every call supplies the running workflow's fingerprint, as the CLI does; a
// test that exercises the stamp overrides it.
const liveCommit = args => selectorCommit({ workflowSha: WORKFLOW, ...args });

// One API read per route. A route matches an exact path or a path with a query;
// the value is the body, an array of successive bodies, or a function of the
// path. A path with no route is a read failure, like an HTTP error.
function api(routes) {
  const calls = [];
  const get = async path => {
    calls.push(path);
    const key = Object.keys(routes).find(route => path === route || path.startsWith(`${route}?`));
    if (!key) throw new Error('http 404');
    let route = routes[key];
    if (Array.isArray(route)) route = route.length > 1 ? route.shift() : route[0];
    return structuredClone(typeof route === 'function' ? route(path) : route);
  };
  return { get, calls };
}

// GET /v9/projects/{idOrName}
function project({
  id = 'prj_app',
  targets = {},
  updatedAt = 1_000,
  lastAliasRequest = null,
} = {}) {
  return { id, name: 'kilocode-app', updatedAt, lastAliasRequest, targets };
}

// The deployment object in `targets.production` and in GET /v13/deployments.
// Its `alias` list is empty: nothing in these tests is proved by an alias, only
// by a verified domain that resolves to the deployment. Its `kiloWorkflowSha`
// names the stage workflow revision that built it; `workflowSha: null` omits it.
function deployment({ id, sha = SHA, githubCommitSha, workflowSha = WORKFLOW, ...rest }) {
  return {
    id,
    projectId: 'prj_app',
    name: 'kilocode-app',
    url: `${id}.vercel.app`,
    readyState: 'READY',
    target: 'production',
    createdAt: 2_000,
    alias: [],
    customEnvironment: null,
    meta: {
      ...(sha ? { kiloCommitSha: sha } : {}),
      ...(githubCommitSha ? { githubCommitSha } : {}),
      ...(workflowSha ? { kiloWorkflowSha: workflowSha } : {}),
    },
    ...rest,
  };
}

const target = ({ id, readyState = 'READY' }) => ({ id, readyState });

function domain(name, rest = {}) {
  return {
    name,
    apexName: name.split('.').slice(-2).join('.'),
    projectId: 'prj_app',
    verified: true,
    redirect: null,
    redirectStatusCode: null,
    gitBranch: null,
    customEnvironmentId: null,
    ...rest,
  };
}

const domainsPage = (domains, next = null) => ({
  domains,
  pagination: { count: domains.length, next, prev: null },
});

const environment = (
  key,
  { target: targetValue = ['production'], updatedAt = 500, createdAt = 100, ...rest } = {}
) => ({
  key,
  type: 'plain',
  target: targetValue,
  customEnvironmentIds: [],
  createdAt,
  updatedAt,
  ...rest,
});

const envs = list => ({ envs: list });

// A production environment whose target, deployment, domain and env reads all
// agree on SHA unless a test overrides one of them.
function productionRoutes({
  serving = deployment({ id: 'dpl_serving' }),
  domains = [domain('kilocode.ai')],
  env = envs([]),
  projectBody = project({ targets: { production: target({ id: 'dpl_serving' }) } }),
} = {}) {
  const routes = {
    '/v9/projects/prj_app': projectBody,
    '/v9/projects/prj_app/domains': domainsPage(domains),
    '/v10/projects/prj_app/env': env,
  };
  if (serving) routes[`/v13/deployments/${serving.id}`] = serving;
  for (const entry of domains) routes[`/v13/deployments/${entry.name}`] = serving;
  return routes;
}

test('production is proved by a verified domain, not by an alias list', async () => {
  // The serving deployment names no alias at all: only its verified production
  // domain can prove that it serves the environment.
  const routes = productionRoutes();
  const { get, calls } = api(routes);

  assert.deepEqual(await liveCommit({ project: 'prj_app', environment: 'production', get }), {
    sha: SHA,
    reason: 'production-deployment',
  });
  assert.deepEqual(calls, [
    '/v9/projects/prj_app',
    '/v13/deployments/dpl_serving',
    '/v9/projects/prj_app/domains?production=true&redirects=false&verified=true&limit=100',
    '/v13/deployments/kilocode.ai',
    '/v10/projects/prj_app/env',
  ]);
  assert.ok(!calls.some(call => call.includes('/v7/deployments')));
});

test('a target with no verified production domain proves nothing', async () => {
  // The deployment is READY and the target names it, but no domain that the
  // project actually serves on resolves to it: preview, redirect and unverified
  // domains do not count, so the app stages.
  const routes = productionRoutes({
    domains: [
      domain('preview.kilocode.ai', { gitBranch: 'main' }),
      domain('www.kilocode.ai', { redirect: 'kilocode.ai' }),
      domain('pending.kilocode.ai', { verified: false }),
      domain('staging.kilocode.ai', { customEnvironmentId: 'env_stg' }),
    ],
  });
  assert.deepEqual(
    await liveCommit({ project: 'prj_app', environment: 'production', get: api(routes).get }),
    {
      sha: '',
      reason: 'no-production-domain',
    }
  );

  const empty = productionRoutes({ domains: [] });
  assert.deepEqual(
    await liveCommit({ project: 'prj_app', environment: 'production', get: api(empty).get }),
    {
      sha: '',
      reason: 'no-production-domain',
    }
  );
});

test('a rollback is read from the older deployment that now serves production', async () => {
  // The dashboard rolled production back: the target names the older deployment
  // and the production domain resolves to it, while a newer deployment is still
  // READY elsewhere.
  const older = deployment({ id: 'dpl_older', sha: OLDER });
  const routes = productionRoutes({
    serving: older,
    projectBody: project({ targets: { production: target({ id: 'dpl_older' }) } }),
  });
  routes['/v13/deployments/dpl_newer'] = deployment({ id: 'dpl_newer', sha: NEWER });
  const { get, calls } = api(routes);

  assert.equal(
    (await liveCommit({ project: 'prj_app', environment: 'production', get })).sha,
    OLDER
  );
  assert.equal(calls.includes('/v13/deployments/dpl_newer'), false);
});

test('a production domain that serves another deployment stages the app', async () => {
  const routes = productionRoutes();
  routes['/v13/deployments/kilocode.ai'] = deployment({ id: 'dpl_other' });
  assert.deepEqual(
    await liveCommit({ project: 'prj_app', environment: 'production', get: api(routes).get }),
    {
      sha: '',
      reason: 'production-domain-mismatch:kilocode.ai',
    }
  );
});

test('domain pages are read to the end', async () => {
  const routes = productionRoutes({
    domains: [domain('kilocode.ai')],
  });
  routes['/v9/projects/prj_app/domains'] = [
    domainsPage([domain('kilocode.ai')], 3_000),
    domainsPage([domain('www.kilocode.ai')]),
  ];
  routes['/v13/deployments/www.kilocode.ai'] = deployment({ id: 'dpl_serving' });
  const { get, calls } = api(routes);

  assert.equal((await liveCommit({ project: 'prj_app', environment: 'production', get })).sha, SHA);
  assert.ok(calls.some(call => call.includes('since=3000')));
});

test('production stages when it cannot read a serving fact', async () => {
  const routes = productionRoutes();
  for (const [missing, reason] of [
    ['/v9/projects/prj_app', 'read-failed:/v9/projects/prj_app: http 404'],
    ['/v13/deployments/dpl_serving', 'read-failed:/v13/deployments/dpl_serving: http 404'],
    [
      '/v9/projects/prj_app/domains',
      'read-failed:/v9/projects/prj_app/domains?production=true&redirects=false&verified=true&limit=100: http 404',
    ],
    ['/v13/deployments/kilocode.ai', 'read-failed:/v13/deployments/kilocode.ai: http 404'],
    ['/v10/projects/prj_app/env', 'read-failed:/v10/projects/prj_app/env: http 404'],
  ]) {
    const { [missing]: _removed, ...partial } = routes;
    const live = await liveCommit({
      project: 'prj_app',
      environment: 'production',
      get: api(partial).get,
    });
    assert.deepEqual(live, { sha: '', reason }, missing);
  }

  const none = api({
    '/v9/projects/prj_app': project({ targets: {} }),
    '/v10/projects/prj_app/env': envs([]),
  });
  assert.deepEqual(
    await liveCommit({ project: 'prj_app', environment: 'production', get: none.get }),
    { sha: '', reason: 'no-production-target' }
  );
});

test('production stages an unready, foreign or unstamped target', async () => {
  const withServing = (production, serving) => {
    const routes = productionRoutes({
      serving,
      projectBody: project({ targets: { production } }),
    });
    return api(routes).get;
  };

  assert.deepEqual(
    await liveCommit({
      project: 'prj_app',
      environment: 'production',
      get: withServing(
        target({ id: 'dpl_serving', readyState: 'ERROR' }),
        deployment({ id: 'dpl_serving' })
      ),
    }),
    { sha: '', reason: 'production-target-not-ready:ERROR' }
  );

  assert.deepEqual(
    await liveCommit({
      project: 'prj_app',
      environment: 'production',
      get: withServing(
        target({ id: 'dpl_serving' }),
        deployment({ id: 'dpl_serving', projectId: 'prj_other' })
      ),
    }),
    { sha: '', reason: 'deployment-project-mismatch' }
  );

  assert.deepEqual(
    await liveCommit({
      project: 'prj_app',
      environment: 'production',
      get: withServing(
        target({ id: 'dpl_serving' }),
        deployment({ id: 'dpl_serving', target: null })
      ),
    }),
    { sha: '', reason: 'deployment-target-mismatch' }
  );

  assert.deepEqual(
    await liveCommit({
      project: 'prj_app',
      environment: 'production',
      get: withServing(
        target({ id: 'dpl_serving' }),
        deployment({ id: 'dpl_serving', readyState: 'BUILDING' })
      ),
    }),
    { sha: '', reason: 'deployment-not-ready:BUILDING' }
  );

  // No stamp, a stamp that is not a SHA, and a stamp that disagrees with the
  // commit Vercel recorded for the deployment.
  for (const [serving, reason] of [
    [deployment({ id: 'dpl_serving', sha: '' }), 'no-live-commit'],
    [deployment({ id: 'dpl_serving', sha: 'main' }), 'live-commit-not-a-sha'],
    [
      deployment({ id: 'dpl_serving', githubCommitSha: NEWER }),
      'deployment-github-commit-mismatch',
    ],
  ]) {
    assert.deepEqual(
      await liveCommit({
        project: 'prj_app',
        environment: 'production',
        get: withServing(target({ id: 'dpl_serving' }), serving),
      }),
      { sha: '', reason }
    );
  }
});

test('a deployment built by another workflow revision stages the app', async () => {
  // The stage workflow runs from the caller's revision, which a candidate
  // checkout does not contain: only the fingerprint stamped at build time says
  // which revision built the live deployment. A missing or different stamp, or
  // no fingerprint to compare with, stages the app.
  const missing = productionRoutes({
    serving: deployment({ id: 'dpl_serving', workflowSha: null }),
  });
  assert.deepEqual(
    await liveCommit({ project: 'prj_app', environment: 'production', get: api(missing).get }),
    { sha: '', reason: 'workflow-stamp-missing' }
  );

  const different = productionRoutes({
    serving: deployment({ id: 'dpl_serving', workflowSha: OTHER_WORKFLOW }),
  });
  assert.deepEqual(
    await liveCommit({ project: 'prj_app', environment: 'production', get: api(different).get }),
    { sha: '', reason: 'workflow-stamp-mismatch' }
  );

  // The same deployment with the running revision's fingerprint is the normal
  // decision.
  assert.equal(
    (
      await liveCommit({
        project: 'prj_app',
        environment: 'production',
        get: api(productionRoutes()).get,
      })
    ).sha,
    SHA
  );

  // No fingerprint to compare with is not verifiable either.
  assert.deepEqual(
    await selectorCommit({
      project: 'prj_app',
      environment: 'production',
      get: api(productionRoutes()).get,
      workflowSha: '',
    }),
    { sha: '', reason: 'no-workflow-fingerprint' }
  );

  // Staging checks the same stamp.
  const stagingRoutes = workflowSha => ({
    '/v9/projects/prj_app': project(),
    '/v9/projects/prj_app/custom-environments': {
      accountLimit: { total: 15 },
      environments: [
        {
          id: 'env_stg',
          slug: 'staging',
          type: 'preview',
          domains: [domain('staging.kilocode.ai', { customEnvironmentId: 'env_stg' })],
        },
      ],
    },
    '/v13/deployments/staging.kilocode.ai': deployment({
      id: 'dpl_staging',
      target: null,
      workflowSha,
      customEnvironment: { id: 'env_stg', slug: 'staging' },
    }),
    '/v10/projects/prj_app/env': envs([]),
  });
  assert.deepEqual(
    await liveCommit({
      project: 'prj_app',
      environment: 'staging',
      get: api(stagingRoutes(OTHER_WORKFLOW)).get,
    }),
    { sha: '', reason: 'workflow-stamp-mismatch:staging.kilocode.ai' }
  );
  assert.equal(
    (
      await liveCommit({
        project: 'prj_app',
        environment: 'staging',
        get: api(stagingRoutes(WORKFLOW)).get,
      })
    ).sha,
    SHA
  );
});

test('a Vercel-side change after the live build stages the app', async () => {
  // An environment variable for production changed after the deployment was
  // created: the live build does not include the new configuration.
  const changed = productionRoutes({
    env: envs([environment('API_URL', { updatedAt: 2_500 })]),
  });
  assert.deepEqual(
    await liveCommit({ project: 'prj_app', environment: 'production', get: api(changed).get }),
    {
      sha: '',
      reason: 'environment-changed-after-live',
    }
  );

  // Another environment's variable does not matter.
  const other = productionRoutes({
    env: envs([
      environment('PREVIEW_ONLY', { target: ['preview'], updatedAt: 9_000 }),
      environment('OLD', { updatedAt: 1_000 }),
    ]),
  });
  assert.equal(
    (await liveCommit({ project: 'prj_app', environment: 'production', get: api(other).get })).sha,
    SHA
  );

  // A Vercel-managed system variable is not project configuration.
  const system = productionRoutes({
    env: envs([environment('VERCEL_URL', { type: 'system', system: true, updatedAt: 9_000 })]),
  });
  assert.equal(
    (await liveCommit({ project: 'prj_app', environment: 'production', get: api(system).get })).sha,
    SHA
  );

  // A project setting changed after the deployment was created.
  const settings = productionRoutes({
    projectBody: project({
      targets: { production: target({ id: 'dpl_serving' }) },
      updatedAt: 4_000,
    }),
  });
  assert.deepEqual(
    await liveCommit({ project: 'prj_app', environment: 'production', get: api(settings).get }),
    {
      sha: '',
      reason: 'project-changed-after-live',
    }
  );
});

test('a promotion timestamp bump is discounted only for its own settled production promote', async () => {
  const promoted = (lastAliasRequest, updatedAt = 5_000) =>
    productionRoutes({
      projectBody: project({
        targets: { production: target({ id: 'dpl_serving' }) },
        updatedAt,
        lastAliasRequest,
      }),
    });
  const request = (overrides = {}) => ({
    type: 'promote',
    toDeploymentId: 'dpl_serving',
    requestedAt: 5_000,
    ...overrides,
  });

  // A matching promote (status omitted or succeeded) within the completion
  // window explains the project's update timestamp.
  for (const jobStatus of [undefined, 'succeeded']) {
    const body = promoted(request(jobStatus ? { jobStatus } : {}));
    assert.deepEqual(
      await liveCommit({ project: 'prj_app', environment: 'production', get: api(body).get }),
      { sha: SHA, reason: 'production-deployment' },
      String(jobStatus)
    );
  }

  // Fail closed when the observed update is not explained by the promotion:
  // settings edited before the promote, a late edit past the completion window,
  // a rollback or another deployment, an unsettled/failed job, or a promote
  // requested before the deployment existed.
  for (const [name, alias, updatedAt] of [
    ['pre-promote settings edit', request(), 4_000],
    ['late post-promote edit', request(), 65_001],
    ['rollback', request({ type: 'rollback' }), 5_000],
    ['different deployment', request({ toDeploymentId: 'dpl_other' }), 5_000],
    ['failed job', request({ jobStatus: 'failed' }), 5_000],
    ['pending job', request({ jobStatus: 'pending' }), 5_000],
    ['promote before deployment creation', request({ requestedAt: 1_000 }), 5_000],
  ]) {
    const body = promoted(alias, updatedAt);
    assert.deepEqual(
      await liveCommit({ project: 'prj_app', environment: 'production', get: api(body).get }),
      { sha: '', reason: 'project-changed-after-live' },
      name
    );
  }
});

test('staging is proved by its custom environment domains and project', async () => {
  const staging = deployment({
    id: 'dpl_staging',
    target: null,
    customEnvironment: { id: 'env_stg', slug: 'staging' },
  });
  const routes = {
    '/v9/projects/prj_app': project(),
    '/v9/projects/prj_app/custom-environments': {
      accountLimit: { total: 15 },
      environments: [
        {
          id: 'env_stg',
          slug: 'staging',
          type: 'preview',
          domains: [domain('staging.kilocode.ai', { customEnvironmentId: 'env_stg' })],
        },
        {
          id: 'env_qa',
          slug: 'qa',
          type: 'preview',
          domains: [domain('qa.kilocode.ai', { customEnvironmentId: 'env_qa' })],
        },
      ],
    },
    '/v13/deployments/staging.kilocode.ai': staging,
    '/v10/projects/prj_app/env': envs([]),
  };
  const { get, calls } = api(routes);

  assert.deepEqual(await liveCommit({ project: 'prj_app', environment: 'staging', get }), {
    sha: SHA,
    reason: 'live-commit',
  });
  assert.ok(calls.includes('/v13/deployments/staging.kilocode.ai'));

  // The environment can also be named by its id.
  assert.equal(
    (await liveCommit({ project: 'prj_app', environment: 'env_stg', get: api(routes).get })).sha,
    SHA
  );
});

test('staging stages a deployment of another project or environment', async () => {
  const routes = () => ({
    '/v9/projects/prj_app': project(),
    '/v9/projects/prj_app/custom-environments': {
      accountLimit: { total: 15 },
      environments: [
        {
          id: 'env_stg',
          slug: 'staging',
          type: 'preview',
          domains: [domain('staging.kilocode.ai', { customEnvironmentId: 'env_stg' })],
        },
      ],
    },
    '/v10/projects/prj_app/env': envs([]),
  });

  // A deployment of the same environment slug in another project.
  const foreignProject = routes();
  foreignProject['/v13/deployments/staging.kilocode.ai'] = deployment({
    id: 'dpl_foreign',
    projectId: 'prj_other',
    target: null,
    customEnvironment: { id: 'env_stg', slug: 'staging' },
  });
  assert.deepEqual(
    await liveCommit({ project: 'prj_app', environment: 'staging', get: api(foreignProject).get }),
    {
      sha: '',
      reason: 'deployment-project-mismatch:staging.kilocode.ai',
    }
  );

  // The same slug in another custom environment of the same project.
  const foreignEnvironment = routes();
  foreignEnvironment['/v13/deployments/staging.kilocode.ai'] = deployment({
    id: 'dpl_other_env',
    target: null,
    customEnvironment: { id: 'env_other', slug: 'staging' },
  });
  assert.deepEqual(
    await liveCommit({
      project: 'prj_app',
      environment: 'staging',
      get: api(foreignEnvironment).get,
    }),
    {
      sha: '',
      reason: 'deployment-custom-environment-mismatch:staging.kilocode.ai',
    }
  );

  // The environment's domain still names a deployment that has since been
  // promoted to production.
  const promoted = routes();
  promoted['/v13/deployments/staging.kilocode.ai'] = deployment({
    id: 'dpl_promoted',
    target: 'production',
    customEnvironment: { id: 'env_stg', slug: 'staging' },
  });
  assert.deepEqual(
    await liveCommit({ project: 'prj_app', environment: 'staging', get: api(promoted).get }),
    {
      sha: '',
      reason: 'custom-environment-deployment-promoted',
    }
  );
});

test('staging stages an environment without a domain or with a newer change', async () => {
  const staging = () =>
    deployment({
      id: 'dpl_staging',
      target: null,
      customEnvironment: { id: 'env_stg', slug: 'staging' },
    });
  const base = (environmentBody, env = envs([]), projectBody = project()) => ({
    '/v9/projects/prj_app': projectBody,
    '/v9/projects/prj_app/custom-environments': {
      accountLimit: { total: 15 },
      environments: [environmentBody],
    },
    '/v13/deployments/staging.kilocode.ai': staging(),
    '/v10/projects/prj_app/env': env,
  });
  const withDomain = (domains, ...rest) =>
    base({ id: 'env_stg', slug: 'staging', type: 'preview', domains }, ...rest);

  assert.deepEqual(
    await liveCommit({
      project: 'prj_app',
      environment: 'staging',
      get: api(base({ id: 'env_stg', slug: 'staging', type: 'preview' })).get,
    }),
    { sha: '', reason: 'no-custom-environment-domain' }
  );
  assert.deepEqual(
    await liveCommit({
      project: 'prj_app',
      environment: 'staging',
      get: api(withDomain([domain('staging.kilocode.ai', { verified: false })])).get,
    }),
    { sha: '', reason: 'no-custom-environment-domain' }
  );
  assert.deepEqual(
    await liveCommit({
      project: 'prj_app',
      environment: 'staging',
      get: api({
        '/v9/projects/prj_app': project(),
        '/v9/projects/prj_app/custom-environments': {
          accountLimit: { total: 15 },
          environments: [],
        },
      }).get,
    }),
    { sha: '', reason: 'no-custom-environment' }
  );

  // A variable for the custom environment changed after its live build.
  const changed = withDomain(
    [domain('staging.kilocode.ai')],
    envs([
      environment('STAGING_KEY', {
        target: ['preview'],
        customEnvironmentIds: ['env_stg'],
        updatedAt: 2_500,
      }),
    ])
  );
  assert.deepEqual(
    await liveCommit({ project: 'prj_app', environment: 'staging', get: api(changed).get }),
    {
      sha: '',
      reason: 'environment-changed-after-live',
    }
  );

  // A project setting changed after the live build.
  const settings = withDomain(
    [domain('staging.kilocode.ai')],
    envs([]),
    project({ updatedAt: 4_000 })
  );
  assert.deepEqual(
    await liveCommit({ project: 'prj_app', environment: 'staging', get: api(settings).get }),
    {
      sha: '',
      reason: 'project-changed-after-live',
    }
  );

  // A custom environment never discounts a promote timestamp bump, even when
  // the alias request names the serving deployment.
  const promotedCustom = withDomain(
    [domain('staging.kilocode.ai')],
    envs([]),
    project({
      updatedAt: 5_000,
      lastAliasRequest: {
        type: 'promote',
        toDeploymentId: 'dpl_staging',
        requestedAt: 5_000,
        jobStatus: 'succeeded',
      },
    })
  );
  assert.deepEqual(
    await liveCommit({
      project: 'prj_app',
      environment: 'staging',
      get: api(promotedCustom).get,
    }),
    {
      sha: '',
      reason: 'project-changed-after-live',
    }
  );
});

test('a staging read failure yields no commit', async () => {
  assert.deepEqual(
    await liveCommit({ project: 'prj_app', environment: 'staging', get: api({}).get }),
    { sha: '', reason: 'read-failed:/v9/projects/prj_app: http 404' }
  );
});

// The CLI contract the workflow depends on: a commit on stdout and exit 0 when
// one is resolved, nothing on stdout and exit 0 when the read fails, and a
// usage error only when the invocation is incomplete.
const PRELOAD = `// Answers every Vercel API read from FAKE_VERCEL, recording each request.
import { appendFileSync, readFileSync } from 'node:fs';
const fixture = JSON.parse(readFileSync(process.env.FAKE_VERCEL, 'utf8'));
globalThis.fetch = async url => {
  const { pathname } = new URL(url);
  appendFileSync(process.env.FAKE_VERCEL_LOG, pathname + '\\n');
  const body = fixture[pathname];
  if (body === undefined) return new Response('{"error":"not found"}', { status: 404 });
  if (body === 'throw') throw new Error('socket hang up');
  return new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } });
};
`;

test('the script prints the commit, and nothing but the reason when it cannot', () => {
  const directory = mkdtempSync(join(tmpdir(), 'vercel-live-commit-'));
  try {
    writeFileSync(join(directory, 'preload.mjs'), PRELOAD);
    const fixture = join(directory, 'fixture.json');
    const log = join(directory, 'requests.log');
    writeFileSync(log, '');
    const run = (
      routes,
      argv = ['--project', 'prj_app', '--environment', 'production', '--workflow-sha', WORKFLOW]
    ) => {
      writeFileSync(fixture, JSON.stringify(routes));
      return spawnSync(
        process.execPath,
        [
          '--import',
          join(directory, 'preload.mjs'),
          fileURLToPath(new URL('./vercel-live-commit.mjs', import.meta.url)),
          ...argv,
        ],
        {
          encoding: 'utf8',
          env: {
            ...process.env,
            VERCEL_PROJECT_TOKEN: 'test-token',
            VERCEL_ORG_ID: 'team_test',
            FAKE_VERCEL: fixture,
            FAKE_VERCEL_LOG: log,
          },
        }
      );
    };

    const served = run(productionRoutes());
    assert.equal(served.status, 0, served.stderr);
    assert.equal(served.stdout, `${SHA}\n`);
    assert.match(served.stderr, /live production: production-deployment/);
    // The team travels with every request, including one that already has a query.
    assert.equal(readFileSync(log, 'utf8').trim().split('\n').at(-1), '/v10/projects/prj_app/env');

    const unreadable = run({});
    assert.equal(unreadable.status, 0, unreadable.stderr);
    assert.equal(unreadable.stdout, '');
    assert.match(unreadable.stderr, /live production: read-failed:/);

    const thrown = run({ '/v9/projects/prj_app': 'throw' });
    assert.equal(thrown.status, 0, thrown.stderr);
    assert.equal(thrown.stdout, '');
    assert.match(thrown.stderr, /socket hang up/);

    const usage = spawnSync(
      process.execPath,
      [fileURLToPath(new URL('./vercel-live-commit.mjs', import.meta.url)), '--project', 'prj_app'],
      { encoding: 'utf8', env: { ...process.env, VERCEL_PROJECT_TOKEN: '' } }
    );
    assert.equal(usage.status, 2);
    assert.match(usage.stderr, /usage: vercel-live-commit\.mjs/);

    // The fingerprint is part of the invocation: without it the pipeline cannot
    // tell what built the live deployment.
    const noFingerprint = spawnSync(
      process.execPath,
      [
        fileURLToPath(new URL('./vercel-live-commit.mjs', import.meta.url)),
        '--project',
        'prj_app',
        '--environment',
        'production',
      ],
      { encoding: 'utf8', env: { ...process.env, VERCEL_PROJECT_TOKEN: 'test-token' } }
    );
    assert.equal(noFingerprint.status, 2);
    assert.match(noFingerprint.stderr, /--workflow-sha/);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
