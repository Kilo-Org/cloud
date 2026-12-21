import {
  base64url,
  exportJWK,
  generateKeyPair,
  SignJWT,
  type JWTHeaderParameters,
  type JWTPayload,
} from 'jose';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { IdentityVerifier, type VerifyOutcome } from '../../src/identity/verify';
import { loadPolicies } from '../../src/policy/load';
import {
  createProvider,
  providerFetch,
  signToken,
  type CountingFetch,
  type TestProvider,
} from './support';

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
    await createProvider(FLY_ISSUER, STS_ISSUER),
    await createProvider(GITHUB_ISSUER, STS_ISSUER),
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
  const provider = await createProvider(GOOGLE_ISSUER, STS_ISSUER);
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

describe('Google service-account identity', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('accepts a pinned account for the configured issuer and caches only the pinned key set', async () => {
    const { fetcher, verify, sign, provider } = await googleFixture();
    fetcher.mockImplementation(async () =>
      Response.json({ keys: provider.jwks.keys.map(key => ({ ...key, alg: undefined })) })
    );
    const iat = Math.floor(Date.now() / 1000) + 60;
    const exp = iat + 3600;
    const token = await sign({ iat, exp });
    const accepted = {
      status: 'verified',
      workload: 'runtime-renewal',
      provider: 'gcp',
      attestationIat: iat,
      attestationExp: exp,
      run: null,
    };
    expect(await verify(token)).toEqual(accepted);
    expect(await verify(token)).toEqual(accepted);
    expect(fetcher.mock.calls).toEqual([
      [GOOGLE_JWKS, expect.objectContaining({ redirect: 'manual' })],
    ]);
  });

  it('answers unavailable, never verified, for an oversized JWKS body', async () => {
    const { fetcher, verify, sign, provider } = await googleFixture();
    fetcher.mockImplementation(
      async () =>
        new Response(JSON.stringify({ keys: provider.jwks.keys, pad: 'x'.repeat(300 * 1024) }), {
          headers: { 'content-type': 'application/json' },
        })
    );
    expect(await verify(await sign())).toMatchObject({ status: 'unavailable' });
  });

  it('refuses a wrong-algorithm token without any provider fetch', async () => {
    const { fetcher, verify, sign } = await googleFixture();
    const token = await sign();
    const [, payload, signature] = token.split('.');
    const header = base64url.encode(
      new TextEncoder().encode(JSON.stringify({ alg: 'HS256', typ: 'JWT' }))
    );
    expect(await verify(`${header}.${payload}.${signature}`)).toEqual({
      status: 'denied',
      reason: 'identity_rejected',
    });
    expect(fetcher).not.toHaveBeenCalled();
  });

  it.each([
    ['a wrong audience', { aud: 'https://uts.test' }],
    ['a singleton audience array', { aud: [STS_ISSUER] }],
    ['a multi-value audience array', { aud: [STS_ISSUER, 'https://other.test'] }],
    ['no audience', { aud: undefined }],
  ] satisfies Array<[string, JWTPayload]>)(
    'refuses %s without an audit actor',
    async (_, claims) => {
      const { verify, sign } = await googleFixture();
      expect(await verify(await sign(claims))).toEqual({
        status: 'denied',
        reason: 'identity_rejected',
      });
    }
  );

  it.each([
    ['unverified email', { email_verified: false }],
    ['a string email-verification flag', { email_verified: 'true' }],
    ['missing email verification', { email_verified: undefined }],
    ['a different email', { email: 'arbitrary@fixture-project.iam.gserviceaccount.com' }],
    ['a case-changed email', { email: GOOGLE_EMAIL.toUpperCase() }],
    ['missing email', { email: undefined }],
    ['a different authorized party', { azp: GOOGLE_RECREATED_SUBJECT }],
    ['missing authorized party', { azp: undefined }],
  ] satisfies Array<[string, JWTPayload]>)(
    'refuses %s with only the pinned workload as actor',
    async (_, claims) => {
      const { verify, sign } = await googleFixture();
      expect(await verify(await sign(claims))).toEqual({
        status: 'denied',
        reason: 'identity_rejected',
        subject: { provider: 'gcp', actor: 'runtime-renewal', claims: {} },
      });
    }
  );

  it('refuses a different IAM subject even with the pinned authorized party and email', async () => {
    const { verify, sign } = await googleFixture();
    expect(await verify(await sign({ sub: GOOGLE_RECREATED_SUBJECT }))).toEqual({
      status: 'denied',
      reason: 'unknown_workload',
      subject: { provider: 'gcp', actor: 'gcp', claims: {} },
    });
  });

  it('refuses a recreated account with the same email without attributing it to the old workload', async () => {
    const { verify, sign } = await googleFixture();
    expect(
      await verify(await sign({ sub: GOOGLE_RECREATED_SUBJECT, azp: GOOGLE_RECREATED_SUBJECT }))
    ).toEqual({
      status: 'denied',
      reason: 'unknown_workload',
      subject: { provider: 'gcp', actor: 'gcp', claims: {} },
    });
  });

  it('uses the changed IAM pin, not the old subject', async () => {
    const { verify, sign } = await googleFixture(
      'production',
      GOOGLE_POLICY.replace(GOOGLE_SUBJECT, GOOGLE_RECREATED_SUBJECT)
    );
    expect(await verify(await sign())).toMatchObject({
      status: 'denied',
      reason: 'unknown_workload',
    });
    expect(
      await verify(await sign({ sub: GOOGLE_RECREATED_SUBJECT, azp: GOOGLE_RECREATED_SUBJECT }))
    ).toMatchObject({ status: 'verified', workload: 'runtime-renewal' });
  });

  it('refuses the verified production-only workload on development', async () => {
    const { verify, sign } = await googleFixture('development');
    expect(await verify(await sign())).toEqual({
      status: 'denied',
      reason: 'environment_mismatch',
      subject: { provider: 'gcp', actor: 'runtime-renewal', claims: {} },
    });
  });

  const invalidTimes: Array<[string, (now: number) => JWTPayload]> = [
    ['missing iat', () => ({ iat: undefined })],
    ['missing exp', () => ({ exp: undefined })],
    ['fractional iat', now => ({ iat: now + 0.5 })],
    ['fractional exp', now => ({ exp: now + 60.5 })],
    ['future iat beyond tolerance', now => ({ iat: now + 65 })],
    ['exp in the past but within clock tolerance', now => ({ iat: now - 60, exp: now - 1 })],
    ['exp equal to iat', now => ({ iat: now + 30, exp: now + 30 })],
    ['exp before iat', now => ({ iat: now + 30, exp: now + 20 })],
    ['lifetime longer than one hour', now => ({ iat: now, exp: now + 3601 })],
    ['nbf beyond tolerance', now => ({ nbf: now + 65 })],
  ];
  it.each(invalidTimes)('refuses %s without an audit actor', async (_, times) => {
    const { verify, sign } = await googleFixture();
    const now = Math.floor(Date.now() / 1000);
    expect(await verify(await sign(times(now)))).toEqual({
      status: 'denied',
      reason: 'identity_rejected',
    });
  });

  it('refuses another signing algorithm even when the pinned key set contains its signing key', async () => {
    const { fetcher, verify, sign, provider } = await googleFixture();
    const { privateKey, publicKey } = await generateKeyPair('PS256', { extractable: true });
    const kid = 'ps256';
    const jwk = { ...(await exportJWK(publicKey)), kid, alg: 'PS256', use: 'sig' };
    fetcher.mockImplementation(async () => Response.json({ keys: [...provider.jwks.keys, jwk] }));
    // Load both public keys via a successful RS256 verification, then exercise the alg allowlist.
    expect(await verify(await sign())).toMatchObject({ status: 'verified' });
    expect(await verify(await sign({}, { alg: 'PS256', kid }, privateKey))).toEqual({
      status: 'denied',
      reason: 'identity_rejected',
    });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('refuses a wrong signature and ignores header-supplied keys and URLs', async () => {
    const { fetcher, verify, sign, kid } = await googleFixture();
    const { privateKey, publicKey } = await generateKeyPair('RS256', { extractable: true });
    const jwt = await sign(
      {},
      {
        alg: 'RS256',
        kid,
        jwk: await exportJWK(publicKey),
        jku: 'https://keys.invalid/jwks',
        x5u: 'https://keys.invalid/cert',
      },
      privateKey
    );
    expect(await verify(jwt)).toEqual({ status: 'denied', reason: 'identity_rejected' });
    expect(fetcher.mock.calls.map(([url]) => url)).toEqual([GOOGLE_JWKS]);
  });

  it.each(['accounts.google.com', 'https://accounts.google.com/', 'https://accounts.invalid'])(
    'does not fetch for unlisted issuer %s',
    async issuer => {
      const { fetcher, verify, sign } = await googleFixture();
      expect(await verify(await sign({ iss: issuer }))).toEqual({
        status: 'denied',
        reason: 'identity_rejected',
      });
      expect(fetcher).not.toHaveBeenCalled();
    }
  );

  it('does not fetch Google keys when no policy trusts Google', async () => {
    const { fetcher, verify, sign } = await googleFixture('production', '');
    expect(await verify(await sign())).toEqual({ status: 'denied', reason: 'identity_rejected' });
    expect(fetcher).not.toHaveBeenCalled();
  });

  it.each([
    ['an HTTP 503', () => new Response(null, { status: 503 })],
    ['a redirect', () => Response.redirect('https://keys.invalid/jwks')],
    [
      'a broken body',
      () =>
        new Response(new ReadableStream({ start: c => c.error(new Error('fixture body failed')) })),
    ],
    ['non-JSON', () => new Response('unavailable')],
    ['an invalid key set', () => Response.json({ keys: [null] })],
    [
      'a key missing kty',
      (provider: TestProvider) =>
        Response.json({ keys: provider.jwks.keys.map(key => ({ ...key, kty: undefined })) }),
    ],
    [
      'a private key in the set',
      async (provider: TestProvider) =>
        Response.json({
          keys: [
            ...provider.jwks.keys,
            {
              ...(await exportJWK(provider.privateKey)),
              kid: 'private-key',
              alg: 'RS256',
              use: 'sig',
              key_ops: ['verify'],
            },
          ],
        }),
    ],
    [
      'a malformed matching key',
      (provider: TestProvider) =>
        Response.json({ keys: provider.jwks.keys.map(key => ({ ...key, n: undefined })) }),
    ],
    [
      'duplicate signing key IDs',
      (provider: TestProvider) =>
        Response.json({ keys: [...provider.jwks.keys, ...provider.jwks.keys] }),
    ],
    [
      'a PS256-only key set',
      (provider: TestProvider) =>
        Response.json({ keys: provider.jwks.keys.map(key => ({ ...key, alg: 'PS256' })) }),
    ],
    [
      'a 1024-bit RSA key',
      async (provider: TestProvider) => {
        const pair = await crypto.subtle.generateKey(
          {
            name: 'RSASSA-PKCS1-v1_5',
            modulusLength: 1024,
            publicExponent: new Uint8Array([1, 0, 1]),
            hash: 'SHA-256',
          },
          true,
          ['sign', 'verify']
        );
        if (!('publicKey' in pair)) throw new Error('RSA key generation returned a single key');
        const key = await exportJWK(pair.publicKey);
        return Response.json({
          keys: [{ ...key, kid: `${provider.issuer}-key`, alg: 'RS256' }],
        });
      },
    ],
    [
      'a 2047-bit RSA key with a 256-byte modulus',
      (provider: TestProvider) =>
        Response.json({
          keys: provider.jwks.keys.map(key => ({ ...key, n: `f${key.n?.slice(1)}` })),
        }),
    ],
    [
      'a network failure',
      () => {
        throw new Error('fixture connection failed');
      },
    ],
  ] satisfies Array<[string, (provider: TestProvider) => Response | Promise<Response>]>)(
    'treats %s as a JWKS outage and recovers on the next key fetch',
    async (_, response) => {
      const { fetcher, verify, sign, provider } = await googleFixture();
      fetcher.mockImplementationOnce(async () => response(provider));
      const token = await sign();
      expect(await verify(token)).toEqual({
        status: 'unavailable',
        stage: 'jwks',
        outcome: 'unavailable',
      });
      expect(await verify(token)).toMatchObject({ status: 'verified' });
      expect(fetcher.mock.calls.map(([url]) => url)).toEqual([GOOGLE_JWKS, GOOGLE_JWKS]);
    }
  );

  it('refreshes the pinned JWKS after rotation and rejects the retired kid', async () => {
    const { fetcher, verify, sign } = await googleFixture();
    const oldToken = await sign();
    const { privateKey, publicKey } = await generateKeyPair('RS256', { extractable: true });
    const kid = 'rotated';
    const newToken = await sign({}, { alg: 'RS256', kid }, privateKey);
    expect(await verify(oldToken)).toMatchObject({ status: 'verified' });
    vi.setSystemTime(Date.now() + 31_000);
    fetcher.mockImplementation(async () =>
      Response.json({
        keys: [{ ...(await exportJWK(publicKey)), kid, alg: 'RS256', use: 'sig' }],
      })
    );
    expect(await verify(newToken)).toMatchObject({ status: 'verified' });
    expect(await verify(oldToken)).toEqual({ status: 'denied', reason: 'identity_rejected' });
    expect(fetcher.mock.calls.map(([url]) => url)).toEqual([GOOGLE_JWKS, GOOGLE_JWKS]);
  });
});

describe('Fly machine identity', () => {
  it('accepts a machine token bound to the policy org and app ids, with its exp and iat', async () => {
    const { verify, provider } = await fixture('production');
    const issuedAt = Math.floor(Date.now() / 1000);
    const token = await signToken(provider(FLY_ISSUER), FLY_CLAIMS, {
      issuedAt,
      expiresAt: issuedAt + 900,
    });
    expect(await verify(token)).toEqual({
      status: 'verified',
      workload: 'fly-app',
      provider: 'fly',
      attestationExp: issuedAt + 900,
      attestationIat: issuedAt,
      run: null,
    });
  });

  it('refuses a token issued more than the clock skew in the future', async () => {
    const { verify, provider } = await fixture('production');
    const issuedAt = Math.floor(Date.now() / 1000) + 120;
    const token = await signToken(provider(FLY_ISSUER), FLY_CLAIMS, {
      issuedAt,
      expiresAt: issuedAt + 900,
    });
    expect(await verify(token)).toEqual({ status: 'denied', reason: 'identity_rejected' });
  });

  it('refuses an app with the policy name but another app id', async () => {
    const { verify, provider } = await fixture('production');
    const token = await signToken(provider(FLY_ISSUER), { ...FLY_CLAIMS, app_id: '9999' });
    expect(await verify(token)).toMatchObject({ status: 'denied', reason: 'unknown_workload' });
  });

  it('refuses an org id that differs from the policy', async () => {
    const { verify, provider } = await fixture('production');
    const token = await signToken(provider(FLY_ISSUER), { ...FLY_CLAIMS, org_id: '3333' });
    expect(await verify(token)).toMatchObject({ status: 'denied', reason: 'unknown_workload' });
  });

  it('refuses the default Fly audience instead of the STS issuer', async () => {
    const { verify, provider } = await fixture('production');
    const token = await signToken(provider(FLY_ISSUER), FLY_CLAIMS, {
      audience: 'https://fly.io/acme',
    });
    expect(await verify(token)).toEqual({ status: 'denied', reason: 'identity_rejected' });
  });
});

describe('GitHub Actions identity', () => {
  it('accepts a job of a listed workflow in the bound environment, with its exp and iat', async () => {
    const { verify, provider } = await fixture('production');
    const issuedAt = Math.floor(Date.now() / 1000);
    const token = await signToken(provider(GITHUB_ISSUER), GITHUB_CLAIMS, {
      issuedAt,
      expiresAt: issuedAt + 300,
    });
    expect(await verify(token)).toEqual({
      status: 'verified',
      workload: 'ci-release',
      provider: 'github',
      attestationExp: issuedAt + 300,
      attestationIat: issuedAt,
      run: { jobWorkflowRef: RELEASE_WORKFLOW, runId: '9001' },
    });
  });

  it('carries run_attempt for the delivery row and keeps per-run claims off a refusal', async () => {
    const { verify, provider } = await fixture('production');
    const accepted = await signToken(provider(GITHUB_ISSUER), {
      ...GITHUB_CLAIMS,
      run_attempt: '2',
    });
    expect(await verify(accepted)).toMatchObject({
      run: { jobWorkflowRef: RELEASE_WORKFLOW, runId: '9001', runAttempt: '2' },
    });
    const refused = await verify(
      await signToken(provider(GITHUB_ISSUER), {
        ...GITHUB_CLAIMS,
        run_attempt: '2',
        event_name: 'push',
      })
    );
    expect(refused).toMatchObject({ status: 'denied' });
    expect(JSON.stringify(refused)).not.toMatch(/run_id|run_attempt|9001/);
  });

  it('accepts a job of a called reusable workflow by its own entry', async () => {
    const { verify, provider } = await fixture('production');
    const token = await signToken(provider(GITHUB_ISSUER), {
      ...GITHUB_CLAIMS,
      job_workflow_ref: 'acme/repo/.github/workflows/smoke-test.yml@refs/heads/main',
    });
    expect(await verify(token)).toMatchObject({ status: 'verified', workload: 'ci-release' });
  });

  it('routes two policies on one repository by environment and workflow file', async () => {
    const production = await fixture('production');
    const beta = await signToken(production.provider(GITHUB_ISSUER), {
      ...AUTOMATION_CLAIMS,
      event_name: 'schedule',
      job_workflow_ref: 'acme/repo/.github/workflows/beta.yml@refs/heads/main',
    });
    expect(await production.verify(beta)).toMatchObject({
      status: 'verified',
      workload: 'ci-automation',
    });
    const development = await fixture('development');
    const commit = await signToken(development.provider(GITHUB_ISSUER), {
      ...AUTOMATION_CLAIMS,
      event_name: 'workflow_run',
      job_workflow_ref: 'acme/repo/.github/workflows/baselines.yml@refs/heads/main',
    });
    expect(await development.verify(commit)).toMatchObject({
      status: 'verified',
      workload: 'ci-commit',
    });
  });

  it.each([
    ['an unlisted workflow file', 'acme/repo/.github/workflows/other.yml@refs/heads/main'],
    ['a listed workflow file on another ref', `${RELEASE_WORKFLOW.split('@')[0]}@refs/heads/x`],
    ["another environment's workflow file", 'acme/repo/.github/workflows/beta.yml@refs/heads/main'],
  ])('refuses a job of %s and names the repository', async (_case, workflow) => {
    const { verify, provider } = await fixture('production');
    const token = await signToken(provider(GITHUB_ISSUER), {
      ...GITHUB_CLAIMS,
      job_workflow_ref: workflow,
    });
    expect(await verify(token)).toMatchObject({
      status: 'denied',
      reason: 'identity_rejected',
      subject: { actor: 'github:123', claims: { job_workflow_ref: workflow } },
    });
  });

  it('refuses a token without the bound GitHub environment', async () => {
    const { verify, provider } = await fixture('production');
    const withoutEnvironment: Record<string, string> = {
      ...GITHUB_CLAIMS,
      sub: 'repo:acme@456/repo@123:ref:refs/heads/main',
    };
    delete withoutEnvironment.environment;
    const token = await signToken(provider(GITHUB_ISSUER), withoutEnvironment);
    expect(await verify(token)).toMatchObject({ status: 'denied', reason: 'identity_rejected' });
  });

  it.each([
    [
      'the name-only subject of a repository without immutable subjects',
      'repo:acme/repo:environment:release',
      'name-only:environment',
    ],
    ['the ref form', 'repo:acme@456/repo@123:ref:refs/heads/main', 'immutable:ref'],
    ['another owner id', 'repo:acme@999/repo@123:environment:release', 'immutable:environment'],
    [
      'another environment',
      'repo:acme@456/repo@123:environment:automation',
      'immutable:environment',
    ],
    ['a wildcard', 'repo:acme@456/repo@123:environment:*', 'immutable:environment'],
    ['a customized template', 'repo:acme/repo:run_id:9001:actor:someone', 'custom'],
  ])('refuses a subject that is not the exact one: %s', async (_case, sub, format) => {
    const { verify, provider } = await fixture('production');
    const token = await signToken(provider(GITHUB_ISSUER), { ...GITHUB_CLAIMS, sub });
    const outcome = await verify(token);
    expect(outcome).toMatchObject({
      status: 'denied',
      reason: 'identity_rejected',
      subject: { actor: 'ci-release', claims: { sub_format: format } },
    });
    // Only the format: a customized subject can carry per-run claims.
    expect(JSON.stringify(outcome)).not.toContain(sub);
    expect(JSON.stringify(outcome)).not.toContain('9001');
  });

  it('refuses a ref the policy does not list', async () => {
    const { verify, provider } = await fixture('production');
    const token = await signToken(provider(GITHUB_ISSUER), {
      ...GITHUB_CLAIMS,
      ref: 'refs/heads/feature',
    });
    expect(await verify(token)).toMatchObject({
      status: 'denied',
      reason: 'identity_rejected',
      subject: { actor: 'ci-release' },
    });
  });

  it.each([
    'pull_request_target',
    'pull_request',
    'issues',
    'issue_comment',
    'workflow_run',
    'push',
  ])('refuses a %s token that the policy events do not list', async event => {
    const { verify, provider } = await fixture('production');
    const token = await signToken(provider(GITHUB_ISSUER), { ...GITHUB_CLAIMS, event_name: event });
    expect(await verify(token)).toMatchObject({
      status: 'denied',
      reason: 'identity_rejected',
      subject: { actor: 'ci-release', claims: { event_name: event } },
    });
  });

  it('accepts workflow_run only for the policy that lists it', async () => {
    const { verify, provider } = await fixture('production');
    const baselines = 'acme/repo/.github/workflows/baselines.yml@refs/heads/main';
    const push = await signToken(provider(GITHUB_ISSUER), {
      ...AUTOMATION_CLAIMS,
      event_name: 'push',
      job_workflow_ref: baselines,
    });
    expect(await verify(push)).toMatchObject({
      reason: 'identity_rejected',
      subject: { actor: 'ci-commit' },
    });
    const beta = await signToken(provider(GITHUB_ISSUER), {
      ...AUTOMATION_CLAIMS,
      event_name: 'workflow_run',
      job_workflow_ref: 'acme/repo/.github/workflows/beta.yml@refs/heads/main',
    });
    expect(await verify(beta)).toMatchObject({
      reason: 'identity_rejected',
      subject: { actor: 'ci-automation' },
    });
  });

  it('binds the ref form of the subject for a policy without an environment', async () => {
    const { verify, provider } = await fixture('development');
    const review = {
      sub: 'repo:acme@456/other@789:ref:refs/heads/main',
      repository_id: '789',
      repository_owner_id: '456',
      ref: 'refs/heads/main',
      event_name: 'push',
      job_workflow_ref: 'acme/other/.github/workflows/review.yml@refs/heads/main',
    };
    expect(await verify(await signToken(provider(GITHUB_ISSUER), review))).toMatchObject({
      status: 'verified',
      workload: 'ci-review',
    });
    const withEnvironment = await signToken(provider(GITHUB_ISSUER), {
      ...review,
      sub: 'repo:acme@456/other@789:environment:development',
      environment: 'development',
    });
    expect(await verify(withEnvironment)).toMatchObject({
      status: 'denied',
      reason: 'identity_rejected',
    });
  });

  it('admits a workflow entry only on its own ref, even when a reusable workflow is called', async () => {
    const { verify, provider } = await fixture('development');
    const run = (ref: string, jobWorkflowRef: string) =>
      signToken(provider(GITHUB_ISSUER), {
        sub: `repo:acme@456/other@789:ref:${ref}`,
        repository_id: '789',
        repository_owner_id: '456',
        ref,
        event_name: 'push',
        job_workflow_ref: jobWorkflowRef,
      });
    const review = 'acme/other/.github/workflows/review.yml@refs/heads/main';
    const smoke = 'acme/other/.github/workflows/smoke.yml@refs/heads/release';
    expect(await verify(await run('refs/heads/release', smoke))).toMatchObject({
      status: 'verified',
      workload: 'ci-review',
    });
    // A run on one listed ref that calls the workflow pinned to the other listed ref.
    for (const [ref, workflow] of [
      ['refs/heads/release', review],
      ['refs/heads/main', smoke],
    ]) {
      expect(await verify(await run(ref, workflow))).toMatchObject({
        status: 'denied',
        reason: 'identity_rejected',
        subject: { actor: 'ci-review', claims: { ref, job_workflow_ref: workflow } },
      });
    }
  });

  it('refuses a token from another repository', async () => {
    const { verify, provider } = await fixture('production');
    const token = await signToken(provider(GITHUB_ISSUER), {
      ...GITHUB_CLAIMS,
      repository_id: '999',
    });
    expect(await verify(token)).toMatchObject({ status: 'denied', reason: 'unknown_workload' });
  });

  it('reports an environment mismatch for a policy this deployment does not serve', async () => {
    const { verify, provider } = await fixture('development');
    expect(await verify(await signToken(provider(GITHUB_ISSUER), GITHUB_CLAIMS))).toMatchObject({
      status: 'denied',
      reason: 'environment_mismatch',
    });
  });
});

describe('denial subjects', () => {
  it('names the stable ids of a verified token that no policy grants', async () => {
    const { verify, provider } = await fixture('production');
    const token = await signToken(provider(GITHUB_ISSUER), {
      ...GITHUB_CLAIMS,
      repository_id: '999',
    });
    const outcome = await verify(token);
    expect(outcome).toEqual({
      status: 'denied',
      reason: 'unknown_workload',
      subject: {
        provider: 'github',
        actor: 'github:999',
        claims: {
          repository_id: '999',
          repository_owner_id: '456',
          repository: 'acme/repo',
          environment: 'release',
          ref: 'refs/heads/main',
          event_name: 'workflow_dispatch',
          job_workflow_ref: RELEASE_WORKFLOW,
          sub_format: 'immutable:environment',
        },
      },
    });
    expect(JSON.stringify(outcome)).not.toContain(token);
  });

  it('names the policy workload when a verified token fails its binding', async () => {
    const { verify, provider } = await fixture('production');
    const token = await signToken(provider(FLY_ISSUER), { ...FLY_CLAIMS, app_id: '9999' });
    expect(await verify(token)).toMatchObject({
      reason: 'unknown_workload',
      subject: { provider: 'fly', actor: 'fly:1111/9999' },
    });
    const github = await signToken(provider(GITHUB_ISSUER), {
      ...GITHUB_CLAIMS,
      ref: 'refs/heads/feature',
    });
    expect(await verify(github)).toMatchObject({
      reason: 'identity_rejected',
      subject: { actor: 'ci-release' },
    });
  });

  it('carries no subject for a token whose signature did not verify', async () => {
    const { verify } = await fixture('production');
    const impostor = await createProvider(FLY_ISSUER, STS_ISSUER);
    expect(await verify(await signToken(impostor, FLY_CLAIMS))).not.toHaveProperty('subject');
    expect(await verify('not-a-jwt')).not.toHaveProperty('subject');
  });
});

describe('token rejection', () => {
  it('refuses a foreign issuer', async () => {
    const { verify } = await fixture('production');
    const foreign = await createProvider('https://issuer.example', STS_ISSUER);
    const token = await signToken(foreign, { sub: 'someone' });
    expect(await verify(token)).toEqual({ status: 'denied', reason: 'identity_rejected' });
  });

  it('refuses a token signed by a key the provider does not publish', async () => {
    const { verify } = await fixture('production');
    const impostor = await createProvider(FLY_ISSUER, STS_ISSUER);
    expect(await verify(await signToken(impostor, FLY_CLAIMS))).toEqual({
      status: 'denied',
      reason: 'identity_rejected',
    });
  });

  it('refuses a malformed token', async () => {
    const { verify } = await fixture('production');
    expect(await verify('not-a-jwt')).toEqual({ status: 'denied', reason: 'identity_rejected' });
  });

  it.each([
    ['Fly', FLY_ISSUER, FLY_CLAIMS],
    ['GitHub', GITHUB_ISSUER, GITHUB_CLAIMS],
  ])('refuses a %s token without iat or without exp', async (_name, issuer, claims) => {
    const { verify, provider } = await fixture('production');
    for (const times of [
      { issuedAt: null },
      { expiresAt: null },
      { issuedAt: null, expiresAt: null },
    ]) {
      const token = await signToken(provider(issuer), claims, times);
      expect(await verify(token)).toEqual({ status: 'denied', reason: 'identity_rejected' });
    }
  });
});

describe('provider outages', () => {
  it('answers unavailable, not a rejection, when discovery fails', async () => {
    const { verify, provider, local } = await fixture('production');
    const token = await signToken(provider(FLY_ISSUER), FLY_CLAIMS);
    local.faults.discovery = 'error';
    expect(await verify(token)).toEqual({
      status: 'unavailable',
      stage: 'discovery',
      outcome: 'unavailable',
    });
    local.faults.discovery = 'unreachable';
    expect(await verify(token)).toMatchObject({ status: 'unavailable', stage: 'discovery' });
    expect(local.calls.get(`${FLY_ISSUER}/.well-known/openid-configuration`)).toBe(2);
  });

  it('answers unavailable when the key set cannot be fetched', async () => {
    const { verify, provider, local } = await fixture('production');
    const token = await signToken(provider(FLY_ISSUER), FLY_CLAIMS);
    local.faults.jwks = 'error';
    expect(await verify(token)).toEqual({
      status: 'unavailable',
      stage: 'jwks',
      outcome: 'unavailable',
    });
    local.faults.jwks = 'unreachable';
    expect(await verify(token)).toMatchObject({ status: 'unavailable', stage: 'jwks' });
    expect(local.calls.get(`${FLY_ISSUER}/.well-known/jwks`)).toBe(2);
  });

  it('does not cache a failed discovery, so the next request recovers', async () => {
    const { verify, provider, local } = await fixture('production');
    const token = await signToken(provider(FLY_ISSUER), FLY_CLAIMS);
    local.faults.discovery = 'error';
    expect(await verify(token)).toMatchObject({ status: 'unavailable', stage: 'discovery' });
    local.faults.discovery = 'none';
    expect((await verify(token)).status).toBe('verified');
  });

  it('answers unavailable, not a rejection, when a non-200 body cannot be cancelled', async () => {
    const { provider, local } = await fixture('production');
    const token = await signToken(provider(FLY_ISSUER), FLY_CLAIMS);
    const discoveryUrl = `${FLY_ISSUER}/.well-known/openid-configuration`;
    const verifier = new IdentityVerifier({
      policies: policies.all(),
      environment: 'production',
      audience: STS_ISSUER,
      fetch: async (url, init) => {
        if (url !== discoveryUrl) return local.fetch(url, init);
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('{'));
          },
          cancel() {
            throw new TypeError('provider connection lost');
          },
        });
        return new Response(body, { status: 503 });
      },
    });
    expect(await verifier.verify(token)).toEqual({
      status: 'unavailable',
      stage: 'discovery',
      outcome: 'unavailable',
    });
  });

  describe.each([
    { issuer: FLY_ISSUER, claims: FLY_CLAIMS, workload: 'fly-app' },
    { issuer: GITHUB_ISSUER, claims: GITHUB_CLAIMS, workload: 'ci-release' },
  ])('$workload', ({ issuer, claims, workload }) => {
    it.each(['openid-configuration', 'jwks'])(
      'answers unavailable for an interrupted 200 %s body without retrying',
      async endpoint => {
        const provider = await createProvider(issuer, STS_ISSUER);
        const token = await signToken(provider, claims);
        const local = providerFetch([provider]);
        const interruptedUrl = `${issuer}/.well-known/${endpoint}`;
        let interrupt = true;
        let interruptedRequests = 0;
        let readFailures = 0;
        const verifier = new IdentityVerifier({
          policies: policies.all(),
          environment: 'production',
          audience: STS_ISSUER,
          fetch: async (url, init) => {
            if (!interrupt || url !== interruptedUrl) return local.fetch(url, init);
            interruptedRequests += 1;
            const body = new ReadableStream<Uint8Array>({
              start(controller) {
                controller.enqueue(new TextEncoder().encode('{'));
              },
              pull(controller) {
                readFailures += 1;
                controller.error(new TypeError('provider connection lost'));
              },
            });
            return new Response(body, {
              status: 200,
              headers: { 'content-type': 'application/json' },
            });
          },
        });
        expect(await verifier.verify(token)).toEqual({
          status: 'unavailable',
          stage: endpoint === 'openid-configuration' ? 'discovery' : 'jwks',
          outcome: 'unavailable',
        });
        expect(interruptedRequests).toBe(1);
        expect(readFailures).toBe(1);
        interrupt = false;
        expect(await verifier.verify(token)).toMatchObject({ status: 'verified', workload });
      }
    );
  });
});

describe('key set caching', () => {
  it('discovers a provider once per verifier and reuses the key set', async () => {
    const { verify, local, provider } = await fixture('production');
    const token = await signToken(provider(FLY_ISSUER), FLY_CLAIMS);
    await verify(token);
    await verify(token);
    expect(local.calls.get(`${FLY_ISSUER}/.well-known/openid-configuration`)).toBe(1);
    expect(local.calls.get(`${FLY_ISSUER}/.well-known/jwks`)).toBe(1);
  });

  it('rejects non-HTTPS or cross-origin jwks_uri, deduplicates cold discovery, and negatively caches failures', async () => {
    const { provider } = await fixture('production');
    const token = await signToken(provider(FLY_ISSUER), FLY_CLAIMS);
    let discoveryCalls = 0;
    const crossOriginVerifier = new IdentityVerifier({
      environment: 'production',
      audience: STS_ISSUER,
      policies: policies.all(),
      fetch: async url => {
        const href = typeof url === 'string' ? url : url instanceof URL ? url.href : url.url;
        if (href.endsWith('/.well-known/openid-configuration')) {
          discoveryCalls += 1;
          return Response.json({
            issuer: FLY_ISSUER,
            jwks_uri: 'https://evil.example/jwks.json',
          });
        }
        throw new Error(`unexpected fetch ${href}`);
      },
    });
    const res1 = await crossOriginVerifier.verify(token);
    const res2 = await crossOriginVerifier.verify(token);
    expect(res1).toMatchObject({ status: 'unavailable' });
    expect(res2).toMatchObject({ status: 'unavailable' });
    // Negative cache avoids re-fetching discovery within 30s of failure.
    expect(discoveryCalls).toBe(1);
  });

  it('requests discovery and the standard jwks concurrently on a cold lookup', async () => {
    const provider = await createProvider(FLY_ISSUER, STS_ISSUER);
    const token = await signToken(provider, FLY_CLAIMS);
    const local = providerFetch([provider]);
    const discoveryUrl = `${FLY_ISSUER}/.well-known/openid-configuration`;
    const jwksUrl = `${FLY_ISSUER}/.well-known/jwks`;
    const releaseDiscovery = Promise.withResolvers<void>();
    const seen: string[] = [];
    const verifier = new IdentityVerifier({
      policies: policies.all(),
      environment: 'production',
      audience: STS_ISSUER,
      fetch: async (url, init) => {
        const href = typeof url === 'string' ? url : url instanceof URL ? url.href : url.url;
        seen.push(href);
        if (href === discoveryUrl) await releaseDiscovery.promise;
        return await local.fetch(url, init);
      },
    });
    const pending = verifier.verify(token);
    expect(seen).toContain(discoveryUrl);
    expect(seen).toContain(jwksUrl);
    releaseDiscovery.resolve();
    expect(await pending).toMatchObject({ status: 'verified', workload: 'fly-app' });
  });

  it('keeps a slow healthy owner instead of replacing it and caches its key set', async () => {
    const provider = await createProvider(FLY_ISSUER, STS_ISSUER);
    const token = await signToken(provider, FLY_CLAIMS);
    const local = providerFetch([provider]);
    const verifier = new IdentityVerifier({
      policies: policies.all(),
      environment: 'production',
      audience: STS_ISSUER,
      fetch: async (url, init) => {
        await new Promise(resolve => setTimeout(resolve, 1_200));
        return await local.fetch(url, init);
      },
    });
    const results = await Promise.all([
      verifier.verify(token),
      verifier.verify(token),
      verifier.verify(token),
    ]);
    expect(results.every(result => result.status === 'verified')).toBe(true);
    expect(local.calls.get(`${FLY_ISSUER}/.well-known/openid-configuration`)).toBe(1);
    expect(local.calls.get(`${FLY_ISSUER}/.well-known/jwks`)).toBe(1);
    expect((await verifier.verify(token)).status).toBe('verified');
    expect(local.calls.get(`${FLY_ISSUER}/.well-known/openid-configuration`)).toBe(1);
    expect(local.calls.get(`${FLY_ISSUER}/.well-known/jwks`)).toBe(1);
  });

  it('caps coalesced waiters for one issuer', async () => {
    const provider = await createProvider(FLY_ISSUER, STS_ISSUER);
    const token = await signToken(provider, FLY_CLAIMS);
    const local = providerFetch([provider]);
    const release = Promise.withResolvers<void>();
    let hold = true;
    const verifier = new IdentityVerifier({
      policies: policies.all(),
      environment: 'production',
      audience: STS_ISSUER,
      fetch: async (url, init) => {
        if (hold) await release.promise;
        return await local.fetch(url, init);
      },
    });
    const owner = verifier.verify(token);
    const followers = Array.from({ length: 129 }, () => verifier.verify(token));
    hold = false;
    release.resolve();
    const results = await Promise.all([owner, ...followers]);
    expect(results.filter(result => result.status === 'verified')).toHaveLength(129);
    expect(results.filter(result => result.status === 'unavailable')).toHaveLength(1);
  });

  it('does not extend the refused-origin cache when a cached refusal is answered', async () => {
    const { provider } = await fixture('production');
    const token = await signToken(provider(FLY_ISSUER), FLY_CLAIMS);
    const base = Date.now();
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(base);
      let discoveryCalls = 0;
      const verifier = new IdentityVerifier({
        policies: policies.all(),
        environment: 'production',
        audience: STS_ISSUER,
        fetch: async url => {
          const href = typeof url === 'string' ? url : url instanceof URL ? url.href : url.url;
          if (href.endsWith('/.well-known/openid-configuration')) {
            discoveryCalls += 1;
            return Response.json({
              issuer: FLY_ISSUER,
              jwks_uri: 'https://evil.example/jwks.json',
            });
          }
          throw new Error(`unexpected fetch ${href}`);
        },
      });
      expect(await verifier.verify(token)).toMatchObject({ status: 'unavailable' });
      expect(discoveryCalls).toBe(1);
      vi.setSystemTime(base + 20_000);
      expect(await verifier.verify(token)).toMatchObject({ status: 'unavailable' });
      expect(discoveryCalls).toBe(1);
      vi.setSystemTime(base + 31_000);
      expect(await verifier.verify(token)).toMatchObject({ status: 'unavailable' });
      expect(discoveryCalls).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('uses a same-origin discovered jwks_uri when the standard endpoint fails', async () => {
    const provider = await createProvider(FLY_ISSUER, STS_ISSUER);
    const token = await signToken(provider, FLY_CLAIMS);
    const custom = `${FLY_ISSUER}/custom-jwks`;
    const calls: string[] = [];
    const verifier = new IdentityVerifier({
      policies: policies.all(),
      environment: 'production',
      audience: STS_ISSUER,
      fetch: async url => {
        const href = typeof url === 'string' ? url : url instanceof URL ? url.href : url.url;
        calls.push(href);
        if (href === `${FLY_ISSUER}/.well-known/openid-configuration`) {
          return Response.json({ issuer: FLY_ISSUER, jwks_uri: custom });
        }
        if (href === custom) return Response.json(provider.jwks);
        return new Response('upstream unavailable', { status: 503 });
      },
    });
    expect(await verifier.verify(token)).toMatchObject({ status: 'verified', workload: 'fly-app' });
    expect(calls.filter(url => url === custom)).toHaveLength(1);
    expect(calls.filter(url => url === `${FLY_ISSUER}/.well-known/jwks`)).toHaveLength(1);
  });

  it('coalesces concurrent cold lookups into one discovery and one jwks fetch', async () => {
    const { verify, local, provider } = await fixture('production');
    const token = await signToken(provider(FLY_ISSUER), FLY_CLAIMS);
    const results = await Promise.all([verify(token), verify(token), verify(token)]);
    expect(results.every(result => result.status === 'verified')).toBe(true);
    expect(local.calls.get(`${FLY_ISSUER}/.well-known/openid-configuration`)).toBe(1);
    expect(local.calls.get(`${FLY_ISSUER}/.well-known/jwks`)).toBe(1);
  });

  it('reloads the key set after invalidateJwks', async () => {
    const provider = await createProvider(FLY_ISSUER, STS_ISSUER);
    const local = providerFetch([provider]);
    const verifier = new IdentityVerifier({
      policies: policies.all(),
      environment: 'production',
      audience: STS_ISSUER,
      fetch: local.fetch,
    });
    const token = await signToken(provider, FLY_CLAIMS);
    expect((await verifier.verify(token)).status).toBe('verified');
    verifier.invalidateJwks(FLY_ISSUER);
    expect((await verifier.verify(token)).status).toBe('verified');
    expect(local.calls.get(`${FLY_ISSUER}/.well-known/openid-configuration`)).toBe(2);
    expect(local.calls.get(`${FLY_ISSUER}/.well-known/jwks`)).toBe(2);
  });
});

describe('provider token header', () => {
  function withHeader(token: string, header: Record<string, unknown>): string {
    const [, payload, signature] = token.split('.');
    const encoded = base64url.encode(new TextEncoder().encode(JSON.stringify(header)));
    return `${encoded}.${payload}.${signature}`;
  }

  const kid = `${GITHUB_ISSUER}-key`;

  it.each(['JWT', 'jwt'])('accepts a token typed %s', async typ => {
    const { verify, provider } = await fixture('production');
    const token = await new SignJWT(GITHUB_CLAIMS)
      .setProtectedHeader({ alg: 'RS256', kid, typ })
      .setIssuer(GITHUB_ISSUER)
      .setAudience(STS_ISSUER)
      .setIssuedAt()
      .setExpirationTime('10m')
      .sign(provider(GITHUB_ISSUER).privateKey);
    expect(await verify(token)).toMatchObject({ status: 'verified', workload: 'ci-release' });
  });

  it.each(['at+jwt', 'AT+JWT', 'secevent+jwt', 'dpop+jwt', 'logout+jwt', 'JOSE', ''])(
    'refuses a token typed %j without any provider fetch',
    async typ => {
      const { verify, provider, local } = await fixture('production');
      const token = await signToken(provider(GITHUB_ISSUER), GITHUB_CLAIMS);
      expect(await verify(withHeader(token, { alg: 'RS256', kid, typ }))).toEqual({
        status: 'denied',
        reason: 'identity_rejected',
      });
      expect(local.calls.size).toBe(0);
    }
  );

  it.each([
    ['an unknown extension', { crit: ['urn:example:ext'], 'urn:example:ext': true }],
    ['b64', { crit: ['b64'], b64: false }],
    ['an empty list', { crit: [] }],
  ])('refuses a token with crit naming %s without any provider fetch', async (_, extra) => {
    const { verify, provider, local } = await fixture('production');
    const token = await signToken(provider(GITHUB_ISSUER), GITHUB_CLAIMS);
    expect(await verify(withHeader(token, { alg: 'RS256', kid, typ: 'JWT', ...extra }))).toEqual({
      status: 'denied',
      reason: 'identity_rejected',
    });
    expect(local.calls.size).toBe(0);
  });
});

describe('GitHub protected-ref pin', () => {
  const PROTECTED_WORKFLOW = 'acme/protected/.github/workflows/deploy.yml@refs/heads/main';
  const PROTECTED_CLAIMS = {
    sub: 'repo:acme@456/protected@321:environment:protected',
    repository_id: '321',
    repository_owner_id: '456',
    repository: 'acme/protected',
    repository_owner: 'acme',
    environment: 'protected',
    ref: 'refs/heads/main',
    ref_protected: 'true',
    event_name: 'workflow_dispatch',
    job_workflow_ref: PROTECTED_WORKFLOW,
    workflow_ref: PROTECTED_WORKFLOW,
    run_id: '9001',
  };

  it('accepts a run whose ref GitHub reports as protected', async () => {
    const { verify, provider } = await fixture('production');
    const token = await signToken(provider(GITHUB_ISSUER), PROTECTED_CLAIMS);
    expect(await verify(token)).toMatchObject({ status: 'verified', workload: 'ci-protected' });
  });

  it.each([
    ['an unprotected ref', { ref_protected: 'false' }],
    ['a missing claim', { ref_protected: undefined }],
    ['a boolean claim', { ref_protected: true }],
    ['another spelling', { ref_protected: 'TRUE' }],
  ] satisfies Array<[string, JWTPayload]>)(
    'refuses %s under the policy workload',
    async (_, override) => {
      const { verify, provider } = await fixture('production');
      const token = await signToken(provider(GITHUB_ISSUER), {
        ...PROTECTED_CLAIMS,
        ...override,
      });
      expect(await verify(token)).toMatchObject({
        status: 'denied',
        reason: 'identity_rejected',
        subject: { actor: 'ci-protected' },
      });
    }
  );

  it('does not require the claim of a policy without the pin', async () => {
    const { verify, provider } = await fixture('production');
    const token = await signToken(provider(GITHUB_ISSUER), {
      ...GITHUB_CLAIMS,
      ref_protected: 'false',
    });
    expect(await verify(token)).toMatchObject({ status: 'verified', workload: 'ci-release' });
  });
});

describe('single STS audience', () => {
  it('throws for an empty audience', () => {
    expect(
      () =>
        new IdentityVerifier({
          policies: policies.all(),
          environment: 'production',
          audience: '',
          fetch: async () => new Response('unused', { status: 500 }),
        })
    ).toThrow(/requires an audience/);
  });

  it.each([
    ['a foreign audience', FOREIGN_AUDIENCE],
    ['a singleton foreign audience array', [FOREIGN_AUDIENCE]],
  ] satisfies Array<[string, string | string[]]>)(
    'refuses a GitHub token with %s',
    async (_name, audience) => {
      const { verify, provider } = await fixture('production');
      const token = await signToken(provider(GITHUB_ISSUER), GITHUB_CLAIMS, { audience });
      expect(await verify(token)).toEqual({ status: 'denied', reason: 'identity_rejected' });
    }
  );

  it.each([
    ['a foreign audience', FOREIGN_AUDIENCE],
    ['an audience array naming both issuers', [STS_ISSUER, FOREIGN_AUDIENCE]],
    ['a singleton foreign audience array', [FOREIGN_AUDIENCE]],
  ] satisfies Array<[string, string | string[]]>)(
    'refuses a GCP token with %s',
    async (_name, aud) => {
      const { verify, sign } = await googleFixture('production', GOOGLE_POLICY);
      expect(await verify(await sign({ aud }))).toEqual({
        status: 'denied',
        reason: 'identity_rejected',
      });
    }
  );
});
