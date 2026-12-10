import { createExecutionContext } from 'cloudflare:test';
import { Buffer } from 'node:buffer';
import { resourceOriginOf } from '@kilocode/uts-contracts';
import { describe, expect, it } from 'vitest';
import { handleRequest } from '../../src/http';
import { prefersHtml } from '../../src/http-negotiation';
import { handleOAuthRequest } from '../../src/oauth/routes';
import { handleAppsPage } from '../../src/third-party/consent';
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
    expect(html).toContain('This sign-in request cannot continue.');
    expect(html).toContain('Return to Kilo');
    if (APP_ORIGIN !== null) expect(html).toContain(`href="${APP_ORIGIN}"`);
  });

  it('keeps the exact JSON error for a non-HTML request', async () => {
    const response = await authorize(authorizeRequest({}));
    expect(response.status).toBe(400);
    expect(response.headers.get('Content-Type')).toContain('application/json');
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
    expect(await html.text()).toContain('This sign-in request cannot continue.');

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
    expect(response.status).toBe(401);
    await expect(response.json()).resolves.toMatchObject({ error: 'invalid_client' });
  });

  it('shows the unknown-client 401 as HTML for a browser navigation', async () => {
    const response = await authorize(
      authorizeRequest(
        { client_id: 'unknown-client', redirect_uri: 'https://example.com/cb' },
        { headers: { 'Sec-Fetch-Mode': 'navigate' } }
      )
    );
    expect(response.status).toBe(401);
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
    expect(html).toContain(`href="${ISSUER}/authorize?${clientIdHref}`);
  });

  it('keeps the third-party 503 JSON for a non-HTML request', async () => {
    const response = await authorize(authorizeRequest(thirdPartyParams), async () => ({
      kind: 'unavailable',
      retryAfterSeconds: 7,
    }));
    expect(response.status).toBe(503);
    expect(response.headers.get('Retry-After')).toBe('7');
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
    expect(await response.text()).toContain('Try again');
  });

  it('answers a refused third-party client in HTML without a redirect', async () => {
    const response = await authorize(
      authorizeRequest(thirdPartyParams, { headers: HTML }),
      async () => ({
        kind: 'refused',
        reason: 'blocked',
      })
    );
    expect(response.status).toBe(401);
    expect(response.headers.get('Location')).toBeNull();
    expect(await response.text()).toContain('This sign-in request cannot continue.');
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
