import { getEnvVariable } from '@kilocode/web-shared/lib/dotenvx';
import { afterEach, describe, it, expect } from '@jest/globals';
import jwt from 'jsonwebtoken';
import type { User } from '@kilocode/db/schema';
import {
  BITBUCKET_REPOSITORY_LIST_AUDIENCE,
  GITHUB_USER_AUTHORIZATION_DISCONNECT_AUDIENCE,
  KILO_API_AUDIENCE,
  KILO_GATEWAY_AUDIENCE,
  SESSION_INGEST_AUDIENCE,
} from '@kilocode/worker-utils/internal-service-token-audiences';
import { KILO_TOKEN_VERSION } from '@kilocode/worker-utils/kilo-token';
import {
  isKiloCredentialExchangeEligible,
  verifyKiloTokenForPolicy,
  verifyKiloTokenForResource,
} from '@kilocode/worker-utils/kilo-token-policy';
import { installServerSecretRead } from '@kilocode/web-shared/lib/server-secret';
import { validateAuthorizationHeader, type JWTTokenPayload } from '@kilocode/web-shared/lib/tokens';
import {
  signTestApiToken,
  signTestInternalServiceToken,
} from '@kilocode/web-shared/tests/helpers/api-token.helper';
import {
  generateApiToken,
  generateBoundedInternalServiceToken,
  generatePurposeLabelledInternalServiceToken,
  generateInternalServiceToken,
  generateOrganizationApiToken,
  TOKEN_EXPIRY,
  type BoundedInternalServiceAudience,
} from './kilo-token-signing';

// Test fixtures
const mockUser: User = {
  id: 'test-user-123',
  google_user_email: 'test@example.com',
  google_user_name: 'Test User',
  google_user_image_url: 'https://example.com/avatar.jpg',
  created_at: '2024-01-01T00:00:00Z',
  updated_at: '2024-01-01T00:00:00Z',
  hosted_domain: null,
  microdollars_used: 0,
  kilo_pass_threshold: null,
  stripe_customer_id: 'cus_test123',
  app_store_account_token: '550e8400-e29b-41d4-a716-446655440000',
  is_admin: false,
  is_super_admin: false,
  can_view_sessions: false,
  can_manage_credits: false,
  can_export_api_request_logs: false,
  can_export_org_usage: false,
  can_use_internal_read_proxy: false,
  internal_read_proxy_generation: 1,
  total_microdollars_acquired: 0,
  next_credit_expiration_at: null,
  has_validation_stytch: null,
  has_validation_novel_card_with_hold: false,
  blocked_reason: null,
  blocked_at: null,
  blocked_by_kilo_user_id: null,
  api_token_pepper: 'test-pepper-456',
  web_session_pepper: null,
  auto_top_up_enabled: false,
  kiloclaw_early_access: false,
  default_model: null,
  is_bot: false,
  cohorts: {},
  completed_welcome_form: false,
  linkedin_url: null,
  github_url: null,
  discord_server_membership_verified_at: null,
  openrouter_upstream_safety_identifier: null,
  openrouter_downstream_safety_identifier: null,
  vercel_downstream_safety_identifier: null,
  customer_source: null,
  signup_ip: null,
  account_deletion_requested_at: null,
  normalized_email: null,
  email_domain: null,
  external_id: null,
  personal_account_disabled: false,
  byok_kilo_credits_fallback: false,
  has_usage: false,
  anthropic_user_profile_id: null,
  user_numeric_id: 1,
};

describe('Token Functions', () => {
  describe('generatePurposeLabelledInternalServiceToken', () => {
    const boundedTokenFlag = 'BOUNDED_INTERNAL_SERVICE_TOKENS_ENABLED';
    const originalBoundedTokenFlag = process.env[boundedTokenFlag];

    afterEach(() => {
      if (originalBoundedTokenFlag === undefined) {
        delete process.env[boundedTokenFlag];
      } else {
        process.env[boundedTokenFlag] = originalBoundedTokenFlag;
      }
    });

    it.each([undefined, 'false'])(
      'names internal-service provenance with the flag %s',
      async value => {
        if (value === undefined) {
          delete process.env[boundedTokenFlag];
        } else {
          process.env[boundedTokenFlag] = value;
        }

        const token = await generatePurposeLabelledInternalServiceToken(mockUser.id, {
          audience: SESSION_INGEST_AUDIENCE,
          expiresIn: 60 * 60,
        });
        const claims = jwt.decode(token) as jwt.JwtPayload;

        expect(claims.tokenPurpose).toBe('internal-service');
        expect(claims.credentialExchange).toBe(false);
        expect(claims.aud).toBe(SESSION_INGEST_AUDIENCE);
        expect(claims.apiTokenPepper).toBeUndefined();
        expect(claims.exp! - claims.iat!).toBe(60 * 60);
      }
    );
  });

  describe('generateBoundedInternalServiceToken', () => {
    const boundedTokenFlag = 'BOUNDED_INTERNAL_SERVICE_TOKENS_ENABLED';
    const originalBoundedTokenFlag = process.env[boundedTokenFlag];

    afterEach(() => {
      if (originalBoundedTokenFlag === undefined) {
        delete process.env[boundedTokenFlag];
      } else {
        process.env[boundedTokenFlag] = originalBoundedTokenFlag;
      }
    });

    async function claimsFor(
      audience: BoundedInternalServiceAudience = BITBUCKET_REPOSITORY_LIST_AUDIENCE,
      expiresIn = 300,
      organizationId?: string
    ) {
      const token = await generateBoundedInternalServiceToken(mockUser.id, {
        audience,
        expiresIn,
        organizationId,
      });
      return jwt.decode(token) as jwt.JwtPayload;
    }

    it.each([undefined, 'false', 'unexpected'])(
      'uses legacy claims when the flag is %s',
      async value => {
        if (value === undefined) {
          delete process.env[boundedTokenFlag];
        } else {
          process.env[boundedTokenFlag] = value;
        }

        const claims = await claimsFor();

        expect(claims.aud).toBe(BITBUCKET_REPOSITORY_LIST_AUDIENCE);
        expect(claims.tokenPurpose).toBeUndefined();
        expect(claims.credentialExchange).toBeUndefined();
        expect(claims.apiTokenPepper).toBeUndefined();
        expect(claims.env).toBeUndefined();
        expect(claims.exp! - claims.iat!).toBe(300);
      }
    );

    it('uses bounded modern claims only when enabled', async () => {
      process.env[boundedTokenFlag] = 'true';

      const token = await generateBoundedInternalServiceToken(mockUser.id, {
        audience: BITBUCKET_REPOSITORY_LIST_AUDIENCE,
        expiresIn: 300,
        organizationId: 'org-123',
      });
      const claims = jwt.decode(token) as jwt.JwtPayload;

      expect(claims).toMatchObject({
        kiloUserId: mockUser.id,
        version: KILO_TOKEN_VERSION,
        aud: BITBUCKET_REPOSITORY_LIST_AUDIENCE,
        tokenPurpose: 'internal-service',
        credentialExchange: false,
        organizationId: 'org-123',
      });
      expect(claims.exp! - claims.iat!).toBe(300);
      expect(claims.apiTokenPepper).toBeUndefined();
      expect(claims.env).toBeUndefined();
      await expect(
        verifyKiloTokenForResource(token, getEnvVariable('NEXTAUTH_SECRET'), {
          audience: BITBUCKET_REPOSITORY_LIST_AUDIENCE,
          mode: 'required',
        })
      ).resolves.toMatchObject({ kiloUserId: mockUser.id });
      const auth = await verifyKiloTokenForPolicy(token, getEnvVariable('NEXTAUTH_SECRET'), {
        audience: BITBUCKET_REPOSITORY_LIST_AUDIENCE,
        mode: 'required',
      });
      expect(isKiloCredentialExchangeEligible(auth, { legacy: 'five-year-api' })).toBe(false);
    });

    it('omits an audience only for legacy-compatible generic service routes', async () => {
      delete process.env[boundedTokenFlag];

      expect((await claimsFor(SESSION_INGEST_AUDIENCE)).aud).toBeUndefined();
      expect((await claimsFor(GITHUB_USER_AUTHORIZATION_DISCONNECT_AUDIENCE)).aud).toBeUndefined();

      process.env[boundedTokenFlag] = 'true';
      expect((await claimsFor(GITHUB_USER_AUTHORIZATION_DISCONNECT_AUDIENCE)).aud).toBe(
        GITHUB_USER_AUTHORIZATION_DISCONNECT_AUDIENCE
      );
    });

    it('rejects invalid inputs rather than falling back to legacy signing', async () => {
      delete process.env[boundedTokenFlag];

      await expect(
        generateBoundedInternalServiceToken(mockUser.id, {
          audience: KILO_API_AUDIENCE as never,
          expiresIn: 300,
        })
      ).rejects.toThrow('Unsupported bounded internal service token audience');
      await expect(
        generateBoundedInternalServiceToken(mockUser.id, {
          audience: '' as never,
          expiresIn: 300,
        })
      ).rejects.toThrow('Unsupported bounded internal service token audience');
      await expect(
        generateBoundedInternalServiceToken(mockUser.id, {
          audience: BITBUCKET_REPOSITORY_LIST_AUDIENCE,
          expiresIn: 0,
        })
      ).rejects.toThrow();
    });

    it.each(['false', 'true'])(
      'enforces audience lifetime ceilings when enabled=%s',
      async enabled => {
        process.env[boundedTokenFlag] = enabled;
        await expect(
          generateBoundedInternalServiceToken(mockUser.id, {
            audience: BITBUCKET_REPOSITORY_LIST_AUDIENCE,
            expiresIn: 301,
          })
        ).rejects.toThrow('lifetime exceeds');
        await expect(
          generateBoundedInternalServiceToken(mockUser.id, {
            audience: SESSION_INGEST_AUDIENCE,
            expiresIn: 3601,
          })
        ).rejects.toThrow('lifetime exceeds');
        for (const expiresIn of [undefined, 0, -1, 0.5, NaN, Infinity]) {
          await expect(
            generateBoundedInternalServiceToken(mockUser.id, {
              audience: SESSION_INGEST_AUDIENCE,
              expiresIn,
            } as never)
          ).rejects.toThrow();
        }
      }
    );

    it('does not permit callers to add arbitrary bounded-token claims', async () => {
      process.env[boundedTokenFlag] = 'true';

      const claims = jwt.decode(
        await generateBoundedInternalServiceToken(mockUser.id, {
          audience: BITBUCKET_REPOSITORY_LIST_AUDIENCE,
          expiresIn: 300,
          extra: { internalApiUse: true },
        } as never)
      ) as jwt.JwtPayload;

      expect(claims.internalApiUse).toBeUndefined();
      expect(claims.aud).toBe(BITBUCKET_REPOSITORY_LIST_AUDIENCE);
    });
  });

  describe('generateInternalServiceToken', () => {
    it('generates a generic service token without an audience', async () => {
      const token = await generateInternalServiceToken(mockUser.id);
      const decoded = jwt.decode(token) as jwt.JwtPayload;

      expect(decoded.kiloUserId).toBe(mockUser.id);
      expect(decoded.aud).toBeUndefined();
    });

    it.each([
      ['defaults', undefined],
      [
        'audience, organization and lifetime',
        { audience: 'x', organizationId: 'org-1', expiresIn: 300 },
      ],
    ])('matches the web-shared test signer (%s)', async (_label, options) => {
      const decode = (token: string) => {
        const { iat, exp, ...claims } = jwt.decode(token) as jwt.JwtPayload;
        return { claims, lifetime: exp! - iat! };
      };

      expect(decode(signTestInternalServiceToken(mockUser.id, options))).toEqual(
        decode(await generateInternalServiceToken(mockUser.id, options))
      );
    });

    it('accepts a lifetime of up to one hour', async () => {
      const decoded = jwt.decode(
        await generateInternalServiceToken(mockUser.id, { expiresIn: 3600 })
      ) as jwt.JwtPayload;

      expect(decoded.apiTokenPepper).toBeUndefined();
      expect(decoded.exp! - decoded.iat!).toBe(3600);
    });

    it('refuses a lifetime longer than one hour', async () => {
      await expect(generateInternalServiceToken(mockUser.id, { expiresIn: 3601 })).rejects.toThrow(
        'Internal service token lifetime exceeds one hour'
      );
    });
  });

  describe('generateApiToken', () => {
    it('should generate a valid JWT token for a user', async () => {
      const token = await generateApiToken(mockUser, undefined, {
        expiresIn: TOKEN_EXPIRY.thirtyDays,
      });

      expect(typeof token).toBe('string');
      expect(token.length).toBeGreaterThan(0);

      // Verify token can be decoded
      const decoded = jwt.decode(token) as jwt.JwtPayload & JWTTokenPayload;
      expect(decoded).toBeTruthy();
      expect(decoded.kiloUserId).toBe(mockUser.id);
      expect(decoded.apiTokenPepper).toBe(mockUser.api_token_pepper);
      expect(decoded.version).toBe(KILO_TOKEN_VERSION);
      expect(decoded.env).toBe(process.env.NODE_ENV);
      // Organization ID should never be in the token
      expect(decoded.organizationId).toBeUndefined();
    });

    it.each([
      ['no extra claims', undefined, { expiresIn: TOKEN_EXPIRY.thirtyDays }],
      [
        'organization claims and a custom lifetime',
        { organizationId: 'org-1', organizationRole: 'member' as const },
        { expiresIn: 900 },
      ],
    ])(
      'matches the environment signer byte for byte (%s)',
      async (_label, extraPayload, options) => {
        jest.useFakeTimers({ now: new Date('2026-03-01T12:00:00.000Z') });
        try {
          await expect(generateApiToken(mockUser, extraPayload, options)).resolves.toBe(
            signTestApiToken(mockUser, extraPayload, options)
          );
        } finally {
          jest.useRealTimers();
        }
      }
    );

    it('does not mint using the environment signer when the selected signer is missing', async () => {
      const priorRead = globalThis.__kilocodeServerSecretRead;
      const missing = new Error('Selected token signer is missing');
      installServerSecretRead(async name => {
        expect(name).toBe('NEXTAUTH_SECRET');
        throw missing;
      });
      try {
        await expect(
          generateApiToken(mockUser, undefined, { expiresIn: TOKEN_EXPIRY.oneHour })
        ).rejects.toThrow(/^The Web token signer is not configured$/);
      } finally {
        globalThis.__kilocodeServerSecretRead = priorRead;
      }
    });

    it('should generate different tokens for different users', async () => {
      const user2: User = {
        ...mockUser,
        id: 'different-user-456',
        api_token_pepper: 'different-pepper',
      };

      const token1 = await generateApiToken(mockUser, undefined, {
        expiresIn: TOKEN_EXPIRY.thirtyDays,
      });
      const token2 = await generateApiToken(user2, undefined, {
        expiresIn: TOKEN_EXPIRY.thirtyDays,
      });

      expect(token1).not.toBe(token2);
    });

    it('should include expiration time in token', async () => {
      const token = await generateApiToken(mockUser, undefined, {
        expiresIn: TOKEN_EXPIRY.thirtyDays,
      });
      const decoded = jwt.decode(token) as jwt.JwtPayload;

      expect(decoded.exp).toBeTruthy();
      expect(decoded.iat).toBeTruthy();
      expect(decoded.exp! - decoded.iat!).toBe(30 * 24 * 60 * 60);
    });

    it('mints the requested lifetime up to the 30-day cap', async () => {
      const token = await generateApiToken(mockUser, undefined, {
        expiresIn: TOKEN_EXPIRY.oneHour,
      });
      const decoded = jwt.decode(token) as jwt.JwtPayload;

      expect(decoded.exp! - decoded.iat!).toBe(60 * 60);
    });

    it.each([TOKEN_EXPIRY.thirtyDays + 1, 157_680_000, Number.POSITIVE_INFINITY, Number.NaN])(
      'refuses to mint a lifetime above the 30-day cap: %s',
      async expiresIn => {
        await expect(generateApiToken(mockUser, undefined, { expiresIn })).rejects.toThrow(
          'Kilo token lifetime exceeds the 30-day limit'
        );
      }
    );

    it('offers no lifetime constant above the 30-day cap', () => {
      expect(Math.max(...Object.values(TOKEN_EXPIRY))).toBe(30 * 24 * 60 * 60);
    });
  });

  describe('validateAuthorizationHeader', () => {
    function signedToken(claims: Record<string, unknown>) {
      return jwt.sign(
        {
          env: process.env.NODE_ENV,
          kiloUserId: mockUser.id,
          apiTokenPepper: mockUser.api_token_pepper,
          version: KILO_TOKEN_VERSION,
          ...claims,
        },
        getEnvVariable('NEXTAUTH_SECRET'),
        { algorithm: 'HS256' }
      );
    }

    function validationResult(claims: Record<string, unknown>, expectedAudience?: string) {
      return validateAuthorizationHeader(
        new Headers({ authorization: `Bearer ${signedToken(claims)}` }),
        { expectedAudience }
      );
    }

    it('should validate a valid Bearer token successfully', async () => {
      const token = await generateApiToken(mockUser, undefined, {
        expiresIn: TOKEN_EXPIRY.thirtyDays,
      });
      const headers = new Headers();
      headers.set('authorization', `Bearer ${token}`);

      const result = await validateAuthorizationHeader(headers);

      expect(result.error).toBeUndefined();
      expect(result.kiloUserId).toBe(mockUser.id);
      expect(result.apiTokenPepper).toBe(mockUser.api_token_pepper);
      // validateAuthorizationHeader should NOT return organizationId - that's handled at a higher level
    });

    it('fails closed when a cloud-agent-next runtime bearer is used directly', async () => {
      const token = signedToken({
        aud: KILO_API_AUDIENCE,
        runtimeAuthorization: {
          id: '11111111-1111-4111-8111-111111111111',
          resourceKind: 'cloud-agent-next',
          resourceId: 'agent_123',
        },
      });

      const result = await validateAuthorizationHeader(
        new Headers({ authorization: `Bearer ${token}` })
      );
      expect(result.error).toMatch(/^Invalid token \([a-f0-9-]+\)$/);
    });

    it('marks only an attested cloud-agent-next runtime bearer as runtime-proxied', async () => {
      const runtimeToken = signedToken({
        aud: KILO_API_AUDIENCE,
        runtimeAuthorization: {
          id: '11111111-1111-4111-8111-111111111111',
          resourceKind: 'cloud-agent-next',
          resourceId: 'agent_123',
        },
      });
      const attested = await validateAuthorizationHeader(
        new Headers({ authorization: `Bearer ${runtimeToken}` }),
        { runtimeProxyAttestationVerified: true }
      );
      const personal = await validateAuthorizationHeader(
        new Headers({
          authorization: `Bearer ${await generateApiToken(mockUser, undefined, { expiresIn: TOKEN_EXPIRY.thirtyDays })}`,
        }),
        { runtimeProxyAttestationVerified: true }
      );

      expect(attested.error).toBeUndefined();
      expect(attested.cloudAgentRuntimeProxied).toBe(true);
      expect(personal.error).toBeUndefined();
      expect(personal.cloudAgentRuntimeProxied).toBe(false);
    });

    it('should return error when authorization header is missing', async () => {
      const headers = new Headers();

      const result = await validateAuthorizationHeader(headers);

      expect(result.error).toBe('Unauthorized - authentication required');
      expect(result.kiloUserId).toBeUndefined();
    });

    it('should return error when authorization header does not start with Bearer', async () => {
      const headers = new Headers();
      headers.set('authorization', 'Basic sometoken');

      const result = await validateAuthorizationHeader(headers);

      expect(result.error).toBe('Unauthorized - authentication required');
      expect(result.kiloUserId).toBeUndefined();
    });

    it('should return error when authorization header is just "Bearer"', async () => {
      const headers = new Headers();
      headers.set('authorization', 'Bearer');

      const result = await validateAuthorizationHeader(headers);

      expect(result.error).toBe('Unauthorized - authentication required');
      expect(result.kiloUserId).toBeUndefined();
    });

    it('should return error when authorization header has Bearer with empty token', async () => {
      const headers = new Headers();
      headers.set('authorization', 'Bearer ');

      const result = await validateAuthorizationHeader(headers);

      expect(result.error).toBe('Unauthorized - authentication required');
      expect(result.kiloUserId).toBeUndefined();
    });

    it('should return error for invalid JWT token', async () => {
      const headers = new Headers();
      headers.set('authorization', 'Bearer invalid.jwt.token');

      const result = await validateAuthorizationHeader(headers);

      expect(result.error).toMatch(/^Invalid token( \([a-f0-9-]+\))?$/);
      expect(result.kiloUserId).toBeUndefined();
    });

    it('should return error for JWT token with wrong signature', async () => {
      // Create a token with a different secret
      const wrongToken = jwt.sign(
        {
          env: process.env.NODE_ENV,
          kiloUserId: mockUser.id,
          apiTokenPepper: mockUser.api_token_pepper,
          version: KILO_TOKEN_VERSION,
        },
        'wrong-secret',
        { algorithm: 'HS256', expiresIn: '5y' }
      );

      const headers = new Headers();
      headers.set('authorization', `Bearer ${wrongToken}`);

      const result = await validateAuthorizationHeader(headers);

      expect(result.error).toMatch(/^Invalid token( \([a-f0-9-]+\))?$/);
      expect(result.kiloUserId).toBeUndefined();
    });

    it('should return error for token with outdated version', async () => {
      const outdatedToken = jwt.sign(
        {
          env: process.env.NODE_ENV,
          kiloUserId: mockUser.id,
          apiTokenPepper: mockUser.api_token_pepper,
          version: KILO_TOKEN_VERSION - 1, // Outdated version
        },
        getEnvVariable('NEXTAUTH_SECRET'),
        { algorithm: 'HS256', expiresIn: '5y' }
      );

      const headers = new Headers();
      headers.set('authorization', `Bearer ${outdatedToken}`);

      const result = await validateAuthorizationHeader(headers);

      expect(result.error).toMatch(
        /^Token version outdated, please re-authenticate( \([a-f0-9-]+\))?$/
      );
      expect(result.kiloUserId).toBeUndefined();
    });

    it('should return error for expired token', async () => {
      const expiredToken = jwt.sign(
        {
          env: process.env.NODE_ENV,
          kiloUserId: mockUser.id,
          apiTokenPepper: mockUser.api_token_pepper,
          version: KILO_TOKEN_VERSION,
        },
        getEnvVariable('NEXTAUTH_SECRET'),
        { algorithm: 'HS256', expiresIn: '-1h' } // Expired 1 hour ago
      );

      const headers = new Headers();
      headers.set('authorization', `Bearer ${expiredToken}`);

      const result = await validateAuthorizationHeader(headers);

      expect(result.error).toMatch(/^Invalid token( \([a-f0-9-]+\))?$/);
      expect(result.kiloUserId).toBeUndefined();
    });

    it('should handle case-insensitive Bearer prefix', async () => {
      const token = await generateApiToken(mockUser, undefined, {
        expiresIn: TOKEN_EXPIRY.thirtyDays,
      });
      const headers = new Headers();
      headers.set('authorization', `bearer ${token}`); // lowercase

      const result = await validateAuthorizationHeader(headers);

      expect(result.error).toBeUndefined();
      expect(result.kiloUserId).toBe(mockUser.id);
    });

    it('should handle mixed case Bearer prefix', async () => {
      const token = await generateApiToken(mockUser, undefined, {
        expiresIn: TOKEN_EXPIRY.thirtyDays,
      });
      const headers = new Headers();
      headers.set('authorization', `BeArEr ${token}`); // mixed case

      const result = await validateAuthorizationHeader(headers);

      expect(result.error).toBeUndefined();
      expect(result.kiloUserId).toBe(mockUser.id);
    });

    it.each([
      ['matching API audience', KILO_API_AUDIENCE, true],
      ['legacy audience', undefined, true],
      ['gateway audience', KILO_GATEWAY_AUDIENCE, false],
      ['worker operation audience', 'session-ingest', false],
      ['null audience', null, false],
      ['blank audience', '', false],
      ['duplicate audience array', [KILO_API_AUDIENCE, KILO_API_AUDIENCE], false],
      ['invalid audience array', [KILO_API_AUDIENCE, 1], false],
    ])('applies the API audience policy to a %s', async (_name, aud, allowed) => {
      const result = await validationResult({ aud });

      expect(result.error === undefined).toBe(allowed);
    });

    it('allows explicit gateway and legacy audiences but rejects API-only tokens', async () => {
      const gateway = await validationResult({ aud: KILO_GATEWAY_AUDIENCE }, KILO_GATEWAY_AUDIENCE);
      const shared = await validationResult(
        { aud: [KILO_API_AUDIENCE, KILO_GATEWAY_AUDIENCE] },
        KILO_GATEWAY_AUDIENCE
      );
      const legacy = await validationResult({}, KILO_GATEWAY_AUDIENCE);
      const apiOnly = await validationResult({ aud: KILO_API_AUDIENCE }, KILO_GATEWAY_AUDIENCE);
      expect(gateway.error).toBeUndefined();
      expect(shared.error).toBeUndefined();
      expect(legacy.error).toBeUndefined();
      expect(apiOnly.error).toMatch(/^Invalid token \([a-f0-9-]+\)$/);
    });

    it.each<[string, Record<string, unknown>, boolean]>([
      ['missing issuance', { exp: Math.floor(Date.now() / 1000) + 3600 }, true],
      ['future issuance', { iat: Math.floor(Date.now() / 1000) + 3600 }, false],
      ['no dates', {}, true],
      ['partial modern claim', { tokenPurpose: 'human-api' }, false],
    ])('preserves historical JWT behavior for %s', async (_name, payloadClaims, noTimestamp) => {
      const token = jwt.sign(
        {
          env: process.env.NODE_ENV,
          kiloUserId: mockUser.id,
          apiTokenPepper: mockUser.api_token_pepper,
          version: KILO_TOKEN_VERSION,
          ...payloadClaims,
        },
        getEnvVariable('NEXTAUTH_SECRET'),
        { algorithm: 'HS256', noTimestamp }
      );

      const result = await validateAuthorizationHeader(
        new Headers({ authorization: `Bearer ${token}` })
      );

      expect(result.error).toBeUndefined();
      expect(result.kiloUserId).toBe(mockUser.id);
    });

    describe('generateOrganizationApiToken', () => {
      const organizationId = 'org-123-456';
      const organizationRole = 'member' as const;

      it('should generate a valid JWT token with organization ID and role', async () => {
        const result = await generateOrganizationApiToken(
          mockUser,
          organizationId,
          organizationRole
        );

        expect(typeof result.token).toBe('string');
        expect(result.token.length).toBeGreaterThan(0);
        expect(typeof result.expiresAt).toBe('string');

        // Verify expiresAt is a valid ISO date string
        const expiresAtDate = new Date(result.expiresAt);
        expect(expiresAtDate.toISOString()).toBe(result.expiresAt);

        // Verify expiresAt is approximately 15 minutes in the future
        const now = Date.now();
        const expiresAtMs = expiresAtDate.getTime();
        const diffMs = expiresAtMs - now;
        expect(diffMs).toBeGreaterThan(14 * 60 * 1000); // At least 14 minutes
        expect(diffMs).toBeLessThan(16 * 60 * 1000); // At most 16 minutes

        // Verify token can be decoded
        const decoded = jwt.decode(result.token) as jwt.JwtPayload & JWTTokenPayload;
        expect(decoded).toBeTruthy();
        expect(decoded.kiloUserId).toBe(mockUser.id);
        expect(decoded.apiTokenPepper).toBe(mockUser.api_token_pepper);
        expect(decoded.version).toBe(KILO_TOKEN_VERSION);
        expect(decoded.env).toBe(process.env.NODE_ENV);
        expect(decoded.organizationId).toBe(organizationId);
        expect(decoded.organizationRole).toBe(organizationRole);
      });

      it('should generate tokens with 15 minute expiration', async () => {
        const result = await generateOrganizationApiToken(
          mockUser,
          organizationId,
          organizationRole
        );
        const decoded = jwt.decode(result.token) as jwt.JwtPayload;

        expect(decoded.exp).toBeTruthy();
        expect(decoded.iat).toBeTruthy();

        // Token should expire in approximately 15 minutes (900 seconds)
        const actualDuration = decoded.exp! - decoded.iat!;
        expect(actualDuration).toBe(900);
      });

      it('should generate different tokens for different organizations', async () => {
        const result1 = await generateOrganizationApiToken(mockUser, 'org-1', 'owner');
        const result2 = await generateOrganizationApiToken(mockUser, 'org-2', 'member');

        expect(result1.token).not.toBe(result2.token);

        const decoded1 = jwt.decode(result1.token) as jwt.JwtPayload & JWTTokenPayload;
        const decoded2 = jwt.decode(result2.token) as jwt.JwtPayload & JWTTokenPayload;

        expect(decoded1.organizationId).toBe('org-1');
        expect(decoded1.organizationRole).toBe('owner');
        expect(decoded2.organizationId).toBe('org-2');
        expect(decoded2.organizationRole).toBe('member');
      });

      it('should be validated successfully by validateAuthorizationHeader', async () => {
        const { token } = await generateOrganizationApiToken(
          mockUser,
          organizationId,
          organizationRole
        );
        const headers = new Headers();
        headers.set('authorization', `Bearer ${token}`);

        const result = await validateAuthorizationHeader(headers);

        expect(result.error).toBeUndefined();
        expect(result.kiloUserId).toBe(mockUser.id);
        expect(result.apiTokenPepper).toBe(mockUser.api_token_pepper);
        expect(result.organizationId).toBe(organizationId);
        expect(result.organizationRole).toBe(organizationRole);
      });

      it('should expire after 15 minutes', async () => {
        // Create a token that expired 1 minute ago
        const expiredToken = jwt.sign(
          {
            env: process.env.NODE_ENV,
            kiloUserId: mockUser.id,
            apiTokenPepper: mockUser.api_token_pepper,
            version: KILO_TOKEN_VERSION,
            organizationId,
          },
          getEnvVariable('NEXTAUTH_SECRET'),
          { algorithm: 'HS256', expiresIn: '-1m' }
        );

        const headers = new Headers();
        headers.set('authorization', `Bearer ${expiredToken}`);

        const result = await validateAuthorizationHeader(headers);

        expect(result.error).toMatch(/^Invalid token( \([a-f0-9-]+\))?$/);
        expect(result.kiloUserId).toBeUndefined();
      });
    });
  });

  describe('Token payload structure', () => {
    it('should create tokens with correct algorithm', async () => {
      const token = await generateApiToken(mockUser, undefined, {
        expiresIn: TOKEN_EXPIRY.thirtyDays,
      });
      const header = jwt.decode(token, { complete: true })?.header;

      expect(header?.alg).toBe('HS256');
    });

    it('should include all required fields in user token payload', async () => {
      const token = await generateApiToken(mockUser, undefined, {
        expiresIn: TOKEN_EXPIRY.thirtyDays,
      });
      const payload = jwt.decode(token) as jwt.JwtPayload & JWTTokenPayload;

      expect(payload.env).toBe(process.env.NODE_ENV);
      expect(payload.kiloUserId).toBe(mockUser.id);
      expect(payload.apiTokenPepper).toBe(mockUser.api_token_pepper);
      expect(payload.version).toBe(KILO_TOKEN_VERSION);
      expect(payload.iat).toBeTruthy();
      expect(payload.exp).toBeTruthy();
      // Organization ID should never be in token payload
      expect(payload.organizationId).toBeUndefined();
    });
  });
});
