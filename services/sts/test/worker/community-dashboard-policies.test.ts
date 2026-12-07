import { beforeAll, describe, expect, it } from 'vitest';
import {
  acceptFolderRead,
  resolveWorkloadSecrets,
  sharedReferenceTargets,
  type FolderCopy,
} from '../../src/bundle/resolve';
import { IdentityVerifier } from '../../src/identity/verify';
import { policyIndex } from '../../src/policy';
import { bundleFolder } from '../../src/policy/schema';
import { createProvider, providerFetch, signToken, type TestProvider } from './support';

const AUDIENCE = 'https://sts.test';
const DASHBOARD_WORKLOAD = 'community-contributions-dashboard';
const TEAM_ID = 'team_ItxRShuUkJaEd9GmXMEEgunb';
const PROJECT_ID = 'prj_j1M0yZxZAzrUrEH7cCK89ifvHmrm';
/** The project this policy replaced; a token that still names it is refused. */
const DELETED_PROJECT_ID = 'prj_rEjsp2eMbXCHHtD1dKkMie3DwT4h';

const CI_WORKLOAD = 'ci-community-dashboard-cron';
const REPOSITORY = 'Kilo-Org/community-contributions-dashboard';
const REPOSITORY_ID = '1195622595';
const REPOSITORY_OWNER_ID = '201822503';
const ENVIRONMENT = 'community-dashboard-cron';
const WORKFLOW = `${REPOSITORY}/.github/workflows/cron-sync.yml@refs/heads/main`;

const CRON_SECRET = 'COMMUNITY_CONTRIBUTIONS_CRON_SECRET';
/** The run's two own-folder rows; only the App key is local-only after the Supabase cutover. */
const CI_LOCAL_SECRETS = [
  'COMMUNITY_CONTRIBUTIONS_APP_KEY',
  'COMMUNITY_CONTRIBUTIONS_SUPABASE_SECRET_KEY',
];
const CI_LOCAL_ONLY = ['COMMUNITY_CONTRIBUTIONS_APP_KEY'];
const CI_SECRETS = [...CI_LOCAL_SECRETS, CRON_SECRET];
const LOCAL_SECRETS = ['SUPABASE_SECRET_KEY', 'TRIAGE_PASSWORD', 'AGENT_API_TOKEN', 'SYNC_SECRET'];
const LOCAL_ONLY = ['TRIAGE_PASSWORD', 'AGENT_API_TOKEN', 'SYNC_SECRET'];
const DASHBOARD_SECRETS = [...LOCAL_SECRETS, CRON_SECRET];
const SUPABASE_CANONICAL = 'COMMUNITY_CONTRIBUTIONS_SUPABASE_SECRET_KEY';

const DEPLOY_WORKLOAD = 'ci-deploy-community-dashboard';
const DEPLOY_ENVIRONMENT = 'production-vercel-community-dashboard';
const DEPLOY_WORKFLOW = `${REPOSITORY}/.github/workflows/deploy-production.yml@refs/heads/main`;
const DEPLOY_TOKEN = 'VERCEL_TOKEN_COMMUNITY_DASHBOARD';

const deployClaims = {
  sub: `repo:Kilo-Org@${REPOSITORY_OWNER_ID}/community-contributions-dashboard@${REPOSITORY_ID}:environment:${DEPLOY_ENVIRONMENT}`,
  repository: REPOSITORY,
  repository_owner: 'Kilo-Org',
  repository_id: REPOSITORY_ID,
  repository_owner_id: REPOSITORY_OWNER_ID,
  environment: DEPLOY_ENVIRONMENT,
  ref: 'refs/heads/main',
  event_name: 'push',
  job_workflow_ref: DEPLOY_WORKFLOW,
  workflow_ref: DEPLOY_WORKFLOW,
  run_id: '4243',
};

const githubClaims = {
  sub: `repo:Kilo-Org@${REPOSITORY_OWNER_ID}/community-contributions-dashboard@${REPOSITORY_ID}:environment:${ENVIRONMENT}`,
  repository: REPOSITORY,
  repository_owner: 'Kilo-Org',
  repository_id: REPOSITORY_ID,
  repository_owner_id: REPOSITORY_OWNER_ID,
  environment: ENVIRONMENT,
  ref: 'refs/heads/main',
  event_name: 'schedule',
  job_workflow_ref: WORKFLOW,
  workflow_ref: WORKFLOW,
  run_id: '4242',
};

function vercelClaims() {
  return {
    sub: `owner:kilocode:project:${DASHBOARD_WORKLOAD}:environment:production`,
    owner: 'kilocode',
    owner_id: TEAM_ID,
    project: DASHBOARD_WORKLOAD,
    project_id: PROJECT_ID,
    environment: 'production',
    act: { iat: Math.floor(Date.now() / 1000) - 60, aud: 'https://vercel.com/kilocode' },
  };
}

let github: TestProvider;
let vercel: TestProvider;

beforeAll(async () => {
  [github, vercel] = await Promise.all([
    createProvider('https://token.actions.githubusercontent.com', AUDIENCE),
    createProvider('https://oidc.vercel.com/kilocode', AUDIENCE),
  ]);
});

function verifier(environment: 'production' | 'staging' = 'production') {
  return new IdentityVerifier({
    policies: policyIndex.all(),
    environment,
    audience: AUDIENCE,
    fetch: providerFetch([github, vercel]).fetch,
  });
}

describe('shipped community dashboard policies', () => {
  const DASHBOARD_ALIASES = { SUPABASE_SECRET_KEY: SUPABASE_CANONICAL };

  it.each([
    [DASHBOARD_WORKLOAD, '/workloads', DASHBOARD_SECRETS],
    [CI_WORKLOAD, '/ci', CI_SECRETS],
    [DEPLOY_WORKLOAD, '/ci', [DEPLOY_TOKEN]],
  ])('grants %s only the named production bundle', (workload, root, secrets) => {
    const policy = policyIndex.get('production', workload);
    expect(policy).not.toBeNull();
    if (policy === null) throw new Error('Expected a production policy');
    expect(bundleFolder(policy)).toEqual({ root, path: `${root}/${workload}` });
    expect(policy.secrets).toEqual(secrets);
    expect(policy.audiences).toEqual([]);
    expect(policy.scopes).toEqual([]);
    expect(policy.dynamic).toEqual([]);
    expect(policy.environmentGrants).toEqual({});
    expect(policy.aliases).toEqual(workload === DASHBOARD_WORKLOAD ? DASHBOARD_ALIASES : undefined);
    expect(policyIndex.get('staging', workload)).toBeNull();
  });

  it('pins the exact Vercel project and the immutable GitHub identity', () => {
    expect(policyIndex.get('production', DASHBOARD_WORKLOAD)?.identity).toStrictEqual({
      kind: 'vercel-oidc',
      teamSlug: 'kilocode',
      teamId: TEAM_ID,
      projectId: PROJECT_ID,
      projectName: DASHBOARD_WORKLOAD,
      environments: ['production'],
    });
    // No legacySubject: the repository issues the immutable subject.
    expect(policyIndex.get('production', CI_WORKLOAD)?.identity).toStrictEqual({
      kind: 'github-oidc',
      repository: REPOSITORY,
      repositoryId: REPOSITORY_ID,
      repositoryOwnerId: REPOSITORY_OWNER_ID,
      environment: ENVIRONMENT,
      refs: ['refs/heads/main'],
      jobWorkflowRefs: [WORKFLOW],
      events: ['schedule', 'workflow_dispatch'],
      directWorkflow: true,
    });
    expect(policyIndex.get('production', DEPLOY_WORKLOAD)?.identity).toStrictEqual({
      kind: 'github-oidc',
      repository: REPOSITORY,
      repositoryId: REPOSITORY_ID,
      repositoryOwnerId: REPOSITORY_OWNER_ID,
      environment: DEPLOY_ENVIRONMENT,
      refs: ['refs/heads/main'],
      jobWorkflowRefs: [DEPLOY_WORKFLOW],
      events: ['push', 'workflow_dispatch'],
      directWorkflow: true,
    });
  });

  it('serves the plain own row, then only the approved /shared reference, and keeps the local-only names home', () => {
    const policy = policyIndex.get('production', DASHBOARD_WORKLOAD);
    if (policy === null) throw new Error('Expected a production policy');
    expect(policy.localOnlySecrets).toEqual(LOCAL_ONLY);
    expect(policy.aliases).toEqual({ SUPABASE_SECRET_KEY: SUPABASE_CANONICAL });

    const path = bundleFolder(policy).path;
    const aliases = policy.aliases ?? {};
    const shared: FolderCopy = {
      entries: [...LOCAL_ONLY, SUPABASE_CANONICAL, CRON_SECRET].map(name => ({
        path: '/shared',
        name,
        value: `shared-value:${name}`,
        id: `/shared/${name}`,
        version: 1,
      })),
      refused: [],
    };
    const row = (name: string, value: string) => ({
      path,
      name,
      value,
      id: `${path}/${name}`,
      version: 1,
    });
    const reference = (name: string, target: string) =>
      row(name, `\${production.shared.${target}}`);
    const accept = (entries: FolderCopy['entries']) =>
      acceptFolderRead(
        entries,
        null,
        'production',
        sharedReferenceTargets(shared),
        new Map([[path, aliases]])
      );
    const resolve = (own: FolderCopy) =>
      resolveWorkloadSecrets(
        path,
        DASHBOARD_SECRETS,
        own,
        shared,
        policy.aliases,
        policy.localOnlySecrets
      );

    // Wave 2 rollout: every own row is a distinct plain value, so nothing switches to /shared.
    const plain = resolve({
      entries: LOCAL_SECRETS.map(name => row(name, `own-value:${name}`)),
      refused: [],
    });
    expect(plain.missing).toEqual([]);
    expect(plain.secrets[CRON_SECRET]).toMatchObject({
      value: `shared-value:${CRON_SECRET}`,
      source: 'shared',
    });
    for (const name of LOCAL_SECRETS) {
      expect(plain.secrets[name]).toMatchObject({ value: `own-value:${name}`, source: 'own' });
    }

    // Wave 3 cutover: the raw reference resolves to the canonical /shared value.
    const referenced = resolve(
      accept([
        ...LOCAL_ONLY.map(name => row(name, `own-value:${name}`)),
        reference('SUPABASE_SECRET_KEY', SUPABASE_CANONICAL),
      ]).copy
    );
    expect(referenced.missing).toEqual([]);
    expect(referenced.secrets['SUPABASE_SECRET_KEY']).toMatchObject({
      value: `shared-value:${SUPABASE_CANONICAL}`,
      source: 'own',
      sharedTarget: SUPABASE_CANONICAL,
    });

    // A reference to another /shared row the policy does not approve is refused.
    const wrongTarget = resolve(
      accept([
        ...LOCAL_ONLY.map(name => row(name, `own-value:${name}`)),
        reference('SUPABASE_SECRET_KEY', CRON_SECRET),
      ]).copy
    );
    expect(wrongTarget.secrets).not.toHaveProperty('SUPABASE_SECRET_KEY');
    expect(wrongTarget.missing).toEqual(['SUPABASE_SECRET_KEY']);

    // The three local-only names never fall through to a same-named /shared row; the Supabase
    // name has no same-named /shared row, so only the cron secret resolves.
    const sharedOnly = resolve({ entries: [], refused: [] });
    for (const name of LOCAL_ONLY) {
      expect(sharedOnly.secrets).not.toHaveProperty(name);
    }
    expect(sharedOnly.secrets).toHaveProperty(CRON_SECRET);
    expect(sharedOnly.missing).toEqual(['SUPABASE_SECRET_KEY', ...LOCAL_ONLY]);
  });

  it('refuses a same-name /shared row for an aliased name even without localOnlySecrets', () => {
    const policy = policyIndex.get('production', DASHBOARD_WORKLOAD);
    if (policy === null) throw new Error('Expected a production policy');
    expect(policy.localOnlySecrets).not.toContain('SUPABASE_SECRET_KEY');
    const path = bundleFolder(policy).path;
    const shared: FolderCopy = {
      entries: [
        {
          path: '/shared',
          name: 'SUPABASE_SECRET_KEY',
          value: 'same-name-collision',
          id: '/shared/SUPABASE_SECRET_KEY',
          version: 1,
        },
      ],
      refused: [],
    };
    const result = resolveWorkloadSecrets(
      path,
      ['SUPABASE_SECRET_KEY'],
      { entries: [], refused: [] },
      shared,
      policy.aliases,
      policy.localOnlySecrets
    );
    expect(result.secrets).not.toHaveProperty('SUPABASE_SECRET_KEY');
    expect(result.missing).toEqual(['SUPABASE_SECRET_KEY']);
  });

  it('keeps only the App key on its own /ci row and resolves the Supabase and cron secrets from /shared', () => {
    const policy = policyIndex.get('production', CI_WORKLOAD);
    if (policy === null) throw new Error('Expected a production policy');
    expect(policy.localOnlySecrets).toEqual(CI_LOCAL_ONLY);

    const path = bundleFolder(policy).path;
    const shared: FolderCopy = {
      entries: CI_SECRETS.map(name => ({
        path: '/shared',
        name,
        value: `shared:${name}`,
        id: `/shared/${name}`,
        version: 1,
      })),
      refused: [],
    };
    const own: FolderCopy = {
      entries: CI_LOCAL_SECRETS.map(name => ({
        path,
        name,
        value: `local:${name}`,
        id: `${path}/${name}`,
        version: 1,
      })),
      refused: [],
    };
    const both = resolveWorkloadSecrets(
      path,
      CI_SECRETS,
      own,
      shared,
      policy.aliases,
      policy.localOnlySecrets
    );
    expect(both.missing).toEqual([]);
    expect(Object.keys(both.secrets).sort()).toEqual([...CI_SECRETS].sort());
    for (const name of CI_LOCAL_SECRETS) {
      expect(both.secrets[name]).toMatchObject({ value: `local:${name}`, source: 'own' });
    }
    expect(both.secrets[CRON_SECRET]).toMatchObject({
      value: `shared:${CRON_SECRET}`,
      source: 'shared',
    });

    // Without its own folder the App key is missing even though /shared holds that name: a
    // local-only grant never falls through. The Supabase key and the cron secret resolve from
    // /shared, which is the rows Wave 3 keeps.
    own.entries = [];
    const sharedOnly = resolveWorkloadSecrets(
      path,
      CI_SECRETS,
      own,
      shared,
      policy.aliases,
      policy.localOnlySecrets
    );
    expect(Object.keys(sharedOnly.secrets).sort()).toEqual(
      [CRON_SECRET, 'COMMUNITY_CONTRIBUTIONS_SUPABASE_SECRET_KEY'].sort()
    );
    expect(sharedOnly.secrets[CRON_SECRET]).toMatchObject({ source: 'shared' });
    expect(sharedOnly.missing).toEqual(CI_LOCAL_ONLY);
  });

  it('serves the deploy token only from its own /ci folder, never /shared', () => {
    const policy = policyIndex.get('production', DEPLOY_WORKLOAD);
    if (policy === null) throw new Error('Expected a production policy');
    expect(policy.localOnlySecrets).toEqual([DEPLOY_TOKEN]);
    const path = bundleFolder(policy).path;
    const shared: FolderCopy = {
      entries: [
        { path: '/shared', name: DEPLOY_TOKEN, value: 'shared-fixture', id: 'shared', version: 1 },
      ],
      refused: [],
    };
    const own: FolderCopy = { entries: [], refused: [] };
    expect(
      resolveWorkloadSecrets(
        path,
        [DEPLOY_TOKEN],
        own,
        shared,
        policy.aliases,
        policy.localOnlySecrets
      )
    ).toEqual({ secrets: {}, missing: [DEPLOY_TOKEN] });
    own.entries.push({ path, name: DEPLOY_TOKEN, value: 'own-fixture', id: 'own', version: 1 });
    expect(
      resolveWorkloadSecrets(
        path,
        [DEPLOY_TOKEN],
        own,
        shared,
        policy.aliases,
        policy.localOnlySecrets
      )
    ).toMatchObject({
      secrets: { [DEPLOY_TOKEN]: { value: 'own-fixture', source: 'own' } },
      missing: [],
    });
  });

  it('admits the exchanged production project token, not a staging STS read', async () => {
    const token = await signToken(vercel, vercelClaims());
    expect(await verifier().verify(token)).toMatchObject({
      status: 'verified',
      workload: DASHBOARD_WORKLOAD,
    });
    expect(await verifier('staging').verify(token)).toMatchObject({ status: 'denied' });
  });

  it.each([
    {
      environment: 'preview',
      sub: `owner:kilocode:project:${DASHBOARD_WORKLOAD}:environment:preview`,
    },
    { custom_environment_id: 'env_Other1' },
    { owner_id: 'team_Other1' },
    // The deleted project this policy replaced, with the name-only change a recreated project has.
    {
      project_id: DELETED_PROJECT_ID,
      project: 'kilocode-landing',
      sub: 'owner:kilocode:project:kilocode-landing:environment:production',
    },
    { user_id: 'user_Other1' },
    { act: undefined },
  ])('denies a different Vercel project or token context: %j', async overrides => {
    const token = await signToken(vercel, { ...vercelClaims(), ...overrides });
    expect(await verifier().verify(token)).toMatchObject({ status: 'denied' });
  });

  it('admits the immutable main cron job on schedule and dispatch, not on staging STS', async () => {
    const scheduled = await signToken(github, githubClaims);
    expect(await verifier().verify(scheduled)).toMatchObject({
      status: 'verified',
      workload: CI_WORKLOAD,
    });
    const dispatched = await signToken(github, {
      ...githubClaims,
      event_name: 'workflow_dispatch',
    });
    expect(await verifier().verify(dispatched)).toMatchObject({
      status: 'verified',
      workload: CI_WORKLOAD,
    });
    expect(await verifier('staging').verify(scheduled)).toMatchObject({ status: 'denied' });
  });

  it.each([
    // The default (name-only) subject is refused: the repository issues the immutable one.
    { sub: `repo:${REPOSITORY}:environment:${ENVIRONMENT}` },
    // A recreated repository with the same name carries other ids, in the subject too.
    { repository_id: '1195622596' },
    { repository_owner_id: '201822504' },
    {
      repository: 'Kilo-Org/other',
      sub: `repo:Kilo-Org@${REPOSITORY_OWNER_ID}/other@${REPOSITORY_ID}:environment:${ENVIRONMENT}`,
    },
    { environment: 'Preview' },
    {
      ref: 'refs/heads/topic',
      job_workflow_ref: WORKFLOW.replace('/main', '/topic'),
      workflow_ref: WORKFLOW.replace('/main', '/topic'),
    },
    {
      job_workflow_ref: WORKFLOW.replace('cron-sync.yml', 'lint.yml'),
      workflow_ref: WORKFLOW.replace('cron-sync.yml', 'lint.yml'),
    },
    // directWorkflow: the listed file must be the run's own top-level workflow.
    { workflow_ref: WORKFLOW.replace('cron-sync.yml', 'lint.yml') },
    { event_name: 'push' },
  ])('denies a different GitHub identity or invocation: %j', async overrides => {
    const token = await signToken(github, { ...githubClaims, ...overrides });
    expect(await verifier().verify(token)).toMatchObject({ status: 'denied' });
  });

  it('admits the main deploy job on push and dispatch, not on staging STS', async () => {
    const pushed = await signToken(github, deployClaims);
    expect(await verifier().verify(pushed)).toMatchObject({
      status: 'verified',
      workload: DEPLOY_WORKLOAD,
    });
    const dispatched = await signToken(github, {
      ...deployClaims,
      event_name: 'workflow_dispatch',
    });
    expect(await verifier().verify(dispatched)).toMatchObject({
      status: 'verified',
      workload: DEPLOY_WORKLOAD,
    });
    expect(await verifier('staging').verify(pushed)).toMatchObject({ status: 'denied' });
  });

  it.each([
    { sub: `repo:${REPOSITORY}:environment:${DEPLOY_ENVIRONMENT}` },
    { repository_id: '1195622596' },
    { repository_owner_id: '201822504' },
    {
      repository: 'Kilo-Org/other',
      sub: `repo:Kilo-Org@${REPOSITORY_OWNER_ID}/other@${REPOSITORY_ID}:environment:${DEPLOY_ENVIRONMENT}`,
    },
    // The dashboard's own cron environment is a different policy.
    { environment: 'community-dashboard-cron' },
    {
      ref: 'refs/heads/topic',
      job_workflow_ref: DEPLOY_WORKFLOW.replace('/main', '/topic'),
      workflow_ref: DEPLOY_WORKFLOW.replace('/main', '/topic'),
    },
    {
      job_workflow_ref: DEPLOY_WORKFLOW.replace('deploy-production.yml', 'cron-sync.yml'),
      workflow_ref: DEPLOY_WORKFLOW.replace('deploy-production.yml', 'cron-sync.yml'),
    },
    // directWorkflow: the listed file must be the run's own top-level workflow.
    { workflow_ref: DEPLOY_WORKFLOW.replace('deploy-production.yml', 'cron-sync.yml') },
    { event_name: 'schedule' },
  ])('denies a different deploy identity or invocation: %j', async overrides => {
    const token = await signToken(github, { ...deployClaims, ...overrides });
    expect(await verifier().verify(token)).toMatchObject({ status: 'denied' });
  });
});
