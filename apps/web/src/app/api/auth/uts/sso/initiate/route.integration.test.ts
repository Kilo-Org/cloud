jest.mock('@/lib/auth/auth-audit', () => ({
  recordAuthEvent: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/uts-bff/browser-signin-ramp', () => {
  const actual = jest.requireActual<typeof RampModule>(
    '@kilocode/web-shared/lib/uts-bff/browser-signin-ramp'
  );
  return {
    ...actual,
    readBrowserSignInStage: jest.fn(),
    startIsAdmitted: jest.fn(),
    utsBrowserSessionServesAccount: jest.fn(),
  };
});
jest.mock('@kilocode/web-shared/lib/user/server', () => ({
  getBrowserSessionState: jest.fn(),
  getUserFromSessionForCredentialIssuance: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/posthog-feature-flags', () => ({
  readFeatureFlagValue: jest.fn(),
  readFeatureFlagPayload: jest.fn(async () => ({ status: 'ok', payload: null })),
}));

import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { NextRequest } from 'next/server';
import { web_browser_authorities } from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { recordAuthEvent } from '@/lib/auth/auth-audit';
import { browserSessionSetup } from '@kilocode/web-shared/lib/uts-bff/browser-session';
import {
  readBrowserSignInStage,
  startIsAdmitted,
} from '@kilocode/web-shared/lib/uts-bff/browser-signin-ramp';
import { getBrowserSessionState } from '@kilocode/web-shared/lib/user/server';
import {
  createFakeUts,
  generateKiloWebTestKey,
  type FakeUts,
  type KiloWebTestKey,
} from '@kilocode/web-shared/tests/helpers/uts-kilo-web.helper';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import type * as RampModule from '@kilocode/web-shared/lib/uts-bff/browser-signin-ramp';
import { GET as callback } from '../../callback/route';
import { GET as initiate } from './route';

/**
 * The IdP-initiated start and the real browser-session callback: the cookies the initiate route
 * answers with are replayed into the real `completeBrowserSignIn`, and the only stand-in is UTS's
 * `/token` and `/account/browser-sessions/read` HTTP boundary (`createFakeUts`). The browser
 * authority, its continuation and the publication are the real database code.
 */

const CONNECTION = 'conn_01E4ZCR3C56J083X43JQXF3JK5';
const SWITCHES = [
  'UTS_BROWSER_SESSIONS',
  'UTS_KILO_WEB_CLIENT_KEY',
  'UTS_SSO_IDP_INITIATE',
  'VERCEL',
  'VERCEL_ENV',
  'VERCEL_TARGET_ENV',
] as const;

let key: KiloWebTestKey;
let uts: FakeUts;
let prior: Record<string, string | undefined>;

beforeAll(async () => {
  prior = Object.fromEntries(SWITCHES.map(name => [name, process.env[name]]));
  key = await generateKiloWebTestKey();
  process.env.UTS_BROWSER_SESSIONS = 'on';
  process.env.UTS_KILO_WEB_CLIENT_KEY = key.privateJwk;
  process.env.UTS_SSO_IDP_INITIATE = 'on';
  delete process.env.VERCEL;
  delete process.env.VERCEL_TARGET_ENV;
  process.env.VERCEL_ENV = 'development';
});

afterAll(() => {
  for (const name of SWITCHES) {
    // `process.env.VERCEL` is typed as its literal value, so it is restored on its own.
    if (name === 'VERCEL') {
      if (prior[name] === '1') process.env.VERCEL = '1';
      else delete process.env.VERCEL;
      continue;
    }
    const value = prior[name];
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

beforeEach(() => {
  jest.resetAllMocks();
  jest.mocked(recordAuthEvent).mockResolvedValue(undefined);
  jest.mocked(readBrowserSignInStage).mockResolvedValue({ kind: 'complete' });
  jest.mocked(startIsAdmitted).mockResolvedValue(true);
  jest.mocked(getBrowserSessionState).mockResolvedValue({ status: 'signed_out' });
  uts = createFakeUts(key);
  jest.spyOn(globalThis, 'fetch').mockImplementation(uts.fetch);
});

afterEach(() => {
  jest.restoreAllMocks();
});

function setup() {
  const value = browserSessionSetup();
  if (value === null) throw new Error('expected a development browser-session setup');
  return value;
}

function appRequest(url: string, cookie?: string): NextRequest {
  return new NextRequest(url, {
    headers: {
      host: new URL(setup().appOrigin).host,
      ...(cookie === undefined ? {} : { cookie }),
    },
  });
}

function initiateRequest(cookie?: string): NextRequest {
  return appRequest(
    `${setup().appOrigin}/api/auth/uts/sso/initiate?connection_id=${CONNECTION}`,
    cookie
  );
}

/** The `name=value` of a `Set-Cookie` value, as a browser sends it back. */
function cookiePair(setCookie: string): string {
  return setCookie.split(';')[0];
}

/** The PKCE verifier of the transaction cookie the start answered with. */
function verifierOf(transactionCookie: string): string {
  const value = transactionCookie.slice(transactionCookie.indexOf('=') + 1);
  const transaction = JSON.parse(Buffer.from(value, 'base64url').toString('utf8')) as {
    verifier: string;
  };
  return transaction.verifier;
}

/** The callback the browser follows from UTS, carrying the transaction and authority cookies. */
function callbackRequest(
  state: string,
  code: string,
  cookie: string,
  issuer = setup().issuer
): NextRequest {
  return appRequest(
    `${setup().redirectUri}?${new URLSearchParams({ code, state, iss: issuer })}`,
    cookie
  );
}

/** Issues the code for the transaction's own PKCE challenge, as UTS would after the sign-in. */
function issueCodeFor(transactionCookie: string, subject: string): string {
  return uts.issueCode(
    subject,
    setup().redirectUri,
    createHash('sha256').update(verifierOf(transactionCookie)).digest('base64url')
  );
}

test('a fresh unbound browser completes the IdP start and the real callback', async () => {
  const user = await insertTestUser();
  const first = await initiate(initiateRequest());
  expect(first.status).toBe(303);
  const bindingCookie = cookiePair(first.headers.getSetCookie()[0] ?? '');
  expect(bindingCookie).toMatch(/^kilo-web-binding-[0-9a-f]{64}=/);

  const second = await initiate(initiateRequest(bindingCookie));
  expect(second.status).toBe(303);
  const location = new URL(second.headers.get('location') ?? '');
  expect(location.origin).toBe(setup().issuer);
  expect(location.searchParams.get('connection_id')).toBe(CONNECTION);
  const state = location.searchParams.get('state') ?? '';
  const transactionCookie = cookiePair(second.headers.getSetCookie()[0] ?? '');
  expect(transactionCookie).toMatch(/^kilo-web-tx-[A-Za-z0-9_-]{43}=/);

  const response = await callback(
    callbackRequest(
      state,
      issueCodeFor(transactionCookie, user.id),
      `${transactionCookie}; ${bindingCookie}`
    )
  );
  expect(response.status).toBe(303);
  expect(response.headers.get('location')).toBe(`${setup().appOrigin}/`);
  expect(
    response.headers.getSetCookie().some(value => value.startsWith('kilo-web-authority-'))
  ).toBe(true);
  expect(uts.calls).toContainEqual({ path: '/token', status: 200 });
});

test('a recoverable binding is reconciled and completes the real callback', async () => {
  const user = await insertTestUser();
  const binding = randomBytes(32).toString('base64url');
  const bindingHash = createHash('sha256').update(binding).digest('hex');
  const now = Date.now();
  await db.insert(web_browser_authorities).values({
    binding_hash: bindingHash,
    generation: randomUUID(),
    state: 'ended',
    family: null,
    user_id: null,
    credential_hash: null,
    expires_at: new Date(now + 60_000).toISOString(),
    binding_expires_at: new Date(now + 600_000).toISOString(),
    last_end_hash: 'uts-browser-start-recovery',
  });
  const bindingCookie = `kilo-web-binding-${bindingHash}=${binding}`;

  const started = await initiate(initiateRequest(bindingCookie));
  expect(started.status).toBe(303);
  const location = new URL(started.headers.get('location') ?? '');
  expect(location.searchParams.get('connection_id')).toBe(CONNECTION);
  // A tile click is never an explicit reauth: no recovery request rides in the transaction.
  expect(location.searchParams.get('recovery_request')).toBeNull();
  const state = location.searchParams.get('state') ?? '';
  const transactionCookie = cookiePair(started.headers.getSetCookie()[0] ?? '');

  const response = await callback(
    callbackRequest(
      state,
      issueCodeFor(transactionCookie, user.id),
      `${transactionCookie}; ${bindingCookie}`
    )
  );
  expect(response.status).toBe(303);
  expect(response.headers.get('location')).toBe(`${setup().appOrigin}/`);
  expect(
    response.headers.getSetCookie().some(value => value.startsWith('kilo-web-authority-'))
  ).toBe(true);
  expect(uts.calls).toContainEqual({ path: '/token', status: 200 });
});

test('a live authority past its issuer expiry is recovered, expiring its stale cookies', async () => {
  const user = await insertTestUser();
  const binding = randomBytes(32).toString('base64url');
  const bindingHash = createHash('sha256').update(binding).digest('hex');
  const generation = randomUUID();
  const staleGeneration = randomUUID();
  const now = Date.now();
  await db.insert(web_browser_authorities).values({
    binding_hash: bindingHash,
    generation,
    state: 'live',
    family: 'uts',
    user_id: user.id,
    credential_hash: createHash('sha256')
      .update(randomBytes(32).toString('base64url'))
      .digest('hex'),
    expires_at: new Date(now - 60_000).toISOString(),
    binding_expires_at: new Date(now + 600_000).toISOString(),
  });
  const bindingCookie = `kilo-web-binding-${bindingHash}=${binding}`;
  const staleCookie = `kilo-web-authority-${staleGeneration}=${'C'.repeat(43)}`;

  // `readBrowserAuthority` answers `recoverable` (retirement `expired`) for this browser, and the
  // tile click reconciles it to an ended generation before it starts the ordinary sign-in.
  const started = await initiate(initiateRequest(`${bindingCookie}; ${staleCookie}`));
  expect(started.status).toBe(303);
  const location = new URL(started.headers.get('location') ?? '');
  expect(location.searchParams.get('connection_id')).toBe(CONNECTION);
  const state = location.searchParams.get('state') ?? '';
  const transactionCookie = cookiePair(started.headers.getSetCookie()[0] ?? '');
  expect(transactionCookie).toMatch(/^kilo-web-tx-[A-Za-z0-9_-]{43}=/);
  // The answer expires a credential the recovery replaced, so the browser stops sending it.
  expect(
    started.headers
      .getSetCookie()
      .some(
        value =>
          value.startsWith(`kilo-web-authority-${staleGeneration}=`) && value.includes('Max-Age=0')
      )
  ).toBe(true);

  const response = await callback(
    callbackRequest(
      state,
      issueCodeFor(transactionCookie, user.id),
      `${transactionCookie}; ${bindingCookie}`
    )
  );
  expect(response.status).toBe(303);
  expect(response.headers.get('location')).toBe(`${setup().appOrigin}/`);
  expect(
    response.headers.getSetCookie().some(value => value.startsWith('kilo-web-authority-'))
  ).toBe(true);
  expect(uts.calls).toContainEqual({ path: '/token', status: 200 });
});
