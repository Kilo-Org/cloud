import { afterEach, describe, expect, it, vi } from 'vitest';
import { decodeProtectedHeader, jwtVerify, SignJWT } from 'jose';
import {
  KILO_DEVICE_ACCESS_CLAIM_NAMES,
  KILO_EXCHANGE_SAFE_CLAIM_NAMES,
  KILO_LEGACY_CREDENTIAL_CLAIM_NAMES,
  LEGACY_API_TOKEN_LIFETIMES_SECONDS,
  LEGACY_DEVICE_SESSION_LIFETIMES_SECONDS,
  buildModernKiloTokenPayload,
  classifyKiloDelegationCredential,
  isKiloCredentialExchangeEligible,
  isKiloResourceAudienceAllowed,
  isVerifiedKiloBearerContext,
  signModernKiloToken,
  verifyKiloSessionForPolicy,
  readVerifiedControlTokenSsoOrganizationId,
  verifyKiloTokenForResource,
  verifyKiloTokenForPolicy,
  type VerifiedKiloAuthContext,
} from './kilo-token-policy.js';
import { verifyKiloToken } from './kilo-token.js';
import {
  validateCloudAgentAuthorityClaims,
  type CloudAgentAuthority,
} from './cloud-agent-authority';
import type * as CloudAgentAuthorityModule from './cloud-agent-authority';
import {
  BITBUCKET_REPOSITORY_LIST_AUDIENCE,
  BITBUCKET_CODE_REVIEW_PULL_REQUEST_AUDIENCE,
  BITBUCKET_CODE_REVIEW_PULL_REQUEST_SUMMARY_AUDIENCE,
  BITBUCKET_CODE_REVIEW_WEBHOOK_ENSURE_AUDIENCE,
  BITBUCKET_CODE_REVIEW_WEBHOOK_DELETE_AUDIENCE,
  GITLAB_CREDENTIAL_BROKER_AUDIENCE,
  GITHUB_USER_ACCESS_TOKEN_AUDIENCE,
  USER_DATA_EXPORT_AUDIENCE,
  SESSION_INGEST_USER_DELETION_AUDIENCE,
  KILO_API_AUDIENCE,
  KILO_GATEWAY_AUDIENCE,
} from './internal-service-token-audiences.js';

const SECRET = 'synthetic-policy-test-secret-at-least-32-chars';
const NOW = new Date('2030-01-02T03:04:05.000Z');
const NOW_SECONDS = Math.floor(NOW.getTime() / 1000);
const HISTORICAL_FIVE_YEAR_LIFETIMES = [157_680_000, 157_788_000] as const;
const THIRTY_DAYS = 30 * 24 * 60 * 60;
const EXCHANGEABLE_LEGACY_LIFETIMES = [...HISTORICAL_FIVE_YEAR_LIFETIMES, THIRTY_DAYS] as const;
const API_POLICY = { audience: 'kilo-api', mode: 'required' } as const;
const LEGACY_POLICY = { audience: 'kilo-api', mode: 'allow-legacy' } as const;
const AUTHORITY_EXPIRES_AT = NOW_SECONDS + 3600;
const AUTHORITY_CLAIM: CloudAgentAuthority = {
  version: 1,
  ownerId: 'synthetic-user',
  parentSessionId: 'synthetic-session',
  organizationId: null,
  authorizationId: '00000000-0000-4000-8000-000000000001',
  expiresAt: AUTHORITY_EXPIRES_AT,
};
const authorityClaims = (extra: Record<string, unknown> = {}) => ({
  version: 3,
  kiloUserId: 'synthetic-user',
  apiTokenPepper: 'synthetic-pepper',
  aud: 'kilo-api',
  iat: NOW_SECONDS,
  exp: AUTHORITY_EXPIRES_AT,
  tokenPurpose: 'delegated-workload',
  credentialExchange: false,
  cloudAgentAuthority: AUTHORITY_CLAIM,
  ...extra,
});

vi.mock('./cloud-agent-authority', async importOriginal => {
  const actual = await importOriginal<typeof CloudAgentAuthorityModule>();
  return {
    ...actual,
    validateCloudAgentAuthorityClaims: vi.fn(actual.validateCloudAgentAuthorityClaims),
  };
});

function key(secret = SECRET) {
  return new TextEncoder().encode(secret);
}

async function sign(
  claims: Record<string, unknown>,
  options: { secret?: string; algorithm?: 'HS256' | 'HS384'; nbf?: number; dates?: boolean } = {}
) {
  let jwt = new SignJWT(claims).setProtectedHeader({
    alg: options.algorithm ?? 'HS256',
    typ: 'JWT',
  });
  if (options.dates !== false) {
    jwt = jwt
      .setIssuedAt(typeof claims.iat === 'number' ? claims.iat : NOW_SECONDS)
      .setExpirationTime(typeof claims.exp === 'number' ? claims.exp : NOW_SECONDS + 300);
  }
  if (options.nbf !== undefined) jwt = jwt.setNotBefore(options.nbf);
  return jwt.sign(key(options.secret));
}

function legacyClaims(extra: Record<string, unknown> = {}) {
  return {
    version: 3,
    kiloUserId: 'synthetic-user',
    apiTokenPepper: 'synthetic-pepper',
    iat: NOW_SECONDS,
    exp: NOW_SECONDS + LEGACY_API_TOKEN_LIFETIMES_SECONDS[0],
    ...extra,
  };
}

afterEach(() => {
  vi.useRealTimers();
});

describe('isKiloResourceAudienceAllowed', () => {
  it.each([
    ['kilo-api', API_POLICY, true],
    [['kilo-api', 'kilo-gateway'], API_POLICY, true],
    ['kilo-gateway', API_POLICY, false],
    [undefined, LEGACY_POLICY, true],
    [undefined, API_POLICY, false],
    [[], API_POLICY, false],
    [['kilo-api', 'kilo-api'], API_POLICY, false],
    [' kilo-api', API_POLICY, false],
    [null, API_POLICY, false],
  ])('handles %j with %o', (audience, policy, expected) => {
    expect(isKiloResourceAudienceAllowed(audience, policy)).toBe(expected);
  });

  it('rejects invalid resource policy audiences', () => {
    expect(
      isKiloResourceAudienceAllowed('kilo-api', { audience: ' kilo-api', mode: 'required' })
    ).toBe(false);
    expect(isKiloResourceAudienceAllowed('kilo-api', { audience: '', mode: 'required' })).toBe(
      false
    );
    expect(isKiloResourceAudienceAllowed(undefined, { audience: ' ', mode: 'allow-legacy' })).toBe(
      false
    );
  });

  it('validates audience arrays without allowing invalid trailing entries', () => {
    expect(isKiloResourceAudienceAllowed(['kilo-api', 'kilo-gateway'], API_POLICY)).toBe(true);
    expect(isKiloResourceAudienceAllowed(['kilo-api', ''], API_POLICY)).toBe(false);
    expect(isKiloResourceAudienceAllowed(['kilo-api', ' kilo-gateway'], API_POLICY)).toBe(false);
    expect(isKiloResourceAudienceAllowed(['kilo-api', 1], API_POLICY)).toBe(false);
    expect(isKiloResourceAudienceAllowed(['kilo-api', 'kilo-api'], API_POLICY)).toBe(false);
  });
});

describe('verifyKiloTokenForPolicy', () => {
  it('verifies a signed audience token and returns frozen, restricted claims', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const token = await sign(
      legacyClaims({ aud: ['kilo-api', 'kilo-gateway'], deviceSessionId: 'device-session' })
    );

    const context = await verifyKiloTokenForPolicy(token, SECRET, API_POLICY);

    expect(context).toMatchObject({ type: 'bearer', userId: 'synthetic-user' });
    expect(context.claims).toMatchObject({
      aud: ['kilo-api', 'kilo-gateway'],
      deviceSessionId: 'device-session',
    });
    expect(Object.isFrozen(context)).toBe(true);
    expect(Object.isFrozen(context.claims)).toBe(true);
    expect(Object.isFrozen(context.claims.aud)).toBe(true);
  });

  it.each([true, false, null, '', [], { restricted: true }])(
    'retains unknown claim names and refuses legacy exchange for value %j',
    async value => {
      vi.useFakeTimers();
      vi.setSystemTime(NOW);
      const context = await verifyKiloTokenForPolicy(
        await sign(legacyClaims({ futureAutomation: value })),
        SECRET,
        LEGACY_POLICY
      );

      expect(context.claimNames).toContain('futureAutomation');
      expect(Object.isFrozen(context.claimNames)).toBe(true);
      expect(isKiloCredentialExchangeEligible(context, { legacy: 'five-year-api' })).toBe(false);
    }
  );

  it('retains future restriction claim names while refusing modern credential exchange', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const context = await verifyKiloTokenForPolicy(
      await sign(
        legacyClaims({
          aud: 'kilo-api',
          tokenPurpose: 'human-api',
          credentialExchange: true,
          futureCredentialRestriction: true,
        })
      ),
      SECRET,
      API_POLICY
    );

    expect(context.claimNames).toContain('futureCredentialRestriction');
    expect(isKiloCredentialExchangeEligible(context, { legacy: 'deny' })).toBe(false);
  });

  it('freezes nested organization membership claims', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const context = await verifyKiloTokenForPolicy(
      await sign(legacyClaims({ orgMemberships: [{ orgId: 'synthetic-org', role: 'member' }] })),
      SECRET,
      LEGACY_POLICY
    );

    const memberships = context.claims.orgMemberships;
    if (memberships === undefined)
      throw new Error('organization memberships were unexpectedly absent');
    expect(Object.isFrozen(memberships)).toBe(true);
    expect(Object.isFrozen(memberships[0])).toBe(true);
    expect(() =>
      Object.assign(memberships, { 0: { orgId: 'different-org', role: 'owner' } })
    ).toThrow();
    expect(() => Object.assign(memberships[0], { role: 'owner' })).toThrow();
    expect(isKiloCredentialExchangeEligible(context, { legacy: 'five-year-api' })).toBe(false);
  });

  it('allows legacy operation audience tokens without requiring modern claims', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const token = await sign(legacyClaims({ aud: 'kilo-gateway' }));

    await expect(
      verifyKiloTokenForPolicy(token, SECRET, { audience: 'kilo-gateway', mode: 'required' })
    ).resolves.toMatchObject({ type: 'bearer' });
  });

  it.each([
    [BITBUCKET_REPOSITORY_LIST_AUDIENCE, 'git-token-service:bitbucket-repositories'],
    [
      BITBUCKET_CODE_REVIEW_PULL_REQUEST_AUDIENCE,
      'git-token-service:bitbucket-code-review:pull-request',
    ],
    [
      BITBUCKET_CODE_REVIEW_PULL_REQUEST_SUMMARY_AUDIENCE,
      'git-token-service:bitbucket-code-review:pull-request-summary',
    ],
    [
      BITBUCKET_CODE_REVIEW_WEBHOOK_ENSURE_AUDIENCE,
      'git-token-service:bitbucket-code-review:webhook-ensure',
    ],
    [
      BITBUCKET_CODE_REVIEW_WEBHOOK_DELETE_AUDIENCE,
      'git-token-service:bitbucket-code-review:webhook-delete',
    ],
    [GITLAB_CREDENTIAL_BROKER_AUDIENCE, 'git-token-service:gitlab-credentials'],
    [GITHUB_USER_ACCESS_TOKEN_AUDIENCE, 'git-token-service:github-user-access-token'],
    [USER_DATA_EXPORT_AUDIENCE, 'user-data-export'],
    [SESSION_INGEST_USER_DELETION_AUDIENCE, 'session-ingest:user-deletion'],
  ])('preserves mandatory operation audience %s', async (audience, expected) => {
    expect(audience).toBe(expected);
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const token = await sign(legacyClaims({ aud: audience }));
    await expect(verifyKiloToken(token, SECRET)).rejects.toThrow();
    await expect(verifyKiloToken(token, SECRET, { audience })).resolves.toMatchObject({
      kiloUserId: 'synthetic-user',
    });
    await expect(
      verifyKiloToken(await sign(legacyClaims()), SECRET, { audience })
    ).rejects.toThrow();
    await expect(
      verifyKiloTokenForPolicy(token, SECRET, { audience, mode: 'required' })
    ).resolves.toMatchObject({ type: 'bearer' });
    await expect(verifyKiloTokenForPolicy(token, SECRET, API_POLICY)).rejects.toThrow();
    await expect(
      verifyKiloTokenForPolicy(await sign(legacyClaims()), SECRET, { audience, mode: 'required' })
    ).rejects.toThrow();
    await expect(
      verifyKiloTokenForPolicy(await sign(legacyClaims()), SECRET, {
        audience,
        mode: 'allow-legacy',
      })
    ).resolves.toMatchObject({ type: 'bearer' });
  });

  it.each([
    ['missing dates', { version: 3, kiloUserId: 'synthetic-user' }],
    ['missing issued at', { ...legacyClaims(), iat: undefined }],
    ['missing expiration', { ...legacyClaims(), exp: undefined }],
    ['negative issued at', legacyClaims({ iat: -1 })],
    ['negative expiration', legacyClaims({ exp: -1 })],
    ['string issued at', legacyClaims({ iat: '0' })],
    ['string expiration', legacyClaims({ exp: '1893553505' })],
    ['fractional expiration', legacyClaims({ exp: NOW_SECONDS + 1.5 })],
    ['unsafe issued at', legacyClaims({ iat: Number.MAX_SAFE_INTEGER + 1 })],
    ['expiration before issuance', legacyClaims({ exp: NOW_SECONDS })],
    ['future issued at', legacyClaims({ iat: NOW_SECONDS + 1, exp: NOW_SECONDS + 10 })],
    [
      'unknown purpose',
      legacyClaims({ aud: 'kilo-api', tokenPurpose: 'unknown', credentialExchange: false }),
    ],
    ['missing exchange flag', legacyClaims({ aud: 'kilo-api', tokenPurpose: 'human-api' })],
    [
      'null purpose',
      legacyClaims({ aud: 'kilo-api', tokenPurpose: null, credentialExchange: false }),
    ],
    [
      'non-human exchange',
      legacyClaims({ aud: 'kilo-api', tokenPurpose: 'device-access', credentialExchange: true }),
    ],
    ['empty audience array', legacyClaims({ aud: [] })],
    ['empty audience entry', legacyClaims({ aud: ['kilo-api', ''] })],
    ['mixed audience entries', legacyClaims({ aud: ['kilo-api', 1] })],
    ['wrong audience with legacy opt-in', legacyClaims({ aud: 'kilo-gateway' })],
    [
      'modern purpose without audience',
      legacyClaims({ tokenPurpose: 'human-api', credentialExchange: true }),
    ],
    [
      'modern exchange without purpose',
      legacyClaims({ aud: 'kilo-api', credentialExchange: true }),
    ],
    [
      'null exchange',
      legacyClaims({ aud: 'kilo-api', tokenPurpose: 'human-api', credentialExchange: null }),
    ],
    [
      'numeric exchange',
      legacyClaims({ aud: 'kilo-api', tokenPurpose: 'human-api', credentialExchange: 1 }),
    ],
    [
      'string exchange',
      legacyClaims({ aud: 'kilo-api', tokenPurpose: 'human-api', credentialExchange: 'true' }),
    ],
  ])('rejects %s', async (_name, claims) => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    await expect(
      verifyKiloTokenForPolicy(
        await sign(claims, {
          dates: ![
            'missing dates',
            'missing issued at',
            'missing expiration',
            'string issued at',
            'string expiration',
          ].includes(_name),
        }),
        SECRET,
        LEGACY_POLICY
      )
    ).rejects.toThrow();
  });

  it('rejects expiry, not-before, signatures, and algorithms jose validates', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    await expect(
      verifyKiloTokenForPolicy(
        await sign(legacyClaims({ exp: NOW_SECONDS - 1 })),
        SECRET,
        LEGACY_POLICY
      )
    ).rejects.toThrow();
    await expect(
      verifyKiloTokenForPolicy(
        await sign(legacyClaims(), { nbf: NOW_SECONDS + 1 }),
        SECRET,
        LEGACY_POLICY
      )
    ).rejects.toThrow();
    await expect(
      verifyKiloTokenForPolicy(
        await sign(legacyClaims(), { secret: 'another-synthetic-test-secret-at-least-32' }),
        SECRET,
        LEGACY_POLICY
      )
    ).rejects.toThrow();
    await expect(
      verifyKiloTokenForPolicy(
        await sign(legacyClaims(), { algorithm: 'HS384' }),
        SECRET,
        LEGACY_POLICY
      )
    ).rejects.toThrow();
  });
});

describe('single-pass claim validation', () => {
  it('validates authority claims once when verifying for policy', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const token = await sign(authorityClaims());
    vi.mocked(validateCloudAgentAuthorityClaims).mockClear();

    const context = await verifyKiloTokenForPolicy(token, SECRET, API_POLICY);

    expect(validateCloudAgentAuthorityClaims).toHaveBeenCalledTimes(1);
    expect(context.claims).toMatchObject({
      aud: 'kilo-api',
      tokenPurpose: 'delegated-workload',
      credentialExchange: false,
      cloudAgentAuthority: AUTHORITY_CLAIM,
    });
  });

  it('validates authority claims once when verifying for a resource', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const token = await sign(authorityClaims());
    vi.mocked(validateCloudAgentAuthorityClaims).mockClear();

    const payload = await verifyKiloTokenForResource(token, SECRET, API_POLICY);

    expect(validateCloudAgentAuthorityClaims).toHaveBeenCalledTimes(1);
    expect(payload).toMatchObject({
      kiloUserId: 'synthetic-user',
      cloudAgentAuthority: AUTHORITY_CLAIM,
    });
    expect(payload).not.toHaveProperty('aud');
    expect(payload).not.toHaveProperty('tokenPurpose');
    expect(payload).not.toHaveProperty('credentialExchange');

    const legacy = await verifyKiloTokenForResource(
      await sign(legacyClaims({ aud: 'kilo-api', unknownRestriction: 'stripped' })),
      SECRET,
      API_POLICY
    );
    expect(legacy).not.toHaveProperty('unknownRestriction');
  });

  it('does not inspect authority claims for legacy tokens', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const token = await sign(legacyClaims({ aud: 'kilo-api' }));
    vi.mocked(validateCloudAgentAuthorityClaims).mockClear();

    await verifyKiloTokenForPolicy(token, SECRET, API_POLICY);
    await verifyKiloTokenForResource(token, SECRET, API_POLICY);

    expect(validateCloudAgentAuthorityClaims).not.toHaveBeenCalled();
  });

  it('validates authority claims once when building and signing modern tokens', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    vi.mocked(validateCloudAgentAuthorityClaims).mockClear();

    buildModernKiloTokenPayload({
      userId: 'synthetic-user',
      pepper: 'synthetic-pepper',
      audience: 'kilo-api',
      issuedAt: NOW_SECONDS,
      expiresAt: AUTHORITY_EXPIRES_AT,
      tokenPurpose: 'delegated-workload',
      credentialExchange: false,
      extra: { cloudAgentAuthority: AUTHORITY_CLAIM },
    });

    expect(validateCloudAgentAuthorityClaims).toHaveBeenCalledTimes(1);

    vi.mocked(validateCloudAgentAuthorityClaims).mockClear();
    await signModernKiloToken({
      userId: 'synthetic-user',
      secret: SECRET,
      expiresInSeconds: 3600,
      pepper: 'synthetic-pepper',
      audience: 'kilo-api',
      tokenPurpose: 'delegated-workload',
      credentialExchange: false,
      extra: { cloudAgentAuthority: AUTHORITY_CLAIM },
      now: NOW,
    });

    expect(validateCloudAgentAuthorityClaims).toHaveBeenCalledTimes(1);
  });

  it('rejects a modern token whose authority claims do not match its binding', () => {
    expect(() =>
      buildModernKiloTokenPayload({
        userId: 'different-user',
        pepper: 'synthetic-pepper',
        audience: 'kilo-api',
        issuedAt: NOW_SECONDS,
        expiresAt: AUTHORITY_EXPIRES_AT,
        tokenPurpose: 'delegated-workload',
        credentialExchange: false,
        extra: { cloudAgentAuthority: AUTHORITY_CLAIM },
      })
    ).toThrow();
  });
});

describe('verifyKiloTokenForResource', () => {
  it.each([
    ['matching audience', legacyClaims({ aud: 'kilo-api' }), API_POLICY, true],
    [
      'matching audience array',
      legacyClaims({ aud: ['kilo-gateway', 'kilo-api'] }),
      API_POLICY,
      true,
    ],
    ['missing required audience', legacyClaims(), API_POLICY, false],
    ['missing legacy audience', legacyClaims(), LEGACY_POLICY, true],
    ['mismatched audience', legacyClaims({ aud: 'kilo-gateway' }), API_POLICY, false],
    ['null audience', legacyClaims({ aud: null }), API_POLICY, false],
    ['empty audience', legacyClaims({ aud: '' }), API_POLICY, false],
    ['numeric audience', legacyClaims({ aud: 1 }), API_POLICY, false],
    ['empty audience array', legacyClaims({ aud: [] }), API_POLICY, false],
    [
      'duplicate audience members',
      legacyClaims({ aud: ['kilo-api', 'kilo-api'] }),
      API_POLICY,
      false,
    ],
    [
      'trimmed audience member',
      legacyClaims({ aud: ['kilo-api', ' kilo-gateway'] }),
      API_POLICY,
      false,
    ],
    ['numeric audience member', legacyClaims({ aud: ['kilo-api', 1] }), API_POLICY, false],
  ])('handles %s', async (_name, claims, policy, allowed) => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const verification = verifyKiloTokenForResource(await sign(claims), SECRET, policy);
    if (allowed) {
      await expect(verification).resolves.toMatchObject({ kiloUserId: 'synthetic-user' });
    } else {
      await expect(verification).rejects.toThrow();
    }
  });

  it.each(['', ' kilo-api', 'kilo-api '])(
    'fails closed for invalid configured audience %j',
    async audience => {
      vi.useFakeTimers();
      vi.setSystemTime(NOW);
      await expect(
        verifyKiloTokenForResource(await sign(legacyClaims({ aud: 'kilo-api' })), SECRET, {
          audience,
          mode: 'required',
        })
      ).rejects.toThrow();
    }
  );

  it('preserves known legacy claims and strips ignored unknown claims', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const payload = await verifyKiloTokenForResource(
      await sign(
        legacyClaims({
          aud: 'kilo-api',
          apiTokenPepper: null,
          env: 'production',
          botId: 'synthetic-bot',
          tokenPurpose: 'human-api',
          credentialExchange: true,
          ignoredFutureResourceClaim: true,
        })
      ),
      SECRET,
      API_POLICY
    );

    expect(payload).toMatchObject({
      kiloUserId: 'synthetic-user',
      apiTokenPepper: null,
      env: 'production',
      botId: 'synthetic-bot',
    });
    expect(payload).not.toHaveProperty('ignoredFutureResourceClaim');
    expect(payload).not.toHaveProperty('tokenPurpose');
    expect(payload).not.toHaveProperty('credentialExchange');
  });

  it('preserves optional dates and jose temporal behavior', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const undated = await verifyKiloTokenForResource(
      await sign({ version: 3, kiloUserId: 'synthetic-user', aud: 'kilo-api' }, { dates: false }),
      SECRET,
      API_POLICY
    );
    expect(undated).not.toHaveProperty('iat');
    expect(undated).not.toHaveProperty('exp');
    await expect(
      verifyKiloTokenForResource(
        await sign(legacyClaims({ aud: 'kilo-api', iat: NOW_SECONDS + 1, exp: NOW_SECONDS + 10 })),
        SECRET,
        API_POLICY
      )
    ).resolves.toMatchObject({ iat: NOW_SECONDS + 1 });
    await expect(
      verifyKiloTokenForResource(
        await sign(legacyClaims({ aud: 'kilo-api', exp: NOW_SECONDS + 1.5 })),
        SECRET,
        API_POLICY
      )
    ).resolves.toMatchObject({ exp: NOW_SECONDS + 1.5 });
  });

  it('rejects malformed, expired, not-before, signature, version, and user failures', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    await expect(verifyKiloTokenForResource('not.a.token', SECRET, API_POLICY)).rejects.toThrow();
    await expect(
      verifyKiloTokenForResource(
        await sign(legacyClaims({ aud: 'kilo-api', exp: NOW_SECONDS - 1 })),
        SECRET,
        API_POLICY
      )
    ).rejects.toThrow();
    await expect(
      verifyKiloTokenForResource(
        await sign(legacyClaims({ aud: 'kilo-api' }), { nbf: NOW_SECONDS + 1 }),
        SECRET,
        API_POLICY
      )
    ).rejects.toThrow();
    await expect(
      verifyKiloTokenForResource(
        await sign(legacyClaims({ aud: 'kilo-api' }), { secret: 'another-secret' }),
        SECRET,
        API_POLICY
      )
    ).rejects.toThrow();
    await expect(
      verifyKiloTokenForResource(
        await sign({ version: 2, kiloUserId: 'synthetic-user', aud: 'kilo-api' }),
        SECRET,
        API_POLICY
      )
    ).rejects.toThrow();
    await expect(
      verifyKiloTokenForResource(await sign({ version: 3, aud: 'kilo-api' }), SECRET, API_POLICY)
    ).rejects.toThrow();
  });
});

describe('isVerifiedKiloBearerContext', () => {
  it('accepts only verifier-created credential contexts', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const context = await verifyKiloTokenForPolicy(
      await sign(legacyClaims()),
      SECRET,
      LEGACY_POLICY
    );
    const session = await verifyKiloSessionForPolicy(async () => ({
      userId: 'synthetic-session-user',
    }));
    const fabricated = { ...context };
    for (const symbol of Object.getOwnPropertySymbols(context)) {
      Object.defineProperty(fabricated, symbol, { value: true });
    }
    expect(isVerifiedKiloBearerContext(context)).toBe(true);
    expect(isVerifiedKiloBearerContext({ ...context })).toBe(false);
    expect(isVerifiedKiloBearerContext(session)).toBe(false);
    expect(isVerifiedKiloBearerContext(fabricated)).toBe(false);
    expect(isVerifiedKiloBearerContext({ type: 'bearer', userId: context.userId })).toBe(false);
    expect(isVerifiedKiloBearerContext(null)).toBe(false);
  });
});

describe('isKiloCredentialExchangeEligible', () => {
  it('only accepts authentic verified session contexts', async () => {
    const session = await verifyKiloSessionForPolicy(async () => ({
      userId: 'synthetic-session-user',
    }));
    if (session === null) throw new Error('synthetic session was unexpectedly absent');
    expect(isKiloCredentialExchangeEligible(session, { legacy: 'deny' })).toBe(true);
    expect(
      isKiloCredentialExchangeEligible(
        { type: 'session', userId: 'synthetic-session-user' } as VerifiedKiloAuthContext,
        { legacy: 'deny' }
      )
    ).toBe(false);
    expect(
      isKiloCredentialExchangeEligible(
        {
          type: 'bearer',
          userId: 'synthetic-user',
          claims: legacyClaims(),
        } as VerifiedKiloAuthContext,
        { legacy: 'five-year-api' }
      )
    ).toBe(false);
  });

  it('rejects cloned contexts and copied provenance symbols', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const bearer = await verifyKiloTokenForPolicy(
      await sign(legacyClaims()),
      SECRET,
      LEGACY_POLICY
    );
    expect(isKiloCredentialExchangeEligible(bearer, { legacy: 'five-year-api' })).toBe(true);
    expect(isKiloCredentialExchangeEligible({ ...bearer }, { legacy: 'five-year-api' })).toBe(
      false
    );
    const fabricated = { type: 'session', userId: 'synthetic-other-user' };
    for (const symbol of Object.getOwnPropertySymbols(bearer)) {
      Object.defineProperty(fabricated, symbol, { value: true });
    }
    expect(
      isKiloCredentialExchangeEligible(fabricated as VerifiedKiloAuthContext, { legacy: 'deny' })
    ).toBe(false);
    expect(
      isKiloCredentialExchangeEligible(
        { id: 'synthetic-db-user' } as unknown as VerifiedKiloAuthContext,
        {
          legacy: 'five-year-api',
        }
      )
    ).toBe(false);
  });

  it('requires a trusted session callback and validates its result', async () => {
    await expect(verifyKiloSessionForPolicy(undefined as never)).rejects.toThrow();
    await expect(verifyKiloSessionForPolicy(async () => null)).resolves.toBeNull();
    await expect(verifyKiloSessionForPolicy(async () => ({ userId: '' }))).rejects.toThrow();
    await expect(
      verifyKiloSessionForPolicy(async () =>
        Promise.reject(new Error('synthetic dependency unavailable'))
      )
    ).rejects.toThrow('synthetic dependency unavailable');
  });

  it('accepts exactly the five-year lifetimes and the 30-day lifetime', () => {
    expect([...LEGACY_API_TOKEN_LIFETIMES_SECONDS]).toEqual([...EXCHANGEABLE_LEGACY_LIFETIMES]);
  });

  it('accepts exactly the one-hour, 30-day, and legacy five-year device lifetimes', () => {
    expect([...LEGACY_DEVICE_SESSION_LIFETIMES_SECONDS]).toEqual([
      60 * 60,
      THIRTY_DAYS,
      157_680_000,
    ]);
  });

  it.each(EXCHANGEABLE_LEGACY_LIFETIMES)(
    'permits %i-second legacy API tokens, including near expiry',
    async lifetime => {
      vi.useFakeTimers();
      vi.setSystemTime(NOW);
      expect(LEGACY_API_TOKEN_LIFETIMES_SECONDS).toContain(lifetime);
      const valid = await verifyKiloTokenForPolicy(
        await sign(legacyClaims({ exp: NOW_SECONDS + lifetime })),
        SECRET,
        LEGACY_POLICY
      );
      const nearExpiry = await verifyKiloTokenForPolicy(
        await sign(
          legacyClaims({
            iat: NOW_SECONDS - lifetime + 1,
            exp: NOW_SECONDS + 1,
          })
        ),
        SECRET,
        LEGACY_POLICY
      );
      expect(isKiloCredentialExchangeEligible(valid, { legacy: 'five-year-api' })).toBe(true);
      expect(isKiloCredentialExchangeEligible(valid, { legacy: 'deny' })).toBe(false);
      expect(isKiloCredentialExchangeEligible(nearExpiry, { legacy: 'five-year-api' })).toBe(true);
    }
  );

  it.each([
    6 * 60 * 60,
    24 * 60 * 60,
    ...EXCHANGEABLE_LEGACY_LIFETIMES.map(lifetime => lifetime - 1),
    ...EXCHANGEABLE_LEGACY_LIFETIMES.map(lifetime => lifetime + 1),
  ])('rejects legacy original lifetime %i seconds', async lifetime => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const context = await verifyKiloTokenForPolicy(
      await sign(legacyClaims({ exp: NOW_SECONDS + lifetime })),
      SECRET,
      LEGACY_POLICY
    );
    expect(isKiloCredentialExchangeEligible(context, { legacy: 'five-year-api' })).toBe(false);
  });

  it.each([
    ['tokenSource', ''],
    ['botId', ''],
    ['internalApiUse', false],
    ['createdOnPlatform', ''],
    ['isAdmin', false],
    ['orgMemberships', []],
    ['organizationId', ''],
  ])(
    'denies legacy bearer credentials when %s has a false or empty value',
    async (marker, value) => {
      vi.useFakeTimers();
      vi.setSystemTime(NOW);
      const context = await verifyKiloTokenForPolicy(
        await sign(legacyClaims({ [marker]: value })),
        SECRET,
        LEGACY_POLICY
      );
      expect(isKiloCredentialExchangeEligible(context, { legacy: 'five-year-api' })).toBe(false);
    }
  );

  it('rejects a longer original lifetime even when exactly five years remain', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const context = await verifyKiloTokenForPolicy(
      await sign(legacyClaims({ iat: NOW_SECONDS - 1, exp: NOW_SECONDS + 157_680_000 })),
      SECRET,
      LEGACY_POLICY
    );
    expect(context.claims.exp - context.claims.iat).toBe(157_680_001);
    expect(isKiloCredentialExchangeEligible(context, { legacy: 'five-year-api' })).toBe(false);
  });

  it.each([
    'tokenSource',
    'botId',
    'internalApiUse',
    'createdOnPlatform',
    'isAdmin',
    'orgMemberships',
    'organizationId',
    'organizationRole',
  ])('denies legacy bearer credentials when %s is present', async marker => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const value =
      marker === 'isAdmin' || marker === 'internalApiUse'
        ? true
        : marker === 'orgMemberships'
          ? [{ orgId: 'synthetic-org', role: 'member' }]
          : marker === 'organizationRole'
            ? 'member'
            : 'present';
    const context = await verifyKiloTokenForPolicy(
      await sign(legacyClaims({ [marker]: value })),
      SECRET,
      LEGACY_POLICY
    );
    expect(isKiloCredentialExchangeEligible(context, { legacy: 'five-year-api' })).toBe(false);
  });

  it('permits a five-year credential that also names its session', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const context = await verifyKiloTokenForPolicy(
      await sign(legacyClaims({ deviceSessionId: '11111111-1111-4111-8111-111111111111' })),
      SECRET,
      LEGACY_POLICY
    );
    expect(isKiloCredentialExchangeEligible(context, { legacy: 'five-year-api' })).toBe(true);
    expect(isKiloCredentialExchangeEligible(context, { legacy: 'deny' })).toBe(false);
  });

  it('still denies a five-year credential with another restricted marker', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const context = await verifyKiloTokenForPolicy(
      await sign(
        legacyClaims({
          deviceSessionId: '11111111-1111-4111-8111-111111111111',
          tokenSource: 'cloud-agent',
        })
      ),
      SECRET,
      LEGACY_POLICY
    );
    expect(isKiloCredentialExchangeEligible(context, { legacy: 'five-year-api' })).toBe(false);
  });

  it('denies pepperless tokens but permits device authorization request codes', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const pepperless = await verifyKiloTokenForPolicy(
      await sign(legacyClaims({ apiTokenPepper: undefined })),
      SECRET,
      LEGACY_POLICY
    );
    const deviceCode = await verifyKiloTokenForPolicy(
      await sign(legacyClaims({ deviceAuthRequestCode: 'request-code' })),
      SECRET,
      LEGACY_POLICY
    );
    expect(isKiloCredentialExchangeEligible(pepperless, { legacy: 'five-year-api' })).toBe(false);
    expect(isKiloCredentialExchangeEligible(deviceCode, { legacy: 'five-year-api' })).toBe(true);
  });

  it('uses decision time rather than verification time for an eligible modern bearer expiry', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const claims = buildModernKiloTokenPayload({
      userId: 'synthetic-user',
      pepper: null,
      audience: 'kilo-api',
      issuedAt: NOW_SECONDS,
      expiresAt: NOW_SECONDS + 1,
      tokenPurpose: 'human-api',
      credentialExchange: true,
    });
    const context = await verifyKiloTokenForPolicy(await sign(claims), SECRET, API_POLICY);
    expect(isKiloCredentialExchangeEligible(context, { legacy: 'deny' })).toBe(true);
    vi.setSystemTime(new Date((NOW_SECONDS + 1) * 1000));
    expect(isKiloCredentialExchangeEligible(context, { legacy: 'deny' })).toBe(false);
  });

  it('permits explicitly exchangeable modern human API tokens only for the sole API audience', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const claims = buildModernKiloTokenPayload({
      userId: 'synthetic-user',
      pepper: 'synthetic-pepper',
      audience: 'kilo-api',
      issuedAt: NOW_SECONDS,
      expiresAt: NOW_SECONDS + 60,
      tokenPurpose: 'human-api',
      credentialExchange: true,
    });
    const context = await verifyKiloTokenForPolicy(await sign(claims), SECRET, API_POLICY);
    expect(isKiloCredentialExchangeEligible(context, { legacy: 'deny' })).toBe(true);
    const multipleAudiences = await verifyKiloTokenForPolicy(
      await sign({ ...claims, aud: ['kilo-api', 'kilo-gateway'] }),
      SECRET,
      API_POLICY
    );
    expect(isKiloCredentialExchangeEligible(multipleAudiences, { legacy: 'deny' })).toBe(false);
    const singletonArray = await verifyKiloTokenForPolicy(
      await sign({ ...claims, aud: ['kilo-api'] }),
      SECRET,
      API_POLICY
    );
    expect(isKiloCredentialExchangeEligible(singletonArray, { legacy: 'deny' })).toBe(true);
    const wrongAudience = await verifyKiloTokenForPolicy(
      await sign({ ...claims, aud: 'kilo-gateway' }),
      SECRET,
      { audience: 'kilo-gateway', mode: 'required' }
    );
    expect(isKiloCredentialExchangeEligible(wrongAudience, { legacy: 'deny' })).toBe(false);
  });

  it.each([
    ['a token-source marker', { extra: { tokenSource: 'automation' } }],
    ['a bot marker', { extra: { botId: 'synthetic-bot' } }],
    ['an internal marker', { extra: { internalApiUse: false } }],
    ['a platform marker', { extra: { createdOnPlatform: '' } }],
    ['a device session', { extra: { deviceSessionId: '' } }],
    ['an organization', { extra: { organizationId: 'synthetic-org' } }],
    ['an organization role', { extra: { organizationRole: 'member' } }],
    ['organization memberships', { extra: { orgMemberships: [] } }],
    ['an admin marker', { extra: { isAdmin: false } }],
    ['a wrong audience', { audience: 'kilo-gateway' }],
    ['a missing pepper', { pepper: undefined }],
  ] satisfies [string, Partial<Parameters<typeof buildModernKiloTokenPayload>[0]>][])(
    'rejects builder-generated exchangeable human API tokens with %s',
    (_name, overrides) => {
      expect(() =>
        buildModernKiloTokenPayload({
          userId: 'synthetic-user',
          pepper: 'synthetic-pepper',
          audience: 'kilo-api',
          issuedAt: NOW_SECONDS,
          expiresAt: NOW_SECONDS + 60,
          tokenPurpose: 'human-api',
          credentialExchange: true,
          ...overrides,
        })
      ).toThrow();
    }
  );

  it('round-trips exchangeable builder output with exchange-safe extras', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const claims = buildModernKiloTokenPayload({
      userId: 'synthetic-user',
      pepper: null,
      audience: 'kilo-api',
      issuedAt: NOW_SECONDS,
      expiresAt: NOW_SECONDS + 60,
      tokenPurpose: 'human-api',
      credentialExchange: true,
      extra: { deviceAuthRequestCode: 'synthetic-request-code' },
    });
    const context = await verifyKiloTokenForPolicy(await sign(claims), SECRET, API_POLICY);
    expect(isKiloCredentialExchangeEligible(context, { legacy: 'deny' })).toBe(true);
  });

  it('allows undefined optional extras that are omitted from the signed JWT', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const claims = buildModernKiloTokenPayload({
      userId: 'synthetic-user',
      pepper: null,
      audience: 'kilo-api',
      issuedAt: NOW_SECONDS,
      expiresAt: NOW_SECONDS + 60,
      tokenPurpose: 'human-api',
      credentialExchange: true,
      extra: {
        tokenSource: undefined,
        botId: undefined,
        internalApiUse: undefined,
        orgMemberships: undefined,
      },
    });
    const context = await verifyKiloTokenForPolicy(await sign(claims), SECRET, API_POLICY);
    expect(context.claimNames).not.toContain('tokenSource');
    expect(context.claimNames).not.toContain('botId');
    expect(context.claimNames).not.toContain('internalApiUse');
    expect(context.claimNames).not.toContain('orgMemberships');
    expect(isKiloCredentialExchangeEligible(context, { legacy: 'deny' })).toBe(true);
  });

  it('allows builder-generated non-exchangeable modern token extras at resource verification', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const claims = buildModernKiloTokenPayload({
      userId: 'synthetic-user',
      pepper: 'synthetic-pepper',
      audience: 'kilo-api',
      issuedAt: NOW_SECONDS,
      expiresAt: NOW_SECONDS + 60,
      tokenPurpose: 'device-access',
      credentialExchange: false,
      extra: { botId: 'synthetic-bot', tokenSource: 'automation' },
    });

    await expect(
      verifyKiloTokenForPolicy(await sign(claims), SECRET, API_POLICY)
    ).resolves.toMatchObject({
      userId: 'synthetic-user',
      claims: { botId: 'synthetic-bot', tokenSource: 'automation' },
    });
  });

  it.each(['device-access', 'delegated-workload', 'internal-service'] as const)(
    'denies %s modern tokens despite legacy opt-in',
    async tokenPurpose => {
      vi.useFakeTimers();
      vi.setSystemTime(NOW);
      const context = await verifyKiloTokenForPolicy(
        await sign(legacyClaims({ aud: 'kilo-api', tokenPurpose, credentialExchange: false })),
        SECRET,
        API_POLICY
      );
      expect(isKiloCredentialExchangeEligible(context, { legacy: 'five-year-api' })).toBe(false);
    }
  );

  it('denies non-exchangeable human, audience-only, and marked modern bearer tokens', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const human = legacyClaims({
      aud: 'kilo-api',
      tokenPurpose: 'human-api',
      credentialExchange: false,
    });
    const audienceOnly = legacyClaims({ aud: 'kilo-api' });
    const marked = legacyClaims({
      aud: 'kilo-api',
      tokenPurpose: 'human-api',
      credentialExchange: true,
      tokenSource: '',
    });
    for (const claims of [human, audienceOnly, marked]) {
      const context = await verifyKiloTokenForPolicy(await sign(claims), SECRET, API_POLICY);
      expect(isKiloCredentialExchangeEligible(context, { legacy: 'five-year-api' })).toBe(false);
    }
  });
});

describe('buildModernKiloTokenPayload and compatibility', () => {
  it('builds a signable modern payload that policy verification round-trips', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const payload = buildModernKiloTokenPayload({
      userId: 'synthetic-user',
      audience: 'kilo-api',
      issuedAt: NOW_SECONDS,
      expiresAt: NOW_SECONDS + 60,
      tokenPurpose: 'human-api',
      credentialExchange: false,
      extra: { deviceAuthRequestCode: 'request-code' },
    });
    expect(payload).toMatchObject({ version: 3, kiloUserId: 'synthetic-user', aud: 'kilo-api' });
    await expect(
      verifyKiloTokenForPolicy(await sign(payload), SECRET, API_POLICY)
    ).resolves.toMatchObject({ userId: 'synthetic-user' });
  });

  it('supports unique audience arrays only for non-exchangeable modern tokens', () => {
    expect(
      buildModernKiloTokenPayload({
        userId: 'synthetic-user',
        audience: ['kilo-api', 'kilo-gateway'],
        issuedAt: NOW_SECONDS,
        expiresAt: NOW_SECONDS + 60,
        tokenPurpose: 'delegated-workload',
        credentialExchange: false,
      }).aud
    ).toEqual(['kilo-api', 'kilo-gateway']);
    expect(() =>
      buildModernKiloTokenPayload({
        userId: 'synthetic-user',
        pepper: 'synthetic-pepper',
        audience: ['kilo-api', 'kilo-gateway'],
        issuedAt: NOW_SECONDS,
        expiresAt: NOW_SECONDS + 60,
        tokenPurpose: 'human-api',
        credentialExchange: true,
      })
    ).toThrow();
  });

  it('preserves the ordered API and gateway audience set for delegated workloads', () => {
    const payload = buildModernKiloTokenPayload({
      userId: 'synthetic-user',
      pepper: 'synthetic-pepper',
      audience: [KILO_API_AUDIENCE, KILO_GATEWAY_AUDIENCE],
      issuedAt: NOW_SECONDS,
      expiresAt: NOW_SECONDS + 60,
      tokenPurpose: 'delegated-workload',
      credentialExchange: false,
    });

    expect(payload.aud).toEqual([KILO_API_AUDIENCE, KILO_GATEWAY_AUDIENCE]);
    expect(isKiloResourceAudienceAllowed(payload.aud, API_POLICY)).toBe(true);
    expect(
      isKiloResourceAudienceAllowed(payload.aud, {
        audience: 'unrelated-audience',
        mode: 'required',
      })
    ).toBe(false);
  });

  it.each([
    { issuedAt: -1 },
    { expiresAt: NOW_SECONDS },
    { tokenPurpose: 'device-access', credentialExchange: true },
    { tokenPurpose: undefined, credentialExchange: undefined },
    { extra: { version: 3 } },
    { extra: { kiloUserId: 'other-user' } },
    { extra: { apiTokenPepper: null } },
    { extra: { env: 'production' } },
    { extra: { aud: 'kilo-api' } },
    { extra: { iat: NOW_SECONDS } },
    { extra: { exp: NOW_SECONDS + 60 } },
    { extra: { nbf: NOW_SECONDS } },
    { extra: { iss: 'synthetic-issuer' } },
    { extra: { sub: 'synthetic-subject' } },
    { extra: { jti: 'synthetic-id' } },
    { extra: { tokenPurpose: 'human-api' } },
    { extra: { credentialExchange: false } },
    { extra: { unknown: true } },
    { extra: { unknown: undefined } },
    { extra: { tokenPurpose: undefined } },
    { extra: { apiTokenPepper: undefined } },
  ])('rejects invalid builder inputs: %o', invalid => {
    expect(() =>
      buildModernKiloTokenPayload({
        userId: 'synthetic-user',
        audience: 'kilo-api',
        issuedAt: NOW_SECONDS,
        expiresAt: NOW_SECONDS + 60,
        tokenPurpose: 'human-api',
        credentialExchange: false,
        ...invalid,
      } as never)
    ).toThrow();
  });

  it('leaves the legacy verifier behavior unchanged for audiences, stripped modern fields, and absent dates', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const audienceToken = await sign({ version: 3, kiloUserId: 'synthetic-user', aud: 'kilo-api' });
    await expect(verifyKiloToken(audienceToken, SECRET)).rejects.toThrow();
    await expect(
      verifyKiloToken(audienceToken, SECRET, { audience: 'kilo-api' })
    ).resolves.toMatchObject({ kiloUserId: 'synthetic-user' });
    await expect(
      verifyKiloTokenForPolicy(audienceToken, SECRET, API_POLICY)
    ).resolves.toMatchObject({ userId: 'synthetic-user' });
    const noDates = await new SignJWT({
      version: 3,
      kiloUserId: 'synthetic-user',
      tokenPurpose: 'unrecognized',
    })
      .setProtectedHeader({ alg: 'HS256' })
      .sign(key());
    await expect(verifyKiloToken(noDates, SECRET)).resolves.toEqual({
      version: 3,
      kiloUserId: 'synthetic-user',
    });
    await expect(verifyKiloTokenForPolicy(noDates, SECRET, LEGACY_POLICY)).rejects.toThrow();
  });
});

describe('signModernKiloToken', () => {
  const baseParams = {
    userId: 'synthetic-user',
    secret: SECRET,
    expiresInSeconds: 60,
    audience: 'kilo-api',
    tokenPurpose: 'human-api' as const,
    credentialExchange: true,
    pepper: 'synthetic-pepper',
  };

  it('signs the complete builder-validated payload with one clock value', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);

    const signed = await signModernKiloToken({
      ...baseParams,
      pepper: 'synthetic-pepper',
      env: 'production',
      extra: { deviceAuthRequestCode: 'request-code' },
    });
    const { payload } = await jwtVerify(signed.token, key(), { algorithms: ['HS256'] });

    expect(decodeProtectedHeader(signed.token)).toEqual({ alg: 'HS256', typ: 'JWT' });
    expect(payload).toEqual({
      version: 3,
      kiloUserId: 'synthetic-user',
      apiTokenPepper: 'synthetic-pepper',
      env: 'production',
      aud: 'kilo-api',
      iat: NOW_SECONDS,
      exp: NOW_SECONDS + 60,
      tokenPurpose: 'human-api',
      credentialExchange: true,
      deviceAuthRequestCode: 'request-code',
    });
    expect(signed.expiresAt).toBe(new Date((NOW_SECONDS + 60) * 1000).toISOString());
  });

  it.each([
    ['omits an absent pepper', undefined, false],
    ['retains a null pepper', null, true],
  ])('%s', async (_name, pepper, hasPepper) => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);

    const { token } = await signModernKiloToken({
      ...baseParams,
      pepper,
      credentialExchange: false,
    });
    const { payload } = await jwtVerify(token, key(), { algorithms: ['HS256'] });

    expect(Object.hasOwn(payload, 'apiTokenPepper')).toBe(hasPepper);
    if (hasPepper) expect(payload.apiTokenPepper).toBeNull();
  });

  it('allows non-exchangeable internal tokens and retains their source', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);

    const { token } = await signModernKiloToken({
      ...baseParams,
      audience: 'git-token-service:internal',
      pepper: undefined,
      tokenPurpose: 'internal-service',
      credentialExchange: false,
      extra: { tokenSource: 'git-token-service' },
    });
    const context = await verifyKiloTokenForPolicy(token, SECRET, {
      audience: 'git-token-service:internal',
      mode: 'required',
    });

    expect(context.claims).toMatchObject({
      tokenPurpose: 'internal-service',
      credentialExchange: false,
      tokenSource: 'git-token-service',
    });
    expect(isKiloCredentialExchangeEligible(context, { legacy: 'deny' })).toBe(false);
  });

  it.each([
    ['missing TTL', { expiresInSeconds: undefined }],
    ['zero TTL', { expiresInSeconds: 0 }],
    ['negative TTL', { expiresInSeconds: -1 }],
    ['fractional TTL', { expiresInSeconds: 1.5 }],
    ['NaN TTL', { expiresInSeconds: Number.NaN }],
    ['infinite TTL', { expiresInSeconds: Number.POSITIVE_INFINITY }],
    ['unsafe TTL', { expiresInSeconds: Number.MAX_SAFE_INTEGER + 1 }],
    ['overflowing TTL', { expiresInSeconds: Number.MAX_SAFE_INTEGER }],
    ['invalid purpose', { tokenPurpose: 'unknown' }],
    ['invalid audience', { audience: ' kilo-api' }],
    ['unknown extra', { extra: { unknown: true } }],
    ['reserved extra override', { extra: { aud: undefined } }],
  ])('rejects %s', async (_name, overrides) => {
    await expect(signModernKiloToken({ ...baseParams, ...overrides } as never)).rejects.toThrow();
  });

  it('signs a lifetime of exactly 30 days and refuses a longer one', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);

    const { token } = await signModernKiloToken({ ...baseParams, expiresInSeconds: THIRTY_DAYS });
    const { payload } = await jwtVerify(token, key(), { algorithms: ['HS256'] });
    expect(payload.exp).toBe(NOW_SECONDS + THIRTY_DAYS);

    await expect(
      signModernKiloToken({ ...baseParams, expiresInSeconds: THIRTY_DAYS + 1 })
    ).rejects.toThrow('Kilo token lifetime exceeds the 30-day limit');
    await expect(
      signModernKiloToken({ ...baseParams, expiresInSeconds: HISTORICAL_FIVE_YEAR_LIFETIMES[0] })
    ).rejects.toThrow('Kilo token lifetime exceeds the 30-day limit');
  });

  it.each([
    ['a non-API audience', { audience: 'kilo-gateway' }],
    ['a missing pepper', { pepper: undefined }],
    ['a non-human purpose', { tokenPurpose: 'device-access', credentialExchange: true }],
    ['a source marker', { extra: { tokenSource: 'automation' } }],
    ['an SSO organization claim', { extra: { ssoOrganizationId: 'org_workos_123' } }],
  ])('rejects exchangeable human API tokens with %s', async (_name, overrides) => {
    await expect(signModernKiloToken({ ...baseParams, ...overrides } as never)).rejects.toThrow();
  });

  it('signs and extracts ssoOrganizationId on non-exchangeable human-api control tokens', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);

    const { token } = await signModernKiloToken({
      ...baseParams,
      audience: 'cloud-agent-next',
      credentialExchange: false,
      extra: {
        organizationId: '11111111-1111-4111-8111-111111111111',
        ssoOrganizationId: 'org_workos_synthetic_1',
        tokenSource: 'cloud-agent',
      },
    });
    const context = await verifyKiloTokenForPolicy(token, SECRET, {
      audience: 'cloud-agent-next',
      mode: 'required',
    });

    expect(context.claims.ssoOrganizationId).toBe('org_workos_synthetic_1');
    expect(readVerifiedControlTokenSsoOrganizationId(context.claims, 'cloud-agent-next')).toBe(
      'org_workos_synthetic_1'
    );
    expect(readVerifiedControlTokenSsoOrganizationId(context.claims, 'kilo-api')).toBeUndefined();
    expect(isKiloCredentialExchangeEligible(context, { legacy: 'deny' })).toBe(false);
  });

  it.each([
    [
      'device-access purpose',
      {
        audience: 'cloud-agent-next',
        tokenPurpose: 'device-access',
        credentialExchange: false,
        extra: { ssoOrganizationId: 'org_workos_123' },
      },
    ],
    [
      'deviceSessionId claim',
      {
        audience: 'cloud-agent-next',
        tokenPurpose: 'human-api',
        credentialExchange: false,
        extra: { deviceSessionId: 'device-1', ssoOrganizationId: 'org_workos_123' },
      },
    ],
    [
      'internal-service purpose',
      {
        audience: 'cloud-agent-next',
        tokenPurpose: 'internal-service',
        credentialExchange: false,
        extra: { ssoOrganizationId: 'org_workos_123' },
      },
    ],
    [
      'empty ssoOrganizationId',
      {
        audience: 'cloud-agent-next',
        credentialExchange: false,
        extra: { ssoOrganizationId: '' },
      },
    ],
    [
      'untrimmed ssoOrganizationId',
      {
        audience: 'cloud-agent-next',
        credentialExchange: false,
        extra: { ssoOrganizationId: ' org_workos_123 ' },
      },
    ],
    [
      'multi-audience array',
      {
        audience: ['cloud-agent-next', 'kilo-api'],
        credentialExchange: false,
        extra: { ssoOrganizationId: 'org_workos_123' },
      },
    ],
  ])('rejects ssoOrganizationId with %s', async (_name, overrides) => {
    await expect(signModernKiloToken({ ...baseParams, ...overrides } as never)).rejects.toThrow();
  });

  it.each([
    [
      'missing aud',
      { tokenPurpose: 'human-api', credentialExchange: false, ssoOrganizationId: 'org_1' },
    ],
    [
      'multi-audience array',
      {
        aud: ['cloud-agent-next', 'kilo-api'],
        tokenPurpose: 'human-api',
        credentialExchange: false,
        ssoOrganizationId: 'org_1',
      },
    ],
    [
      'exchangeable token',
      {
        aud: 'cloud-agent-next',
        tokenPurpose: 'human-api',
        credentialExchange: true,
        ssoOrganizationId: 'org_1',
      },
    ],
    [
      'device-access purpose',
      {
        aud: 'cloud-agent-next',
        tokenPurpose: 'device-access',
        credentialExchange: false,
        ssoOrganizationId: 'org_1',
      },
    ],
    [
      'deviceSessionId present',
      {
        aud: 'cloud-agent-next',
        tokenPurpose: 'human-api',
        credentialExchange: false,
        deviceSessionId: 'dev-1',
        ssoOrganizationId: 'org_1',
      },
    ],
    [
      'whitespace-padded ssoOrganizationId',
      {
        aud: 'cloud-agent-next',
        tokenPurpose: 'human-api',
        credentialExchange: false,
        ssoOrganizationId: ' org_1',
      },
    ],
  ])('readVerifiedControlTokenSsoOrganizationId ignores %s', (_name, claims) => {
    expect(readVerifiedControlTokenSsoOrganizationId(claims, 'cloud-agent-next')).toBeUndefined();
  });
});

describe('classifyKiloDelegationCredential', () => {
  const humanApiClaims = (extra: Record<string, unknown> = {}) =>
    legacyClaims({
      aud: 'kilo-api',
      tokenPurpose: 'human-api',
      credentialExchange: true,
      ...extra,
    });
  const deviceAccessClaims = (extra: Record<string, unknown> = {}) =>
    legacyClaims({
      aud: 'kilo-api',
      tokenPurpose: 'device-access',
      credentialExchange: false,
      deviceSessionId: '00000000-0000-4000-8000-000000000002',
      ...extra,
    });

  it('preserves the exported claim allowlists', () => {
    expect([...KILO_EXCHANGE_SAFE_CLAIM_NAMES].sort()).toEqual(
      [
        'version',
        'kiloUserId',
        'apiTokenPepper',
        'env',
        'iat',
        'exp',
        'aud',
        'tokenPurpose',
        'credentialExchange',
        'deviceAuthRequestCode',
      ].sort()
    );
    expect([...KILO_LEGACY_CREDENTIAL_CLAIM_NAMES].sort()).toEqual(
      [
        'version',
        'kiloUserId',
        'apiTokenPepper',
        'env',
        'iat',
        'exp',
        'deviceAuthRequestCode',
        'deviceSessionId',
      ].sort()
    );
    expect([...KILO_DEVICE_ACCESS_CLAIM_NAMES].sort()).toEqual(
      [
        'version',
        'kiloUserId',
        'apiTokenPepper',
        'env',
        'iat',
        'exp',
        'aud',
        'tokenPurpose',
        'credentialExchange',
        'deviceSessionId',
      ].sort()
    );
  });

  it('rejects contexts the policy verifier did not create', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const bearer = await verifyKiloTokenForPolicy(
      await sign(legacyClaims()),
      SECRET,
      LEGACY_POLICY
    );
    expect(classifyKiloDelegationCredential({ ...bearer } as never)).toEqual({
      eligible: false,
      reason: 'unverified',
    });
    const session = await verifyKiloSessionForPolicy(async () => ({
      userId: 'synthetic-session-user',
    }));
    expect(classifyKiloDelegationCredential(session as never)).toEqual({
      eligible: false,
      reason: 'unverified',
    });
    expect(classifyKiloDelegationCredential(null as never)).toEqual({
      eligible: false,
      reason: 'unverified',
    });
  });

  it('rechecks expiry at decision time and requires a pepper', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const shortLived = await verifyKiloTokenForPolicy(
      await sign(
        humanApiClaims({
          iat: NOW_SECONDS,
          exp: NOW_SECONDS + 1,
        })
      ),
      SECRET,
      API_POLICY
    );
    expect(classifyKiloDelegationCredential(shortLived)).toEqual({
      eligible: true,
      credentialKind: 'human-api',
      legacy: false,
    });
    vi.setSystemTime(new Date((NOW_SECONDS + 1) * 1000));
    expect(classifyKiloDelegationCredential(shortLived)).toEqual({
      eligible: false,
      reason: 'expired',
    });

    vi.setSystemTime(NOW);
    const pepperless = await verifyKiloTokenForPolicy(
      await sign(legacyClaims({ apiTokenPepper: undefined })),
      SECRET,
      LEGACY_POLICY
    );
    expect(classifyKiloDelegationCredential(pepperless)).toEqual({
      eligible: false,
      reason: 'missing_pepper',
    });
  });

  it.each<[string, Record<string, unknown>]>([
    ['string audience', {}],
    ['singleton audience array', { aud: ['kilo-api'] }],
    ['device authorization request code', { deviceAuthRequestCode: 'synthetic-request-code' }],
  ])('accepts exchangeable modern human-api credentials with %s', async (_name, extra) => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const context = await verifyKiloTokenForPolicy(
      await sign(humanApiClaims(extra)),
      SECRET,
      API_POLICY
    );
    expect(classifyKiloDelegationCredential(context)).toEqual({
      eligible: true,
      credentialKind: 'human-api',
      legacy: false,
    });
  });

  it.each<[string, Record<string, unknown>, string]>([
    ['not exchangeable', { credentialExchange: false }, 'not_exchangeable'],
    [
      'device session bound',
      { deviceSessionId: '00000000-0000-4000-8000-000000000002' },
      'not_exchangeable',
    ],
    ['restricted token source', { tokenSource: 'automation' }, 'restricted_claims'],
    [
      'restricted token source on a non-exchangeable token',
      { credentialExchange: false, tokenSource: 'automation' },
      'restricted_claims',
    ],
    ['multi-audience', { aud: ['kilo-api', 'kilo-gateway'] }, 'invalid_audience'],
    [
      'delegated workload purpose',
      { tokenPurpose: 'delegated-workload', credentialExchange: false },
      'unsupported_purpose',
    ],
  ])('rejects modern human-api credentials with %s', async (_name, extra, reason) => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const context = await verifyKiloTokenForPolicy(
      await sign(humanApiClaims(extra)),
      SECRET,
      API_POLICY
    );
    expect(classifyKiloDelegationCredential(context)).toEqual({ eligible: false, reason });
  });

  it.each<[string, Record<string, unknown>]>([
    ['string audience', {}],
    ['singleton audience array', { aud: ['kilo-api'] }],
  ])('accepts modern device-access credentials with %s', async (_name, extra) => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const context = await verifyKiloTokenForPolicy(
      await sign(deviceAccessClaims(extra)),
      SECRET,
      API_POLICY
    );
    expect(classifyKiloDelegationCredential(context)).toEqual({
      eligible: true,
      credentialKind: 'device-access',
      legacy: false,
      deviceSessionId: '00000000-0000-4000-8000-000000000002',
    });
  });

  it('rejects modern device-access credentials with missing pepper', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const context = await verifyKiloTokenForPolicy(
      await sign(deviceAccessClaims({ apiTokenPepper: undefined })),
      SECRET,
      API_POLICY
    );
    expect(classifyKiloDelegationCredential(context)).toEqual({
      eligible: false,
      reason: 'missing_pepper',
    });
  });

  it.each<[string, Record<string, unknown>, string]>([
    ['missing device session', { deviceSessionId: undefined }, 'missing_device_session'],
    ['empty device session', { deviceSessionId: '' }, 'missing_device_session'],
    [
      'device authorization request code',
      { deviceAuthRequestCode: 'request' },
      'restricted_claims',
    ],
    ['restricted token source', { tokenSource: 'automation' }, 'restricted_claims'],
    ['wrong audience', { aud: 'kilo-gateway' }, 'invalid_audience'],
  ])('rejects modern device-access credentials with %s', async (_name, extra, reason) => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const claims = deviceAccessClaims(extra);
    const policy =
      extra.aud === 'kilo-gateway'
        ? { audience: 'kilo-gateway', mode: 'required' as const }
        : API_POLICY;
    const context = await verifyKiloTokenForPolicy(await sign(claims), SECRET, policy);
    expect(classifyKiloDelegationCredential(context)).toEqual({ eligible: false, reason });
  });

  it.each<[string, Record<string, unknown>]>([
    ['five-year API credential', {}],
    ['30-day API credential', { exp: NOW_SECONDS + THIRTY_DAYS }],
    ['device authorization request code', { deviceAuthRequestCode: 'synthetic-request-code' }],
  ])('accepts %s', async (_name, extra) => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const context = await verifyKiloTokenForPolicy(
      await sign(legacyClaims(extra)),
      SECRET,
      LEGACY_POLICY
    );
    expect(classifyKiloDelegationCredential(context)).toEqual({
      eligible: true,
      credentialKind: 'human-api',
      legacy: true,
    });
  });

  it.each(LEGACY_DEVICE_SESSION_LIFETIMES_SECONDS)(
    'accepts %i-second legacy device credentials',
    async lifetime => {
      vi.useFakeTimers();
      vi.setSystemTime(NOW);
      const deviceSessionId = '00000000-0000-4000-8000-000000000002';
      const context = await verifyKiloTokenForPolicy(
        await sign(
          legacyClaims({
            deviceSessionId,
            exp: NOW_SECONDS + lifetime,
          })
        ),
        SECRET,
        LEGACY_POLICY
      );
      expect(classifyKiloDelegationCredential(context)).toEqual({
        eligible: true,
        credentialKind: 'device-access',
        legacy: true,
        deviceSessionId,
      });
    }
  );

  it.each<[string, Record<string, unknown>]>([
    ['short-lived API credential', { exp: NOW_SECONDS + 6 * 60 * 60 }],
    ['unapproved device lifetime', { deviceSessionId: 'sid', exp: NOW_SECONDS + 7 * 24 * 3600 }],
    ['audience-only legacy credential', { aud: 'kilo-api' }],
    ['restricted legacy credential', { tokenSource: 'automation' }],
  ])('rejects %s as unsupported legacy', async (_name, extra) => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const context = await verifyKiloTokenForPolicy(
      await sign(legacyClaims(extra)),
      SECRET,
      extra.aud === undefined ? LEGACY_POLICY : API_POLICY
    );
    expect(classifyKiloDelegationCredential(context)).toEqual({
      eligible: false,
      reason: 'unsupported_legacy',
    });
  });
});
