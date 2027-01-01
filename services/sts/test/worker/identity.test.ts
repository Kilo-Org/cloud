import type * as StsContractsModule from '@kilocode/sts-contracts';
import { TOKEN_CLOCK_SKEW_SECONDS } from '@kilocode/sts-contracts';
import { base64url, exportJWK, generateKeyPair, type JWTPayload } from 'jose';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as IdentityVerifyModule from '../../src/identity/verify';
import { createProvider, providerFetch, signToken, type TestProvider } from './support';
import {
  AUTOMATION_CLAIMS,
  FLY_CLAIMS,
  FLY_ISSUER,
  GITHUB_CLAIMS,
  GITHUB_ISSUER,
  GOOGLE_EMAIL,
  GOOGLE_JWKS,
  GOOGLE_POLICY,
  GOOGLE_RECREATED_SUBJECT,
  GOOGLE_SUBJECT,
  RELEASE_WORKFLOW,
  STS_ISSUER,
  fixture,
  googleFixture,
  policies,
} from './helpers/identity';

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
      'a symmetric member on a signing key',
      (provider: TestProvider) =>
        Response.json({ keys: provider.jwks.keys.map(key => ({ ...key, k: 'symmetric' })) }),
    ],
    [
      'a private member on a signing key',
      (provider: TestProvider) =>
        Response.json({ keys: provider.jwks.keys.map(key => ({ ...key, priv: 'private' })) }),
    ],
    [
      'an RSA key declaring a non-RSA algorithm',
      (provider: TestProvider) =>
        Response.json({
          keys: [
            ...provider.jwks.keys,
            { ...provider.jwks.keys[0], kid: `${provider.issuer}-es256`, alg: 'ES256' },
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
