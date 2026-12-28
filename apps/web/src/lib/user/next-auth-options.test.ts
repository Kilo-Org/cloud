import type * as linkingModule from '@/lib/account-linking-session';
import type * as userModule from '@/lib/user';
import type * as userServerModule from '@kilocode/web-shared/lib/user/server';
import type * as domainGatesModule from '@kilocode/web-shared/lib/user/domain-gates';
import type * as signInContextModule from '@/lib/auth/sign-in-context';
import type * as securityNoticesModule from '@/lib/security-notices';
import type * as utilsModule from '@kilocode/web-shared/lib/utils.server';
import type * as findUserByIdModule from '@kilocode/web-shared/lib/user/find-user-by-id';
import type * as utsAccountImportModule from '@/lib/auth/uts-account-import';

const mockSecurityLog = jest.fn();

jest.mock('@kilocode/web-shared/lib/redis', () => {
  const client = {
    set: jest.fn(async () => 'OK'),
    multi: jest.fn(() => {
      const chain = {
        set: () => chain,
        exec: async () => ['OK', 'OK'],
      };
      return chain;
    }),
  };
  return { getRedisClient: async () => client };
});

jest.mock('@kilocode/web-shared/lib/utils.server', () => ({
  ...jest.requireActual<typeof utilsModule>('@kilocode/web-shared/lib/utils.server'),
  sentryLogger:
    (source: string, severity?: string) =>
    (message: string, ...args: unknown[]) =>
      mockSecurityLog(source, severity, message, ...args),
}));

jest.mock('next/headers', () => ({ cookies: jest.fn(), headers: jest.fn() }));
jest.mock('@/lib/auth/uts-account-import', () => {
  const actual = jest.requireActual<typeof utsAccountImportModule>('@/lib/auth/uts-account-import');
  return {
    ...actual,
    utsAuthMethodReceipt: jest.fn(actual.utsAuthMethodReceipt),
    recordAcceptedUtsAccountImport: jest.fn(actual.recordAcceptedUtsAccountImport),
  };
});
jest.mock('@/lib/user/sso', () => ({
  processSSOUserLogin: jest.fn(),
  verifyWorkOsSignInAuthority: jest.fn(async () => ({
    organizationId: 'org-local',
    workOSOrganizationId: 'workos-org',
  })),
}));
jest.mock('@/lib/user', () => ({
  ...jest.requireActual<typeof userModule>('@/lib/user'),
  findAndSyncExistingUser: jest.fn(
    jest.requireActual<typeof userModule>('@/lib/user').findAndSyncExistingUser
  ),
  findExistingUserByAuthProvider: jest.fn(
    jest.requireActual<typeof userModule>('@/lib/user').findExistingUserByAuthProvider
  ),
}));
jest.mock('@kilocode/web-shared/lib/user/find-user-by-id', () => ({
  ...jest.requireActual<typeof findUserByIdModule>('@kilocode/web-shared/lib/user/find-user-by-id'),
  findUserById: jest.fn(
    jest.requireActual<typeof findUserByIdModule>('@kilocode/web-shared/lib/user/find-user-by-id')
      .findUserById
  ),
}));
jest.mock('@kilocode/web-shared/lib/user/server', () => ({
  ...jest.requireActual<typeof userServerModule>('@kilocode/web-shared/lib/user/server'),
  getUserFromSessionForCredentialIssuance: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/user/domain-gates', () => ({
  ...jest.requireActual<typeof domainGatesModule>('@kilocode/web-shared/lib/user/domain-gates'),
  isBlockedTLD: jest.fn(),
}));
jest.mock('@/lib/account-linking-session', () => ({
  ...jest.requireActual<typeof linkingModule>('@/lib/account-linking-session'),
  getAccountLinkingSession: jest.fn(),
}));
jest.mock('@/lib/auth/sign-in-context', () => ({
  ...jest.requireActual<typeof signInContextModule>('@/lib/auth/sign-in-context'),
  recordSignInContext: jest.fn(
    jest.requireActual<typeof signInContextModule>('@/lib/auth/sign-in-context').recordSignInContext
  ),
}));
jest.mock('@/lib/security-notices', () => ({
  ...jest.requireActual<typeof securityNoticesModule>('@/lib/security-notices'),
  scheduleSecurityNotice: jest.fn(),
}));

import { beforeAll, beforeEach, describe, test, expect } from '@jest/globals';
import { NextRequest } from 'next/server';
import { recordSignInContext } from '@/lib/auth/sign-in-context';
import { withWebSignInDevice } from '@/lib/auth/web-sign-in-device';
import { scheduleSecurityNotice } from '@/lib/security-notices';
import { cookies, headers } from 'next/headers';
import { processSSOUserLogin, verifyWorkOsSignInAuthority } from '@/lib/user/sso';
import { getAccountLinkingSession } from '@/lib/account-linking-session';
import * as userServer from '@kilocode/web-shared/lib/user/server';
import * as domainGates from '@kilocode/web-shared/lib/user/domain-gates';
import * as userLib from '@/lib/user';
import { findUserById } from '@kilocode/web-shared/lib/user/find-user-by-id';
import { sessionAuthOptions } from '@kilocode/web-shared/lib/user/server';
import {
  parseLinkedInProfileName,
  parseAnacondaProfile,
  parseOpenAiProfile,
  parseWorkOsProfile,
  profileProvesEmailOwnership,
  githubEmailsProveOwnership,
  readAuthOptions,
  parseSignInRedirectContext,
  getInvitationTokenFromCallbackPath,
  preserveSignInRedirectContext,
} from '@/lib/user/next-auth-options';
import { revokeWebSessionById } from '@kilocode/web-shared/lib/web-session-revocation';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { clearEmailBlacklistCache } from '@kilocode/web-shared/lib/blacklist-domains-config';
import { createSignInTicket } from '@/lib/auth/passkey';
import { createMagicLinkToken } from '@kilocode/web-shared/lib/auth/magic-link-tokens';
import getSignInCallbackUrl from '@/lib/getSignInCallbackUrl';
import {
  auth_audit_logs,
  blacklisted_domains,
  kilocode_users,
  openai_chatgpt_connections,
  organization_sso_domains,
  organizations,
  passkey_sign_in_tickets,
  user_auth_provider,
  user_sign_in_contexts,
  web_session_revoked_sessions,
} from '@kilocode/db/schema';
import { createTestOrganization } from '@kilocode/web-shared/tests/helpers/organization.helper';
import {
  insertTestUser,
  insertTestUserAndGoogleAuth,
} from '@kilocode/web-shared/tests/helpers/user.helper';
import { and, eq, isNull } from 'drizzle-orm';
import type { Account, NextAuthOptions, Profile } from 'next-auth';
import { encode as encodeNextAuthToken, type JWT } from 'next-auth/jwt';
import jwt from 'jsonwebtoken';
import { hkdfSync } from 'node:crypto';
import { OPENAI_CLIENT_ID } from '@kilocode/web-shared/lib/config.server';
import { getEnvVariable } from '@kilocode/web-shared/lib/dotenvx';
import {
  OPENAI_IDENTITY_SCOPE,
  OPENAI_ISSUER,
  OPENAI_REDIRECT_URI,
  OPENAI_TOKEN_SHARING_SCOPE,
} from '@kilocode/web-shared/lib/auth/openai/config';
import { hosted_domain_specials } from '@kilocode/web-shared/lib/auth/constants';
import { useFakeByokKms } from '@kilocode/web-shared/tests/helpers/byok-kms.helper';
import { getOpenAiChatGptConnection } from '@kilocode/web-shared/lib/ai-gateway/openai-chatgpt/store';
import { hashWebSessionId } from '@kilocode/web-shared/lib/admin/step-up-store';
import { authAuditEmailHash } from '@/lib/auth/auth-audit';
import { installServerSecretRead } from '@kilocode/web-shared/lib/server-secret';
import {
  recordAcceptedUtsAccountImport,
  utsAuthMethodReceipt,
} from '@/lib/auth/uts-account-import';

let authOptions: NextAuthOptions;
beforeAll(async () => {
  authOptions = await readAuthOptions();
});

/**
 * This test verifies the LinkedIn profile name parsing logic
 * to prevent the production error: TypeError: e.default[b] is not a function
 * https://kilo-code.sentry.io/issues/7080760666
 */
describe('parseLinkedInProfileName', () => {
  test('should use profile.name when available', () => {
    const result = parseLinkedInProfileName({ name: 'John Doe' });
    expect(result).toBe('John Doe');
    expect(typeof result).toBe('string');
  });

  test('should combine given_name and family_name when both present', () => {
    const result = parseLinkedInProfileName({
      given_name: 'John',
      family_name: 'Doe',
    });
    expect(result).toBe('John Doe');
    expect(typeof result).toBe('string');
  });

  test('should use given_name only when family_name is missing', () => {
    const result = parseLinkedInProfileName({ given_name: 'John' });
    expect(result).toBe('John');
    expect(typeof result).toBe('string');
  });

  test('should use family_name only when given_name is missing', () => {
    const result = parseLinkedInProfileName({ family_name: 'Doe' });
    expect(result).toBe('Doe');
    expect(typeof result).toBe('string');
  });

  test('should return default when no name fields present', () => {
    const result = parseLinkedInProfileName({});
    expect(result).toBe('LinkedIn User');
    expect(typeof result).toBe('string');
  });

  test('CRITICAL: should always return a string, never a boolean', () => {
    // This was the bug - the old code could return a boolean
    const testCases = [
      { name: 'John Doe' },
      { given_name: 'John', family_name: 'Doe' },
      { given_name: 'John' },
      { family_name: 'Doe' },
      {},
    ];

    testCases.forEach(profile => {
      const result = parseLinkedInProfileName(profile);
      expect(typeof result).toBe('string');
      expect(result).not.toBe(true);
      expect(result).not.toBe(false);
    });
  });
});

describe('Discord OAuth provider', () => {
  test('configures the issuer for Discord authorization responses', async () => {
    const options = await readAuthOptions('discord');
    expect(options.providers).toHaveLength(1);
    expect(options.providers[0]).toMatchObject({
      id: 'discord',
      authorization: 'https://discord.com/api/oauth2/authorize?scope=identify+email',
      token: 'https://discord.com/api/oauth2/token',
      userinfo: 'https://discord.com/api/users/@me',
      options: { issuer: 'https://discord.com' },
    });
  });

  test('switches client id and secret together from a JSON secret pair', async () => {
    const priorRead = globalThis.__kilocodeServerSecretRead;
    try {
      installServerSecretRead(async (name, env) =>
        name === 'DISCORD_OAUTH_CLIENT_SECRET'
          ? '{"clientId":"1576007028156006440","clientSecret":"sec"}'
          : env
      );
      const options = await readAuthOptions('discord');
      expect(options.providers[0]).toMatchObject({
        options: { clientId: '1576007028156006440', clientSecret: 'sec' },
      });

      installServerSecretRead(async (name, env) =>
        name === 'DISCORD_OAUTH_CLIENT_SECRET' ? '{"clientSecret":"sec"}' : env
      );
      await expect(readAuthOptions('discord')).rejects.toThrow(
        'DISCORD_OAUTH_CLIENT_SECRET JSON must hold a clientId and clientSecret'
      );
    } finally {
      globalThis.__kilocodeServerSecretRead = priorRead;
    }
  });

  test('proves the client that built the provider even when the secret rotates mid-callback', async () => {
    const priorRead = globalThis.__kilocodeServerSecretRead;
    const priorEnv = process.env;
    let discordSecret = '{"clientId":"1576007028156006440","clientSecret":"sec"}';
    const secretReads: string[] = [];
    try {
      installServerSecretRead(async (name, env) => {
        secretReads.push(name);
        return name === 'DISCORD_OAUTH_CLIENT_SECRET' ? discordSecret : env;
      });
      const options = await readAuthOptions('discord');
      discordSecret = '{"clientId":"rotated-client","clientSecret":"rotated-secret"}';
      secretReads.length = 0;
      process.env = {
        ...priorEnv,
        VERCEL_ENV: 'development',
        VERCEL_TARGET_ENV: 'development',
        VERCEL: undefined,
        UTS_BROWSER_SESSIONS: 'on',
      };

      const subject = `discord-${crypto.randomUUID()}`;
      const email = `${subject}@example.com`;
      const user = await insertTestUser({ google_user_email: email });
      await db.insert(user_auth_provider).values({
        kilo_user_id: user.id,
        provider: 'discord',
        provider_account_id: subject,
        email,
        avatar_url: '',
        hosted_domain: hosted_domain_specials.discord,
      });
      const account: Account = { provider: 'discord', providerAccountId: subject, type: 'oauth' };
      jest
        .mocked(utsAuthMethodReceipt)
        .mockReturnValueOnce(Promise.resolve({ observedAt: new Date().toISOString() }));
      jest.mocked(recordAcceptedUtsAccountImport).mockResolvedValueOnce(undefined);

      await options.callbacks!.jwt!({
        token: {},
        account,
        user: { id: user.id, email, name: 'Discord User' },
        profile: { id: subject, email, verified: true } as Profile,
        trigger: 'signIn',
        isNewUser: false,
        session: undefined,
      });

      const readObservation = jest.mocked(recordAcceptedUtsAccountImport).mock.calls.at(-1)?.[2];
      if (typeof readObservation !== 'function') throw new Error('Missing observation reader');
      await expect(readObservation()).resolves.toMatchObject({
        provider: 'discord',
        subject,
        issuer: 'https://discord.com',
        clientId: '1576007028156006440',
      });
      expect(secretReads).not.toContain('DISCORD_OAUTH_CLIENT_SECRET');
    } finally {
      process.env = priorEnv;
      globalThis.__kilocodeServerSecretRead = priorRead;
    }
  });
});

describe('Anaconda OAuth provider', () => {
  test('maps a valid profile and uses sub as the stable account id', () => {
    expect(
      parseAnacondaProfile({
        sub: 'anaconda-user-123',
        iss: 'https://auth.anaconda.com/api/auth',
        aud: 'kilo-client-id',
        email: 'user@example.com',
        email_verified: true,
        given_name: 'Anaconda',
        family_name: 'User',
        picture: 'https://example.com/avatar.png',
      })
    ).toEqual({
      id: 'anaconda-user-123',
      email: 'user@example.com',
      name: 'Anaconda User',
      image: 'https://example.com/avatar.png',
    });
  });

  test('uses the email local part when the profile omits a name', () => {
    expect(
      parseAnacondaProfile({
        sub: 'anaconda-user-123',
        email: 'local-part@example.com',
        email_verified: true,
      })
    ).toMatchObject({ name: 'local-part' });
  });

  test.each([
    [{ email: 'user@example.com', email_verified: true }, 'missing subject'],
    [{ sub: 'anaconda-user-123', email_verified: true }, 'missing email'],
    [{ sub: '', email: 'user@example.com', email_verified: true }, 'empty subject'],
    [{ sub: 'anaconda-user-123', email: 'not-an-email', email_verified: true }, 'invalid email'],
  ])('rejects a profile with %s (%s)', (profile, _reason) => {
    expect(() => parseAnacondaProfile(profile)).toThrow();
  });

  test.each([
    ['missing', { sub: 'anaconda-user-123', email: 'user@example.com' }],
    ['false', { sub: 'anaconda-user-123', email: 'user@example.com', email_verified: false }],
  ])('rejects an email_verified claim that is %s', (_claimState, profile) => {
    expect(() => parseAnacondaProfile(profile)).toThrow();
  });

  test('registers discovery, ID tokens, OIDC checks, and client secret POST authentication', async () => {
    const options = await readAuthOptions('anaconda');
    expect(options.providers).toHaveLength(1);
    expect(options.providers[0]).toMatchObject({
      id: 'anaconda',
      issuer: 'https://auth.anaconda.com/api/auth',
      wellKnown: 'https://anaconda.com/.well-known/openid-configuration',
      authorization: { params: { scope: 'openid profile email' } },
      idToken: true,
      checks: ['pkce', 'state', 'nonce'],
      client: { token_endpoint_auth_method: 'client_secret_post' },
    });
  });
});

describe('OpenAI (ChatGPT) OAuth provider', () => {
  test('maps verified claims and uses sub as the stable account id', () => {
    expect(
      parseOpenAiProfile({
        sub: 'openai-user-123',
        email: 'user@example.com',
        name: 'ChatGPT User',
        picture: 'https://example.com/avatar.png',
        email_verified: true,
      })
    ).toEqual({
      id: 'openai-user-123',
      email: 'user@example.com',
      name: 'ChatGPT User',
      image: 'https://example.com/avatar.png',
    });
  });

  test('uses the email local part and null image when the profile omits them', () => {
    expect(parseOpenAiProfile({ sub: 'openai-user-123', email: 'local-part@example.com' })).toEqual(
      {
        id: 'openai-user-123',
        email: 'local-part@example.com',
        name: 'local-part',
        image: null,
      }
    );
  });

  test.each([
    [{ email: 'user@example.com' }, 'missing subject'],
    [{ sub: '', email: 'user@example.com' }, 'empty subject'],
    [{ sub: 'openai-user-123' }, 'missing email'],
    [{ sub: 'openai-user-123', email: 'not-an-email' }, 'invalid email'],
  ])('rejects a profile with %s (%s)', (profile, _reason) => {
    expect(() => parseOpenAiProfile(profile)).toThrow();
  });

  test('registers the registered callback path, ID tokens, OIDC checks and confidential-client auth', async () => {
    const options = await readAuthOptions('openai');
    expect(options.providers).toHaveLength(1);
    const provider = options.providers[0] as unknown as
      | {
          id: string;
          name: string;
          type: string;
          issuer: string;
          idToken: boolean;
          checks: string[];
          client: { token_endpoint_auth_method: string; redirect_uris?: string[] };
          clientId: string;
          callbackUrl: string;
          token: { request?: unknown };
        }
      | undefined;

    expect(provider).toMatchObject({
      id: 'openai',
      name: 'ChatGPT',
      type: 'oauth',
      issuer: 'https://auth.openai.com',
      idToken: true,
      client: { token_endpoint_auth_method: 'client_secret_basic' },
      clientId: OPENAI_CLIENT_ID,
    });
    expect(provider?.checks).toEqual(expect.arrayContaining(['pkce', 'state', 'nonce']));
    expect(provider?.callbackUrl.endsWith('/auth/openai/callback')).toBe(true);
    // NextAuth rewrites `callbackUrl` to /api/auth/callback/openai, so the
    // registered redirect URI is declared on the client metadata and repeated
    // in the token exchange.
    expect(provider?.client.redirect_uris).toEqual([OPENAI_REDIRECT_URI]);
    expect(provider?.token.request).toBeInstanceOf(Function);
  });

  test('reads the legacy client secret lazily without changing its bytes', async () => {
    async function currentSecret() {
      const options = await readAuthOptions('openai');
      const provider = options.providers.find(p => p.id === 'openai');
      if (provider?.type !== 'oauth') throw new Error('Expected an OpenAI OAuth provider');
      return provider.clientSecret;
    }
    const secret = '  synthetic+client%:/=  ';
    const env = jest.replaceProperty(process, 'env', {
      ...process.env,
      OPENAI_CLIENT_SECRET: secret,
    });
    try {
      await expect(currentSecret()).resolves.toBe(secret);
      delete process.env.OPENAI_CLIENT_SECRET;
      await expect(currentSecret()).resolves.toBe('');
    } finally {
      env.restore();
    }
  });
});

describe('sessionAuthOptions', () => {
  test('reads a session with the same configuration as authOptions', async () => {
    expect(authOptions.secret).toBe((await userServer.readSessionAuthOptions()).secret);
    expect(authOptions.providers).toEqual([]);
    // Sign-in adds one step to `error`: it records an OAuth callback refusal.
    expect(authOptions.logger).toEqual({
      ...sessionAuthOptions.logger,
      error: expect.any(Function),
    });
    expect(authOptions.pages).toBe(sessionAuthOptions.pages);
    expect(authOptions.debug).toBe(sessionAuthOptions.debug);
    // Server reads keep the per-session claim; the browser-facing session
    // callback wraps it and removes that claim.
    expect(authOptions.callbacks?.session).not.toBe(sessionAuthOptions.callbacks.session);

    // A session read runs the jwt callback without a trigger.
    const token = { kiloUserId: 'user-id', version: 3 } as JWT;
    await expect(authOptions.callbacks?.jwt?.({ token } as never)).resolves.toBe(token);
    await expect(sessionAuthOptions.callbacks.jwt({ token } as never)).resolves.toBe(token);
  });

  test('a revoked webSessionId cannot be renewed by the legacy jwt session read', async () => {
    const user = await insertTestUser();
    const webSessionId = `revoked-legacy-${crypto.randomUUID()}`;
    try {
      const liveToken = { kiloUserId: user.id, version: 3, webSessionId } as JWT;
      await expect(authOptions.callbacks?.jwt?.({ token: liveToken } as never)).resolves.toBe(
        liveToken
      );

      await revokeWebSessionById(
        user.id,
        webSessionId,
        new Date(Date.now() + 30 * 24 * 60 * 60 * 1000)
      );

      // No trigger is the rolling-renewal read: it must throw so NextAuth
      // clears the cookie instead of re-signing the revoked id with a fresh
      // exp that would outlive the revocation row.
      await expect(
        authOptions.callbacks?.jwt?.({
          token: { kiloUserId: user.id, version: 3, webSessionId },
        } as never)
      ).rejects.toThrow('Web session revoked');

      // A session update (`POST /api/auth/session`) is also a rolling
      // renewal: it must not resurrect the revoked id either.
      await expect(
        authOptions.callbacks?.jwt?.({
          token: { kiloUserId: user.id, version: 3, webSessionId },
          trigger: 'update',
        } as never)
      ).rejects.toThrow('Web session revoked');
    } finally {
      await db
        .delete(web_session_revoked_sessions)
        .where(eq(web_session_revoked_sessions.kilo_user_id, user.id));
    }
  });

  test('server reads expose webSessionId and the browser response strips it', async () => {
    const token = {
      kiloUserId: 'user-id',
      version: 3,
      webSessionId: 'per-session-id',
    } as JWT;
    const session = {
      user: { id: 'user-id', email: 'user@example.com' },
      expires: new Date(Date.now() + 60_000).toISOString(),
    } as never;

    const serverSession = await sessionAuthOptions.callbacks.session({ session, token } as never);
    expect(serverSession.webSessionId).toBe('per-session-id');

    const browserSession = await authOptions.callbacks!.session!({ session, token } as never);
    expect(browserSession).not.toHaveProperty('webSessionId');
    expect(browserSession).not.toHaveProperty('webSessionPepper');
  });

  test('reads the OpenAI environment fallback without changing its bytes', async () => {
    const previous = process.env.OPENAI_CLIENT_SECRET;
    const legacy = '  legacy+openai=fixture  ';
    process.env.OPENAI_CLIENT_SECRET = legacy;
    try {
      const options = await readAuthOptions('openai');
      expect(options.providers.find(provider => provider.id === 'openai')).toMatchObject({
        clientSecret: legacy,
      });
    } finally {
      if (previous === undefined) delete process.env.OPENAI_CLIENT_SECRET;
      else process.env.OPENAI_CLIENT_SECRET = previous;
    }
  });

  test('decodes a browser session with the selected NextAuth signer', async () => {
    const priorRead = globalThis.__kilocodeServerSecretRead;
    const selected = 'selected-session-fixture';
    try {
      installServerSecretRead(async (name, env) => (name === 'NEXTAUTH_SECRET' ? selected : env));

      const signIn = await readAuthOptions();
      if (!signIn.secret) throw new Error('Expected a session signer');
      const token = await encodeNextAuthToken({
        token: { sub: 'fixture-user' },
        secret: signIn.secret,
      });
      const session = await userServer.readSessionAuthOptions();
      await expect(session.jwt.decode({ token, secret: session.secret })).resolves.toMatchObject({
        sub: 'fixture-user',
      });
      expect(session.secret).toBe(selected);
    } finally {
      globalThis.__kilocodeServerSecretRead = priorRead;
    }
  });

  test('uses selected session and provider credentials without falling back on a failed read', async () => {
    const priorRead = globalThis.__kilocodeServerSecretRead;
    const missing = new Error('Selected provider credential is missing');
    try {
      installServerSecretRead(async (name, env) => {
        if (name === 'NEXTAUTH_SECRET') return 'selected-session-secret';
        if (name === 'OPENAI_CLIENT_SECRET') return 'selected-openai-secret';
        return env;
      });
      const options = await readAuthOptions('openai');
      expect(options.secret).toBe('selected-session-secret');
      expect(options.providers.find(provider => provider.id === 'openai')).toMatchObject({
        clientSecret: 'selected-openai-secret',
      });

      installServerSecretRead(async (name, env) => {
        if (name === 'DISCORD_OAUTH_CLIENT_SECRET') throw missing;
        return env;
      });
      await expect(readAuthOptions('discord')).rejects.toBe(missing);
    } finally {
      globalThis.__kilocodeServerSecretRead = priorRead;
    }
  });
});

describe('OpenAI (ChatGPT) sign-in connection persistence', () => {
  const jwtCallback: NonNullable<NonNullable<NextAuthOptions['callbacks']>['jwt']> = params =>
    authOptions.callbacks!.jwt!(params);
  const kms = useFakeByokKms();
  const priorEnv = process.env;

  // The sign-in is the legacy combined OAuth flow, which a serving deployment replaces with the
  // scoped ChatGPT browser handoff.
  beforeEach(() => {
    process.env = { ...priorEnv, VERCEL_TARGET_ENV: 'preview' };
  });

  afterEach(() => {
    process.env = priorEnv;
  });

  async function seedOpenAiUser(sub: string) {
    const email = `openai-${crypto.randomUUID()}@example.com`;
    const user = await insertTestUser({
      google_user_email: email,
      google_user_name: 'ChatGPT User',
    });
    await db.insert(user_auth_provider).values({
      kilo_user_id: user.id,
      provider: 'openai',
      provider_account_id: `${OPENAI_ISSUER}#${sub}`,
      email,
      avatar_url: '',
      hosted_domain: hosted_domain_specials.openai,
    });
    return { user, email };
  }

  function openAiSignInArgs(
    userId: string,
    email: string,
    sub: string,
    accountOverrides: Partial<Account> = {}
  ) {
    return {
      token: {} as JWT,
      account: {
        provider: 'openai',
        type: 'oauth' as const,
        providerAccountId: `openai-account-${sub}`,
        access_token: 'signin-access-token',
        refresh_token: 'signin-refresh-token',
        expires_at: Math.floor(Date.now() / 1000) + 3600,
        scope: OPENAI_TOKEN_SHARING_SCOPE,
        token_type: 'Bearer',
        ...accountOverrides,
      },
      user: { id: userId, email, name: 'ChatGPT User', image: null },
      profile: { sub, email, name: 'ChatGPT User' } as Profile,
      trigger: 'signIn' as const,
    };
  }

  test('persists the delegated connection for the resolved user', async () => {
    const sub = `subject-${crypto.randomUUID()}`;
    const { user, email } = await seedOpenAiUser(sub);

    const token = await jwtCallback!(openAiSignInArgs(user.id, email, sub));

    expect(token.kiloUserId).toBe(user.id);
    await expect(
      getOpenAiChatGptConnection({ kiloUserId: user.id, organizationId: null })
    ).resolves.toMatchObject({
      access_token: 'signin-access-token',
      refresh_token: 'signin-refresh-token',
      issuer: OPENAI_ISSUER,
      client_id: OPENAI_CLIENT_ID,
      subject: sub,
      email,
      status: 'connected',
    });

    const [row] = await db
      .select()
      .from(openai_chatgpt_connections)
      .where(
        and(
          eq(openai_chatgpt_connections.kilo_user_id, user.id),
          isNull(openai_chatgpt_connections.organization_id)
        )
      );
    expect(row?.is_enabled).toBe(true);
  });

  test('an ordinary sign-in writes only the personal row even when the profile carries an organization id', async () => {
    const sub = `subject-${crypto.randomUUID()}`;
    const { user, email } = await seedOpenAiUser(sub);
    const organization = await createTestOrganization(
      `ChatGPT BYOK ${crypto.randomUUID()}`,
      user.id,
      0
    );

    const args = openAiSignInArgs(user.id, email, sub);
    // Provider profile fields never select an organization row: only a
    // server-derived link-session owner (the signIn callback) may.
    (args.profile as Record<string, unknown>).openAiChatGptOrganizationId = organization.id;

    await jwtCallback!(args);

    await expect(
      getOpenAiChatGptConnection({ kiloUserId: user.id, organizationId: organization.id })
    ).resolves.toBeNull();
    await expect(
      getOpenAiChatGptConnection({ kiloUserId: user.id, organizationId: null })
    ).resolves.toMatchObject({
      access_token: 'signin-access-token',
      refresh_token: 'signin-refresh-token',
      subject: sub,
      status: 'connected',
    });

    await db.delete(organizations).where(eq(organizations.id, organization.id));
  });

  test('does not store a connection for an identity-only sign-in', async () => {
    const sub = `subject-${crypto.randomUUID()}`;
    const { user, email } = await seedOpenAiUser(sub);

    await jwtCallback!(
      openAiSignInArgs(user.id, email, sub, {
        scope: OPENAI_IDENTITY_SCOPE,
        refresh_token: undefined,
      })
    );

    await expect(
      getOpenAiChatGptConnection({ kiloUserId: user.id, organizationId: null })
    ).resolves.toBeNull();
  });

  test('does not overwrite a working connection with an identity-only sign-in', async () => {
    const sub = `subject-${crypto.randomUUID()}`;
    const { user, email } = await seedOpenAiUser(sub);
    await jwtCallback!(openAiSignInArgs(user.id, email, sub));

    await jwtCallback!(
      openAiSignInArgs(user.id, email, sub, {
        scope: OPENAI_IDENTITY_SCOPE,
        refresh_token: undefined,
        access_token: 'identity-only-access-token',
        expires_at: Math.floor(Date.now() / 1000) + 60,
      })
    );

    await expect(
      getOpenAiChatGptConnection({ kiloUserId: user.id, organizationId: null })
    ).resolves.toMatchObject({
      access_token: 'signin-access-token',
      refresh_token: 'signin-refresh-token',
    });
  });

  test('stores the delegated connection when a grant omits the scope but returns a refresh token', async () => {
    const sub = `subject-${crypto.randomUUID()}`;
    const { user, email } = await seedOpenAiUser(sub);

    // RFC 6749 §5.1 lets the token response omit `scope` when it equals the
    // requested scope; the refresh token is then the delegated grant's marker.
    await jwtCallback!(openAiSignInArgs(user.id, email, sub, { scope: undefined }));

    await expect(
      getOpenAiChatGptConnection({ kiloUserId: user.id, organizationId: null })
    ).resolves.toMatchObject({
      access_token: 'signin-access-token',
      refresh_token: 'signin-refresh-token',
    });
  });

  test('seals the delegated connection for the signing-in user into the envelope', async () => {
    const sub = `subject-${crypto.randomUUID()}`;
    const { user, email } = await seedOpenAiUser(sub);

    await jwtCallback!(openAiSignInArgs(user.id, email, sub));

    const [row] = await db
      .select()
      .from(openai_chatgpt_connections)
      .where(
        and(
          eq(openai_chatgpt_connections.kilo_user_id, user.id),
          isNull(openai_chatgpt_connections.organization_id)
        )
      );
    expect(row?.encrypted_connection_envelope).not.toBeNull();
    expect(JSON.stringify(row?.encrypted_connection_envelope)).not.toContain('signin-access-token');
    expect(JSON.stringify(row?.encrypted_connection_envelope)).not.toContain(
      'signin-refresh-token'
    );
    expect(kms.requests.find(request => request.path === '/data-key')?.body).toMatchObject({
      owner_type: 'user',
      owner_id: user.id,
      provider_id: 'openai-chatgpt-oauth:personal',
      actor_user_id: user.id,
      key_id: row?.encrypted_connection_envelope?.key_id,
    });
  });

  test('does not fail the sign-in when the KMS service cannot create a data key', async () => {
    const sub = `subject-${crypto.randomUUID()}`;
    const { user, email } = await seedOpenAiUser(sub);
    kms.fail('/data-key');

    const token = await jwtCallback!(openAiSignInArgs(user.id, email, sub));

    expect(token.kiloUserId).toBe(user.id);
    const rows = await db
      .select()
      .from(openai_chatgpt_connections)
      .where(eq(openai_chatgpt_connections.kilo_user_id, user.id));
    expect(rows).toHaveLength(0);
  });

  test('does not fail the sign-in when storing the connection fails', async () => {
    const sub = `subject-${crypto.randomUUID()}`;
    const { user, email } = await seedOpenAiUser(sub);
    const originalInsert = (db.insert as unknown as (table: unknown) => unknown).bind(db);
    const insertSpy = jest.spyOn(db, 'insert').mockImplementation(((table: unknown) => {
      if (table === openai_chatgpt_connections) throw new Error('simulated storage failure');
      return originalInsert(table);
    }) as unknown as typeof db.insert);

    try {
      const token = await jwtCallback!(openAiSignInArgs(user.id, email, sub));
      expect(token.kiloUserId).toBe(user.id);
    } finally {
      insertSpy.mockRestore();
    }

    const rows = await db
      .select()
      .from(openai_chatgpt_connections)
      .where(eq(openai_chatgpt_connections.kilo_user_id, user.id));
    expect(rows).toHaveLength(0);
  });
});

describe('profileProvesEmailOwnership', () => {
  test('accepts a boolean true email_verified claim', () => {
    expect(profileProvesEmailOwnership({ email_verified: true })).toBe(true);
  });

  test('accepts the string "true" email_verified claim (Apple)', () => {
    expect(profileProvesEmailOwnership({ email_verified: 'true' })).toBe(true);
  });

  test('rejects a boolean false email_verified claim', () => {
    expect(profileProvesEmailOwnership({ email_verified: false })).toBe(false);
  });

  test('rejects the string "false" email_verified claim', () => {
    expect(profileProvesEmailOwnership({ email_verified: 'false' })).toBe(false);
  });

  test('rejects a profile without the email_verified claim', () => {
    expect(profileProvesEmailOwnership({})).toBe(false);
  });

  test('rejects undefined', () => {
    expect(profileProvesEmailOwnership(undefined)).toBe(false);
  });

  test('accepts a Discord profile with verified true', () => {
    expect(profileProvesEmailOwnership({ verified: true }, 'discord')).toBe(true);
  });

  test('rejects a Discord profile with verified false', () => {
    expect(profileProvesEmailOwnership({ verified: false }, 'discord')).toBe(false);
  });

  test('rejects a Discord profile without the verified flag', () => {
    expect(profileProvesEmailOwnership({ email_verified: true }, 'discord')).toBe(false);
  });

  test('rejects a GitHub profile without the email list proof', () => {
    expect(profileProvesEmailOwnership({ login: 'octocat' }, 'github')).toBe(false);
  });

  test('accepts a Google profile only for a Gmail address or a Workspace account', () => {
    expect(
      profileProvesEmailOwnership({ email_verified: true, email: 'User@Gmail.com' }, 'google')
    ).toBe(true);
    expect(
      profileProvesEmailOwnership(
        { email_verified: true, email: 'user@corp.test', hd: 'corp.test' },
        'google'
      )
    ).toBe(true);
    expect(
      profileProvesEmailOwnership({ email_verified: true, email: 'user@corp.test' }, 'google')
    ).toBe(false);
    expect(
      profileProvesEmailOwnership(
        { email_verified: false, email: 'user@corp.test', hd: 'corp.test' },
        'google'
      )
    ).toBe(false);
  });

  test('keeps the generic claim rule for GitLab', () => {
    expect(profileProvesEmailOwnership({ confirmed_at: '2024-01-01' }, 'gitlab')).toBe(false);
    expect(profileProvesEmailOwnership({ email_verified: true }, 'gitlab')).toBe(true);
  });
});

describe('githubEmailsProveOwnership', () => {
  test('accepts the verified flag for the address the sign-in uses', () => {
    expect(
      githubEmailsProveOwnership(
        [
          { email: 'Other@Example.com', primary: false, verified: false, visibility: 'private' },
          { email: 'Used@Example.com', primary: true, verified: true, visibility: 'public' },
        ],
        'used@example.com'
      )
    ).toBe(true);
  });

  test('rejects an unverified address and a verified different address', () => {
    expect(
      githubEmailsProveOwnership(
        [{ email: 'used@example.com', primary: true, verified: false, visibility: null }],
        'used@example.com'
      )
    ).toBe(false);
    expect(
      githubEmailsProveOwnership(
        [{ email: 'other@example.com', primary: true, verified: true, visibility: null }],
        'used@example.com'
      )
    ).toBe(false);
  });

  test('rejects a malformed payload', () => {
    expect(githubEmailsProveOwnership({ email: 'used@example.com' }, 'used@example.com')).toBe(
      false
    );
    expect(githubEmailsProveOwnership(null, 'used@example.com')).toBe(false);
    expect(githubEmailsProveOwnership([{ email: 'used@example.com' }], 'used@example.com')).toBe(
      false
    );
  });
});

describe('parseSignInRedirectContext', () => {
  test('returns empty context when cookie value is undefined', () => {
    expect(parseSignInRedirectContext(undefined)).toEqual({});
  });

  test('returns empty context when cookie value is empty string', () => {
    expect(parseSignInRedirectContext('')).toEqual({});
  });

  test('returns empty context for malformed URL', () => {
    expect(parseSignInRedirectContext('::::not a url::::')).toEqual({});
  });

  test('extracts callbackPath from /users/after-sign-in destination', () => {
    const cookie = '/users/after-sign-in?callbackPath=%2Fdevice-auth%3Fcode%3Dabc123';
    expect(parseSignInRedirectContext(cookie)).toEqual({
      callbackPath: '/device-auth?code=abc123',
    });
  });

  test('extracts signup=true flag', () => {
    const cookie = '/users/after-sign-in?signup=true';
    expect(parseSignInRedirectContext(cookie)).toEqual({
      signup: true,
    });
  });

  test('extracts both callbackPath and signup together', () => {
    const cookie = '/users/after-sign-in?callbackPath=%2Fdevice-auth%3Fcode%3Dabc123&signup=true';
    expect(parseSignInRedirectContext(cookie)).toEqual({
      callbackPath: '/device-auth?code=abc123',
      signup: true,
    });
  });

  test('rejects callbackPath that fails isValidCallbackPath', () => {
    const cookie = '/users/after-sign-in?callbackPath=https%3A%2F%2Fevil.example.com%2Fphish';
    expect(parseSignInRedirectContext(cookie)).toEqual({});
  });

  test('treats signup values other than "true" as absent', () => {
    const cookie = '/users/after-sign-in?signup=false';
    expect(parseSignInRedirectContext(cookie)).toEqual({});
  });

  test('handles absolute URL cookie value', () => {
    const cookie = 'https://kilo.ai/users/after-sign-in?callbackPath=%2Fdevice-auth%3Fcode%3Dxyz';
    expect(parseSignInRedirectContext(cookie)).toEqual({
      callbackPath: '/device-auth?code=xyz',
    });
  });
});

describe('getInvitationTokenFromCallbackPath', () => {
  test('extracts an invitation token from the WorkOS sign-in callback URL', () => {
    const callbackUrl = getSignInCallbackUrl({ callbackPath: '/users/accept-invite/invite-token' });
    const context = parseSignInRedirectContext(callbackUrl);
    expect(getInvitationTokenFromCallbackPath(context.callbackPath)).toBe('invite-token');
  });

  test('decodes the token and ignores the query and fragment', () => {
    expect(getInvitationTokenFromCallbackPath('/users/accept-invite/invite%2Dtoken?x=1#next')).toBe(
      'invite-token'
    );
  });

  test.each([
    undefined,
    '/users/accept-invite',
    '/users/accept-invite/',
    '/users/accept-invite/token/more',
    '/users/accept-invited/token',
    'https://example.com/users/accept-invite/token',
    '/users/accept-invite/%invalid',
  ])('ignores non-invitation or malformed callback %s', callback => {
    expect(getInvitationTokenFromCallbackPath(callback)).toBeUndefined();
  });
});

describe('preserveSignInRedirectContext', () => {
  test('preserves the invitation when SSO sign-in fails or is enforced', () => {
    for (const url of [
      '/users/sign_in?error=OAUTH_ERROR',
      '/users/sign_in?sso=true&domain=example.com',
    ]) {
      const result = new URL(
        preserveSignInRedirectContext(url, {
          callbackPath: '/users/accept-invite/invite-token',
        }),
        'https://example.com'
      );
      expect(result.searchParams.get('callbackPath')).toBe('/users/accept-invite/invite-token');
    }
  });

  test('does not preserve an unsafe callback', () => {
    expect(
      preserveSignInRedirectContext('/users/sign_in?error=OAUTH_ERROR', {
        callbackPath: 'https://evil.example.com',
      })
    ).toBe('/users/sign_in?error=OAUTH_ERROR');
  });
});

describe('WorkOS sign-in callback', () => {
  const callbackPath = '/users/accept-invite/invite-token';
  const requestHeaders = new Headers({ 'accept-language': 'en-US', 'x-vercel-ip-country': 'US' });
  const signInArgs = {
    user: { id: 'workos-user', email: 'user@example.com', name: 'Test User', image: null },
    account: { provider: 'workos', providerAccountId: 'workos-user', type: 'oauth' as const },
    profile: undefined,
  };

  beforeEach(() => {
    // This suite calls the callbacks directly, without the browser authority the sign-in route
    // establishes; a serving deployment refuses that as SIGN-IN-UNFINISHED.
    process.env.VERCEL_TARGET_ENV = 'preview';
    const callbackUrl = getSignInCallbackUrl({ callbackPath });
    jest.mocked(cookies).mockResolvedValue({
      get: (name: string) => {
        if (name === 'next-auth.callback-url') return { name, value: callbackUrl };
        if (name === 'impact_click_id') return { name, value: 'impact-click' };
        return undefined;
      },
    } as Awaited<ReturnType<typeof cookies>>);
    jest.mocked(headers).mockResolvedValue(requestHeaders as Awaited<ReturnType<typeof headers>>);
    jest.mocked(getAccountLinkingSession).mockResolvedValue(null);
    jest.mocked(processSSOUserLogin).mockResolvedValue(true);
    jest.mocked(userLib.findExistingUserByAuthProvider).mockResolvedValue(null);
    jest.mocked(domainGates.isBlockedTLD).mockResolvedValue(false);
  });

  afterEach(() => {
    delete process.env.VERCEL_TARGET_ENV;
    jest
      .mocked(userLib.findExistingUserByAuthProvider)
      .mockImplementation(
        jest.requireActual<typeof userModule>('@/lib/user').findExistingUserByAuthProvider
      );
    jest.clearAllMocks();
  });

  test('forwards the tracking context and invitation token', async () => {
    await expect(authOptions.callbacks!.signIn!(signInArgs)).resolves.toBe(true);

    expect(processSSOUserLogin).toHaveBeenCalledTimes(1);
    expect(processSSOUserLogin).toHaveBeenCalledWith(
      expect.objectContaining({ provider: 'workos', google_user_email: 'user@example.com' }),
      requestHeaders,
      'impact-click',
      expect.objectContaining({ locale: 'en-US', countryCode: 'US' }),
      'invite-token'
    );
  });

  test('refuses a foreign-tenant WorkOS callback before parking any continuation', async () => {
    // Parked proofs run only where UTS browser sign-ins are served.
    const previousUts = process.env.UTS_BROWSER_SESSIONS;
    const previousTarget = process.env.VERCEL_TARGET_ENV;
    const previousVercel = process.env.VERCEL;
    const previousEnv = process.env.VERCEL_ENV;
    process.env.UTS_BROWSER_SESSIONS = 'on';
    delete process.env.VERCEL_TARGET_ENV;
    delete process.env.VERCEL;
    delete process.env.VERCEL_ENV;
    jest
      .mocked(verifyWorkOsSignInAuthority)
      .mockRejectedValueOnce(new Error('SSO sign-in organization does not match'));
    try {
      const result = await authOptions.callbacks!.signIn!({
        ...signInArgs,
        user: { ...signInArgs.user, email: 'user@foreign.example.com' },
        profile: { organization_id: 'other-tenant-org', connection_id: 'conn-other' },
      } as never);
      expect(typeof result === 'string' && result).toContain('error=OAUTH_ERROR');
      expect(result).not.toContain('/users/sign_in/finish');
    } finally {
      if (previousUts === undefined) delete process.env.UTS_BROWSER_SESSIONS;
      else process.env.UTS_BROWSER_SESSIONS = previousUts;
      if (previousTarget === undefined) delete process.env.VERCEL_TARGET_ENV;
      else process.env.VERCEL_TARGET_ENV = previousTarget;
      if (previousVercel === undefined) delete process.env.VERCEL;
      else process.env.VERCEL = previousVercel;
      if (previousEnv === undefined) delete process.env.VERCEL_ENV;
      else process.env.VERCEL_ENV = previousEnv;
    }
    expect(verifyWorkOsSignInAuthority).toHaveBeenCalledWith(
      expect.objectContaining({
        provider: 'workos',
        organization_id: 'other-tenant-org',
        connection_id: 'conn-other',
      })
    );
    expect(processSSOUserLogin).not.toHaveBeenCalled();
  });

  test('preserves the invitation callback on an SSO error redirect', async () => {
    jest.mocked(processSSOUserLogin).mockResolvedValue('/users/sign_in?error=OAUTH_ERROR');

    const result = await authOptions.callbacks!.signIn!(signInArgs);
    expect(typeof result).toBe('string');
    if (typeof result !== 'string') throw new Error('Expected an SSO error redirect');
    const redirect = new URL(result, 'https://example.com');
    expect(redirect.pathname).toBe('/users/sign_in');
    expect(redirect.searchParams.get('error')).toBe('OAUTH_ERROR');
    expect(redirect.searchParams.get('callbackPath')).toBe(callbackPath);
  });

  test('refuses an SSO link callback instead of signing in again', async () => {
    const owner = await insertTestUser({
      google_user_email: `workos-link-${crypto.randomUUID()}@workos-link.example`,
    });
    jest.mocked(getAccountLinkingSession).mockResolvedValue({
      existingUserId: owner.id,
      targetProvider: 'workos',
      webSessionIdHash: hashWebSessionId('web-session-sso-link'),
      createdAt: Date.now(),
    });
    jest.mocked(userServer.getUserFromSessionForCredentialIssuance).mockResolvedValue({
      user: owner,
      authFailedResponse: null,
      webSessionId: 'web-session-sso-link',
    } as Awaited<ReturnType<typeof userServer.getUserFromSessionForCredentialIssuance>>);

    await expect(authOptions.callbacks!.signIn!(signInArgs)).resolves.toBe(
      '/connected-accounts?error=LINKING-FAILED'
    );
    expect(processSSOUserLogin).not.toHaveBeenCalled();
  });

  test('accepts the first SSO sign-in without reading the account it creates, and leaves its row to the session', async () => {
    const providerAccountId = `workos-${crypto.randomUUID()}`;
    let createdUserId: string | undefined;
    // Account reads fail once the account exists: a read after the SSO login
    // committed could only turn a sign-in that succeeded into an error.
    const readFailure = new Error('account read failed');
    const findUser = jest.spyOn(db.query.kilocode_users, 'findFirst');
    const select = jest.spyOn(db, 'select');
    jest.mocked(processSSOUserLogin).mockImplementation(async () => {
      const created = await insertTestUser({
        google_user_email: `sso-first-${crypto.randomUUID()}@example.com`,
      });
      await db.insert(user_auth_provider).values({
        kilo_user_id: created.id,
        provider: 'workos',
        provider_account_id: providerAccountId,
        email: created.google_user_email,
        avatar_url: '',
        hosted_domain: null,
      });
      createdUserId = created.id;
      findUser.mockRejectedValue(readFailure);
      select.mockImplementation(() => {
        throw readFailure;
      });
      return true;
    });

    try {
      await expect(
        authOptions.callbacks!.signIn!({
          ...signInArgs,
          account: { ...signInArgs.account, providerAccountId },
        })
      ).resolves.toBe(true);
    } finally {
      findUser.mockRestore();
      select.mockRestore();
    }

    expect(createdUserId).toBeDefined();
    expect(
      await db
        .select()
        .from(auth_audit_logs)
        .where(eq(auth_audit_logs.user_id, createdUserId ?? ''))
    ).toEqual([]);
  });
});

describe('Sign-in verification address', () => {
  const turnstileGuid = '0f4d7b9a-2c1e-4a55-9d1b-6a1f6f0c3a10';
  const originalEnv = process.env;

  beforeEach(() => {
    // The test env file labels itself as a Vercel environment; clear the labels
    // so each case picks the platform branch it means to exercise.
    process.env = { ...originalEnv };
    delete process.env.VERCEL;
    delete process.env.VERCEL_ENV;
    process.env.VERCEL_TARGET_ENV = 'preview';
    mockSecurityLog.mockClear();
  });

  afterEach(() => {
    process.env = originalEnv;
    jest.restoreAllMocks();
  });

  async function signInWithTurnstile(
    turnstileIp: string,
    requestHeaders: Headers,
    {
      token,
      domain = 'gmail.com',
      callbackUrlCookie,
    }: { token?: string; domain?: string; callbackUrlCookie?: string } = {}
  ) {
    const user = await insertTestUserAndGoogleAuth({
      google_user_email: `turnstile-${crypto.randomUUID()}@${domain}`,
      google_user_name: 'Turnstile User',
    });
    const now = Math.floor(Date.now() / 1000);
    const verification =
      token ??
      jwt.sign(
        { guid: turnstileGuid, ip: turnstileIp, iat: now, exp: now + 3600 },
        Buffer.from(
          hkdfSync('sha256', getEnvVariable('NEXTAUTH_SECRET'), '', 'kilo:turnstile-jwt:v1', 32)
        ),
        { algorithm: 'HS256', keyid: 'hkdf-v1' }
      );

    jest.mocked(cookies).mockResolvedValue({
      get: (name: string) =>
        name === 'turnstile_jwt'
          ? { name, value: verification }
          : name === 'next-auth.callback-url' && callbackUrlCookie !== undefined
            ? { name, value: callbackUrlCookie }
            : undefined,
      delete: jest.fn(),
    } as unknown as Awaited<ReturnType<typeof cookies>>);
    jest.mocked(headers).mockResolvedValue(requestHeaders as Awaited<ReturnType<typeof headers>>);
    jest.mocked(getAccountLinkingSession).mockResolvedValue(null);
    jest
      .mocked(userLib.findExistingUserByAuthProvider)
      .mockImplementation(
        jest.requireActual<typeof userModule>('@/lib/user').findExistingUserByAuthProvider
      );
    jest.mocked(domainGates.isBlockedTLD).mockResolvedValue(false);

    const profile = {
      sub: `subject-${user.id}`,
      email: user.google_user_email,
      email_verified: true,
      name: user.google_user_name,
    };

    return authOptions.callbacks!.signIn!({
      user: {
        id: user.id,
        email: user.google_user_email,
        name: user.google_user_name,
        image: null,
      },
      account: { provider: 'google', providerAccountId: `google-${user.id}`, type: 'oauth' },
      profile,
    });
  }

  test('accepts a forwarded chain whose client hop is the recorded address', async () => {
    await expect(
      signInWithTurnstile(
        '203.0.113.7',
        new Headers({ 'x-forwarded-for': '203.0.113.7, 10.0.0.1' })
      )
    ).resolves.toBe(true);
  });

  test('accepts a matching client address and logs only provider and outcome', async () => {
    const log = jest.spyOn(console, 'log').mockImplementation(() => {});

    await expect(
      signInWithTurnstile('203.0.113.7', new Headers({ 'x-forwarded-for': '203.0.113.7' }))
    ).resolves.toBe(true);

    expect(
      log.mock.calls.filter(([message]) => message === 'Turnstile verification validated')
    ).toEqual([['Turnstile verification validated', { provider: 'google', outcome: 'validated' }]]);
  });

  test('accepts the platform address when Vercel labels a multi-entry chain', async () => {
    process.env.VERCEL = '1';

    await expect(
      signInWithTurnstile(
        '198.51.100.5',
        new Headers({
          'x-forwarded-for': '198.51.100.5, 10.0.0.1',
          'x-vercel-forwarded-for': '198.51.100.5, 10.0.0.2',
        })
      )
    ).resolves.toBe(true);
  });

  test('refuses an invalid token and omits the verification error details', async () => {
    const result = await signInWithTurnstile('203.0.113.7', new Headers(), {
      token: 'invalid-fixture-token',
    });

    expect(result).toContain('error=INVALID_VERIFICATION');
    expect(mockSecurityLog.mock.calls).toEqual([
      [
        'turnstile-auth',
        undefined,
        'SECURITY: Invalid Turnstile JWT',
        { provider: 'google', outcome: 'invalid_token' },
      ],
    ]);
  });

  test('refuses a client address that differs from the recorded one', async () => {
    const result = await signInWithTurnstile(
      '203.0.113.7',
      new Headers({ 'x-forwarded-for': '198.51.100.5, 10.0.0.1' })
    );

    expect(result).toContain('error=IP_MISMATCH');
    expect(mockSecurityLog.mock.calls).toEqual([
      [
        'turnstile-auth',
        undefined,
        'SECURITY: IP mismatch',
        { provider: 'google', outcome: 'address_mismatch' },
      ],
    ]);
  });

  test('refuses an unlabelled forwarded chain when Vercel labels the sign-in', async () => {
    process.env.VERCEL = '1';

    const result = await signInWithTurnstile(
      '203.0.113.7',
      new Headers({ 'x-forwarded-for': '203.0.113.7, 10.0.0.1' })
    );

    expect(result).toContain('error=IP_MISMATCH');
  });

  test('refuses when the client address cannot be resolved', async () => {
    const result = await signInWithTurnstile(
      '203.0.113.7',
      new Headers({ 'accept-language': 'en-US' })
    );

    expect(result).toContain('error=IP_MISMATCH');
    expect(mockSecurityLog.mock.calls).toEqual([
      [
        'turnstile-auth',
        undefined,
        'SECURITY: IP mismatch',
        { provider: 'google', outcome: 'address_unresolved' },
      ],
    ]);
  });

  test('refuses a blocked email and omits the address and account details', async () => {
    const domain = 'blocked-sign-in.example';
    await db.insert(blacklisted_domains).values({ domain });
    clearEmailBlacklistCache();

    try {
      const result = await signInWithTurnstile('203.0.113.7', new Headers(), { domain });
      expect(result).toContain('error=BLOCKED');
      expect(mockSecurityLog.mock.calls).toEqual([
        [
          'auth',
          'warning',
          'SECURITY: Blocked sign-in email',
          { provider: 'google', outcome: 'blocked_email' },
        ],
      ]);
    } finally {
      await db.delete(blacklisted_domains).where(eq(blacklisted_domains.domain, domain));
      clearEmailBlacklistCache();
    }
  });
});

type PasskeyAuthorizeResult = {
  id: string;
  email: string;
  name: string;
  image: string;
} | null;

type PasskeyProviderConfig = {
  id?: string;
  name?: string;
  credentials?: Record<string, unknown>;
  authorize?: (credentials: { ticket: string } | undefined) => unknown;
};

let passkeyOptions: NextAuthOptions;

/**
 * next-auth v4 keeps a CredentialsProvider's user config under `options` until
 * the request-scoped normalization merges it onto the provider. The raw
 * entry reads `id: 'credentials'`.
 */
function passkeyProviderConfigs(): PasskeyProviderConfig[] {
  return passkeyOptions.providers.map(candidate => ({
    id: candidate.id,
    ...((candidate as { options?: PasskeyProviderConfig }).options ?? {}),
  }));
}

function getPasskeyAuthorize() {
  const config = passkeyProviderConfigs().find(candidate => candidate.id === 'passkey');
  if (!config || typeof config.authorize !== 'function') {
    throw new Error('Passkey credentials provider is not registered');
  }
  return config.authorize as unknown as (
    credentials: { ticket: string } | undefined
  ) => Promise<PasskeyAuthorizeResult>;
}

describe('passkey provider', () => {
  const priorEnv = process.env;

  // The passkey callbacks are exercised directly; a serving deployment hands them to the scoped
  // browser authority, which needs the sign-in route's browser authority.
  beforeEach(() => {
    process.env = { ...priorEnv, VERCEL_TARGET_ENV: 'preview' };
  });

  afterEach(() => {
    process.env = priorEnv;
  });

  beforeAll(async () => {
    passkeyOptions = await readAuthOptions('passkey');
  });

  test('registers a passkey credentials provider that exchanges a ticket', () => {
    expect(passkeyProviderConfigs()).toEqual([
      expect.objectContaining({
        id: 'passkey',
        name: 'Passkey',
        credentials: { ticket: expect.anything() },
      }),
    ]);
  });

  test('a ticket authorizes its owner and a replayed ticket mints no session', async () => {
    const authorize = getPasskeyAuthorize();
    const user = await insertTestUser({
      google_user_name: 'Passkey Owner',
      web_session_pepper: 'passkey-owner-pepper',
    });
    const ticket = await createSignInTicket(user.id);

    await expect(authorize({ ticket })).resolves.toMatchObject({
      id: user.id,
      email: user.google_user_email,
      name: 'Passkey Owner',
      image: user.google_user_image_url,
      webSessionPepperAtConsume: user.web_session_pepper,
    });

    // A ticket is single-use: the atomic redemption consumed the row, so the
    // replay resolves no user and NextAuth mints no session for it.
    await expect(authorize({ ticket })).resolves.toBeNull();
    await expect(authorize({ ticket: 'not-a-ticket' })).resolves.toBeNull();
    await expect(authorize(undefined)).resolves.toBeNull();

    // No `user_auth_provider` row is written for a passkey.
    const providerRows = await db
      .select({ provider: user_auth_provider.provider })
      .from(user_auth_provider)
      .where(eq(user_auth_provider.kilo_user_id, user.id));
    expect(providerRows).toEqual([]);
  });

  test('an expired ticket is refused', async () => {
    const authorize = getPasskeyAuthorize();
    const user = await insertTestUser();
    const ticket = await createSignInTicket(user.id);
    await db
      .update(passkey_sign_in_tickets)
      .set({ expires_at: new Date(Date.now() - 60_000).toISOString() })
      .where(eq(passkey_sign_in_tickets.kilo_user_id, user.id));

    await expect(authorize({ ticket })).resolves.toBeNull();
  });

  test('the jwt callback refuses a ticket consumed before a recovery rotated the pepper', async () => {
    const user = await insertTestUser({
      google_user_name: 'Recovery Race User',
      web_session_pepper: 'pre-recovery-pepper',
    });
    const ticket = await createSignInTicket(user.id);
    const authorized = await getPasskeyAuthorize()({ ticket });
    if (!authorized) throw new Error('ticket did not authorize');

    // Account recovery lands between ticket consumption and JWT issuance.
    await db
      .update(kilocode_users)
      .set({ web_session_pepper: 'post-recovery-pepper' })
      .where(eq(kilocode_users.id, user.id));

    await expect(
      authOptions.callbacks!.jwt!({
        token: {},
        account: { provider: 'passkey', providerAccountId: user.id, type: 'credentials' },
        user: authorized,
        trigger: 'signIn',
        profile: undefined,
        isNewUser: false,
        session: undefined,
      } as never)
    ).rejects.toThrow('Sign-in superseded by account recovery');
  });

  test('the jwt callback refuses a passkey ticket when recovery rotates the pepper between consumption and user lookup', async () => {
    const user = await insertTestUser({
      google_user_name: 'Interleaved Recovery Race User',
      web_session_pepper: 'pre-recovery-pepper',
    });
    const ticket = await createSignInTicket(user.id);
    const actualFindUserById = jest.requireActual<typeof findUserByIdModule>(
      '@kilocode/web-shared/lib/user/find-user-by-id'
    ).findUserById;

    // Rotate web_session_pepper in the exact window after consumeSignInTicket
    // commits and before authorize calls findUserById.
    jest.mocked(findUserById).mockImplementationOnce(async (id, fromDb) => {
      await db
        .update(kilocode_users)
        .set({ web_session_pepper: 'post-recovery-pepper' })
        .where(eq(kilocode_users.id, user.id));
      return actualFindUserById(id, fromDb);
    });

    const authorized = await getPasskeyAuthorize()({ ticket });
    if (!authorized) throw new Error('ticket did not authorize');
    expect(authorized).toMatchObject({
      webSessionPepperAtConsume: 'pre-recovery-pepper',
    });

    await expect(
      authOptions.callbacks!.jwt!({
        token: {},
        account: { provider: 'passkey', providerAccountId: user.id, type: 'credentials' },
        user: authorized,
        trigger: 'signIn',
        profile: undefined,
        isNewUser: false,
        session: undefined,
      } as never)
    ).rejects.toThrow('Sign-in superseded by account recovery');
  });

  test('the jwt callback refuses a passkey ticket when recovery rotates a null pepper between consumption and user lookup', async () => {
    const user = await insertTestUser({
      google_user_name: 'Null Pepper Recovery Race User',
      web_session_pepper: null,
    });
    const ticket = await createSignInTicket(user.id);
    const actualFindUserById = jest.requireActual<typeof findUserByIdModule>(
      '@kilocode/web-shared/lib/user/find-user-by-id'
    ).findUserById;

    jest.mocked(findUserById).mockImplementationOnce(async (id, fromDb) => {
      await db
        .update(kilocode_users)
        .set({ web_session_pepper: 'post-recovery-pepper' })
        .where(eq(kilocode_users.id, user.id));
      return actualFindUserById(id, fromDb);
    });

    const authorized = await getPasskeyAuthorize()({ ticket });
    if (!authorized) throw new Error('ticket did not authorize');

    await expect(
      authOptions.callbacks!.jwt!({
        token: {},
        account: { provider: 'passkey', providerAccountId: user.id, type: 'credentials' },
        user: authorized,
        trigger: 'signIn',
        profile: undefined,
        isNewUser: false,
        session: undefined,
      } as never)
    ).rejects.toThrow('Sign-in superseded by account recovery');
  });

  test('the jwt callback resolves a passkey by user id and sets the session claims', async () => {
    const user = await insertTestUser({
      google_user_name: 'Passkey Jwt User',
      web_session_pepper: 'passkey-web-session-pepper',
    });
    const jwtCallback = authOptions.callbacks!.jwt!;

    const token = await jwtCallback({
      token: {},
      account: { provider: 'passkey', providerAccountId: user.id, type: 'credentials' },
      user: { id: user.id, email: user.google_user_email },
      trigger: 'signIn',
      profile: undefined,
      isNewUser: false,
      session: undefined,
    } as never);

    expect(token.kiloUserId).toBe(user.id);
    expect(token.authProvider).toBe('passkey');
    expect(token.webSessionPepper).toBe('passkey-web-session-pepper');
    // 32 random bytes, base64url, minted only on the sign-in trigger.
    expect(token.webSessionId).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });

  describe('email credentials provider pepper stamping', () => {
    async function getEmailAuthorize() {
      const emailOptions = await readAuthOptions('email');
      const configs = emailOptions.providers.map(candidate => ({
        id: candidate.id,
        ...((candidate as { options?: { id?: string; authorize?: unknown } }).options ?? {}),
      }));
      const config = configs.find(candidate => candidate.id === 'email');
      if (!config || typeof config.authorize !== 'function') {
        throw new Error('Email credentials provider is not registered');
      }
      return config.authorize as (
        credentials: { token: string } | undefined
      ) => Promise<Record<string, unknown> | null>;
    }

    test('stamps null explicitly when an existing account row was locked with a null pepper', async () => {
      const authorize = await getEmailAuthorize();
      const user = await insertTestUser({
        google_user_name: 'Null Pepper Magic User',
        web_session_pepper: null,
      });
      await db.insert(user_auth_provider).values({
        kilo_user_id: user.id,
        provider: 'email',
        provider_account_id: user.google_user_email,
        email: user.google_user_email,
        avatar_url: '',
      });
      const { plaintext_token } = await createMagicLinkToken(user.google_user_email);

      const authorized = await authorize({ token: plaintext_token });
      expect(authorized).not.toBeNull();
      expect(Object.prototype.hasOwnProperty.call(authorized, 'webSessionPepperAtConsume')).toBe(
        true
      );
      expect(authorized?.webSessionPepperAtConsume).toBeNull();

      // Account recovery rotates null -> rotated pepper before JWT issuance.
      await db
        .update(kilocode_users)
        .set({ web_session_pepper: 'post-recovery-pepper' })
        .where(eq(kilocode_users.id, user.id));

      await expect(
        authOptions.callbacks!.jwt!({
          token: {},
          account: {
            provider: 'email',
            providerAccountId: user.google_user_email,
            type: 'credentials',
          },
          user: authorized,
          trigger: 'signIn',
          profile: undefined,
          isNewUser: false,
          session: undefined,
        } as never)
      ).rejects.toThrow('Sign-in superseded by account recovery');
    });

    test('leaves webSessionPepperAtConsume unstamped for a first sign-up with no existing account row', async () => {
      const authorize = await getEmailAuthorize();
      const email = `first-signup-${crypto.randomUUID()}@gmail.com`;
      const { plaintext_token } = await createMagicLinkToken(email);

      const authorized = await authorize({ token: plaintext_token });
      expect(authorized).not.toBeNull();
      expect(Object.prototype.hasOwnProperty.call(authorized, 'webSessionPepperAtConsume')).toBe(
        false
      );
    });
  });

  describe('parseWorkOsProfile', () => {
    test('IdP raw attributes cannot supply the organization or connection ids', () => {
      const profile = parseWorkOsProfile({
        id: 'user-1',
        email: 'victim@example.com',
        raw_attributes: {
          organization_id: 'org_evil',
          connection_id: 'conn_evil',
        },
      });
      expect(profile.organization_id).toBeNull();
      expect(profile.connection_id).toBeNull();
    });

    test('top-level WorkOS exchange fields supply the organization and connection ids', () => {
      const profile = parseWorkOsProfile({
        id: 'user-1',
        email: 'user@example.com',
        organization_id: 'org_1',
        connection_id: 'conn_1',
        raw_attributes: { organization_id: 'org_evil', connection_id: 'conn_evil' },
      });
      expect(profile.organization_id).toBe('org_1');
      expect(profile.connection_id).toBe('conn_1');
    });
  });

  async function signInRows(userId: string) {
    return db
      .select()
      .from(auth_audit_logs)
      .where(and(eq(auth_audit_logs.user_id, userId), eq(auth_audit_logs.action, 'auth.sign_in')));
  }

  test('a sign-in writes its one success row when the jwt callback issues the session', async () => {
    const user = await insertTestUser();
    const ticket = await createSignInTicket(user.id);

    await expect(getPasskeyAuthorize()({ ticket })).resolves.toMatchObject({ id: user.id });
    expect(await signInRows(user.id)).toEqual([]);

    await authOptions.callbacks!.jwt!({
      token: {},
      account: { provider: 'passkey', providerAccountId: user.id, type: 'credentials' },
      user: { id: user.id, email: user.google_user_email },
      trigger: 'signIn',
      profile: undefined,
      isNewUser: false,
      session: undefined,
    } as never);

    expect(await signInRows(user.id)).toEqual([
      expect.objectContaining({
        outcome: 'success',
        method: 'passkey',
        failure_reason: null,
        subject_email_hash: await authAuditEmailHash(user.google_user_email),
      }),
    ]);
  });

  test('a jwt callback that fails after the account resolved writes one failure row and rethrows', async () => {
    // A WorkOS session needs the domain's SSO authority, which this domain lacks.
    const user = await insertTestUser();
    jest.mocked(userLib.findExistingUserByAuthProvider).mockResolvedValueOnce(user);

    await expect(
      authOptions.callbacks!.jwt!({
        token: {},
        account: { provider: 'workos', providerAccountId: `workos-${user.id}`, type: 'oauth' },
        user: { id: user.id, email: user.google_user_email, name: 'SSO User', image: null },
        trigger: 'signIn',
        profile: undefined,
        isNewUser: false,
        session: undefined,
      } as never)
    ).rejects.toThrow('does not have one active SSO authority');

    expect(await signInRows(user.id)).toEqual([
      expect.objectContaining({
        outcome: 'failure',
        method: 'workos',
        failure_reason: 'session_issue_failed',
      }),
    ]);
  });

  test('an authorize that throws after spending the ticket records a failure for its owner', async () => {
    const user = await insertTestUser();
    const ticket = await createSignInTicket(user.id);
    const lookupError = new Error('account read failed');
    const findUser = jest
      .spyOn(db.query.kilocode_users, 'findFirst')
      .mockRejectedValueOnce(lookupError);

    await expect(
      getPasskeyAuthorize()({ ticket }).finally(() => findUser.mockRestore())
    ).rejects.toBe(lookupError);

    expect(await signInRows(user.id)).toEqual([
      expect.objectContaining({
        outcome: 'failure',
        method: 'passkey',
        failure_reason: 'internal_error',
      }),
    ]);
  });
});

describe('new sign-in check on browser sign-in', () => {
  const jwtCallback: NonNullable<NonNullable<NextAuthOptions['callbacks']>['jwt']> = params =>
    authOptions.callbacks!.jwt!(params);
  const mockRecordSignInContext = jest.mocked(recordSignInContext);

  beforeEach(() => {
    mockRecordSignInContext.mockClear();
    jest.mocked(scheduleSecurityNotice).mockClear();
  });

  function passkeySignIn(user: { id: string; google_user_email: string }) {
    return {
      token: {},
      account: { provider: 'passkey', providerAccountId: user.id, type: 'credentials' },
      user: { id: user.id, email: user.google_user_email },
      trigger: 'signIn',
      profile: undefined,
      isNewUser: false,
      session: undefined,
    } as never;
  }

  /** Runs the jwt callback as the NextAuth route runs it, inside the device scope. */
  async function signInThroughRoute(user: { id: string; google_user_email: string }) {
    let token: JWT | undefined;
    const request = new NextRequest('https://app.kilo.ai/api/auth/callback/passkey', {
      method: 'POST',
      headers: { 'x-vercel-forwarded-for': '203.0.113.45', 'x-vercel-ip-country': 'DE' },
    });
    const response = await withWebSignInDevice(request, async () => {
      token = await jwtCallback(passkeySignIn(user));
      return new Response(null, { status: 200 });
    });
    return { token, response };
  }

  test('records the browser and network of a sign-in and sets the device cookie', async () => {
    const user = await insertTestUser();

    const { token, response } = await signInThroughRoute(user);

    expect(token?.kiloUserId).toBe(user.id);
    expect(response.headers.get('set-cookie')).toContain('__Host-kilo-device=');
    const contexts = await db
      .select({ kind: user_sign_in_contexts.kind })
      .from(user_sign_in_contexts)
      .where(eq(user_sign_in_contexts.user_id, user.id));
    expect(contexts.map(row => row.kind).sort()).toEqual(['device', 'history', 'network']);
  });

  test('a session read records nothing', async () => {
    const user = await insertTestUser();
    const request = new NextRequest('https://app.kilo.ai/api/auth/session');

    const response = await withWebSignInDevice(request, async () => {
      await jwtCallback({ token: { kiloUserId: user.id } } as never);
      return new Response(null, { status: 200 });
    });

    expect(response.headers.get('set-cookie')).toBeNull();
    expect(mockRecordSignInContext).not.toHaveBeenCalled();
  });

  test('a failed detection does not fail the sign-in', async () => {
    const user = await insertTestUser();
    mockRecordSignInContext.mockRejectedValueOnce(new Error('database unavailable'));

    const { token } = await signInThroughRoute(user);

    expect(token?.kiloUserId).toBe(user.id);
    expect(token?.webSessionId).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(mockRecordSignInContext).toHaveBeenCalledTimes(1);
    expect(scheduleSecurityNotice).not.toHaveBeenCalled();
  });
});

describe('refused sign-in profile mutation isolation', () => {
  const priorEnv = process.env;

  beforeEach(() => {
    process.env = { ...priorEnv, VERCEL_TARGET_ENV: 'preview' };
    jest.mocked(cookies).mockResolvedValue({
      get: () => undefined,
      delete: jest.fn(),
    } as unknown as Awaited<ReturnType<typeof cookies>>);
    jest.mocked(headers).mockResolvedValue(new Headers() as Awaited<ReturnType<typeof headers>>);
    jest.mocked(getAccountLinkingSession).mockResolvedValue(null);
    jest.mocked(domainGates.isBlockedTLD).mockResolvedValue(false);
    jest
      .mocked(userLib.findExistingUserByAuthProvider)
      .mockImplementation(
        jest.requireActual<typeof userModule>('@/lib/user').findExistingUserByAuthProvider
      );
  });

  afterEach(() => {
    process.env = priorEnv;
    jest.restoreAllMocks();
  });

  test('leaves profile fields untouched when a blocked account attempts sign-in', async () => {
    const user = await insertTestUserAndGoogleAuth({
      google_user_email: `blocked-profile-${crypto.randomUUID()}@gmail.com`,
      google_user_name: '',
      google_user_image_url: 'https://lh3.googleusercontent.com/a/original-blocked',
      blocked_reason: 'abuse',
    });

    const result = await authOptions.callbacks!.signIn!({
      user: {
        id: user.id,
        email: user.google_user_email,
        name: 'Blocked Updated Name',
        image: 'https://lh3.googleusercontent.com/a/mutated-blocked',
      },
      account: { provider: 'google', providerAccountId: `google-${user.id}`, type: 'oauth' },
      profile: {
        sub: `google-${user.id}`,
        email: user.google_user_email,
        email_verified: true,
        name: 'Blocked Updated Name',
        picture: 'https://lh3.googleusercontent.com/a/mutated-blocked',
      } as Profile,
    });

    expect(result).toContain('error=BLOCKED');
    const persistedUser = await db.query.kilocode_users.findFirst({
      where: eq(kilocode_users.id, user.id),
    });
    const providerRow = await db.query.user_auth_provider.findFirst({
      where: and(
        eq(user_auth_provider.kilo_user_id, user.id),
        eq(user_auth_provider.provider, 'google')
      ),
    });
    expect(persistedUser?.google_user_name).toBe('');
    expect(persistedUser?.google_user_image_url).toBe(
      'https://lh3.googleusercontent.com/a/original-blocked'
    );
    expect(providerRow?.avatar_url).toBe('https://lh3.googleusercontent.com/a/original-blocked');
  });

  test('leaves profile fields untouched when an SSO-enforced domain refuses a non-WorkOS sign-in', async () => {
    const domain = `sso-refused-${crypto.randomUUID().slice(0, 8)}.example`;
    const user = await insertTestUserAndGoogleAuth({
      google_user_email: `employee@${domain}`,
      google_user_name: '',
      google_user_image_url: 'https://lh3.googleusercontent.com/a/original-sso',
    });
    const org = await createTestOrganization(`SSO Org ${domain}`, user.id, 0);
    await db.insert(organization_sso_domains).values({ organization_id: org.id, domain });

    try {
      const result = await authOptions.callbacks!.signIn!({
        user: {
          id: user.id,
          email: user.google_user_email,
          name: 'SSO Updated Name',
          image: 'https://lh3.googleusercontent.com/a/mutated-sso',
        },
        account: { provider: 'google', providerAccountId: `google-${user.id}`, type: 'oauth' },
        profile: {
          sub: `google-${user.id}`,
          email: user.google_user_email,
          email_verified: true,
          name: 'SSO Updated Name',
          picture: 'https://lh3.googleusercontent.com/a/mutated-sso',
        } as Profile,
      });

      expect(result).toBe(`/users/sign_in?domain=${encodeURIComponent(domain)}`);
      const persistedUser = await db.query.kilocode_users.findFirst({
        where: eq(kilocode_users.id, user.id),
      });
      const providerRow = await db.query.user_auth_provider.findFirst({
        where: and(
          eq(user_auth_provider.kilo_user_id, user.id),
          eq(user_auth_provider.provider, 'google')
        ),
      });
      expect(persistedUser?.google_user_name).toBe('');
      expect(persistedUser?.google_user_image_url).toBe(
        'https://lh3.googleusercontent.com/a/original-sso'
      );
      expect(providerRow?.avatar_url).toBe('https://lh3.googleusercontent.com/a/original-sso');
    } finally {
      await db.delete(organizations).where(eq(organizations.id, org.id));
    }
  });
});
