import { UTS_EMAIL_CODE_PATH, UTS_EMAIL_LINK_PATH } from '@kilocode/uts-contracts';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { handleEmailRequest } from '../../src/signin/email/routes';
import type { EmailSignIn } from '../../src/signin/email/delivery';
import { sealedReturnPath } from '../../src/signin/device/continuation';
import type { PendingSignUp, ProviderSignInStore } from '../../src/signin/providers/store';
import { type SignInMethods, finishFlow, flowCookieName } from '../../src/signin/flows';
import { handleSignUpRequest } from '../../src/signin/signup/routes';
import { signUpCookieName } from '../../src/signin/signup/cookie';
import { TURNSTILE_RESPONSE_FIELD } from '../../src/signin/email/turnstile';
import { readSignInConfig } from '../../src/signin/providers/config';
import { signInInput } from '../secrets-support';
import { sha256 } from '../../src/token/credentials';
import { ORIGIN } from './signin-support';
import { config } from './test-env';

/**
 * The create card: the page's policy and copy, the same-origin POST's one create, and the one
 * completion that signs in and consumes the row. The store and the Web create are stubs, so each
 * test sees exactly which values UTS sends and which answers map to which page.
 */

const ISSUER = config.endpoints.issuer;
const MAIL = {
  UTS_MAILGUN_DOMAIN: 'mg.example.test',
  UTS_MAIL_FROM: 'Kilo <signin@mg.example.test>',
  UTS_TURNSTILE_SITE_KEY: '0x4AAAAAAA-test_key',
  UTS_MAILGUN_SENDING_KEY: 'mailgun-key',
  UTS_TURNSTILE_SECRET_KEY: 'turnstile-secret',
  UTS_MAIL_ALLOWED_RECIPIENTS: '@example.test',
  SIGNIN_GOOGLE_CLIENT_ID: 'google-client',
  SIGNIN_GOOGLE_CLIENT_SECRET: 'google-secret',
  SIGNIN_APPLE_ENABLED: 'true',
  SIGNIN_APPLE_CLIENT_ID: 'apple-client',
  SIGNIN_APPLE_TEAM_ID: 'TEAM',
  SIGNIN_APPLE_KEY_ID: 'KEYID',
  SIGNIN_APPLE_PRIVATE_KEY: 'apple-private-key',
};
const SECRET = 'A'.repeat(43);

function webReturnTo() {
  const query = new URLSearchParams({
    client_id: 'kilo-web',
    redirect_uri: 'http://localhost:3000/api/auth/uts/callback',
    response_type: 'code',
    state: 's-1',
  });
  return `/authorize?${query.toString()}`;
}

function pending(overrides: Partial<PendingSignUp> = {}): PendingSignUp {
  return {
    id: crypto.randomUUID(),
    admissionId: crypto.randomUUID(),
    provider: 'google',
    subject: 'subject-1',
    email: 'person@example.test',
    emailProven: true,
    method: 'oauth',
    turnstilePassed: false,
    clientId: 'google-client',
    hostedDomain: 'example.test',
    name: 'New Person',
    imageUrl: null,
    returnTo: webReturnTo(),
    ...overrides,
  };
}

const SETTINGS = readSignInConfig(signInInput(MAIL), config);

function methodsWith(
  implementation: Partial<ProviderSignInStore>,
  extra: Partial<SignInMethods> = {}
) {
  const calls: { method: keyof ProviderSignInStore; input: unknown }[] = [];
  const record =
    <Input, Output>(method: keyof ProviderSignInStore, run?: (input: Input) => Promise<Output>) =>
    async (input: Input): Promise<Output> => {
      calls.push({ method, input });
      if (run === undefined) throw new Error(`unexpected ${method} call`);
      return await run(input);
    };
  const unexpected = async () => {
    throw new Error('unexpected store call');
  };
  const store: ProviderSignInStore = {
    startFlow: unexpected,
    ssoDispatchOf: unexpected,
    ssoConnectionCard: unexpected,
    readFlow: implementation.readFlow ?? unexpected,
    completeFlow: unexpected,
    localSignInOwner: implementation.localSignInOwner ?? unexpected,
    startEmail: unexpected,
    verifyEmailCode: implementation.verifyEmailCode ?? unexpected,
    completeEmailLink: implementation.completeEmailLink ?? unexpected,
    finishResolvedEmail: unexpected,
    readEmailLink: unexpected,
    beginSignUp: record('beginSignUp', implementation.beginSignUp),
    readSignUp: async (id, cookieHash) => {
      calls.push({ method: 'readSignUp', input: { id, cookieHash } });
      if (implementation.readSignUp === undefined) throw new Error('unexpected readSignUp call');
      return await implementation.readSignUp(id, cookieHash);
    },
    completeSignUp: record('completeSignUp', implementation.completeSignUp),
  };
  const methods: SignInMethods = {
    config,
    settings: SETTINGS,
    store: work => work(store),
    email: { status: 'off' },
    ...extra,
  };
  return { methods, calls, store };
}

function cardRequest(path = `/signin/create?id=${crypto.randomUUID()}`, cookie?: string) {
  return new Request(`${ISSUER}${path}`, {
    headers: cookie === undefined ? {} : { Cookie: cookie },
  });
}

function postRequest(
  fields: Record<string, string>,
  cookie?: string,
  clientIp = '203.0.113.9'
): Request {
  return new Request(`${ISSUER}/signin/create`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      Origin: ORIGIN,
      'CF-Connecting-IP': clientIp,
      ...(cookie === undefined ? {} : { Cookie: cookie }),
    },
    body: new URLSearchParams(fields).toString(),
  });
}

function cookieFor(id: string): string {
  return `${signUpCookieName(id)}=${SECRET}`;
}

afterEach(() => vi.restoreAllMocks());

describe('create card page', () => {
  it('shows the provider, the masked address and the quiet create widget', async () => {
    const row = pending();
    const { methods } = methodsWith({ readSignUp: async () => row });
    const response = await handleSignUpRequest(
      cardRequest(`/signin/create?id=${row.id}`, cookieFor(row.id)),
      '/signin/create',
      methods
    );
    expect(response?.status).toBe(200);
    const html = await response?.text();
    expect(html).toContain('<h1 id="page-title">Create your Kilo account</h1>');
    expect(html).toContain('with <strong>Google</strong> as p…@example.test');
    expect(html).toContain('data-action="create-account"');
    expect(html).toContain('data-appearance="interaction-only"');
    expect(html).not.toContain('person@example.test');
    expect(response?.headers.get('Content-Security-Policy')).toContain(
      "form-action 'self' http://localhost:3000;"
    );
  });

  it('answers an expired card without the cookie and never reads the store', async () => {
    const row = pending();
    const { methods, calls } = methodsWith({});
    const response = await handleSignUpRequest(
      cardRequest(`/signin/create?id=${row.id}`),
      '/signin/create',
      methods
    );
    expect(response?.status).toBe(400);
    expect(await response?.text()).toContain('This sign-up expired.');
    expect(calls).toEqual([]);
  });

  it('serves no widget on an email card', async () => {
    const row = pending({
      provider: 'email',
      method: 'email_code',
      turnstilePassed: true,
      clientId: null,
      name: null,
      hostedDomain: null,
    });
    const { methods } = methodsWith({ readSignUp: async () => row });
    const response = await handleSignUpRequest(
      cardRequest(`/signin/create?id=${row.id}`, cookieFor(row.id)),
      '/signin/create',
      methods
    );
    const html = await response?.text();
    expect(html).not.toContain('cf-turnstile');
    expect(html).toContain('with <strong>email</strong> as p…@example.test');
    expect(response?.headers.get('Content-Security-Policy')).not.toContain(
      'challenges.cloudflare.com'
    );
  });
});

describe('create card post', () => {
  it('creates once, signs in and returns to the exact stored request', async () => {
    const row = pending();
    const create = vi.fn(async () => ({ outcome: 'ready' as const, accountId: 'web-account-1' }));
    const { methods } = methodsWith(
      {
        readSignUp: async () => row,
        completeSignUp: async () => ({
          outcome: 'signed_in',
          signedIn: {
            sessionId: 's-1',
            accountId: 'web-account-1',
            accountCreated: true,
            methodLinked: false,
          },
          returnTo: row.returnTo,
          provider: 'google',
          method: 'oauth',
        }),
      },
      {
        create,
        turnstile: async (token, _ip, action) =>
          token === 'ok' && action === 'create-account' ? 'passed' : 'refused',
      }
    );
    const response = await handleSignUpRequest(
      postRequest({ id: row.id, [TURNSTILE_RESPONSE_FIELD]: 'ok' }, cookieFor(row.id)),
      '/signin/create',
      methods
    );
    expect(create).toHaveBeenCalledExactlyOnceWith({
      provider: 'google',
      subject: row.subject,
      email: row.email,
      emailVerified: true,
      admissionId: row.admissionId,
      clientId: 'google-client',
      name: 'New Person',
      hostedDomain: 'example.test',
      clientIp: '203.0.113.9',
    });
    expect(response?.status).toBe(303);
    expect(response?.headers.get('Location')).toBe(row.returnTo);
    const cookies = response?.headers.get('Set-Cookie') ?? '';
    expect(cookies).toContain('__Host-uts_session=');
    expect(cookies).toContain(`${signUpCookieName(row.id)}=; Path=/; Max-Age=0`);
  });

  it('keeps the row and answers 503 when Web cannot create yet', async () => {
    const row = pending();
    const { methods, calls } = methodsWith(
      { readSignUp: async () => row },
      { create: async () => ({ outcome: 'retry' }), turnstile: async () => 'passed' }
    );
    const response = await handleSignUpRequest(
      postRequest({ id: row.id, [TURNSTILE_RESPONSE_FIELD]: 'ok' }, cookieFor(row.id)),
      '/signin/create',
      methods
    );
    expect(response?.status).toBe(503);
    expect(calls.some(call => call.method === 'completeSignUp')).toBe(false);
    expect(await response?.text()).toContain(`href="/signin/create?id=${row.id}"`);
  });

  it('keeps a rate-limited create on the same card', async () => {
    const row = pending();
    const { methods } = methodsWith(
      { readSignUp: async () => row },
      { create: async () => ({ outcome: 'rate_limited' }), turnstile: async () => 'passed' }
    );
    const response = await handleSignUpRequest(
      postRequest({ id: row.id, [TURNSTILE_RESPONSE_FIELD]: 'ok' }, cookieFor(row.id)),
      '/signin/create',
      methods
    );
    expect(response?.status).toBe(429);
    expect(response?.headers.get('Retry-After')).toBe('60');
    expect(await response?.text()).toContain(`href="/signin/create?id=${row.id}"`);
  });

  it('answers a double submit after the first completion with the expired page', async () => {
    const row = pending();
    const { methods } = methodsWith(
      {
        readSignUp: async () => null,
      },
      {
        create: async () => ({ outcome: 'ready', accountId: 'a' }),
        turnstile: async () => 'passed',
      }
    );
    const response = await handleSignUpRequest(
      postRequest({ id: row.id, [TURNSTILE_RESPONSE_FIELD]: 'ok' }, cookieFor(row.id)),
      '/signin/create',
      methods
    );
    expect(response?.status).toBe(400);
    expect(await response?.text()).toContain('This sign-up expired.');
  });

  it('never creates an OAuth account without a Turnstile check', async () => {
    const row = pending();
    const create = vi.fn(async () => ({ outcome: 'ready' as const, accountId: 'a' }));
    const { methods } = methodsWith({ readSignUp: async () => row }, { create });
    const response = await handleSignUpRequest(
      postRequest({ id: row.id, [TURNSTILE_RESPONSE_FIELD]: 'ok' }, cookieFor(row.id)),
      '/signin/create',
      methods
    );
    expect(response?.status).toBe(500);
    expect(create).not.toHaveBeenCalled();
  });

  it('re-renders the card when the create check is refused', async () => {
    const row = pending();
    const create = vi.fn(async () => ({ outcome: 'ready' as const, accountId: 'a' }));
    const { methods } = methodsWith(
      { readSignUp: async () => row },
      { create, turnstile: async () => 'refused' }
    );
    const response = await handleSignUpRequest(
      postRequest({ id: row.id, [TURNSTILE_RESPONSE_FIELD]: 'forged' }, cookieFor(row.id)),
      '/signin/create',
      methods
    );
    expect(response?.status).toBe(400);
    expect(await response?.text()).toContain('The check that you are a person did not pass.');
    expect(create).not.toHaveBeenCalled();
  });

  it('runs the email create without a second Turnstile check', async () => {
    const row = pending({
      provider: 'email',
      method: 'email_code',
      turnstilePassed: true,
      clientId: null,
      name: null,
      hostedDomain: null,
    });
    const turnstile = vi.fn(async () => 'refused' as const);
    const create = vi.fn(async () => ({ outcome: 'ready' as const, accountId: 'web-account-1' }));
    const { methods } = methodsWith(
      {
        readSignUp: async () => row,
        completeSignUp: async () => ({
          outcome: 'signed_in',
          signedIn: {
            sessionId: 's-1',
            accountId: 'web-account-1',
            accountCreated: true,
            methodLinked: false,
          },
          returnTo: row.returnTo,
          provider: 'email',
          method: 'email_code',
        }),
      },
      { create, turnstile }
    );
    const response = await handleSignUpRequest(
      postRequest({ id: row.id }, cookieFor(row.id)),
      '/signin/create',
      methods
    );
    expect(turnstile).not.toHaveBeenCalled();
    expect(create).toHaveBeenCalledExactlyOnceWith({
      provider: 'email',
      email: row.email,
      admissionId: row.admissionId,
      clientIp: '203.0.113.9',
    });
    expect(response?.status).toBe(303);
    expect(response?.headers.get('Set-Cookie')).toContain('__Host-uts_session=');
  });

  it('links an existing account to its sign-in methods on step_up', async () => {
    const row = pending();
    const { methods } = methodsWith(
      { readSignUp: async () => row },
      {
        create: async () => ({ outcome: 'step_up', methods: ['google', 'apple', 'evil'] }),
        turnstile: async () => 'passed',
      }
    );
    const response = await handleSignUpRequest(
      postRequest({ id: row.id, [TURNSTILE_RESPONSE_FIELD]: 'ok' }, cookieFor(row.id)),
      '/signin/create',
      methods
    );
    const html = await response?.text();
    expect(html).toContain(
      `/signin/oauth/google/start?return_to=${encodeURIComponent(row.returnTo)}`
    );
    expect(html).toContain(
      `/signin/oauth/apple/start?return_to=${encodeURIComponent(row.returnTo)}`
    );
    expect(html).not.toContain('evil');
    expect(response?.headers.get('Set-Cookie')).toContain(
      `${signUpCookieName(row.id)}=; Path=/; Max-Age=0`
    );
  });

  it('answers email_in_use with the sign-in sentence and clears the card cookie', async () => {
    const row = pending();
    const { methods } = methodsWith(
      { readSignUp: async () => row },
      { create: async () => ({ outcome: 'email_in_use' }), turnstile: async () => 'passed' }
    );
    const response = await handleSignUpRequest(
      postRequest({ id: row.id, [TURNSTILE_RESPONSE_FIELD]: 'ok' }, cookieFor(row.id)),
      '/signin/create',
      methods
    );
    expect(response?.status).toBe(409);
    expect(await response?.text()).toContain(
      'This email is already in use on Kilo, and none of its sign-in methods can be used here'
    );
    expect(response?.headers.get('Set-Cookie')).toContain(
      `${signUpCookieName(row.id)}=; Path=/; Max-Age=0`
    );
  });
});

describe('offering the card from a finished sign-in', () => {
  function readFlowFor(returnTo: string) {
    return async () => ({
      intent: 'sign_in' as const,
      returnTo,
      connection: null,
      organization: null,
      appOrganizationId: null,
    });
  }

  function identity(email: string) {
    return async () => ({
      status: 'ok' as const,
      identity: {
        subject: 'google-subject',
        email,
        emailProven: true,
        workosConnectionId: null,
        workosOrganizationId: null,
        profile: { clientId: 'google-client', name: 'New Person', hostedDomain: 'example.test' },
      },
    });
  }

  it('starts a pending sign-up when the create and its Turnstile check exist', async () => {
    const state = 'S'.repeat(43);
    const cookie = `${flowCookieName(await sha256(state))}=${'B'.repeat(43)}`;
    const { methods, calls } = methodsWith(
      {
        readFlow: readFlowFor(webReturnTo()),
        localSignInOwner: async () => undefined,
        beginSignUp: async () => ({ id: 'pending-1', secret: SECRET }),
      },
      {
        resolve: async () => ({ outcome: 'missing' }),
        create: async () => ({ outcome: 'retry' }),
        turnstile: async () => 'passed',
      }
    );
    const response = await finishFlow(
      new Request(`${ISSUER}/signin/oauth/google/callback`, { headers: { Cookie: cookie } }),
      methods,
      'google',
      state,
      identity('person@example.test')
    );
    expect(response.status).toBe(303);
    expect(response.headers.get('Location')).toBe('/signin/create?id=pending-1');
    expect(response.headers.get('Set-Cookie')).toContain(`__Host-uts_signup_`);
    expect(calls.find(call => call.method === 'beginSignUp')?.input).toEqual({
      environment: config.environment,
      provider: 'google',
      subject: 'google-subject',
      email: 'person@example.test',
      emailProven: true,
      method: 'oauth',
      turnstilePassed: false,
      returnTo: webReturnTo(),
      clientId: 'google-client',
      hostedDomain: 'example.test',
      name: 'New Person',
      imageUrl: null,
    });
  });

  it('keeps the old fallback when no Turnstile check is configured', async () => {
    const state = 'S'.repeat(43);
    const cookie = `${flowCookieName(await sha256(state))}=${'B'.repeat(43)}`;
    const { methods, calls } = methodsWith(
      {
        readFlow: readFlowFor(webReturnTo()),
        localSignInOwner: async () => undefined,
      },
      { resolve: async () => ({ outcome: 'missing' }), create: async () => ({ outcome: 'retry' }) }
    );
    const response = await finishFlow(
      new Request(`${ISSUER}/signin/oauth/google/callback`, { headers: { Cookie: cookie } }),
      methods,
      'google',
      state,
      identity('person@example.test')
    );
    expect(response.status).toBe(303);
    expect(response.headers.get('Location')).toBe(
      'http://localhost:3000/users/sign_in?signup=true'
    );
    expect(calls.some(call => call.method === 'beginSignUp')).toBe(false);
  });
});

const NO_MAIL = readSignInConfig(signInInput({ ...MAIL, UTS_MAILGUN_DOMAIN: undefined }), config);
const NO_PROVIDERS = readSignInConfig(signInInput({}), config);
const HASH_KEY = new Uint8Array(32).fill(7);
const EMAIL_ON: EmailSignIn = {
  status: 'on',
  hashKey: HASH_KEY,
  delivery: {
    kind: 'mailgun',
    siteKey: '0x4AAAAAAA-test_key',
    recipients: { kind: 'any' },
    turnstile: async () => 'passed',
    mailer: async () => 'sent',
  },
};

describe('create card follow-ups', () => {
  it('never offers an enabled OAuth card without its check', async () => {
    const row = pending();
    const { methods } = methodsWith({ readSignUp: async () => row }, { settings: NO_MAIL });
    const response = await handleSignUpRequest(
      cardRequest(`/signin/create?id=${row.id}`, cookieFor(row.id)),
      '/signin/create',
      methods
    );
    expect(response?.status).toBe(503);
    expect(await response?.text()).toContain(`href="/signin/create?id=${row.id}"`);
  });

  it.each(['//evil.example/x', 'https://evil.example/x', '/x\ty'])(
    'refuses the return path %j',
    async returnTo => {
      const row = pending({ returnTo });
      const { methods } = methodsWith({ readSignUp: async () => row });
      const response = await handleSignUpRequest(
        cardRequest(`/signin/create?id=${row.id}`, cookieFor(row.id)),
        '/signin/create',
        methods
      );
      expect(response?.status).toBe(400);
      expect(await response?.text()).toContain('This sign-up expired.');
    }
  );

  it('ends the card cookie on a terminal answer', async () => {
    const row = pending();
    const { methods } = methodsWith({ readSignUp: async () => null });
    for (const request of [
      cardRequest(`/signin/create?id=${row.id}`, cookieFor(row.id)),
      postRequest({ id: row.id }, cookieFor(row.id)),
    ]) {
      const response = await handleSignUpRequest(request, '/signin/create', methods);
      expect(response?.status).toBe(400);
      expect(response?.headers.get('Set-Cookie')).toContain(
        `${signUpCookieName(row.id)}=; Path=/; Max-Age=0`
      );
    }
  });

  it('tells an existing email to verify an allowed provider, never that it has an account', async () => {
    const row = pending();
    const { methods } = methodsWith(
      { readSignUp: async () => row },
      {
        create: async () => ({ outcome: 'step_up', methods: ['google', 'apple'] }),
        turnstile: async () => 'passed',
      }
    );
    const response = await handleSignUpRequest(
      postRequest({ id: row.id, [TURNSTILE_RESPONSE_FIELD]: 'ok' }, cookieFor(row.id)),
      '/signin/create',
      methods
    );
    const html = await response?.text();
    expect(html).toContain(
      'Creating your account requires verifying it with one of the sign-in methods below'
    );
    expect(html).not.toContain('already exists');
  });

  it('says sign-up cannot continue when no provider is available', async () => {
    const row = pending();
    const { methods } = methodsWith(
      { readSignUp: async () => row },
      {
        settings: NO_PROVIDERS,
        create: async () => ({ outcome: 'step_up', methods: ['google'] }),
        turnstile: async () => 'passed',
      }
    );
    const response = await handleSignUpRequest(
      postRequest({ id: row.id, [TURNSTILE_RESPONSE_FIELD]: 'ok' }, cookieFor(row.id)),
      '/signin/create',
      methods
    );
    expect(response?.status).toBe(409);
    const html = await response?.text();
    expect(html).toContain('none of its sign-in methods can be used here');
    expect(html).not.toContain('already exists');
  });

  it('keeps a sealed device continuation through a step-up tile', async () => {
    const row = pending({
      provider: 'email',
      method: 'email_code',
      turnstilePassed: true,
      clientId: null,
      name: null,
      hostedDomain: null,
      returnTo: await sealedReturnPath(HASH_KEY, 'BCDFGHJK'),
    });
    const { methods } = methodsWith(
      { readSignUp: async () => row },
      {
        emailHashKey: HASH_KEY,
        create: async () => ({ outcome: 'step_up', methods: ['google'] }),
        turnstile: async () => 'passed',
      }
    );
    const response = await handleSignUpRequest(
      postRequest({ id: row.id }, cookieFor(row.id)),
      '/signin/create',
      methods
    );
    expect(response?.status).toBe(200);
    expect(response?.headers.get('Set-Cookie')).toMatch(/__Host-uts_device_[0-9a-f]{32}=BCDFGHJK/);
    expect(await response?.text()).toMatch(/return_to=%2Fdevice%3Fflow%3D[0-9a-f]{32}/);
  });

  it('refuses a sealed email completion while the hash key is unavailable, keeping the row', async () => {
    const row = pending({
      provider: 'email',
      method: 'email_code',
      turnstilePassed: true,
      clientId: null,
      name: null,
      hostedDomain: null,
      returnTo: await sealedReturnPath(HASH_KEY, 'BCDFGHJK'),
    });
    const { methods, calls } = methodsWith(
      { readSignUp: async () => row },
      { create: async () => ({ outcome: 'ready', accountId: 'a' }), emailHashKey: undefined }
    );
    const response = await handleSignUpRequest(
      postRequest({ id: row.id }, cookieFor(row.id)),
      '/signin/create',
      methods
    );
    expect(response?.status).toBe(503);
    expect(calls.some(call => call.method === 'completeSignUp')).toBe(false);
    expect(await response?.text()).toContain(`href="/signin/create?id=${row.id}"`);
  });

  it('hands a redeemed email code to the card, then signs it in once', async () => {
    const row = pending({
      provider: 'email',
      method: 'email_code',
      turnstilePassed: true,
      clientId: null,
      name: null,
      hostedDomain: null,
    });
    const create = vi.fn(async () => ({ outcome: 'ready' as const, accountId: 'acct-1' }));
    const pendingId = crypto.randomUUID();
    let codeUses = 0;
    const { methods, calls } = methodsWith(
      {
        verifyEmailCode: async () => {
          codeUses += 1;
          return codeUses === 1
            ? {
                outcome: 'redeemed_email' as const,
                returnTo: webReturnTo(),
                email: row.email,
              }
            : { outcome: 'invalid_code' as const, entriesLeft: 0, returnTo: null };
        },
        localSignInOwner: async () => undefined,
        beginSignUp: async () => ({ id: pendingId, secret: SECRET }),
        readSignUp: async () => row,
        completeSignUp: async () => ({
          outcome: 'signed_in' as const,
          signedIn: {
            sessionId: 's',
            accountId: 'acct-1',
            accountCreated: true,
            methodLinked: false,
          },
          returnTo: row.returnTo,
          provider: 'email' as const,
          method: 'email_code' as const,
        }),
      },
      { email: EMAIL_ON, resolve: async () => ({ outcome: 'missing' as const }), create }
    );
    const redeemed = await handleEmailRequest(
      new Request(`${ISSUER}${UTS_EMAIL_CODE_PATH}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', Origin: ISSUER },
        body: new URLSearchParams({ email: row.email, code: '123456' }).toString(),
      }),
      UTS_EMAIL_CODE_PATH,
      methods
    );
    expect(redeemed?.status).toBe(303);
    expect(redeemed?.headers.get('Location')).toBe(`/signin/create?id=${pendingId}`);
    expect(calls.find(call => call.method === 'beginSignUp')?.input).toMatchObject({
      provider: 'email',
      method: 'email_code',
      turnstilePassed: true,
      emailProven: true,
      returnTo: webReturnTo(),
    });
    const shown = await handleSignUpRequest(
      cardRequest(`/signin/create?id=${pendingId}`, cookieFor(pendingId)),
      '/signin/create',
      methods
    );
    expect(shown?.status).toBe(200);
    expect(await shown?.text()).toContain('<h1 id="page-title">Create your Kilo account</h1>');
    const card = await handleSignUpRequest(
      postRequest({ id: row.id }, cookieFor(row.id)),
      '/signin/create',
      methods
    );
    expect(card?.status).toBe(303);
    expect(calls.find(call => call.method === 'completeSignUp')?.input).toMatchObject({
      expectedAccount: 'acct-1',
    });
    const again = await handleEmailRequest(
      new Request(`${ISSUER}${UTS_EMAIL_CODE_PATH}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', Origin: ISSUER },
        body: new URLSearchParams({ email: row.email, code: '123456' }).toString(),
      }),
      UTS_EMAIL_CODE_PATH,
      methods
    );
    expect(again?.status).toBe(400);
    expect(await again?.text()).toContain('No code is waiting for this address.');
    expect(calls.filter(call => call.method === 'beginSignUp')).toHaveLength(1);
  });

  it('hands a redeemed email link to the card, then refuses the spent link', async () => {
    const row = pending({
      provider: 'email',
      method: 'email_link',
      turnstilePassed: true,
      clientId: null,
      name: null,
      hostedDomain: null,
    });
    const pendingId = crypto.randomUUID();
    const { methods, calls } = methodsWith(
      {
        completeEmailLink: async () => ({
          outcome: 'redeemed_email' as const,
          returnTo: webReturnTo(),
          email: row.email,
        }),
        localSignInOwner: async () => undefined,
        beginSignUp: async () => ({ id: pendingId, secret: SECRET }),
        readSignUp: async () => row,
      },
      {
        email: EMAIL_ON,
        resolve: async () => ({ outcome: 'missing' as const }),
        create: async () => ({ outcome: 'retry' as const }),
      }
    );
    const link = () =>
      handleEmailRequest(
        new Request(`${ISSUER}${UTS_EMAIL_LINK_PATH}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded', Origin: ISSUER },
          body: new URLSearchParams({
            step: 'confirm',
            token: SECRET,
            other_browser: 'confirmed',
          }).toString(),
        }),
        UTS_EMAIL_LINK_PATH,
        methods
      );
    const redeemed = await link();
    expect(redeemed?.status).toBe(303);
    expect(redeemed?.headers.get('Location')).toBe(`/signin/create?id=${pendingId}`);
    expect(calls.find(call => call.method === 'beginSignUp')?.input).toMatchObject({
      method: 'email_link',
      turnstilePassed: true,
    });
    const shown = await handleSignUpRequest(
      cardRequest(`/signin/create?id=${pendingId}`, cookieFor(pendingId)),
      '/signin/create',
      methods
    );
    expect(shown?.status).toBe(200);
    expect(await shown?.text()).toContain('<h1 id="page-title">Create your Kilo account</h1>');
    const spent = methodsWith(
      { completeEmailLink: async () => ({ outcome: 'invalid_link' as const }) },
      { email: EMAIL_ON }
    );
    const again = await handleEmailRequest(
      new Request(`${ISSUER}${UTS_EMAIL_LINK_PATH}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', Origin: ISSUER },
        body: new URLSearchParams({ step: 'confirm', token: SECRET }).toString(),
      }),
      UTS_EMAIL_LINK_PATH,
      spent.methods
    );
    expect(again?.status).toBe(400);
  });
});
