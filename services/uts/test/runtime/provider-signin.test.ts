import { createExecutionContext } from 'cloudflare:test';
import {
  KILO_API_UTS_SCOPES,
  UTS_OPENAI_WEB_CONNECT_STATE_PREFIX,
  UTS_SIGNIN_CHOICE_PARAM,
} from '@kilocode/uts-contracts';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { handleRequest } from '../../src/http';
import { hkdfSync } from 'node:crypto';
import {
  approvalSession,
  deviceRenewalReturnTo,
  newContinuation,
  sealedReturnPath,
} from '../../src/signin/device/continuation';
import { handleDevicePage } from '../../src/signin/device/verification';
import type { EmailSignIn } from '../../src/signin/email/delivery';
import {
  CLEARED_MAILBOX_PROOF,
  issueMailboxProof,
  issueMailboxRecovery,
} from '../../src/signin/email/recovery';
import type { SignInEmail } from '../../src/signin/email/mailer';
import { handleEmailRequest } from '../../src/signin/email/routes';
import {
  type SignInMethods,
  finishFlow,
  flowCookieName,
  flowSecrets,
  lazyImportRefusal,
  signInChoices,
} from '../../src/signin/flows';
import { CLI_ORG_INVALID_SSO_DESCRIPTION, signInHandoff } from '../../src/signin/handoff';
import { requiresReauthentication } from '../../src/signin/reauthentication';
import { anonymousWriteRetryAfter } from '../../src/signin/limits';
import { signInPage, signUpStepUpPage } from '../../src/signin/pages';
import type { PendingAuthorization } from '../../src/oauth/authorize';
import { s256Challenge } from '../../src/oauth/pkce';
import { handleOAuthRequest } from '../../src/oauth/routes';
import type { ConsentStep } from '../../src/third-party/consent';
import type { BrowserSession, CliOrgPreflight } from '../../src/signin/store';
import { SESSION_COOKIE } from '../../src/signin/session';
import type { CompleteFlowResult, EmailLinkInput } from '../../src/signin/providers/store';
import type { OrgAuthority } from '../../src/sso-authority/ports';
import { readSignInConfig } from '../../src/signin/providers/config';
import type { ProviderFailure } from '../../src/signin/providers/exchange';
import { SIGNIN_SCRIPT_URL } from '../../src/signin/script';
import { SIGNIN_STYLE_PATH, SIGNIN_STYLE_URL } from '../../src/signin/style';
import { envSettings, signInInput } from '../secrets-support';
import { handleProviderRequest } from '../../src/signin/providers/routes';
import type { ProviderSignInStore } from '../../src/signin/providers/store';
import { idpConfirmationBinding } from '../../src/signin/requests';
import { handleSsoRequest, startSso } from '../../src/signin/sso/routes';
import { runWithTraceContext } from '../../src/trace';
import { base64url, sha256 } from '../../src/token/credentials';
import { deviceDeps, fakeSignIn } from './signin-support';
import { fakeGrants, oauthDeps, storeFailure } from './oauth-support';
import { config, env } from './test-env';

/**
 * The sign-in routes of providers, SSO and email against a recording store: what each request
 * stores, the cookies and redirects it answers with, and the requests it refuses before any
 * statement runs.
 */

const ISSUER = config.endpoints.issuer;
const HASH_KEY = 'A'.repeat(43);

it('takes the same browser account through target WorkOS before binding CLI organization consent', async () => {
  const orgId = crypto.randomUUID();
  const activation = crypto.randomUUID();
  const issuerAccount = 'oauth/expected-account';
  const before: BrowserSession = {
    sessionId: crypto.randomUUID(),
    accountId: issuerAccount,
    amr: ['passkey'],
    authTime: new Date(),
  };
  const after: BrowserSession = { ...before, sessionId: crypto.randomUUID(), amr: ['sso'] };
  const callback = 'http://127.0.0.1:4100/callback';
  const query = new URLSearchParams({
    client_id: 'kilo-cli',
    org: orgId,
    scope: KILO_API_UTS_SCOPES.permissionPolicyRead,
    state: 'cli-state',
  });
  const original = `/authorize?${query.toString()}`;
  const pending: PendingAuthorization = {
    client: {
      kind: 'first_party',
      redirectKind: 'loopback',
      clientClass: 'desktop',
      clientId: 'kilo-cli',
      name: 'Kilo CLI',
    },
    redirectUri: callback,
    orgHint: orgId,
    audiences: ['kilo-api'],
    scopes: [KILO_API_UTS_SCOPES.permissionPolicyRead],
  };
  const oldCookie = `${SESSION_COOKIE}=${'B'.repeat(43)}`;
  const request = (path: string, cookie: string, confirmation?: string, origin = ISSUER) =>
    new Request(new URL(path, ISSUER), {
      headers: { Cookie: cookie, Origin: origin, 'CF-Connecting-IP': '203.0.113.221' },
      ...(confirmation === undefined ? {} : { method: 'POST', body: confirmation }),
    });
  const binding = async (response: Response) => {
    const html = await response.text();
    return /name="confirmation" value="([^"]+)"/.exec(html)?.[1] ?? '';
  };
  let preflight: CliOrgPreflight = { kind: 'needs_sso', activation, session: before };
  const signIn = fakeSignIn({ cliOrgPreflight: async () => preflight });
  const { methods, calls } = methodsWith({
    startFlow: async () => ({ outcome: 'started', workosConnectionId: 'conn_target' }),
    readFlow: async () => ({
      intent: 'sign_in',
      returnTo: original,
      connection: 'conn_target',
      organization: 'org_target',
      appOrganizationId: orgId,
    }),
    completeFlow: async () => ({
      outcome: 'signed_in',
      returnTo: original,
      signedIn: {
        accountId: issuerAccount,
        sessionId: after.sessionId,
        accountCreated: false,
        methodLinked: false,
        authTime: new Date(),
        amr: ['oauth'] as const,
      },
    }),
    ssoAuthorityOf: async () => ({
      kind: 'ok',
      appOrganizationId: orgId,
      orgName: 'Example',
      workosOrganizationId: 'org_target',
      workosConnectionIds: ['conn_target'],
      workosConnectionId: 'conn_target',
      verifiedDomains: ['example.org'],
      enforcement: 'required',
    }),
  });
  const resolve = vi.fn();
  const handoff = signInHandoff({ ...signIn.deps, methods: { ...methods, resolve } }, null);
  const pre = await handoff(request(original, oldCookie), pending);
  if (pre.status !== 'interaction') throw new Error('expected SSO card');
  const html = await pre.response.clone().text();
  expect(html).toContain('Continue with SSO');
  expect(html).not.toContain('confirm-app-form');
  expect(calls).toEqual([]);
  const ssoBinding = new URLSearchParams({ confirmation: await binding(pre.response) }).toString();
  await handoff(request(original, oldCookie, ssoBinding, 'https://other.example'), pending);
  expect(calls).toEqual([]);
  const start = await handoff(request(original, oldCookie, ssoBinding), pending);
  if (start.status !== 'interaction') throw new Error('expected WorkOS continuation');
  const workosHtml = await start.response.text();
  const workosUrl = /<meta http-equiv="refresh" content="0;url=([^"]+)">/.exec(workosHtml)?.[1];
  const workos = new URL(workosUrl?.replaceAll('&amp;', '&') ?? 'about:blank');
  expect(workos.searchParams.get('connection')).toBe('conn_target');
  expect(calls[0]).toMatchObject({
    method: 'startFlow',
    input: {
      intent: { cliOrgSso: { orgId, activation, sessionId: before.sessionId } },
      ssoDomain: null,
    },
  });
  const flowCookie = setCookies(start.response)[0].split(';')[0];
  const finished = await finishFlow(
    request('/signin/sso/callback', `${oldCookie}; ${flowCookie}`),
    { ...methods, resolve },
    'workos',
    workos.searchParams.get('state'),
    async ({ verifier }) => {
      expect(base64url(await sha256(verifier))).toBe(workos.searchParams.get('code_challenge'));
      return {
        status: 'ok',
        identity: {
          subject: 'workos-subject',
          workosConnectionId: 'conn_target',
          workosOrganizationId: 'org_target',
          email: 'work@example.org',
          emailProven: false,
        },
      };
    }
  );
  expect(finished.status).toBe(303);
  expect(resolve).not.toHaveBeenCalled();
  expect(calls[1]).toMatchObject({
    method: 'completeFlow',
    input: { cliOrgSso: { orgId, activation, sessionId: before.sessionId } },
  });
  const resumed = finished.headers.get('Location') ?? '';
  const newCookie = setCookies(finished)[0].split(';')[0];
  preflight = { kind: 'eligible', hasSelectedProof: true, session: after };
  const refused = { status: 'refused', error: 'access_denied' };
  expect(await handoff(request(resumed, oldCookie), pending)).toEqual(refused);
  expect(
    await handoff(request(resumed.replace('cli-state', 'different-state'), newCookie), pending)
  ).toEqual(refused);
  const consent = await handoff(request(resumed, newCookie), pending);
  if (consent.status !== 'interaction') throw new Error('expected bound consent');
  expect(await consent.response.clone().text()).toContain('confirm-app-form');
  const confirmation = await binding(consent.response);
  const consentBody = new URLSearchParams({ confirmation }).toString();
  expect(
    await handoff(request(resumed, newCookie, `${consentBody}&decision=deny`), pending)
  ).toEqual({ status: 'denied' });
  expect(await handoff(request(resumed, newCookie, ssoBinding), pending)).toEqual(refused);
  expect(await handoff(request(resumed, newCookie, consentBody), pending)).toMatchObject({
    status: 'approved',
    approval: { accountId: issuerAccount, browserSessionId: after.sessionId, orgId },
  });
  preflight = { kind: 'needs_sso', session: after, activation: crypto.randomUUID() };
  expect(await handoff(request(resumed, newCookie, consentBody), pending)).toEqual(refused);

  const cancelledUrl = `/signin/sso/callback?${new URLSearchParams({ error: 'access_denied', state: workos.searchParams.get('state') ?? '' }).toString()}`;
  const cancelled = await handleSsoRequest(
    request(cancelledUrl, `${oldCookie}; ${flowCookie}`),
    '/signin/sso/callback',
    methods
  );
  expect(cancelled?.status).toBe(303);
  expect(setCookies(cancelled ?? Response.error())).not.toEqual(
    expect.arrayContaining([expect.stringMatching(/^__Host-uts_session=/)])
  );
  const denial = cancelled?.headers.get('Location') ?? '';
  expect(await handoff(request(denial, oldCookie), pending)).toEqual({ status: 'denied' });
  expect(
    await handoff(request(denial.replace('denied.', 'verified.'), oldCookie), pending)
  ).toEqual(refused);
});

it('refuses invalid organization SSO with actionable non-identifying guidance', async () => {
  const orgId = crypto.randomUUID();
  const pending: PendingAuthorization = {
    client: {
      kind: 'first_party',
      redirectKind: 'loopback',
      clientClass: 'desktop',
      clientId: 'kilo-cli',
      name: 'Kilo CLI',
    },
    redirectUri: 'http://127.0.0.1:4100/callback',
    orgHint: orgId,
    audiences: ['kilo-api'],
    scopes: [KILO_API_UTS_SCOPES.permissionPolicyRead],
  };
  const signIn = fakeSignIn({
    cliOrgPreflight: async () => ({ kind: 'invalid_sso' as const }),
  });
  const handoff = signInHandoff(signIn.deps, null);
  const cookie = `${SESSION_COOKIE}=${'B'.repeat(43)}`;
  const result = await handoff(
    new Request(new URL(`/authorize?client_id=kilo-cli&org=${orgId}&state=cli-state`, ISSUER), {
      headers: { Cookie: cookie },
    }),
    pending
  );
  expect(result).toEqual({
    status: 'refused',
    error: 'server_error',
    description: CLI_ORG_INVALID_SSO_DESCRIPTION,
  });
  expect(CLI_ORG_INVALID_SSO_DESCRIPTION).toBe(
    'organization SSO is misconfigured; ask an organization admin to verify the organization has one active SSO connection and a verified domain'
  );
  expect(CLI_ORG_INVALID_SSO_DESCRIPTION).not.toContain(orgId);
});

it('re-renders a CLI SSO confirmation whose activation hash predates the deploy', async () => {
  const orgId = crypto.randomUUID();
  const mirrorActivation = crypto.randomUUID();
  const localActivation = crypto.randomUUID();
  const before: BrowserSession = {
    sessionId: crypto.randomUUID(),
    accountId: 'oauth/expected-account',
    amr: ['passkey'],
    authTime: new Date(),
  };
  const callback = 'http://127.0.0.1:4100/callback';
  const requestPath = `/authorize?${new URLSearchParams({
    client_id: 'kilo-cli',
    org: orgId,
    scope: KILO_API_UTS_SCOPES.permissionPolicyRead,
    state: 'cli-state',
  }).toString()}`;
  const pending: PendingAuthorization = {
    client: {
      kind: 'first_party',
      redirectKind: 'loopback',
      clientClass: 'desktop',
      clientId: 'kilo-cli',
      name: 'Kilo CLI',
    },
    redirectUri: callback,
    orgHint: orgId,
    audiences: ['kilo-api'],
    scopes: [KILO_API_UTS_SCOPES.permissionPolicyRead],
  };
  const oldCookie = `${SESSION_COOKIE}=${'B'.repeat(43)}`;
  const request = (confirmation?: string) =>
    new Request(new URL(requestPath, ISSUER), {
      headers: { Cookie: oldCookie, Origin: ISSUER, 'CF-Connecting-IP': '203.0.113.221' },
      ...(confirmation === undefined ? {} : { method: 'POST', body: confirmation }),
    });
  const confirmationOf = async (response: Response) =>
    /name="confirmation" value="([^"]+)"/.exec(await response.text())?.[1] ?? '';
  let preflight: CliOrgPreflight = {
    kind: 'needs_sso',
    activation: mirrorActivation,
    session: before,
  };
  const signIn = fakeSignIn({ cliOrgPreflight: async () => preflight });
  const { methods, calls } = methodsWith({
    startFlow: async () => ({ outcome: 'started', workosConnectionId: 'conn_target' }),
  });
  const handoff = signInHandoff({ ...signIn.deps, methods }, null);

  // A PR 2a worker rendered the form: its confirmation token hashes the mirror activation.
  const rendered = await handoff(request(), pending);
  if (rendered.status !== 'interaction') throw new Error('expected SSO card');
  const stale = await confirmationOf(rendered.response);
  // The POST runs on PR 2b, which derives its own marker: the token no longer matches, and the
  // current form comes back instead of a terminal refusal, without approving anything.
  preflight = { kind: 'needs_sso', activation: localActivation, session: before };
  const recovered = await handoff(
    request(new URLSearchParams({ confirmation: stale }).toString()),
    pending
  );
  if (recovered.status !== 'interaction') throw new Error('expected the current SSO card');
  const fresh = await confirmationOf(recovered.response);
  expect(fresh).not.toBe(stale);
  expect(fresh).not.toBe('');
  expect(calls).toEqual([]);
  // Submitting the re-rendered confirmation starts the organization's SSO flow.
  const started = await handoff(
    request(new URLSearchParams({ confirmation: fresh }).toString()),
    pending
  );
  expect(started.status).toBe('interaction');
  expect(calls[0]).toMatchObject({
    method: 'startFlow',
    input: {
      intent: { cliOrgSso: { orgId, activation: localActivation, sessionId: before.sessionId } },
    },
  });
});

it('separates an unverified mailbox from unavailable sign-up and masks a collision', async () => {
  const destination = `/authorize?${new URLSearchParams({
    client_id: 'kilo-web',
    redirect_uri: 'http://localhost:3201/api/auth/uts/callback',
  }).toString()}`;
  const email = 'matched-user@example.test';
  const missing = lazyImportRefusal('missing', destination, email, false, 'unverified_email');
  expect(missing.status).toBe(409);
  expect(missing.headers.get('Location')).toBeNull();
  expect(missing.headers.get('Content-Type')).toContain('text/html');
  const page = await missing.text();
  expect(page).toContain(
    'This provider did not confirm a verified email address, so we cannot create a Kilo account from this sign-in.'
  );
  expect(page).toContain(
    'href="/authorize?client_id=kilo-web&amp;redirect_uri=http%3A%2F%2Flocalhost%3A3201%2Fapi%2Fauth%2Futs%2Fcallback"'
  );
  const unavailable = lazyImportRefusal('missing', destination, email, false, 'signup_unavailable');
  expect(unavailable.status).toBe(503);
  expect(unavailable.headers.get('Location')).toBeNull();
  expect(await unavailable.text()).toContain(
    'New account sign-up is unavailable on this server right now.'
  );
  const collision = lazyImportRefusal('email_in_use', destination, email);
  expect(collision.status).toBe(409);
  const html = await collision.text();
  expect(html).toContain('Sign in with a method that account already uses');
  expect(html).not.toContain('email link');
  expect(html).not.toContain(email);
  const providerCollision = lazyImportRefusal(
    'email_in_use',
    destination,
    email,
    false,
    'signup_unavailable',
    false,
    'google'
  );
  expect(providerCollision.status).toBe(409);
  expect(await providerCollision.text()).toContain('an email link to m…@example.test');
  expect(lazyImportRefusal('missing', destination).status).toBe(503);
});

type Call = { method: keyof ProviderSignInStore; input: unknown };
type ProviderFixture = Partial<ProviderSignInStore> &
  Pick<SignInMethods, 'ssoDispatchOf' | 'ssoConnectionCard' | 'ssoAuthorityOf'>;

function methodsWith(
  implementation: ProviderFixture,
  mail: SignInEmail[] = [],
  email: EmailSignIn = {
    status: 'on',
    hashKey: new Uint8Array(32),
    delivery: {
      kind: 'recording',
      mailer: async message => {
        mail.push(message);
        return 'sent';
      },
    },
  }
) {
  const calls: Call[] = [];
  const record =
    <Input, Output>(method: keyof ProviderSignInStore, run?: (input: Input) => Promise<Output>) =>
    async (input: Input): Promise<Output> => {
      calls.push({ method, input });
      if (run === undefined) throw new Error(`unexpected ${method} call`);
      return await run(input);
    };
  const store: ProviderSignInStore = {
    startFlow: record('startFlow', implementation.startFlow),
    readFlow:
      implementation.readFlow ??
      (async () => {
        throw new Error('unexpected readFlow call');
      }),
    // Not recorded: every callback that reaches the provider counts its exchange; a test that
    // checks the count passes one, and the rest find the flow's attempt available.
    reserveExchangeAttempt: implementation.reserveExchangeAttempt ?? (async () => true),
    consumeFlow: async (stateHash, binderHash, provider) => {
      calls.push({ method: 'consumeFlow', input: { stateHash, binderHash, provider } });
      if (implementation.consumeFlow === undefined) throw new Error('unexpected consumeFlow call');
      return await implementation.consumeFlow(stateHash, binderHash, provider);
    },
    // A callback compares a renewal's bound session with this read; the default finds none.
    readRenewalSession: implementation.readRenewalSession ?? (async () => null),
    completeFlow: record('completeFlow', implementation.completeFlow),
    localSignInOwner:
      implementation.localSignInOwner ??
      (async () => {
        throw new Error('unexpected localSignInOwner call');
      }),
    startEmail: record('startEmail', implementation.startEmail),
    settleEmailStart: implementation.settleEmailStart ?? (async () => undefined),
    verifyEmailCode: record('verifyEmailCode', implementation.verifyEmailCode),
    readRecoveryDeadline: record('readRecoveryDeadline', implementation.readRecoveryDeadline),
    finishResolvedEmail: record('finishResolvedEmail', implementation.finishResolvedEmail),
    completeEmailLink: record('completeEmailLink', implementation.completeEmailLink),
    consumeEmailChallenge: async (id, method) => {
      calls.push({ method: 'consumeEmailChallenge', input: { id, method } });
      if (implementation.consumeEmailChallenge === undefined)
        throw new Error('unexpected consumeEmailChallenge call');
      return await implementation.consumeEmailChallenge(id, method);
    },
    readEmailLink: record('readEmailLink', implementation.readEmailLink),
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
  const ssoAuthorityOf =
    implementation.ssoAuthorityOf ??
    (implementation.ssoConnectionCard === undefined
      ? async (): Promise<OrgAuthority | null> => ({ kind: 'absent' })
      : undefined);
  const methods: SignInMethods = {
    config,
    settings: readSignInConfig(
      signInInput({
        SIGNIN_GOOGLE_CLIENT_ID: 'google-client',
        SIGNIN_GOOGLE_CLIENT_SECRET: 'google-secret',
        SIGNIN_APPLE_CLIENT_ID: 'apple-client',
        SIGNIN_APPLE_TEAM_ID: 'TEAM',
        SIGNIN_WORKOS_CLIENT_ID: 'client_workos',
        SIGNIN_WORKOS_API_KEY: 'sk_test',
        SIGNIN_EMAIL_HASH_KEY: HASH_KEY,
      }),
      config
    ),
    store: work => work(store),
    email,
    ssoDispatchOf: implementation.ssoDispatchOf ?? (async () => 'none'),
    ...(implementation.ssoConnectionCard === undefined
      ? {}
      : { ssoConnectionCard: implementation.ssoConnectionCard }),
    ...(ssoAuthorityOf === undefined ? {} : { ssoAuthorityOf }),
  };
  return { methods, calls };
}

/** The cookies a response sets; each is a `__Host-` cookie without `Expires`, so this split holds. */
function setCookies(response: Response): string[] {
  return (response.headers.get('Set-Cookie') ?? '').split(/,\s*(?=__Host-)/);
}

/** The registered callback of `kilo-web` in the test pool's development environment. */
const WEB_CALLBACK = 'http://localhost:3000/api/auth/uts/callback';
const FOREIGN_CALLBACK = 'https://evil.example/api/auth/uts/callback';
const CLI_RETURN_TO = `/authorize?${new URLSearchParams({
  client_id: 'kilo-cli',
  redirect_uri: 'http://127.0.0.1:4100/callback',
}).toString()}`;

/** A `kilo-web` authorization request, as a sign-in's `returnTo`. */
function webReturnTo(redirectUri = WEB_CALLBACK): string {
  const query = new URLSearchParams({
    client_id: 'kilo-web',
    redirect_uri: redirectUri,
    response_type: 'code',
    state: 's-1',
  });
  return `/authorize?${query.toString()}`;
}

/** The whole policy of a page without a passkey ceremony, with `formAction` as its sources. */
function pagePolicy(formAction: string): string {
  return `default-src 'none'; script-src 'self'; connect-src 'self'; img-src 'self'; style-src 'self'; form-action ${formAction}; base-uri 'none'; frame-ancestors 'none'`;
}

/**
 * Holds every `<script>` of a page to its emitted `Content-Security-Policy`: each needs a `src`
 * (the policy has no nonce or hash, so an inline script would be blocked) whose origin the
 * effective `script-src` allows, `'self'` for this origin.
 */
function expectScriptsAllowed(html: string, policy: string | null) {
  const directives = new Map(
    (policy ?? '')
      .split(';')
      .map(directive => directive.trim().split(/\s+/))
      .filter(([name]) => name !== '')
      .map(([name, ...sources]) => [name, sources])
  );
  const sources = directives.get('script-src') ?? directives.get('default-src') ?? [];
  const tags = [...html.matchAll(/<script\b([^>]*)>/g)];
  expect(tags.length).toBeGreaterThan(0);
  for (const [, attributes] of tags) {
    const src = /\bsrc="([^"]+)"/.exec(attributes)?.[1];
    if (src === undefined) throw new Error('an inline script, which the policy blocks');
    const origin = new URL(src, ISSUER).origin;
    const allowed =
      (origin === new URL(ISSUER).origin && sources.includes("'self'")) || sources.includes(origin);
    expect(allowed, `script-src allows ${src}`).toBe(true);
  }
}

/** The `name=value` of a `Set-Cookie` value, as a browser sends it back. */
function cookiePair(setCookie: string): string {
  return setCookie.split(';')[0];
}

/** The cookie of a continuation of the code BCDFGHJK (src/signin/device/continuation.ts). */
const CONTINUATION_COOKIE =
  /^__Host-uts_device_([0-9a-f]{32})=BCDFGHJK; Path=\/; Max-Age=600; Secure; HttpOnly; SameSite=Lax$/;

const SEALED_DEVICE_RETURN = /^\/device\?continuation=[A-Za-z0-9_-]{50}$/;

afterEach(() => vi.restoreAllMocks());

describe('provider routes', () => {
  it('stores a flow and redirects to the provider with the binder cookie', async () => {
    const { methods, calls } = methodsWith({
      startFlow: async () => ({ outcome: 'started', workosConnectionId: null }),
    });
    const response = await handleProviderRequest(
      new Request(
        `${ISSUER}/signin/oauth/google/start?return_to=%2Fauthorize%3Fclient_id%3Dkilo-cli`
      ),
      '/signin/oauth/google/start',
      methods
    );
    expect(response?.status).toBe(303);
    const location = new URL(response?.headers.get('Location') ?? '');
    expect(location.origin).toBe('https://accounts.google.com');
    expect(location.searchParams.get('redirect_uri')).toBe(
      `${ISSUER}/signin/oauth/google/callback`
    );
    const state = location.searchParams.get('state') ?? '';
    const [cookie] = setCookies(response ?? new Response());
    expect(cookie).toMatch(
      new RegExp(
        `^${flowCookieName(await sha256(state))}=[A-Za-z0-9_-]{43}; Path=/; Max-Age=600; Secure; HttpOnly; SameSite=None$`
      )
    );
    expect(calls).toMatchObject([
      {
        method: 'startFlow',
        input: {
          provider: 'google',
          intent: { kind: 'sign_in' },
          returnTo: '/authorize?client_id=kilo-cli',
        },
      },
    ]);
  });

  describe('a request for a new authentication', () => {
    const REAUTH_RETURN = `/authorize?${new URLSearchParams({
      client_id: 'https://client.example.com/oauth/client.json',
      scope: 'openid',
      prompt: 'login',
    }).toString()}`;
    const state = 'S'.repeat(43);
    const signedIn = {
      sessionId: crypto.randomUUID(),
      accountId: 'a',
      accountCreated: false,
      methodLinked: false,
      authTime: new Date(),
      amr: ['oauth'] as const,
    };
    const flowOf = (returnTo: string, startedAt: Date) => ({
      intent: 'sign_in' as const,
      returnTo,
      connection: null,
      organization: null,
      appOrganizationId: null,
      startedAt,
    });
    const callback = async (cookies = '') =>
      new Request(`${ISSUER}/signin/oauth/google/callback?code=c&state=${state}`, {
        headers: {
          Cookie: `${flowCookieName(await sha256(state))}=${'B'.repeat(43)}${cookies}`,
        },
      });
    const identity = {
      subject: 'g-1',
      email: null,
      emailProven: false,
      workosConnectionId: null,
      workosOrganizationId: null,
    };

    const reauthSettings = readSignInConfig(
      signInInput({
        SIGNIN_ANACONDA_CLIENT_ID: 'anaconda-client',
        SIGNIN_ANACONDA_CLIENT_SECRET: 'anaconda-secret',
        SIGNIN_GOOGLE_CLIENT_ID: 'google-client',
        SIGNIN_GOOGLE_CLIENT_SECRET: 'google-secret',
        SIGNIN_GITHUB_CLIENT_ID: 'github-client',
        SIGNIN_GITHUB_CLIENT_SECRET: 'github-secret',
      }),
      config
    );

    it.each([
      ['prompt=login', { prompt: 'login' }],
      ['max_age=3600', { max_age: '3600' }],
    ] as const)(
      'still asks for one at %s after a silent sign-in that returned elsewhere',
      async (_, fields) => {
        const clientId = 'https://client.example.com/oauth/client.json';
        const redirectUri = 'https://client.example.com/callback';
        const url = `${ISSUER}/authorize?${new URLSearchParams({
          client_id: clientId,
          redirect_uri: redirectUri,
          response_type: 'code',
          code_challenge: await s256Challenge('V'.repeat(43)),
          code_challenge_method: 'S256',
          scope: 'openid',
          ...fields,
        }).toString()}`;
        const browser: { session: BrowserSession | null } = { session: null };
        const { methods, calls } = methodsWith({
          readFlow: async () => flowOf('/signin/done', new Date()),
          completeFlow: async input => {
            // What the store writes: a new session, dated proven only as the callback states.
            browser.session = {
              sessionId: crypto.randomUUID(),
              accountId: 'a',
              amr: ['oauth'],
              authTime: new Date(Date.now() + 1),
              provenAuthTime: input.provenAuthTime ?? null,
            };
            return { outcome: 'signed_in', returnTo: '/signin/done', signedIn };
          },
        });
        const signIn = {
          ...fakeSignIn({ readSession: async () => browser.session }).deps,
          methods: { ...methods, emailHashKey: new Uint8Array(32) },
        };
        const consent: ConsentStep = async (_request, _pending, session) => ({
          status: 'approved',
          approval: {
            clientKind: 'third_party',
            consentId: crypto.randomUUID(),
            accountId: session.accountId,
            browserSessionId: session.sessionId,
            authTime: session.authTime,
            provenAuthTime: session.provenAuthTime,
            amr: session.amr,
            orgId: null,
          },
        });
        const grants = fakeGrants({
          issueCode: async () => ({ outcome: 'issued', orgRole: null }),
        });
        const cookies: string[] = [];
        const authorize = async () => {
          const response = await handleOAuthRequest(
            new Request(url, { headers: { Cookie: cookies.join('; ') } }),
            '/authorize',
            oauthDeps(grants.access, {
              signIn,
              handoff: signInHandoff(signIn, consent),
              clients: async () => ({
                kind: 'client',
                client: {
                  clientId,
                  name: 'OIDC client',
                  redirectUris: [redirectUri],
                  authorizationCode: true,
                  deviceGrant: false,
                },
              }),
            })
          );
          if (response === null) throw new Error('/authorize is not served');
          return response;
        };

        const first = await authorize();
        expect(first.status).toBe(200);
        const stamp = first.headers.get('Set-Cookie');
        if (stamp !== null) cookies.push(cookiePair(stamp));

        // In another tab, GitHub signs in from its own old session.
        const finished = await finishFlow(await callback(), methods, 'github', state, async () => ({
          status: 'ok',
          identity,
        }));
        expect(finished.status).toBe(303);
        expect(calls.at(-1)?.input).not.toHaveProperty('provenAuthTime');
        cookies.push(`${SESSION_COOKIE}=${'D'.repeat(43)}`);

        const reloaded = await authorize();
        expect(reloaded.status).toBe(200);
        expect(await reloaded.text()).toContain('Sign in or create an account');
        expect(grants.calls).toEqual([]);

        // The same session with a proven authentication completes the request.
        const stored = browser.session;
        if (stored === null) throw new Error('no session was stored');
        browser.session = { ...stored, provenAuthTime: stored.authTime };
        const approved = await authorize();
        expect(approved.status).toBe(302);
        expect(grants.calls.map(({ method }) => method)).toEqual(['issueCode']);
      }
    );

    it('dates an SSO sign-in as proven only when its flow asked for a new one', async () => {
      let returnTo = REAUTH_RETURN;
      const { methods, calls } = methodsWith({
        readFlow: async () => flowOf(returnTo, new Date()),
        completeFlow: async () => ({ outcome: 'signed_in', returnTo, signedIn }),
      });
      const identityOf = async () => ({ status: 'ok' as const, identity });
      const before = Date.now();
      await finishFlow(await callback(), methods, 'workos', state, identityOf);
      returnTo = '/signin/done';
      await finishFlow(await callback(), methods, 'workos', state, identityOf);
      const [forced, silent] = calls.filter(call => call.method === 'completeFlow');
      const { provenAuthTime } = z.object({ provenAuthTime: z.date() }).parse(forced?.input);
      expect(provenAuthTime.getTime()).toBeGreaterThanOrEqual(before);
      expect(silent?.input).not.toHaveProperty('provenAuthTime');
    });

    it('reaches the provider and the SSO connection as prompt=login', async () => {
      const { methods } = methodsWith({
        startFlow: async input => ({
          outcome: 'started',
          workosConnectionId: input.provider === 'workos' ? 'conn_1' : null,
        }),
      });
      const query = new URLSearchParams({ return_to: REAUTH_RETURN }).toString();
      const anaconda = await handleProviderRequest(
        new Request(`${ISSUER}/signin/oauth/anaconda/start?${query}`, {
          headers: { 'CF-Connecting-IP': '198.51.100.201' },
        }),
        '/signin/oauth/anaconda/start',
        { ...methods, settings: reauthSettings }
      );
      const params = new URL(anaconda?.headers.get('Location') ?? '').searchParams;
      expect([params.get('prompt'), params.get('max_age')]).toEqual(['login', '0']);

      const sso = await handleSsoRequest(
        new Request(`${ISSUER}/signin/sso/start`, {
          method: 'POST',
          headers: {
            Origin: ISSUER,
            'Content-Type': 'application/x-www-form-urlencoded',
            'CF-Connecting-IP': '198.51.100.202',
          },
          body: new URLSearchParams({ email: 'person@corp.example', return_to: REAUTH_RETURN }),
        }),
        '/signin/sso/start',
        methods
      );
      const html = (await sso?.text()) ?? '';
      const target = /<meta http-equiv="refresh" content="0;url=([^"]+)">/.exec(html)?.[1] ?? '';
      expect(new URL(target.replaceAll('&amp;', '&')).searchParams.get('prompt')).toBe('login');
    });

    it('neither offers nor starts a provider that cannot prove one', async () => {
      const { methods, calls } = methodsWith({
        startFlow: async () => ({ outcome: 'started', workosConnectionId: null }),
      });
      const withGitHub: SignInMethods = { ...methods, settings: reauthSettings };
      const offered = (returnTo: string) =>
        signInChoices(withGitHub, new Request(`${ISSUER}${returnTo}`), returnTo).providers;
      expect(offered('/signin/done')).toHaveLength(3);
      expect(offered(REAUTH_RETURN)).toEqual([expect.objectContaining({ provider: 'anaconda' })]);

      const start = (returnTo: string) =>
        handleProviderRequest(
          new Request(
            `${ISSUER}/signin/oauth/github/start?${new URLSearchParams({ return_to: returnTo }).toString()}`,
            { headers: { 'CF-Connecting-IP': '198.51.100.203' } }
          ),
          '/signin/oauth/github/start',
          withGitHub
        );
      const refused = await start(REAUTH_RETURN);
      expect(refused?.status).toBe(403);
      expect(await refused?.text()).toContain('This request needs a new sign-in');
      expect(calls).toEqual([]);
      expect((await start('/signin/done'))?.status).toBe(303);
    });

    it('asks for an authentication newer than the flow, and opens no session without one', async () => {
      const startedAt = new Date(Date.now() - 30_000);
      let returnTo = REAUTH_RETURN;
      const { methods, calls } = methodsWith({
        readFlow: async () => flowOf(returnTo, startedAt),
        completeFlow: async () => ({ outcome: 'signed_in', returnTo, signedIn }),
      });
      const asked: (Date | undefined)[] = [];
      const stale = await finishFlow(await callback(), methods, 'google', state, async secrets => {
        asked.push(secrets.reauthenticatedSince);
        return {
          status: 'failed',
          failure: { kind: 'stale', reason: 'id_token_auth_time_stale' },
        };
      });
      expect(stale.status).toBe(403);
      expect(await stale.text()).toContain('This request needs a new sign-in');
      expect(stale.headers.get('Set-Cookie') ?? '').not.toMatch(/__Host-uts_session=[A-Za-z0-9]/);
      expect(calls).toEqual([]);

      returnTo = '/authorize?client_id=kilo-cli';
      const plain = await finishFlow(await callback(), methods, 'google', state, async secrets => {
        asked.push(secrets.reauthenticatedSince);
        return { status: 'ok', identity };
      });
      expect(plain.status).toBe(303);
      expect(asked).toEqual([startedAt, undefined]);
    });

    it('names the session the browser already holds, so the sign-in replaces it', async () => {
      const { methods, calls } = methodsWith({
        readFlow: async () => flowOf('/signin/done', new Date()),
        completeFlow: async () => ({ outcome: 'signed_in', returnTo: '/signin/done', signedIn }),
      });
      const held = 'D'.repeat(43);
      const identityOf = async () => ({ status: 'ok' as const, identity });
      const request = await callback(`; ${SESSION_COOKIE}=${held}`);
      await finishFlow(request, methods, 'google', state, identityOf);
      await finishFlow(await callback(), methods, 'google', state, identityOf);
      const [replacing, first] = calls.filter(call => call.method === 'completeFlow');
      expect(replacing?.input).toMatchObject({ replacedSessionTokenHash: await sha256(held) });
      expect(first?.input).not.toHaveProperty('replacedSessionTokenHash');
    });
  });

  it('keeps a step-up device flow through the provider start and callback', async () => {
    const flowId = 'ab'.repeat(16);
    const returnTo = `/device?flow=${flowId}`;
    let started: string | undefined;
    const { methods, calls } = methodsWith({
      startFlow: async input => {
        started = input.returnTo;
        return { outcome: 'started', workosConnectionId: null };
      },
      readFlow: async () => ({
        intent: 'sign_in',
        returnTo: started ?? returnTo,
        connection: null,
        organization: null,
        appOrganizationId: null,
      }),
      completeFlow: async () => ({
        outcome: 'signed_in',
        returnTo: started ?? returnTo,
        signedIn: {
          sessionId: crypto.randomUUID(),
          accountId: 'a',
          accountCreated: false,
          methodLinked: false,
          authTime: new Date(),
          amr: ['oauth'] as const,
        },
      }),
    });
    // The rendered step-up tile carries the device continuation.
    const html = await signUpStepUpPage({ providers: ['google'], returnTo }).text();
    const href = /href="(\/signin\/oauth\/google\/start\?[^"]+)"/.exec(html)?.[1] ?? '';
    expect(href).toContain(encodeURIComponent(returnTo));
    // The provider route keeps it instead of stripping the query to bare /device.
    const start = await handleProviderRequest(
      new Request(`${ISSUER}${href}`, { headers: { 'CF-Connecting-IP': '198.51.100.99' } }),
      '/signin/oauth/google/start',
      methods
    );
    expect(start?.status).toBe(303);
    expect(started).toBe(returnTo);
    expect(calls.find(call => call.method === 'startFlow')?.input).toMatchObject({ returnTo });
    const state = new URL(start?.headers.get('Location') ?? '').searchParams.get('state') ?? '';
    const [startCookie] = setCookies(start ?? new Response());
    const cookie = cookiePair(startCookie ?? '');
    // The callback returns to the same device flow, so the page still reads its code.
    const callback = await finishFlow(
      new Request(`${ISSUER}/signin/oauth/google/callback`, { headers: { Cookie: cookie } }),
      methods,
      'google',
      state,
      async () => ({
        status: 'ok',
        identity: {
          subject: 'g-1',
          email: null,
          emailProven: false,
          workosConnectionId: null,
          workosOrganizationId: null,
        },
      })
    );
    expect(callback.status).toBe(303);
    expect(callback.headers.get('Location')).toBe(returnTo);
  });

  it('serves no route for a provider that is not configured, and 500 for a partial one', async () => {
    const { methods } = methodsWith({});
    expect(
      await handleProviderRequest(
        new Request(`${ISSUER}/signin/oauth/github/start`),
        '/signin/oauth/github/start',
        methods
      )
    ).toBeNull();
    const partial = await handleProviderRequest(
      new Request(`${ISSUER}/signin/oauth/apple/start`),
      '/signin/oauth/apple/start',
      methods
    );
    expect(partial?.status).toBe(500);
  });

  it('refuses a callback without the binder before any provider or store call', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const { methods, calls } = methodsWith({});
    const response = await handleProviderRequest(
      new Request(`${ISSUER}/signin/oauth/google/callback?code=c&state=${'S'.repeat(43)}`),
      '/signin/oauth/google/callback',
      methods
    );
    expect(response?.status).toBe(400);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(calls).toEqual([]);
  });

  it('verifies state and binder on a cancelled provider callback and links back to the stored return', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const readFlow = vi.fn(async () => ({
      intent: 'sign_in' as const,
      returnTo: '/signin/done',
      connection: null,
      organization: null,
      appOrganizationId: null,
    }));
    const { methods } = methodsWith({
      startFlow: async () => ({ outcome: 'started', workosConnectionId: null }),
      readFlow,
    });
    const start = await handleProviderRequest(
      new Request(`${ISSUER}/signin/oauth/google/start?return_to=%2Fsignin%2Fdone`),
      '/signin/oauth/google/start',
      methods
    );
    const state = new URL(start?.headers.get('Location') ?? '').searchParams.get('state') ?? '';
    const [startCookie] = setCookies(start ?? new Response());
    const cookie = cookiePair(startCookie ?? '');
    const response = await handleProviderRequest(
      new Request(`${ISSUER}/signin/oauth/google/callback?error=access_denied&state=${state}`, {
        headers: { Cookie: cookie },
      }),
      '/signin/oauth/google/callback',
      methods
    );
    expect(response?.status).toBe(400);
    const html = (await response?.text()) ?? '';
    expect(html).toContain('<a href="/signin/done" class="back-link">Back</a>');
    expect(setCookies(response ?? new Response()).join()).toContain(
      `${flowCookieName(await sha256(state))}=; Path=/; Max-Age=0`
    );
    expect(readFlow).toHaveBeenCalledTimes(1);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('relays Web standalone OpenAI connect callbacks to Web /auth/openai/callback with allowlisted params only', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const { methods: base, calls } = methodsWith({});
    const prodConfig = { ...config, environment: 'production' as const };
    const methods: SignInMethods = {
      ...base,
      config: prodConfig,
      settings: readSignInConfig(
        signInInput({
          SIGNIN_OPENAI_CLIENT_ID: 'oaiapp_test',
          SIGNIN_OPENAI_CLIENT_SECRET: 'openai-secret',
          SIGNIN_EMAIL_HASH_KEY: HASH_KEY,
        }),
        prodConfig
      ),
    };
    const webState = `${UTS_OPENAI_WEB_CONNECT_STATE_PREFIX}${'A'.repeat(43)}`;

    // 1. Happy path with code + iss + extra untrusted query param (stripped)
    const relayed = await handleProviderRequest(
      new Request(
        `${ISSUER}/signin/oauth/openai/callback?code=auth-code-1&state=${webState}&iss=https%3A%2F%2Fauth.openai.com&evil=drop-me`
      ),
      '/signin/oauth/openai/callback',
      methods
    );
    expect(relayed?.status).toBe(303);
    expect(relayed?.headers.get('Cache-Control')).toBe('no-store');
    expect(relayed?.headers.get('Referrer-Policy')).toBe('no-referrer');
    const location = new URL(relayed?.headers.get('Location') ?? '');
    expect(location.origin).toBe('https://app.kilo.ai');
    expect(location.pathname).toBe('/auth/openai/callback');
    expect(location.searchParams.get('code')).toBe('auth-code-1');
    expect(location.searchParams.get('state')).toBe(webState);
    expect(location.searchParams.get('iss')).toBe('https://auth.openai.com');
    expect(location.searchParams.get('evil')).toBeNull();
    expect(calls).toEqual([]);
    expect(fetchSpy).not.toHaveBeenCalled();

    // 2. Provider error callback relays error + error_description cleanly
    const errorRelayed = await handleProviderRequest(
      new Request(
        `${ISSUER}/signin/oauth/openai/callback?error=access_denied&error_description=User+cancelled&state=${webState}`
      ),
      '/signin/oauth/openai/callback',
      methods
    );
    expect(errorRelayed?.status).toBe(303);
    const errLoc = new URL(errorRelayed?.headers.get('Location') ?? '');
    expect(errLoc.origin).toBe('https://app.kilo.ai');
    expect(errLoc.pathname).toBe('/auth/openai/callback');
    expect(errLoc.searchParams.get('error')).toBe('access_denied');
    expect(errLoc.searchParams.get('error_description')).toBe('User cancelled');
    expect(errLoc.searchParams.get('state')).toBe(webState);

    // 3. Relays even while UTS STS secrets are unavailable (Web exchanges the code itself)
    const unavailableMethods: SignInMethods = {
      ...methods,
      settings: readSignInConfig(
        { vars: { SIGNIN_OPENAI_CLIENT_ID: 'oaiapp_test' }, secrets: { status: 'unavailable' } },
        prodConfig
      ),
    };
    const duringStsOutage = await handleProviderRequest(
      new Request(`${ISSUER}/signin/oauth/openai/callback?code=c2&state=${webState}`),
      '/signin/oauth/openai/callback',
      unavailableMethods
    );
    expect(duringStsOutage?.status).toBe(303);
    expect(duringStsOutage?.headers.get('Location')).toBe(
      `https://app.kilo.ai/auth/openai/callback?code=c2&state=${webState}`
    );

    // 3b. Relays even when UTS's own OpenAI sign-in provider is off, while regular UTS states stay 404 (null)
    const offMethods: SignInMethods = {
      ...methods,
      settings: readSignInConfig(signInInput({}), prodConfig),
    };
    const whileProviderOff = await handleProviderRequest(
      new Request(`${ISSUER}/signin/oauth/openai/callback?code=c3&state=${webState}`),
      '/signin/oauth/openai/callback',
      offMethods
    );
    expect(whileProviderOff?.status).toBe(303);
    expect(whileProviderOff?.headers.get('Location')).toBe(
      `https://app.kilo.ai/auth/openai/callback?code=c3&state=${webState}`
    );
    const utsStateWhileOff = await handleProviderRequest(
      new Request(`${ISSUER}/signin/oauth/openai/callback?code=c3&state=${'S'.repeat(43)}`),
      '/signin/oauth/openai/callback',
      offMethods
    );
    expect(utsStateWhileOff).toBeNull();

    // 4. Rejects non-GET, missing code+error, duplicate params, non-openai providers, and regular UTS states
    const postAttempt = await handleProviderRequest(
      new Request(`${ISSUER}/signin/oauth/openai/callback?code=c&state=${webState}`, {
        method: 'POST',
      }),
      '/signin/oauth/openai/callback',
      methods
    );
    expect(postAttempt?.status).toBe(405);

    const bareProbe = await handleProviderRequest(
      new Request(`${ISSUER}/signin/oauth/openai/callback?state=${webState}`),
      '/signin/oauth/openai/callback',
      methods
    );
    expect(bareProbe?.status).toBe(400);

    const duplicateCode = await handleProviderRequest(
      new Request(`${ISSUER}/signin/oauth/openai/callback?code=a&code=b&state=${webState}`),
      '/signin/oauth/openai/callback',
      methods
    );
    expect(duplicateCode?.status).toBe(400);

    const googleRelayAttempt = await handleProviderRequest(
      new Request(`${ISSUER}/signin/oauth/google/callback?code=c&state=${webState}`),
      '/signin/oauth/google/callback',
      base
    );
    expect(googleRelayAttempt?.status).toBe(400);

    const normalUtsState = await handleProviderRequest(
      new Request(`${ISSUER}/signin/oauth/openai/callback?code=c&state=${'S'.repeat(43)}`),
      '/signin/oauth/openai/callback',
      methods
    );
    expect(normalUtsState?.status).toBe(400);
    expect(calls).toEqual([]);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('refuses a LinkedIn callback without the binder cookie of its state', async () => {
    // LinkedIn has neither PKCE nor an ID-token nonce (src/signin/providers/specs.ts): the binder
    // cookie of the flow's state is what ties its callback to the browser that started it.
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const { methods: base, calls } = methodsWith({});
    const methods: SignInMethods = {
      ...base,
      settings: readSignInConfig(
        signInInput({
          SIGNIN_LINKEDIN_CLIENT_ID: 'linkedin-client',
          SIGNIN_LINKEDIN_CLIENT_SECRET: 'linkedin-synthetic',
          SIGNIN_EMAIL_HASH_KEY: HASH_KEY,
        }),
        config
      ),
    };
    const path = '/signin/oauth/linkedin/callback';
    const state = 'S'.repeat(43);
    const otherFlow = flowCookieName(await sha256('T'.repeat(43)));
    for (const cookie of [null, `${otherFlow}=${'B'.repeat(43)}`]) {
      const response = await handleProviderRequest(
        new Request(`${ISSUER}${path}?code=c&state=${state}`, {
          headers: cookie === null ? {} : { Cookie: cookie },
        }),
        path,
        methods
      );
      expect(response?.status).toBe(400);
    }
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(calls).toEqual([]);
  });

  it.each([
    ['unknown state', 'U'.repeat(43), 'B'.repeat(43), 'google'],
    ['wrong binder', 'S'.repeat(43), 'W'.repeat(43), 'google'],
    ['wrong provider', 'S'.repeat(43), 'B'.repeat(43), 'workos'],
  ] as const)(
    'checks the stored flow with %s before redeeming the code',
    async (_, state, binder, provider) => {
      const storedStateHash = await sha256('S'.repeat(43));
      const storedBinderHash = await sha256('B'.repeat(43));
      const readFlow = vi.fn<ProviderSignInStore['readFlow']>(async (stateHash, binderHash, p) =>
        Buffer.from(stateHash).equals(storedStateHash) &&
        Buffer.from(binderHash).equals(storedBinderHash) &&
        p === 'google'
          ? {
              intent: 'sign_in',
              returnTo: '/',
              connection: null,
              organization: null,
              appOrganizationId: null,
            }
          : null
      );
      const { methods } = methodsWith({ readFlow });
      const path = provider === 'workos' ? '/signin/sso/callback' : '/signin/oauth/google/callback';
      const request = new Request(`${ISSUER}${path}?code=c&state=${state}`, {
        headers: { Cookie: `${flowCookieName(await sha256(state))}=${binder}` },
      });
      const fetchSpy = vi
        .spyOn(globalThis, 'fetch')
        .mockRejectedValue(new Error('unexpected fetch'));
      const response =
        provider === 'workos'
          ? await handleSsoRequest(request, path, methods)
          : await handleProviderRequest(request, path, methods);
      expect(response?.status).toBe(400);
      expect(fetchSpy).not.toHaveBeenCalled();
    }
  );

  it('starts a link only with a session cookie and a gate pass id', async () => {
    const { methods, calls } = methodsWith({});
    const response = await handleProviderRequest(
      new Request(
        `${ISSUER}/signin/oauth/google/start?intent=link&gate_pass=${crypto.randomUUID()}`,
        { headers: { 'CF-Connecting-IP': '198.51.100.140' } }
      ),
      '/signin/oauth/google/start',
      methods
    );
    expect(response?.status).toBe(401);
    expect(calls).toEqual([]);
  });

  it('counts link starts in the start window too (B3-15)', async () => {
    const { methods, calls } = methodsWith({
      startFlow: async () => ({ outcome: 'gate_required' }),
    });
    const statuses: number[] = [];
    for (let attempt = 0; attempt < 11; attempt += 1) {
      const response = await handleProviderRequest(
        new Request(
          `${ISSUER}/signin/oauth/google/start?intent=link&gate_pass=${crypto.randomUUID()}`,
          {
            headers: {
              Cookie: `__Host-uts_session=${'S'.repeat(43)}`,
              'CF-Connecting-IP': '198.51.100.141',
            },
          }
        ),
        '/signin/oauth/google/start',
        methods
      );
      statuses.push(response?.status ?? 0);
    }
    expect(statuses.slice(0, 10).every(status => status !== 429)).toBe(true);
    expect(statuses[10]).toBe(429);
    expect(calls.filter(call => call.method === 'startFlow')).toHaveLength(10);
  });

  it.each([
    ['an image load', { 'Sec-Fetch-Mode': 'no-cors', 'Sec-Fetch-Dest': 'image' }],
    ['a frame', { 'Sec-Fetch-Mode': 'navigate', 'Sec-Fetch-Dest': 'iframe' }],
    ['a fetch', { 'Sec-Fetch-Mode': 'cors', 'Sec-Fetch-Dest': 'empty' }],
    ['a speculative prefetch', { 'Sec-Purpose': 'prefetch;prerender' }],
    ['a legacy prefetch', { Purpose: 'prefetch' }],
  ])('refuses a provider start from %s without storing a flow (B3-14)', async (_name, headers) => {
    const { methods, calls } = methodsWith({
      startFlow: async () => ({ outcome: 'started', workosConnectionId: null }),
    });
    const response = await handleProviderRequest(
      new Request(`${ISSUER}/signin/oauth/google/start?return_to=%2Fsignin%2Fdone`, {
        headers: { ...headers, 'CF-Connecting-IP': '198.51.100.142' },
      }),
      '/signin/oauth/google/start',
      methods
    );
    expect(response?.status).toBe(403);
    expect(calls).toEqual([]);
  });

  it('still starts a cross-site top-level navigation (B3-14)', async () => {
    const { methods, calls } = methodsWith({
      startFlow: async () => ({ outcome: 'started', workosConnectionId: null }),
    });
    const response = await handleProviderRequest(
      new Request(`${ISSUER}/signin/oauth/google/start?return_to=%2Fsignin%2Fdone`, {
        headers: {
          'Sec-Fetch-Mode': 'navigate',
          'Sec-Fetch-Dest': 'document',
          'Sec-Fetch-Site': 'cross-site',
          'CF-Connecting-IP': '198.51.100.143',
        },
      }),
      '/signin/oauth/google/start',
      methods
    );
    expect(response?.status).toBe(303);
    expect(calls.map(call => call.method)).toEqual(['startFlow']);
  });

  it.each(['google', 'workos'] as const)(
    'leaves unknown %s subjects to Web even with browser cutover off',
    async provider => {
      const state = 'S'.repeat(43);
      const flowCookie = flowCookieName(await sha256(state));
      const email = 'matched-user@example.test';
      const connection = provider === 'workos' ? 'conn_test' : null;
      const organization = provider === 'workos' ? 'org_test' : null;
      const appOrganizationId = provider === 'workos' ? crypto.randomUUID() : null;
      const authority: OrgAuthority | null =
        connection !== null && organization !== null && appOrganizationId !== null
          ? {
              kind: 'ok',
              appOrganizationId,
              orgName: 'Example',
              workosOrganizationId: organization,
              workosConnectionIds: [connection],
              workosConnectionId: connection,
              verifiedDomains: ['example.test'],
              enforcement: 'required',
            }
          : null;
      const { methods, calls } = methodsWith({
        readFlow: async () => ({
          intent: 'sign_in',
          returnTo: webReturnTo(),
          connection,
          organization,
          appOrganizationId,
        }),
        ssoAuthorityOf: async () => authority,
        localSignInOwner: async () => undefined,
      });
      const resolve = vi.fn(async () => ({ outcome: 'email_in_use' as const }));
      const response = await finishFlow(
        new Request(`${ISSUER}/signin/oauth/${provider}/callback`, {
          headers: { Cookie: `${flowCookie}=${'B'.repeat(43)}` },
        }),
        { ...methods, resolve },
        provider,
        state,
        async () => ({
          status: 'ok',
          identity: {
            subject: 'unknown-subject',
            email,
            emailProven: true,
            workosConnectionId: connection,
            workosOrganizationId: organization,
          },
        })
      );
      expect(response.status).toBe(409);
      const html = await response.text();
      expect(html).toContain('an email link to m…@example.test');
      // The recovery form pre-fills the email the provider already proved to this browser.
      const recovery =
        /<form method="post" action="\/signin\/email\/start" id="email-recovery-form">[\s\S]*?<\/form>/.exec(
          html
        )?.[0] ?? '';
      expect(recovery).toContain('<input type="hidden" name="route" value="email">');
      expect(recovery).toContain(
        `<input id="recovery-email" name="email" type="email" autocomplete="email" maxlength="320" required value="${email}">`
      );
      expect(calls).toEqual([]);
      if (provider === 'workos')
        expect(resolve).toHaveBeenCalledExactlyOnceWith({
          provider,
          subject: 'unknown-subject',
          connection,
          organization,
          domain: 'example.test',
          email,
          appOrganizationId,
          clientId: 'client_workos',
          clientIp: undefined,
        });
      else
        expect(resolve).toHaveBeenCalledExactlyOnceWith(
          { provider, subject: 'unknown-subject', emailHint: email },
          {
            providerClientId: undefined,
            observedAt: expect.any(String),
            mailboxRecovery: 'offer',
            oauthStepUp: true,
          }
        );
    }
  );

  it('sends a device-page Google sign-in of an SSO-required account to SSO, not to linking', async () => {
    const state = 'S'.repeat(43);
    const flowCookie = flowCookieName(await sha256(state));
    const { methods, calls } = methodsWith({
      readFlow: async () => ({
        intent: 'sign_in',
        returnTo: '/device',
        connection: null,
        organization: null,
        appOrganizationId: null,
      }),
      localSignInOwner: async () => undefined,
    });
    const resolve = vi.fn(async () => ({ outcome: 'sso_required' as const }));
    const response = await finishFlow(
      new Request(`${ISSUER}/signin/oauth/google/callback`, {
        headers: { Cookie: `${flowCookie}=${'B'.repeat(43)}` },
      }),
      { ...methods, resolve },
      'google',
      state,
      async () => ({
        status: 'ok',
        identity: {
          subject: 'google-subject',
          email: 'member@sso.example.test',
          emailProven: true,
          workosConnectionId: null,
          workosOrganizationId: null,
        },
      })
    );
    expect(response.status).toBe(200);
    const html = await response.text();
    // The proven address is filled in: one click continues at the organization.
    expect(html).toContain('action="/signin/sso/start"');
    expect(html).toContain('value="member@sso.example.test"');
    expect(html).not.toContain('already exists');
    expect(html).toContain('href="/device"');
    expect(calls).toEqual([]);
  });

  it('renders prefilled SSO continuation when a local Google method hits sso_required with SSO on', async () => {
    const state = 'T'.repeat(43);
    const flowCookie = flowCookieName(await sha256(state));
    const { methods } = methodsWith({
      readFlow: async () => ({
        intent: 'sign_in',
        returnTo: '/device',
        connection: null,
        organization: null,
        appOrganizationId: null,
      }),
      localSignInOwner: async () => 'existing-account-id',
      completeFlow: async () => ({
        outcome: 'sso_required',
        returnTo: '/device',
      }),
    });
    const response = await finishFlow(
      new Request(`${ISSUER}/signin/oauth/google/callback`, {
        headers: { Cookie: `${flowCookie}=${'B'.repeat(43)}` },
      }),
      methods,
      'google',
      state,
      async () => ({
        status: 'ok',
        identity: {
          subject: 'google-subject',
          email: 'member@sso.example.test',
          emailProven: true,
          workosConnectionId: null,
          workosOrganizationId: null,
        },
      })
    );
    expect(response.status).toBe(200);
    const html = await response.text();
    expect(html).toContain('action="/signin/sso/start"');
    expect(html).toContain('value="member@sso.example.test"');
    expect(html).toContain('href="/device"');
  });

  it('keeps 403 refusal when WorkOS callback itself returns sso_required', async () => {
    const state = 'U'.repeat(43);
    const flowCookie = flowCookieName(await sha256(state));
    const appOrganizationId = crypto.randomUUID();
    const { methods } = methodsWith({
      readFlow: async () => ({
        intent: 'sign_in',
        returnTo: '/authorize?client_id=kilo-web',
        connection: 'conn_expected',
        organization: 'org_expected',
        appOrganizationId,
      }),
      ssoAuthorityOf: async () => ({
        kind: 'ok',
        appOrganizationId,
        orgName: 'Example',
        workosOrganizationId: 'org_expected',
        workosConnectionIds: ['conn_expected'],
        workosConnectionId: 'conn_expected',
        verifiedDomains: ['sso.example.test'],
        enforcement: 'required',
      }),
      localSignInOwner: async () => 'existing-account-id',
      completeFlow: async () => ({
        outcome: 'sso_required',
        returnTo: '/authorize?client_id=kilo-web',
      }),
    });
    const response = await finishFlow(
      new Request(`${ISSUER}/signin/sso/callback`, {
        headers: { Cookie: `${flowCookie}=${'B'.repeat(43)}` },
      }),
      methods,
      'workos',
      state,
      async () => ({
        status: 'ok',
        identity: {
          subject: 'prof_wrong',
          email: 'member@sso.example.test',
          emailProven: true,
          workosConnectionId: 'conn_expected',
          workosOrganizationId: 'org_expected',
        },
      })
    );
    expect(response.status).toBe(403);
    const html = await response.text();
    expect(html).not.toContain('action="/signin/sso/start"');
  });

  it('resolves a missing local email owner only after finishResolvedEmail reports account_missing', async () => {
    const email = 'matched-user@example.test';
    const id = 'web-account-id';
    const returnTo = '/signin/done';
    const { methods, calls } = methodsWith({
      verifyEmailCode: async input => {
        expect(input.redeemOnly).toBe(true);
        return { outcome: 'redeemed_email', turnstilePassed: false, bound: true, returnTo, email };
      },
      finishResolvedEmail: async input => {
        if (input.expectedAccount === undefined) return { outcome: 'account_missing', returnTo };
        expect(input.expectedAccount).toBe(id);
        return {
          outcome: 'signed_in',
          returnTo,
          signedIn: {
            sessionId: crypto.randomUUID(),
            accountId: id,
            accountCreated: false,
            methodLinked: false,
            authTime: new Date(),
            amr: ['oauth'] as const,
          },
        };
      },
    });
    const resolve = vi.fn(async () => ({ outcome: 'ready' as const, accountId: id }));
    const response = await handleEmailRequest(
      new Request(`${ISSUER}/signin/email/code`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', Origin: ISSUER },
        body: new URLSearchParams({ email, code: '123456' }),
      }),
      '/signin/email/code',
      { ...methods, resolve }
    );
    expect(resolve).toHaveBeenCalledExactlyOnceWith(
      { provider: 'email', subject: email },
      { oauthStepUp: true }
    );
    expect(calls.map(call => call.method)).toEqual([
      'verifyEmailCode',
      'finishResolvedEmail',
      'finishResolvedEmail',
    ]);
    expect(calls[1].input).not.toHaveProperty('expectedAccount');
    expect(calls[2].input).toMatchObject({ expectedAccount: id });
    expect(response?.headers.get('Location')).toBe(returnTo);
    expect(response?.headers.get('Set-Cookie')).toBeTruthy();
  });

  it('settles an existing email account in one finishResolvedEmail store call without resolving', async () => {
    const email = 'member@example.test';
    const id = 'local-account';
    const returnTo = '/signin/done';
    const { methods, calls } = methodsWith({
      verifyEmailCode: async () => ({
        outcome: 'redeemed_email',
        turnstilePassed: false,
        bound: true,
        returnTo,
        email,
      }),
      finishResolvedEmail: async input => {
        expect(input).not.toHaveProperty('expectedAccount');
        return {
          outcome: 'signed_in',
          returnTo,
          signedIn: {
            sessionId: crypto.randomUUID(),
            accountId: id,
            accountCreated: false,
            methodLinked: false,
            authTime: new Date(),
            amr: ['oauth'] as const,
          },
        };
      },
    });
    const resolve = vi.fn(async () => ({ outcome: 'ready' as const, accountId: id }));
    const response = await handleEmailRequest(
      new Request(`${ISSUER}/signin/email/code`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          Origin: ISSUER,
          // Its own network, so the post spends no code-entry budget another test counts on.
          'CF-Connecting-IP': '198.51.100.160',
        },
        body: new URLSearchParams({ email, code: '123456' }),
      }),
      '/signin/email/code',
      { ...methods, resolve }
    );
    expect(calls.map(call => call.method)).toEqual(['verifyEmailCode', 'finishResolvedEmail']);
    expect(resolve).not.toHaveBeenCalled();
    expect(response?.headers.get('Location')).toBe(returnTo);
    expect(response?.headers.get('Set-Cookie')).toBeTruthy();
  });

  it.each([
    [{ outcome: 'refused', reason: 'recovery_required' }, 403, 'Kilo support restores', 161],
    [{ outcome: 'refused', reason: 'account_blocked' }, 403, 'This account cannot sign in.', 162],
    [{ outcome: 'refused' }, 409, 'The sign-in was refused.', 163],
  ] as const)(
    'answers a redeemed email code Web refuses (%o) with its page',
    async (answer, status, copy, host) => {
      const email = 'matched-user@example.test';
      const { methods, calls } = methodsWith({
        verifyEmailCode: async () => ({
          outcome: 'redeemed_email',
          turnstilePassed: false,
          bound: true,
          returnTo: '/signin/done',
          email,
        }),
        finishResolvedEmail: async input => ({
          outcome: 'account_missing',
          returnTo: input.proof.returnTo,
        }),
      });
      const response = await handleEmailRequest(
        new Request(`${ISSUER}/signin/email/code`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/x-www-form-urlencoded',
            Origin: ISSUER,
            // Its own network, so these posts spend no code-entry budget another test counts on.
            'CF-Connecting-IP': `198.51.100.${host}`,
          },
          body: new URLSearchParams({ email, code: '123456' }),
        }),
        '/signin/email/code',
        { ...methods, resolve: async () => answer }
      );
      expect(response?.status).toBe(status);
      expect(await response?.text()).toContain(copy);
      expect(calls.map(call => call.method)).toEqual(['verifyEmailCode', 'finishResolvedEmail']);
      expect(calls[1].input).not.toHaveProperty('expectedAccount');
    }
  );

  it('links a failed provider exchange of a device sign-in back to the bare device page', async () => {
    const state = 'S'.repeat(43);
    const flowCookie = flowCookieName(await sha256(state));
    const sealed = await sealedReturnPath(new Uint8Array(32), 'BCDFGHJK');
    const { methods, calls } = methodsWith({
      readFlow: async () => ({
        intent: 'sign_in',
        returnTo: sealed,
        connection: null,
        organization: null,
        appOrganizationId: null,
      }),
    });
    const response = await finishFlow(
      new Request(`${ISSUER}/signin/oauth/google/callback`, {
        headers: { Cookie: `${flowCookie}=${'B'.repeat(43)}` },
      }),
      methods,
      'google',
      state,
      async () => ({ status: 'failed', failure: { kind: 'retryable', reason: 'status_503' } })
    );
    expect(response.status).toBe(503);
    const html = await response.text();
    expect(html).toContain('<a href="/device" class="back-link">Back</a>');
    expect(html).not.toContain(sealed.split('?')[1]);
    expect(calls).toEqual([]);
  });

  it('keeps the flow binder cookie when the flow read fails retryably before the provider exchange', async () => {
    const state = 'S'.repeat(43);
    const flowCookie = flowCookieName(await sha256(state));
    const callback = () =>
      new Request(`${ISSUER}/signin/oauth/google/callback?code=c&state=${state}`, {
        headers: { Cookie: `${flowCookie}=${'B'.repeat(43)}` },
      });
    for (const [failure, cleared] of [
      ['retryable', false],
      ['permanent', true],
    ] as const) {
      const { methods } = methodsWith({
        readFlow: async () => {
          throw storeFailure(failure);
        },
      });
      const response = await finishFlow(callback(), methods, 'google', state, async () => {
        throw new Error('the provider code must not be exchanged');
      });
      expect(response.status).toBe(cleared ? 500 : 503);
      const setCookie = response.headers.get('Set-Cookie');
      if (cleared) expect(setCookie).toContain('Max-Age=0');
      else expect(setCookie).toBeNull();
    }
  });

  it('keeps the binder cookie when the callback matches no live flow', async () => {
    const state = 'S'.repeat(43);
    const flowCookie = flowCookieName(await sha256(state));
    const callback = () =>
      new Request(`${ISSUER}/signin/oauth/google/callback?code=c&state=${state}`, {
        headers: { Cookie: `${flowCookie}=${'B'.repeat(43)}` },
      });
    const { methods } = methodsWith({ readFlow: async () => null });
    // With an identity: an unmatched callback must not clear another flow's binder.
    const refused = await finishFlow(callback(), methods, 'google', state, async () => {
      throw new Error('the provider code must not be exchanged');
    });
    expect(refused.status).toBe(400);
    expect(refused.headers.get('Set-Cookie')).toBeNull();
    // Cancelled (no identity) and unmatched: the cancellation page clears nothing either.
    const cancelled = await finishFlow(callback(), methods, 'google', state, null);
    expect(cancelled.status).toBe(400);
    expect(cancelled.headers.get('Set-Cookie')).toBeNull();
    // No binder at all: still nothing to end, and nothing is cleared.
    const binderless = await finishFlow(
      new Request(`${ISSUER}/signin/oauth/google/callback?code=c&state=${state}`),
      methods,
      'google',
      state,
      async () => {
        throw new Error('the provider code must not be exchanged');
      }
    );
    expect(binderless.status).toBe(400);
    expect(binderless.headers.get('Set-Cookie')).toBeNull();
  });

  it('checks a named WorkOS connection before spending the provider code, and keeps the binder', async () => {
    const state = 'S'.repeat(43);
    const flowCookie = flowCookieName(await sha256(state));
    const { methods } = methodsWith({
      readFlow: async () => ({
        intent: 'sign_in',
        returnTo: webReturnTo(),
        connection: 'conn_test',
        organization: 'org_test',
        appOrganizationId: crypto.randomUUID(),
      }),
      ssoAuthorityOf: async () => ({ kind: 'unavailable' }),
    });
    const exchange = vi.fn(async () => {
      throw new Error('the provider code must not be exchanged');
    });
    const response = await finishFlow(
      new Request(`${ISSUER}/signin/oauth/workos/callback?code=c&state=${state}`, {
        headers: { Cookie: `${flowCookie}=${'B'.repeat(43)}` },
      }),
      methods,
      'workos',
      state,
      exchange
    );
    expect(response.status).toBe(503);
    expect(response.headers.get('Set-Cookie')).toBeNull();
    expect(exchange).not.toHaveBeenCalled();
  });

  describe('WorkOS callback authority checks', () => {
    const state = 'S'.repeat(43);
    const binder = 'B'.repeat(43);
    const okAuthority = (
      appOrganizationId: string,
      overrides: Partial<Extract<OrgAuthority, { kind: 'ok' }>> = {}
    ): OrgAuthority => ({
      kind: 'ok',
      appOrganizationId,
      orgName: 'Example',
      workosOrganizationId: 'org_test',
      workosConnectionIds: ['conn_test'],
      workosConnectionId: 'conn_test',
      verifiedDomains: ['example.test'],
      enforcement: 'required',
      ...overrides,
    });
    const flowOf = (
      appOrganizationId: string,
      overrides: { connection?: string | null; organization?: string | null } = {}
    ) => ({
      intent: 'sign_in' as const,
      returnTo: webReturnTo(),
      connection: 'conn_test',
      organization: 'org_test',
      appOrganizationId,
      ...overrides,
    });
    const callback = async (cookie: string) =>
      new Request(`${ISSUER}/signin/oauth/workos/callback?code=c&state=${state}`, {
        headers: { Cookie: cookie },
      });
    const binderCookie = async () => `${flowCookieName(await sha256(state))}=${binder}`;
    const identityOf = async () => ({
      status: 'ok' as const,
      identity: {
        subject: 'workos-member',
        email: 'member@example.test',
        emailProven: true,
        workosConnectionId: 'conn_test',
        workosOrganizationId: 'org_test',
      },
    });

    const refusedAuthorities: [string, (appOrganizationId: string) => OrgAuthority][] = [
      ['is absent', () => ({ kind: 'absent' })],
      [
        'is misconfigured',
        () => ({ kind: 'misconfigured', reason: 'workos_organization_missing' }),
      ],
      [
        'names another app organization',
        appOrganizationId =>
          okAuthority(appOrganizationId, { appOrganizationId: crypto.randomUUID() }),
      ],
      [
        'names another WorkOS organization',
        appOrganizationId => okAuthority(appOrganizationId, { workosOrganizationId: 'org_other' }),
      ],
      [
        'serves another connection id',
        appOrganizationId =>
          okAuthority(appOrganizationId, { workosConnectionIds: ['conn_other'] }),
      ],
    ];

    it.each(refusedAuthorities)(
      'refuses a WorkOS callback whose live authority %s before spending the code',
      async (_label, authorityOf) => {
        const appOrganizationId = crypto.randomUUID();
        const reserveExchangeAttempt = vi.fn(async () => true);
        const { methods } = methodsWith({
          readFlow: async () => flowOf(appOrganizationId),
          ssoAuthorityOf: async () => authorityOf(appOrganizationId),
          reserveExchangeAttempt,
          completeFlow: async () => {
            throw new Error('completeFlow must not run');
          },
        });
        const resolve = vi.fn(async () => ({ outcome: 'ready' as const, accountId: 'acct_1' }));
        const exchange = vi.fn(identityOf);
        const response = await finishFlow(
          await callback(await binderCookie()),
          { ...methods, resolve },
          'workos',
          state,
          exchange
        );
        expect(response.status).toBe(403);
        expect(await response.text()).toContain(
          'Single sign-on is not set up for this email address.'
        );
        expect(response.headers.get('Set-Cookie')).toContain('Max-Age=0');
        expect(response.headers.get('Set-Cookie')).toContain(
          `${flowCookieName(await sha256(state))}=`
        );
        expect(reserveExchangeAttempt).not.toHaveBeenCalled();
        expect(exchange).not.toHaveBeenCalled();
        expect(resolve).not.toHaveBeenCalled();
      }
    );

    it('refuses a CLI organization SSO callback with a refusal redirect and clears the binder', async () => {
      const appOrganizationId = crypto.randomUUID();
      const sessionToken = 'C'.repeat(43);
      const sessionId = crypto.randomUUID();
      const orgId = crypto.randomUUID();
      const activation = crypto.randomUUID();
      const cliBinder = `${binder}.${sessionId}.${orgId}.${activation}`;
      const reserveExchangeAttempt = vi.fn(async () => true);
      const { methods } = methodsWith({
        readFlow: async () => ({
          ...flowOf(appOrganizationId),
          returnTo: CLI_RETURN_TO,
        }),
        ssoAuthorityOf: async () =>
          okAuthority(appOrganizationId, { workosOrganizationId: 'org_other' }),
        reserveExchangeAttempt,
        completeFlow: async () => {
          throw new Error('completeFlow must not run');
        },
      });
      const resolve = vi.fn(async () => ({ outcome: 'ready' as const, accountId: 'acct_1' }));
      const exchange = vi.fn(identityOf);
      const response = await finishFlow(
        await callback(
          `${flowCookieName(await sha256(state))}=${cliBinder}; ${SESSION_COOKIE}=${sessionToken}`
        ),
        { ...methods, resolve },
        'workos',
        state,
        exchange
      );
      expect(response.status).toBe(303);
      expect(response.headers.get('Location')).toContain('uts_org_sso=refused.');
      expect(response.headers.get('Set-Cookie')).toContain('Max-Age=0');
      expect(reserveExchangeAttempt).not.toHaveBeenCalled();
      expect(exchange).not.toHaveBeenCalled();
      expect(resolve).not.toHaveBeenCalled();
    });

    it('refuses a WorkOS identity whose email domain is not verified before resolving', async () => {
      const appOrganizationId = crypto.randomUUID();
      const reserveExchangeAttempt = vi.fn(async () => true);
      const completeFlow = vi.fn(async () => {
        throw new Error('completeFlow must not run');
      });
      const { methods } = methodsWith({
        readFlow: async () => flowOf(appOrganizationId),
        ssoAuthorityOf: async () => okAuthority(appOrganizationId),
        localSignInOwner: async () => undefined,
        reserveExchangeAttempt,
        completeFlow,
      });
      const resolve = vi.fn(async () => ({ outcome: 'ready' as const, accountId: 'acct_1' }));
      const response = await finishFlow(
        await callback(await binderCookie()),
        { ...methods, resolve },
        'workos',
        state,
        async () => ({
          status: 'ok',
          identity: {
            subject: 'workos-member',
            email: 'member@other.test',
            emailProven: true,
            workosConnectionId: 'conn_test',
            workosOrganizationId: 'org_test',
          },
        })
      );
      expect(response.status).toBe(403);
      expect(await response.text()).toContain(
        'Single sign-on is not set up for this email address.'
      );
      expect(response.headers.get('Set-Cookie')).toContain('Max-Age=0');
      expect(reserveExchangeAttempt).toHaveBeenCalledOnce();
      expect(resolve).not.toHaveBeenCalled();
      expect(completeFlow).not.toHaveBeenCalled();
    });

    it('refuses a WorkOS identity with no proved email before resolving', async () => {
      const appOrganizationId = crypto.randomUUID();
      const { methods } = methodsWith({
        readFlow: async () => flowOf(appOrganizationId),
        ssoAuthorityOf: async () => okAuthority(appOrganizationId),
        localSignInOwner: async () => undefined,
        completeFlow: async () => {
          throw new Error('completeFlow must not run');
        },
      });
      const resolve = vi.fn(async () => ({ outcome: 'ready' as const, accountId: 'acct_1' }));
      const response = await finishFlow(
        await callback(await binderCookie()),
        { ...methods, resolve },
        'workos',
        state,
        async () => ({
          status: 'ok',
          identity: {
            subject: 'workos-member',
            email: null,
            emailProven: false,
            workosConnectionId: 'conn_test',
            workosOrganizationId: 'org_test',
          },
        })
      );
      expect(response.status).toBe(403);
      expect(response.headers.get('Set-Cookie')).toContain('Max-Age=0');
      expect(resolve).not.toHaveBeenCalled();
    });

    it('refuses a WorkOS callback whose flow names no connection before resolving', async () => {
      const appOrganizationId = crypto.randomUUID();
      const { methods } = methodsWith({
        readFlow: async () => flowOf(appOrganizationId, { connection: null }),
        ssoAuthorityOf: async () => okAuthority(appOrganizationId),
        localSignInOwner: async () => undefined,
        completeFlow: async () => {
          throw new Error('completeFlow must not run');
        },
      });
      const resolve = vi.fn(async () => ({ outcome: 'ready' as const, accountId: 'acct_1' }));
      const response = await finishFlow(
        await callback(await binderCookie()),
        { ...methods, resolve },
        'workos',
        state,
        identityOf
      );
      expect(response.status).toBe(403);
      expect(response.headers.get('Set-Cookie')).toContain('Max-Age=0');
      expect(resolve).not.toHaveBeenCalled();
    });

    it('lowercases a mixed-case WorkOS email domain and allows optional enforcement', async () => {
      const appOrganizationId = crypto.randomUUID();
      const { methods } = methodsWith({
        readFlow: async () => flowOf(appOrganizationId),
        ssoAuthorityOf: async () => okAuthority(appOrganizationId, { enforcement: 'optional' }),
        localSignInOwner: async () => undefined,
        completeFlow: async () => ({
          outcome: 'signed_in',
          returnTo: webReturnTo(),
          signedIn: {
            sessionId: crypto.randomUUID(),
            accountId: 'acct_1',
            accountCreated: false,
            methodLinked: false,
            authTime: new Date(),
            amr: ['oauth'] as const,
          },
        }),
      });
      const resolve = vi.fn(async () => ({ outcome: 'ready' as const, accountId: 'acct_1' }));
      const response = await finishFlow(
        await callback(await binderCookie()),
        { ...methods, resolve },
        'workos',
        state,
        async () => ({
          status: 'ok',
          identity: {
            subject: 'workos-member',
            email: 'Member@Example.TEST',
            emailProven: true,
            workosConnectionId: 'conn_test',
            workosOrganizationId: 'org_test',
          },
        })
      );
      expect(response.status).toBe(303);
      expect(resolve).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          provider: 'workos',
          subject: 'workos-member',
          connection: 'conn_test',
          organization: 'org_test',
          domain: 'example.test',
          email: 'Member@Example.TEST',
          appOrganizationId,
        })
      );
    });
  });

  describe('the exchange attempts of a flow (B3-31)', () => {
    const state = 'S'.repeat(43);
    const binder = 'B'.repeat(43);
    const flowRow = async () => ({
      intent: 'sign_in' as const,
      returnTo: '/signin/done',
      connection: null,
      organization: null,
      appOrganizationId: null,
    });
    const callback = async (provider: 'google' | 'apple', method: 'GET' | 'POST' = 'GET') =>
      new Request(`${ISSUER}/signin/oauth/${provider}/callback?code=c&state=${state}`, {
        method,
        headers: { Cookie: `${flowCookieName(await sha256(state))}=${binder}` },
      });

    it('B3-31: counts the exchange after the flow checks and before the provider is asked', async () => {
      const order: string[] = [];
      const counted: { state: Buffer; binder: Buffer; provider: string }[] = [];
      const { methods } = methodsWith({
        readFlow: async () => {
          order.push('readFlow');
          return await flowRow();
        },
        reserveExchangeAttempt: async (stateHash, binderHash, provider) => {
          order.push('reserveExchangeAttempt');
          counted.push({
            state: Buffer.from(stateHash),
            binder: Buffer.from(binderHash),
            provider,
          });
          return true;
        },
        completeFlow: async () => ({
          outcome: 'signed_in',
          returnTo: '/signin/done',
          signedIn: {
            sessionId: crypto.randomUUID(),
            accountId: 'a',
            accountCreated: false,
            methodLinked: false,
            authTime: new Date(),
            amr: ['oauth'] as const,
          },
        }),
      });
      const request = await callback('google');
      const response = await finishFlow(request, methods, 'google', state, async () => {
        order.push('identityOf');
        return {
          status: 'ok',
          identity: {
            subject: 'g-1',
            email: null,
            emailProven: false,
            workosConnectionId: null,
            workosOrganizationId: null,
          },
        };
      });
      expect(response.status).toBe(303);
      expect(order).toEqual(['readFlow', 'reserveExchangeAttempt', 'identityOf']);
      expect(counted).toEqual([
        {
          state: Buffer.from(await sha256(state)),
          binder: Buffer.from(await sha256(binder)),
          provider: 'google',
        },
      ]);
    });

    it('B3-31: answers invalid_state once the flow counted two exchanges, and never asks the provider', async () => {
      const identityOf = vi.fn(async () => {
        throw new Error('the provider code must not be exchanged');
      });
      const { methods } = methodsWith({
        readFlow: flowRow,
        reserveExchangeAttempt: async () => false,
      });
      const request = await callback('google');
      const response = await finishFlow(request, methods, 'google', state, identityOf);
      expect(response.status).toBe(400);
      expect(setCookies(response).join()).toContain(
        `${flowCookieName(await sha256(state))}=; Path=/; Max-Age=0`
      );
      expect(identityOf).not.toHaveBeenCalled();
    });

    it.each([
      ['a GET callback retries itself', 'google', 'GET', true],
      ['an Apple form_post callback restarts the sign-in', 'apple', 'POST', false],
    ] as const)(
      'B3-31: keeps the binder on a retryable count failure: %s',
      async (_name, provider, method, retriesCallback) => {
        const identityOf = vi.fn(async () => {
          throw new Error('the provider code must not be exchanged');
        });
        const { methods } = methodsWith({
          readFlow: flowRow,
          reserveExchangeAttempt: async () => {
            throw storeFailure('retryable');
          },
        });
        const response = await finishFlow(
          await callback(provider, method),
          methods,
          provider,
          state,
          identityOf
        );
        expect(response.status).toBe(503);
        expect(response.headers.get('Set-Cookie')).toBeNull();
        expect((await response.text()).includes(`/signin/oauth/${provider}/callback`)).toBe(
          retriesCallback
        );
        expect(identityOf).not.toHaveBeenCalled();
      }
    );

    it('B3-31: ends the binder on a permanent count failure', async () => {
      const { methods } = methodsWith({
        readFlow: flowRow,
        reserveExchangeAttempt: async () => {
          throw storeFailure('permanent');
        },
      });
      const request = await callback('google');
      const response = await finishFlow(request, methods, 'google', state, async () => {
        throw new Error('the provider code must not be exchanged');
      });
      expect(response.status).toBe(500);
      expect(response.headers.get('Set-Cookie')).toContain('Max-Age=0');
    });

    it('B3-31: spends no attempt when the WorkOS preflight cannot read the connection', async () => {
      const reserveExchangeAttempt = vi.fn(async () => true);
      const { methods } = methodsWith({
        readFlow: async () => ({
          intent: 'sign_in',
          returnTo: webReturnTo(),
          connection: 'conn_test',
          organization: 'org_test',
          appOrganizationId: crypto.randomUUID(),
        }),
        ssoAuthorityOf: async () => ({ kind: 'unavailable' }),
        reserveExchangeAttempt,
      });
      const response = await finishFlow(
        new Request(`${ISSUER}/signin/oauth/workos/callback?code=c&state=${state}`, {
          headers: { Cookie: `${flowCookieName(await sha256(state))}=${binder}` },
        }),
        methods,
        'workos',
        state,
        async () => {
          throw new Error('the provider code must not be exchanged');
        }
      );
      expect(response.status).toBe(503);
      expect(reserveExchangeAttempt).not.toHaveBeenCalled();
    });
  });

  it('ends the binder when the authority read fails after the provider code was spent', async () => {
    const state = 'S'.repeat(43);
    const flowCookie = flowCookieName(await sha256(state));
    const appOrganizationId = crypto.randomUUID();
    const { methods } = methodsWith({
      readFlow: async () => ({
        intent: 'sign_in',
        returnTo: webReturnTo(),
        connection: 'conn_test',
        organization: 'org_test',
        appOrganizationId,
      }),
      ssoAuthorityOf: async () => ({
        kind: 'ok',
        appOrganizationId,
        orgName: 'Example',
        workosOrganizationId: 'org_test',
        workosConnectionIds: ['conn_test'],
        workosConnectionId: 'conn_test',
        verifiedDomains: ['example.test'],
        enforcement: 'required',
      }),
      completeFlow: async () => ({ outcome: 'authority_unavailable' }),
    });
    const response = await finishFlow(
      new Request(`${ISSUER}/signin/oauth/workos/callback?code=c&state=${state}`, {
        headers: { Cookie: `${flowCookie}=${'B'.repeat(43)}` },
      }),
      methods,
      'workos',
      state,
      async () => ({
        status: 'ok',
        identity: {
          subject: 'workos-subject',
          email: 'member@example.test',
          emailProven: true,
          workosConnectionId: 'conn_test',
          workosOrganizationId: 'org_test',
        },
      })
    );
    expect(response.status).toBe(503);
    // The spent callback cannot be retried, so the retry starts a fresh sign-in.
    expect(response.headers.get('Set-Cookie')).toContain('Max-Age=0');
  });

  it('answers a provider denial with 400, a broken answer with 502 and an outage with 503', async () => {
    const state = 'S'.repeat(43);
    const flowCookie = flowCookieName(await sha256(state));
    const { methods } = methodsWith({
      readFlow: async () => ({
        intent: 'sign_in',
        returnTo: '/signin/done',
        connection: null,
        organization: null,
        appOrganizationId: null,
      }),
    });
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      function callback(failure: ProviderFailure) {
        return finishFlow(
          new Request(`${ISSUER}/signin/oauth/google/callback`, {
            headers: { Cookie: `${flowCookie}=${'B'.repeat(43)}` },
          }),
          methods,
          'google',
          state,
          async () => ({ status: 'failed', failure })
        );
      }
      const denied = await callback({ kind: 'denied', reason: 'token_400_invalid_grant' });
      expect(denied.status).toBe(400);
      expect(await denied.text()).toContain('Start the sign-in again.');
      const broken = await callback({ kind: 'refused', reason: 'token_response' });
      expect(broken.status).toBe(502);
      const retryable = await callback({
        kind: 'retryable',
        reason: 'token_503',
        retryAfterSeconds: 30,
      });
      expect(retryable.status).toBe(503);
      expect(retryable.headers.get('Retry-After')).toBe('30');
      const defaulted = await callback({ kind: 'retryable', reason: 'token_503' });
      expect(defaulted.headers.get('Retry-After')).toBe('2');
      expect(errors.mock.calls.map(([line]) => JSON.parse(String(line)))).toEqual([
        {
          event: 'uts.signin.provider_failed',
          provider: 'google',
          kind: 'denied',
          reason: 'token_400_invalid_grant',
        },
        {
          event: 'uts.signin.provider_failed',
          provider: 'google',
          kind: 'refused',
          reason: 'token_response',
        },
        {
          event: 'uts.signin.provider_failed',
          provider: 'google',
          kind: 'retryable',
          reason: 'token_503',
        },
        {
          event: 'uts.signin.provider_failed',
          provider: 'google',
          kind: 'retryable',
          reason: 'token_503',
        },
      ]);
    } finally {
      errors.mockRestore();
    }
  });

  it('links a failed email settlement of a device sign-in back to the bare device page', async () => {
    const email = 'matched-user@example.test';
    const sealed = await sealedReturnPath(new Uint8Array(32), 'BCDFGHJK');
    const { methods } = methodsWith({
      verifyEmailCode: async () => ({
        outcome: 'redeemed_email',
        turnstilePassed: false,
        bound: true,
        returnTo: sealed,
        email,
      }),
      finishResolvedEmail: async () => {
        throw storeFailure('retryable');
      },
    });
    const response = await handleEmailRequest(
      new Request(`${ISSUER}/signin/email/code`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', Origin: ISSUER },
        body: new URLSearchParams({ email, code: '123456' }),
      }),
      '/signin/email/code',
      { ...methods, resolve: vi.fn() }
    );
    expect(response?.status).toBe(503);
    const html = (await response?.text()) ?? '';
    expect(html).toContain('<a href="/device" class="back-link">Back</a>');
    expect(html).not.toContain(sealed.split('?')[1]);
  });

  it('turns a stored query-form device return path into a continuation at the callback', async () => {
    // A flow started before return paths to the device page lost their query stored the code.
    const state = 'S'.repeat(43);
    const flowCookie = flowCookieName(await sha256(state));
    const callback = () =>
      new Request(`${ISSUER}/signin/oauth/google/callback?code=c&state=${state}`, {
        headers: { Cookie: `${flowCookie}=${'B'.repeat(43)}` },
      });
    const identity = async () => ({
      status: 'ok' as const,
      identity: {
        subject: 'g-1',
        email: null,
        emailProven: false,
        workosConnectionId: null,
        workosOrganizationId: null,
      },
    });
    const finish = async (result: CompleteFlowResult) =>
      await finishFlow(
        callback(),
        methodsWith({
          readFlow: async () => ({
            intent: 'sign_in',
            returnTo: stored,
            connection: null,
            organization: null,
            appOrganizationId: null,
          }),
          completeFlow: async () => result,
        }).methods,
        'google',
        state,
        identity
      );
    const stored = '/device?user_code=bcdf-ghjk';
    const signedIn = {
      sessionId: crypto.randomUUID(),
      accountId: 'a',
      accountCreated: false,
      methodLinked: false,
      authTime: new Date(),
      amr: ['oauth'] as const,
    };
    for (const result of [
      { outcome: 'signed_in', returnTo: stored, signedIn },
      { outcome: 'linked', returnTo: stored },
    ] as const) {
      const response = await finish(result);
      expect(response.status).toBe(303);
      const location = response.headers.get('Location') ?? '';
      expect(location).toMatch(/^\/device\?flow=[0-9a-f]{32}$/);
      const cookies = setCookies(response);
      const continuation = cookies.find(cookie => CONTINUATION_COOKIE.test(cookie)) ?? '';
      expect(CONTINUATION_COOKIE.exec(continuation)?.[1]).toBe(
        new URL(location, ISSUER).searchParams.get('flow')
      );
      expect(cookies.some(cookie => cookie.startsWith(`${flowCookie}=;`))).toBe(true);
      // Only a sign-in names its method for the page's "Last used" badge; a link does not.
      expect(cookies.filter(cookie => cookie.startsWith('__Host-uts_last_method='))).toEqual(
        result.outcome === 'signed_in'
          ? [
              '__Host-uts_last_method=google; Path=/; Max-Age=31536000; Secure; HttpOnly; SameSite=Lax',
            ]
          : []
      );
    }
    // A malformed stored code returns to the bare page; a refusal's way back holds no code.
    const malformed = await finish({
      outcome: 'signed_in',
      returnTo: '/device?user_code=AAAA-1111',
      signedIn,
    });
    expect(malformed.headers.get('Location')).toBe('/device');
    expect(setCookies(malformed).some(cookie => cookie.startsWith('__Host-uts_device_'))).toBe(
      false
    );
    const refused = await finish({ outcome: 'no_session', returnTo: stored });
    const html = await refused.text();
    expect(html).toContain('<a href="/device" class="back-link">Back</a>');
    expect(html).not.toContain('user_code');
    expect(html).not.toContain('BCDF');
  });
});

describe('SSO routes', () => {
  it('starts with the domain of the address and answers a page that navigates to WorkOS', async () => {
    const { methods, calls } = methodsWith({
      startFlow: async () => ({ outcome: 'started', workosConnectionId: 'conn_1' }),
    });
    const response = await handleSsoRequest(
      new Request(`${ISSUER}/signin/sso/start`, {
        method: 'POST',
        headers: { Origin: ISSUER, 'Content-Type': 'application/x-www-form-urlencoded' },
        body: 'email=Person%40Corp.Example&return_to=%2Fsignin%2Fdone',
      }),
      '/signin/sso/start',
      methods
    );
    // No redirect: a form submission's redirect chain would put WorkOS's own redirect to the
    // org's identity provider under the sign-in page's form-action.
    expect(response?.status).toBe(200);
    expect(response?.headers.get('Location')).toBeNull();
    expect(response?.headers.get('Content-Security-Policy')).toContain("form-action 'self';");
    expect(response?.headers.get('Content-Security-Policy')).toContain("default-src 'none'");
    expect(setCookies(response ?? new Response())[0]).toMatch(/^__Host-uts_flow_[0-9a-f]{16}=/);
    const html = (await response?.text()) ?? '';
    const target = /<meta http-equiv="refresh" content="0;url=([^"]+)">/.exec(html)?.[1] ?? '';
    const location = new URL(target.replaceAll('&amp;', '&'));
    expect(location.origin + location.pathname).toBe('https://api.workos.com/sso/authorize');
    expect(location.searchParams.get('connection')).toBe('conn_1');
    // The typed address, normalized, so WorkOS and the identity provider do not ask for it again.
    expect(location.searchParams.get('login_hint')).toBe('person@corp.example');
    expect(html).toContain('id="continue"');
    expect(calls).toMatchObject([
      { method: 'startFlow', input: { provider: 'workos', ssoDomain: 'corp.example' } },
    ]);
  });

  it('rejects malformed email addresses before starting a flow', async () => {
    const { methods, calls } = methodsWith({
      startFlow: async () => ({ outcome: 'started', workosConnectionId: 'conn_1' }),
    });
    for (const email of [
      'person@corp',
      'person@corp..example',
      'person@-corp.example',
      'person@corp-.example',
      'person@corp.example.',
      'person@corp.123',
      'person@corp.e',
      `person@${'a'.repeat(250)}.example`,
      'person@corp.example/path',
      'Person <person@corp.example>',
      'person@corp.example,other@corp.example',
    ]) {
      const response = await handleSsoRequest(
        new Request(`${ISSUER}/signin/sso/start`, {
          method: 'POST',
          headers: { Origin: ISSUER, 'Content-Type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({ email, return_to: '/signin/done' }).toString(),
        }),
        '/signin/sso/start',
        methods
      );
      expect(response?.status).toBe(400);
      const html = (await response?.text()) ?? '';
      expect(html).toContain('Enter your work email address.');
    }
    expect(calls).toEqual([]);
  });

  it('starts SSO for a valid mixed-case punycode address after normalization', async () => {
    const { methods, calls } = methodsWith({
      startFlow: async () => ({ outcome: 'started', workosConnectionId: 'conn_1' }),
    });
    const response = await handleSsoRequest(
      new Request(`${ISSUER}/signin/sso/start`, {
        method: 'POST',
        headers: { Origin: ISSUER, 'Content-Type': 'application/x-www-form-urlencoded' },
        body: 'email=%20Person%2Btag%40Corp.Xn--P1ai%20&return_to=%2Fsignin%2Fdone',
      }),
      '/signin/sso/start',
      methods
    );
    expect(response?.status).toBe(200);
    expect(calls).toMatchObject([
      { method: 'startFlow', input: { provider: 'workos', ssoDomain: 'corp.xn--p1ai' } },
    ]);
  });

  it('sends WorkOS the PKCE verifier of the challenge its start carried', async () => {
    const { methods, calls } = methodsWith({
      startFlow: async () => ({ outcome: 'started', workosConnectionId: 'conn_1' }),
      readFlow: async () => ({
        intent: 'sign_in',
        returnTo: '/signin/done',
        connection: null,
        organization: null,
        appOrganizationId: null,
      }),
      completeFlow: async () => ({
        outcome: 'signed_in',
        returnTo: '/signin/done',
        signedIn: {
          sessionId: crypto.randomUUID(),
          accountId: 'a',
          accountCreated: false,
          methodLinked: false,
          authTime: new Date(),
          amr: ['oauth'] as const,
        },
      }),
    });
    const start = await handleSsoRequest(
      new Request(`${ISSUER}/signin/sso/start`, {
        method: 'POST',
        headers: { Origin: ISSUER, 'Content-Type': 'application/x-www-form-urlencoded' },
        body: 'email=person%40corp.example&return_to=%2Fsignin%2Fdone',
      }),
      '/signin/sso/start',
      methods
    );
    if (start === null) throw new Error('expected the SSO start');
    const cookie = cookiePair(setCookies(start)[0]);
    const target =
      /<meta http-equiv="refresh" content="0;url=([^"]+)">/.exec(await start.text())?.[1] ?? '';
    const authorize = new URL(target.replaceAll('&amp;', '&')).searchParams;
    expect(authorize.get('code_challenge_method')).toBe('S256');

    const exchanges: { url: string; body: URLSearchParams }[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      if (typeof init?.body !== 'string') throw new Error('expected a form body');
      exchanges.push({
        url: input instanceof Request ? input.url : String(input),
        body: new URLSearchParams(init.body),
      });
      return Response.json({
        profile: {
          id: 'prof_1',
          connection_id: 'conn_1',
          organization_id: 'org_1',
          email: 'person@corp.example',
        },
      });
    });
    const query = new URLSearchParams({ code: 'c', state: authorize.get('state') ?? '' });
    const finished = await handleSsoRequest(
      new Request(`${ISSUER}/signin/sso/callback?${query.toString()}`, {
        headers: { Cookie: cookie },
      }),
      '/signin/sso/callback',
      methods
    );
    expect(finished?.status).toBe(303);
    expect(exchanges.map(exchange => exchange.url)).toEqual(['https://api.workos.com/sso/token']);
    const verifier = exchanges[0].body.get('code_verifier') ?? '';
    expect(verifier).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(base64url(await sha256(verifier))).toBe(authorize.get('code_challenge'));
    expect(calls.map(call => call.method)).toContain('completeFlow');
  });

  it('binds an automatic device SSO renewal in the stored return path, not a cookie', async () => {
    const appOrganizationId = crypto.randomUUID();
    const binding = { accountId: 'oauth/device-renewal', sessionId: crypto.randomUUID() };
    const marked = deviceRenewalReturnTo('/device', binding);
    const renewalFlow = {
      intent: 'sign_in' as const,
      returnTo: marked,
      connection: 'conn_1',
      organization: 'org_1',
      appOrganizationId,
    };
    const authority: OrgAuthority = {
      kind: 'ok',
      appOrganizationId,
      orgName: 'Example',
      workosOrganizationId: 'org_1',
      workosConnectionIds: ['conn_1'],
      workosConnectionId: 'conn_1',
      verifiedDomains: ['example.test'],
      enforcement: 'required',
    };
    const completed: CompleteFlowResult = {
      outcome: 'signed_in',
      returnTo: marked,
      signedIn: {
        sessionId: crypto.randomUUID(),
        accountId: binding.accountId,
        accountCreated: false,
        methodLinked: false,
        authTime: new Date(),
        amr: ['oauth'] as const,
      },
    };
    let renewalReads = 0;
    const { methods, calls } = methodsWith({
      startFlow: async () => ({ outcome: 'started', workosConnectionId: 'conn_1' }),
      readFlow: async () => renewalFlow,
      ssoAuthorityOf: async () => authority,
      completeFlow: async () => completed,
      readRenewalSession: async () => {
        renewalReads += 1;
        return null;
      },
    });
    const sso = methods.settings.sso;
    if (sso.status !== 'on') throw new Error('expected SSO on');
    const session = 'D'.repeat(43);
    const started = await startSso(
      new Request(`${ISSUER}/device`, {
        headers: { Cookie: `${SESSION_COOKIE}=${session}` },
      }),
      methods,
      sso,
      new URLSearchParams(),
      'person@example.test',
      '/device',
      null,
      binding
    );
    // The binding is in the stored flow only: no page or URL carries it.
    expect(calls.find(call => call.method === 'startFlow')?.input).toMatchObject({
      returnTo: expect.stringContaining('uts_device_renew='),
    });
    const html = await started.text();
    expect(html).not.toContain('uts_device_renew');
    expect(html).toContain('id="device-code-clear"');
    const flowCookie = setCookies(started).find(cookie => cookie.startsWith('__Host-uts_flow_'));
    if (flowCookie === undefined) throw new Error('expected the flow cookie');
    const target = /<meta http-equiv="refresh" content="0;url=([^"]+)">/.exec(html)?.[1] ?? '';
    const state = new URL(target.replaceAll('&amp;', '&')).searchParams.get('state');
    if (state === null) throw new Error('expected the flow state');
    const identityOfB = async () => ({
      status: 'ok' as const,
      identity: {
        subject: 'workos-other-account',
        email: 'other@example.test',
        emailProven: false,
        workosConnectionId: 'conn_1',
        workosOrganizationId: 'org_1',
      },
    });
    const callback = (cookie: string | null) =>
      new Request(`${ISSUER}/signin/sso/callback?code=c&state=${state}`, {
        headers: {
          Cookie:
            cookie === null ? flowCookie.split(';')[0] : `${flowCookie.split(';')[0]}; ${cookie}`,
        },
      });

    // Without the initiating session cookie the callback is refused before the settlement.
    const exchange = vi.fn(identityOfB);
    const refused = await finishFlow(callback(null), methods, 'workos', state, exchange);
    expect(refused.status).toBe(400);
    expect(exchange).not.toHaveBeenCalled();
    expect(calls.some(call => call.method === 'completeFlow')).toBe(false);

    // With it, the settlement receives its hash and the completed redirect strips the marker.
    const finished = await finishFlow(
      callback(`${SESSION_COOKIE}=${session}`),
      methods,
      'workos',
      state,
      identityOfB
    );
    expect(finished.status).toBe(303);
    expect(new URL(finished.headers.get('Location') ?? '', ISSUER).pathname).toBe('/device');
    expect(calls.find(call => call.method === 'completeFlow')?.input).toMatchObject({
      currentSessionTokenHash: await sha256(session),
    });
    // A successful renewal needs no error page, so it never reads the renewal session.
    expect(renewalReads).toBe(0);
  });

  it('offers the session-bound sign-out when a device renewal is refused or cancelled', async () => {
    const binding = { accountId: 'oauth/device-renewal', sessionId: crypto.randomUUID() };
    const marked = deviceRenewalReturnTo('/device', binding);
    const state = 'S'.repeat(43);
    const binder = 'B'.repeat(43);
    const flowCookie = `${flowCookieName(await sha256(state))}=${binder}`;
    const session = 'V'.repeat(43);
    const approval = await approvalSession(session);
    const refusedResult: CompleteFlowResult = { outcome: 'link_required', returnTo: marked };
    const flow = {
      intent: 'sign_in' as const,
      returnTo: marked,
      connection: 'conn_1',
      organization: 'org_1',
      appOrganizationId: crypto.randomUUID(),
    };
    const authority: OrgAuthority = {
      kind: 'ok',
      appOrganizationId: flow.appOrganizationId,
      orgName: 'Example',
      workosOrganizationId: 'org_1',
      workosConnectionIds: ['conn_1'],
      workosConnectionId: 'conn_1',
      verifiedDomains: ['example.test'],
      enforcement: 'required',
    };
    const identityOf = async () => ({
      status: 'ok' as const,
      identity: {
        subject: 'workos-other-account',
        email: 'other@example.test',
        emailProven: false,
        workosConnectionId: 'conn_1',
        workosOrganizationId: 'org_1',
      },
    });
    const reads: Uint8Array[] = [];
    const { methods } = methodsWith({
      readFlow: async () => flow,
      readRenewalSession: async tokenHash => {
        reads.push(tokenHash);
        return { sessionId: binding.sessionId, accountId: binding.accountId };
      },
      ssoAuthorityOf: async () => authority,
      completeFlow: async () => refusedResult,
    });
    const cookie = `${flowCookie}; ${SESSION_COOKIE}=${session}`;
    const expectRecovery = async (page: Response) => {
      expect(page.status).toBeGreaterThanOrEqual(400);
      const html = await page.text();
      expect(html).toContain('action="/device/sign-out"');
      expect(html).toContain(`name="approval_session" value="${approval}"`);
      // The bare way back to /device would start the same stale session again.
      expect(html).not.toContain('class="back-link"');
    };

    // A refusal after the code was spent, and a cancellation before it, both end at the form
    // that signs this session out and starts a fresh sign-in.
    await expectRecovery(
      await finishFlow(
        new Request(`${ISSUER}/signin/sso/callback?code=c&state=${state}`, {
          headers: { Cookie: cookie },
        }),
        methods,
        'workos',
        state,
        identityOf
      )
    );
    await expectRecovery(
      await finishFlow(
        new Request(`${ISSUER}/signin/sso/callback?error=access_denied&state=${state}`, {
          headers: { Cookie: cookie },
        }),
        methods,
        'workos',
        state,
        null
      )
    );
    const cancelled = await handleSsoRequest(
      new Request(`${ISSUER}/signin/sso/callback?error=server_error&state=${state}`, {
        headers: { Cookie: cookie },
      }),
      '/signin/sso/callback',
      methods
    );
    if (cancelled === null) throw new Error('expected the callback page');
    await expectRecovery(cancelled);
    // The read is by the cookie's hash, never the raw cookie.
    const expectedHash = await sha256(session);
    expect(reads.length).toBeGreaterThan(0);
    for (const read of reads) expect(read).toEqual(expectedHash);

    // Neither half of the binding may match alone: a new session on the same account and the
    // same session on another account both get no form bound to them, only the plain way back.
    const strangerArm = async (live: { accountId: string; sessionId: string }) => {
      const { methods: otherTab } = methodsWith({
        readFlow: async () => flow,
        readRenewalSession: async () => live,
        ssoAuthorityOf: async () => authority,
        completeFlow: async () => refusedResult,
      });
      const page = await finishFlow(
        new Request(`${ISSUER}/signin/sso/callback?code=c&state=${state}`, {
          headers: { Cookie: cookie },
        }),
        otherTab,
        'workos',
        state,
        identityOf
      );
      const html = await page.text();
      expect(html).not.toContain('action="/device/sign-out"');
      expect(html).not.toContain('name="approval_session"');
      expect(html).toContain('<a href="/device" class="back-link">Back</a>');
      // The renewal marker is server-only and never reaches the rendered way back.
      expect(html).not.toContain('uts_device_renew');
    };
    await strangerArm({ accountId: binding.accountId, sessionId: crypto.randomUUID() });
    await strangerArm({ accountId: 'acct-other', sessionId: binding.sessionId });
    await strangerArm({ accountId: 'oauth/another-account', sessionId: crypto.randomUUID() });

    // A store read that failed cannot verify the session: neither a form bound to whoever holds
    // the cookie nor a way back into the loop this renewal came from.
    const { methods: brokenStore } = methodsWith({
      readFlow: async () => flow,
      readRenewalSession: async () => {
        throw new Error('store read failed');
      },
      ssoAuthorityOf: async () => authority,
      completeFlow: async () => refusedResult,
    });
    const broken = await finishFlow(
      new Request(`${ISSUER}/signin/sso/callback?code=c&state=${state}`, {
        headers: { Cookie: cookie },
      }),
      brokenStore,
      'workos',
      state,
      identityOf
    );
    const brokenHtml = await broken.text();
    expect(brokenHtml).not.toContain('action="/device/sign-out"');
    expect(brokenHtml).not.toContain('name="approval_session"');
    expect(brokenHtml).not.toContain('class="back-link"');
  });

  it('logs renewal recovery store failures with structured attribution and trace correlation', async () => {
    const binding = { accountId: 'oauth/device-renewal', sessionId: crypto.randomUUID() };
    const marked = deviceRenewalReturnTo('/device', binding);
    const state = 'S'.repeat(43);
    const binder = 'B'.repeat(43);
    const session = 'V'.repeat(43);
    const flowCookie = `${flowCookieName(await sha256(state))}=${binder}`;
    const cookie = `${flowCookie}; ${SESSION_COOKIE}=${session}`;
    const traceId = '4bf92f3577b34da6a3ce929d0e0e4736';
    const trace = {
      traceparent: `00-${traceId}-00f067aa0ba902b7-01`,
      traceId,
    };
    const flow = {
      intent: 'sign_in' as const,
      returnTo: marked,
      connection: 'conn_1',
      organization: 'org_1',
      appOrganizationId: crypto.randomUUID(),
    };
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const logs = () => errors.mock.calls.map(([line]) => JSON.parse(String(line)));
    const recoveryRequest = () =>
      new Request(`${ISSUER}/signin/sso/callback?error=server_error&state=${state}`, {
        headers: { Cookie: cookie },
      });
    try {
      await runWithTraceContext(trace, async () => {
        const { methods: sessionFailure } = methodsWith({
          readFlow: async () => flow,
          readRenewalSession: async () => {
            throw storeFailure('retryable');
          },
        });
        const sessionPage = await handleSsoRequest(
          recoveryRequest(),
          '/signin/sso/callback',
          sessionFailure
        );
        if (sessionPage === null) throw new Error('expected the callback page');
        expect(sessionPage.status).toBe(400);
        const sessionHtml = await sessionPage.text();
        expect(sessionHtml).not.toContain('action="/device/sign-out"');

        const { methods: genericFailure } = methodsWith({
          readFlow: async () => flow,
          readRenewalSession: async () => {
            throw new Error('renewal-session-secret-message');
          },
        });
        await handleSsoRequest(recoveryRequest(), '/signin/sso/callback', genericFailure);

        const { methods: flowFailure } = methodsWith({
          readFlow: async () => {
            throw storeFailure('permanent');
          },
        });
        const flowPage = await handleSsoRequest(
          recoveryRequest(),
          '/signin/sso/callback',
          flowFailure
        );
        if (flowPage === null) throw new Error('expected the callback page');
        expect(flowPage.status).toBe(400);
        const flowHtml = await flowPage.text();
        expect(flowHtml).not.toContain('action="/device/sign-out"');
        expect(flowHtml).not.toContain('name="approval_session"');

        expect(logs()).toEqual([
          {
            event: 'uts.oauth.store_failed',
            endpoint: 'signin_renewal_session',
            failure: 'retryable',
            sqlState: '08006',
            traceId,
          },
          {
            event: 'uts.oauth.failed',
            endpoint: 'signin_renewal_session',
            error: 'Error',
            traceId,
          },
          {
            event: 'uts.oauth.store_failed',
            endpoint: 'signin_renewal_flow_read',
            failure: 'permanent',
            sqlState: '23514',
            traceId,
          },
        ]);
        const serialized = errors.mock.calls.map(([line]) => String(line)).join('\n');
        for (const sensitive of [
          state,
          binder,
          session,
          binding.accountId,
          binding.sessionId,
          'renewal-session-secret-message',
        ])
          expect(serialized).not.toContain(sensitive);
      });
    } finally {
      errors.mockRestore();
    }
  });

  it('keeps the tab code on an ordinary WorkOS sign-in that returns to /device', async () => {
    const { methods } = methodsWith({
      startFlow: async () => ({ outcome: 'started', workosConnectionId: 'conn_1' }),
    });
    const response = await handleSsoRequest(
      new Request(`${ISSUER}/signin/sso/start`, {
        method: 'POST',
        headers: { Origin: ISSUER, 'Content-Type': 'application/x-www-form-urlencoded' },
        body: 'email=Person%40Corp.Example&return_to=%2Fdevice',
      }),
      '/signin/sso/start',
      methods
    );
    const html = (await response?.text()) ?? '';
    expect(html).toContain('data-page="continue"');
    expect(html).not.toContain('device-code-clear');
  });

  it('links a cancelled hinted SSO start back to the SSO form, not the old session confirmation', async () => {
    const state = 'S'.repeat(43);
    const flowCookie = flowCookieName(await sha256(state));
    const hinted = '/authorize?client_id=kilo-mobile&sso=true&domain=acme.com';
    const { methods } = methodsWith({
      readFlow: async () => ({
        intent: 'sign_in',
        returnTo: hinted,
        connection: 'conn_1',
        organization: 'org_1',
        appOrganizationId: crypto.randomUUID(),
      }),
    });
    const response = await handleSsoRequest(
      new Request(
        `${ISSUER}/signin/sso/callback?${new URLSearchParams({ error: 'access_denied', state }).toString()}`,
        { headers: { Cookie: `${flowCookie}=${'B'.repeat(43)}` } }
      ),
      '/signin/sso/callback',
      methods
    );
    expect(response?.status).toBe(400);
    const html = (await response?.text()) ?? '';
    const href = /<a href="([^"]+)" class="back-link">Back<\/a>/.exec(html)?.[1] ?? '';
    const back = new URL(href.replaceAll('&amp;', '&'), ISSUER);
    expect(back.pathname).toBe('/authorize');
    expect(back.searchParams.get('sso')).toBe('true');
    expect(back.searchParams.get('domain')).toBe('acme.com');
  });

  it('drops the sign-in hint only when a hinted SSO start completes', async () => {
    const state = 'S'.repeat(43);
    const flowCookie = flowCookieName(await sha256(state));
    const hinted = '/authorize?client_id=kilo-mobile&sso=true&domain=acme.com';
    const { methods } = methodsWith({
      readFlow: async () => ({
        intent: 'sign_in',
        returnTo: hinted,
        connection: null,
        organization: null,
        appOrganizationId: null,
      }),
      completeFlow: async () => ({
        outcome: 'signed_in',
        returnTo: hinted,
        signedIn: {
          sessionId: crypto.randomUUID(),
          accountId: 'a',
          accountCreated: false,
          methodLinked: false,
          authTime: new Date(),
          amr: ['oauth'] as const,
        },
      }),
    });
    const response = await finishFlow(
      new Request(`${ISSUER}/signin/oauth/google/callback`, {
        headers: { Cookie: `${flowCookie}=${'B'.repeat(43)}` },
      }),
      methods,
      'google',
      state,
      async () => ({
        status: 'ok',
        identity: {
          subject: 'g-hint',
          email: null,
          emailProven: false,
          workosConnectionId: null,
          workosOrganizationId: null,
        },
      })
    );
    expect(response.status).toBe(303);
    const location = new URL(response.headers.get('Location') ?? '/', ISSUER);
    expect(location.pathname).toBe('/authorize');
    expect(location.searchParams.get('client_id')).toBe('kilo-mobile');
    expect(location.searchParams.has('sso')).toBe(false);
    expect(location.searchParams.has('domain')).toBe(false);
  });

  it('refuses a start posted from another site', async () => {
    const { methods, calls } = methodsWith({});
    const response = await handleSsoRequest(
      new Request(`${ISSUER}/signin/sso/start`, {
        method: 'POST',
        headers: {
          Origin: 'https://evil.example',
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: 'email=a%40corp.example',
      }),
      '/signin/sso/start',
      methods
    );
    expect(response?.status).toBe(403);
    expect(calls).toEqual([]);
  });

  const DEVICE_COOKIE = 'D'.repeat(43);

  /** A device approval's SSO start: its form's fields, its cookie and its approval binding. */
  const deviceSsoStart = (
    approval: string | null,
    options: { cookie?: string; returnTo?: string; clientIp?: string } = {}
  ) => {
    const body = new URLSearchParams({
      email: 'Person@Corp.Example',
      return_to: options.returnTo ?? '/device',
    });
    if (approval !== null) body.set('approval_session', approval);
    const headers: Record<string, string> = {
      Origin: ISSUER,
      'Content-Type': 'application/x-www-form-urlencoded',
    };
    if (options.cookie !== undefined) headers.Cookie = `${SESSION_COOKIE}=${options.cookie}`;
    if (options.clientIp !== undefined) headers['CF-Connecting-IP'] = options.clientIp;
    return new Request(`${ISSUER}/signin/sso/start`, {
      method: 'POST',
      headers,
      body: body.toString(),
    });
  };

  it('offers the device sign-in again when a requested SSO start refuses', async () => {
    const approval = await approvalSession(DEVICE_COOKIE);
    const { methods } = methodsWith({
      startFlow: async () => ({ outcome: 'no_sso_connection' }),
    });
    const response = await handleSsoRequest(
      deviceSsoStart(approval, { cookie: DEVICE_COOKIE }),
      '/signin/sso/start',
      methods
    );
    // The refusal keeps its own status and words; the session stays until the button is used.
    expect(response?.status).toBe(404);
    expect(response?.headers.get('Set-Cookie')).toBeNull();
    const html = (await response?.text()) ?? '';
    expect(html).toContain('Single sign-on is not set up for this email domain.');
    expect(html).toContain('id="device-sign-in-again-form"');
    expect(html).toContain('action="/device/sign-out"');
    expect(html).toContain(`name="approval_session" value="${approval}"`);
    expect(html).toContain('id="device-sign-in-again"');
    expect(html).toContain('class="back-link"');
  });

  it('offers that sign-in again when the SSO start is unavailable', async () => {
    const approval = await approvalSession(DEVICE_COOKIE);
    const { methods } = methodsWith({
      startFlow: async () => {
        throw storeFailure('retryable');
      },
    });
    const response = await handleSsoRequest(
      deviceSsoStart(approval, { cookie: DEVICE_COOKIE }),
      '/signin/sso/start',
      methods
    );
    expect(response?.status).toBe(503);
    expect(response?.headers.get('Retry-After')).toBe('2');
    expect(response?.headers.get('Set-Cookie')).toBeNull();
    const html = (await response?.text()) ?? '';
    expect(html).toContain('Sign-in is not available right now.');
    expect(html).toContain('id="device-sign-in-again-form"');
    expect(html).toContain(`name="approval_session" value="${approval}"`);
  });

  it('offers that sign-in again when the SSO starts are rate limited', async () => {
    const approval = await approvalSession(DEVICE_COOKIE);
    const { methods } = methodsWith({
      startFlow: async () => ({ outcome: 'started', workosConnectionId: 'conn_1' }),
    });
    let response: Response | null = null;
    for (let index = 0; index < 61; index++) {
      response = await handleSsoRequest(
        deviceSsoStart(approval, { cookie: DEVICE_COOKIE, clientIp: '203.0.113.77' }),
        '/signin/sso/start',
        methods
      );
    }
    expect(response?.status).toBe(429);
    expect(response?.headers.get('Retry-After')).not.toBeNull();
    const html = (await response?.text()) ?? '';
    expect(html).toContain('Too many sign-in attempts from your network.');
    expect(html).toContain('id="device-sign-in-again-form"');
  });

  it('keeps the device sign-in again when SSO was turned off', async () => {
    const approval = await approvalSession(DEVICE_COOKIE);
    const { methods: configured } = methodsWith({});
    const methods: SignInMethods = {
      ...configured,
      settings: { ...configured.settings, sso: { status: 'off' } },
    };
    const response = await handleSsoRequest(
      deviceSsoStart(approval, { cookie: DEVICE_COOKIE }),
      '/signin/sso/start',
      methods
    );
    // The page rendered while SSO was on still ends its session and signs in afresh.
    expect(response?.status).toBe(404);
    const html = (await response?.text()) ?? '';
    expect(html).toContain('Single sign-on is not available.');
    expect(html).toContain('id="device-sign-in-again-form"');
    expect(html).toContain(`name="approval_session" value="${approval}"`);
    // Every other request answers as an unhandled route while SSO is off.
    for (const request of [
      deviceSsoStart(approval),
      deviceSsoStart('x'.repeat(43), { cookie: DEVICE_COOKIE }),
      deviceSsoStart(approval, { cookie: DEVICE_COOKIE, returnTo: '/signin/done' }),
      new Request(`${ISSUER}/signin/sso/start`, {
        method: 'POST',
        headers: { Origin: ISSUER, 'Content-Type': 'application/x-www-form-urlencoded' },
        body: 'email=a%40corp.example',
      }),
    ]) {
      expect(await handleSsoRequest(request, '/signin/sso/start', methods)).toBeNull();
    }
  });

  it('renders no device sign-in for a binding the session never showed', async () => {
    const approval = await approvalSession(DEVICE_COOKIE);
    const { methods } = methodsWith({
      startFlow: async () => ({ outcome: 'no_sso_connection' }),
    });
    for (const request of [
      deviceSsoStart('x'.repeat(43), { cookie: DEVICE_COOKIE }),
      deviceSsoStart(approval),
      deviceSsoStart(approval, { cookie: 'E'.repeat(43) }),
      deviceSsoStart(approval, { cookie: DEVICE_COOKIE, returnTo: '/signin/done' }),
    ]) {
      const response = await handleSsoRequest(request, '/signin/sso/start', methods);
      expect(response?.status).toBe(404);
      const html = (await response?.text()) ?? '';
      expect(html).not.toContain('device-sign-in-again-form');
    }
  });
});

describe('IdP-initiated SSO', () => {
  const CONNECTION = 'conn_01E4ZCR3C56J083X43JQXF3JK5';
  const DOMAIN = 'corp.example';
  const card = {
    connectionId: CONNECTION,
    organizationId: 'org_1',
    domains: [DOMAIN],
    appOrganizationId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  };
  const SESSION_COOKIE = 'A'.repeat(43);

  /** The `kilo-web` authorization request a tile click's sign-in endpoint forwards. */
  function webPending(ssoConnectionId: string | null = CONNECTION): PendingAuthorization {
    return {
      client: { kind: 'confidential_web', clientId: 'kilo-web', name: 'Kilo' },
      redirectUri: WEB_CALLBACK,
      scopes: ['session-ingest:instances.read'],
      audiences: ['kiloSessionIngest'],
      orgHint: null,
      ...(ssoConnectionId === null ? {} : { ssoConnectionId }),
    };
  }

  function authorizeUrl(connectionId = CONNECTION): string {
    return `${ISSUER}/authorize?${new URLSearchParams({
      client_id: 'kilo-web',
      redirect_uri: WEB_CALLBACK,
      connection_id: connectionId,
    }).toString()}`;
  }

  function arrival(ip: string, connectionId = CONNECTION): Request {
    return new Request(authorizeUrl(connectionId), { headers: { 'CF-Connecting-IP': ip } });
  }

  function posted(ip: string, binding?: string, origin = ISSUER): Request {
    return new Request(authorizeUrl(), {
      method: 'POST',
      headers: {
        Origin: origin,
        'Content-Type': 'application/x-www-form-urlencoded',
        'CF-Connecting-IP': ip,
      },
      body: new URLSearchParams(binding === undefined ? {} : { confirmation: binding }).toString(),
    });
  }

  function handoffWith(
    implementation: ProviderFixture,
    session: BrowserSession | null | (() => BrowserSession | null) = null
  ) {
    const { methods, calls } = methodsWith(implementation);
    const deps = {
      ...fakeSignIn({
        readSession: async () => (typeof session === 'function' ? session() : session),
      }).deps,
      methods,
    };
    return { handoff: signInHandoff(deps, null), calls };
  }

  /** The card's form binding for `view` and the browser session the card was shown to. */
  function bindingFor(
    request: Request,
    view: { connectionId: string; organizationId: string; domains: readonly string[] },
    sessionId = 'anonymous'
  ): Promise<string> {
    return idpConfirmationBinding(
      {
        connectionId: view.connectionId,
        sessionId,
        organizationId: view.organizationId,
        domains: view.domains,
      },
      request
    );
  }

  it('shows the connection card on a GET, with no session and no start', async () => {
    const { handoff, calls } = handoffWith({
      ssoConnectionCard: async () => card,
      startFlow: async () => {
        throw new Error('a GET starts nothing');
      },
    });
    const result = await handoff(arrival('203.0.113.20'), webPending());
    if (result.status !== 'interaction') throw new Error('expected the confirmation card');
    expect(result.response.status).toBe(200);
    expect(result.response.headers.get('Set-Cookie')).toBeNull();
    expect(result.response.headers.get('Cache-Control')).toBe('no-store');
    const html = await result.response.text();
    expect(html).toContain(`Continue with ${DOMAIN} SSO`);
    expect(html).toContain('Use another sign-in method');
    expect(html).not.toContain('type="email"');
    expect(html).not.toContain('turnstile');
    expect(calls).toEqual([]);
  });

  it("starts the named connection only from the card's same-origin POST", async () => {
    const { handoff, calls } = handoffWith({
      ssoConnectionCard: async () => card,
      startFlow: async () => ({ outcome: 'started', workosConnectionId: 'conn_1' }),
    });
    const binding = await bindingFor(arrival('203.0.113.21'), card);
    const result = await handoff(posted('203.0.113.21', binding), webPending());
    if (result.status !== 'interaction') throw new Error('expected the continue page');
    expect(result.response.status).toBe(200);
    const html = await result.response.text();
    const target = /<meta http-equiv="refresh" content="0;url=([^"]+)">/.exec(html)?.[1] ?? '';
    const location = new URL(target.replaceAll('&amp;', '&'));
    expect(location.origin + location.pathname).toBe('https://api.workos.com/sso/authorize');
    expect(location.searchParams.get('connection')).toBe('conn_1');
    const [flowCookie] = setCookies(result.response);
    expect(flowCookie).toMatch(/^__Host-uts_flow_[0-9a-f]{16}=/);
    const { challenge } = await flowSecrets(cookiePair(flowCookie).split('=')[1]);
    expect(location.searchParams.get('code_challenge')).toBe(challenge);
    expect(location.searchParams.get('code_challenge_method')).toBe('S256');
    expect(calls).toMatchObject([
      {
        method: 'startFlow',
        input: {
          provider: 'workos',
          ssoDomain: null,
          ssoConnectionId: CONNECTION,
          ssoConfirmed: { organizationId: 'org_1', domains: [DOMAIN] },
          intent: { kind: 'sign_in' },
        },
      },
    ]);
  });

  it('re-renders the card for a POST whose confirmation does not bind', async () => {
    const { handoff, calls } = handoffWith({
      ssoConnectionCard: async () => card,
      startFlow: async () => {
        throw new Error('an unbound post starts nothing');
      },
    });
    for (const request of [posted('203.0.113.22'), posted('203.0.113.22', 'B'.repeat(43))]) {
      const result = await handoff(request, webPending());
      if (result.status !== 'interaction') throw new Error('expected the confirmation card');
      expect(result.response.status).toBe(200);
      expect(await result.response.text()).toContain(`Continue with ${DOMAIN} SSO`);
      expect(result.response.headers.get('Set-Cookie')).toBeNull();
    }
    expect(calls).toEqual([]);
  });

  it('re-renders the card when another issuer account signed in between the card and the POST', async () => {
    const later = {
      sessionId: 'session-2',
      accountId: 'account-2',
      authTime: new Date(),
      amr: ['passkey'] as const,
    };
    const { handoff, calls } = handoffWith(
      {
        ssoConnectionCard: async () => card,
        startFlow: async () => {
          throw new Error('a stale card starts nothing');
        },
      },
      () => ({ ...later, amr: [...later.amr] })
    );
    const stale = await bindingFor(arrival('203.0.113.27'), card, 'session-1');
    const result = await handoff(posted('203.0.113.27', stale), webPending());
    if (result.status !== 'interaction') throw new Error('expected a fresh confirmation card');
    expect(result.response.status).toBe(200);
    expect(await result.response.text()).toContain(`Continue with ${DOMAIN} SSO`);
    expect(calls).toEqual([]);
  });

  it('re-renders the card when the connection organization changed between the card and the POST', async () => {
    const current = {
      connectionId: CONNECTION,
      organizationId: 'org_1',
      domains: [DOMAIN],
      appOrganizationId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    };
    const { handoff, calls } = handoffWith({
      ssoConnectionCard: async () => current,
      startFlow: async () => {
        throw new Error('a stale card starts nothing');
      },
    });
    const stale = await bindingFor(posted('203.0.113.28'), current);
    Object.assign(current, { organizationId: 'org_2', domains: ['new.example'] });
    const result = await handoff(posted('203.0.113.28', stale), webPending());
    if (result.status !== 'interaction') throw new Error('expected a fresh confirmation card');
    expect(result.response.status).toBe(200);
    expect(await result.response.text()).toContain('Continue with new.example SSO');
    expect(calls).toEqual([]);
  });

  it('starts nothing for a confirmation posted from another site', async () => {
    const { handoff, calls } = handoffWith({
      ssoConnectionCard: async () => card,
      startFlow: async () => {
        throw new Error('a cross-site post starts nothing');
      },
    });
    const binding = await bindingFor(arrival('203.0.113.26'), card);
    const result = await handoff(
      posted('203.0.113.26', binding, 'https://evil.example'),
      webPending()
    );
    if (result.status !== 'interaction') throw new Error('expected the sign-in page');
    expect(result.response.status).toBe(200);
    expect(result.response.headers.get('Set-Cookie')).toBeNull();
    expect(calls).toEqual([]);
  });

  it('answers the ordinary sign-in page when the connection is not one this issuer serves', async () => {
    const { handoff, calls } = handoffWith({
      ssoConnectionCard: async () => undefined,
      startFlow: async () => {
        throw new Error('an unknown connection starts nothing');
      },
    });
    const result = await handoff(arrival('203.0.113.23'), webPending('conn_unknown'));
    if (result.status !== 'interaction') throw new Error('expected the sign-in page');
    expect(result.response.status).toBe(200);
    expect(result.response.headers.get('Set-Cookie')).toBeNull();
    const html = await result.response.text();
    expect(html).toContain('Sign in');
    // Neither the page nor its return targets keep a connection this issuer could not offer.
    expect(html).not.toContain('connection_id');
    expect(calls).toEqual([]);
  });

  it('answers the ordinary sign-in page instead of an error when the lookup is rate-limited', async () => {
    const ip = '203.0.113.24';
    for (let lookup = 0; lookup < 60; lookup++) {
      expect(anonymousWriteRetryAfter(ip, 'sso_connection_lookup')).toBeNull();
    }
    let lookups = 0;
    const { handoff, calls } = handoffWith({
      ssoConnectionCard: async () => {
        lookups += 1;
        throw new Error('a rate-limited lookup reads nothing');
      },
    });
    const result = await handoff(arrival(ip), webPending());
    if (result.status !== 'interaction') throw new Error('expected the sign-in page');
    expect(result.response.status).toBe(200);
    expect(result.response.headers.get('Set-Cookie')).toBeNull();
    expect(lookups).toBe(0);
    expect(calls).toEqual([]);
  });

  it('reuses a session that signed in through the same connection, without a card', async () => {
    const { handoff, calls } = handoffWith(
      { ssoConnectionCard: async () => card },
      {
        sessionId: 'session-1',
        accountId: 'account-1',
        authTime: new Date(),
        amr: ['sso'],
        ssoConnectionId: CONNECTION,
        ssoOrganizationId: 'org_1',
      }
    );
    const request = new Request(authorizeUrl(), {
      headers: { Cookie: `__Host-uts_session=${SESSION_COOKIE}` },
    });
    expect(await handoff(request, webPending())).toMatchObject({ status: 'approved' });
    expect(calls).toEqual([]);
  });

  it('keeps prompt=consent on cancellation and consumes it only on completed WorkOS return', async () => {
    const matching = {
      sessionId: 'session-1',
      accountId: 'account-1',
      authTime: new Date(),
      amr: ['sso' as const],
      ssoConnectionId: CONNECTION,
      ssoOrganizationId: 'org_1',
    };
    let storedReturnTo: string | null = null;
    const { handoff, calls } = handoffWith(
      {
        ssoConnectionCard: async () => card,
        startFlow: async input => {
          storedReturnTo = input.returnTo;
          return { outcome: 'started', workosConnectionId: 'conn_1' };
        },
      },
      matching
    );
    const cookie = `__Host-uts_session=${SESSION_COOKIE}`;
    const promptUrl = `${authorizeUrl()}&prompt=consent`;
    const shown = await handoff(
      new Request(promptUrl, { headers: { Cookie: cookie } }),
      webPending()
    );
    if (shown.status !== 'interaction') throw new Error('expected the confirmation card');
    const shownHtml = await shown.response.text();
    expect(shownHtml).toContain('idp-confirm');
    expect(shownHtml).toContain('already signed in to Kilo');
    expect(calls).toEqual([]);
    const confirmation = /name="confirmation" value="([^"]+)"/.exec(shownHtml)?.[1] ?? '';
    expect(confirmation).not.toBe('');
    const postedResult = await handoff(
      new Request(promptUrl, {
        method: 'POST',
        headers: {
          Cookie: cookie,
          Origin: ISSUER,
          'Content-Type': 'application/x-www-form-urlencoded',
          'CF-Connecting-IP': '203.0.113.99',
        },
        body: new URLSearchParams({ confirmation }).toString(),
      }),
      webPending()
    );
    if (postedResult.status !== 'interaction') throw new Error('expected the WorkOS continuation');
    if (storedReturnTo === null) throw new Error('expected a stored flow');
    const stored: string = storedReturnTo;
    expect(stored).toContain('connection_id=');
    expect(stored).toContain('prompt=consent');

    // Cancellation returns to the stored flow URL: the old matching session must still see the card.
    const afterCancel = handoffWith({ ssoConnectionCard: async () => card }, matching);
    const cancelled = await afterCancel.handoff(
      new Request(`${ISSUER}${stored}`, { headers: { Cookie: cookie } }),
      webPending()
    );
    expect(cancelled.status).toBe('interaction');

    // Driving finishFlow for a verified named WorkOS completion strips prompt=consent on the 303
    // redirect for confidential_web, while a third-party authorize URL keeps prompt=consent.
    const runWorkosFinish = async (returnTo: string): Promise<string> => {
      const state = 'W'.repeat(43);
      const binder = 'B'.repeat(43);
      const appOrganizationId = crypto.randomUUID();
      const flowCookie = `${flowCookieName(await sha256(state))}=${binder}`;
      const { methods } = methodsWith({
        readFlow: async () => ({
          intent: 'sign_in',
          returnTo,
          connection: CONNECTION,
          organization: 'org_1',
          appOrganizationId,
        }),
        ssoAuthorityOf: async () => ({
          kind: 'ok',
          appOrganizationId,
          orgName: 'Example',
          workosOrganizationId: 'org_1',
          workosConnectionIds: [CONNECTION],
          workosConnectionId: CONNECTION,
          verifiedDomains: ['example.test'],
          enforcement: 'required',
        }),
        completeFlow: async () => ({
          outcome: 'signed_in',
          returnTo,
          signedIn: {
            accountId: 'account-1',
            sessionId: 'session-2',
            accountCreated: false,
            methodLinked: false,
            authTime: new Date(),
            amr: ['oauth'] as const,
          },
        }),
      });
      const res = await finishFlow(
        new Request(`${ISSUER}/signin/sso/callback?code=c&state=${state}`, {
          headers: { Cookie: flowCookie },
        }),
        methods,
        'workos',
        state,
        async () => ({
          status: 'ok',
          identity: {
            subject: 'workos-user',
            email: 'user@example.test',
            emailProven: true,
            workosConnectionId: CONNECTION,
            workosOrganizationId: 'org_1',
          },
        })
      );
      expect(res.status).toBe(303);
      return res.headers.get('Location') ?? '';
    };
    const thirdPartyWithIgnoredConn = `/authorize?client_id=https%3A%2F%2Fclient.example.test%2Foauth&connection_id=${encodeURIComponent(CONNECTION)}&prompt=consent`;
    expect(await runWorkosFinish(thirdPartyWithIgnoredConn)).toContain('prompt=consent');
    const completed = await runWorkosFinish(stored);
    expect(completed).toContain('connection_id=');
    expect(completed).not.toContain('prompt=');
    const resumed = handoffWith(
      {
        ssoConnectionCard: async () => card,
        startFlow: async () => {
          throw new Error('a completed return starts nothing');
        },
      },
      { ...matching, sessionId: 'session-2' }
    );
    const approved = await resumed.handoff(
      new Request(`${ISSUER}${completed}`, { headers: { Cookie: cookie } }),
      webPending()
    );
    expect(approved).toMatchObject({ status: 'approved' });
  });

  it('shows the card when a live session did not sign in through the named connection', async () => {
    const { handoff, calls } = handoffWith(
      { ssoConnectionCard: async () => card },
      {
        sessionId: 'session-1',
        accountId: 'account-1',
        authTime: new Date(),
        amr: ['passkey'],
      }
    );
    const request = new Request(authorizeUrl(), {
      headers: { Cookie: `__Host-uts_session=${SESSION_COOKIE}` },
    });
    const result = await handoff(request, webPending());
    if (result.status !== 'interaction') throw new Error('expected the confirmation card');
    expect(result.response.status).toBe(200);
    expect(await result.response.text()).toContain('already signed in to Kilo');
    expect(calls).toEqual([]);
  });

  it('shows the ordinary page for a named connection this issuer cannot offer, even with a session', async () => {
    const { handoff, calls } = handoffWith(
      { ssoConnectionCard: async () => undefined },
      {
        sessionId: 'session-1',
        accountId: 'account-1',
        authTime: new Date(),
        amr: ['passkey'],
      }
    );
    const request = new Request(authorizeUrl('conn_unknown'), {
      headers: { Cookie: `__Host-uts_session=${SESSION_COOKIE}` },
    });
    const result = await handoff(request, webPending('conn_unknown'));
    if (result.status !== 'interaction') throw new Error('expected the sign-in page');
    expect(result.response.status).toBe(200);
    expect(calls).toEqual([]);
  });

  it('shows the ordinary page when the authorization names no connection', async () => {
    const { handoff, calls } = handoffWith({
      ssoConnectionCard: async () => {
        throw new Error('no connection means no card');
      },
      startFlow: async () => {
        throw new Error('a start without a connection never names one');
      },
    });
    const result = await handoff(arrival('203.0.113.25'), webPending(null));
    if (result.status !== 'interaction') throw new Error('expected the sign-in page');
    expect(result.response.status).toBe(200);
    expect(result.response.headers.get('Set-Cookie')).toBeNull();
    expect(calls).toEqual([]);
  });

  it('keeps exactly one mode=signup and drops a repeated or invalid mode', async () => {
    const page = async (values: string[]) => {
      const { handoff } = handoffWith({});
      const url = new URL(authorizeUrl());
      for (const value of values) url.searchParams.append('mode', value);
      const result = await handoff(
        new Request(url.toString(), { headers: { 'CF-Connecting-IP': '203.0.113.26' } }),
        webPending(null)
      );
      if (result.status !== 'interaction') throw new Error('expected the sign-in page');
      return await result.response.text();
    };
    expect(await page(['signup'])).toContain('Create your Kilo account');
    expect(await page(['signup', 'signup'])).toContain('Sign in or create an account');
    expect(await page(['signup', 'signup'])).not.toContain('mode=signup');
    const invalid = await page(['foo']);
    expect(invalid).toContain('Sign in or create an account');
    expect(invalid).not.toContain('mode=foo');
  });

  it('reuses nothing for a session of the same connection but another organization', async () => {
    const { handoff, calls } = handoffWith(
      { ssoConnectionCard: async () => card },
      {
        sessionId: 'session-1',
        accountId: 'account-1',
        authTime: new Date(),
        amr: ['sso'],
        ssoConnectionId: CONNECTION,
        ssoOrganizationId: 'org_2',
      }
    );
    const request = new Request(authorizeUrl(), {
      headers: { Cookie: `__Host-uts_session=${SESSION_COOKIE}` },
    });
    const result = await handoff(request, webPending());
    if (result.status !== 'interaction') throw new Error('expected the confirmation card');
    expect(result.response.status).toBe(200);
    expect(await result.response.text()).toContain(`Continue with ${DOMAIN} SSO`);
    expect(calls).toEqual([]);
  });

  it('shows the method picker for the card alternative, even with a live issuer session', async () => {
    const passkey = {
      sessionId: 'session-1',
      accountId: 'account-1',
      authTime: new Date(),
      amr: ['passkey'] as const,
    };
    const { handoff } = handoffWith(
      {
        ssoConnectionCard: async () => card,
        startFlow: async () => {
          throw new Error('the picker starts nothing');
        },
      },
      () => ({ ...passkey, amr: [...passkey.amr] })
    );
    const shown = await handoff(arrival('203.0.113.30'), webPending());
    if (shown.status !== 'interaction') throw new Error('expected the confirmation card');
    const html = await shown.response.text();
    const href = /href="([^"]+)" class="back-link">Use another sign-in method/.exec(html)?.[1];
    if (href === undefined) throw new Error('the card has no alternative link');
    const alternative = new URL(href.replaceAll('&amp;', '&'), ISSUER);
    expect(alternative.searchParams.get('connection_id')).toBeNull();
    expect(alternative.searchParams.get(UTS_SIGNIN_CHOICE_PARAM)).toBe('1');
    expect(alternative.searchParams.get('client_id')).toBe('kilo-web');

    const picked = await handoff(
      new Request(alternative, { headers: { Cookie: `__Host-uts_session=${SESSION_COOKIE}` } }),
      webPending(null)
    );
    if (picked.status !== 'interaction') throw new Error('expected the method picker');
    const picker = await picked.response.text();
    expect(picker).toContain('data-page="sign-in"');
    expect(picker).not.toContain('idp-confirm');
    // A passkey sign-in from this picker navigates to the selector-free authorization request: a
    // reload of the picker's own URL would show the picker again instead of approving.
    const passkeyReturn = /data-return-to="([^"]+)"/.exec(picker)?.[1];
    if (passkeyReturn === undefined) throw new Error('the picker names no passkey return path');
    const passkeyTarget = new URL(passkeyReturn.replaceAll('&amp;', '&'), ISSUER);
    expect(passkeyTarget.pathname).toBe('/authorize');
    expect(passkeyTarget.searchParams.get('client_id')).toBe('kilo-web');
    expect(passkeyTarget.searchParams.get('connection_id')).toBeNull();
    expect(passkeyTarget.searchParams.get(UTS_SIGNIN_CHOICE_PARAM)).toBeNull();

    // The same live session is approved without the explicit choice, so the signal is load-bearing.
    const selectorFree = new URL(
      `/authorize?${new URLSearchParams({ client_id: 'kilo-web', redirect_uri: WEB_CALLBACK }).toString()}`,
      ISSUER
    );
    const automatic = await handoff(
      new Request(selectorFree, { headers: { Cookie: `__Host-uts_session=${SESSION_COOKIE}` } }),
      webPending(null)
    );
    expect(automatic).toMatchObject({ status: 'approved' });
  });

  it('verifies a matching WorkOS return without the anonymous card window', async () => {
    const ip = '203.0.113.31';
    for (let lookup = 0; lookup < 60; lookup++) {
      expect(anonymousWriteRetryAfter(ip, 'sso_connection_lookup')).toBeNull();
    }
    let lookups = 0;
    const { handoff } = handoffWith(
      {
        ssoConnectionCard: async () => {
          lookups += 1;
          return card;
        },
      },
      {
        sessionId: 'session-1',
        accountId: 'account-1',
        authTime: new Date(),
        amr: ['sso'],
        ssoConnectionId: CONNECTION,
        ssoOrganizationId: 'org_1',
      }
    );
    const result = await handoff(
      new Request(authorizeUrl(), {
        headers: {
          Cookie: `__Host-uts_session=${SESSION_COOKIE}`,
          'CF-Connecting-IP': ip,
        },
      }),
      webPending()
    );
    expect(result).toMatchObject({ status: 'approved' });
    expect(lookups).toBe(1);
  });

  it("starts the confirmed connection without spending the card's window on its POST", async () => {
    const ip = '203.0.113.32';
    for (let lookup = 0; lookup < 60; lookup++) {
      expect(anonymousWriteRetryAfter(ip, 'sso_connection_lookup')).toBeNull();
    }
    const binding = await bindingFor(posted(ip), card);
    const { handoff } = handoffWith({
      ssoConnectionCard: async () => card,
      startFlow: async () => ({ outcome: 'started', workosConnectionId: 'conn_1' }),
    });
    const result = await handoff(posted(ip, binding), webPending());
    if (result.status !== 'interaction') throw new Error('expected the continue page');
    expect(result.response.status).toBe(200);
    expect(await result.response.text()).toContain('id="continue"');
  });

  it('requires fresh authentication on the ordinary fallback for a connection hint', async () => {
    const { handoff } = handoffWith({ ssoConnectionCard: async () => undefined });
    const target = new URL(authorizeUrl());
    target.searchParams.set('scope', 'openid');
    target.searchParams.set('prompt', 'consent login');
    const result = await handoff(new Request(target), webPending());
    if (result.status !== 'interaction') throw new Error('expected the sign-in page');
    const html = await result.response.text();
    const returnTo = /data-return-to="([^"]+)"/.exec(html)?.[1]?.replaceAll('&amp;', '&');
    if (returnTo === undefined) throw new Error('the picker names no passkey return path');
    const next = new URL(returnTo, ISSUER);
    expect(next.searchParams.get('connection_id')).toBeNull();
    expect(next.searchParams.get('prompt')).toBe('login');
    expect(requiresReauthentication(returnTo)).toBe(true);
  });

  it('leaves the selector-free ordinary page when the confirmed start cannot begin', async () => {
    const ip = '203.0.113.33';
    const binding = await bindingFor(posted(ip), card);
    const { handoff, calls } = handoffWith({
      ssoConnectionCard: async () => card,
      startFlow: async () => ({ outcome: 'no_sso_connection' }),
    });
    const result = await handoff(posted(ip, binding), webPending());
    if (result.status !== 'interaction') throw new Error('expected the sign-in page');
    const html = await result.response.text();
    expect(result.response.status).toBe(200);
    expect(html).toContain('Sign in');
    expect(html).not.toContain('connection_id');
    expect(calls).toEqual([
      { method: 'startFlow', input: expect.objectContaining({ ssoConnectionId: CONNECTION }) },
    ]);
  });

  it('bounds anonymous card POSTs before the lookup, leaving the GETs their own window', async () => {
    const ip = '203.0.113.34';
    for (let post = 0; post < 60; post++) {
      expect(anonymousWriteRetryAfter(ip, 'sso_connection_confirm')).toBeNull();
    }
    let lookups = 0;
    const { handoff, calls } = handoffWith({
      ssoConnectionCard: async () => {
        lookups += 1;
        throw new Error('a rate-limited POST reads no card');
      },
    });
    const result = await handoff(posted(ip, 'B'.repeat(43)), webPending());
    if (result.status !== 'interaction') throw new Error('expected the sign-in page');
    expect(result.response.status).toBe(200);
    expect(await result.response.text()).toContain('Sign in');
    expect(lookups).toBe(0);
    expect(calls).toEqual([]);
    // The exhausted POST window leaves the GETs alone: the same address still sees the card.
    const fresh = handoffWith({ ssoConnectionCard: async () => card });
    const shown = await fresh.handoff(arrival(ip), webPending());
    if (shown.status !== 'interaction') throw new Error('expected the confirmation card');
    expect(await shown.response.text()).toContain(`Continue with ${DOMAIN} SSO`);
  });

  it('charges every card POST its window, even for a matching session', async () => {
    const ip = '203.0.113.37';
    for (let post = 0; post < 60; post++) {
      expect(anonymousWriteRetryAfter(ip, 'sso_connection_confirm')).toBeNull();
    }
    let lookups = 0;
    const matching = {
      sessionId: 'session-1',
      accountId: 'account-1',
      authTime: new Date(),
      amr: ['sso'] as const,
      ssoConnectionId: CONNECTION,
      ssoOrganizationId: 'org_1',
    };
    const { handoff, calls } = handoffWith(
      {
        ssoConnectionCard: async () => {
          lookups += 1;
          return card;
        },
      },
      () => ({ ...matching, amr: [...matching.amr] })
    );
    // A matching session never exempts the POST: the POST could still start a flow, and it is the
    // window's subject, so an exhausted window answers the ordinary page without reading the card.
    const result = await handoff(
      new Request(authorizeUrl(), {
        method: 'POST',
        headers: {
          Origin: ISSUER,
          'Content-Type': 'application/x-www-form-urlencoded',
          'CF-Connecting-IP': ip,
          Cookie: `__Host-uts_session=${SESSION_COOKIE}`,
        },
        body: new URLSearchParams({ confirmation: 'B'.repeat(43) }).toString(),
      }),
      webPending()
    );
    if (result.status !== 'interaction') throw new Error('expected the sign-in page');
    expect(result.response.status).toBe(200);
    expect(await result.response.text()).toContain('Sign in');
    expect(lookups).toBe(0);
    expect(calls).toEqual([]);
    // The matching GET is the one request the windows exempt: it reuses the session's return.
    const passive = await handoff(
      new Request(authorizeUrl(), {
        headers: {
          Cookie: `__Host-uts_session=${SESSION_COOKIE}`,
          'CF-Connecting-IP': ip,
        },
      }),
      webPending()
    );
    expect(passive).toMatchObject({ status: 'approved' });
    expect(lookups).toBe(1);
  });

  it('spends no IdP lookup or confirmation window on an ordinary request', async () => {
    const ip = '203.0.113.38';
    let lookups = 0;
    const { handoff } = handoffWith({
      ssoConnectionCard: async () => {
        lookups += 1;
        return card;
      },
      startFlow: async () => ({ outcome: 'started', workosConnectionId: 'conn_1' }),
    });
    const plain = `${ISSUER}/authorize?${new URLSearchParams({
      client_id: 'kilo-web',
      redirect_uri: WEB_CALLBACK,
    }).toString()}`;
    // Far past either window: an ordinary authorization request names no connection, so none of
    // them may spend the IdP lookup or confirmation budget.
    for (let request = 0; request < 70; request++) {
      const shown = await handoff(
        new Request(plain, { headers: { 'CF-Connecting-IP': ip } }),
        webPending(null)
      );
      expect(shown).toMatchObject({ status: 'interaction' });
    }
    expect(lookups).toBe(0);
    // The named GET still reads its card, and its confirmation POST still starts the flow.
    const named = await handoff(arrival(ip), webPending());
    if (named.status !== 'interaction') throw new Error('expected the confirmation card');
    expect(await named.response.text()).toContain(`Continue with ${DOMAIN} SSO`);
    expect(lookups).toBe(1);
    const binding = await bindingFor(posted(ip), card);
    const started = await handoff(posted(ip, binding), webPending());
    if (started.status !== 'interaction') throw new Error('expected the continue page');
    expect(await started.response.text()).toContain('id="continue"');
  });

  it('answers the ordinary page for a cross-site POST of a named connection, without a card read', async () => {
    let lookups = 0;
    const matching = {
      sessionId: 'session-1',
      accountId: 'account-1',
      authTime: new Date(),
      amr: ['sso'] as const,
      ssoConnectionId: CONNECTION,
      ssoOrganizationId: 'org_1',
    };
    const { handoff, calls } = handoffWith(
      {
        ssoConnectionCard: async () => {
          lookups += 1;
          return card;
        },
        startFlow: async () => {
          throw new Error('a cross-site post starts nothing');
        },
      },
      () => ({ ...matching, amr: [...matching.amr] })
    );
    const result = await handoff(
      new Request(authorizeUrl(), {
        method: 'POST',
        headers: {
          Origin: 'https://evil.example',
          'Content-Type': 'application/x-www-form-urlencoded',
          'CF-Connecting-IP': '203.0.113.39',
          Cookie: `__Host-uts_session=${SESSION_COOKIE}`,
        },
        body: new URLSearchParams({ confirmation: 'B'.repeat(43) }).toString(),
      }),
      webPending()
    );
    if (result.status !== 'interaction') throw new Error('expected the sign-in page');
    const html = await result.response.text();
    expect(html).toContain('Sign in');
    // Neither the card nor the matching session is used: no read, no approval, no hint kept.
    expect(html).not.toContain('connection_id');
    expect(lookups).toBe(0);
    expect(calls).toEqual([]);
  });

  it('re-renders the card for a stale POST when another tab signed into the connection', async () => {
    // The card was opened while signed out; another tab then signed into the same connection and
    // its exact organization. The old POST must not approve that newer session unconfirmed.
    const later = {
      sessionId: 'session-2',
      accountId: 'account-2',
      authTime: new Date(),
      amr: ['sso'] as const,
      ssoConnectionId: CONNECTION,
      ssoOrganizationId: 'org_1',
    };
    const { handoff, calls } = handoffWith(
      {
        ssoConnectionCard: async () => card,
        startFlow: async () => {
          throw new Error('a stale card starts nothing');
        },
      },
      () => ({ ...later, amr: [...later.amr] })
    );
    const stale = await bindingFor(posted('203.0.113.35'), card);
    const result = await handoff(
      new Request(authorizeUrl(), {
        method: 'POST',
        headers: {
          Origin: ISSUER,
          'Content-Type': 'application/x-www-form-urlencoded',
          'CF-Connecting-IP': '203.0.113.35',
          Cookie: `__Host-uts_session=${SESSION_COOKIE}`,
        },
        body: new URLSearchParams({ confirmation: stale }).toString(),
      }),
      webPending()
    );
    if (result.status !== 'interaction') throw new Error('expected a fresh confirmation card');
    expect(result.response.status).toBe(200);
    const html = await result.response.text();
    expect(html).toContain('already signed in to Kilo');
    expect(html).toContain(`Continue with ${DOMAIN} SSO`);
    expect(calls).toEqual([]);
  });

  it('re-renders the card when authority sync changed the connection before the start', async () => {
    const changed = {
      connectionId: CONNECTION,
      organizationId: 'org_2',
      domains: ['new.example'],
      appOrganizationId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    };
    let cardReads = 0;
    const { handoff, calls } = handoffWith({
      ssoConnectionCard: async () => {
        cardReads += 1;
        return cardReads === 1 ? card : changed;
      },
      startFlow: async () => ({ outcome: 'sso_changed' }),
    });
    const binding = await bindingFor(posted('203.0.113.36'), card);
    const result = await handoff(posted('203.0.113.36', binding), webPending());
    if (result.status !== 'interaction') throw new Error('expected a fresh confirmation card');
    expect(result.response.status).toBe(200);
    const html = await result.response.text();
    expect(html).toContain('Continue with new.example SSO');
    expect(html).not.toContain(`Continue with ${DOMAIN} SSO`);
    expect(result.response.headers.get('Set-Cookie')).toBeNull();
    expect(calls).toMatchObject([
      {
        method: 'startFlow',
        input: {
          ssoConfirmed: { organizationId: 'org_1', domains: [DOMAIN] },
        },
      },
    ]);
  });
});

describe('one address field', () => {
  /** The sign-in page's address form: one post to the email start, without a Turnstile token. */
  const post = (email: string, clientIp: string, fields: Record<string, string> = {}) =>
    new Request(`${ISSUER}/signin/email/start`, {
      method: 'POST',
      headers: {
        Origin: ISSUER,
        'Content-Type': 'application/x-www-form-urlencoded',
        'CF-Connecting-IP': clientIp,
      },
      body: new URLSearchParams({ email, return_to: '/signin/done', ...fields }),
    });
  const stored = async () => ({
    outcome: 'stored' as const,
    id: '11111111-1111-4111-8111-111111111111',
    withCode: true,
    expiresAt: new Date(Date.now() + 600_000),
  });

  it('starts SSO for an address whose domain has an SSO connection, and sends no email', async () => {
    const mail: SignInEmail[] = [];
    const looked: string[] = [];
    const { methods, calls } = methodsWith(
      {
        ssoDispatchOf: async domain => {
          looked.push(domain);
          return 'sso';
        },
        startFlow: async () => ({ outcome: 'started', workosConnectionId: 'conn_1' }),
        startEmail: stored,
      },
      mail
    );
    const response = await handleEmailRequest(
      post('Person@Corp.Example', '203.0.113.1'),
      '/signin/email/start',
      methods
    );
    expect(response?.status).toBe(200);
    expect(setCookies(response ?? new Response())[0]).toMatch(/^__Host-uts_flow_[0-9a-f]{16}=/);
    const html = (await response?.text()) ?? '';
    const target = /<meta http-equiv="refresh" content="0;url=([^"]+)">/.exec(html)?.[1] ?? '';
    const location = new URL(target.replaceAll('&amp;', '&'));
    expect(location.origin + location.pathname).toBe('https://api.workos.com/sso/authorize');
    expect(location.searchParams.get('connection')).toBe('conn_1');
    expect(looked).toEqual(['corp.example']);
    expect(calls).toMatchObject([
      {
        method: 'startFlow',
        input: { provider: 'workos', ssoDomain: 'corp.example', returnTo: '/signin/done' },
      },
    ]);
    expect(mail).toEqual([]);
  });

  it('offers the choice for an optional SSO domain, keeping the email beside the organization', async () => {
    const mail: SignInEmail[] = [];
    const { methods, calls } = methodsWith(
      {
        ssoDispatchOf: async () => 'optional',
        startFlow: async () => {
          throw new Error('unexpected SSO start');
        },
        startEmail: stored,
      },
      mail
    );
    const response = await handleEmailRequest(
      post('person@corp.example', '203.0.113.6', { device_code: 'bcdf ghjk' }),
      '/signin/email/start',
      methods
    );
    expect(response?.status).toBe(200);
    const html = (await response?.text()) ?? '';
    const sso =
      /<form method="post" action="\/signin\/sso\/start" id="sso-choice-form">[\s\S]*?<\/form>/.exec(
        html
      )?.[0] ?? '';
    expect(sso).toContain('<input type="hidden" name="email" value="person@corp.example">');
    expect(sso).toContain('<input type="hidden" name="return_to" value="/signin/done">');
    const email =
      /<form method="post" action="\/signin\/email\/start" id="email-choice-form">[\s\S]*?<\/form>/.exec(
        html
      )?.[0] ?? '';
    expect(email).toContain('<input type="hidden" name="route" value="email">');
    expect(email).toContain('<input type="hidden" name="email" value="person@corp.example">');
    expect(email).toContain('<input type="hidden" name="device_code" value="bcdf ghjk">');
    // The choice starts nothing and sends nothing: its own forms post to the two routes.
    expect(response?.headers.get('Set-Cookie')).toBeNull();
    expect(calls).toEqual([]);
    expect(mail).toEqual([]);
  });

  it('serves 60 optional sign-ins from one office: a choice each, then an SSO start each', async () => {
    const { methods, calls } = methodsWith({
      ssoDispatchOf: async () => 'optional',
      startFlow: async () => ({ outcome: 'started', workosConnectionId: 'conn_1' }),
    });
    const office = '203.0.113.7';
    for (let visit = 0; visit < 60; visit++) {
      const choice = await handleEmailRequest(
        post('person@corp.example', office),
        '/signin/email/start',
        methods
      );
      expect(choice?.status).toBe(200);
      expect(await choice?.text()).toContain('id="sso-choice-form"');
    }
    // The choice form posts the SSO start itself: one start per visit, never a second charge for
    // the lookup the address form counted in its own window.
    for (let start = 0; start < 60; start++) {
      const response = await handleSsoRequest(
        new Request(`${ISSUER}/signin/sso/start`, {
          method: 'POST',
          headers: {
            Origin: ISSUER,
            'Content-Type': 'application/x-www-form-urlencoded',
            'CF-Connecting-IP': office,
          },
          body: new URLSearchParams({
            email: 'person@corp.example',
            return_to: '/signin/done',
          }).toString(),
        }),
        '/signin/sso/start',
        methods
      );
      expect(response?.status).toBe(200);
    }
    expect(calls.filter(call => call.method === 'startFlow')).toHaveLength(60);
  });

  it('sends the email code for an address without an SSO connection', async () => {
    const mail: SignInEmail[] = [];
    const { methods, calls } = methodsWith(
      { ssoDispatchOf: async () => 'none', startEmail: stored },
      mail
    );
    const response = await handleEmailRequest(
      post('person@example.com', '203.0.113.2'),
      '/signin/email/start',
      methods
    );
    expect(response?.status).toBe(200);
    expect(await response?.text()).toContain('id="email-code-form"');
    expect(calls.map(call => call.method)).toEqual(['startEmail']);
    expect(mail.map(message => message.to)).toEqual(['person@example.com']);
  });

  it('answers a retryable 503 when the SSO lookup fails, and starts nothing', async () => {
    const mail: SignInEmail[] = [];
    const { methods, calls } = methodsWith(
      {
        ssoDispatchOf: async () => {
          throw storeFailure('retryable');
        },
        startEmail: stored,
      },
      mail
    );
    const response = await handleEmailRequest(
      post('person@example.com', '203.0.113.3'),
      '/signin/email/start',
      methods
    );
    expect(response?.status).toBe(503);
    expect(response?.headers.get('Retry-After')).toBe('2');
    expect(await response?.text()).toContain(
      'Try again in a moment.</p>\n<p><a href="/signin/done" class="back-link">Back</a></p>'
    );
    expect(calls).toEqual([]);
    expect(mail).toEqual([]);
  });

  it('refuses an address whose org requires SSO but has no usable connection', async () => {
    const mail: SignInEmail[] = [];
    const { methods } = methodsWith(
      {
        ssoDispatchOf: async () => 'none',
        startEmail: async () => ({ outcome: 'sso_required' }),
      },
      mail
    );
    const response = await handleEmailRequest(
      post('person@required.example', '203.0.113.4'),
      '/signin/email/start',
      methods
    );
    expect(response?.status).toBe(403);
    expect(await response?.text()).toContain('Your organization requires single sign-on.');
    expect(mail).toEqual([]);
  });

  it('asks for an address when the field is empty, before any lookup', async () => {
    const { methods, calls } = methodsWith({
      ssoDispatchOf: async () => {
        throw new Error('unexpected lookup');
      },
    });
    const response = await handleEmailRequest(
      post('', '203.0.113.5'),
      '/signin/email/start',
      methods
    );
    expect(response?.status).toBe(400);
    expect(await response?.text()).toContain('Enter a valid email address.');
    expect(calls).toEqual([]);
  });

  it('counts the lookup and the SSO start in their own windows, one each', async () => {
    let lookups = 0;
    const { methods, calls } = methodsWith({
      ssoDispatchOf: async () => {
        lookups += 1;
        return 'sso';
      },
      startFlow: async () => ({ outcome: 'started', workosConnectionId: 'conn_1' }),
    });
    // One office network: its 60 SSO starts a minute all pass, so none is counted twice.
    for (let start = 0; start < 60; start++) {
      const response = await handleEmailRequest(
        post('person@corp.example', '203.0.113.60'),
        '/signin/email/start',
        methods
      );
      expect(response?.status).toBe(200);
    }
    const limited = await handleEmailRequest(
      post('person@corp.example', '203.0.113.60'),
      '/signin/email/start',
      methods
    );
    expect(limited?.status).toBe(429);
    expect(limited?.headers.get('Retry-After')).toMatch(/^\d+$/);
    expect(lookups).toBe(60);
    expect(calls.filter(call => call.method === 'startFlow')).toHaveLength(60);
  });

  it('throttles lookups that miss: the email window first, then the lookup window before the lookup', async () => {
    const mail: SignInEmail[] = [];
    let lookups = 0;
    const { methods, calls } = methodsWith(
      {
        ssoDispatchOf: async () => {
          lookups += 1;
          return 'none';
        },
        startEmail: stored,
      },
      mail
    );
    const statuses: number[] = [];
    for (let start = 0; start < 62; start++) {
      const response = await handleEmailRequest(
        post(`person${start}@example.com`, '203.0.113.61'),
        '/signin/email/start',
        methods
      );
      statuses.push(response?.status ?? 0);
    }
    // 10 emails, then the shared window answers 429 after the lookup; from the 61st request on,
    // the SSO window answers 429 before any lookup runs.
    expect(statuses.slice(0, 10).every(status => status === 200)).toBe(true);
    expect(statuses.slice(10).every(status => status === 429)).toBe(true);
    expect(lookups).toBe(60);
    expect(mail).toHaveLength(10);
    expect(calls.filter(call => call.method === 'startEmail')).toHaveLength(10);
  });

  it('takes the email route without the SSO lookup, and keeps the email checks', async () => {
    const mail: SignInEmail[] = [];
    const unexpectedLookup = async () => {
      throw new Error('unexpected lookup');
    };
    const { methods, calls } = methodsWith(
      { ssoDispatchOf: unexpectedLookup, startEmail: stored },
      mail
    );
    const response = await handleEmailRequest(
      post('person@corp.example', '203.0.113.62', { route: 'email' }),
      '/signin/email/start',
      methods
    );
    expect(response?.status).toBe(200);
    expect(await response?.text()).toContain('id="email-code-form"');
    expect(calls.map(call => call.method)).toEqual(['startEmail']);
    expect(mail.map(message => message.to)).toEqual(['person@corp.example']);

    const required = methodsWith({
      ssoDispatchOf: unexpectedLookup,
      startEmail: async () => ({ outcome: 'sso_required' }),
    });
    const refused = await handleEmailRequest(
      post('person@corp.example', '203.0.113.63', { route: 'email' }),
      '/signin/email/start',
      required.methods
    );
    expect(refused?.status).toBe(403);
    expect(await refused?.text()).toContain('Your organization requires single sign-on.');
  });
});

describe('email routes', () => {
  let posted = 0;
  /**
   * A form post. Each post comes from its own client address, so its own anonymous write windows
   * (src/signin/limits.ts), unless `clientIp` names a shared one.
   */
  function post(
    path: string,
    body: string,
    origin = ISSUER,
    clientIp: string | null = `198.18.${Math.floor(++posted / 256)}.${posted % 256}`
  ) {
    const headers: Record<string, string> = {
      Origin: origin,
      'Content-Type': 'application/x-www-form-urlencoded',
    };
    if (clientIp !== null) headers['CF-Connecting-IP'] = clientIp;
    return new Request(`${ISSUER}${path}`, { method: 'POST', headers, body });
  }

  async function emailCookieNameFor(token: string) {
    const linkHash = await sha256(token);
    const hex = [...linkHash.slice(0, 8)].map(byte => byte.toString(16).padStart(2, '0')).join('');
    return `__Host-uts_email_${hex}`;
  }

  it('stores the hashes first, then mails the link and the code', async () => {
    const mail: SignInEmail[] = [];
    const { methods, calls } = methodsWith(
      {
        startEmail: async () => ({
          outcome: 'stored',
          id: '11111111-1111-4111-8111-111111111111',
          withCode: true,
          expiresAt: new Date(Date.now() + 600_000),
        }),
      },
      mail
    );
    const response = await handleEmailRequest(
      post('/signin/email/start', 'email=Person%40Example.com&return_to=%2Fsignin%2Fdone'),
      '/signin/email/start',
      methods
    );
    expect(response?.status).toBe(200);
    expect(mail).toHaveLength(1);
    expect(mail[0].to).toBe('person@example.com');
    expect(mail[0].code).toMatch(/^\d{6}$/);
    const link = new URL(mail[0].link);
    expect(link.origin + link.pathname).toBe(`${ISSUER}/signin/email/link`);
    // The token rides in the fragment, which no request carries; the URL has no query.
    expect(link.search).toBe('');
    const token = new URLSearchParams(link.hash.slice(1)).get('t') ?? '';
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const stored = calls[0].input;
    expect(stored).toMatchObject({ email: 'person@example.com', returnTo: '/signin/done' });
    // Neither the code nor the link token reaches the store in clear.
    expect(JSON.stringify(stored)).not.toContain(mail[0].code ?? '');
    expect(JSON.stringify(stored)).not.toContain(token);
  });

  it('keeps the sign-in hint on the stored target, so a failure page returns to the hinted form', async () => {
    const mail: SignInEmail[] = [];
    const hinted = '/authorize?client_id=kilo-mobile&sso=true&domain=acme.com';
    const { methods, calls } = methodsWith(
      {
        startEmail: async () => ({
          outcome: 'stored',
          id: '11111111-1111-4111-8111-111111111111',
          withCode: true,
          expiresAt: new Date(Date.now() + 600_000),
        }),
      },
      mail
    );
    const response = await handleEmailRequest(
      post(
        '/signin/email/start',
        new URLSearchParams({ email: 'person@acme.com', return_to: hinted }).toString(),
        ISSUER,
        '203.0.113.31'
      ),
      '/signin/email/start',
      methods
    );
    expect(response?.status).toBe(200);
    expect(calls[0].input).toMatchObject({ returnTo: hinted });
  });

  it('mails the link alone while codes are stopped', async () => {
    const mail: SignInEmail[] = [];
    const { methods } = methodsWith(
      {
        startEmail: async () => ({
          outcome: 'stored',
          id: '11111111-1111-4111-8111-111111111111',
          withCode: false,
          expiresAt: new Date(),
        }),
      },
      mail
    );
    await handleEmailRequest(
      post('/signin/email/start', 'email=a%40example.com'),
      '/signin/email/start',
      methods
    );
    expect(mail[0].code).toBeNull();
  });

  it('mails nothing and answers 429 once the link-only emails of the hour are spent', async () => {
    const mail: SignInEmail[] = [];
    const { methods } = methodsWith(
      { startEmail: async () => ({ outcome: 'send_limited' }) },
      mail
    );
    const response = await handleEmailRequest(
      post('/signin/email/start', 'email=a%40example.com'),
      '/signin/email/start',
      methods
    );
    expect(response?.status).toBe(429);
    expect(await response?.text()).toContain('Too many sign-in emails');
    expect(response?.headers.get('Set-Cookie')).toBeNull();
    expect(mail).toEqual([]);
  });

  it('opens a landing page that holds no token, reads nothing, and runs only the served script', async () => {
    const { methods, calls } = methodsWith({});
    // A browser never sends the fragment; this is the request the emailed link makes.
    const response = await handleEmailRequest(
      new Request(`${ISSUER}/signin/email/link`),
      '/signin/email/link',
      methods
    );
    expect(response?.status).toBe(200);
    const html = (await response?.text()) ?? '';
    // The script builds the form from the fragment (test/script covers it); the page has none.
    expect(html).not.toContain('<form');
    expect(html).toContain('data-page="email-link-landing"');
    expect(html).toContain('This link is incomplete or expired. Request a new link.');
    // A mail scanner's GET changes nothing and reads nothing.
    expect(calls).toEqual([]);
    const policy = response?.headers.get('Content-Security-Policy') ?? null;
    expect(policy).toBe(pagePolicy("'self'"));
    expectScriptsAllowed(html, policy);
    expect(response?.headers.get('Referrer-Policy')).toBe('same-origin');
    expect(response?.headers.get('Cache-Control')).toBe('no-store');
    // The page's one script is the issuer's own file at its versioned URL, served as JavaScript.
    expect(SIGNIN_SCRIPT_URL).toMatch(/^\/signin\/assets\/signin\.js\?v=[A-Za-z0-9_-]{16}$/);
    expect(html).toContain(`<script src="${SIGNIN_SCRIPT_URL}" defer></script>`);
    const script = await handleRequest(
      new Request(`${ISSUER}${SIGNIN_SCRIPT_URL}`),
      env,
      createExecutionContext()
    );
    expect(script.status).toBe(200);
    expect(script.headers.get('Content-Type')).toBe('text/javascript; charset=utf-8');
    expect(script.headers.get('X-Content-Type-Options')).toBe('nosniff');
    expect(script.headers.get('Cache-Control')).toBe('public, max-age=31536000, immutable');
  });

  it('caches only the current script version, so no cache keeps it under another URL', async () => {
    const current = await (
      await handleRequest(
        new Request(`${ISSUER}${SIGNIN_SCRIPT_URL}`),
        env,
        createExecutionContext()
      )
    ).text();
    for (const path of [
      '/signin/assets/signin.js',
      '/signin/assets/signin.js?v=AAAAAAAAAAAAAAAA',
    ]) {
      const other = await handleRequest(
        new Request(`${ISSUER}${path}`),
        env,
        createExecutionContext()
      );
      expect(other.status).toBe(200);
      expect(other.headers.get('Cache-Control')).toBe('no-store');
      expect(await other.text()).toBe(current);
    }
  });

  it('serves the page stylesheet under the existing same-origin policy', async () => {
    const landing = await handleEmailRequest(
      new Request(`${ISSUER}/signin/email/link`),
      '/signin/email/link',
      methodsWith({}).methods
    );
    expect(landing?.headers.get('Content-Security-Policy')).toBe(pagePolicy("'self'"));
    expect(SIGNIN_STYLE_URL).toMatch(/^\/signin\/assets\/signin\.css\?v=[A-Za-z0-9_-]{16}$/);
    expect(await landing?.text()).toContain(`<link rel="stylesheet" href="${SIGNIN_STYLE_URL}">`);
    const lookup = (path: string) =>
      handleRequest(new Request(`${ISSUER}${path}`), env, createExecutionContext());
    const style = await lookup(SIGNIN_STYLE_URL);
    expect(style.status).toBe(200);
    expect(style.headers.get('Content-Type')).toBe('text/css; charset=utf-8');
    expect(style.headers.get('X-Content-Type-Options')).toBe('nosniff');
    expect(style.headers.get('Cache-Control')).toBe('public, max-age=31536000, immutable');
    const stale = await lookup(`${SIGNIN_STYLE_PATH}?v=AAAAAAAAAAAAAAAA`);
    expect(stale.headers.get('Cache-Control')).toBe('no-store');
    expect(await stale.text()).toBe(await style.text());
  });

  it('anchors the Last used badge to the tile corner, outside its layout row', async () => {
    const style = await (
      await handleRequest(
        new Request(`${ISSUER}${SIGNIN_STYLE_URL}`),
        env,
        createExecutionContext()
      )
    ).text();

    // The badge is out of flow at the tile's top-right, so its presence never moves the mark
    // or the label; the tile anchors it and keeps the overhang visible.
    expect(style).toMatch(/button, \.button \{[^}]*position: relative/);
    expect(style).toMatch(/button, \.button \{[^}]*overflow: visible/);
    expect(style).toMatch(/\.badge \{[^}]*position: absolute/);
    expect(style).toMatch(/\.badge \{[^}]*inset-block-start: 50%/);
    expect(style).toMatch(/\.badge \{[^}]*inset-inline-end: 0\.625rem/);
    expect(style).toMatch(/\.badge \{[^}]*transform: translateY\(-50%\)/);
    expect(style).toMatch(/\.badge \{[^}]*pointer-events: none/);
    // Primary buttons override the badge to a dark contrasting pill.
    expect(style).toMatch(
      /:is\(button, \.button\):not\([^)]*\) \.badge \{[^}]*color: var\(--primary-foreground\)/
    );
  });

  it('answers a link with the token in the query as expired, without the token or a statement', async () => {
    const { methods, calls } = methodsWith({});
    const token = 'T'.repeat(43);
    const response = await handleEmailRequest(
      new Request(`${ISSUER}/signin/email/link?token=${token}`),
      '/signin/email/link',
      methods
    );
    expect(response?.status).toBe(400);
    const html = (await response?.text()) ?? '';
    expect(html).toContain('This link has expired. Request a new link.');
    expect(html).not.toContain(token);
    expect(html).not.toContain('<form');
    expect(response?.headers.get('Referrer-Policy')).toBe('no-referrer');
    expect(calls).toEqual([]);
  });

  it('shows the address on the review, warns in another browser, and consumes nothing', async () => {
    const { methods, calls } = methodsWith({
      readEmailLink: async () => ({
        email: 'person@example.com',
        binderHash: new Uint8Array(32),
        returnTo: '/signin/done',
      }),
    });
    const token = 'T'.repeat(43);
    const response = await handleEmailRequest(
      post('/signin/email/link', `step=review&token=${token}`),
      '/signin/email/link',
      methods
    );
    expect(response?.status).toBe(200);
    const html = (await response?.text()) ?? '';
    expect(html).toContain('name="step" value="confirm"');
    expect(html).toContain(`name="token" value="${token}"`);
    expect(html).toContain('p…@example.com');
    // This request carries no binder cookie of the email, so the page warns and confirms.
    expect(html).toContain('another browser');
    expect(html).toContain('name="other_browser" value="confirmed"');
    expect(calls.map(call => call.method)).toEqual(['readEmailLink']);
    // The link returns to no authorization request, so its form stays on the issuer.
    expect(response?.headers.get('Content-Security-Policy')).toBe(pagePolicy("'self'"));
  });

  it('completes a same-browser review in one completeEmailLink call', async () => {
    const token = 'D'.repeat(43);
    const binder = 'E'.repeat(43);
    const cookieName = await emailCookieNameFor(token);
    const expectedBinderHash = await sha256(binder);
    const { methods, calls } = methodsWith({
      readEmailLink: async () => {
        throw new Error('same-browser review must not read the link first');
      },
      completeEmailLink: async input => {
        expect(input.otherBrowser).toBe(false);
        expect(input.binderHash).toEqual(expectedBinderHash);
        return {
          outcome: 'signed_in',
          returnTo: '/signin/done',
          signedIn: {
            sessionId: crypto.randomUUID(),
            accountId: 'a',
            accountCreated: false,
            methodLinked: false,
            authTime: new Date(),
            amr: ['oauth'] as const,
          },
        };
      },
    });
    const request = post('/signin/email/link', `step=review&token=${token}`);
    request.headers.set('Cookie', `${cookieName}=${binder}`);
    const response = await handleEmailRequest(request, '/signin/email/link', methods);
    expect(response?.status).toBe(200);
    const html = (await response?.text()) ?? '';
    expect(html).toContain('Signing you in.');
    expect(html).toContain('url=/signin/done');
    const cookies = setCookies(response ?? new Response());
    expect(cookies[0]).toMatch(/^__Host-uts_session=/);
    expect(cookies.some(cookie => cookie.startsWith('__Host-uts_last_method=email;'))).toBe(true);
    expect(cookies).toContain(`${cookieName}=; Path=/; Max-Age=0; Secure; HttpOnly; SameSite=Lax`);
    expect(calls.map(call => call.method)).toEqual(['completeEmailLink']);
  });

  it('re-posts a same-browser review after a transient completeEmailLink failure', async () => {
    const token = 'L'.repeat(43);
    const binder = 'M'.repeat(43);
    const cookieName = await emailCookieNameFor(token);
    const { methods, calls } = methodsWith({
      completeEmailLink: async () => {
        throw storeFailure('retryable');
      },
    });
    const request = post('/signin/email/link', `step=review&token=${token}`);
    request.headers.set('Cookie', `${cookieName}=${binder}`);
    const response = await handleEmailRequest(request, '/signin/email/link', methods);
    expect(response?.status).toBe(503);
    expect(response?.headers.get('Retry-After')).toBe('2');
    const html = (await response?.text()) ?? '';
    expect(html).toContain(
      '<form method="post" action="/signin/email/link" id="email-link-retry-form">'
    );
    expect(html).toContain('<input type="hidden" name="step" value="review">');
    expect(html).toContain(`<input type="hidden" name="token" value="${token}">`);
    expect(html).toContain('>Try again</button>');
    expect(calls.map(call => call.method)).toEqual(['completeEmailLink']);
  });

  it('completes a resolver-backed same-browser review through redeemOnly and settlement', async () => {
    const token = 'N'.repeat(43);
    const binder = 'O'.repeat(43);
    const cookieName = await emailCookieNameFor(token);
    const returnTo = '/signin/done';
    const { methods, calls } = methodsWith({
      completeEmailLink: async input => {
        expect(input.redeemOnly).toBe(true);
        expect(input.otherBrowser).toBe(false);
        return {
          outcome: 'redeemed_email',
          email: 'person@example.com',
          returnTo,
          turnstilePassed: false,
          bound: true,
        };
      },
      finishResolvedEmail: async input => {
        if (input.expectedAccount === undefined)
          return { outcome: 'account_missing', returnTo: input.proof.returnTo };
        return {
          outcome: 'signed_in',
          returnTo,
          signedIn: {
            sessionId: crypto.randomUUID(),
            accountId: input.expectedAccount,
            accountCreated: false,
            methodLinked: false,
            authTime: new Date(),
            amr: ['oauth'] as const,
          },
        };
      },
    });
    const resolve = vi.fn(async () => ({ outcome: 'ready' as const, accountId: 'web-account' }));
    const request = post('/signin/email/link', `step=review&token=${token}`);
    request.headers.set('Cookie', `${cookieName}=${binder}`);
    const response = await handleEmailRequest(request, '/signin/email/link', {
      ...methods,
      resolve,
    });
    expect(response?.status).toBe(200);
    expect((await response?.text()) ?? '').toContain('Signing you in.');
    expect(calls.map(call => call.method)).toEqual([
      'completeEmailLink',
      'finishResolvedEmail',
      'finishResolvedEmail',
    ]);
    expect(calls[0].input).toMatchObject({ redeemOnly: true, otherBrowser: false });
    expect(calls[1].input).not.toHaveProperty('expectedAccount');
    expect(calls[2].input).toMatchObject({
      expectedAccount: 'web-account',
      method: 'email_link',
    });
    expect(resolve).toHaveBeenCalledExactlyOnceWith(
      { provider: 'email', subject: 'person@example.com' },
      { oauthStepUp: true }
    );
  });

  it('renders the other-browser confirmation for a mismatched binder review without consuming', async () => {
    const token = 'F'.repeat(43);
    const binder = 'G'.repeat(43);
    const cookieName = await emailCookieNameFor(token);
    const { methods, calls } = methodsWith({
      completeEmailLink: async input => {
        expect(input.otherBrowser).toBe(false);
        expect(input.binderHash).not.toBeNull();
        return {
          outcome: 'confirm_other_browser',
          email: 'person@example.com',
          returnTo: '/signin/done',
        };
      },
    });
    const request = post('/signin/email/link', `step=review&token=${token}`);
    request.headers.set('Cookie', `${cookieName}=${binder}`);
    const response = await handleEmailRequest(request, '/signin/email/link', methods);
    expect(response?.status).toBe(200);
    const html = (await response?.text()) ?? '';
    expect(html).toContain('requested in another browser');
    expect(html).toContain('p…@example.com');
    expect(html).toContain('name="other_browser" value="confirmed"');
    expect(calls.map(call => call.method)).toEqual(['completeEmailLink']);
    expect(calls[0].input).toMatchObject({ otherBrowser: false });
  });

  it('restarts a recovery-link review whose binder does not match', async () => {
    const token = 'I'.repeat(43);
    const binder = 'J'.repeat(43);
    const cookieName = await emailCookieNameFor(token);
    const { methods, calls } = methodsWith({
      readEmailLink: async () => ({
        email: 'person@example.com',
        binderHash: await sha256('K'.repeat(43)),
        returnTo: '/signin/done',
        recovery: true,
      }),
      completeEmailLink: async input => {
        expect(input.otherBrowser).toBe(false);
        return { outcome: 'invalid_link' };
      },
    });
    const request = post('/signin/email/link', `step=review&token=${token}`);
    request.headers.set('Cookie', `${cookieName}=${binder}`);
    const response = await handleEmailRequest(request, '/signin/email/link', methods);
    expect(response?.status).toBe(409);
    expect(await response?.text()).toContain('Email recovery cannot finish here.');
    expect(calls.map(call => call.method)).toEqual(['completeEmailLink', 'readEmailLink']);
  });

  it('refuses a link post without a known step, from another site, or for an unknown link', async () => {
    const token = 'T'.repeat(43);
    for (const body of [`token=${token}`, `step=sign_in&token=${token}`, 'step=confirm&token=x']) {
      const { methods, calls } = methodsWith({});
      const response = await handleEmailRequest(
        post('/signin/email/link', body),
        '/signin/email/link',
        methods
      );
      expect(response?.status).toBe(400);
      expect(await response?.text()).toContain('This sign-in link expired or was already used');
      expect(calls).toEqual([]);
    }
    const foreign = methodsWith({});
    const refused = await handleEmailRequest(
      post('/signin/email/link', `step=review&token=${token}`, 'https://evil.example'),
      '/signin/email/link',
      foreign.methods
    );
    expect(refused?.status).toBe(403);
    expect(foreign.calls).toEqual([]);
    const unknown = methodsWith({ readEmailLink: async () => null });
    const expired = await handleEmailRequest(
      post('/signin/email/link', `step=review&token=${token}`),
      '/signin/email/link',
      unknown.methods
    );
    expect(expired?.status).toBe(400);
    expect(await expired?.text()).not.toContain(token);
  });

  it('signs in end to end from the fragment link: landing, then review completes in the same browser', async () => {
    // One email row, as the identity store keeps it: hashes only, consumed by the first confirm.
    let row: { linkHash: Uint8Array; binderHash: Uint8Array; consumed: boolean } | null = null;
    const same = (left: Uint8Array, right: Uint8Array) =>
      left.length === right.length && left.every((byte, index) => byte === right[index]);
    const mail: SignInEmail[] = [];
    const { methods, calls } = methodsWith(
      {
        startEmail: async input => {
          row = { linkHash: input.linkHash, binderHash: input.binderHash, consumed: false };
          return {
            outcome: 'stored',
            id: '11111111-1111-4111-8111-111111111111',
            withCode: true,
            expiresAt: new Date(Date.now() + 600_000),
          };
        },
        readEmailLink: async linkHash =>
          row !== null && !row.consumed && same(row.linkHash, linkHash)
            ? { email: 'person@example.com', binderHash: row.binderHash, returnTo: '/signin/done' }
            : null,
        completeEmailLink: async (input: EmailLinkInput) => {
          if (row === null || row.consumed || !same(row.linkHash, input.linkHash)) {
            return { outcome: 'invalid_link' };
          }
          const sameBrowser = input.binderHash !== null && same(row.binderHash, input.binderHash);
          if (!sameBrowser && !input.otherBrowser) {
            return {
              outcome: 'confirm_other_browser',
              email: 'person@example.com',
              returnTo: '/signin/done',
            };
          }
          row.consumed = true;
          return {
            outcome: 'signed_in',
            returnTo: '/signin/done',
            signedIn: {
              sessionId: crypto.randomUUID(),
              accountId: 'a',
              accountCreated: false,
              methodLinked: false,
              authTime: new Date(),
              amr: ['oauth'] as const,
            },
          };
        },
      },
      mail
    );
    const started = await handleEmailRequest(
      post('/signin/email/start', 'email=person%40example.com&return_to=%2Fsignin%2Fdone'),
      '/signin/email/start',
      methods
    );
    const binder = cookiePair(started?.headers.get('Set-Cookie') ?? '');
    expect(binder).toMatch(/^__Host-uts_email_[0-9a-f]{16}=/);
    const link = new URL(mail[0].link);
    const token = new URLSearchParams(link.hash.slice(1)).get('t') ?? '';
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);

    const landing = await handleEmailRequest(
      new Request(`${link.origin}${link.pathname}${link.search}`, { headers: { Cookie: binder } }),
      '/signin/email/link',
      methods
    );
    expect(landing?.status).toBe(200);
    expect(await landing?.text()).not.toContain(token);

    // What the landing page's script posts with the fragment's token (test/script covers it).
    const linkPost = (fields: Record<string, string>) =>
      new Request(`${ISSUER}/signin/email/link`, {
        method: 'POST',
        headers: {
          Origin: ISSUER,
          'Content-Type': 'application/x-www-form-urlencoded',
          Cookie: binder,
        },
        body: new URLSearchParams(fields).toString(),
      });
    const review = await handleEmailRequest(
      linkPost({ step: 'review', token }),
      '/signin/email/link',
      methods
    );
    // The binder cookie ties this browser to the email, so the review completes the sign-in
    // outright: no second confirmation click, and the link is consumed by this one post. The
    // landing page's `form-action 'self'` forbids a redirect chain, so the answer is the
    // continue page, carrying the session cookies a redirect would set.
    expect(review?.status).toBe(200);
    expect(review?.headers.get('Location')).toBeNull();
    const reviewHtml = (await review?.text()) ?? '';
    expect(reviewHtml).toContain('Signing you in.');
    expect(reviewHtml).toContain('url=/signin/done');
    const cookies = setCookies(review ?? new Response());
    expect(cookies[0]).toMatch(/^__Host-uts_session=/);
    expect(cookies).toContain(
      `${binder.split('=')[0]}=; Path=/; Max-Age=0; Secure; HttpOnly; SameSite=Lax`
    );
    expect(calls.map(call => call.method)).toEqual(['startEmail', 'completeEmailLink']);
    expect(calls[1].input).toMatchObject({ otherBrowser: false });
    expect((calls[1].input as EmailLinkInput).binderHash).not.toBeNull();

    const reused = await handleEmailRequest(
      linkPost({ step: 'confirm', token }),
      '/signin/email/link',
      methods
    );
    expect(reused?.status).toBe(400);
    expect(calls.map(call => call.method)).toEqual([
      'startEmail',
      'completeEmailLink',
      'completeEmailLink',
    ]);
  });

  it('answers a same-browser review for a cross-origin kilo-web flow with the continue page and its cookies', async () => {
    let row: { linkHash: Uint8Array; binderHash: Uint8Array; returnTo: string } | null = null;
    const same = (left: Uint8Array, right: Uint8Array) =>
      left.length === right.length && left.every((byte, index) => byte === right[index]);
    const mail: SignInEmail[] = [];
    const { methods } = methodsWith(
      {
        startEmail: async input => {
          row = {
            linkHash: input.linkHash,
            binderHash: input.binderHash,
            returnTo: input.returnTo,
          };
          return {
            outcome: 'stored',
            id: '11111111-1111-4111-8111-111111111111',
            withCode: true,
            expiresAt: new Date(Date.now() + 600_000),
          };
        },
        readEmailLink: async linkHash =>
          row !== null && same(row.linkHash, linkHash)
            ? { email: 'person@example.com', binderHash: row.binderHash, returnTo: row.returnTo }
            : null,
        completeEmailLink: async input =>
          row !== null && same(row.linkHash, input.linkHash)
            ? {
                outcome: 'signed_in',
                returnTo: row.returnTo,
                signedIn: {
                  sessionId: crypto.randomUUID(),
                  accountId: 'a',
                  accountCreated: false,
                  methodLinked: false,
                  authTime: new Date(),
                  amr: ['oauth'] as const,
                },
              }
            : { outcome: 'invalid_link' },
      },
      mail
    );
    const returnTo = webReturnTo();
    const started = await handleEmailRequest(
      post(
        '/signin/email/start',
        new URLSearchParams({ email: 'person@example.com', return_to: returnTo }).toString()
      ),
      '/signin/email/start',
      methods
    );
    const binder = cookiePair(started?.headers.get('Set-Cookie') ?? '');
    const token = new URLSearchParams(new URL(mail[0].link).hash.slice(1)).get('t') ?? '';
    const review = await handleEmailRequest(
      new Request(`${ISSUER}/signin/email/link`, {
        method: 'POST',
        headers: {
          Origin: ISSUER,
          'Content-Type': 'application/x-www-form-urlencoded',
          Cookie: binder,
        },
        body: new URLSearchParams({ step: 'review', token }).toString(),
      }),
      '/signin/email/link',
      methods
    );
    // A 303 would put the web app's cross-origin callback under the landing page's
    // `form-action 'self'`; the continue page navigates there instead, with every cookie.
    expect(review?.status).toBe(200);
    expect(review?.headers.get('Location')).toBeNull();
    const html = (await review?.text()) ?? '';
    expect(html).toContain('Signing you in.');
    expect(html).toContain(`url=${returnTo.replaceAll('&', '&amp;')}`);
    const cookies = setCookies(review ?? new Response());
    expect(cookies[0]).toMatch(/^__Host-uts_session=/);
    expect(cookies.some(cookie => cookie.startsWith('__Host-uts_last_method=email;'))).toBe(true);
    expect(cookies).toContain(
      `${binder.split('=')[0]}=; Path=/; Max-Age=0; Secure; HttpOnly; SameSite=Lax`
    );
  });

  it('re-renders the confirmation page inline when the link was requested in another browser', async () => {
    const token = 'T'.repeat(43);
    const { methods } = methodsWith({
      readEmailLink: async () => ({
        email: 'person@example.com',
        binderHash: new Uint8Array(32),
        returnTo: '/signin/done',
      }),
      completeEmailLink: async () => ({
        outcome: 'confirm_other_browser',
        email: 'person@example.com',
        returnTo: '/signin/done',
      }),
    });
    const response = await handleEmailRequest(
      post('/signin/email/link', `step=confirm&token=${token}`),
      '/signin/email/link',
      methods
    );
    expect(response?.status).toBe(200);
    const html = (await response?.text()) ?? '';
    expect(html).toContain('requested in another browser');
    expect(html).toContain('name="step" value="confirm"');
    expect(html).toContain('name="other_browser" value="confirmed"');
    expect(html).not.toContain('Open the link from the email again to confirm.');
  });

  const signedIn = () => ({
    sessionId: crypto.randomUUID(),
    accountId: 'a',
    accountCreated: false,
    methodLinked: false,
    authTime: new Date(),
    amr: ['oauth'] as const,
  });

  it('carries the tab device code through a link confirmed in another browser, in no URL', async () => {
    const row: { returnTo: string | null } = { returnTo: null };
    const mail: SignInEmail[] = [];
    const { methods } = methodsWith(
      {
        startEmail: async input => {
          row.returnTo = input.returnTo;
          return {
            outcome: 'stored',
            id: '11111111-1111-4111-8111-111111111111',
            withCode: true,
            expiresAt: new Date(Date.now() + 600_000),
          };
        },
        completeEmailLink: async input =>
          row.returnTo === null
            ? { outcome: 'invalid_link' }
            : input.otherBrowser
              ? { outcome: 'signed_in', returnTo: row.returnTo, signedIn: signedIn() }
              : {
                  outcome: 'confirm_other_browser',
                  email: 'person@example.com',
                  returnTo: row.returnTo,
                },
      },
      mail
    );
    // Browser A: the device page's sign-in posts the tab's code in the form body.
    await handleEmailRequest(
      post(
        '/signin/email/start',
        new URLSearchParams({
          email: 'person@example.com',
          return_to: '/device',
          device_code: 'bcdf ghjk',
        }).toString(),
        ISSUER,
        '192.0.2.10'
      ),
      '/signin/email/start',
      methods
    );
    // The email row holds the code sealed, never in clear.
    const stored = row.returnTo ?? '';
    expect(stored).toMatch(SEALED_DEVICE_RETURN);
    expect(stored).not.toContain('BCDFGHJK');
    const token = new URLSearchParams(new URL(mail[0].link).hash.slice(1)).get('t') ?? '';

    // Browser B holds no binder cookie and no device code; its user confirms the warning.
    const confirmed = await handleEmailRequest(
      post(
        '/signin/email/link',
        new URLSearchParams({ step: 'confirm', token, other_browser: 'confirmed' }).toString()
      ),
      '/signin/email/link',
      methods
    );
    expect(confirmed?.status).toBe(303);
    const location = confirmed?.headers.get('Location') ?? '';
    expect(location).toMatch(/^\/device\?flow=[0-9a-f]{32}$/);
    const cookies = setCookies(confirmed ?? new Response());
    const session = cookies.find(cookie => cookie.startsWith('__Host-uts_session=')) ?? '';
    const continuation = cookies.find(cookie => CONTINUATION_COOKIE.test(cookie)) ?? '';
    expect(CONTINUATION_COOKIE.exec(continuation)?.[1]).toBe(
      new URL(location, ISSUER).searchParams.get('flow')
    );

    // B's device page gives the code to the tab and ends the cookie.
    const device = fakeSignIn({
      readDeviceEntrySession: async () => ({
        accountId: 'oauth/person',
        sessionId: '9f0a1f5e-6f5e-4f5e-8f5e-000000000001',
        accountEmail: 'person@example.com',
        recent: true,
        sso: false,
        approval: null,
      }),
    });
    const page = await handleDevicePage(
      new Request(`${ISSUER}${location}`, {
        headers: { Cookie: `${cookiePair(session)}; ${cookiePair(continuation)}` },
      }),
      deviceDeps(device.deps)
    );
    expect(await page.text()).toContain(
      '<div id="device-code-handoff" data-code="BCDF-GHJK" hidden></div>'
    );
    expect(page.headers.get('Set-Cookie')).toBe(
      `${cookiePair(continuation).split('=')[0]}=; Path=/; Max-Age=0; Secure; HttpOnly; SameSite=Lax`
    );
  });

  it('keeps the tab device code through the error page’s email recovery form, into another browser', async () => {
    // A provider callback refused with `email_in_use` shows the recovery form; on a device-page
    // sign-in its page script fills the tab's code into the form, so the emailed link carries it.
    const recovery = lazyImportRefusal('email_in_use', '/device', 'person@example.com', true);
    const html = await recovery.text();
    const form =
      /<form method="post" action="\/signin\/email\/start" id="email-recovery-form">[\s\S]*?<\/form>/.exec(
        html
      )?.[0] ?? '';
    expect(form).toContain('<input type="hidden" name="return_to" value="/device">');
    expect(form).toContain('<input type="hidden" name="route" value="email">');
    expect(form).toContain(
      '<input type="hidden" id="email-device-code" name="device_code" value="">'
    );

    const row: { returnTo: string | null } = { returnTo: null };
    const mail: SignInEmail[] = [];
    const { methods } = methodsWith(
      {
        startEmail: async input => {
          row.returnTo = input.returnTo;
          return {
            outcome: 'stored',
            id: '11111111-1111-4111-8111-111111111111',
            withCode: true,
            expiresAt: new Date(Date.now() + 600_000),
          };
        },
        completeEmailLink: async input =>
          row.returnTo === null
            ? { outcome: 'invalid_link' }
            : input.otherBrowser
              ? { outcome: 'signed_in', returnTo: row.returnTo, signedIn: signedIn() }
              : {
                  outcome: 'confirm_other_browser',
                  email: 'person@example.com',
                  returnTo: row.returnTo,
                },
      },
      mail
    );
    // The script filled the field from the tab; the form posts the code in the body.
    await handleEmailRequest(
      post(
        '/signin/email/start',
        new URLSearchParams({
          return_to: '/device',
          route: 'email',
          email: 'person@example.com',
          device_code: 'BCDF-GHJK',
        }).toString(),
        ISSUER,
        '192.0.2.11'
      ),
      '/signin/email/start',
      methods
    );
    expect(row.returnTo).toMatch(SEALED_DEVICE_RETURN);
    expect(row.returnTo).not.toContain('BCDFGHJK');

    // Another browser opens the link and confirms the other-browser warning.
    const token = new URLSearchParams(new URL(mail[0].link).hash.slice(1)).get('t') ?? '';
    const confirmed = await handleEmailRequest(
      post(
        '/signin/email/link',
        new URLSearchParams({ step: 'confirm', token, other_browser: 'confirmed' }).toString()
      ),
      '/signin/email/link',
      methods
    );
    expect(confirmed?.status).toBe(303);
    const cookies = setCookies(confirmed ?? new Response());
    expect(cookies.some(cookie => CONTINUATION_COOKIE.test(cookie))).toBe(true);
    const device = fakeSignIn({
      readDeviceEntrySession: async () => ({
        accountId: 'oauth/person',
        sessionId: '9f0a1f5e-6f5e-4f5e-8f5e-000000000001',
        accountEmail: 'person@example.com',
        recent: true,
        sso: false,
        approval: null,
      }),
    });
    const page = await handleDevicePage(
      new Request(`${ISSUER}${confirmed?.headers.get('Location') ?? ''}`, {
        headers: { Cookie: cookies.map(cookiePair).join('; ') },
      }),
      deviceDeps(device.deps)
    );
    expect(await page.text()).toContain(
      '<div id="device-code-handoff" data-code="BCDF-GHJK" hidden></div>'
    );
  });

  it.each([
    { code: '', answer: 'acknowledged', status: 303 },
    { code: 'GHJK-BCDF', answer: 'acknowledged', status: 303 },
    { code: '', answer: 'old_web', status: 503 },
    { code: '', answer: 'wrong_owner', status: 409 },
    { code: '', answer: 'outage', status: 503 },
    { code: '', answer: 'missing', status: 409 },
    { code: '', answer: 'reset', status: 409 },
  ])('binds device recovery across tabs ($answer, $code)', async ({ code, answer, status }) => {
    const deviceFlow = newContinuation('CCCCDDDD');
    const otherFlow = newContinuation('GHJKBCDF');
    const deviceCookies = `${cookiePair(otherFlow.cookie)}; ${cookiePair(deviceFlow.cookie)}`;
    const email = 'person@example.test';
    const mail: SignInEmail[] = [];
    const session = signedIn();
    let stored = '';
    let sealed: string | undefined;
    const harness = methodsWith(
      {
        readFlow: async () => ({
          intent: 'sign_in',
          returnTo: deviceFlow.location,
          connection: null,
          organization: null,
          appOrganizationId: null,
        }),
        localSignInOwner: async () => undefined,
        startEmail: async input => {
          stored = input.returnTo;
          sealed = input.recovery?.sealed;
          return {
            outcome: 'stored',
            id: '11111111-1111-4111-8111-111111111111',
            withCode: true,
            expiresAt: input.recovery?.expiresAt ?? new Date(Date.now() + 600_000),
          };
        },
        completeEmailLink: async input =>
          input.binderHash === null || sealed === undefined
            ? { outcome: 'invalid_link' }
            : {
                outcome: 'redeemed_email',
                returnTo: stored,
                email,
                turnstilePassed: true,
                bound: true,
                mailboxRecovery: sealed,
              },
        finishResolvedEmail: async input =>
          answer === 'reset'
            ? { outcome: 'link_required', returnTo: input.proof.returnTo }
            : input.expectedAccount === session.accountId
              ? { outcome: 'signed_in', returnTo: input.proof.returnTo, signedIn: session }
              : { outcome: 'account_missing', returnTo: input.proof.returnTo },
      },
      mail
    );

    const resolve = vi
      .fn<NonNullable<SignInMethods['resolve']>>()
      .mockResolvedValueOnce({ outcome: 'mailbox_unverified', accountId: session.accountId })
      .mockResolvedValueOnce(
        answer === 'outage'
          ? { outcome: 'retry' }
          : answer === 'missing'
            ? { outcome: 'missing' }
            : {
                outcome: 'ready',
                accountId: answer === 'wrong_owner' ? 'different-account' : session.accountId,
                ...(answer === 'old_web' ? {} : { mailboxRecovery: true }),
              }
      );
    const create = vi.fn<NonNullable<SignInMethods['create']>>();
    const methods = { ...harness.methods, resolve, create };
    const state = 'S'.repeat(43);
    const binderName = flowCookieName(await sha256(state));
    const callback = await finishFlow(
      new Request(`${ISSUER}/signin/oauth/google/callback`, {
        headers: { Cookie: `${binderName}=${'B'.repeat(43)}; ${deviceCookies}` },
      }),
      methods,
      'google',
      state,
      async () => ({
        status: 'ok',
        identity: {
          subject: 'g-1',
          email: null,
          emailProven: false,
          workosConnectionId: null,
          workosOrganizationId: null,
        },
      })
    );
    expect(callback.status).toBe(409);
    expect(callback.headers.get('Location')).toBeNull();
    const recovery = await callback.text();
    expect(recovery).toContain('action="/signin/email/recovery/start"');
    expect(recovery).not.toContain('id="email-device-code"');
    expect(recovery).not.toMatch(/CCCC-?DDDD|continuation=/i);
    const returnTo = /name="return_to" value="([^"]+)"/.exec(recovery)?.[1] ?? '';
    expect(returnTo).toBe(deviceFlow.location);
    const selector = /name="mailbox_recovery" value="([^"]+)"/.exec(recovery)?.[1] ?? '';
    const recoveryCookie = setCookies(callback).find(value =>
      value.startsWith('__Host-uts_recovery_')
    );
    expect(selector).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(recoveryCookie).toContain(`__Host-uts_recovery_${selector}=`);
    expect(recoveryCookie).toContain('; Path=/; Max-Age=600; Secure; HttpOnly; SameSite=Lax');

    const startPath = '/signin/email/recovery/start';
    const start = post(
      startPath,
      new URLSearchParams({
        email,
        route: 'email',
        return_to: returnTo,
        device_code: code,
        mailbox_recovery: selector,
      }).toString(),
      ISSUER,
      '192.0.2.12'
    );
    start.headers.set('Cookie', `${deviceCookies}; ${cookiePair(recoveryCookie ?? '')}`);
    const started = (await handleEmailRequest(start, startPath, methods)) ?? new Response();
    expect(started.status).toBe(200);
    expect(setCookies(started)).toContain(
      `__Host-uts_recovery_${selector}=; Path=/; Max-Age=0; Secure; HttpOnly; SameSite=Lax`
    );
    const emailBinder = setCookies(started).find(value => !value.includes('Max-Age=0'));
    expect(stored).toMatch(SEALED_DEVICE_RETURN);
    expect(stored).not.toMatch(/CCCC-?DDDD/i);
    const linkPath = '/signin/email/link';
    const link = new URL(mail[0].link);
    const token = new URLSearchParams(link.hash.slice(1)).get('t') ?? '';
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(link.href).toBe(`${ISSUER}${linkPath}#t=${token}`);

    const otherBrowser = post(
      linkPath,
      new URLSearchParams({ step: 'confirm', token, other_browser: 'confirmed' }).toString()
    );
    expect((await handleEmailRequest(otherBrowser, linkPath, methods))?.status).toBe(400);
    expect(resolve).toHaveBeenCalledTimes(1);
    const confirmation = post(linkPath, new URLSearchParams({ step: 'confirm', token }).toString());
    confirmation.headers.set('Cookie', cookiePair(emailBinder ?? ''));
    const confirmed = await handleEmailRequest(confirmation, linkPath, methods);
    expect(confirmed?.status).toBe(status);
    expect(create).not.toHaveBeenCalled();
    expect(resolve).toHaveBeenLastCalledWith(
      { provider: 'google', subject: 'g-1' },
      { observedAt: expect.any(String), mailboxRecovery: { accountId: session.accountId, email } }
    );
    if (answer === 'acknowledged' || answer === 'reset') {
      expect(
        harness.calls.find(call => call.method === 'finishResolvedEmail')?.input
      ).toMatchObject({
        expectedAccount: session.accountId,
        recoveryObservedAt: resolve.mock.calls[1][1]?.observedAt,
      });
    }
    if (status !== 303) {
      expect(confirmed?.headers.get('Location')).toBeNull();
      const html = await confirmed?.text();
      expect(html).toContain('Start again with your original sign-in provider.');
      if (status === 503) {
        expect(confirmed?.headers.get('Retry-After')).toBe('2');
        expect(html).toContain('Sign-in is temporarily unavailable.');
        expect(html).toContain('href="/device" class="back-link"');
        expect(html).not.toContain('Try again in a moment');
      }
      return;
    }
    const location = confirmed?.headers.get('Location') ?? '';
    expect(location).toMatch(/^\/device\?flow=[0-9a-f]{32}$/);
    expect(location).not.toBe(deviceFlow.location);
    const page = await handleDevicePage(
      new Request(`${ISSUER}${location}`, {
        headers: {
          Cookie: setCookies(confirmed ?? new Response())
            .map(cookiePair)
            .join('; '),
        },
      }),
      deviceDeps(
        fakeSignIn({
          readDeviceEntrySession: async () => ({
            accountId: session.accountId,
            sessionId: session.sessionId,
            accountEmail: email,
            recent: true,
            sso: false,
            approval: null,
          }),
        }).deps
      )
    );
    expect(page.status).toBe(200);
    expect(await page.text()).toContain(
      '<div id="device-code-handoff" data-code="CCCC-DDDD" hidden></div>'
    );
  });

  it('opens a sealed code only on a finished sign-in, and strips it from every page way back', async () => {
    const key = new Uint8Array(32);
    const sealed = await sealedReturnPath(key, 'BCDFGHJK');
    const v1Label = Buffer.from('kilo-uts-device-continuation');
    const v1Key = await crypto.subtle.importKey(
      'raw',
      hkdfSync('sha256', key, '', v1Label, 32),
      'AES-GCM',
      false,
      ['encrypt']
    );
    const v1Iv = new Uint8Array(12);
    const v1Ct = await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv: v1Iv, additionalData: v1Label },
      v1Key,
      Buffer.from('BCDFGHJK')
    );
    const legacyV1 = Buffer.concat([v1Iv, new Uint8Array(v1Ct)]).toString('base64url');
    for (const returnTo of [sealed]) {
      const byCode = methodsWith({
        verifyEmailCode: async () => ({
          outcome: 'signed_in',
          returnTo,
          signedIn: signedIn(),
        }),
      });
      const signedInByCode = await handleEmailRequest(
        post('/signin/email/code', 'email=a%40example.com&code=123456'),
        '/signin/email/code',
        byCode.methods
      );
      expect(signedInByCode?.headers.get('Location')).toMatch(/^\/device\?flow=[0-9a-f]{32}$/);
      const codeCookies = setCookies(signedInByCode ?? new Response());
      expect(codeCookies[0]).toMatch(/^__Host-uts_session=/);
      expect(codeCookies.some(cookie => CONTINUATION_COOKIE.test(cookie))).toBe(true);
    }

    // A refusal's way back comes from the submitting form's validated return_to, never a sealed code.
    const locked = methodsWith({
      verifyEmailCode: async () => ({ outcome: 'code_locked', returnTo: sealed }),
    });
    const refused = await handleEmailRequest(
      post('/signin/email/code', 'email=a%40example.com&code=123456&return_to=%2Fdevice'),
      '/signin/email/code',
      locked.methods
    );
    const refusedHtml = (await refused?.text()) ?? '';
    expect(refusedHtml).toContain('<a href="/device" class="back-link">Back</a>');
    expect(refusedHtml).not.toContain('continuation');
    // A value sealed under another key or altered returns to the device page without a code.
    const foreign = await sealedReturnPath(new Uint8Array(32).fill(1), 'BCDFGHJK');
    const altered = `${sealed.slice(0, -1)}${sealed.endsWith('A') ? 'B' : 'A'}`;
    for (const returnTo of [foreign, altered, `/device?continuation=${legacyV1}`]) {
      const other = methodsWith({
        verifyEmailCode: async () => ({ outcome: 'signed_in', returnTo, signedIn: signedIn() }),
      });
      const response = await handleEmailRequest(
        post('/signin/email/code', 'email=a%40example.com&code=123456'),
        '/signin/email/code',
        other.methods
      );
      expect(response?.headers.get('Location')).toBe('/device');
      expect(setCookies(response ?? new Response())).toHaveLength(2);
    }

    // An email row stored with a query-form return path opens into a continuation too.
    const queryForm = methodsWith({
      verifyEmailCode: async () => ({
        outcome: 'signed_in',
        returnTo: '/device?user_code=BCDF-GHJK',
        signedIn: signedIn(),
      }),
    });
    const fromQuery = await handleEmailRequest(
      post('/signin/email/code', 'email=a%40example.com&code=123456'),
      '/signin/email/code',
      queryForm.methods
    );
    expect(fromQuery?.headers.get('Location')).toMatch(/^\/device\?flow=[0-9a-f]{32}$/);
    expect(setCookies(fromQuery ?? new Response()).some(c => CONTINUATION_COOKIE.test(c))).toBe(
      true
    );
  });

  it('stores no device code for another return path or a malformed code, nor a requested query', async () => {
    for (const [returnTo, deviceCode, stored] of [
      ['/signin/done', 'BCDF-GHJK', /^\/signin\/done$/],
      ['/device', 'AAAA-1111', /^\/device$/],
      ['/device', '', /^\/device$/],
      // A requested return path to the device page keeps no query: no code, no sealed value.
      ['/device?user_code=BCDF-GHJK', '', /^\/device$/],
      ['/device?continuation=AAAA', 'BCDF-GHJK', SEALED_DEVICE_RETURN],
    ] as const) {
      const { methods, calls } = methodsWith({
        startEmail: async () => ({
          outcome: 'stored',
          id: '11111111-1111-4111-8111-111111111111',
          withCode: true,
          expiresAt: new Date(Date.now() + 600_000),
        }),
      });
      await handleEmailRequest(
        post(
          '/signin/email/start',
          new URLSearchParams({
            email: 'a@example.com',
            return_to: returnTo,
            device_code: deviceCode,
          }).toString(),
          ISSUER,
          '203.0.113.10'
        ),
        '/signin/email/start',
        methods
      );
      expect(calls[0].input).toMatchObject({ returnTo: expect.stringMatching(stored) });
    }
  });

  it('signs in with the right code and sets the session cookie', async () => {
    const { methods } = methodsWith({
      verifyEmailCode: async () => ({
        outcome: 'signed_in',
        returnTo: '/authorize?client_id=kilo-cli',
        signedIn: {
          sessionId: crypto.randomUUID(),
          accountId: 'a',
          accountCreated: false,
          methodLinked: false,
          authTime: new Date(),
          amr: ['oauth'] as const,
        },
      }),
    });
    const response = await handleEmailRequest(
      post('/signin/email/code', 'email=a%40example.com&code=123456'),
      '/signin/email/code',
      methods
    );
    expect(response?.status).toBe(303);
    expect(response?.headers.get('Location')).toBe('/authorize?client_id=kilo-cli');
    const cookies = setCookies(response ?? new Response());
    expect(cookies[0]).toMatch(/^__Host-uts_session=/);
    expect(cookies[1]).toBe(
      '__Host-uts_last_method=email; Path=/; Max-Age=31536000; Secure; HttpOnly; SameSite=Lax'
    );
  });

  it('drops the sign-in hint only when the emailed code or link completes the sign-in', async () => {
    const hinted = '/authorize?client_id=kilo-mobile&sso=true&domain=acme.com';
    const backOf = async (response: Response | null) => {
      const html = (await response?.text()) ?? '';
      const href = /<a href="([^"]+)" class="back-link">Back<\/a>/.exec(html)?.[1] ?? '';
      return new URL(href.replaceAll('&amp;', '&'), ISSUER);
    };

    // An authenticated refusal keeps the stored hint; an unauthenticated lockout uses only the
    // submitting form's return_to so another browser's stored OAuth URL is never exposed.
    for (const [outcome, body] of [
      ['account_blocked', 'email=a%40acme.com&code=123456'],
      ['code_locked', `email=a%40acme.com&code=123456&return_to=${encodeURIComponent(hinted)}`],
    ] as const) {
      const refused = await handleEmailRequest(
        post('/signin/email/code', body),
        '/signin/email/code',
        methodsWith({ verifyEmailCode: async () => ({ outcome, returnTo: hinted }) }).methods
      );
      expect(refused?.status).toBe(403);
      const back = await backOf(refused);
      expect(back.pathname).toBe('/authorize');
      expect(back.searchParams.get('sso')).toBe('true');
      expect(back.searchParams.get('domain')).toBe('acme.com');
    }
    const unprovedLockout = await handleEmailRequest(
      post('/signin/email/code', 'email=a%40acme.com&code=123456'),
      '/signin/email/code',
      methodsWith({ verifyEmailCode: async () => ({ outcome: 'code_locked', returnTo: hinted }) })
        .methods
    );
    expect(unprovedLockout?.status).toBe(403);
    expect((await unprovedLockout?.text()) ?? '').not.toContain('kilo-mobile');
    // A completed sign-in spends the hint: no old request asks for confirmation again.
    const byCode = await handleEmailRequest(
      post('/signin/email/code', 'email=a%40acme.com&code=123456'),
      '/signin/email/code',
      methodsWith({
        verifyEmailCode: async () => ({
          outcome: 'signed_in',
          returnTo: hinted,
          signedIn: signedIn(),
        }),
      }).methods
    );
    const codeLocation = new URL(byCode?.headers.get('Location') ?? '/', ISSUER);
    expect(codeLocation.pathname).toBe('/authorize');
    expect(codeLocation.searchParams.get('client_id')).toBe('kilo-mobile');
    expect(codeLocation.searchParams.has('sso')).toBe(false);
    expect(codeLocation.searchParams.has('domain')).toBe(false);

    const byLink = await handleEmailRequest(
      post(
        '/signin/email/link',
        new URLSearchParams({ step: 'confirm', token: 'T'.repeat(43) }).toString()
      ),
      '/signin/email/link',
      methodsWith({
        completeEmailLink: async () => ({
          outcome: 'signed_in',
          returnTo: hinted,
          signedIn: signedIn(),
        }),
      }).methods
    );
    const linkLocation = new URL(byLink?.headers.get('Location') ?? '/', ISSUER);
    expect(linkLocation.pathname).toBe('/authorize');
    expect(linkLocation.searchParams.get('client_id')).toBe('kilo-mobile');
    expect(linkLocation.searchParams.has('sso')).toBe(false);
    expect(linkLocation.searchParams.has('domain')).toBe(false);
  });

  it('tells the user how many tries are left, and refuses a code posted from another site', async () => {
    const { methods } = methodsWith({
      verifyEmailCode: async () => ({
        outcome: 'invalid_code',
        entriesLeft: 2,
        returnTo: '/signin/done',
        bound: true,
      }),
    });
    const wrong = await handleEmailRequest(
      post('/signin/email/code', 'email=a%40example.com&code=000000'),
      '/signin/email/code',
      methods
    );
    expect(wrong?.status).toBe(400);
    expect(await wrong?.text()).toContain('2 tries left');
    const foreign = await handleEmailRequest(
      post('/signin/email/code', 'email=a%40example.com&code=000000', 'https://evil.example'),
      '/signin/email/code',
      methods
    );
    expect(foreign?.status).toBe(403);
  });

  it('answers a miss and another browser wrong guess alike, without a try count (B3-03)', async () => {
    const answers = [
      { outcome: 'invalid_code', entriesLeft: 0, returnTo: null, bound: false },
      { outcome: 'invalid_code', entriesLeft: 3, returnTo: '/signin/done', bound: false },
    ] as const;
    const bodies: string[] = [];
    for (const answer of answers) {
      const { methods } = methodsWith({ verifyEmailCode: async () => answer });
      const response = await handleEmailRequest(
        post('/signin/email/code', 'email=a%40example.com&code=000000'),
        '/signin/email/code',
        methods
      );
      expect(response?.status).toBe(400);
      bodies.push((await response?.text()) ?? '');
    }
    expect(bodies[0]).toBe(bodies[1]);
    expect(bodies[0]).toContain('If no code is waiting, request a new email.');
    expect(bodies[0]).not.toContain('tries left');
    expect(bodies[0]).not.toContain('No code is waiting for this address');
  });

  it('limits code entries per writer before the store reads anything (B3-03)', async () => {
    const { methods, calls } = methodsWith({
      verifyEmailCode: async () => ({
        outcome: 'invalid_code',
        entriesLeft: 0,
        returnTo: null,
        bound: false,
      }),
    });
    const statuses: number[] = [];
    for (let entry = 0; entry < 11; entry += 1) {
      const response = await handleEmailRequest(
        post('/signin/email/code', 'email=a%40example.com&code=000000', ISSUER, '203.0.113.231'),
        '/signin/email/code',
        methods
      );
      statuses.push(response?.status ?? 0);
    }
    expect(statuses.slice(0, 10).every(status => status === 400)).toBe(true);
    expect(statuses[10]).toBe(429);
    expect(calls.filter(call => call.method === 'verifyEmailCode')).toHaveLength(10);
  });

  it('passes the browser email binders and the form return as the unbound return (B3-01)', async () => {
    const { methods, calls } = methodsWith({
      verifyEmailCode: async () => ({
        outcome: 'invalid_code',
        entriesLeft: 0,
        returnTo: null,
        bound: false,
      }),
    });
    const binder = 'B'.repeat(43);
    const request = new Request(`${ISSUER}/signin/email/code`, {
      method: 'POST',
      headers: {
        Origin: ISSUER,
        'Content-Type': 'application/x-www-form-urlencoded',
        'CF-Connecting-IP': '203.0.113.232',
        Cookie: `__Host-uts_email_0011223344556677=${binder}; other=1`,
      },
      body: 'email=a%40example.com&code=000000&return_to=%2Fdevice',
    });
    await handleEmailRequest(request, '/signin/email/code', methods);
    const input = calls.find(call => call.method === 'verifyEmailCode')?.input;
    expect(input).toMatchObject({
      binderHashes: [await sha256(binder)],
      unboundReturnTo: '/device',
      purpose: 'sign_in',
    });
  });

  it.each(['12-34', '123456'])(
    'shows recovery timing only to the bound browser after code %s',
    async code => {
      const path = '/signin/email/recovery/code';
      const expiresAt = new Date('2026-12-16T13:42:35.000Z');
      const binder = 'B'.repeat(43);
      const binderHash = Buffer.from(await sha256(binder));
      const { methods, calls } = methodsWith({
        readRecoveryDeadline: async ({ binderHashes }) =>
          binderHashes.some(hash => binderHash.equals(hash)) ? expiresAt : undefined,
        verifyEmailCode: async ({ binderHashes, purpose }) => {
          expect(purpose).toBe('mailbox_recovery');
          const bound = binderHashes.some(hash => binderHash.equals(hash));
          return {
            outcome: 'invalid_code',
            entriesLeft: 4,
            returnTo: '/signin/done',
            bound,
            ...(bound ? { recoveryDeadline: expiresAt } : {}),
          };
        },
      });
      for (const cookie of [binder, 'C'.repeat(43), null]) {
        const request = post(
          path,
          new URLSearchParams({ email: 'a@example.com', code }).toString()
        );
        if (cookie !== null)
          request.headers.set('Cookie', `__Host-uts_email_0011223344556677=${cookie}`);
        const response = await handleEmailRequest(request, path, methods);
        expect(response?.status).toBe(400);
        const html = await response?.text();
        expect(html).toContain(`action="${path}" id="email-code-form"`);
        if (cookie === binder) {
          expect(html).toContain('Both work in this browser until 13:42:35 UTC');
          expect(html).not.toContain('Both work for 10 minutes');
        } else {
          expect(html).not.toContain('13:42:35 UTC');
          expect(html).not.toContain('in this browser');
        }
      }
      expect(calls.map(call => call.method)).toEqual(
        code === '12-34'
          ? ['readRecoveryDeadline', 'readRecoveryDeadline']
          : ['verifyEmailCode', 'verifyEmailCode', 'verifyEmailCode']
      );
    }
  );

  it('re-renders the code entry inline for a malformed code, and strips spaces and hyphens', async () => {
    const seen: string[] = [];
    const { methods } = methodsWith({
      verifyEmailCode: async input => {
        seen.push(Buffer.from(input.codeHash).toString('hex'));
        return { outcome: 'invalid_code', entriesLeft: 2, returnTo: '/signin/done', bound: true };
      },
    });
    const returnTo = webReturnTo();
    const malformed = await handleEmailRequest(
      post(
        '/signin/email/code',
        new URLSearchParams({
          email: 'a@example.com',
          code: '12-34',
          return_to: returnTo,
        }).toString()
      ),
      '/signin/email/code',
      methods
    );
    expect(malformed?.status).toBe(400);
    const malformedHtml = (await malformed?.text()) ?? '';
    expect(malformedHtml).toContain('id="email-code-form"');
    expect(malformedHtml).toContain('Enter the six-digit code from the email.');
    expect(malformedHtml).toContain('maxlength="12"');
    // The retry keeps the cross-origin client in `form-action`, the validated return path in
    // the form, and the plain return path as its way back.
    expect(malformed?.headers.get('Content-Security-Policy')).toBe(
      pagePolicy("'self' http://localhost:3000")
    );
    expect(malformedHtml).toContain(
      `<input type="hidden" name="return_to" value="${returnTo.replaceAll('&', '&amp;')}">`
    );
    expect(malformedHtml).toContain(
      `<a href="${returnTo.replaceAll('&', '&amp;')}&amp;choose_method=1" class="back-link">Use another email or sign-in method</a>`
    );
    expect(seen).toEqual([]);

    const pasted = await handleEmailRequest(
      post('/signin/email/code', 'email=a%40example.com&code=12+34-56'),
      '/signin/email/code',
      methods
    );
    expect(pasted?.status).toBe(400);
    expect(await pasted?.text()).toContain('2 tries left');
    expect(seen).toHaveLength(1);
  });

  it.each([
    [
      'a kilo-web request with its registered callback',
      webReturnTo(),
      "'self' http://localhost:3000",
    ],
    ['a kilo-web request with another callback', webReturnTo(FOREIGN_CALLBACK), "'self'"],
    ['a kilo-cli request', CLI_RETURN_TO, "'self'"],
    ['no authorization request', '/signin/done', "'self'"],
  ])('gives the code entry of %s the form-action %s', async (_name, returnTo, formAction) => {
    const { methods, calls } = methodsWith({
      startEmail: async () => ({
        outcome: 'stored',
        id: '11111111-1111-4111-8111-111111111111',
        withCode: true,
        expiresAt: new Date(Date.now() + 600_000),
      }),
    });
    const response = await handleEmailRequest(
      post(
        '/signin/email/start',
        new URLSearchParams({
          email: `form-action-${returnTo.length}-${formAction.length}@example.com`,
          return_to: returnTo,
        }).toString(),
        ISSUER
      ),
      '/signin/email/start',
      methods
    );
    expect(response?.status).toBe(200);
    expect(await response?.text()).toContain('action="/signin/email/code"');
    expect(response?.headers.get('Content-Security-Policy')).toBe(pagePolicy(formAction));
    expect(calls[0].input).toMatchObject({ returnTo });
  });

  it.each([
    [
      'a kilo-web request with its registered callback',
      webReturnTo(),
      "'self' http://localhost:3000",
    ],
    ['a kilo-web request with another callback', webReturnTo(FOREIGN_CALLBACK), "'self'"],
    ['no stored request', null, "'self'"],
  ])(
    'gives the code entry after a wrong code for %s the form-action %s',
    async (_name, returnTo, formAction) => {
      const { methods } = methodsWith({
        verifyEmailCode: async () => ({
          outcome: 'invalid_code',
          entriesLeft: 2,
          returnTo: '/authorize?client_id=other-browser&state=leaked-state',
          bound: true,
        }),
      });
      const body = new URLSearchParams({
        email: 'a@example.com',
        code: '000000',
        ...(returnTo === null ? {} : { return_to: returnTo }),
      }).toString();
      const response = await handleEmailRequest(
        post('/signin/email/code', body),
        '/signin/email/code',
        methods
      );
      expect(response?.status).toBe(400);
      expect(response?.headers.get('Content-Security-Policy')).toBe(pagePolicy(formAction));
      const html = (await response?.text()) ?? '';
      expect(html).not.toContain('leaked-state');
      if (returnTo === null) {
        expect(html).not.toContain('Use another email or sign-in method');
      } else {
        expect(html).toContain('choose_method=1');
        expect(html).toContain('class="back-link">Use another email or sign-in method</a>');
        expect(html).toContain(
          `<input type="hidden" name="return_to" value="${returnTo.replaceAll('&', '&amp;')}">`
        );
      }
    }
  );

  it.each([
    [
      'a kilo-web request with its registered callback',
      webReturnTo(),
      "'self' http://localhost:3000",
    ],
    ['a kilo-web request with another callback', webReturnTo(FOREIGN_CALLBACK), "'self'"],
    ['a kilo-cli request', CLI_RETURN_TO, "'self'"],
  ])('gives the link page of %s the form-action %s', async (_name, returnTo, formAction) => {
    const { methods } = methodsWith({
      readEmailLink: async () => ({
        email: 'person@example.com',
        binderHash: new Uint8Array(32),
        returnTo,
      }),
    });
    const response = await handleEmailRequest(
      post('/signin/email/link', `step=review&token=${'T'.repeat(43)}`),
      '/signin/email/link',
      methods
    );
    expect(response?.status).toBe(200);
    expect(await response?.text()).toContain('action="/signin/email/link"');
    expect(response?.headers.get('Content-Security-Policy')).toBe(pagePolicy(formAction));
  });
});

describe('sign-in page', () => {
  it('lists the configured methods, and its form-action stays on the issuer', async () => {
    const response = signInPage({
      returnTo: '/authorize?client_id=kilo-cli&state=a"b',
      clientOrigin: null,
      rpId: 'app.kilo.ai',
      providers: [{ provider: 'google', name: 'Google' }],
      otherProviders: [],
      email: { turnstileSiteKey: null },
      sso: true,
      device: null,
      lastUsed: null,
    });
    const html = await response.text();
    expect(html).toContain(
      'href="/signin/oauth/google/start?return_to=%2Fauthorize%3Fclient_id%3Dkilo-cli%26state%3Da%22b"'
    );
    expect(html).toContain('value="/authorize?client_id=kilo-cli&amp;state=a&quot;b"');
    // With the email sign-in, SSO starts from the one address form's email start.
    expect(html).toContain('action="/signin/email/start"');
    expect(html).not.toContain('action="/signin/sso/start"');
    expect(response.headers.get('Content-Security-Policy')).toContain("form-action 'self';");
  });
});

describe('configuration', () => {
  it('keeps the token and metadata routes working with a bad sign-in setting', async () => {
    const badSettings = { SIGNIN_EMAIL_HASH_KEY: 'not-a-key', SIGNIN_DEV_ENDPOINTS: '{' };
    const badEnv = { ...env, ...envSettings(badSettings) };
    const ctx = createExecutionContext();
    const metadata = await handleRequest(
      new Request(`${ISSUER}/.well-known/oauth-authorization-server`),
      badEnv,
      ctx
    );
    expect(metadata.status).toBe(200);
    const token = await handleRequest(
      new Request(`${ISSUER}/token`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: 'grant_type=unknown',
      }),
      badEnv,
      ctx
    );
    expect(token.status).toBe(400);
    const settings = readSignInConfig(signInInput(badSettings), config);
    expect(settings.emailHashKey).toEqual({
      status: 'misconfigured',
      missing: ['SIGNIN_EMAIL_HASH_KEY'],
    });
  });
});

describe('transient callback and link failures', () => {
  it('restarts a POST (Apple form_post) callback instead of linking back to itself', async () => {
    const state = 'S'.repeat(43);
    const flowCookie = flowCookieName(await sha256(state));
    const { methods } = methodsWith({
      readFlow: async () => {
        throw storeFailure('retryable');
      },
    });
    const request = new Request(`${ISSUER}/signin/oauth/apple/callback`, {
      method: 'POST',
      headers: {
        Cookie: `${flowCookie}=${'B'.repeat(43)}`,
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: `code=x&state=${state}`,
    });
    const response = await finishFlow(request, methods, 'apple', state, async () => ({
      status: 'ok' as const,
      identity: {
        subject: 'apple-subject',
        email: null,
        emailProven: false,
        workosConnectionId: null,
        workosOrganizationId: null,
      },
    }));
    expect(response.status).toBe(503);
    expect(response.headers.get('Retry-After')).toBe('2');
    const html = await response.text();
    expect(html).toContain('/users/sign_in');
    expect(html).not.toContain('href="/signin/oauth/apple/callback');
  });

  it('retries a GET callback at itself after a transient store failure', async () => {
    const state = 'S'.repeat(43);
    const flowCookie = flowCookieName(await sha256(state));
    const { methods } = methodsWith({
      readFlow: async () => {
        throw storeFailure('retryable');
      },
    });
    const response = await finishFlow(
      new Request(`${ISSUER}/signin/oauth/google/callback?code=x`, {
        headers: { Cookie: `${flowCookie}=${'B'.repeat(43)}` },
      }),
      methods,
      'google',
      state,
      async () => ({
        status: 'ok' as const,
        identity: {
          subject: 'google-subject',
          email: null,
          emailProven: false,
          workosConnectionId: null,
          workosOrganizationId: null,
        },
      })
    );
    expect(response.status).toBe(503);
    expect(await response.text()).toContain('href="/signin/oauth/google/callback?code=x"');
  });

  it('re-posts the email link review after a transient read failure', async () => {
    const token = 'T'.repeat(43);
    const { methods } = methodsWith({
      readEmailLink: async () => {
        throw storeFailure('retryable');
      },
    });
    const response = await handleEmailRequest(
      new Request(`${ISSUER}/signin/email/link`, {
        method: 'POST',
        headers: { Origin: ISSUER, 'Content-Type': 'application/x-www-form-urlencoded' },
        body: `step=review&token=${token}`,
      }),
      '/signin/email/link',
      methods
    );
    expect(response?.status).toBe(503);
    expect(response?.headers.get('Retry-After')).toBe('2');
    const html = (await response?.text()) ?? '';
    expect(html).toContain(
      '<form method="post" action="/signin/email/link" id="email-link-retry-form">'
    );
    expect(html).toContain('<input type="hidden" name="step" value="review">');
    expect(html).toContain(`<input type="hidden" name="token" value="${token}">`);
    expect(html).toContain('>Try again</button>');
    expect(html).toContain('Start sign-in again');
    expect(html).toContain('/users/sign_in');
  });

  it('stops plainly after a permanent email link read failure', async () => {
    const token = 'T'.repeat(43);
    const { methods } = methodsWith({
      readEmailLink: async () => {
        throw storeFailure('permanent');
      },
    });
    const response = await handleEmailRequest(
      new Request(`${ISSUER}/signin/email/link`, {
        method: 'POST',
        headers: { Origin: ISSUER, 'Content-Type': 'application/x-www-form-urlencoded' },
        body: `step=review&token=${token}`,
      }),
      '/signin/email/link',
      methods
    );
    expect(response?.status).toBe(500);
    const html = (await response?.text()) ?? '';
    expect(html).toContain(
      'Sign-in could not complete because of a server error. Start again to continue.'
    );
    expect(html).not.toContain(token);
    expect(html).toContain('/users/sign_in');
  });

  it('returns an over-long CLI sign-in request to a fresh sign-in', async () => {
    const orgId = crypto.randomUUID();
    const pending: PendingAuthorization = {
      client: {
        kind: 'first_party',
        redirectKind: 'loopback',
        clientClass: 'desktop',
        clientId: 'kilo-cli',
        name: 'Kilo CLI',
      },
      redirectUri: 'http://127.0.0.1:4100/callback',
      orgHint: orgId,
      audiences: ['kilo-api'],
      scopes: [KILO_API_UTS_SCOPES.permissionPolicyRead],
    };
    const signIn = fakeSignIn({ cliOrgPreflight: async () => ({ kind: 'anonymous' as const }) });
    const { methods } = methodsWith({});
    const handoff = signInHandoff({ ...signIn.deps, methods }, null);
    const result = await handoff(
      new Request(`${ISSUER}/authorize?state=${'x'.repeat(5000)}`),
      pending
    );
    expect(result.status).toBe('interaction');
    if (result.status !== 'interaction') throw new Error('expected a page');
    expect(result.response.status).toBe(400);
    const html = await result.response.text();
    expect(html).toContain('Sign-in request too long');
    expect(html).toContain('/users/sign_in');
  });

  it('retries a transient session-read failure review-only on POST and exactly on GET', async () => {
    const pending: PendingAuthorization = {
      client: {
        kind: 'first_party',
        redirectKind: 'https',
        clientClass: 'desktop',
        clientId: 'kilo-cli',
        name: 'Kilo CLI',
      },
      redirectUri: 'https://client.example.com/cb',
      orgHint: null,
      audiences: ['kilo-api'],
      scopes: ['kilo-chat:messages.read'],
    };
    const signIn = fakeSignIn({
      readSession: async () => {
        throw storeFailure('retryable');
      },
    });
    const { methods } = methodsWith({});
    const handoff = signInHandoff({ ...signIn.deps, methods }, null);
    const cookie = `${SESSION_COOKIE}=${'B'.repeat(43)}`;
    const post = await handoff(
      new Request(`${ISSUER}/authorize?client_id=kilo-cli&state=s`, {
        method: 'POST',
        headers: { Cookie: cookie, Origin: ISSUER },
      }),
      pending
    );
    if (post.status !== 'interaction') throw new Error('expected a page');
    expect(post.response.status).toBe(503);
    expect(await post.response.text()).toContain(
      'href="/authorize?client_id=kilo-cli&amp;state=s&amp;prompt=consent"'
    );

    const get = await handoff(
      new Request(`${ISSUER}/authorize?client_id=kilo-cli&state=s`, {
        headers: { Cookie: cookie },
      }),
      pending
    );
    if (get.status !== 'interaction') throw new Error('expected a page');
    const getHtml = await get.response.text();
    expect(getHtml).toContain('href="/authorize?client_id=kilo-cli&amp;state=s"');
    expect(getHtml).not.toContain('prompt=consent');
  });
});

describe('existing-method step-up', () => {
  const settings = readSignInConfig(
    signInInput({
      SIGNIN_GOOGLE_CLIENT_ID: 'google-client',
      SIGNIN_GOOGLE_CLIENT_SECRET: 'google-secret',
      SIGNIN_GITHUB_CLIENT_ID: 'github-client',
      SIGNIN_GITHUB_CLIENT_SECRET: 'github-secret',
      SIGNIN_EMAIL_HASH_KEY: HASH_KEY,
    }),
    config
  );
  const methodsOf = (implementation: ProviderFixture) => {
    const harness = methodsWith(implementation);
    return { ...harness, methods: { ...harness.methods, settings } };
  };
  const email = 'person@example.test';
  const original = 'original-account';
  const returnTo = webReturnTo();
  const state = 'S'.repeat(43);
  const session = {
    sessionId: crypto.randomUUID(),
    accountId: original,
    accountCreated: false,
    methodLinked: false,
    authTime: new Date(),
    amr: ['oauth'] as const,
  };
  const google = async () =>
    ({
      status: 'ok',
      identity: {
        subject: 'google-subject',
        email: 'private@relay.example',
        emailProven: true,
        workosConnectionId: null,
        workosOrganizationId: null,
      },
    }) as const;

  async function proofCookie(accountId = original, observedAt = Date.now() - 60_000) {
    const cookie = await issueMailboxProof(new Uint8Array(32), {
      accountId,
      email,
      method: 'email_link',
      observedAt: new Date(observedAt).toISOString(),
      returnTo,
    });
    if (cookie === null) throw new Error('fixture proof did not seal');
    return cookie;
  }

  async function callback(
    methods: SignInMethods,
    resolve: NonNullable<SignInMethods['resolve']>,
    cookie = ''
  ) {
    const binder = `${flowCookieName(await sha256(state))}=${'B'.repeat(43)}`;
    return await finishFlow(
      new Request(`${ISSUER}/signin/oauth/google/callback`, {
        headers: { Cookie: cookie === '' ? binder : `${binder}; ${cookiePair(cookie)}` },
      }),
      { ...methods, resolve },
      'google',
      state,
      google
    );
  }

  const flow = {
    readFlow: async () => ({
      intent: 'sign_in' as const,
      returnTo,
      connection: null,
      organization: null,
      appOrganizationId: null,
    }),
    localSignInOwner: async () => undefined,
  };

  let posted = 0;
  /** A same-origin form post from its own client address, so no test spends another's window. */
  const emailPost = (path: string, body: Record<string, string>) =>
    new Request(`${ISSUER}${path}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Origin: ISSUER,
        'CF-Connecting-IP': `198.19.${Math.floor(++posted / 256)}.${posted % 256}`,
      },
      body: new URLSearchParams(body),
    });
  const stepUpAnswer = vi.fn<NonNullable<SignInMethods['resolve']>>(async () => ({
    outcome: 'mailbox_step_up',
    accountId: original,
    providers: ['google'],
  }));

  async function expectUnboundRefusal(response: Response) {
    expect(response.status).toBe(409);
    const html = await response.text();
    expect(html).toContain(
      'Start again and open a new email link or enter a new code in the same browser where you started signing in'
    );
    expect(html).toContain('sign in with a method your Kilo account already uses');
    expect(html).not.toContain('An account with this email address already exists.');
    expect(html).not.toContain('data-page="oauth-step-up"');
    expect(html).not.toContain('/signin/oauth/');
    expect(setCookies(response).some(value => value.startsWith('__Host-uts_mailbox_proof'))).toBe(
      false
    );
  }

  it('refuses an email code redeemed outside the starting browser without sealing a proof', async () => {
    const { methods } = methodsOf({
      verifyEmailCode: async () => ({
        outcome: 'redeemed_email',
        turnstilePassed: false,
        bound: false,
        returnTo: '/signin/done',
        email,
      }),
      finishResolvedEmail: async input => ({
        outcome: 'account_missing',
        returnTo: input.proof.returnTo,
      }),
    });
    const response =
      (await handleEmailRequest(
        emailPost('/signin/email/code', { email, code: '123456' }),
        '/signin/email/code',
        { ...methods, resolve: stepUpAnswer }
      )) ?? new Response();
    await expectUnboundRefusal(response);
  });

  it('refuses an email link confirmed in another browser without sealing a proof', async () => {
    const { methods, calls } = methodsOf({
      completeEmailLink: async () => ({
        outcome: 'redeemed_email',
        turnstilePassed: false,
        bound: false,
        returnTo: '/signin/done',
        email,
      }),
      finishResolvedEmail: async input => ({
        outcome: 'account_missing',
        returnTo: input.proof.returnTo,
      }),
    });
    const response =
      (await handleEmailRequest(
        emailPost('/signin/email/link', {
          step: 'confirm',
          token: 'A'.repeat(43),
          other_browser: 'confirmed',
        }),
        '/signin/email/link',
        { ...methods, resolve: stepUpAnswer }
      )) ?? new Response();
    expect(calls[0]).toMatchObject({
      method: 'completeEmailLink',
      input: { otherBrowser: true, binderHash: null },
    });
    await expectUnboundRefusal(response);
  });

  it('keeps a device code through the email-first step-up and its provider callback', async () => {
    const sealed = await sealedReturnPath(new Uint8Array(32), 'BCDFGHJK');
    const emailed = methodsOf({
      verifyEmailCode: async () => ({
        outcome: 'redeemed_email',
        turnstilePassed: false,
        bound: true,
        returnTo: sealed,
        email,
      }),
      finishResolvedEmail: async input => ({
        outcome: 'account_missing',
        returnTo: input.proof.returnTo,
      }),
    });
    const stepped =
      (await handleEmailRequest(
        emailPost('/signin/email/code', { email, code: '123456' }),
        '/signin/email/code',
        { ...emailed.methods, resolve: stepUpAnswer }
      )) ?? new Response();
    expect(stepped.status).toBe(200);
    const html = await stepped.text();
    const tile = /href="\/signin\/oauth\/google\/start\?([^"]+)"/.exec(html)?.[1] ?? '';
    const device = new URLSearchParams(tile.replaceAll('&amp;', '&')).get('return_to') ?? '';
    expect(device).toMatch(/^\/device\?flow=[0-9a-f]{32}$/);
    expect(html).not.toMatch(/BCDF-?GHJK|continuation=/i);
    const cookies = setCookies(stepped);
    const proof = cookies.find(value => value.startsWith('__Host-uts_mailbox_proof=')) ?? '';
    expect(proof).not.toBe('');
    expect(cookies).toContainEqual(
      expect.stringMatching(
        new RegExp(`^__Host-uts_device_${device.slice('/device?flow='.length)}=BCDFGHJK;`)
      )
    );

    const { methods, calls } = methodsOf({
      ...flow,
      readFlow: async () => ({
        intent: 'sign_in' as const,
        returnTo: device,
        connection: null,
        organization: null,
        appOrganizationId: null,
      }),
      consumeFlow: async () => true,
      finishResolvedEmail: async input => ({
        outcome: 'signed_in',
        returnTo: input.proof.returnTo,
        signedIn: session,
      }),
    });
    const resolve = vi
      .fn<NonNullable<SignInMethods['resolve']>>()
      .mockResolvedValueOnce({ outcome: 'mailbox_unverified', accountId: original })
      .mockResolvedValueOnce({ outcome: 'ready', accountId: original, mailboxRecovery: true });
    const signedIn = await callback(methods, resolve, proof);
    expect(signedIn.status).toBe(303);
    expect(signedIn.headers.get('Location')).toBe(device);
    expect(setCookies(signedIn)).toContain(CLEARED_MAILBOX_PROOF);
    expect(calls.map(call => call.method)).toEqual(['consumeFlow', 'finishResolvedEmail']);
    expect(calls[1].input).toMatchObject({ proof: { returnTo: device, bound: true } });
  });

  it('offers the account providers after an email code and seals the proved mailbox', async () => {
    const { methods, calls } = methodsOf({
      verifyEmailCode: async () => ({
        outcome: 'redeemed_email',
        turnstilePassed: false,
        bound: true,
        returnTo,
        email,
      }),
      finishResolvedEmail: async input => ({
        outcome: 'account_missing',
        returnTo: input.proof.returnTo,
      }),
    });
    const resolve = vi.fn<NonNullable<SignInMethods['resolve']>>(async () => ({
      outcome: 'mailbox_step_up',
      accountId: original,
      providers: ['linkedin', 'github', 'unknown', 'anthropic', 'google', 'github'],
    }));
    const response =
      (await handleEmailRequest(
        new Request(`${ISSUER}/signin/email/code`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded', Origin: ISSUER },
          body: new URLSearchParams({ email, code: '123456' }),
        }),
        '/signin/email/code',
        { ...methods, resolve }
      )) ?? new Response();
    expect(resolve).toHaveBeenCalledExactlyOnceWith(
      { provider: 'email', subject: email },
      { oauthStepUp: true }
    );
    expect(response.status).toBe(200);
    expect(response.headers.get('Location')).toBeNull();
    const html = await response.text();
    expect(html).toContain('data-page="oauth-step-up"');
    expect(html).toContain('Your email address is confirmed.');
    expect(html).not.toContain('<details');
    expect(html).not.toContain('<form');
    const query = new URLSearchParams({ return_to: returnTo }).toString().replaceAll('&', '&amp;');
    const tiles = [...html.matchAll(/href="(\/signin\/oauth\/[a-z]+\/start)\?([^"]+)"/g)];
    expect(tiles.map(([, path, rest]) => [path, rest])).toEqual([
      ['/signin/oauth/google/start', query],
      ['/signin/oauth/github/start', query],
    ]);
    const cookies = setCookies(response);
    expect(cookies).toHaveLength(1);
    expect(cookies[0]).toMatch(
      /^__Host-uts_mailbox_proof=[A-Za-z0-9_-]+; Path=\/; Max-Age=600; Secure; HttpOnly; SameSite=None$/
    );
    expect(calls.map(call => call.method)).toEqual(['verifyEmailCode', 'finishResolvedEmail']);
    expect(calls[1].input).not.toHaveProperty('expectedAccount');
  });

  it.each([original, 'another-account'])(
    'carries the time of a mailbox proof for %s into ordinary sign-in only for its owner',
    async accountId => {
      const observedAt = Date.now() - 300_000;
      const { methods, calls } = methodsOf({
        ...flow,
        completeFlow: async () => ({
          outcome: 'signed_in',
          returnTo,
          signedIn: { ...session, accountId },
        }),
      });
      const response = await callback(
        methods,
        async () => ({ outcome: 'ready', accountId }),
        await proofCookie(original, observedAt)
      );
      expect(response.status).toBe(303);
      const completed = calls.find(call => call.method === 'completeFlow')?.input;
      expect(completed).toHaveProperty('expectedAccount', accountId);
      if (accountId === original) {
        expect(completed).toHaveProperty('provenAuthTime', new Date(observedAt));
      } else {
        expect(completed).not.toHaveProperty('provenAuthTime');
      }
    }
  );

  describe('for a request that needs a new authentication', () => {
    const reauthReturn = `/authorize?${new URLSearchParams({
      client_id: 'https://client.example.com/oauth/client.json',
      scope: 'openid',
      prompt: 'login',
    }).toString()}`;
    const reauthFlow: ProviderFixture = {
      ...flow,
      readFlow: async () => ({
        intent: 'sign_in',
        returnTo: reauthReturn,
        connection: null,
        organization: null,
        appOrganizationId: null,
        startedAt: new Date(),
      }),
      completeFlow: async () => ({
        outcome: 'signed_in',
        returnTo: reauthReturn,
        signedIn: session,
      }),
    };

    /** The proof cookie an email code redeemed for `reauthReturn` leaves in this browser. */
    async function emailProof(): Promise<string> {
      const { methods } = methodsOf({
        verifyEmailCode: async () => ({
          outcome: 'redeemed_email',
          turnstilePassed: false,
          bound: true,
          returnTo: reauthReturn,
          email,
        }),
        finishResolvedEmail: async input => ({
          outcome: 'account_missing',
          returnTo: input.proof.returnTo,
        }),
      });
      const response =
        (await handleEmailRequest(
          emailPost('/signin/email/code', { email, code: '123456' }),
          '/signin/email/code',
          {
            ...methods,
            resolve: async () => ({
              outcome: 'mailbox_step_up',
              accountId: original,
              providers: ['github'],
            }),
          }
        )) ?? new Response();
      expect(response.status).toBe(200);
      expect(await response.text()).toContain('/signin/oauth/github/start');
      const proof = setCookies(response).find(value =>
        value.startsWith('__Host-uts_mailbox_proof=')
      );
      if (proof === undefined) throw new Error('no mailbox proof was set');
      return cookiePair(proof);
    }

    const githubCallback = async (
      methods: SignInMethods,
      resolve: NonNullable<SignInMethods['resolve']>,
      proof: string | null,
      asked: (Date | undefined)[] = []
    ) => {
      const binder = `${flowCookieName(await sha256(state))}=${'B'.repeat(43)}`;
      return await finishFlow(
        new Request(`${ISSUER}/signin/oauth/github/callback`, {
          headers: { Cookie: proof === null ? binder : `${binder}; ${proof}` },
        }),
        { ...methods, resolve },
        'github',
        state,
        async secrets => {
          asked.push(secrets.reauthenticatedSince);
          return await google();
        }
      );
    };

    it('lets an account provider finish the email step-up as the email authentication', async () => {
      const before = Date.now();
      const proof = await emailProof();
      const { methods, calls } = methodsOf({
        ...reauthFlow,
        startFlow: async () => ({ outcome: 'started', workosConnectionId: null }),
      });
      const query = new URLSearchParams({ return_to: reauthReturn }).toString();
      const start = await handleProviderRequest(
        new Request(`${ISSUER}/signin/oauth/github/start?${query}`, {
          headers: { Cookie: proof, 'CF-Connecting-IP': '198.51.100.204' },
        }),
        '/signin/oauth/github/start',
        methods
      );
      expect(start?.status).toBe(303);

      const asked: (Date | undefined)[] = [];
      const response = await githubCallback(
        methods,
        async () => ({ outcome: 'ready', accountId: original }),
        proof,
        asked
      );
      expect(response.status).toBe(303);
      expect(asked).toEqual([undefined]);
      expect(setCookies(response)).toContain(CLEARED_MAILBOX_PROOF);
      const completed = z
        .object({ expectedAccount: z.string(), provenAuthTime: z.date() })
        .parse(calls.find(call => call.method === 'completeFlow')?.input);
      expect(completed.expectedAccount).toBe(original);
      expect(completed.provenAuthTime.getTime()).toBeGreaterThanOrEqual(before);
    });

    it.each([
      ['completeFlow', { outcome: 'ready', accountId: original }],
      ['finishResolvedEmail', { outcome: 'mailbox_unverified', accountId: original }],
    ] as const)(
      'dates the sign-in %s settles from the email proof, so a newer request still asks again',
      async (settledBy, resolution) => {
        const observedAt = new Date(Date.now() - 300_000);
        const proof = await issueMailboxProof(new Uint8Array(32), {
          accountId: original,
          email,
          method: 'email_code',
          observedAt: observedAt.toISOString(),
          returnTo: reauthReturn,
        });
        if (proof === null) throw new Error('fixture proof did not seal');
        const { methods, calls } = methodsOf({
          ...reauthFlow,
          consumeFlow: async () => true,
          finishResolvedEmail: async input => ({
            outcome: 'signed_in',
            returnTo: input.proof.returnTo,
            signedIn: session,
          }),
        });
        const resolve = vi
          .fn<NonNullable<SignInMethods['resolve']>>()
          .mockResolvedValueOnce(resolution)
          .mockResolvedValueOnce({ outcome: 'ready', accountId: original, mailboxRecovery: true });
        const response = await githubCallback(methods, resolve, cookiePair(proof));
        expect(response.status).toBe(303);
        const { provenAuthTime } = z
          .object({ provenAuthTime: z.date() })
          .parse(calls.find(call => call.method === settledBy)?.input);
        expect(provenAuthTime).toEqual(observedAt);

        // `prompt=login` was asked after the address was proved.
        const signIn = fakeSignIn({
          readSession: async () => ({
            sessionId: session.sessionId,
            accountId: original,
            amr: ['oauth'],
            authTime: new Date(),
            provenAuthTime,
          }),
        });
        const shown = await signInHandoff(signIn.deps, async () => ({ status: 'denied' }))(
          new Request(`${ISSUER}${reauthReturn}`, {
            headers: { Cookie: `${SESSION_COOKIE}=${'D'.repeat(43)}` },
          }),
          {
            client: {
              kind: 'third_party',
              clientId: 'https://client.example.com/oauth/client.json',
              name: 'Example',
              redirectKind: 'https',
            },
            redirectUri: 'https://client.example.com/callback',
            scopes: ['uts:openid'],
            audiences: ['uts'],
            orgHint: null,
            oidc: { promptNone: false, nonce: null, freshAfterMs: observedAt.getTime() + 60_000 },
          }
        );
        if (shown.status !== 'interaction') throw new Error('expected the sign-in page');
        expect(await shown.response.text()).toContain('Sign in or create an account');
      }
    );

    it('refuses the provider when it names another account than the proved address', async () => {
      const { methods, calls } = methodsOf(reauthFlow);
      const response = await githubCallback(
        methods,
        async () => ({ outcome: 'ready', accountId: 'another-account' }),
        await emailProof()
      );
      expect(response.status).toBe(403);
      expect(await response.text()).toContain('This request needs a new sign-in');
      expect(setCookies(response)).toContain(CLEARED_MAILBOX_PROOF);
      expect(calls).toEqual([]);
    });

    it('offers a colliding account only a provider that can finish the request', async () => {
      const { methods } = methodsOf(reauthFlow);
      const collides: NonNullable<SignInMethods['resolve']> = async () => ({
        outcome: 'email_in_use',
        accountId: original,
        providers: ['github'],
      });
      // Without a proved address GitHub would end in a refusal, so the page steers to email.
      const steered = await githubCallback(methods, collides, null);
      expect(steered.status).toBe(403);
      const html = await steered.text();
      expect(html).toContain('your email address');
      expect(html).not.toContain('/signin/oauth/');

      const offered = await githubCallback(methods, collides, await emailProof());
      expect(offered.status).toBe(409);
      expect(await offered.text()).toContain('/signin/oauth/github/start');
    });
  });

  it('offers specific recovery guidance when Web names no provider this server offers', async () => {
    const { methods } = methodsWith({
      verifyEmailCode: async () => ({
        outcome: 'redeemed_email',
        turnstilePassed: false,
        bound: true,
        returnTo: '',
        email,
      }),
      finishResolvedEmail: async input => ({
        outcome: 'account_missing',
        returnTo: input.proof.returnTo,
      }),
    });
    const response =
      (await handleEmailRequest(
        new Request(`${ISSUER}/signin/email/code`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded', Origin: ISSUER },
          body: new URLSearchParams({ email, code: '123456' }),
        }),
        '/signin/email/code',
        {
          ...methods,
          resolve: async () => ({
            outcome: 'mailbox_step_up',
            accountId: original,
            providers: ['linkedin', 'anthropic'],
          }),
        }
      )) ?? new Response();
    expect(response.status).toBe(409);
    const html = await response.text();
    expect(html).toContain(
      'Email sign-in cannot continue here because no existing sign-in method is available.'
    );
    expect(html).toContain('Start again and sign in with a method your Kilo account already uses.');
    expect(html).not.toContain('An account with this email address already exists.');
    expect(html).not.toContain('including any under &quot;Other sign-in options&quot;');
    // A missing return path falls back to the app's sign-in page rather than a dead end.
    expect(html).toMatch(/href="[^"]*\/users\/sign_in" class="back-link"/);
    expect(response.headers.get('Set-Cookie')).toBeNull();
  });

  it('points an email proof collision at an existing method instead of another email link', async () => {
    const { methods } = methodsWith({
      verifyEmailCode: async () => ({
        outcome: 'redeemed_email',
        turnstilePassed: false,
        bound: true,
        returnTo,
        email,
      }),
      finishResolvedEmail: async input => ({
        outcome: 'account_missing',
        returnTo: input.proof.returnTo,
      }),
    });
    const response =
      (await handleEmailRequest(
        emailPost('/signin/email/code', { email, code: '123456' }),
        '/signin/email/code',
        {
          ...methods,
          resolve: async () => ({ outcome: 'email_in_use', accountId: original }),
        }
      )) ?? new Response();
    expect(response.status).toBe(409);
    const html = await response.text();
    expect(html).toContain('You already have a Kilo account with this email.');
    expect(html).toContain('Sign in with a method that account already uses');
    expect(html).not.toContain('email link');
    expect(html).not.toContain(email);
    expect(response.headers.get('Set-Cookie')).toBeNull();
  });

  it('finishes the email sign-in on the provider callback that proves the same account', async () => {
    const proof = await proofCookie();
    const proofObservedAt = new Date(Date.now() - 60_000);
    const { methods, calls } = methodsWith({
      ...flow,
      consumeFlow: async () => true,
      finishResolvedEmail: async input => ({
        outcome: 'signed_in',
        returnTo: input.proof.returnTo,
        signedIn: session,
      }),
    });
    const resolve = vi
      .fn<NonNullable<SignInMethods['resolve']>>()
      .mockResolvedValueOnce({ outcome: 'mailbox_unverified', accountId: original })
      .mockResolvedValueOnce({ outcome: 'ready', accountId: original, mailboxRecovery: true });
    const response = await callback(methods, resolve, proof);
    expect(response.status).toBe(303);
    expect(response.headers.get('Location')).toBe(returnTo);
    const cookies = setCookies(response);
    expect(cookies[0]).toMatch(/^__Host-uts_session=/);
    expect(cookies).toContain(CLEARED_MAILBOX_PROOF);
    expect(cookies.some(cookie => cookie.startsWith('__Host-uts_recovery_'))).toBe(false);
    const [, settle] = resolve.mock.calls;
    expect(settle[0]).toEqual({ provider: 'google', subject: 'google-subject' });
    const observedAt = settle[1]?.observedAt ?? '';
    expect(Math.abs(Date.parse(observedAt) - proofObservedAt.getTime())).toBeLessThan(1000);
    expect(settle[1]).toEqual({
      observedAt,
      mailboxRecovery: { accountId: original, email },
    });
    expect(calls.map(call => call.method)).toEqual(['consumeFlow', 'finishResolvedEmail']);
    expect(calls[1].input).toMatchObject({
      proof: {
        outcome: 'redeemed_email',
        email,
        returnTo,
        mailboxRecovery: cookiePair(proof).slice('__Host-uts_mailbox_proof='.length),
      },
      method: 'email_link',
      expectedAccount: original,
      recoveryObservedAt: observedAt,
    });
  });

  it('falls back to the email recovery form when the proof names another account', async () => {
    const { methods, calls } = methodsWith(flow);
    const resolve = vi
      .fn<NonNullable<SignInMethods['resolve']>>()
      .mockResolvedValueOnce({ outcome: 'mailbox_unverified', accountId: original });
    const response = await callback(methods, resolve, await proofCookie('another-account'));
    expect(response.status).toBe(409);
    expect(await response.text()).toContain('action="/signin/email/recovery/start"');
    const cookies = setCookies(response);
    expect(cookies.some(cookie => cookie.startsWith('__Host-uts_recovery_'))).toBe(true);
    expect(cookies).not.toContain(CLEARED_MAILBOX_PROOF);
    expect(resolve).toHaveBeenCalledTimes(1);
    expect(calls).toEqual([]);
  });

  it('keeps the proof for a retry and clears it on a refusal', async () => {
    for (const [settled, status, keeps] of [
      [{ outcome: 'retry' }, 503, true],
      [{ outcome: 'ready', accountId: original }, 503, true],
      [{ outcome: 'ready', accountId: 'another-account', mailboxRecovery: true }, 409, false],
      [{ outcome: 'refused' }, 409, false],
      [{ outcome: 'refused', reason: 'recovery_required' }, 403, false],
    ] as const) {
      const { methods, calls } = methodsWith(flow);
      const resolve = vi
        .fn<NonNullable<SignInMethods['resolve']>>()
        .mockResolvedValueOnce({ outcome: 'mailbox_unverified', accountId: original })
        .mockResolvedValueOnce(settled);
      const response = await callback(methods, resolve, await proofCookie());
      expect(response.status).toBe(status);
      expect(setCookies(response).includes(CLEARED_MAILBOX_PROOF)).toBe(!keeps);
      expect(calls).toEqual([]);
    }
  });

  it('refuses a spent flow before any session exists', async () => {
    const { methods, calls } = methodsWith({ ...flow, consumeFlow: async () => false });
    const resolve = vi
      .fn<NonNullable<SignInMethods['resolve']>>()
      .mockResolvedValueOnce({ outcome: 'mailbox_unverified', accountId: original })
      .mockResolvedValueOnce({ outcome: 'ready', accountId: original, mailboxRecovery: true });
    const response = await callback(methods, resolve, await proofCookie());
    expect(response.status).toBe(400);
    expect(setCookies(response)).toContain(CLEARED_MAILBOX_PROOF);
    expect(calls.map(call => call.method)).toEqual(['consumeFlow']);
  });

  it('answers a provider collision with the colliding account providers, not an email form', async () => {
    const { methods, calls } = methodsOf(flow);
    const response = await callback(methods, async () => ({
      outcome: 'email_in_use',
      providers: ['linkedin', 'github'],
    }));
    expect(response.status).toBe(409);
    const html = await response.text();
    expect(html).toContain('role="alert"');
    expect(html).toContain('You already have a Kilo account with this email (p…@relay.example).');
    expect(html).toContain('href="/signin/oauth/github/start?');
    expect(html).not.toContain('/signin/oauth/linkedin/start');
    expect(html).not.toContain('email-recovery-form');
    expect(html).not.toContain('<details');
    expect(setCookies(response).some(cookie => cookie.startsWith('__Host-uts_mailbox_proof'))).toBe(
      false
    );
    expect(calls).toEqual([]);
  });

  it.each([
    ['recovery_required', 'Kilo support restores its sign-in methods'],
    ['account_blocked', 'This account cannot sign in.'],
  ] as const)('explains a provider sign-in Web refuses with %s', async (reason, copy) => {
    const { methods, calls } = methodsWith(flow);
    const response = await callback(methods, async () => ({ outcome: 'refused', reason }));
    expect(response.status).toBe(403);
    const html = await response.text();
    expect(html).toContain(copy);
    expect(html).not.toContain('An account with this email address already exists.');
    expect(calls).toEqual([]);
  });

  it('refuses a provider collision with the generic copy when no named provider is offered', async () => {
    const { methods } = methodsWith(flow);
    const response = await callback(methods, async () => ({
      outcome: 'email_in_use',
      providers: ['linkedin'],
    }));
    expect(response.status).toBe(409);
    const html = await response.text();
    expect(html).toContain('An account with this email address already exists.');
    expect(html).not.toContain('email-recovery-form');
  });
});

describe('deferred email proof retries under seeded transient failures', () => {
  const CHALLENGE_ID = '00000000-0000-4000-8000-000000000001';
  const ACCOUNT_ID = 'web-account';
  const EMAIL = 'person@example.com';
  const RETURN_TO = '/signin/done';

  let posted = 0;
  function postRequest(path: string, fields: Record<string, string>, cookie?: string) {
    const headers: Record<string, string> = {
      Origin: ISSUER,
      'Content-Type': 'application/x-www-form-urlencoded',
      'CF-Connecting-IP': `198.20.${Math.floor(++posted / 256)}.${posted % 256}`,
    };
    if (cookie !== undefined) headers.Cookie = cookie;
    return new Request(`${ISSUER}${path}`, {
      method: 'POST',
      headers,
      body: new URLSearchParams(fields),
    });
  }

  async function cookieNameFor(token: string) {
    const linkHash = await sha256(token);
    const hex = [...linkHash.slice(0, 8)].map(byte => byte.toString(16).padStart(2, '0')).join('');
    return `__Host-uts_email_${hex}`;
  }

  function signedIn() {
    return {
      sessionId: crypto.randomUUID(),
      accountId: ACCOUNT_ID,
      accountCreated: false,
      methodLinked: false,
      authTime: new Date(),
      amr: ['oauth'] as const,
    };
  }

  function pendingProofStore(row: {
    open: boolean;
    kind: 'email_code' | 'email_link';
    mailboxRecovery?: string;
  }) {
    const proof = () => ({
      outcome: 'redeemed_email' as const,
      email: EMAIL,
      returnTo: RETURN_TO,
      turnstilePassed: false,
      bound: true,
      ...(row.mailboxRecovery === undefined ? {} : { mailboxRecovery: row.mailboxRecovery }),
    });
    const redeemProof = (deferConsume: boolean | undefined) => {
      if (!row.open) return null;
      if (deferConsume === true) return { ...proof(), challengeId: CHALLENGE_ID };
      row.open = false;
      return proof();
    };
    const consume = async (id: string, method: string) => {
      if (id !== CHALLENGE_ID || method !== row.kind || !row.open) return false;
      row.open = false;
      return true;
    };
    return {
      verifyEmailCode: async (input: { deferConsume?: boolean }) => {
        const redeemed = redeemProof(input.deferConsume);
        return (
          redeemed ?? {
            outcome: 'invalid_code' as const,
            entriesLeft: 0,
            returnTo: null,
            bound: false,
          }
        );
      },
      completeEmailLink: async (input: { deferConsume?: boolean }) => {
        const redeemed = redeemProof(input.deferConsume);
        return redeemed ?? { outcome: 'invalid_link' as const };
      },
      consumeEmailChallenge: consume,
      finishResolvedEmail: async (input: {
        proof: { challengeId?: string };
        method: string;
        expectedAccount?: string;
      }) => {
        if (input.expectedAccount === undefined)
          return { outcome: 'account_missing' as const, returnTo: RETURN_TO };
        if (
          input.proof.challengeId !== undefined &&
          !(await consume(input.proof.challengeId, input.method))
        )
          return {
            outcome:
              input.method === 'email_code' ? ('invalid_code' as const) : ('invalid_link' as const),
          };
        if (input.expectedAccount !== ACCOUNT_ID)
          return { outcome: 'account_missing' as const, returnTo: RETURN_TO };
        return { outcome: 'signed_in' as const, returnTo: RETURN_TO, signedIn: signedIn() };
      },
      beginSignUp: async () => null,
      readEmailLink: async () => null,
      localSignInOwner: async () => undefined,
      readRecoveryDeadline: async () => undefined,
    };
  }

  const transientFailures = [
    {
      name: 'retry outcome',
      fail: async () => ({ outcome: 'retry' as const }),
    },
    {
      name: 'thrown retryable store error',
      fail: async (): Promise<never> => {
        throw storeFailure('retryable');
      },
    },
  ];

  it.each(transientFailures)('browser email code retries once: $name', async ({ fail }) => {
    const row = { open: true, kind: 'email_code' as const };
    const fixture = pendingProofStore(row);
    const { methods } = methodsWith(fixture);
    const resolve = vi
      .fn<NonNullable<SignInMethods['resolve']>>()
      .mockImplementationOnce(fail)
      .mockResolvedValueOnce({ outcome: 'ready', accountId: ACCOUNT_ID });
    const fields = { email: EMAIL, code: '123456' };

    const first = await handleEmailRequest(
      postRequest('/signin/email/code', fields),
      '/signin/email/code',
      { ...methods, resolve }
    );
    expect(first?.status).toBe(503);
    expect(first?.headers.get('Retry-After')).toBe('2');
    expect(row.open).toBe(true);

    const second = await handleEmailRequest(
      postRequest('/signin/email/code', fields),
      '/signin/email/code',
      { ...methods, resolve }
    );
    expect(second?.status).toBe(303);
    expect(second?.headers.get('Location')).toBe(RETURN_TO);
    expect(row.open).toBe(false);

    const replay = await handleEmailRequest(
      postRequest('/signin/email/code', fields),
      '/signin/email/code',
      { ...methods, resolve }
    );
    expect(replay?.status).toBe(400);
    expect(resolve).toHaveBeenCalledTimes(2);
  });

  it.each(transientFailures)('same-browser link review retries once: $name', async ({ fail }) => {
    const row = { open: true, kind: 'email_link' as const };
    const fixture = pendingProofStore(row);
    const { methods } = methodsWith(fixture);
    const resolve = vi
      .fn<NonNullable<SignInMethods['resolve']>>()
      .mockImplementationOnce(fail)
      .mockResolvedValueOnce({ outcome: 'ready', accountId: ACCOUNT_ID });
    const token = 'P'.repeat(43);
    const binder = 'Q'.repeat(43);
    const cookie = `${await cookieNameFor(token)}=${binder}`;
    const fields = { step: 'review', token };

    const first = await handleEmailRequest(
      postRequest('/signin/email/link', fields, cookie),
      '/signin/email/link',
      { ...methods, resolve }
    );
    expect(first?.status).toBe(503);
    expect(first?.headers.get('Retry-After')).toBe('2');
    const firstHtml = (await first?.text()) ?? '';
    expect(firstHtml).toContain('id="email-link-retry-form"');
    expect(firstHtml).toContain(`name="token" value="${token}"`);
    expect(first?.headers.get('Set-Cookie')).toBeNull();
    expect(row.open).toBe(true);

    const second = await handleEmailRequest(
      postRequest('/signin/email/link', fields, cookie),
      '/signin/email/link',
      { ...methods, resolve }
    );
    expect(second?.status).toBe(200);
    expect(await second?.text()).toContain('Signing you in.');
    expect(setCookies(second ?? new Response())).toContain(
      `${cookie.split('=')[0]}=; Path=/; Max-Age=0; Secure; HttpOnly; SameSite=Lax`
    );
    expect(row.open).toBe(false);

    const replay = await handleEmailRequest(
      postRequest('/signin/email/link', fields, cookie),
      '/signin/email/link',
      { ...methods, resolve }
    );
    expect(replay?.status).toBe(400);
    expect(resolve).toHaveBeenCalledTimes(2);
  });

  it.each(transientFailures)(
    'link confirmation retries once and keeps its binder: $name',
    async ({ fail }) => {
      const row = { open: true, kind: 'email_link' as const };
      const fixture = pendingProofStore(row);
      const { methods } = methodsWith(fixture);
      const resolve = vi
        .fn<NonNullable<SignInMethods['resolve']>>()
        .mockImplementationOnce(fail)
        .mockResolvedValueOnce({ outcome: 'ready', accountId: ACCOUNT_ID });
      const token = 'R'.repeat(43);
      const binder = 'S'.repeat(43);
      const cookie = `${await cookieNameFor(token)}=${binder}`;
      const fields = { step: 'confirm', token };

      const first = await handleEmailRequest(
        postRequest('/signin/email/link', fields, cookie),
        '/signin/email/link',
        { ...methods, resolve }
      );
      expect(first?.status).toBe(503);
      expect(first?.headers.get('Retry-After')).toBe('2');
      expect(first?.headers.get('Set-Cookie')).toBeNull();
      expect(row.open).toBe(true);

      const second = await handleEmailRequest(
        postRequest('/signin/email/link', fields, cookie),
        '/signin/email/link',
        { ...methods, resolve }
      );
      expect(second?.status).toBe(303);
      expect(second?.headers.get('Location')).toBe(RETURN_TO);
      expect(setCookies(second ?? new Response())).toContain(
        `${cookie.split('=')[0]}=; Path=/; Max-Age=0; Secure; HttpOnly; SameSite=Lax`
      );
      expect(row.open).toBe(false);

      const replay = await handleEmailRequest(
        postRequest('/signin/email/link', fields, cookie),
        '/signin/email/link',
        { ...methods, resolve }
      );
      expect(replay?.status).toBe(400);
      expect(resolve).toHaveBeenCalledTimes(2);
    }
  );

  it('mailbox recovery retries once after a transient resolver failure', async () => {
    const issued = await issueMailboxRecovery(new Uint8Array(32), {
      accountId: ACCOUNT_ID,
      provider: 'google',
      subject: 'google-subject',
      observedAt: new Date().toISOString(),
      stateHash: new Uint8Array(32),
      binderHash: new Uint8Array(32),
      returnTo: RETURN_TO,
    });
    if (issued === null) throw new Error('fixture recovery did not seal');
    const sealed = issued.cookie.split(';')[0].split('=')[1];
    const row = { open: true, kind: 'email_code' as const, mailboxRecovery: sealed };
    const fixture = pendingProofStore(row);
    const { methods } = methodsWith(fixture);
    const resolve = vi
      .fn<NonNullable<SignInMethods['resolve']>>()
      .mockResolvedValueOnce({ outcome: 'retry' })
      .mockResolvedValueOnce({ outcome: 'ready', accountId: ACCOUNT_ID, mailboxRecovery: true });
    const fields = { email: EMAIL, code: '123456' };

    const first = await handleEmailRequest(
      postRequest('/signin/email/recovery/code', fields),
      '/signin/email/recovery/code',
      { ...methods, resolve }
    );
    expect(first?.status).toBe(503);
    expect(first?.headers.get('Retry-After')).toBe('2');
    expect(row.open).toBe(true);

    const second = await handleEmailRequest(
      postRequest('/signin/email/recovery/code', fields),
      '/signin/email/recovery/code',
      { ...methods, resolve }
    );
    expect(second?.status).toBe(303);
    expect(second?.headers.get('Location')).toBe(RETURN_TO);
    expect(row.open).toBe(false);
    expect(resolve).toHaveBeenCalledTimes(2);

    const replay = await handleEmailRequest(
      postRequest('/signin/email/recovery/code', fields),
      '/signin/email/recovery/code',
      { ...methods, resolve }
    );
    expect(replay?.status).toBe(400);
  });
});
