import type * as StsContractsModule from '@kilocode/sts-contracts';
import { TOKEN_CLOCK_SKEW_SECONDS } from '@kilocode/sts-contracts';
import {
  base64url,
  exportJWK,
  generateKeyPair,
  SignJWT,
  type JWTHeaderParameters,
  type JWTPayload,
} from 'jose';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as IdentityVerifyModule from '../../src/identity/verify';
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
    const issuedAt = Math.floor(Date.now() / 1000) + TOKEN_CLOCK_SKEW_SECONDS + 5;
    const token = await signToken(provider(FLY_ISSUER), FLY_CLAIMS, {
      issuedAt,
      expiresAt: issuedAt + 900,
    });
    expect(await verify(token)).toEqual({ status: 'denied', reason: 'identity_rejected' });
  });

  it('accepts a token issued within the clock skew and refuses one past it', async () => {
    const { verify, provider } = await fixture('production');
    const now = Math.floor(Date.now() / 1000);
    const withinFutureIat = await signToken(provider(FLY_ISSUER), FLY_CLAIMS, {
      issuedAt: now + TOKEN_CLOCK_SKEW_SECONDS - 5,
      expiresAt: now + 900,
    });
    expect(await verify(withinFutureIat)).toMatchObject({ status: 'verified' });
    const pastFutureIat = await signToken(provider(FLY_ISSUER), FLY_CLAIMS, {
      issuedAt: now + TOKEN_CLOCK_SKEW_SECONDS + 5,
      expiresAt: now + 900,
    });
    expect(await verify(pastFutureIat)).toEqual({ status: 'denied', reason: 'identity_rejected' });
  });

  it('accepts a token expired within the clock skew and refuses one past it', async () => {
    const { verify, provider } = await fixture('production');
    const now = Math.floor(Date.now() / 1000);
    const withinExpired = await signToken(provider(FLY_ISSUER), FLY_CLAIMS, {
      issuedAt: now - 900,
      expiresAt: now - TOKEN_CLOCK_SKEW_SECONDS + 30,
    });
    expect(await verify(withinExpired)).toMatchObject({ status: 'verified' });
    const pastExpired = await signToken(provider(FLY_ISSUER), FLY_CLAIMS, {
      issuedAt: now - 900,
      expiresAt: now - TOKEN_CLOCK_SKEW_SECONDS - 5,
    });
    expect(await verify(pastExpired)).toEqual({ status: 'denied', reason: 'identity_rejected' });
  });

  it('follows TOKEN_CLOCK_SKEW_SECONDS from @kilocode/sts-contracts across expiry and future-iat checks', async () => {
    const customSkew = 15;
    const actual = await vi.importActual<typeof StsContractsModule>('@kilocode/sts-contracts');
    vi.doMock('@kilocode/sts-contracts', () => ({
      ...actual,
      TOKEN_CLOCK_SKEW_SECONDS: customSkew,
    }));
    try {
      const moduleSpecifier = '../../src/identity/verify?clock-skew-drift';
      const {
        IdentityVerifier: MockedIdentityVerifier,
        attestationExpired: mockedAttestationExpired,
      } = (await import(/* @vite-ignore */ moduleSpecifier)) as typeof IdentityVerifyModule;
      const expBase = 1_700_000_000;
      expect(mockedAttestationExpired('fly', expBase, expBase + customSkew - 1)).toBe(false);
      expect(mockedAttestationExpired('fly', expBase, expBase + customSkew)).toBe(true);
      expect(mockedAttestationExpired('gcp', expBase, expBase - 1)).toBe(false);
      expect(mockedAttestationExpired('gcp', expBase, expBase)).toBe(true);

      const flyProvider = await createProvider(FLY_ISSUER, STS_ISSUER);
      const local = providerFetch([flyProvider]);
      const verifier = new MockedIdentityVerifier({
        policies: policies.all(),
        environment: 'production',
        audience: STS_ISSUER,
        fetch: local.fetch,
      });
      const now = Math.floor(Date.now() / 1000);
      const withinFutureIat = await signToken(flyProvider, FLY_CLAIMS, {
        issuedAt: now + customSkew - 7,
        expiresAt: now + 900,
      });
      expect(await verifier.verify(withinFutureIat)).toMatchObject({ status: 'verified' });
      const pastFutureIat = await signToken(flyProvider, FLY_CLAIMS, {
        issuedAt: now + customSkew + 10,
        expiresAt: now + 900,
      });
      expect(await verifier.verify(pastFutureIat)).toEqual({
        status: 'denied',
        reason: 'identity_rejected',
      });

      const withinExpired = await signToken(flyProvider, FLY_CLAIMS, {
        issuedAt: now - 900,
        expiresAt: now - customSkew + 8,
      });
      expect(await verifier.verify(withinExpired)).toMatchObject({ status: 'verified' });
      const pastExpired = await signToken(flyProvider, FLY_CLAIMS, {
        issuedAt: now - 900,
        expiresAt: now - customSkew - 10,
      });
      expect(await verifier.verify(pastExpired)).toEqual({
        status: 'denied',
        reason: 'identity_rejected',
      });
    } finally {
      vi.doUnmock('@kilocode/sts-contracts');
    }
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
      attestationJti: expect.any(String),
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

  it('starts discovery and the speculative canonical JWKS fetch concurrently and reuses it', async () => {
    const cases: Array<[string, JWTPayload, string]> = [
      [FLY_ISSUER, FLY_CLAIMS, 'fly-app'],
      [GITHUB_ISSUER, GITHUB_CLAIMS, 'ci-release'],
    ];
    for (const [issuer, claims, workload] of cases) {
      const { provider } = await fixture('production');
      const token = await signToken(provider(issuer), claims);
      const discoveryGate = Promise.withResolvers<void>();
      const jwksGate = Promise.withResolvers<void>();
      const requested: string[] = [];
      const verifier = new IdentityVerifier({
        policies: policies.all(),
        environment: 'production',
        audience: STS_ISSUER,
        fetch: async input => {
          const url =
            typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
          requested.push(url);
          if (url === `${issuer}/.well-known/openid-configuration`) {
            await discoveryGate.promise;
            return Response.json({ issuer, jwks_uri: `${issuer}/.well-known/jwks` });
          }
          if (url === `${issuer}/.well-known/jwks`) {
            await jwksGate.promise;
            return Response.json(provider(issuer).jwks);
          }
          return new Response('not found', { status: 404 });
        },
      });
      const pending = verifier.verify(token);
      await Promise.resolve();
      const startedBeforeResolution = [...requested];
      discoveryGate.resolve();
      jwksGate.resolve();
      expect(startedBeforeResolution).toHaveLength(2);
      expect(startedBeforeResolution).toContain(`${issuer}/.well-known/openid-configuration`);
      expect(startedBeforeResolution).toContain(`${issuer}/.well-known/jwks`);
      expect(await pending).toMatchObject({ status: 'verified', workload });
      expect(requested.filter(url => url.endsWith('/.well-known/jwks'))).toHaveLength(1);
      expect(requested.filter(url => url.endsWith('/openid-configuration'))).toHaveLength(1);
    }
  });

  it('aborts the speculative JWKS and fetches a discovered non-standard same-origin URI', async () => {
    const { provider } = await fixture('production');
    const token = await signToken(provider(FLY_ISSUER), FLY_CLAIMS);
    const canonicalUrl = `${FLY_ISSUER}/.well-known/jwks`;
    const customUrl = `${FLY_ISSUER}/.well-known/custom-jwks`;
    const canonicalGate = Promise.withResolvers<void>();
    let speculativeSignal: AbortSignal | null | undefined;
    let canonicalCalls = 0;
    let customCalls = 0;
    const verifier = new IdentityVerifier({
      policies: policies.all(),
      environment: 'production',
      audience: STS_ISSUER,
      fetch: async (input, init) => {
        const url =
          typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        if (url === `${FLY_ISSUER}/.well-known/openid-configuration`) {
          return Response.json({ issuer: FLY_ISSUER, jwks_uri: customUrl });
        }
        if (url === canonicalUrl) {
          canonicalCalls += 1;
          speculativeSignal = init?.signal;
          await canonicalGate.promise;
          return Response.json(provider(FLY_ISSUER).jwks);
        }
        if (url === customUrl) {
          customCalls += 1;
          return Response.json(provider(FLY_ISSUER).jwks);
        }
        return new Response('not found', { status: 404 });
      },
    });
    expect(await verifier.verify(token)).toMatchObject({ status: 'verified', workload: 'fly-app' });
    expect(canonicalCalls).toBe(1);
    expect(speculativeSignal?.aborted).toBe(true);
    expect(customCalls).toBe(1);
    canonicalGate.resolve();
    await Promise.resolve();
    const secondToken = await signToken(provider(FLY_ISSUER), FLY_CLAIMS);
    expect(await verifier.verify(secondToken)).toMatchObject({
      status: 'verified',
      workload: 'fly-app',
    });
    expect(canonicalCalls).toBe(1);
    expect(customCalls).toBe(1);
  });

  it('aborts the speculative JWKS when discovery fails and reports the discovery stage', async () => {
    const { provider } = await fixture('production');
    const token = await signToken(provider(FLY_ISSUER), FLY_CLAIMS);
    let speculativeSignal: AbortSignal | null | undefined;
    let aborted = false;
    const verifier = new IdentityVerifier({
      policies: policies.all(),
      environment: 'production',
      audience: STS_ISSUER,
      fetch: async (input, init) => {
        const url =
          typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        if (url === `${FLY_ISSUER}/.well-known/openid-configuration`) {
          return new Response('upstream unavailable', { status: 503 });
        }
        if (url === `${FLY_ISSUER}/.well-known/jwks`) {
          speculativeSignal = init?.signal;
          return new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener(
              'abort',
              () => {
                aborted = true;
                reject(new DOMException('aborted', 'AbortError'));
              },
              { once: true }
            );
          });
        }
        return new Response('not found', { status: 404 });
      },
    });
    expect(await verifier.verify(token)).toEqual({
      status: 'unavailable',
      stage: 'discovery',
      outcome: 'unavailable',
    });
    expect(speculativeSignal?.aborted).toBe(true);
    expect(aborted).toBe(true);
  });

  it('coalesces concurrent cold misses into one discovery and one JWKS fetch', async () => {
    const { provider } = await fixture('production');
    const token = await signToken(provider(FLY_ISSUER), FLY_CLAIMS);
    const discoveryGate = Promise.withResolvers<void>();
    const jwksGate = Promise.withResolvers<void>();
    let discoveryCalls = 0;
    let jwksCalls = 0;
    const verifier = new IdentityVerifier({
      policies: policies.all(),
      environment: 'production',
      audience: STS_ISSUER,
      fetch: async input => {
        const url =
          typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        if (url === `${FLY_ISSUER}/.well-known/openid-configuration`) {
          discoveryCalls += 1;
          await discoveryGate.promise;
          return Response.json({ issuer: FLY_ISSUER, jwks_uri: `${FLY_ISSUER}/.well-known/jwks` });
        }
        if (url === `${FLY_ISSUER}/.well-known/jwks`) {
          jwksCalls += 1;
          await jwksGate.promise;
          return Response.json(provider(FLY_ISSUER).jwks);
        }
        return new Response('not found', { status: 404 });
      },
    });
    const pending = Array.from({ length: 8 }, () => verifier.verify(token));
    await Promise.resolve();
    const started = { discoveryCalls, jwksCalls };
    discoveryGate.resolve();
    jwksGate.resolve();
    const outcomes = await Promise.all(pending);
    for (const outcome of outcomes) {
      expect(outcome).toMatchObject({ status: 'verified', workload: 'fly-app' });
    }
    expect(started).toEqual({ discoveryCalls: 1, jwksCalls: 1 });
    expect(discoveryCalls).toBe(1);
    expect(jwksCalls).toBe(1);
  });

  it('coalesces concurrent cold failures without fanning out and recovers on the next request', async () => {
    const { provider } = await fixture('production');
    const token = await signToken(provider(FLY_ISSUER), FLY_CLAIMS);
    let fail = true;
    let discoveryCalls = 0;
    let jwksCalls = 0;
    const verifier = new IdentityVerifier({
      policies: policies.all(),
      environment: 'production',
      audience: STS_ISSUER,
      fetch: async (input, init) => {
        const url =
          typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        if (fail) {
          if (url === `${FLY_ISSUER}/.well-known/openid-configuration`) {
            discoveryCalls += 1;
            return new Response('upstream unavailable', { status: 503 });
          }
          if (url === `${FLY_ISSUER}/.well-known/jwks`) {
            jwksCalls += 1;
            return new Promise<Response>((_resolve, reject) => {
              init?.signal?.addEventListener(
                'abort',
                () => reject(new DOMException('aborted', 'AbortError')),
                { once: true }
              );
            });
          }
        }
        if (url === `${FLY_ISSUER}/.well-known/openid-configuration`) {
          discoveryCalls += 1;
          return Response.json({ issuer: FLY_ISSUER, jwks_uri: `${FLY_ISSUER}/.well-known/jwks` });
        }
        if (url === `${FLY_ISSUER}/.well-known/jwks`) {
          jwksCalls += 1;
          return Response.json(provider(FLY_ISSUER).jwks);
        }
        return new Response('not found', { status: 404 });
      },
    });
    const outcomes = await Promise.all(Array.from({ length: 6 }, () => verifier.verify(token)));
    for (const outcome of outcomes) {
      expect(outcome).toEqual({
        status: 'unavailable',
        stage: 'discovery',
        outcome: 'unavailable',
      });
    }
    expect(discoveryCalls).toBe(1);
    expect(jwksCalls).toBe(1);
    fail = false;
    expect(await verifier.verify(token)).toMatchObject({ status: 'verified' });
    expect(discoveryCalls).toBe(2);
    expect(jwksCalls).toBe(2);
  });

  it('keeps following a healthy fill that outlasts the initial follower backoff', async () => {
    // Fake timers without Date: workerd can leave Date.now() frozen across timers.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const { provider } = await fixture('production');
      const token = await signToken(provider(FLY_ISSUER), FLY_CLAIMS);
      const gate = Promise.withResolvers<void>();
      let discoveryCalls = 0;
      let jwksCalls = 0;
      const verifier = new IdentityVerifier({
        policies: policies.all(),
        environment: 'production',
        audience: STS_ISSUER,
        fetch: async input => {
          const url =
            typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
          if (url === `${FLY_ISSUER}/.well-known/openid-configuration`) {
            discoveryCalls += 1;
            await gate.promise;
            return Response.json({
              issuer: FLY_ISSUER,
              jwks_uri: `${FLY_ISSUER}/.well-known/jwks`,
            });
          }
          if (url === `${FLY_ISSUER}/.well-known/jwks`) {
            jwksCalls += 1;
            await gate.promise;
            return Response.json(provider(FLY_ISSUER).jwks);
          }
          return new Response('not found', { status: 404 });
        },
      });
      const pending = [verifier.verify(token), verifier.verify(token)];
      // Longer than the old fixed 465 ms follower window: the live owner's heartbeat keeps the
      // marker fresh, so the follower waits instead of starting a duplicate fill.
      await vi.advanceTimersByTimeAsync(600);
      // An unrelated request advances Date.now() while the owner's timer heartbeat continues.
      // The follower must judge liveness by heartbeat ticks, not elapsed wall time, or it
      // would steal ownership of the healthy fill.
      const jump = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 1_000);
      try {
        await vi.advanceTimersByTimeAsync(250);
        gate.resolve();
        // The follower's next poll wakes it to observe the owner's freshly cached key set.
        await vi.advanceTimersByTimeAsync(250);
        for (const outcome of await Promise.all(pending)) {
          expect(outcome).toMatchObject({ status: 'verified', workload: 'fly-app' });
        }
        expect(discoveryCalls).toBe(1);
        expect(jwksCalls).toBe(1);
      } finally {
        jump.mockRestore();
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it('serves a follower on a taken-over marker from the replacement owner cache', async () => {
    // Fake timers without Date: abandoned takeover must not require Date.now() to advance.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const { provider } = await fixture('production');
      const token = await signToken(provider(FLY_ISSUER), FLY_CLAIMS);
      const hungOwner = Promise.withResolvers<void>();
      let ownerCalls = 0;
      let discoveryCalls = 0;
      let jwksCalls = 0;
      const verifier = new IdentityVerifier({
        policies: policies.all(),
        environment: 'production',
        audience: STS_ISSUER,
        fetch: async input => {
          const url =
            typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
          if (url === `${FLY_ISSUER}/.well-known/openid-configuration`) {
            discoveryCalls += 1;
            ownerCalls += 1;
            if (ownerCalls <= 2) await hungOwner.promise;
            return Response.json({
              issuer: FLY_ISSUER,
              jwks_uri: `${FLY_ISSUER}/.well-known/jwks`,
            });
          }
          if (url === `${FLY_ISSUER}/.well-known/jwks`) {
            jwksCalls += 1;
            ownerCalls += 1;
            if (ownerCalls <= 2) await hungOwner.promise;
            return Response.json(provider(FLY_ISSUER).jwks);
          }
          return new Response('not found', { status: 404 });
        },
      });
      // Emulate a cancelled owner request context: workerd drops its timers, so this owner's
      // heartbeat never advances while its provider fetch stays pending.
      let abandoned: Promise<VerifyOutcome>;
      const savedSetTimeout = globalThis.setTimeout;
      globalThis.setTimeout = (() => 0) as unknown as typeof setTimeout;
      try {
        abandoned = verifier.verify(token);
      } finally {
        globalThis.setTimeout = savedSetTimeout;
      }
      const replacement = verifier.verify(token);
      await vi.advanceTimersByTimeAsync(1);
      // Join the old marker while it is active, one millisecond into the replacement's wait.
      const lateFollower = verifier.verify(token);
      // At t=715 the replacement's accumulated stale poll time crosses the takeover threshold
      // and its fill populates the cache; the late follower wakes at t=716.
      await vi.advanceTimersByTimeAsync(714);
      expect(await replacement).toMatchObject({ status: 'verified', workload: 'fly-app' });
      await vi.advanceTimersByTimeAsync(1);
      expect(await lateFollower).toMatchObject({ status: 'verified', workload: 'fly-app' });
      expect(discoveryCalls).toBe(2);
      expect(jwksCalls).toBe(2);
      hungOwner.resolve();
      await abandoned;
    } finally {
      vi.useRealTimers();
    }
  });

  it('applies the untrusted-jwks-uri refusal cache to rotation refreshes', async () => {
    vi.useFakeTimers();
    try {
      const start = new Date('2026-12-21T12:00:00Z');
      vi.setSystemTime(start);
      const { provider } = await fixture('production');
      const issuedAt = Math.floor(start.getTime() / 1000);
      const token = await signToken(provider(FLY_ISSUER), FLY_CLAIMS, {
        issuedAt,
        expiresAt: issuedAt + 3 * 60 * 60,
      });
      const unknownKidToken = await new SignJWT(FLY_CLAIMS)
        .setProtectedHeader({ alg: 'RS256', kid: 'missing-key' })
        .setIssuer(FLY_ISSUER)
        .setAudience(STS_ISSUER)
        .setIssuedAt(issuedAt)
        .setExpirationTime(issuedAt + 3 * 60 * 60)
        .sign(provider(FLY_ISSUER).privateKey);
      let jwksUri = `${FLY_ISSUER}/.well-known/jwks`;
      let discoveryCalls = 0;
      let jwksCalls = 0;
      const verifier = new IdentityVerifier({
        policies: policies.all(),
        environment: 'production',
        audience: STS_ISSUER,
        fetch: async input => {
          const url =
            typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
          if (url === `${FLY_ISSUER}/.well-known/openid-configuration`) {
            discoveryCalls += 1;
            return Response.json({ issuer: FLY_ISSUER, jwks_uri: jwksUri });
          }
          if (url === `${FLY_ISSUER}/.well-known/jwks`) {
            jwksCalls += 1;
            return Response.json(provider(FLY_ISSUER).jwks);
          }
          return new Response('not found', { status: 404 });
        },
      });
      expect(await verifier.verify(token)).toMatchObject({ status: 'verified' });
      expect(discoveryCalls).toBe(1);
      expect(jwksCalls).toBe(1);
      // Refresh the key set late in the discovery TTL so its 10-minute cache outlives discovery.
      vi.setSystemTime(start.getTime() + 55 * 60 * 1000);
      expect(await verifier.verify(token)).toMatchObject({ status: 'verified' });
      expect(jwksCalls).toBe(2);
      // Discovery expired; the cached key set is still fresh when an unknown kid triggers rotation.
      vi.setSystemTime(start.getTime() + 60 * 60 * 1000 + 1_000);
      jwksUri = 'https://evil.example/jwks.json';
      expect(await verifier.verify(unknownKidToken)).toEqual({
        status: 'unavailable',
        stage: 'discovery',
        outcome: 'unavailable',
      });
      expect(discoveryCalls).toBe(2);
      const jwksCallsAfterRefusal = jwksCalls;
      expect(await verifier.verify(unknownKidToken)).toEqual({
        status: 'unavailable',
        stage: 'discovery',
        outcome: 'unavailable',
      });
      expect(discoveryCalls).toBe(2);
      expect(jwksCalls).toBe(jwksCallsAfterRefusal);
    } finally {
      vi.useRealTimers();
    }
  });

  it('coalesces concurrent post-cooldown key-rotation refreshes', async () => {
    const key1 = await generateKeyPair('RS256', { extractable: true });
    const key2 = await generateKeyPair('RS256', { extractable: true });
    const jwk1 = { ...(await exportJWK(key1.publicKey)), kid: 'rot-1', alg: 'RS256', use: 'sig' };
    const jwk2 = { ...(await exportJWK(key2.publicKey)), kid: 'rot-2', alg: 'RS256', use: 'sig' };
    const nowSeconds = Math.floor(Date.now() / 1000);
    const signWith = async (privateKey: CryptoKey, kid: string) =>
      await new SignJWT({ ...GOOGLE_CLAIMS, iat: nowSeconds, exp: nowSeconds + 600 })
        .setProtectedHeader({ alg: 'RS256', kid })
        .sign(privateKey);
    const oldToken = await signWith(key1.privateKey, 'rot-1');
    const newToken = await signWith(key2.privateKey, 'rot-2');
    const refreshGate = Promise.withResolvers<void>();
    const refreshStarted = Promise.withResolvers<void>();
    let jwksCalls = 0;
    const verifier = new IdentityVerifier({
      policies: loadPolicies({ 'runtime-renewal.yaml': GOOGLE_POLICY }).all(),
      environment: 'production',
      audience: STS_ISSUER,
      fetch: async () => {
        jwksCalls += 1;
        if (jwksCalls === 1) return Response.json({ keys: [jwk1] });
        refreshStarted.resolve();
        await refreshGate.promise;
        return Response.json({ keys: [jwk2] });
      },
    });
    expect(await verifier.verify(oldToken)).toMatchObject({ status: 'verified' });
    const now = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 31_000);
    try {
      const pending = Array.from({ length: 6 }, () => verifier.verify(newToken));
      await refreshStarted.promise;
      await new Promise<void>(resolve => setTimeout(resolve, 0));
      expect(jwksCalls).toBe(2);
      refreshGate.resolve();
      const outcomes = await Promise.all(pending);
      for (const outcome of outcomes) {
        expect(outcome).toMatchObject({ status: 'verified', workload: 'runtime-renewal' });
      }
      expect(jwksCalls).toBe(2);
    } finally {
      now.mockRestore();
    }
  });

  it('drops all cached issuer state on invalidateIssuer', async () => {
    const { provider, local } = await fixture('production');
    const token = await signToken(provider(FLY_ISSUER), FLY_CLAIMS);
    const verifier = new IdentityVerifier({
      policies: policies.all(),
      environment: 'production',
      audience: STS_ISSUER,
      fetch: local.fetch,
    });
    expect(await verifier.verify(token)).toMatchObject({ status: 'verified' });
    verifier.invalidateIssuer(FLY_ISSUER);
    expect(await verifier.verify(token)).toMatchObject({ status: 'verified' });
    expect(local.calls.get(`${FLY_ISSUER}/.well-known/openid-configuration`)).toBe(2);
    expect(local.calls.get(`${FLY_ISSUER}/.well-known/jwks`)).toBe(2);
  });

  it('invalidates the cached key set after a key-import failure', async () => {
    const { privateKey, publicKey } = await generateKeyPair('ES256', { extractable: true });
    const publicJwk = await exportJWK(publicKey);
    const keyId = `${FLY_ISSUER}-key`;
    const token = await new SignJWT(FLY_CLAIMS)
      .setProtectedHeader({ alg: 'ES256', kid: keyId })
      .setIssuer(FLY_ISSUER)
      .setAudience(STS_ISSUER)
      .setIssuedAt()
      .setExpirationTime('10m')
      .sign(privateKey);
    let fail = true;
    let discoveryCalls = 0;
    let jwksCalls = 0;
    const verifier = new IdentityVerifier({
      policies: policies.all(),
      environment: 'production',
      audience: STS_ISSUER,
      fetch: async input => {
        const url =
          typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        if (url === `${FLY_ISSUER}/.well-known/openid-configuration`) {
          discoveryCalls += 1;
          return Response.json({ issuer: FLY_ISSUER, jwks_uri: `${FLY_ISSUER}/.well-known/jwks` });
        }
        if (url === `${FLY_ISSUER}/.well-known/jwks`) {
          jwksCalls += 1;
          if (fail) {
            return Response.json({
              keys: [
                {
                  kty: 'EC',
                  crv: 'P-256',
                  kid: keyId,
                  x: 'A'.repeat(43),
                  y: 'A'.repeat(43),
                  alg: 'ES256',
                  use: 'sig',
                },
              ],
            });
          }
          return Response.json({
            keys: [{ ...publicJwk, kid: keyId, alg: 'ES256', use: 'sig' }],
          });
        }
        return new Response('not found', { status: 404 });
      },
    });
    expect(await verifier.verify(token)).toEqual({
      status: 'unavailable',
      stage: 'jwks',
      outcome: 'unavailable',
    });
    fail = false;
    expect(await verifier.verify(token)).toMatchObject({ status: 'verified' });
    expect(discoveryCalls).toBe(1);
    expect(jwksCalls).toBe(2);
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
    ['a singleton audience array naming STS', [STS_ISSUER]],
    ['an audience array naming both issuers', [STS_ISSUER, FOREIGN_AUDIENCE]],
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
    ['a singleton audience array naming STS', [STS_ISSUER]],
    ['an audience array naming both issuers', [STS_ISSUER, FOREIGN_AUDIENCE]],
  ] satisfies Array<[string, string | string[]]>)(
    'refuses a Fly token with %s',
    async (_name, audience) => {
      const { verify, provider } = await fixture('production');
      const token = await signToken(
        provider(FLY_ISSUER),
        { org_id: '1111', org_name: 'acme', app_id: '2222', app_name: 'fly-app' },
        { audience }
      );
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

describe('OIDC verifier hardening (algorithms, JWKS validation, discovery TTL, jti)', () => {
  it.each(['ES256', 'EdDSA'] as const)(
    'verifies a GitHub workload token signed with %s and extracts jti',
    async alg => {
      const { privateKey, publicKey } = await generateKeyPair(alg, { extractable: true });
      const kid = `${alg.toLowerCase()}-1`;
      const jwk = { ...(await exportJWK(publicKey)), kid, alg, use: 'sig' };
      const jwksUrl = `${GITHUB_ISSUER}/.well-known/jwks`;
      const verifier = new IdentityVerifier({
        policies: policies.all(),
        environment: 'production',
        audience: STS_ISSUER,
        fetch: async input => {
          const url =
            typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
          if (url === `${GITHUB_ISSUER}/.well-known/openid-configuration`) {
            return Response.json({ issuer: GITHUB_ISSUER, jwks_uri: jwksUrl });
          }
          if (url === jwksUrl) return Response.json({ keys: [jwk] });
          return new Response('not found', { status: 404 });
        },
      });
      const token = await new SignJWT({
        ...GITHUB_CLAIMS,
        jti: 'gh-jti-unique-1',
      })
        .setProtectedHeader({ alg, kid, typ: 'JWT' })
        .setIssuer(GITHUB_ISSUER)
        .setAudience(STS_ISSUER)
        .setIssuedAt()
        .setExpirationTime('5m')
        .sign(privateKey);
      expect(await verifier.verify(token)).toMatchObject({
        status: 'verified',
        workload: 'ci-release',
        provider: 'github',
        attestationJti: 'gh-jti-unique-1',
      });
    }
  );

  it('refuses a GitHub JWKS carrying private key material as unavailable', async () => {
    const { privateKey } = await generateKeyPair('ES256', { extractable: true });
    const leaked = { ...(await exportJWK(privateKey)), kid: 'leaked-1', alg: 'ES256', use: 'sig' };
    const jwksUrl = `${GITHUB_ISSUER}/.well-known/jwks`;
    const verifier = new IdentityVerifier({
      policies: policies.all(),
      environment: 'production',
      audience: STS_ISSUER,
      fetch: async input => {
        const url =
          typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        if (url === `${GITHUB_ISSUER}/.well-known/openid-configuration`) {
          return Response.json({ issuer: GITHUB_ISSUER, jwks_uri: jwksUrl });
        }
        if (url === jwksUrl) return Response.json({ keys: [leaked] });
        return new Response('not found', { status: 404 });
      },
    });
    const token = await new SignJWT(GITHUB_CLAIMS)
      .setProtectedHeader({ alg: 'ES256', kid: 'leaked-1', typ: 'JWT' })
      .setIssuer(GITHUB_ISSUER)
      .setAudience(STS_ISSUER)
      .setIssuedAt()
      .setExpirationTime('5m')
      .sign(privateKey);
    expect(await verifier.verify(token)).toEqual({
      status: 'unavailable',
      stage: 'jwks',
      outcome: 'unavailable',
    });
  });

  it('re-discovers jwks_uri after the 1-hour discovery TTL expires', async () => {
    vi.useFakeTimers();
    try {
      const start = new Date('2026-12-21T12:00:00Z');
      vi.setSystemTime(start);
      const key1 = await generateKeyPair('ES256', { extractable: true });
      const key2 = await generateKeyPair('ES256', { extractable: true });
      const jwk1 = { ...(await exportJWK(key1.publicKey)), kid: 'k1', alg: 'ES256', use: 'sig' };
      const jwk2 = { ...(await exportJWK(key2.publicKey)), kid: 'k2', alg: 'ES256', use: 'sig' };
      let currentJwksUrl = `${GITHUB_ISSUER}/.well-known/jwks-v1`;
      let discoveryCalls = 0;
      const verifier = new IdentityVerifier({
        policies: policies.all(),
        environment: 'production',
        audience: STS_ISSUER,
        fetch: async input => {
          const url =
            typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
          if (url === `${GITHUB_ISSUER}/.well-known/openid-configuration`) {
            discoveryCalls += 1;
            return Response.json({ issuer: GITHUB_ISSUER, jwks_uri: currentJwksUrl });
          }
          if (url === `${GITHUB_ISSUER}/.well-known/jwks-v1`)
            return Response.json({ keys: [jwk1] });
          if (url === `${GITHUB_ISSUER}/.well-known/jwks-v2`)
            return Response.json({ keys: [jwk2] });
          return new Response('not found', { status: 404 });
        },
      });
      const signWith = async (key: CryptoKey, kid: string) =>
        await new SignJWT(GITHUB_CLAIMS)
          .setProtectedHeader({ alg: 'ES256', kid, typ: 'JWT' })
          .setIssuer(GITHUB_ISSUER)
          .setAudience(STS_ISSUER)
          .setIssuedAt()
          .setExpirationTime('5m')
          .sign(key);

      expect(await verifier.verify(await signWith(key1.privateKey, 'k1'))).toMatchObject({
        status: 'verified',
      });
      expect(discoveryCalls).toBe(1);

      currentJwksUrl = `${GITHUB_ISSUER}/.well-known/jwks-v2`;
      vi.setSystemTime(new Date(start.getTime() + 60 * 60 * 1000 + 1000));
      expect(await verifier.verify(await signWith(key2.privateKey, 'k2'))).toMatchObject({
        status: 'verified',
      });
      expect(discoveryCalls).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });
});
