import { SignJWT, type JWTHeaderParameters, type JWTPayload } from 'jose';
import { vi } from 'vitest';
import { IdentityVerifier, type VerifyOutcome } from '../../../src/identity/verify';
import { loadPolicies } from '../../../src/policy/load';
import { providerFetch, sharedProvider, type CountingFetch, type TestProvider } from '../support';

const STS_ISSUER = 'https://sts.test';
const FOREIGN_AUDIENCE = 'https://sts-other.test';
const FLY_ISSUER = 'https://oidc.fly.io/acme';
const GITHUB_ISSUER = 'https://token.actions.githubusercontent.com';

const policies = loadPolicies({
  'fly-app.yaml': `
workload: fly-app
environments: [production, development]
identity:
  kind: fly-oidc
  org: acme
  orgId: '1111'
  app: fly-app
  appId: '2222'
secrets: [APP_SECRET]
`,
  // Two policies on one repository, routed by GitHub environment and workflow file, plus the
  // workflow_run policy; `smoke-test.yml` is a reusable workflow `publish.yml` calls.
  'ci-release.yaml': `
workload: ci-release
environments: [production]
identity:
  kind: github-oidc
  repository: acme/repo
  repositoryId: '123'
  repositoryOwnerId: '456'
  environment: release
  jobWorkflowRefs:
    - acme/repo/.github/workflows/publish.yml@refs/heads/main
    - acme/repo/.github/workflows/smoke-test.yml@refs/heads/main
  events: [workflow_dispatch]
secrets: [APP_SECRET]
`,
  'ci-automation.yaml': `
workload: ci-automation
environments: [production]
identity:
  kind: github-oidc
  repository: acme/repo
  repositoryId: '123'
  repositoryOwnerId: '456'
  environment: automation
  jobWorkflowRefs: [acme/repo/.github/workflows/beta.yml@refs/heads/main]
  events: [push, schedule, workflow_dispatch]
secrets: [APP_SECRET]
`,
  'ci-commit.yaml': `
workload: ci-commit
environments: [development]
identity:
  kind: github-oidc
  repository: acme/repo
  repositoryId: '123'
  repositoryOwnerId: '456'
  environment: automation
  jobWorkflowRefs: [acme/repo/.github/workflows/baselines.yml@refs/heads/main]
  events: [workflow_run]
secrets: [APP_SECRET]
`,
  // Two refs, each with its own workflow file: an entry admits a run on its own ref only.
  'ci-review.yaml': `
workload: ci-review
environments: [development]
identity:
  kind: github-oidc
  repository: acme/other
  repositoryId: '789'
  repositoryOwnerId: '456'
  refs: [refs/heads/main, refs/heads/release]
  jobWorkflowRefs:
    - acme/other/.github/workflows/review.yml@refs/heads/main
    - acme/other/.github/workflows/smoke.yml@refs/heads/release
  events: [push]
secrets: [APP_SECRET]
`,
  // Admits a run only when GitHub reports its ref as protected.
  'ci-protected.yaml': `
workload: ci-protected
environments: [production]
identity:
  kind: github-oidc
  repository: acme/protected
  repositoryId: '321'
  repositoryOwnerId: '456'
  environment: protected
  refs: [refs/heads/main]
  requireRefProtected: true
  runnerEnvironments: [github-hosted]
  jobWorkflowRefs: [acme/protected/.github/workflows/deploy.yml@refs/heads/main]
  events: [workflow_dispatch]
secrets: [APP_SECRET]
`,
});

type Fixture = {
  local: CountingFetch;
  verify: (token: string) => Promise<VerifyOutcome>;
  provider: (issuer: string) => TestProvider;
};

async function fixture(
  environment: 'production' | 'development',
  audience: string = STS_ISSUER
): Promise<Fixture> {
  const providers = [
    await sharedProvider(FLY_ISSUER, STS_ISSUER),
    await sharedProvider(GITHUB_ISSUER, STS_ISSUER),
  ];
  const local = providerFetch(providers);
  const verifier = new IdentityVerifier({
    policies: policies.all(),
    environment,
    audience,
    fetch: local.fetch,
  });
  return {
    local,
    verify: token => verifier.verify(token),
    provider: issuer => {
      const found = providers.find(candidate => candidate.issuer === issuer);
      if (found === undefined) throw new Error(`no test provider for ${issuer}`);
      return found;
    },
  };
}

const FLY_CLAIMS = {
  org_id: '1111',
  org_name: 'acme',
  app_id: '2222',
  app_name: 'fly-app',
  machine_id: 'machine-1',
};

const RELEASE_WORKFLOW = 'acme/repo/.github/workflows/publish.yml@refs/heads/main';

/** A `publish.yml` job in the `release` environment, with GitHub's immutable-format subject. */
const GITHUB_CLAIMS = {
  sub: 'repo:acme@456/repo@123:environment:release',
  repository_id: '123',
  repository_owner_id: '456',
  repository: 'acme/repo',
  repository_owner: 'acme',
  environment: 'release',
  ref: 'refs/heads/main',
  event_name: 'workflow_dispatch',
  job_workflow_ref: RELEASE_WORKFLOW,
  workflow_ref: RELEASE_WORKFLOW,
  run_id: '9001',
};

const AUTOMATION_CLAIMS = {
  ...GITHUB_CLAIMS,
  sub: 'repo:acme@456/repo@123:environment:automation',
  environment: 'automation',
};

const GOOGLE_ISSUER = 'https://accounts.google.com';
const GOOGLE_JWKS = 'https://www.googleapis.com/oauth2/v3/certs';
const GOOGLE_SUBJECT = '123456789012345678901';
const GOOGLE_RECREATED_SUBJECT = '123456789012345678902';
const GOOGLE_EMAIL = 'runtime-renewal@fixture-project.iam.gserviceaccount.com';
const GOOGLE_POLICY = `
workload: runtime-renewal
environments: [production]
identity:
  kind: gcp-oidc
  subject: "${GOOGLE_SUBJECT}"
  serviceAccountEmail: ${GOOGLE_EMAIL}
secrets: []
`;

const GOOGLE_CLAIMS = {
  iss: GOOGLE_ISSUER,
  aud: STS_ISSUER,
  sub: GOOGLE_SUBJECT,
  azp: GOOGLE_SUBJECT,
  email: GOOGLE_EMAIL,
  email_verified: true,
};

async function googleFixture(
  environment: 'production' | 'development' = 'production',
  source = GOOGLE_POLICY,
  audience: string = STS_ISSUER
) {
  const provider = await sharedProvider(GOOGLE_ISSUER, STS_ISSUER);
  const fetcher = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) =>
    Response.json(provider.jwks)
  );
  const verifier = new IdentityVerifier({
    policies: source === '' ? [] : loadPolicies({ 'runtime-renewal.yaml': source }).all(),
    environment,
    audience,
    fetch: fetcher,
  });
  const kid = `${GOOGLE_ISSUER}-key`;
  const sign = async (
    overrides: JWTPayload = {},
    header: JWTHeaderParameters = { alg: 'RS256', kid },
    privateKey = provider.privateKey
  ) => {
    const now = Math.floor(Date.now() / 1000);
    return await new SignJWT({ ...GOOGLE_CLAIMS, iat: now, exp: now + 600, ...overrides })
      .setProtectedHeader(header)
      .sign(privateKey);
  };
  return { fetcher, verify: (token: string) => verifier.verify(token), sign, kid, provider };
}

export {
  STS_ISSUER,
  FOREIGN_AUDIENCE,
  FLY_ISSUER,
  GITHUB_ISSUER,
  policies,
  fixture,
  FLY_CLAIMS,
  RELEASE_WORKFLOW,
  GITHUB_CLAIMS,
  AUTOMATION_CLAIMS,
  GOOGLE_ISSUER,
  GOOGLE_JWKS,
  GOOGLE_SUBJECT,
  GOOGLE_RECREATED_SUBJECT,
  GOOGLE_EMAIL,
  GOOGLE_POLICY,
  GOOGLE_CLAIMS,
  googleFixture,
};

export type { Fixture };
