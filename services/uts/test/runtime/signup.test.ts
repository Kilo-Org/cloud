import { afterEach, describe, expect, it, vi } from 'vitest';
import { sealedReturnPath } from '../../src/signin/device/continuation';
import type { PendingSignUp, ProviderSignInStore } from '../../src/signin/providers/store';
import { type SignInMethods, finishFlow, flowCookieName } from '../../src/signin/flows';
import { handleSignUpRequest } from '../../src/signin/signup/routes';
import { signUpCookieName } from '../../src/signin/signup/cookie';
import { signupJa4CookieName, signupJa4HashOfReturn } from '../../src/signin/signup/ja4';
import { TURNSTILE_RESPONSE_FIELD } from '../../src/signin/email/turnstile';
import { readSignInConfig } from '../../src/signin/providers/config';
import { signInInput } from '../secrets-support';
import { sha256 } from '../../src/token/credentials';
import { ORIGIN } from './signin-support';
import { storeFailure } from './oauth-support';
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
    state: 'A'.repeat(43),
    code_challenge: 'B'.repeat(43),
    code_challenge_method: 'S256',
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
    vercelJa4: null,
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
    settleEmailStart: unexpected,
    readFlow: implementation.readFlow ?? unexpected,
    reserveExchangeAttempt: implementation.reserveExchangeAttempt ?? (async () => true),
    consumeFlow: unexpected,
    completeFlow: unexpected,
    localSignInOwner: implementation.localSignInOwner ?? unexpected,
    startEmail: unexpected,
    verifyEmailCode: implementation.verifyEmailCode ?? unexpected,
    readRecoveryDeadline: unexpected,
    completeEmailLink: implementation.completeEmailLink ?? unexpected,
    finishResolvedEmail: unexpected,
    readEmailLink: unexpected,
    beginSignUp: record('beginSignUp', implementation.beginSignUp),
    readSignUp: async (id, cookieHash) => {
      calls.push({ method: 'readSignUp', input: { id, cookieHash } });
      if (implementation.readSignUp === undefined) throw new Error('unexpected readSignUp call');
      return await implementation.readSignUp(id, cookieHash);
    },
    consumeSignUp: async (id, cookieHash) => {
      calls.push({ method: 'consumeSignUp', input: { id, cookieHash } });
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

let cardCaller = 0;

/** A card GET, each from its own client address unless `clientIp` names one. */
function cardRequest(
  path = `/signin/create?id=${crypto.randomUUID()}`,
  cookie?: string,
  clientIp = `10.201.${(++cardCaller >> 8) & 0xff}.${cardCaller & 0xff}`
) {
  return new Request(`${ISSUER}${path}`, {
    headers: {
      'CF-Connecting-IP': clientIp,
      ...(cookie === undefined ? {} : { Cookie: cookie }),
    },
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

  it('limits card reads per writer before the store reads the row (B3-26)', async () => {
    const row = pending();
    const { methods, calls } = methodsWith({ readSignUp: async () => null });
    const statuses: number[] = [];
    for (let attempt = 0; attempt < 11; attempt += 1) {
      const response = await handleSignUpRequest(
        cardRequest(`/signin/create?id=${row.id}`, cookieFor(row.id), '198.51.100.150'),
        '/signin/create',
        methods
      );
      statuses.push(response?.status ?? 0);
    }
    expect(statuses.slice(0, 10).every(status => status === 400)).toBe(true);
    expect(statuses[10]).toBe(429);
    expect(calls.filter(call => call.method === 'readSignUp')).toHaveLength(10);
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

  it('renders the widget on a native email card whose start ran no Turnstile', async () => {
    const row = pending({
      provider: 'email',
      method: 'email_code',
      turnstilePassed: false,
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
    expect(response?.status).toBe(200);
    const html = await response?.text();
    expect(html).toContain('cf-turnstile');
    expect(html).toContain('data-action="create-account"');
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
            authTime: new Date(),
            amr: ['oauth'] as const,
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

  it('requires the token on a native email card and keeps the card when no verifier is configured', async () => {
    const row = pending({
      provider: 'email',
      method: 'email_code',
      turnstilePassed: false,
      clientId: null,
      name: null,
      hostedDomain: null,
    });
    const create = vi.fn(async () => ({ outcome: 'ready' as const, accountId: 'web-account-1' }));
    // No verifier configured: the submission must not silently skip the check.
    const unavailable = await handleSignUpRequest(
      postRequest({ id: row.id, [TURNSTILE_RESPONSE_FIELD]: 'ok' }, cookieFor(row.id)),
      '/signin/create',
      methodsWith({ readSignUp: async () => row }, { create }).methods
    );
    expect(unavailable?.status).toBe(503);
    expect(create).not.toHaveBeenCalled();
    // With a verifier, the token is checked and only then does the create run.
    const refused = await handleSignUpRequest(
      postRequest({ id: row.id, [TURNSTILE_RESPONSE_FIELD]: 'bad' }, cookieFor(row.id)),
      '/signin/create',
      methodsWith(
        { readSignUp: async () => row },
        { create, turnstile: async token => (token === 'ok' ? 'passed' : 'refused') }
      ).methods
    );
    expect(refused?.status).toBe(400);
    expect(create).not.toHaveBeenCalled();
    const signed = await handleSignUpRequest(
      postRequest({ id: row.id, [TURNSTILE_RESPONSE_FIELD]: 'ok' }, cookieFor(row.id)),
      '/signin/create',
      methodsWith(
        {
          readSignUp: async () => row,
          completeSignUp: async () => ({
            outcome: 'signed_in',
            signedIn: {
              sessionId: 's-1',
              accountId: 'web-account-1',
              accountCreated: true,
              methodLinked: false,
              authTime: new Date(),
              amr: ['oauth'] as const,
            },
            returnTo: row.returnTo,
            provider: 'email',
            method: 'email_code',
          }),
        },
        { create, turnstile: async token => (token === 'ok' ? 'passed' : 'refused') }
      ).methods
    );
    expect(create).toHaveBeenCalledExactlyOnceWith({
      provider: 'email',
      email: row.email,
      admissionId: row.admissionId,
      clientIp: '203.0.113.9',
    });
    expect(signed?.status).toBe(303);
  });

  it('fails closed with 503 on the native email card while mail is unavailable, and never creates', async () => {
    const row = pending({
      provider: 'email',
      method: 'email_code',
      turnstilePassed: false,
      clientId: null,
      name: null,
      hostedDomain: null,
    });
    const create = vi.fn(async () => ({ outcome: 'ready' as const, accountId: 'web-account-1' }));
    const { methods } = methodsWith(
      { readSignUp: async () => row },
      { create, settings: { ...SETTINGS, mail: { status: 'unavailable' } } }
    );
    const shown = await handleSignUpRequest(
      cardRequest(`/signin/create?id=${row.id}`, cookieFor(row.id)),
      '/signin/create',
      methods
    );
    expect(shown?.status).toBe(503);
    const submitted = await handleSignUpRequest(
      postRequest({ id: row.id, [TURNSTILE_RESPONSE_FIELD]: 'ok' }, cookieFor(row.id)),
      '/signin/create',
      methods
    );
    expect(submitted?.status).toBe(503);
    expect(create).not.toHaveBeenCalled();
  });

  it('keeps the sign-in hint for a failure way back and drops it only on the signed-in redirect', async () => {
    const hinted = '/authorize?client_id=kilo-mobile&sso=true&domain=acme.com';
    const row = pending({ returnTo: hinted });
    const createCard = {
      create: async () => ({ outcome: 'ready' as const, accountId: 'web-account-1' }),
      turnstile: async () => 'passed' as const,
    };

    // A refused completion's way back keeps the hint, so the hinted form shows again.
    const refused = await handleSignUpRequest(
      postRequest({ id: row.id }, cookieFor(row.id)),
      '/signin/create',
      methodsWith(
        {
          readSignUp: async () => row,
          completeSignUp: async () => ({ outcome: 'sso_required' as const }),
        },
        createCard
      ).methods
    );
    expect(refused?.status).toBe(403);
    const html = (await refused?.text()) ?? '';
    const href = /<a href="([^"]+)" class="back-link">Back<\/a>/.exec(html)?.[1] ?? '';
    const back = new URL(href.replaceAll('&amp;', '&'), ISSUER);
    expect(back.pathname).toBe('/authorize');
    expect(back.searchParams.get('sso')).toBe('true');
    expect(back.searchParams.get('domain')).toBe('acme.com');

    // The account exists and is signed in, so the create card's hint is spent.
    const signed = await handleSignUpRequest(
      postRequest({ id: row.id }, cookieFor(row.id)),
      '/signin/create',
      methodsWith(
        {
          readSignUp: async () => row,
          completeSignUp: async () => ({
            outcome: 'signed_in' as const,
            signedIn: {
              sessionId: 's-1',
              accountId: 'web-account-1',
              accountCreated: true,
              methodLinked: false,
              authTime: new Date(),
              amr: ['oauth'] as const,
            },
            returnTo: hinted,
            provider: 'google' as const,
            method: 'oauth' as const,
          }),
        },
        createCard
      ).methods
    );
    expect(signed?.status).toBe(303);
    const location = new URL(signed?.headers.get('Location') ?? '/', ISSUER);
    expect(location.pathname).toBe('/authorize');
    expect(location.searchParams.get('client_id')).toBe('kilo-mobile');
    expect(location.searchParams.has('sso')).toBe(false);
    expect(location.searchParams.has('domain')).toBe(false);
  });

  it.each([
    { vercelJa4: 'web_digest', expected: ['web_digest', 'web_digest'] },
    { vercelJa4: null, expected: ['cf_first', 'cf_second'] },
  ])(
    'retries the same card with the snapshot, or the Cloudflare fallback ($vercelJa4)',
    async ({ vercelJa4, expected }) => {
      const row = pending({ vercelJa4 });
      const fingerprints: (string | undefined)[] = [];
      const { methods, calls } = methodsWith(
        { readSignUp: async () => row },
        {
          create: async input => {
            expect(input.admissionId).toBe(row.admissionId);
            fingerprints.push(input.ja4);
            return { outcome: 'retry' };
          },
          turnstile: async () => 'passed',
        }
      );
      for (const cfJa4 of ['CF_FIRST', 'CF_SECOND']) {
        const request = postRequest(
          { id: row.id, [TURNSTILE_RESPONSE_FIELD]: 'ok' },
          cookieFor(row.id),
          '192.0.2.110'
        );
        Object.defineProperty(request, 'cf', { value: { botManagement: { ja4: cfJa4 } } });
        const response = await handleSignUpRequest(request, '/signin/create', methods);
        expect(response?.status).toBe(503);
        expect(response?.headers.get('Set-Cookie')).toBeNull();
        expect(await response?.text()).toContain(`href="/signin/create?id=${row.id}"`);
      }
      expect(fingerprints).toEqual(expected);
      expect(calls.some(call => call.method === 'completeSignUp')).toBe(false);
    }
  );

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
    expect(response?.status).toBe(503);
    expect(response?.headers.get('Retry-After')).toBe('2');
    expect(response?.headers.get('Set-Cookie')).toBeNull();
    expect(await response?.text()).toContain(`href="/signin/create?id=${row.id}"`);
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

  it('gives the create check geo from the request and keeps the refusal off the address', async () => {
    const row = pending();
    let captured: unknown;
    const { methods } = methodsWith(
      { readSignUp: async () => row },
      {
        create: async () => ({ outcome: 'retry' }),
        turnstile: async (_token, _ip, _action, geo) => {
          captured = geo;
          return 'refused';
        },
      }
    );
    methods.clientGeoHashKey = 'geo-test-key';
    const request = postRequest(
      { id: row.id, [TURNSTILE_RESPONSE_FIELD]: 'forged' },
      cookieFor(row.id)
    );
    Object.defineProperty(request, 'cf', { value: { asn: 64512, country: 'US' } });
    const response = await handleSignUpRequest(request, '/signin/create', methods);
    expect(response?.status).toBe(400);
    expect(captured).toMatchObject({ cfAsn: 64512, cfCountry: 'US' });
    expect((captured as { clientIpHash?: string }).clientIpHash).toMatch(/^[0-9a-f]{16}$/);
    expect(JSON.stringify(captured)).not.toContain('203.0.113.9');
    expect(JSON.stringify(captured)).not.toContain('forged');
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
            authTime: new Date(),
            amr: ['oauth'] as const,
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

  it.each([
    ['email_in_use', { outcome: 'email_in_use' as const }],
    ['method_in_use', { outcome: 'method_in_use' as const }],
    ['sso_required', { outcome: 'sso_required' as const }],
    ['email_signup_disabled', { outcome: 'email_signup_disabled' as const }],
    ['invalid_email', { outcome: 'invalid_email' as const }],
    ['step_up', { outcome: 'step_up' as const, methods: ['google'] }],
  ])(
    'consumes the pending row on a terminal %s refusal, so its binder cannot replay it (B3-08)',
    async (_name, answer) => {
      const row = pending();
      const { methods, calls } = methodsWith(
        { readSignUp: async () => row },
        { create: async () => answer, turnstile: async () => 'passed' }
      );
      await handleSignUpRequest(
        postRequest(
          { id: row.id, [TURNSTILE_RESPONSE_FIELD]: 'ok' },
          cookieFor(row.id),
          '198.51.100.160'
        ),
        '/signin/create',
        methods
      );
      expect(calls.filter(call => call.method === 'consumeSignUp')).toMatchObject([
        { input: { id: row.id } },
      ]);
    }
  );

  it.each([
    ['retry', { outcome: 'retry' as const }],
    ['rate_limited', { outcome: 'rate_limited' as const }],
  ])('keeps the pending row on a retryable %s answer (B3-08)', async (_name, answer) => {
    const row = pending();
    const { methods, calls } = methodsWith(
      { readSignUp: async () => row },
      { create: async () => answer, turnstile: async () => 'passed' }
    );
    await handleSignUpRequest(
      postRequest(
        { id: row.id, [TURNSTILE_RESPONSE_FIELD]: 'ok' },
        cookieFor(row.id),
        '198.51.100.161'
      ),
      '/signin/create',
      methods
    );
    expect(calls.map(call => call.method)).not.toContain('consumeSignUp');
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

  async function signalCookie(returnTo: string) {
    const hash = signupJa4HashOfReturn(config, returnTo);
    if (hash === null) throw new Error('test URL did not identify a Web sign-up');
    return `${signupJa4CookieName(await hash)}=${SECRET}`;
  }

  function identity(email: string, authenticatedAt?: Date) {
    return async () => ({
      status: 'ok' as const,
      identity: {
        subject: 'google-subject',
        email,
        emailProven: true,
        workosConnectionId: null,
        workosOrganizationId: null,
        profile: { clientId: 'google-client', name: 'New Person', hostedDomain: 'example.test' },
        ...(authenticatedAt === undefined ? {} : { authenticatedAt }),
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
    const authenticatedAt = new Date(Date.now() - 300_000);
    const response = await finishFlow(
      new Request(`${ISSUER}/signin/oauth/google/callback`, { headers: { Cookie: cookie } }),
      methods,
      'google',
      state,
      identity('person@example.test', authenticatedAt)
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
      provenAuthTime: authenticatedAt,
    });
  });

  it('asks for a new sign-in when OpenAI logged the session out during the callback', async () => {
    const state = 'S'.repeat(43);
    const cookieName = flowCookieName(await sha256(state));
    const createdAt = '2026-12-22 10:00:00.123456+00';
    const readFlow = readFlowFor(webReturnTo());
    const { methods, calls } = methodsWith(
      {
        readFlow: async () => ({ ...(await readFlow()), createdAt }),
        localSignInOwner: async () => undefined,
        beginSignUp: async () => null,
      },
      {
        resolve: async () => ({ outcome: 'missing' }),
        create: async () => ({ outcome: 'retry' }),
        turnstile: async () => 'passed',
      }
    );
    const response = await finishFlow(
      new Request(`${ISSUER}/signin/oauth/openai/callback`, {
        headers: { Cookie: `${cookieName}=${'B'.repeat(43)}` },
      }),
      methods,
      'openai',
      state,
      async () => ({
        status: 'ok',
        identity: {
          subject: 'openai-subject',
          issuer: 'https://auth.openai.com',
          email: 'person@example.test',
          emailProven: true,
          workosConnectionId: null,
          workosOrganizationId: null,
          profile: { clientId: 'openai-client' },
        },
      })
    );
    expect(response.status).toBe(400);
    expect(await response.text()).toContain('Start the sign-in again.');
    const cookies = response.headers.get('Set-Cookie') ?? '';
    expect(cookies).toContain(`${cookieName}=; Path=/; Max-Age=0`);
    expect(cookies).not.toContain('__Host-uts_signup_');
    // The store needs the issuer even without a `sid`, to find a user logout.
    expect(calls.find(call => call.method === 'beginSignUp')?.input).toMatchObject({
      provider: 'openai',
      providerIssuer: 'https://auth.openai.com',
      flowStartedAt: createdAt,
    });
  });

  it.each([
    { provider: 'google' as const, readFails: false },
    { provider: 'apple' as const, readFails: false },
    { provider: 'apple' as const, readFails: true },
  ])(
    'uses the stored Web transaction after $provider callback proof (read fails: $readFails)',
    async ({ provider, readFails }) => {
      const returnTo = webReturnTo();
      const state = 'S'.repeat(43);
      const cookie = `${flowCookieName(await sha256(state))}=${SECRET}; ${await signalCookie(returnTo)}`;
      const read = vi.fn(async () => {
        if (readFails) throw storeFailure('retryable');
        return 'vercel_digest';
      });
      const beginSignUp = vi.fn<ProviderSignInStore['beginSignUp']>(async () => ({
        id: 'pending-1',
        secret: SECRET,
      }));
      const { methods } = methodsWith(
        { readFlow: readFlowFor(returnTo), localSignInOwner: async () => undefined, beginSignUp },
        {
          resolve: async () => ({ outcome: 'missing' }),
          create: async () => ({ outcome: 'retry' }),
          turnstile: async () => 'passed',
          signupJa4: { bind: async () => false, read },
        }
      );
      const params = new URLSearchParams({ state, return_to: '/authorize?client_id=kilo-mobile' });
      const callback = `${ISSUER}/signin/oauth/${provider}/callback`;
      const request =
        provider === 'apple'
          ? new Request(callback, {
              method: 'POST',
              headers: { Cookie: cookie, 'Content-Type': 'application/x-www-form-urlencoded' },
              body: params,
            })
          : new Request(`${callback}?${params.toString()}`, { headers: { Cookie: cookie } });
      const prove = identity('person@example.test');
      const response = await finishFlow(request, methods, provider, state, async () => {
        expect(read).not.toHaveBeenCalled();
        return await prove();
      });
      expect(response.status).toBe(303);
      expect(read).toHaveBeenCalledExactlyOnceWith(
        await signupJa4HashOfReturn(config, returnTo),
        await sha256(SECRET)
      );
      expect(beginSignUp.mock.calls[0]?.[0]).toMatchObject({ provider, returnTo });
      expect(beginSignUp.mock.calls[0]?.[0].vercelJa4).toBe(
        readFails ? undefined : 'vercel_digest'
      );
    }
  );

  it('consumes the browser JA4 signal once on email proof and falls back to live request JA4 after OAuth step-up', async () => {
    const returnTo = webReturnTo();
    const row = pending({
      provider: 'email',
      method: 'email_code',
      turnstilePassed: true,
      returnTo,
      vercelJa4: 'vercel_digest',
    });
    const browserCookie = await signalCookie(returnTo);
    const create = vi.fn(async () => ({
      outcome: 'step_up' as const,
      methods: ['google' as const],
    }));
    const beginSignUp = vi.fn<ProviderSignInStore['beginSignUp']>(async () => ({
      id: 'oauth-pending',
      secret: SECRET,
    }));
    // One-shot consume semantics: email redemption already consumed the signal, so a second read
    // during OAuth step-up returns undefined (create falls back to Cloudflare ja4Of(request)).
    const readJa4 = vi.fn(async () => undefined);
    const { methods } = methodsWith(
      {
        readSignUp: async () => row,
        readFlow: readFlowFor(returnTo),
        localSignInOwner: async () => undefined,
        beginSignUp,
      },
      {
        create,
        resolve: async () => ({ outcome: 'missing' }),
        turnstile: async () => 'passed',
        signupJa4: { bind: async () => false, read: readJa4 },
      }
    );
    const stepUp = await handleSignUpRequest(
      postRequest({ id: row.id }, `${cookieFor(row.id)}; ${browserCookie}`, '198.51.100.91'),
      '/signin/create',
      methods
    );
    expect(await stepUp?.text()).toContain(
      `/signin/oauth/google/start?return_to=${encodeURIComponent(returnTo)}`
    );
    expect(stepUp?.headers.get('Set-Cookie')).not.toContain('__Host-uts_sja4_');
    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({ provider: 'email', ja4: 'vercel_digest' })
    );

    const state = 'S'.repeat(43);
    const cookie = `${flowCookieName(await sha256(state))}=${SECRET}; ${browserCookie}`;
    const callback = await finishFlow(
      new Request(`${ISSUER}/signin/oauth/google/callback`, { headers: { Cookie: cookie } }),
      methods,
      'google',
      state,
      identity(row.email)
    );
    expect(callback.headers.get('Location')).toBe('/signin/create?id=oauth-pending');
    expect(readJa4).toHaveBeenCalledTimes(1);
    expect(beginSignUp).toHaveBeenCalledWith(
      expect.not.objectContaining({ vercelJa4: expect.anything() })
    );
  });

  it('answers a terminal page when no Turnstile check is configured', async () => {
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
    expect(response.status).toBe(503);
    expect(response.headers.get('Location')).toBeNull();
    expect(response.headers.get('Content-Type')).toContain('text/html');
    expect(await response.text()).toContain(
      'New account sign-up is unavailable on this server right now.'
    );
    expect(calls.some(call => call.method === 'beginSignUp')).toBe(false);
  });

  it('answers an unverified provider email by the terminal page, not a create card', async () => {
    const state = 'S'.repeat(43);
    const cookie = `${flowCookieName(await sha256(state))}=${'B'.repeat(43)}`;
    const { methods, calls } = methodsWith(
      {
        readFlow: readFlowFor(webReturnTo()),
        localSignInOwner: async () => undefined,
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
      async () => ({
        status: 'ok',
        identity: {
          subject: 'google-subject',
          email: 'person@example.test',
          emailProven: false,
          workosConnectionId: null,
          workosOrganizationId: null,
          profile: {
            clientId: 'google-client',
            name: 'New Person',
            hostedDomain: 'example.test',
          },
        },
      })
    );
    expect(response.status).toBe(409);
    expect(await response.text()).toContain(
      'This provider did not confirm a verified email address'
    );
    expect(calls.some(call => call.method === 'beginSignUp')).toBe(false);
  });
});

const NO_MAIL = readSignInConfig(signInInput({ ...MAIL, UTS_MAILGUN_DOMAIN: undefined }), config);
const NO_PROVIDERS = readSignInConfig(signInInput({}), config);
const HASH_KEY = new Uint8Array(32).fill(7);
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

  it('ends the card cookie only on a matched terminal answer, never on an unmatched read', async () => {
    const row = pending();
    const { methods } = methodsWith({ readSignUp: async () => null });
    // A card read that matched no pending row ends nothing: the binder it carries may
    // belong to an unrelated in-progress sign-up in another tab.
    const read = await handleSignUpRequest(
      cardRequest(`/signin/create?id=${row.id}`, cookieFor(row.id)),
      '/signin/create',
      methods
    );
    expect(read?.status).toBe(400);
    expect(read?.headers.get('Set-Cookie') ?? '').not.toContain(
      `${signUpCookieName(row.id)}=; Path=/; Max-Age=0`
    );
    // The same-origin create POST is the terminal answer that does end the cookie.
    const created = await handleSignUpRequest(
      postRequest({ id: row.id }, cookieFor(row.id)),
      '/signin/create',
      methods
    );
    expect(created?.status).toBe(400);
    expect(created?.headers.get('Set-Cookie')).toContain(
      `${signUpCookieName(row.id)}=; Path=/; Max-Age=0`
    );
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
      'Creating your account requires verifying this email with one of the sign-in methods below'
    );
    expect(html).not.toContain('already in use');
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
    expect(html).toContain(
      'Creating your account requires additional verification that is not available here'
    );
    expect(html).toContain('This sign-up cannot continue.');
    expect(html).not.toContain('sign-in methods');
    expect(html).not.toContain('already in use');
    expect(html).not.toContain('already exists');
  });

  it('links a locally rate-limited POST back to the same card', async () => {
    const row = pending();
    const ip = '198.51.100.77';
    const { methods } = methodsWith(
      { readSignUp: async () => row },
      { create: async () => ({ outcome: 'retry' }), turnstile: async () => 'passed' }
    );
    for (let attempt = 0; attempt < 30; attempt += 1) {
      const filler = await handleSignUpRequest(
        postRequest({ id: row.id, [TURNSTILE_RESPONSE_FIELD]: 'ok' }, cookieFor(row.id), ip),
        '/signin/create',
        methods
      );
      expect(filler?.status).toBe(503);
    }
    const response = await handleSignUpRequest(
      postRequest({ id: row.id, [TURNSTILE_RESPONSE_FIELD]: 'ok' }, cookieFor(row.id), ip),
      '/signin/create',
      methods
    );
    expect(response?.status).toBe(429);
    expect(Number(response?.headers.get('Retry-After'))).toBeGreaterThan(0);
    expect(response?.headers.get('Set-Cookie')).toBeNull();
    expect(await response?.text()).toContain(`href="/signin/create?id=${row.id}"`);
  });

  it('links a transient row-read failure back to the same card', async () => {
    const row = pending();
    const { methods } = methodsWith(
      {
        readSignUp: async () => {
          throw storeFailure('retryable');
        },
      },
      { create: async () => ({ outcome: 'ready', accountId: 'a' }) }
    );
    const response = await handleSignUpRequest(
      postRequest({ id: row.id }, cookieFor(row.id)),
      '/signin/create',
      methods
    );
    expect(response?.status).toBe(503);
    expect(response?.headers.get('Set-Cookie')).toBeNull();
    expect(await response?.text()).toContain(`href="/signin/create?id=${row.id}"`);
  });

  it('links a transient card GET back to the card but a permanent one to a fresh sign-in', async () => {
    const row = pending();
    const transient = methodsWith({
      readSignUp: async () => {
        throw storeFailure('retryable');
      },
    }).methods;
    const retry = await handleSignUpRequest(
      cardRequest(`/signin/create?id=${row.id}`, cookieFor(row.id)),
      '/signin/create',
      transient
    );
    expect(retry?.status).toBe(503);
    expect(await retry?.text()).toContain(`href="/signin/create?id=${row.id}"`);

    const permanent = methodsWith({
      readSignUp: async () => {
        throw storeFailure('permanent');
      },
    }).methods;
    const stopped = await handleSignUpRequest(
      cardRequest(`/signin/create?id=${row.id}`, cookieFor(row.id)),
      '/signin/create',
      permanent
    );
    expect(stopped?.status).toBe(500);
    const html = (await stopped?.text()) ?? '';
    expect(html).toContain('/users/sign_in');
    expect(html).not.toContain(`href="/signin/create?id=${row.id}"`);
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
});
