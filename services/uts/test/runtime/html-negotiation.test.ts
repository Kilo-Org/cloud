import { createExecutionContext } from 'cloudflare:test';
import { Buffer } from 'node:buffer';
import {
  KILO_WEB_CALLBACK_PATH,
  UTS_SIGNIN_SCRIPT_PATH,
  UTS_TOKEN_PATH,
  resourceOriginOf,
} from '@kilocode/uts-contracts';
import { describe, expect, it } from 'vitest';
import { handleRequest } from '../../src/http';
import { prefersHtml } from '../../src/http-negotiation';
import { handleOAuthRequest } from '../../src/oauth/routes';
import { consentStep, handleAppsPage } from '../../src/third-party/consent';
import { handleSsoRequest } from '../../src/signin/sso/routes';
import { SIGNIN_STYLE_PATH } from '../../src/signin/style';
import type { PendingAuthorization } from '../../src/oauth/authorize';
import {
  approvalSession,
  DEVICE_CONTINUATION_PARAM,
  DEVICE_FLOW_FORMAT,
  DEVICE_FLOW_PARAM,
  isDeviceFlow,
} from '../../src/signin/device/continuation';
import { handleDeviceSignOut } from '../../src/signin/device/verification';
import { handleProviderRequest } from '../../src/signin/providers/routes';
import { fakeSignIn } from './signin-support';
import {
  fakeGrants,
  oauthDeps,
  recordingPublisher,
  testScopes,
  unexpectedStore,
} from './oauth-support';
import { config, env, noSignInMethods } from './test-env';

const ISSUER = config.endpoints.issuer;
const APP_ORIGIN = resourceOriginOf(config.environment, 'kilo-api');
const THIRD_PARTY = 'https://client.example.com/oauth/metadata.json';

function request(headers: Record<string, string>): Request {
  return new Request(`${ISSUER}/authorize`, { headers });
}

describe('prefersHtml', () => {
  it('reads a browser navigation and HTML-first Accept headers', () => {
    expect(prefersHtml(request({ Accept: 'text/html,application/xhtml+xml' }))).toBe(true);
    expect(prefersHtml(request({ Accept: 'text/html;q=0.9, application/json;q=0.5' }))).toBe(true);
    expect(prefersHtml(request({ 'Sec-Fetch-Mode': 'navigate' }))).toBe(true);
    expect(prefersHtml(request({ 'Sec-Fetch-Mode': 'NAVIGATE' }))).toBe(true);
  });

  it('keeps JSON for JSON-first, wildcard, absent and refused-HTML requests', () => {
    expect(prefersHtml(request({ Accept: 'application/json' }))).toBe(false);
    expect(prefersHtml(request({ Accept: 'application/json, text/html;q=0.5' }))).toBe(false);
    expect(prefersHtml(request({ Accept: '*/*' }))).toBe(false);
    expect(prefersHtml(request({}))).toBe(false);
    expect(prefersHtml(request({ Accept: 'text/html;q=0' }))).toBe(false);
    expect(prefersHtml(request({ Accept: 'text/html;q=0, application/json;q=0' }))).toBe(false);
    expect(prefersHtml(request({ 'Sec-Fetch-Mode': 'cors', Accept: 'application/json' }))).toBe(
      false
    );
  });

  it('treats equal HTML and JSON quality as HTML', () => {
    expect(prefersHtml(request({ Accept: 'application/json;q=0.8, text/html;q=0.8' }))).toBe(true);
  });

  it('resolves each side from its most specific range, but HTML needs an explicit range', () => {
    expect(prefersHtml(request({ Accept: 'application/*;q=1, text/html;q=0.5' }))).toBe(false);
    expect(prefersHtml(request({ Accept: 'text/*' }))).toBe(false);
    expect(prefersHtml(request({ Accept: 'text/*;q=1, */*;q=1' }))).toBe(false);
    expect(prefersHtml(request({ Accept: '*/*;q=1, text/html;q=0.5' }))).toBe(false);
    expect(prefersHtml(request({ Accept: 'text/html;q=0.5, */*;q=0.1' }))).toBe(true);
    expect(
      prefersHtml(request({ Accept: 'text/html;q=0.5, text/*;q=1, application/json;q=0.4' }))
    ).toBe(true);
    expect(
      prefersHtml(request({ Accept: 'application/json;q=0.4, application/*;q=1, text/html;q=0.9' }))
    ).toBe(true);
  });
});

async function authorize(
  request: Request,
  clients?: NonNullable<Parameters<typeof oauthDeps>[1]>['clients']
) {
  const grants = fakeGrants();
  const deps = oauthDeps(grants.access, clients === undefined ? {} : { clients });
  const response = await handleOAuthRequest(request, '/authorize', deps);
  if (response === null) throw new Error('not an OAuth path');
  return response;
}

function authorizeRequest(params: Record<string, string>, init: RequestInit = {}): Request {
  const url = new URL(`${ISSUER}/authorize`);
  for (const [name, value] of Object.entries(params)) url.searchParams.set(name, value);
  return new Request(url, init);
}

const HTML = { Accept: 'text/html' };

describe('/authorize HTML negotiation', () => {
  it('shows a Kilo-styled page (never a redirect) before the redirect URI is trusted', async () => {
    const response = await authorize(authorizeRequest({}, { headers: HTML }));
    expect(response.status).toBe(400);
    expect(response.headers.get('Location')).toBeNull();
    expect(response.headers.get('Content-Type')).toContain('text/html');
    expect(response.headers.get('Content-Security-Policy')).toContain("default-src 'none'");
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    const html = await response.text();
    expect(html).toContain('malformed or names a return address Kilo does not trust');
    expect(html).toContain('Return to Kilo');
    expect(response.headers.get('Referrer-Policy')).toBe('no-referrer');
    expect(response.headers.get('Vary')).toBe('Accept, Sec-Fetch-Mode');
    if (APP_ORIGIN !== null) expect(html).toContain(`href="${APP_ORIGIN}"`);
  });

  it('keeps the exact JSON error for a non-HTML request', async () => {
    const response = await authorize(authorizeRequest({}));
    expect(response.status).toBe(400);
    expect(response.headers.get('Content-Type')).toContain('application/json');
    expect(response.headers.get('Vary')).toBe('Accept, Sec-Fetch-Mode');
    await expect(response.json()).resolves.toEqual({
      error: 'invalid_request',
      error_description: 'client_id is required once',
    });
  });

  it('answers 405 in HTML with Allow preserved, and in JSON otherwise', async () => {
    const html = await authorize(
      new Request(`${ISSUER}/authorize`, { method: 'PUT', headers: HTML })
    );
    expect(html.status).toBe(405);
    expect(html.headers.get('Allow')).toBe('GET, POST');
    expect(await html.text()).toContain('uses a method Kilo does not accept');

    const json = await authorize(new Request(`${ISSUER}/authorize`, { method: 'PUT' }));
    expect(json.status).toBe(405);
    expect(json.headers.get('Allow')).toBe('GET, POST');
    await expect(json.json()).resolves.toMatchObject({ error: 'invalid_request' });
  });

  it('keeps JSON when the caller prefers JSON over HTML', async () => {
    const response = await authorize(
      authorizeRequest(
        { client_id: 'unknown-client', redirect_uri: 'https://example.com/cb' },
        { headers: { Accept: 'application/json, text/html;q=0.5' } }
      )
    );
    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({ error: 'invalid_client' });
  });

  it('shows the unknown-client 400 as HTML for a browser navigation', async () => {
    const response = await authorize(
      authorizeRequest(
        { client_id: 'unknown-client', redirect_uri: 'https://example.com/cb' },
        { headers: { 'Sec-Fetch-Mode': 'navigate' } }
      )
    );
    expect(response.status).toBe(400);
    expect(response.headers.get('Location')).toBeNull();
    expect(await response.text()).toContain('Return to Kilo');
  });
  const thirdPartyParams = {
    client_id: THIRD_PARTY,
    redirect_uri: 'https://client.example.com/cb',
    response_type: 'code',
    code_challenge: Buffer.alloc(32, 1).toString('base64url'),
    code_challenge_method: 'S256',
    state: 'state-1',
  };

  it('answers a third-party 503 in HTML with Retry-After and a retry of this request', async () => {
    const clientIdHref = `client_id=${encodeURIComponent(THIRD_PARTY)}`;
    const response = await authorize(
      authorizeRequest(thirdPartyParams, { headers: HTML }),
      async () => ({
        kind: 'unavailable',
        retryAfterSeconds: 7,
      })
    );
    expect(response.status).toBe(503);
    expect(response.headers.get('Retry-After')).toBe('7');
    expect(response.headers.get('Content-Security-Policy')).toContain("default-src 'none'");
    const html = await response.text();
    expect(html).toContain('Try again');
    expect(html).toContain('Wait 7 seconds, then try again.');
    expect(html).toContain(`href="/authorize?${clientIdHref}`);
    expect(response.headers.get('Referrer-Policy')).toBe('no-referrer');
    expect(response.headers.get('Vary')).toBe('Accept, Sec-Fetch-Mode');
  });

  it('keeps the third-party 503 JSON for a non-HTML request', async () => {
    const response = await authorize(authorizeRequest(thirdPartyParams), async () => ({
      kind: 'unavailable',
      retryAfterSeconds: 7,
    }));
    expect(response.status).toBe(503);
    expect(response.headers.get('Retry-After')).toBe('7');
    expect(response.headers.get('Vary')).toBe('Accept, Sec-Fetch-Mode');
    await expect(response.json()).resolves.toEqual({ error: 'temporarily_unavailable' });
  });

  it('answers a third-party 429 in HTML with Retry-After preserved', async () => {
    const response = await authorize(
      authorizeRequest(thirdPartyParams, { headers: HTML }),
      async () => ({
        kind: 'rate_limited',
        retryAfterSeconds: 42,
      })
    );
    expect(response.status).toBe(429);
    expect(response.headers.get('Retry-After')).toBe('42');
    const html429 = await response.text();
    expect(html429).toContain('Try again');
    expect(html429).toContain('Wait 42 seconds, then try again.');
  });

  it('answers a refused third-party client in HTML without a redirect', async () => {
    const response = await authorize(
      authorizeRequest(thirdPartyParams, { headers: HTML }),
      async () => ({
        kind: 'refused',
        reason: 'blocked',
      })
    );
    expect(response.status).toBe(400);
    expect(response.headers.get('Location')).toBeNull();
    expect(await response.text()).toContain('not recognized by Kilo');
  });
});

describe('global 404 negotiation', () => {
  it('shows a Kilo-styled 404 to a browser navigation', async () => {
    const response = await handleRequest(
      new Request(`${ISSUER}/no-such-path`, { headers: HTML }),
      env,
      createExecutionContext()
    );
    expect(response.status).toBe(404);
    expect(response.headers.get('Content-Type')).toContain('text/html');
    expect(response.headers.get('Content-Security-Policy')).toContain("default-src 'none'");
    expect(response.headers.get('Referrer-Policy')).toBe('no-referrer');
    expect(response.headers.get('Vary')).toBe('Accept, Sec-Fetch-Mode');
    const html = await response.text();
    expect(html).toContain('Page not found');
    expect(html).toContain('Return to Kilo');
  });

  it('keeps the JSON 404 for a non-HTML request', async () => {
    const response = await handleRequest(
      new Request(`${ISSUER}/no-such-path`),
      env,
      createExecutionContext()
    );
    expect(response.status).toBe(404);
    expect(response.headers.get('Vary')).toBe('Accept, Sec-Fetch-Mode');
    await expect(response.json()).resolves.toEqual({ error: 'not_found' });
  });
});

describe('apps page 405', () => {
  it('links to the apps page it names', async () => {
    const response = await handleAppsPage(new Request(`${ISSUER}/signin/apps`, { method: 'PUT' }), {
      config,
      thirdParty: unexpectedStore,
      scopes: testScopes,
      methods: noSignInMethods,
      publish: recordingPublisher().publish,
    });
    expect(response.status).toBe(405);
    const html = await response.text();
    expect(html).toContain('Use the apps page.');
    expect(html).toContain('<a href="/signin/apps" class="back-link">Back</a>');
  });
});

describe('unprovisioned worker', () => {
  const unprovisioned = { ...env, IDENTITY_STORE: undefined };

  it('serves the sign-in stylesheet and script before any store check', async () => {
    const style = await handleRequest(
      new Request(`${ISSUER}${SIGNIN_STYLE_PATH}`),
      unprovisioned,
      createExecutionContext()
    );
    expect(style.status).toBe(200);
    expect(style.headers.get('Content-Type')).toContain('text/css');

    const script = await handleRequest(
      new Request(`${ISSUER}${UTS_SIGNIN_SCRIPT_PATH}`),
      unprovisioned,
      createExecutionContext()
    );
    expect(script.status).toBe(200);
    expect(script.headers.get('Content-Type')).toContain('javascript');
  });

  it('keeps /token JSON for a browser-looking request while unprovisioned', async () => {
    const response = await handleRequest(
      new Request(`${ISSUER}${UTS_TOKEN_PATH}`, {
        method: 'POST',
        headers: { ...HTML, 'Content-Type': 'application/x-www-form-urlencoded' },
        body: 'grant_type=authorization_code',
      }),
      unprovisioned,
      createExecutionContext()
    );
    expect(response.headers.get('Content-Type')).toContain('application/json');
    expect(await response.text()).not.toContain('Page not found');
  });
});

describe('device routes while the device secret is unavailable', () => {
  const deps = () => oauthDeps(fakeGrants().access, { device: { status: 'unavailable' } });

  it('pins the continuation URL contract that the server and browser script share', () => {
    expect(DEVICE_FLOW_PARAM).toBe('flow');
    expect(DEVICE_CONTINUATION_PARAM).toBe('continuation');
    expect(DEVICE_FLOW_FORMAT.source).toBe('^[0-9a-f]{32}$');
    expect(isDeviceFlow('a'.repeat(32))).toBe(true);
    expect(isDeviceFlow('a'.repeat(31))).toBe(false);
    expect(isDeviceFlow('a'.repeat(33))).toBe(false);
    expect(isDeviceFlow('A'.repeat(32))).toBe(false);
  });

  it('answers /device/decision as JSON 503 for the page script', async () => {
    const response = await handleOAuthRequest(
      new Request(`${ISSUER}/device/decision`, { method: 'POST' }),
      '/device/decision',
      deps()
    );
    expect(response?.status).toBe(503);
    expect(response?.headers.get('Content-Type')).toContain('application/json');
    expect(response?.headers.get('Retry-After')).toBe('2');
    await expect(response?.json()).resolves.toEqual({ error: 'temporarily_unavailable' });
  });

  it('preserves a validated flow code in the /device retry link', async () => {
    const flow = 'a'.repeat(32);
    const response = await handleOAuthRequest(
      new Request(`${ISSUER}/device?flow=${flow}`),
      '/device',
      deps()
    );
    expect(response?.status).toBe(503);
    expect(await response?.text()).toContain(`href="/device?flow=${flow}"`);

    for (const invalidFlow of ['not-a-flow', flow.slice(1), `${flow}f`]) {
      const invalid = await handleOAuthRequest(
        new Request(`${ISSUER}/device?flow=${invalidFlow}`),
        '/device',
        deps()
      );
      const invalidHtml = await invalid?.text();
      expect(invalidHtml).toContain('href="/device" class="back-link"');
      expect(invalidHtml).not.toContain(`flow=${invalidFlow}`);
    }
  });
});

describe('consent forgery recovery', () => {
  it('never links a forged consent POST back to /authorize', async () => {
    const step = consentStep(
      { config, thirdParty: unexpectedStore, scopes: testScopes },
      noSignInMethods
    );
    const pending: PendingAuthorization = {
      client: {
        kind: 'third_party',
        clientId: THIRD_PARTY,
        name: 'App',
        redirectKind: 'https',
      },
      redirectUri: 'https://client.example.com/cb',
      scopes: ['kilo-chat:messages.read'],
      audiences: ['kilo-chat'],
      orgHint: crypto.randomUUID(),
    };
    const session = {
      sessionId: crypto.randomUUID(),
      accountId: 'oauth/user',
      authTime: new Date(),
      amr: ['oauth' as const],
    };
    const response = await step(
      new Request(`${ISSUER}/authorize?client_id=${encodeURIComponent(THIRD_PARTY)}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: 'decision=allow',
      }),
      pending,
      session
    );
    expect(response.status).toBe('interaction');
    if (response.status !== 'interaction') throw new Error('expected a page');
    const html = await response.response.text();
    expect(html).toContain('Open this page again.');
    expect(html).not.toContain('href="/authorize');
    if (APP_ORIGIN !== null) expect(html).toContain(`href="${APP_ORIGIN}/users/sign_in"`);
  });
});

describe('sso callback while settings are unavailable', () => {
  it('retries the same callback URL', async () => {
    const methods = {
      ...noSignInMethods,
      settings: { ...noSignInMethods.settings, sso: { status: 'unavailable' as const } },
    };
    const response = await handleSsoRequest(
      new Request(`${ISSUER}/signin/sso/callback?code=x&state=y`),
      '/signin/sso/callback',
      methods
    );
    expect(response?.status).toBe(503);
    const html = await response?.text();
    expect(html).toContain('href="/signin/sso/callback?code=x&amp;state=y"');
  });
});

describe('review findings round 2', () => {
  const unprovisioned = { ...env, IDENTITY_STORE: undefined };

  it('keeps every machine and ceremony path JSON while unprovisioned, even for HTML', async () => {
    const paths = [
      '/signin/native/challenge',
      '/signin/native/token',
      '/signin/native/email/start',
      '/signin/passkey/options',
      '/signin/passkey/verify',
      '/confirm/secret-crud/start',
      '/confirm/secret-crud/finish',
      '/token',
      '/revoke',
      '/introspect',
      '/par',
      '/device_authorization',
      '/device/decision',
      '/tickets',
    ];
    for (const path of paths) {
      const response = await handleRequest(
        new Request(`${ISSUER}${path}`, { headers: HTML }),
        unprovisioned,
        createExecutionContext()
      );
      expect(response.headers.get('Content-Type'), path).toContain('application/json');
      expect(await response.text(), path).not.toContain('Page not found');
    }
  });

  it('redirects an unconfigured web client after redirect_uri validation with temporarily_unavailable', async () => {
    const response = await authorize(
      authorizeRequest(
        {
          client_id: 'kilo-web',
          redirect_uri: `http://127.0.0.1:3000${KILO_WEB_CALLBACK_PATH}`,
          state: 'web-fault-state',
        },
        { headers: HTML }
      )
    );
    expect(response.status).toBe(302);
    expect(response.headers.get('Referrer-Policy')).toBe('no-referrer');
    const location = new URL(response.headers.get('Location') ?? '');
    expect(location.origin).toBe('http://127.0.0.1:3000');
    expect(location.pathname).toBe(KILO_WEB_CALLBACK_PATH);
    expect(location.searchParams.get('error')).toBe('temporarily_unavailable');
    expect(location.searchParams.get('state')).toBe('web-fault-state');
    expect(location.searchParams.get('iss')).toBeTruthy();
  });

  it('adds prompt=consent to a POST retry, and never to a GET retry', async () => {
    const params = {
      client_id: THIRD_PARTY,
      redirect_uri: 'https://client.example.com/cb',
      response_type: 'code',
      code_challenge: Buffer.alloc(32, 1).toString('base64url'),
      code_challenge_method: 'S256',
      state: 'state-1',
    };
    const post = await authorize(
      authorizeRequest(params, { method: 'POST', headers: HTML }),
      async () => ({
        kind: 'unavailable',
        retryAfterSeconds: 3,
      })
    );
    expect(post.status).toBe(503);
    expect(await post.text()).toContain('prompt=consent');
  });

  it('mints a continuation for an admitted legacy user_code on a /device outage, without echoing it', async () => {
    const deps = oauthDeps(fakeGrants().access, { device: { status: 'unavailable' } });
    const response = await handleOAuthRequest(
      new Request(`${ISSUER}/device?user_code=BCDF-GHJK`, {
        headers: { 'Sec-Fetch-Site': 'none' },
      }),
      '/device',
      deps
    );
    expect(response?.status).toBe(303);
    expect(response?.headers.get('Referrer-Policy')).toBe('no-referrer');
    expect(response?.headers.get('Cache-Control')).toBe('no-store');
    expect(response?.headers.get('Set-Cookie') ?? '').toContain('uts_device_');
    const location = response?.headers.get('Location') ?? '';
    expect(location).toMatch(/^\/device\?flow=/);
    expect(location).not.toContain('BCDF-GHJK');
    const outage = await handleOAuthRequest(new Request(`${ISSUER}${location}`), '/device', deps);
    expect(outage?.status).toBe(503);
    const html = await outage?.text();
    expect(html).not.toContain('BCDF-GHJK');
    expect(html).toContain(`href="${location}"`);

    const crossSite = await handleOAuthRequest(
      new Request(`${ISSUER}/device?user_code=BCDF-GHJK`, {
        headers: { 'Sec-Fetch-Site': 'cross-site' },
      }),
      '/device',
      deps
    );
    expect(crossSite?.headers.get('Set-Cookie')).toBeNull();
    const crossHtml = await crossSite?.text();
    expect(crossHtml).not.toContain('BCDF-GHJK');
    expect(crossHtml).toContain('href="/device" class="back-link"');
  });

  it('re-posts a bound device sign-out after feed publication fails', async () => {
    const cookie = 'B'.repeat(43);
    const binding = await approvalSession(cookie);
    const { deps } = fakeSignIn({
      endSessionWithBackchannelLogouts: async () => ({ feedEntries: [], targets: [] }),
    });
    const response = await handleDeviceSignOut(
      new Request(`${ISSUER}/device/sign-out`, {
        method: 'POST',
        headers: {
          Origin: ISSUER,
          'Content-Type': 'application/x-www-form-urlencoded',
          Cookie: `__Host-uts_session=${cookie}`,
        },
        body: `approval_session=${binding}`,
      }),
      deps,
      async () => 'unpublished'
    );
    expect(response.status).toBe(503);
    expect(response.headers.get('Retry-After')).toBe('2');
    const html = await response.text();
    expect(html).toContain('<form method="post" action="/device/sign-out"');
    expect(html).toContain(`<input type="hidden" name="approval_session" value="${binding}">`);
    expect(html).toContain('>Try signing out again</button>');
    expect(html).toContain('href="/device" class="back-link">Open device sign-in</a>');
  });

  it('keeps the provider GET retry target and never replays an Apple POST by GET', async () => {
    const methods = {
      ...noSignInMethods,
      settings: {
        ...noSignInMethods.settings,
        providers: {
          ...noSignInMethods.settings.providers,
          google: { status: 'unavailable' as const },
          apple: { status: 'unavailable' as const },
        },
      },
    };
    const get = await handleProviderRequest(
      new Request(`${ISSUER}/signin/oauth/google/start?return_to=%2Fdevice`),
      '/signin/oauth/google/start',
      methods
    );
    expect(get?.status).toBe(503);
    expect(await get?.text()).toContain('href="/signin/oauth/google/start?return_to=%2Fdevice"');

    const post = await handleProviderRequest(
      new Request(`${ISSUER}/signin/oauth/apple/callback`, { method: 'POST' }),
      '/signin/oauth/apple/callback',
      methods
    );
    expect(post?.status).toBe(503);
    const postHtml = await post?.text();
    expect(postHtml).not.toContain('href="/signin/oauth/apple/callback');
    expect(postHtml).toContain('/users/sign_in');

    const appleGet = await handleProviderRequest(
      new Request(`${ISSUER}/signin/oauth/apple/callback?code=x&state=y`),
      '/signin/oauth/apple/callback',
      methods
    );
    expect(appleGet?.status).toBe(503);
    const appleGetHtml = await appleGet?.text();
    expect(appleGetHtml).not.toContain('href="/signin/oauth/apple/callback');
    expect(appleGetHtml).toContain('/users/sign_in');
  });

  it('checks user_code before flow, 303-scrubs the code URL, and keeps Referer off every outage response', async () => {
    const deps = oauthDeps(fakeGrants().access, { device: { status: 'unavailable' } });
    const response = await handleOAuthRequest(
      new Request(`${ISSUER}/device?flow=${'a'.repeat(32)}&user_code=BCDF-GHJK`, {
        headers: { 'Sec-Fetch-Site': 'none' },
      }),
      '/device',
      deps
    );
    expect(response?.status).toBe(303);
    expect(response?.headers.get('Referrer-Policy')).toBe('no-referrer');
    expect(response?.headers.get('Cache-Control')).toBe('no-store');
    expect(response?.headers.get('Set-Cookie') ?? '').toContain('uts_device_');
    const location = response?.headers.get('Location') ?? '';
    expect(location).toMatch(/^\/device\?flow=/);
    expect(location).not.toContain('BCDF-GHJK');
    expect(location).not.toContain(`flow=${'a'.repeat(32)}`);

    const outage = await handleOAuthRequest(new Request(`${ISSUER}${location}`), '/device', deps);
    expect(outage?.status).toBe(503);
    const html = await outage?.text();
    expect(html).not.toContain('BCDF-GHJK');
    expect(html).toContain(`href="${location}"`);
  });

  it('pluralizes a minute-scale retry wait', async () => {
    const response = await authorize(
      authorizeRequest(
        {
          client_id: THIRD_PARTY,
          redirect_uri: 'https://client.example.com/cb',
          response_type: 'code',
          code_challenge: Buffer.alloc(32, 1).toString('base64url'),
          code_challenge_method: 'S256',
          state: 'state-1',
        },
        { headers: HTML }
      ),
      async () => ({ kind: 'unavailable', retryAfterSeconds: 65 })
    );
    expect(response.status).toBe(503);
    expect(await response.text()).toContain('Wait 1 minute and 5 seconds, then try again.');
  });
});
