import { createExecutionContext } from 'cloudflare:test';
import {
  DeviceAuthorizationResponseSchema,
  KILO_API_UTS_SCOPES,
  KILO_MCP_CATALOG_INVOKE_SCOPE,
  TicketRedemptionSchema,
  TicketResponseSchema,
  TokenResponseSchema,
  UTS_ACR_AAL2,
  UTS_DEVICE_SIGN_OUT_PATH,
  UTS_SCOPE_REGISTRY,
  UTS_SWITCH_ACCOUNT_PATH,
} from '@kilocode/uts-contracts';
import { sessionSyncRelayResource } from '@kilocode/worker-utils/cloud-agent-session-sync';
import { Buffer } from 'node:buffer';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { handleRequest } from '../../src/http';
import type { AuthorizationSignInHint, PendingAuthorization } from '../../src/oauth/authorize';
import { handleOAuthRequest } from '../../src/oauth/routes';
import { type DeviceDeps, handleDeviceAuthorization } from '../../src/signin/device/authorization';
import { deviceCodeGrant } from '../../src/signin/device/grant';
import {
  approvalSession,
  plainReturnPath,
  readDeviceRenewal,
} from '../../src/signin/device/continuation';
import { handleDeviceDecision, handleDevicePage } from '../../src/signin/device/verification';
import { signInHandoff } from '../../src/signin/handoff';
import { CLI_ORG_SSO_CONTINUATION, cliOrgSsoReturnTo } from '../../src/signin/cli-org-continuation';
import { handlePasskeyOptions, handlePasskeyVerify } from '../../src/signin/passkey/ceremonies';
import { completedReturnPath, returnPathOf, type SignInMethods } from '../../src/signin/flows';
import { switchAccountFor } from '../../src/signin/switch-account';
import { readSignInConfig } from '../../src/signin/providers/config';
import type { StartFlowInput } from '../../src/signin/providers/store';
import type {
  BrowserSession,
  ChallengeResult,
  DeviceCodeRead,
  DeviceEntrySession,
  DeviceExchangeResult,
} from '../../src/signin/store';
import type { ConsentStep } from '../../src/third-party/consent';
import { TICKET_REDEEMERS, handleTicketIssue, redeemTicket } from '../../src/tickets/routes';
import { firstPartyRefreshToken, randomCredential, sha256 } from '../../src/token/credentials';
import { signerAccess } from '../../src/token/mint';
import { signInInput } from '../secrets-support';
import {
  dpopKey,
  dpopProof,
  errorOf,
  fakeGrants,
  formRequest,
  oauthDeps,
  recordingPublisher,
  storeFailure,
  testScopes,
} from './oauth-support';
import {
  unexpectedDeviceClient,
  ORIGIN,
  deviceDeps,
  fakeSignIn,
  fakeTickets,
  pageForm,
  pageJson,
  ssoStartMethods,
} from './signin-support';
import { config, env } from './test-env';

const COOKIE = randomCredential();
const OptionsBodySchema = z.object({ options: z.record(z.string(), z.unknown()) });
const UserCodeInputSchema = z.object({ userCodeHash: z.instanceof(Uint8Array) });

function session(minutesAgo = 1): BrowserSession {
  return {
    sessionId: crypto.randomUUID(),
    accountId: 'oauth/runtime-user',
    authTime: new Date(Date.now() - minutesAgo * 60_000),
    amr: ['passkey'],
  };
}

/** Sign-in methods whose SSO is configured and whose route answers the domain start. */
const ssoMethods = (ssoStartAvailable: (domain: string) => Promise<boolean>): SignInMethods => ({
  config,
  settings: readSignInConfig(
    signInInput({ SIGNIN_WORKOS_CLIENT_ID: 'client_workos', SIGNIN_WORKOS_API_KEY: 'sk_test' }),
    config
  ),
  // The device page reads no provider store: the SSO start check is a live authority call.
  store: async () => {
    throw new Error('the sign-in page reads no provider store');
  },
  email: { status: 'off' },
  ssoStartAvailable,
});

describe('returnPathOf for the apps page', () => {
  it('keeps only a valid account parameter', () => {
    expect(returnPathOf('/signin/apps?account=account-a&foo=bar&return_to=/evil')).toBe(
      '/signin/apps?account=account-a'
    );
    expect(returnPathOf('/signin/apps?account=account-a&account=account-b')).toBe('/signin/apps');
    const longSubject = 'a'.repeat(200);
    expect(returnPathOf(`/signin/apps?account=${longSubject}`)).toBe(
      `/signin/apps?account=${longSubject}`
    );
    expect(returnPathOf(`/signin/apps?account=${'a'.repeat(256)}`)).toBe('/signin/apps');
    expect(returnPathOf('/signin/apps')).toBe('/signin/apps');
  });
});

function pending(
  redirectKind: 'loopback' | 'private_use_scheme' = 'loopback'
): PendingAuthorization {
  return {
    client: {
      kind: 'first_party',
      clientId: redirectKind === 'loopback' ? 'kilo-cli' : 'kilo-mobile',
      name: 'Kilo',
      clientClass: redirectKind === 'loopback' ? 'desktop' : 'mobile',
      redirectKind,
    },
    redirectUri:
      redirectKind === 'loopback'
        ? 'http://127.0.0.1:4100/callback'
        : 'com.kilocode.kiloapp:/oauth/callback',
    scopes: ['gateway:models.read'],
    audiences: ['gateway'],
    orgHint: null,
  };
}

function withCookie(url: string): Request {
  return new Request(url, { headers: { Cookie: `__Host-uts_session=${COOKIE}` } });
}

const personalCliScopes = Object.entries(UTS_SCOPE_REGISTRY)
  .filter(
    ([, entry]) =>
      entry.issuance === 'grant' &&
      entry.allowedClients.includes('kilo-cli') &&
      !entry.requiresOrgClaim
  )
  .map(([scope]) => scope)
  .sort();

describe('sign-in hand-off', () => {
  const authorizeUrl = `${config.endpoints.issuer}/authorize`;

  it('shows the sign-in page without a session, and runs no statement', async () => {
    const store = fakeSignIn();
    const result = await signInHandoff(store.deps, null)(new Request(authorizeUrl), pending());
    if (result.status !== 'interaction') throw new Error('expected the sign-in page');
    expect(result.response.status).toBe(200);
    expect(result.response.headers.get('Content-Security-Policy')).toContain("script-src 'self'");
    // The URL names no authorization request, so the forms stay on the issuer.
    expect(result.response.headers.get('Content-Security-Policy')).toContain("form-action 'self';");
    expect(result.response.headers.get('X-Frame-Options')).toBe('DENY');
    // `no-referrer` would make the browser send `Origin: null` with the pages' own form posts.
    expect(result.response.headers.get('Referrer-Policy')).toBe('same-origin');
    // A page of another origin that opened the sign-in page keeps no handle to it.
    expect(result.response.headers.get('Cross-Origin-Opener-Policy')).toBe('same-origin');
    expect(await result.response.text()).toContain('Sign in with a passkey');
    expect(store.calls).toEqual([]);
  });

  it('preserves every authorized scope in an email sign-in continuation or refuses it explicitly', async () => {
    const store = fakeSignIn();
    const handoff = signInHandoff(
      {
        ...store.deps,
        methods: {
          ...store.deps.methods,
          email: {
            status: 'on',
            hashKey: new Uint8Array(32),
            delivery: { kind: 'recording', mailer: async () => 'sent' },
          },
        },
      },
      null
    );
    expect(personalCliScopes.length).toBeGreaterThan(8);
    const cli = { ...pending(), scopes: personalCliScopes };
    const query = new URLSearchParams({
      client_id: 'kilo-cli',
      redirect_uri: cli.redirectUri,
      response_type: 'code',
      code_challenge: Buffer.alloc(32, 1).toString('base64url'),
      code_challenge_method: 'S256',
      dpop_jkt: Buffer.alloc(32, 2).toString('base64url'),
      scope: personalCliScopes.join(' '),
    });
    const url = new URL(authorizeUrl);
    url.search = query.toString();
    const continued = await handoff(new Request(url), cli);
    if (continued.status !== 'interaction') throw new Error('expected the sign-in page');
    const path = `${url.pathname}${url.search}`;
    expect(continued.response.status).toBe(200);
    expect(await continued.response.text()).toContain(
      `name="return_to" value="${path.replaceAll('&', '&amp;')}"`
    );

    // The authorization state is under its character cap but too long when URL-encoded.
    url.searchParams.set('state', 'é'.repeat(900));
    const refused = await handoff(new Request(url), cli);
    if (refused.status !== 'interaction') throw new Error('expected the refusal page');
    expect(refused.response.status).toBe(400);
    const body = await refused.response.text();
    expect(body).toContain('Sign-in request too long');
    expect(body).not.toContain('name="return_to"');
    expect(store.calls).toEqual([]);
  });

  it('shows a first-party loopback request the confirm page on GET, then approves its same-origin POST for the session, whatever its sign-in age (RFC 8252 section 8.6)', async () => {
    const live = session(60);
    const store = fakeSignIn({ readSession: async () => live });
    const handoff = signInHandoff(store.deps, null);
    const cli = {
      ...pending(),
      scopes: personalCliScopes,
      orgHint: '0e6b1f0c-8d6d-4a51-9d63-1f7a4d2b9c11',
    };
    const shown = await handoff(withCookie(authorizeUrl), cli);
    if (shown.status !== 'interaction') throw new Error('expected the confirm page, not a code');
    const body = await shown.response.text();
    const confirmButton = body.indexOf('id="confirm-app"');
    expect(confirmButton).toBeGreaterThan(0);
    const beforeConfirm = body.slice(0, confirmButton);
    expect(beforeConfirm).toContain('<dl class="details"><dt>Access requested</dt><dd><ul>');
    expect(beforeConfirm).toContain('<li>Read your Kilo profile and organizations</li>');
    expect(beforeConfirm).toContain('<li>Send AI model requests through Kilo Gateway</li>');
    expect(beforeConfirm).toContain('<li>Use Kilo Auto Routing</li>');
    // `form-action` names the loopback origin itself, not every `http:` target.
    expect(shown.response.headers.get('Content-Security-Policy')).toContain(
      "form-action 'self' http://127.0.0.1:4100;"
    );
    const confirmation = /name="confirmation" value="([^"]+)"/.exec(body)?.[1];
    if (confirmation === undefined) throw new Error('expected the form binding');
    const confirm = (origin: string) =>
      new Request(authorizeUrl, {
        method: 'POST',
        headers: {
          Cookie: `__Host-uts_session=${COOKIE}`,
          Origin: origin,
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: `confirmation=${confirmation}`,
      });
    expect((await handoff(confirm('https://evil.example'), cli)).status).toBe('interaction');
    const result = await handoff(confirm(ORIGIN), cli);
    expect(result).toEqual({
      status: 'approved',
      approval: {
        clientKind: 'first_party',
        accountId: live.accountId,
        browserSessionId: live.sessionId,
        authTime: live.authTime,
        amr: ['passkey'],
        orgId: '0e6b1f0c-8d6d-4a51-9d63-1f7a4d2b9c11',
      },
    });
  });

  it('shows every private-use-scheme request a page, and approves only the confirm page POST (RFC 8252 section 8.6)', async () => {
    const live = session(0);
    const handoff = signInHandoff(fakeSignIn({ readSession: async () => live }).deps, null);
    const mobile = pending('private_use_scheme');
    const shown = await handoff(withCookie(authorizeUrl), mobile);
    if (shown.status !== 'interaction') throw new Error('expected the confirm page');
    const html = await shown.response.clone().text();
    expect(html).toContain('id="confirm-app"');
    // The form's POST ends in a redirect to the app, which `form-action` must allow.
    expect(shown.response.headers.get('Content-Security-Policy')).toContain(
      "form-action 'self' com.kilocode.kiloapp:;"
    );
    const confirmation = /name="confirmation" value="([^"]+)"/.exec(html)?.[1];
    if (confirmation === undefined) throw new Error('expected the form binding');
    const confirm = (origin: string) =>
      new Request(authorizeUrl, {
        method: 'POST',
        headers: {
          Cookie: `__Host-uts_session=${COOKIE}`,
          Origin: origin,
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: `confirmation=${confirmation}`,
      });
    expect((await handoff(confirm('https://evil.example'), mobile)).status).toBe('interaction');
    expect((await handoff(confirm(ORIGIN), mobile)).status).toBe('approved');
  });

  it('re-renders the confirm page for the account signed in now instead of approving another tab', async () => {
    const first = session(60);
    const second = { ...session(0), accountId: 'oauth/other-user' };
    let live: BrowserSession = first;
    const handoff = signInHandoff(fakeSignIn({ readSession: async () => live }).deps, null);
    const mobile = pending('private_use_scheme');
    const shown = await handoff(withCookie(authorizeUrl), mobile);
    if (shown.status !== 'interaction') throw new Error('expected the confirm page');
    const firstBinding = /name="confirmation" value="([^"]+)"/.exec(
      await shown.response.text()
    )?.[1];
    if (firstBinding === undefined) throw new Error('expected the form binding');
    // Another tab signs into a second account before this page's form is submitted.
    live = second;
    const post = (confirmation: string) =>
      new Request(authorizeUrl, {
        method: 'POST',
        headers: {
          Cookie: `__Host-uts_session=${COOKIE}`,
          Origin: ORIGIN,
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: `confirmation=${confirmation}`,
      });
    const stale = await handoff(post(firstBinding), mobile);
    if (stale.status !== 'interaction') throw new Error('expected the confirm page again');
    expect(stale.response.status).toBe(200);
    const html = await stale.response.text();
    expect(html).toContain('id="confirm-app"');
    const secondBinding = /name="confirmation" value="([^"]+)"/.exec(html)?.[1];
    if (secondBinding === undefined) throw new Error('expected the current session binding');
    expect(secondBinding).not.toBe(firstBinding);
    const approved = await handoff(post(secondBinding), mobile);
    expect(approved).toMatchObject({
      status: 'approved',
      approval: { accountId: second.accountId },
    });
  });

  it('approves the web BFF on its exact HTTPS callback without the confirm page', async () => {
    const live = session(0);
    const handoff = signInHandoff(fakeSignIn({ readSession: async () => live }).deps, null);
    const result = await handoff(withCookie(authorizeUrl), {
      ...pending(),
      client: { kind: 'confidential_web', clientId: 'kilo-web', name: 'Kilo web app' },
      redirectUri: 'https://app.kilo.ai/api/auth/uts/callback',
      scopes: ['uts:browser-session.read'],
      audiences: ['uts'],
    });
    expect(result).toEqual({
      status: 'approved',
      approval: {
        clientKind: 'first_party',
        accountId: live.accountId,
        browserSessionId: live.sessionId,
        authTime: live.authTime,
        amr: ['passkey'],
        orgId: null,
      },
    });
  });

  it.each(['oauth', 'email_code', 'passkey'] as const)(
    'prompts for browser recovery despite an already-recent issuer account and accepts a new %s sign-in on the same URL',
    async method => {
      const cutoff = Date.now() - 1_000;
      const url = `${authorizeUrl}?max_age=600&fresh_after=${cutoff}`;
      let live: BrowserSession = {
        ...session(0),
        accountId: 'oauth/other-account',
        authTime: new Date(cutoff - 1),
      };
      const handoff = signInHandoff(fakeSignIn({ readSession: async () => live }).deps, null);
      const web: PendingAuthorization = {
        ...pending(),
        client: { kind: 'confidential_web', clientId: 'kilo-web', name: 'Kilo web app' },
        redirectUri: 'https://app.kilo.ai/api/auth/uts/callback',
        scopes: ['uts:browser-session.read'],
        audiences: ['uts'],
        freshAfterMs: cutoff,
      };
      const input = withCookie(url);
      const shown = await handoff(input, web);
      if (shown.status !== 'interaction') throw new Error('expected an interactive sign-in');
      const html = await shown.response.text();
      expect(html).toContain('Sign in with a passkey');
      expect(html).not.toContain(live.accountId);

      // A newer session that proved no authentication still has to sign in.
      const authTime = new Date(cutoff + 1);
      live = { ...session(0), amr: [method], authTime, provenAuthTime: null };
      expect((await handoff(withCookie(url), web)).status).toBe('interaction');

      live = { ...live, provenAuthTime: authTime };
      expect(await handoff(withCookie(url), web)).toMatchObject({
        status: 'approved',
        approval: { accountId: live.accountId, amr: [method] },
      });
    }
  );

  it('sends a session below a step-up level to sign in again, and lets a passkey session or a newer sign-in through to /authorize', async () => {
    const afterMs = Date.now() - 1_000;
    let live: BrowserSession = { ...session(5), amr: ['oauth'] };
    const handoff = signInHandoff(fakeSignIn({ readSession: async () => live }).deps, null);
    const web: PendingAuthorization = {
      ...pending(),
      client: { kind: 'confidential_web', clientId: 'kilo-web', name: 'Kilo web app' },
      redirectUri: 'https://app.kilo.ai/api/auth/uts/callback',
      scopes: ['uts:browser-session.read'],
      audiences: ['uts'],
      stepUp: { acr: UTS_ACR_AAL2, afterMs },
    };
    const shown = await handoff(withCookie(authorizeUrl), web);
    if (shown.status !== 'interaction') throw new Error('expected the sign-in page');
    expect(await shown.response.text()).toContain('Sign in with a passkey');
    // OIDC Core 3.1.2.6: `prompt=none` answers instead of showing the page.
    expect(
      await handoff(withCookie(authorizeUrl), {
        ...web,
        oidc: { promptNone: true, nonce: null },
      })
    ).toEqual({ status: 'refused', error: 'login_required' });

    // A passkey proof reaches the level, however old the session.
    live = { ...session(60), amr: ['oauth', 'passkey'] };
    expect(await handoff(withCookie(authorizeUrl), web)).toMatchObject({
      status: 'approved',
      approval: { accountId: live.accountId, amr: ['oauth', 'passkey'] },
    });

    // A sign-in after the stamp is not sent back again: `/authorize` answers it instead.
    live = { ...session(0), amr: ['oauth'], authTime: new Date(afterMs + 1) };
    expect(await handoff(withCookie(authorizeUrl), web)).toMatchObject({
      status: 'approved',
      approval: { accountId: live.accountId, amr: ['oauth'] },
    });
  });

  it('sends a resumed CLI organization SSO return that needs a step-up to sign in without its spent continuation', async () => {
    const orgId = crypto.randomUUID();
    const original = `/authorize?${new URLSearchParams({
      client_id: 'kilo-cli',
      org: orgId,
      scope: KILO_API_UTS_SCOPES.permissionPolicyRead,
      state: 'cli-state',
    }).toString()}`;
    const resumed = cliOrgSsoReturnTo(original, COOKIE, 'verified');
    expect(resumed).toContain(`${CLI_ORG_SSO_CONTINUATION}=verified.`);
    const live: BrowserSession = { ...session(5), amr: ['sso'] };
    const handoff = signInHandoff(
      fakeSignIn({
        cliOrgPreflight: async () => ({ kind: 'eligible', session: live, hasSelectedProof: true }),
      }).deps,
      null
    );
    const cli: PendingAuthorization = {
      ...pending(),
      scopes: [KILO_API_UTS_SCOPES.permissionPolicyRead],
      audiences: ['kilo-api'],
      orgHint: orgId,
      stepUp: { acr: UTS_ACR_AAL2, afterMs: Date.now() - 1_000 },
    };
    const shown = await handoff(withCookie(`${config.endpoints.issuer}${resumed}`), cli);
    if (shown.status !== 'interaction') throw new Error('expected the sign-in page');
    const html = await shown.response.text();
    expect(html).toContain('Sign in with a passkey');
    // The continuation is bound to the session token the new sign-in replaces.
    expect(html).not.toContain(CLI_ORG_SSO_CONTINUATION);
    expect(html).toContain(`data-return-to="${original.replaceAll('&', '&amp;')}"`);
  });

  it('denies a third-party client when no consent screen is wired, and runs no statement', async () => {
    const store = fakeSignIn();
    const result = await signInHandoff(store.deps, null)(withCookie(authorizeUrl), {
      ...pending(),
      client: {
        kind: 'third_party',
        clientId: 'https://client.example.com/metadata',
        name: 'Example',
        redirectKind: 'https',
      },
    });
    expect(result).toEqual({ status: 'denied' });
    expect(store.calls).toEqual([]);
  });

  it('hands a third-party client with a session to the consent screen, and one without to sign-in', async () => {
    const live = session(60);
    const thirdParty = {
      ...pending(),
      client: {
        kind: 'third_party' as const,
        clientId: 'https://client.example.com/metadata',
        name: 'Example',
        redirectKind: 'https' as const,
      },
    };
    const seen: string[] = [];
    const consent: ConsentStep = async (_request, next, signedIn) => {
      seen.push(`${next.client.clientId} ${signedIn.sessionId}`);
      return { status: 'denied' };
    };
    const withSession = fakeSignIn({ readSession: async () => live });
    expect(
      await signInHandoff(withSession.deps, consent)(withCookie(authorizeUrl), thirdParty)
    ).toEqual({ status: 'denied' });
    expect(seen).toEqual([`https://client.example.com/metadata ${live.sessionId}`]);
    const signedOut = await signInHandoff(fakeSignIn().deps, consent)(
      new Request(authorizeUrl),
      thirdParty
    );
    expect(signedOut.status).toBe('interaction');
    expect(seen).toHaveLength(1);
  });

  it('shows an OIDC prompt=create request the create page over a live session, then hands the new sign-in to consent', async () => {
    const freshAfterMs = Date.now() - 1_000;
    let live: BrowserSession = { ...session(0), authTime: new Date(freshAfterMs - 60_000) };
    const consented: string[] = [];
    const consent: ConsentStep = async (_request, _next, signedIn) => {
      consented.push(signedIn.sessionId);
      return { status: 'denied' };
    };
    const handoff = signInHandoff(fakeSignIn({ readSession: async () => live }).deps, consent);
    const oidcPending = (promptCreate: boolean): PendingAuthorization => ({
      ...pending(),
      client: {
        kind: 'third_party',
        clientId: 'https://client.example.com/metadata',
        name: 'Example',
        redirectKind: 'https',
      },
      redirectUri: 'https://client.example.com/callback',
      oidc: {
        promptNone: false,
        ...(promptCreate ? { promptCreate: true as const } : {}),
        nonce: null,
        freshAfterMs,
      },
    });
    const createUrl = `${authorizeUrl}?scope=openid&prompt=create`;

    const created = await handoff(withCookie(createUrl), oidcPending(true));
    if (created.status !== 'interaction') throw new Error('expected the create page');
    const html = (await created.response.text()).replaceAll('&amp;', '&');
    expect(html).toContain('<h1 id="page-title">Create your Kilo account</h1>');
    // The sign-in returns to the same request, so it reaches the hand-off as prompt=create again.
    expect(html).toContain('data-return-to="/authorize?scope=openid&prompt=create"');
    expect(consented).toEqual([]);

    const login = await handoff(
      withCookie(`${authorizeUrl}?scope=openid&prompt=login`),
      oidcPending(false)
    );
    if (login.status !== 'interaction') throw new Error('expected the sign-in page');
    const loginHtml = await login.response.text();
    expect(loginHtml).toContain('<h1 id="page-title">Sign in or create an account</h1>');
    expect(loginHtml).not.toContain('Create your Kilo account');

    live = { ...session(0), authTime: new Date(freshAfterMs + 1) };
    expect(await handoff(withCookie(createUrl), oidcPending(true))).toEqual({ status: 'denied' });
    expect(consented).toEqual([live.sessionId]);
  });

  it("never lets another account's session answer for the user an id_token_hint names", async () => {
    const receivedAtMs = Date.now() - 1_000;
    let live: BrowserSession = { ...session(5), accountId: 'oauth/other-user' };
    const consented: string[] = [];
    const consent: ConsentStep = async (_request, _next, signedIn) => {
      consented.push(signedIn.accountId);
      return { status: 'denied' };
    };
    const handoff = signInHandoff(fakeSignIn({ readSession: async () => live }).deps, consent);
    const hinted = (promptNone: boolean): PendingAuthorization => ({
      ...pending(),
      client: {
        kind: 'third_party',
        clientId: 'https://client.example.com/metadata',
        name: 'Example',
        redirectKind: 'https',
      },
      redirectUri: 'https://client.example.com/callback',
      oidc: {
        promptNone,
        nonce: null,
        hintedUser: { subject: 'oauth/runtime-user', receivedAtMs },
      },
    });
    const request = () => withCookie(`${authorizeUrl}?scope=openid`);

    expect(await handoff(request(), hinted(true))).toEqual({
      status: 'refused',
      error: 'login_required',
    });
    const shown = await handoff(request(), hinted(false));
    if (shown.status !== 'interaction') throw new Error('expected the sign-in page');
    expect(await shown.response.text()).toContain('Sign in or create an account');
    // Signing in on that page as yet another account ends the request instead of asking forever.
    live = { ...live, authTime: new Date(receivedAtMs + 1) };
    expect(await handoff(request(), hinted(false))).toEqual({
      status: 'refused',
      error: 'access_denied',
    });
    expect(consented).toEqual([]);

    live = { ...live, accountId: 'oauth/runtime-user' };
    expect(await handoff(request(), hinted(false))).toEqual({ status: 'denied' });
    live = { ...live, authTime: new Date(receivedAtMs - 60_000) };
    expect(await handoff(request(), hinted(true))).toEqual({ status: 'denied' });
    expect(consented).toEqual(['oauth/runtime-user', 'oauth/runtime-user']);
  });

  it('answers 503 with Retry-After when the session read fails and a retry can succeed', async () => {
    const store = fakeSignIn({
      readSession: async () => {
        throw storeFailure('retryable');
      },
    });
    const result = await signInHandoff(store.deps, null)(withCookie(authorizeUrl), pending());
    if (result.status !== 'interaction') throw new Error('expected the error page');
    expect(result.response.status).toBe(503);
    expect(result.response.headers.get('Retry-After')).toBe('2');
  });
});

describe('passkey ceremonies', () => {
  it('refuse a request from another origin, without an origin, or not in JSON', async () => {
    const store = fakeSignIn();
    const body = { ceremony: 'sign_in' };
    for (const request of [
      pageJson('/signin/passkey/options', body, { origin: 'https://evil.example' }),
      pageJson('/signin/passkey/options', body, { origin: 'https://other.kiloapps.io' }),
      pageJson('/signin/passkey/options', body, { origin: null }),
    ]) {
      expect((await handlePasskeyOptions(request, store.deps)).status).toBe(403);
    }
    const form = pageJson('/signin/passkey/options', body, { contentType: 'text/plain' });
    expect((await handlePasskeyOptions(form, store.deps)).status).toBe(415);
    const crossSite = new Request(`${config.endpoints.issuer}/signin/passkey/options`, {
      method: 'POST',
      body: JSON.stringify(body),
      headers: {
        'Content-Type': 'application/json',
        Origin: ORIGIN,
        'Sec-Fetch-Site': 'same-site',
      },
    });
    expect((await handlePasskeyOptions(crossSite, store.deps)).status).toBe(403);
    expect(store.calls).toEqual([]);
  });

  it('give sign-in options with the configured relying party and user verification required', async () => {
    const store = fakeSignIn({
      createChallenge: async () => ({ outcome: 'created', registration: null, passkeys: [] }),
    });
    const response = await handlePasskeyOptions(
      pageJson('/signin/passkey/options', { ceremony: 'sign_in' }),
      store.deps
    );
    expect(response.status).toBe(200);
    const { options } = OptionsBodySchema.parse(await response.json());
    expect(options).toMatchObject({
      rpId: 'localhost',
      userVerification: 'required',
      allowCredentials: [],
    });
    const [call] = store.calls;
    expect(call.method).toBe('createChallenge');
    expect(call.input[0]).toMatchObject({
      ceremony: 'sign_in',
      rpId: 'localhost',
      sessionTokenHash: null,
    });
  });

  it('takes the autofill flag only on the sign-in ceremony, counting it in the autofill window', async () => {
    const store = fakeSignIn({
      createChallenge: async () => ({ outcome: 'created', registration: null, passkeys: [] }),
    });
    const response = await handlePasskeyOptions(
      pageJson('/signin/passkey/options', { ceremony: 'sign_in', autofill: true }),
      store.deps
    );
    expect(response.status).toBe(200);
    expect(store.calls).toHaveLength(1);
    const registration = await handlePasskeyOptions(
      pageJson(
        '/signin/passkey/options',
        { ceremony: 'registration', autofill: true },
        { cookie: COOKIE }
      ),
      store.deps
    );
    expect(registration.status).toBe(400);
    expect(await errorOf(registration)).toBe('invalid_request');
    expect(store.calls).toHaveLength(1);
  });

  it('give registration options for the session with a resident key and the passkeys to exclude', async () => {
    const handle = crypto.getRandomValues(new Uint8Array(32));
    const existing = crypto.getRandomValues(new Uint8Array(32));
    const store = fakeSignIn({
      createChallenge: async () => ({
        outcome: 'created',
        registration: { accountEmail: 'user@example.com', userHandle: handle },
        passkeys: [{ credentialId: existing, transports: ['internal'], backupEligible: true }],
      }),
    });
    expect(
      (
        await handlePasskeyOptions(
          pageJson('/signin/passkey/options', { ceremony: 'registration' }),
          store.deps
        )
      ).status
    ).toBe(401);
    const response = await handlePasskeyOptions(
      pageJson('/signin/passkey/options', { ceremony: 'registration' }, { cookie: COOKIE }),
      store.deps
    );
    const { options } = OptionsBodySchema.parse(await response.json());
    expect(options).toMatchObject({
      rp: { id: 'localhost' },
      user: { name: 'user@example.com', id: Buffer.from(handle).toString('base64url') },
      attestation: 'none',
      authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
      excludeCredentials: [
        { id: Buffer.from(existing).toString('base64url'), transports: ['internal'] },
      ],
    });
  });

  it('map refused challenges to their answers', async () => {
    const store = fakeSignIn({ createChallenge: async () => ({ outcome: 'limit_reached' }) });
    const response = await handlePasskeyOptions(
      pageJson('/signin/passkey/options', { ceremony: 'registration' }, { cookie: COOKIE }),
      store.deps
    );
    expect(response.status).toBe(409);
    expect(await errorOf(response)).toBe('limit_reached');
  });

  it('names the session state of a step-up for an account without a passkey', async () => {
    const store = fakeSignIn({
      createChallenge: async () => ({
        outcome: 'no_passkey',
        recent: false,
        sso: true,
        email: 'Person@Corp.Example',
      }),
    });
    const response = await handlePasskeyOptions(
      pageJson('/signin/passkey/options', { ceremony: 'step_up' }, { cookie: COOKIE }),
      store.deps
    );
    // These deps have no SSO route, so the recovery can only sign in again; the address the
    // store named never reaches the answer.
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: 'no_passkey', recent: false, sso: false });
  });

  it("reads the SSO authority only for the device page's stale SSO step-up", async () => {
    const asked: string[] = [];
    const methods = ssoMethods(async domain => {
      asked.push(domain);
      return true;
    });
    /** A step-up options request; the device marker is a header, never a body field. */
    const stepUp = (body: unknown, device = false) =>
      new Request(`${config.endpoints.issuer}/signin/passkey/options`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: ORIGIN,
          Cookie: `__Host-uts_session=${COOKIE}`,
          ...(device ? { 'X-UTS-Step-Up-Context': 'device' } : {}),
        },
        body: JSON.stringify(body),
      });
    const decide = async (created: ChallengeResult, device = true) => {
      const store = fakeSignIn({ createChallenge: async () => created });
      const response = await handlePasskeyOptions(stepUp({ ceremony: 'step_up' }, device), {
        ...store.deps,
        methods,
      });
      return await response.json();
    };
    const stale = {
      outcome: 'no_passkey',
      recent: false,
      sso: true,
      email: 'Person@Corp.Example',
    } as const;
    expect(await decide(stale)).toEqual({ error: 'no_passkey', recent: false, sso: true });
    // The consent and passkey step-up pages ignore `sso`, so their step-up never reads, and the
    // other session states cannot start SSO either.
    expect(await decide(stale, false)).toEqual({
      error: 'no_passkey',
      recent: false,
      sso: false,
    });
    for (const created of [
      { outcome: 'no_passkey', recent: true, sso: true, email: 'Person@Corp.Example' },
      { outcome: 'no_passkey', recent: false, sso: false, email: 'Person@Corp.Example' },
      { outcome: 'no_passkey', recent: false, sso: true, email: null },
    ] as const) {
      expect(await decide(created)).toMatchObject({ error: 'no_passkey', sso: false });
    }
    // A body naming the marker would be refused by an older Worker's strict schema, so the page
    // never sends one: the header alone marks the device step-up.
    const marked = await handlePasskeyOptions(stepUp({ ceremony: 'step_up', device: true }), {
      ...fakeSignIn().deps,
      methods,
    });
    expect(marked.status).toBe(400);
    expect(asked).toEqual(['corp.example']);
  });

  it('refuse an assertion whose signature does not verify, and record the refusal', async () => {
    const challenge = randomCredential();
    const clientData = Buffer.from(
      JSON.stringify({ type: 'webauthn.get', challenge, origin: ORIGIN })
    ).toString('base64url');
    const userHandle = crypto.getRandomValues(new Uint8Array(32));
    const rawId = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64url');
    const store = fakeSignIn({
      readAssertion: async () => ({
        outcome: 'ok',
        passkeyId: crypto.randomUUID(),
        accountId: 'oauth/runtime-user',
        publicKey: new Uint8Array([1, 2, 3]),
        signCount: 0n,
        userHandle,
        transports: [],
        backupEligible: true,
      }),
      recordPasskeyFailure: async () => undefined,
    });
    const response = await handlePasskeyVerify(
      pageJson('/signin/passkey/verify', {
        ceremony: 'sign_in',
        response: {
          id: rawId,
          rawId,
          type: 'public-key',
          clientExtensionResults: {},
          response: {
            clientDataJSON: clientData,
            authenticatorData: Buffer.alloc(37).toString('base64url'),
            signature: Buffer.alloc(64).toString('base64url'),
            userHandle: Buffer.from(userHandle).toString('base64url'),
          },
        },
      }),
      store.deps
    );
    expect(response.status).toBe(400);
    expect(await errorOf(response)).toBe('passkey_refused');
    expect(store.calls.map(call => call.method)).toEqual(['readAssertion', 'recordPasskeyFailure']);
  });

  it('refuse a response without a valid challenge before any statement', async () => {
    const store = fakeSignIn();
    const response = await handlePasskeyVerify(
      pageJson('/signin/passkey/verify', {
        ceremony: 'sign_in',
        response: {
          id: 'AA',
          rawId: 'AA',
          type: 'public-key',
          clientExtensionResults: {},
          response: { clientDataJSON: 'AA', authenticatorData: 'AA', signature: 'AA' },
        },
      }),
      store.deps
    );
    expect(await errorOf(response)).toBe('unknown_challenge');
    expect(store.calls).toEqual([]);
  });
});

describe('device authorization', () => {
  const request = (fields: Record<string, string>) => formRequest('/device_authorization', fields);

  it('answers the RFC 8628 codes for the CLI with its canonical scopes', async () => {
    const store = fakeSignIn({
      createDeviceCode: async () => ({
        outcome: 'created',
        expiresAt: new Date(Date.now() + 600_000),
        interval: 5,
      }),
    });
    const response = await handleDeviceAuthorization(
      request({ client_id: 'kilo-cli', scope: 'kilo-chat:messages.read gateway:models.read' }),
      deviceDeps(store.deps)
    );
    expect(response.status).toBe(200);
    const body = DeviceAuthorizationResponseSchema.parse(await response.json());
    expect(body.user_code).toMatch(/^[BCDFGHJKLMNPQRSTVWXZ]{4}-[BCDFGHJKLMNPQRSTVWXZ]{4}$/);
    expect(body.verification_uri).toBe(`${config.endpoints.issuer}/device`);
    // The code rides in the fragment, which the browser never sends (RFC 8628 section 3.3.1).
    expect(body.verification_uri_complete).toBe(
      `${body.verification_uri}#user_code=${body.user_code}`
    );
    expect(body.interval).toBe(5);
    expect(body.expires_in).toBeGreaterThan(595);
    expect(store.calls[0].input[0]).toMatchObject({
      clientId: 'kilo-cli',
      scopes: ['gateway:models.read', 'kilo-chat:messages.read'],
    });
  });

  it('stores the organization a first-party client names for an organization scope', async () => {
    const store = fakeSignIn({
      createDeviceCode: async () => ({
        outcome: 'created',
        expiresAt: new Date(Date.now() + 600_000),
        interval: 5,
      }),
    });
    const org = '3f1a2b3c-4d5e-4f60-8a7b-9c0d1e2f3a4b';
    const response = await handleDeviceAuthorization(
      request({
        client_id: 'kilo-cli',
        scope: 'kilo-api:permission-policy.read',
        org,
      }),
      deviceDeps(store.deps)
    );
    expect(response.status).toBe(200);
    expect(store.calls[0].input[0]).toMatchObject({
      clientId: 'kilo-cli',
      scopes: ['kilo-api:permission-policy.read'],
      orgId: org,
    });
  });

  it('refuses a malformed organization before it stores a code', async () => {
    const store = fakeSignIn();
    const response = await handleDeviceAuthorization(
      request({
        client_id: 'kilo-cli',
        scope: 'kilo-api:permission-policy.read',
        org: 'not-an-organization',
      }),
      deviceDeps(store.deps)
    );
    expect(await errorOf(response)).toBe('invalid_request');
    expect(store.calls).toEqual([]);
  });

  it('refuses a personal-only scope bound to an organization', async () => {
    const store = fakeSignIn();
    const response = await handleDeviceAuthorization(
      request({
        client_id: 'kilo-cli',
        scope: 'kilo-api:cloud-agent.repositories.read',
        org: '3f1a2b3c-4d5e-4f60-8a7b-9c0d1e2f3a4b',
      }),
      deviceDeps(store.deps)
    );
    expect(await errorOf(response)).toBe('invalid_scope');
    expect(store.calls).toEqual([]);
  });

  it('refuses a client without the device grant, and a request without scopes', async () => {
    const store = fakeSignIn();
    expect(
      await errorOf(
        await handleDeviceAuthorization(
          request({ client_id: 'kilo-mobile', scope: 'gateway:models.read' }),
          deviceDeps(store.deps)
        )
      )
    ).toBe('unauthorized_client');
    expect(
      await errorOf(
        await handleDeviceAuthorization(request({ client_id: 'kilo-cli' }), deviceDeps(store.deps))
      )
    ).toBe('invalid_scope');
    expect(store.calls).toEqual([]);
  });

  it('stores more than eight registered personal scopes but refuses unknown, org and oversized sets', async () => {
    const store = fakeSignIn({
      createDeviceCode: async () => ({
        outcome: 'created',
        expiresAt: new Date(Date.now() + 600_000),
        interval: 5,
      }),
    });
    const scopes = personalCliScopes;
    expect(scopes.length).toBeGreaterThan(8);
    const deps = deviceDeps(store.deps);
    for (const refused of [
      'gateway:unknown.read',
      'kilo-api:permission-policy.read',
      KILO_MCP_CATALOG_INVOKE_SCOPE,
    ]) {
      const response = await handleDeviceAuthorization(
        request({ client_id: 'kilo-cli', scope: refused }),
        deps
      );
      expect(await errorOf(response)).toBe('invalid_scope');
    }
    expect(store.calls).toEqual([]);
    const response = await handleDeviceAuthorization(
      request({ client_id: 'kilo-cli', scope: scopes.join(' ') }),
      deps
    );
    expect(response.status).toBe(200);
    expect(store.calls).toHaveLength(1);
    expect(store.calls[0].input[0]).toMatchObject({ scopes });
  });

  it('stores exactly 48 device scopes and refuses an otherwise valid 49th scope', async () => {
    const store = fakeSignIn({
      createDeviceCode: async () => ({
        outcome: 'created',
        expiresAt: new Date(Date.now() + 600_000),
        interval: 5,
      }),
    });
    const base = deviceDeps(store.deps);
    const deps = { ...base, scopes: () => base.scopes('gateway:models.read') };
    const scopes = Array.from({ length: 49 }, (_, i) => `gateway:permission${i}`).sort();
    const send = (selected: readonly string[]) =>
      handleDeviceAuthorization(
        request({ client_id: 'kilo-cli', scope: selected.join(' ') }),
        deps
      );
    expect(await errorOf(await send(scopes))).toBe('invalid_scope');
    expect(store.calls).toEqual([]);
    const atLimit = scopes.slice(0, 48);
    expect((await send(atLimit)).status).toBe(200);
    expect(store.calls[0]?.input[0]).toMatchObject({ scopes: atLimit });
  });

  it('draws another user code when one is taken, and gives up after three', async () => {
    const store = fakeSignIn({ createDeviceCode: async () => ({ outcome: 'user_code_taken' }) });
    const response = await handleDeviceAuthorization(
      request({ client_id: 'kilo-cli', scope: 'gateway:models.read' }),
      deviceDeps(store.deps)
    );
    expect(response.status).toBe(503);
    expect(store.calls).toHaveLength(3);
    const hashes = new Set(
      store.calls.map(call =>
        Buffer.from(UserCodeInputSchema.parse(call.input[0]).userCodeHash).toString('hex')
      )
    );
    expect(hashes.size).toBe(3);
  });

  it('answers 503 for a store failure a retry can fix', async () => {
    const store = fakeSignIn({
      createDeviceCode: async () => {
        throw storeFailure('retryable');
      },
    });
    expect(
      (
        await handleDeviceAuthorization(
          request({ client_id: 'kilo-cli', scope: 'gateway:models.read' }),
          deviceDeps(store.deps)
        )
      ).status
    ).toBe(503);
  });

  it('answers 429 with Retry-After when the address holds too many pending codes', async () => {
    const store = fakeSignIn({ createDeviceCode: async () => ({ outcome: 'too_many_pending' }) });
    const response = await handleDeviceAuthorization(
      formRequest(
        '/device_authorization',
        { client_id: 'kilo-cli', scope: 'gateway:models.read' },
        { 'CF-Connecting-IP': '198.51.100.9' }
      ),
      deviceDeps(store.deps)
    );
    expect(response.status).toBe(429);
    expect(response.headers.get('Retry-After')).toBe('60');
    expect(await errorOf(response)).toBe('slow_down');
    expect(store.calls).toHaveLength(1);
  });
});

describe('device verification page', () => {
  const DEVICE_CODE_ID = '7c1e7f1e-6a4e-4d4e-9c1e-000000000001';
  const ORGANIZATION = '3f1a2b3c-4d5e-4f60-8a7b-9c0d1e2f3a4b';
  const pageUrl = (code?: string) =>
    `${config.endpoints.issuer}/device${code === undefined ? '' : `?user_code=${code}`}`;
  const pendingDevice = {
    outcome: 'pending',
    deviceCodeId: DEVICE_CODE_ID,
    accountId: 'oauth/runtime-user',
    accountEmail: 'issuer-account@example.test',
    clientId: 'kilo-cli',
    scopes: ['gateway:models.read'],
    createdAt: new Date('2026-11-26T10:00:00Z'),
    expiresAt: new Date('2026-11-26T10:10:00Z'),
    userAgent: '<script>alert(1)</script>',
    country: 'DE',
    city: 'Berlin',
    recent: true,
    sso: false,
    hasPasskey: true,
    hasFreshStepUp: false,
    sessionId: '9f0a1f5e-6f5e-4f5e-8f5e-000000000001',
  } satisfies DeviceCodeRead;

  /** The approval page of `read`, rendered with `methods`, for a typed or linked code. */
  const approvalHtml = async (
    read: DeviceCodeRead,
    methods: SignInMethods,
    source: 'typed' | 'link' = 'typed'
  ): Promise<string> => {
    const page = await handleDevicePage(
      pageForm(
        '/device',
        {
          user_code: 'BCDF-GHJK',
          ...(source === 'link' ? { linked_code: 'BCDF-GHJK' } : {}),
        },
        { cookie: COOKIE }
      ),
      { ...deviceDeps(fakeSignIn({ readDeviceCode: async () => read }).deps), methods }
    );
    return await page.text();
  };

  /** The stale SSO session that cannot approve. */
  const staleSso = { ...pendingDevice, recent: false, sso: true, hasPasskey: false };
  /** The live session the entry page finds before a code is entered. */
  const entrySession = (overrides: Partial<DeviceEntrySession> = {}): DeviceEntrySession => ({
    accountId: 'oauth/runtime-user',
    sessionId: '9f0a1f5e-6f5e-4f5e-8f5e-000000000001',
    accountEmail: 'issuer-account@example.test',
    recent: true,
    sso: false,
    approval: null,
    ...overrides,
  });
  /** The stale SSO session the entry page can start SSO for. */
  const staleEntry = (approval: { hasPasskey: boolean; hasFreshStepUp: boolean }) =>
    entrySession({ recent: false, sso: true, approval });
  const approvalPage = async (cookie: string, source: 'typed' | 'link' = 'typed') => {
    const store = fakeSignIn({ readDeviceCode: async () => pendingDevice });
    const page = await handleDevicePage(
      pageForm(
        '/device',
        {
          user_code: 'BCDF-GHJK',
          ...(source === 'link' ? { linked_code: 'BCDF-GHJK' } : {}),
        },
        { cookie }
      ),
      deviceDeps(store.deps)
    );
    const html = await page.text();
    return {
      html,
      approvalSession: /data-approval-session="([^"]+)"/.exec(html)?.[1],
      approvalBinding: /data-approval-binding="([^"]+)"/.exec(html)?.[1],
    };
  };
  const approvalPageHtml = async (cookie: string) => (await approvalPage(cookie)).html;
  const approvalSessionOf = async (cookie: string, source: 'typed' | 'link' = 'typed') => {
    const binding = (await approvalPage(cookie, source)).approvalSession;
    if (binding === undefined) throw new Error('expected an approval session');
    return binding;
  };
  const approvalBindingOf = async (cookie: string, source: 'typed' | 'link') => {
    const binding = (await approvalPage(cookie, source)).approvalBinding;
    if (binding === undefined) throw new Error('expected a page approval binding');
    return binding;
  };
  /** A decision POST from the approval page, carrying its session cookie and its page binding. */
  const decisionRequest = (cookie: string, body: Record<string, unknown>) =>
    new Request(`${config.endpoints.issuer}/device/decision`, {
      method: 'POST',
      body: JSON.stringify(body),
      headers: {
        'Content-Type': 'application/json',
        Origin: ORIGIN,
        Cookie: `__Host-uts_session=${cookie}`,
      },
    });
  const signOutFormOf = async (cookie: string): Promise<Record<string, string>> => {
    const binding = /name="approval_session" value="([^"]+)"/.exec(
      await approvalPageHtml(cookie)
    )?.[1];
    return binding === undefined ? {} : { approval_session: binding };
  };
  const EntryInputSchema = z.object({
    userCodeHash: z.instanceof(Uint8Array),
    sessionTokenHash: z.instanceof(Uint8Array),
    clientIp: z.string().nullable(),
    rpId: z.string(),
  });

  const CONTINUATION =
    /^__Host-uts_device_([0-9a-f]{32})=BCDFGHJK; Path=\/; Max-Age=600; Secure; HttpOnly; SameSite=Lax$/;
  const ended = (flow: string) =>
    `__Host-uts_device_${flow}=; Path=/; Max-Age=0; Secure; HttpOnly; SameSite=Lax`;
  const withCookies = (url: string, cookies: string) =>
    new Request(url, { headers: { Cookie: cookies } });
  const navigation = (url: string, site: string | null, cookies = '') => {
    const headers = new Headers();
    if (site !== null) headers.set('Sec-Fetch-Site', site);
    if (cookies !== '') headers.set('Cookie', cookies);
    return new Request(url, { headers });
  };
  /** A top-level navigation as a browser sends it: every Fetch Metadata header is present. */
  const pageNavigation = (url: string, site: string, cookies = '') =>
    new Request(url, {
      headers: {
        'Sec-Fetch-Site': site,
        'Sec-Fetch-Dest': 'document',
        'Sec-Fetch-Mode': 'navigate',
        ...(cookies === '' ? {} : { Cookie: cookies }),
      },
    });
  /** The continuation a query link's 303 starts: its page URL, cookie pair and id. */
  const followQueryLink = async (code: string) => {
    const redirect = await handleDevicePage(
      navigation(pageUrl(code), 'none'),
      deviceDeps(fakeSignIn().deps)
    );
    const setCookie = redirect.headers.get('Set-Cookie') ?? '';
    const flow = /^__Host-uts_device_([0-9a-f]{32})=/.exec(setCookie)?.[1] ?? '';
    return {
      location: redirect.headers.get('Location') ?? '',
      pair: setCookie.split(';')[0],
      flow,
    };
  };

  it('only reads a renewal marker on the device page', () => {
    const injected = '/authorize?client_id=kilo-mobile&uts_device_renew=YWJj';
    expect(readDeviceRenewal(injected)).toBeNull();
    expect(plainReturnPath(injected)).toBe(injected);
  });

  it('takes a query link code out of the URL with a 303 and a per-flow cookie, before any statement', async () => {
    for (const site of ['none', 'same-origin']) {
      for (const cookies of ['', `__Host-uts_session=${COOKIE}`]) {
        const store = fakeSignIn();
        const response = await handleDevicePage(
          navigation(pageUrl('bcdf ghjk'), site, cookies),
          deviceDeps(store.deps)
        );
        expect(response.status).toBe(303);
        // The next request, its return path and any `Referer` hold no code.
        const flow = CONTINUATION.exec(response.headers.get('Set-Cookie') ?? '')?.[1];
        expect(flow).toMatch(/^[0-9a-f]{32}$/);
        expect(response.headers.get('Location')).toBe(`${pageUrl()}?flow=${flow}`);
        expect(response.headers.get('Referrer-Policy')).toBe('no-referrer');
        expect(response.headers.get('Cache-Control')).toBe('no-store');
        expect(await response.text()).toBe('');
        expect(store.calls).toEqual([]);
      }
    }
  });

  it('gives a query link from another site, or with a malformed code, no code to fill', async () => {
    for (const [code, site] of [
      ['BCDF-GHJK', 'cross-site'],
      ['BCDF-GHJK', 'same-site'],
      ['BCDF-GHJK', null],
      ['AAAA-1111', 'none'],
    ] as const) {
      const store = fakeSignIn();
      const response = await handleDevicePage(
        navigation(pageUrl(code), site),
        deviceDeps(store.deps)
      );
      expect(response.status).toBe(303);
      expect(response.headers.get('Location')).toBe(pageUrl());
      expect(response.headers.get('Set-Cookie')).toBeNull();
      expect(store.calls).toEqual([]);
    }
  });

  it('hands a continuation code to the tab once: the page ends its cookie', async () => {
    const { location, pair, flow } = await followQueryLink('BCDF-GHJK');
    const store = fakeSignIn({ readDeviceEntrySession: async () => entrySession() });
    const response = await handleDevicePage(
      withCookies(location, `__Host-uts_session=${COOKIE}; ${pair}`),
      deviceDeps(store.deps)
    );
    const html = await response.text();
    expect(html).toContain('data-page="device-entry"');
    expect(html).toContain('<div id="device-code-handoff" data-code="BCDF-GHJK" hidden></div>');
    // The server fills nothing itself; the script fills the field from the tab's code.
    expect(html).toContain('name="user_code" value=""');
    expect(html).toContain('id="linked-code" name="linked_code" value=""');
    expect(response.headers.get('Set-Cookie')).toBe(ended(flow));
    expect(store.calls.map(call => call.method)).toEqual(['readDeviceEntrySession']);

    // Without its cookie (ended, repeated, malformed) the id hands nothing over.
    for (const cookies of [
      `__Host-uts_session=${COOKIE}`,
      `__Host-uts_session=${COOKIE}; __Host-uts_device_${flow}=AAAA1111`,
      `__Host-uts_session=${COOKIE}; ${pair}; __Host-uts_device_${flow}=BCDFGHJL`,
    ]) {
      const other = fakeSignIn({ readDeviceEntrySession: async () => entrySession() });
      const empty = await (
        await handleDevicePage(withCookies(location, cookies), deviceDeps(other.deps))
      ).text();
      expect(empty).not.toContain('device-code-handoff');
    }
    // An id of another shape names no cookie, and the response ends none.
    const malformed = await handleDevicePage(
      withCookies(`${pageUrl()}?flow=XYZ`, `__Host-uts_session=${COOKIE}; ${pair}`),
      deviceDeps(fakeSignIn({ readDeviceEntrySession: async () => entrySession() }).deps)
    );
    expect(await malformed.text()).not.toContain('device-code-handoff');
    expect(malformed.headers.get('Set-Cookie')).toBeNull();
  });

  it('keeps two continuations apart: each page hands over and ends only its own', async () => {
    const first = await followQueryLink('BCDF-GHJK');
    const second = await followQueryLink('ZXWV-TSRQ');
    expect(first.flow).not.toBe(second.flow);
    const both = `__Host-uts_session=${COOKIE}; ${first.pair}; ${second.pair}`;
    for (const [flow, location, code] of [
      [first.flow, first.location, 'BCDF-GHJK'],
      [second.flow, second.location, 'ZXWV-TSRQ'],
    ]) {
      const store = fakeSignIn({ readDeviceEntrySession: async () => entrySession() });
      const response = await handleDevicePage(withCookies(location, both), deviceDeps(store.deps));
      expect(await response.text()).toContain(`data-code="${code}"`);
      expect(response.headers.get('Set-Cookie')).toBe(ended(flow));
    }
  });

  it('shows the sign-in page without a session, and hands the continuation code to the tab', async () => {
    const { location, pair, flow } = await followQueryLink('BCDF-GHJK');
    const store = fakeSignIn();
    const response = await handleDevicePage(withCookies(location, pair), deviceDeps(store.deps));
    const html = await response.text();
    expect(html).toContain('Sign in with a passkey');
    expect(html).toContain('<div id="device-code-handoff" data-code="BCDF-GHJK" hidden></div>');
    expect(response.headers.get('Set-Cookie')).toBe(ended(flow));
    expect(store.calls).toEqual([]);

    // A store failure keeps the continuation for the retry.
    const failing = fakeSignIn({
      readDeviceEntrySession: async () => {
        throw storeFailure('retryable');
      },
    });
    const unavailable = await handleDevicePage(
      withCookies(location, `__Host-uts_session=${COOKIE}; ${pair}`),
      deviceDeps(failing.deps)
    );
    expect(unavailable.status).toBe(503);
    expect(unavailable.headers.get('Set-Cookie')).toBeNull();
    // Its Back link returns to the same continuation, which still hands the code over.
    const back = /<a href="([^"]+)" class="back-link">Back<\/a>/.exec(
      await unavailable.text()
    )?.[1];
    expect(back).toBe(`/device?flow=${flow}`);
    const retried = await handleDevicePage(
      withCookies(new URL(back ?? '', location).href, `__Host-uts_session=${COOKIE}; ${pair}`),
      deviceDeps(fakeSignIn({ readDeviceEntrySession: async () => entrySession() }).deps)
    );
    expect(await retried.text()).toContain('data-code="BCDF-GHJK"');
  });

  it('starts the domain SSO from the entry page for a stale SSO session with no passkey', async () => {
    const asked: string[] = [];
    const starts: StartFlowInput[] = [];
    const store = fakeSignIn({
      readDeviceEntrySession: async () => staleEntry({ hasPasskey: false, hasFreshStepUp: false }),
    });
    const response = await handleDevicePage(
      pageNavigation(pageUrl(), 'none', `__Host-uts_session=${COOKIE}`),
      {
        ...deviceDeps(store.deps),
        methods: ssoStartMethods(
          async domain => {
            asked.push(domain);
            return true;
          },
          async input => {
            starts.push(input);
            return { outcome: 'started', workosConnectionId: 'conn_1' };
          }
        ),
      }
    );
    expect(response.status).toBe(200);
    const html = await response.text();
    expect(html).toContain('data-page="continue"');
    const workosUrl = /<meta http-equiv="refresh" content="0;url=([^"]+)">/.exec(html)?.[1];
    const workos = new URL(workosUrl?.replaceAll('&amp;', '&') ?? 'about:blank');
    expect(workos.searchParams.get('connection')).toBe('conn_1');
    expect(asked).toEqual(['example.test']);
    expect(starts[0]).toMatchObject({ provider: 'workos' });
    // The renewal binding is stored only in the flow's return path; no page carries it.
    expect(starts[0]?.returnTo).toContain('uts_device_renew=');
    expect(html).not.toContain('uts_device_renew');
    expect(html).toContain('id="device-code-clear"');
    // One store read, before the page decided anything.
    expect(store.calls.map(call => call.method)).toEqual(['readDeviceEntrySession']);
  });

  it('does not start SSO without the Fetch Metadata of a top-level navigation', async () => {
    const asked: string[] = [];
    const store = fakeSignIn({
      readDeviceEntrySession: async () => staleEntry({ hasPasskey: false, hasFreshStepUp: false }),
    });
    for (const request of [
      // A browser that omits Fetch Metadata still sends the Lax cookie cross-site: fail closed.
      withCookies(pageUrl(), `__Host-uts_session=${COOKIE}`),
      new Request(pageUrl(), {
        headers: {
          Cookie: `__Host-uts_session=${COOKIE}`,
          'Sec-Fetch-Site': 'none',
          'Sec-Fetch-Mode': 'navigate',
        },
      }),
      new Request(pageUrl(), {
        headers: {
          Cookie: `__Host-uts_session=${COOKIE}`,
          'Sec-Fetch-Site': 'none',
          'Sec-Fetch-Dest': 'document',
        },
      }),
    ]) {
      const html = await (
        await handleDevicePage(request, {
          ...deviceDeps(store.deps),
          methods: ssoStartMethods(async domain => {
            asked.push(domain);
            return true;
          }),
        })
      ).text();
      expect(html).toContain('data-page="device-entry"');
    }
    expect(asked).toEqual([]);
  });

  it('keeps the tab’s continuation when the SSO start fails', async () => {
    const { location, pair, flow } = await followQueryLink('BCDF-GHJK');
    const store = fakeSignIn({
      readDeviceEntrySession: async () => staleEntry({ hasPasskey: false, hasFreshStepUp: false }),
    });
    const methods = ssoStartMethods(
      async () => true,
      async () => {
        throw storeFailure('retryable');
      }
    );
    const response = await handleDevicePage(
      pageNavigation(location, 'none', `__Host-uts_session=${COOKIE}; ${pair}`),
      { ...deviceDeps(store.deps), methods }
    );
    expect(response.status).toBe(503);
    // The continuation stays: its cookie and its `?flow=` back link survive the failure.
    expect(response.headers.get('Set-Cookie')).toBeNull();
    const html = await response.text();
    const href = /<a href="([^"]+)" class="back-link">Back<\/a>/.exec(html)?.[1];
    const back = new URL(href ?? '', config.endpoints.issuer);
    expect(back.pathname + back.search).toBe(new URL(location).pathname + new URL(location).search);
    expect(html).not.toContain(ended(flow));
    // The way back still hands the code over, so the retry needs no second link.
    const retried = await handleDevicePage(
      pageNavigation(back.href, 'none', `__Host-uts_session=${COOKIE}; ${pair}`),
      deviceDeps(fakeSignIn({ readDeviceEntrySession: async () => entrySession() }).deps)
    );
    expect(await retried.text()).toContain('<div id="device-code-handoff" data-code="BCDF-GHJK"');
  });

  it('keeps the code field for a cross-site subresource request', async () => {
    const asked: string[] = [];
    const store = fakeSignIn({
      readDeviceEntrySession: async () => staleEntry({ hasPasskey: false, hasFreshStepUp: false }),
    });
    const html = await (
      await handleDevicePage(
        pageNavigation(pageUrl(), 'cross-site', `__Host-uts_session=${COOKIE}`),
        {
          ...deviceDeps(store.deps),
          methods: ssoStartMethods(async domain => {
            asked.push(domain);
            return true;
          }),
        }
      )
    ).text();
    expect(html).toContain('data-page="device-entry"');
    expect(asked).toEqual([]);
  });

  it('keeps the code field when the session can approve, is not SSO, or SSO is off', async () => {
    const asked: string[] = [];
    const available = async (domain: string) => {
      asked.push(domain);
      return true;
    };
    const cases: [string, DeviceEntrySession, boolean][] = [
      ['a recent sign-in after the SSO callback', entrySession({ recent: true, sso: true }), true],
      ['a passkey of its own', staleEntry({ hasPasskey: true, hasFreshStepUp: false }), true],
      ['a fresh step-up', staleEntry({ hasPasskey: false, hasFreshStepUp: true }), true],
      ['a non-SSO session', entrySession({ recent: false, sso: false }), true],
      ['an SSO-off deployment', staleEntry({ hasPasskey: false, hasFreshStepUp: false }), false],
    ];
    for (const [label, session, ssoConfigured] of cases) {
      const store = fakeSignIn({ readDeviceEntrySession: async () => session });
      const methods = ssoConfigured ? ssoStartMethods(available) : store.deps.methods;
      const html = await (
        await handleDevicePage(pageNavigation(pageUrl(), 'none', `__Host-uts_session=${COOKIE}`), {
          ...deviceDeps(store.deps),
          methods,
        })
      ).text();
      expect(html, label).toContain('data-page="device-entry"');
    }
    expect(asked).toEqual([]);
  });

  it('keeps the code field when the domain cannot start SSO, or the read fails', async () => {
    for (const ssoStartAvailable of [
      async () => false,
      async (): Promise<boolean> => {
        throw new Error('unavailable');
      },
    ]) {
      const store = fakeSignIn({
        readDeviceEntrySession: async () =>
          staleEntry({ hasPasskey: false, hasFreshStepUp: false }),
      });
      const html = await (
        await handleDevicePage(pageNavigation(pageUrl(), 'none', `__Host-uts_session=${COOKIE}`), {
          ...deviceDeps(store.deps),
          methods: ssoStartMethods(ssoStartAvailable),
        })
      ).text();
      expect(html).toContain('data-page="device-entry"');
    }
  });

  it('starts SSO from the entry page keeping the tab’s continuation as the return', async () => {
    const { location, pair, flow } = await followQueryLink('BCDF-GHJK');
    const starts: StartFlowInput[] = [];
    const store = fakeSignIn({
      readDeviceEntrySession: async () => staleEntry({ hasPasskey: false, hasFreshStepUp: false }),
    });
    const response = await handleDevicePage(
      pageNavigation(location, 'none', `__Host-uts_session=${COOKIE}; ${pair}`),
      {
        ...deviceDeps(store.deps),
        methods: ssoStartMethods(
          async () => true,
          async input => {
            starts.push(input);
            return { outcome: 'started', workosConnectionId: 'conn_1' };
          }
        ),
      }
    );
    expect(await response.text()).toContain('data-page="continue"');
    // The continuation is not ended: the SSO return path names its flow (never the code), so
    // the entry page hands the code over again after the fresh sign-in.
    expect(response.headers.get('Set-Cookie') ?? '').not.toContain(ended(flow));
    expect(starts[0]?.returnTo).toContain(`flow=${flow}`);
    expect(starts[0]?.returnTo).not.toContain('BCDFGHJK');
  });

  it('sends a stale non-SSO session with no passkey to sign in before any code entry', async () => {
    const store = fakeSignIn({
      readDeviceEntrySession: async () =>
        entrySession({
          recent: false,
          sso: false,
          approval: { hasPasskey: false, hasFreshStepUp: false },
        }),
    });
    const html = await (
      await handleDevicePage(
        pageNavigation(pageUrl(), 'none', `__Host-uts_session=${COOKIE}`),
        deviceDeps(store.deps)
      )
    ).text();
    expect(html).toContain('data-page="sign-in"');
    expect(html).toContain('Sign in again, then enter the code from your device.');
    expect(html).not.toContain('data-page="device-entry"');
  });

  it('drops a handed-over link code a no-passkey fresh session cannot approve', async () => {
    const { location, pair } = await followQueryLink('BCDF-GHJK');
    const store = fakeSignIn({
      readDeviceEntrySession: async () =>
        entrySession({
          recent: true,
          sso: false,
          approval: { hasPasskey: false, hasFreshStepUp: false },
        }),
    });
    const html = await (
      await handleDevicePage(
        withCookies(location, `__Host-uts_session=${COOKIE}; ${pair}`),
        deviceDeps(store.deps)
      )
    ).text();
    expect(html).toContain('data-page="device-retry"');
    expect(html).toContain('Type the code shown on your device instead.');
    expect(html).not.toContain('device-code-handoff');
    expect(html).not.toContain('data-code="BCDF-GHJK"');
    expect(html).toContain('name="user_code" value=""');
  });

  it('keeps a typed code typed across the stale-SSO detour and lands on its review', async () => {
    const starts: StartFlowInput[] = [];
    const methods = ssoStartMethods(
      async () => true,
      async input => {
        starts.push(input);
        return { outcome: 'started', workosConnectionId: 'conn_1' };
      }
    );
    // The user types the code on a stale SSO session with no passkey: the look-up routes to SSO.
    const lookupStore = fakeSignIn({ readDeviceCode: async () => staleSso });
    const posted = await handleDevicePage(
      pageForm('/device', { user_code: 'BCDF-GHJK' }, { cookie: COOKIE }),
      { ...deviceDeps(lookupStore.deps), methods }
    );
    expect(posted.status).toBe(200);
    const cookieHeader = posted.headers.get('Set-Cookie') ?? '';
    expect(cookieHeader).toContain('typed:');
    expect(cookieHeader).not.toContain('typed:BCDFGHJK');
    const flow = /flow=([0-9a-f]{32})/.exec(starts.at(-1)?.returnTo ?? '')?.[1];
    expect(flow).toBeDefined();
    const pair =
      /__Host-uts_device_[0-9a-f]{32}=typed:[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/.exec(
        cookieHeader
      )?.[0] ?? '';
    expect(pair).not.toBe('');

    // The SSO callback returns to the continuation with a fresh session and no passkey: the
    // typed code renders its review directly, source intact, Approve enabled.
    const returning = fakeSignIn({
      readDeviceEntrySession: async () =>
        entrySession({
          recent: true,
          sso: true,
          approval: { hasPasskey: false, hasFreshStepUp: false },
        }),
      readDeviceCode: async () => ({
        ...pendingDevice,
        recent: true,
        sso: true,
        hasPasskey: false,
      }),
    });
    const response = await handleDevicePage(
      withCookies(`${pageUrl()}?flow=${flow}`, `__Host-uts_session=${COOKIE}; ${pair}`),
      deviceDeps(returning.deps)
    );
    const html = await response.text();
    expect(html).toContain('data-page="device-approval"');
    expect(html).toContain('data-code-source="typed"');
    expect(html).toContain('<button type="button" id="device-approve">Approve</button>');
    expect(html).toContain(
      'id="device-no-passkey-notice" role="alert" data-account-email="issuer-account@example.test" hidden'
    );
    expect(response.headers.get('Set-Cookie') ?? '').toContain('Max-Age=0');
  });

  it('keeps a typed code typed across the organization SSO detour, and never via a forged binding', async () => {
    const orgRead = {
      ...pendingDevice,
      organization: {
        id: ORGANIZATION,
        name: 'Acme',
        member: true,
        roleDenied: false,
        ssoRequired: true,
        eligible: false,
        canStartSso: true,
      },
    } satisfies DeviceCodeRead;
    const shown = await approvalHtml(
      orgRead,
      ssoMethods(async () => true)
    );
    expect(shown).not.toContain('name="code_source"');
    const field = (name: string) =>
      new RegExp(`name="${name}" value="([^"]*)"`).exec(shown)?.[1] ?? '';
    const approvalSessionValue = field('approval_session');
    const approvalBinding = field('approval_binding');
    expect(approvalBinding).not.toBe('');

    const starts: StartFlowInput[] = [];
    const methods = ssoStartMethods(
      async () => true,
      async input => {
        starts.push(input);
        return { outcome: 'started', workosConnectionId: 'conn_1' };
      }
    );
    const postOrgSso = (binding: string) =>
      handleDevicePage(
        pageForm(
          '/device',
          {
            user_code: 'BCDF-GHJK',
            sso_org: '1',
            approval_session: approvalSessionValue,
            approval_binding: binding,
          },
          { cookie: COOKIE }
        ),
        {
          ...deviceDeps(fakeSignIn({ readDeviceCode: async () => orgRead }).deps),
          methods,
        }
      );
    const started = await postOrgSso(approvalBinding);
    expect(started.status).toBe(200);
    const cookieHeader = started.headers.get('Set-Cookie') ?? '';
    expect(cookieHeader).toContain('typed:');
    expect(cookieHeader).not.toContain('typed:BCDFGHJK');
    const flow = /flow=([0-9a-f]{32})/.exec(starts.map(start => start.returnTo).join(' '))?.[1];
    expect(flow).toBeDefined();
    const pair =
      /__Host-uts_device_[0-9a-f]{32}=typed:[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/.exec(
        cookieHeader
      )?.[0] ?? '';

    // A forged binding proves nothing: the same form falls back to the stricter link source.
    const forged = await postOrgSso('b'.repeat(43));
    const forgedCookie = forged.headers.get('Set-Cookie') ?? '';
    expect(forgedCookie).toContain('=BCDFGHJK;');
    expect(forgedCookie).not.toContain('typed:');

    const returning = fakeSignIn({
      readDeviceEntrySession: async () =>
        entrySession({
          recent: true,
          sso: false,
          approval: { hasPasskey: false, hasFreshStepUp: false },
        }),
      readDeviceCode: async () => ({ ...pendingDevice, hasPasskey: false }),
    });
    const html = await (
      await handleDevicePage(
        withCookies(`${pageUrl()}?flow=${flow}`, `__Host-uts_session=${COOKIE}; ${pair}`),
        deviceDeps(returning.deps)
      )
    ).text();
    expect(html).toContain('data-page="device-approval"');
    expect(html).toContain('data-code-source="typed"');
    expect(html).toContain('<button type="button" id="device-approve">Approve</button>');
  });

  it('downgrades a sealed typed continuation after an account switch or a row change', async () => {
    const starts: StartFlowInput[] = [];
    const methods = ssoStartMethods(
      async () => true,
      async input => {
        starts.push(input);
        return { outcome: 'started', workosConnectionId: 'conn_1' };
      }
    );
    // Mint the sealed typed continuation as the stale-SSO detour test does.
    const lookupStore = fakeSignIn({ readDeviceCode: async () => staleSso });
    const posted = await handleDevicePage(
      pageForm('/device', { user_code: 'BCDF-GHJK' }, { cookie: COOKIE }),
      { ...deviceDeps(lookupStore.deps), methods }
    );
    const cookieHeader = posted.headers.get('Set-Cookie') ?? '';
    const flow = /flow=([0-9a-f]{32})/.exec(starts.at(-1)?.returnTo ?? '')?.[1];
    const pair =
      /__Host-uts_device_[0-9a-f]{32}=typed:[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/.exec(
        cookieHeader
      )?.[0] ?? '';
    expect(flow).toBeDefined();
    expect(pair).not.toBe('');

    // Another account's session returns with the same cookie: the sealed binding names the
    // first account, so the code renders as a link code, never as typed.
    const switched = fakeSignIn({
      readDeviceEntrySession: async () =>
        entrySession({
          accountId: 'oauth/other-account',
          recent: true,
          sso: true,
          approval: { hasPasskey: true, hasFreshStepUp: false },
        }),
      readDeviceCode: async () => ({
        ...pendingDevice,
        accountId: 'oauth/other-account',
        recent: true,
        sso: true,
        hasPasskey: true,
      }),
    });
    const switchedHtml = await (
      await handleDevicePage(
        withCookies(`${pageUrl()}?flow=${flow}`, `__Host-uts_session=${COOKIE}; ${pair}`),
        deviceDeps(switched.deps)
      )
    ).text();
    expect(switchedHtml).toContain('data-page="device-entry"');
    expect(switchedHtml).toContain('data-code="BCDF-GHJK"');
    expect(switchedHtml).not.toContain('data-code-source="typed"');

    // The same account with a newer pending row reusing the code downgrades the same way.
    const rerowed = fakeSignIn({
      readDeviceEntrySession: async () =>
        entrySession({
          recent: true,
          sso: true,
          approval: { hasPasskey: true, hasFreshStepUp: false },
        }),
      readDeviceCode: async () => ({
        ...pendingDevice,
        deviceCodeId: '7c1e7f1e-6a4e-4d4e-9c1e-000000000099',
        recent: true,
        sso: true,
        hasPasskey: true,
      }),
    });
    const rerowedHtml = await (
      await handleDevicePage(
        withCookies(`${pageUrl()}?flow=${flow}`, `__Host-uts_session=${COOKIE}; ${pair}`),
        deviceDeps(rerowed.deps)
      )
    ).text();
    expect(rerowedHtml).toContain('data-page="device-approval"');
    expect(rerowedHtml).toContain('data-code-source="link"');
    expect(rerowedHtml).not.toContain('data-code-source="typed"');

    // A retryable failure on the honored typed return keeps the cookie and the `?flow=` way back.
    const failing = fakeSignIn({
      readDeviceEntrySession: async () =>
        entrySession({
          recent: true,
          sso: true,
          approval: { hasPasskey: false, hasFreshStepUp: false },
        }),
      readDeviceCode: async () => {
        throw storeFailure('retryable');
      },
    });
    const retry = await handleDevicePage(
      withCookies(`${pageUrl()}?flow=${flow}`, `__Host-uts_session=${COOKIE}; ${pair}`),
      deviceDeps(failing.deps)
    );
    expect(retry.status).toBe(503);
    expect(await retry.text()).toContain(
      `<a href="/device?flow=${flow}" class="back-link">Back</a>`
    );
    expect(retry.headers.get('Set-Cookie') ?? '').not.toContain('Max-Age=0');
  });

  it('looks a posted code up with one statement and shows what asks and from where, escaped', async () => {
    const store = fakeSignIn({ readDeviceCode: async () => pendingDevice });
    const response = await handleDevicePage(
      pageForm(
        '/device',
        { user_code: 'bcdf ghjk', linked_code: 'BCDF-GHJK' },
        { cookie: COOKIE, clientIp: '198.51.100.7' }
      ),
      deviceDeps(store.deps)
    );
    const html = await response.text();
    expect(html).toContain('BCDF-GHJK');
    expect(html).toContain('data-code-source="link"');
    expect(html).toContain('approving asks for your passkey');
    // A user without a passkey goes to the empty entry page: a typed code passes on the sign-in.
    expect(html).toContain('No passkey? <a id="type-code" href="/device">Type the code');
    expect(html).toContain('Kilo CLI');
    expect(html).toContain('Signed in as <strong>issuer-account@example.test</strong>');
    expect(html).toContain(
      '<form method="post" action="/device/sign-out" id="device-sign-out-form">'
    );
    expect(html).toContain('<button type="submit" id="device-sign-out">Not you? Sign out</button>');
    expect(html).toContain('<div class="actions" id="device-actions">');
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    expect(html).toContain('Berlin, DE');
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(html).not.toContain('<script>alert');
    expect(store.calls.map(call => call.method)).toEqual(['readDeviceCode']);
    expect(EntryInputSchema.parse(store.calls[0].input[0]).clientIp).toBe('198.51.100.7');
    expect(EntryInputSchema.parse(store.calls[0].input[0]).rpId).toBe(config.relyingParty.rpId);
    // The page after a lookup ends the tab's code (src/signin/script.ts) and carries the proof of
    // the source it showed for this code in the page itself; no session cookie is set here.
    expect(html).toContain('data-page="device-approval"');
    expect(response.headers.get('Set-Cookie')).toBeNull();
  });

  it('explains a session that cannot approve, and offers the sign-in that can', async () => {
    const store = fakeSignIn({
      readDeviceCode: async () => ({ ...pendingDevice, recent: false, hasPasskey: false }),
    });
    const html = await (
      await handleDevicePage(
        pageForm('/device', { user_code: 'BCDF-GHJK' }, { cookie: COOKIE }),
        deviceDeps(store.deps)
      )
    ).text();
    expect(html).toContain('id="device-no-passkey-notice"');
    expect(html).toContain(
      'Approving requires a passkey or a recent sign-in. Sign in again as issuer-account@example.test, then type the code from your device.'
    );
    expect(html).toContain('id="device-no-passkey-sign-in"');
    expect(html).not.toContain('id="device-approve"');
    expect(html).not.toContain('id="device-link-notice"');
    expect(html).toContain('Denying a device needs JavaScript.');
  });

  it('starts the domain SSO for a stale SSO session whose domain can start it', async () => {
    const asked: string[] = [];
    const starts: StartFlowInput[] = [];
    const html = await approvalHtml(
      staleSso,
      ssoStartMethods(
        async domain => {
          asked.push(domain);
          return true;
        },
        async input => {
          starts.push(input);
          return { outcome: 'started', workosConnectionId: 'conn_1' };
        }
      )
    );
    // The start asks for the address's domain, not for the deployment's SSO setting alone, and
    // returns to the entry page the fresh session signs in on.
    expect(asked).toEqual(['example.test']);
    expect(html).toContain('data-page="continue"');
    expect(html).toContain('id="device-code-clear"');
    const workosUrl = /<meta http-equiv="refresh" content="0;url=([^"]+)">/.exec(html)?.[1];
    const workos = new URL(workosUrl?.replaceAll('&amp;', '&') ?? 'about:blank');
    expect(workos.searchParams.get('connection')).toBe('conn_1');
    const start = starts[0];
    expect(start).toMatchObject({ provider: 'workos', ssoDomain: 'example.test' });
    const returnTo = start?.returnTo ?? '';
    expect(readDeviceRenewal(returnTo)).toMatchObject({
      kind: 'bound',
      binding: { accountId: pendingDevice.accountId, sessionId: pendingDevice.sessionId },
    });
    expect(plainReturnPath(returnTo)).toBe('/device');
    expect(returnTo).toContain('flow=');
    expect(returnTo).not.toContain('BCDFGHJK');
    // The page explains nothing: the user never sees the code field first.
    expect(html).not.toContain('device-no-passkey-notice');
  });

  it('answers a refused SSO start with the session-bound sign-in, never another start', async () => {
    const html = await approvalHtml(
      staleSso,
      ssoStartMethods(
        async () => true,
        async () => ({ outcome: 'sso_unavailable' })
      )
    );
    expect(html).toContain('id="device-sign-in-again-form"');
    expect(html).toContain('Sign-in is not available right now. Try again in a moment.');
    expect(html).not.toContain('device-no-passkey-notice');
    expect(html).not.toContain('data-page="continue"');
  });

  it('offers a new sign-in when the domain cannot start SSO, or the read fails', async () => {
    for (const ssoStartAvailable of [
      async () => false,
      async (): Promise<boolean> => {
        throw new Error('unavailable');
      },
    ]) {
      const html = await approvalHtml(staleSso, ssoMethods(ssoStartAvailable));
      expect(html).toContain('Sign in again as issuer-account@example.test');
      expect(html).not.toContain('device-no-passkey-sso-form');
      expect(html).toContain(
        '<form method="post" action="/device/sign-out" id="device-no-passkey-sign-in-form">'
      );
    }
  });

  it('reads no SSO authority for a page that can approve', async () => {
    const asked: string[] = [];
    const methods = ssoMethods(async domain => {
      asked.push(domain);
      return true;
    });
    const reads = [
      { ...pendingDevice, sso: true },
      { ...pendingDevice, sso: true, hasPasskey: false },
      { ...pendingDevice, recent: false, sso: true, hasPasskey: true },
      { ...pendingDevice, recent: false, sso: true, hasPasskey: false, hasFreshStepUp: true },
    ];
    for (const read of reads) {
      const html = await approvalHtml(read, methods);
      expect(html).toContain('id="device-approve"');
      // The hidden SSO form is present for the reactive refusal; nothing was read for it.
      expect(html).toContain('id="device-no-passkey-sso-form"');
    }
    expect(asked).toEqual([]);
  });

  it('shows the organization a first-party code is bound to', async () => {
    const html = await approvalHtml(
      {
        ...pendingDevice,
        organization: {
          id: ORGANIZATION,
          name: 'Acme',
          member: true,
          roleDenied: false,
          ssoRequired: false,
          eligible: true,
          canStartSso: false,
        },
      },
      ssoMethods(async () => {
        throw new Error('an eligible page reads no SSO start');
      })
    );
    expect(html).toContain('<dt>Organization</dt>');
    expect(html).toContain(`Acme <code>${ORGANIZATION}</code>`);
    expect(html).toContain('id="device-approve"');
    expect(html).not.toContain('id="device-no-first-party-organization"');
  });

  it('offers the organization SSO when the approval needs it', async () => {
    const asked: string[] = [];
    const html = await approvalHtml(
      {
        ...pendingDevice,
        organization: {
          id: ORGANIZATION,
          name: null,
          member: true,
          roleDenied: false,
          ssoRequired: true,
          eligible: false,
          canStartSso: true,
        },
      },
      ssoMethods(async domain => {
        asked.push(domain);
        return true;
      })
    );
    expect(asked).toEqual([]);
    expect(html).toContain('id="device-no-first-party-organization"');
    expect(html).toContain('id="device-organization-sso-form"');
    expect(html).toContain('name="sso_org" value="1"');
    expect(html).not.toContain('id="device-approve"');
  });

  it('keeps the selected-organization recovery over a mailbox SSO renewal', async () => {
    const asked: string[] = [];
    const html = await approvalHtml(
      {
        ...pendingDevice,
        recent: false,
        sso: true,
        hasPasskey: false,
        organization: {
          id: ORGANIZATION,
          name: 'Example',
          member: true,
          roleDenied: false,
          ssoRequired: true,
          eligible: false,
          canStartSso: true,
        },
      },
      ssoMethods(async domain => {
        asked.push(domain);
        return true;
      })
    );
    // The page owns this refusal: the organization's own flow, not the mailbox's domain.
    expect(asked).toEqual([]);
    expect(html).toContain('data-page="device-approval"');
    expect(html).toContain('id="device-organization-sso-form"');
    expect(html).toContain('name="sso_org" value="1"');
    expect(html).not.toContain('data-page="continue"');
  });

  it('reads no SSO start for an organization the account does not belong to', async () => {
    const asked: string[] = [];
    const html = await approvalHtml(
      {
        ...pendingDevice,
        organization: {
          id: ORGANIZATION,
          name: null,
          member: false,
          roleDenied: false,
          ssoRequired: false,
          eligible: false,
          canStartSso: false,
        },
      },
      ssoMethods(async domain => {
        asked.push(domain);
        return true;
      })
    );
    expect(asked).toEqual([]);
    expect(html).toContain('Your account is not a member of this organization.');
    expect(html).not.toContain('device-organization-sso-form');
    expect(html).not.toContain('id="device-approve"');
  });

  it('refuses an organization SSO start that its page did not bind', async () => {
    const store = fakeSignIn();
    const response = await handleDevicePage(
      pageForm(
        '/device',
        { user_code: 'BCDF-GHJK', sso_org: '1', approval_session: 'b'.repeat(43) },
        { cookie: COOKIE }
      ),
      { ...deviceDeps(store.deps), methods: ssoMethods(async () => true) }
    );
    expect(response.status).toBe(403);
    expect(store.calls).toEqual([]);
  });

  it('consumes the signed organization SSO outcome on the entry page', async () => {
    const location = (outcome: 'verified' | 'denied' | 'refused' | 'unavailable') =>
      `${config.endpoints.issuer}${cliOrgSsoReturnTo('/device', COOKIE, outcome)}`;
    const store = () =>
      fakeSignIn({
        readSession: async () => session(),
        readDeviceEntrySession: async () => entrySession(),
      });
    const navigate = (url: string) =>
      handleDevicePage(
        new Request(url, { headers: { Cookie: `__Host-uts_session=${COOKIE}` } }),
        deviceDeps(store().deps)
      );
    const verified = await navigate(location('verified'));
    expect(verified.status).toBe(303);
    expect(verified.headers.get('Location')).toBe('/device');
    const entry = await handleDevicePage(
      new Request(`${config.endpoints.issuer}/device`, {
        headers: { Cookie: `__Host-uts_session=${COOKIE}` },
      }),
      deviceDeps(store().deps)
    );
    expect(await entry.text()).toContain('id="user-code-1"');
    for (const outcome of ['denied', 'refused'] as const) {
      const response = await navigate(location(outcome));
      expect(response.status).toBe(403);
      expect(await response.text()).toContain('did not complete the sign-in');
    }
    const retry = await navigate(location('unavailable'));
    expect(retry.status).toBe(503);
    expect(await retry.text()).toContain('href="/device"');
    const tampered = await navigate(location('verified').replace('verified.', 'verified0.'));
    expect(tampered.status).toBe(403);
  });

  it('offers the typed code to a recent link page without an SSO read', async () => {
    const asked: string[] = [];
    const html = await approvalHtml(
      { ...pendingDevice, sso: true, hasPasskey: false },
      ssoMethods(async domain => {
        asked.push(domain);
        return true;
      }),
      'link'
    );
    // A link page that signed in recently approves by typing the code; it has no Approve, so no
    // SSO recovery either.
    expect(html).toContain('id="device-no-passkey-type-code" href="/device">');
    expect(html).not.toContain('id="device-approve"');
    expect(html).not.toContain('device-no-passkey-sso-form');
    expect(asked).toEqual([]);
  });

  it('treats a code that differs from the linked one, or with no link, as typed', async () => {
    const entries: Record<string, string>[] = [
      { user_code: 'BCDF-GHJK' },
      { user_code: 'BCDF-GHJK', linked_code: 'BCDF-GHJL' },
    ];
    for (const fields of entries) {
      const store = fakeSignIn({ readDeviceCode: async () => pendingDevice });
      const posted = pageForm('/device', fields, { cookie: COOKIE });
      const html = await (await handleDevicePage(posted, deviceDeps(store.deps))).text();
      expect(html).toContain('data-code-source="typed"');
      expect(html).not.toContain('approving asks for your passkey');
      expect(html).not.toContain('id="type-code"');
    }
  });

  it('refuses a code posted from another site before any statement', async () => {
    const store = fakeSignIn();
    const response = await handleDevicePage(
      pageForm(
        '/device',
        { user_code: 'BCDF-GHJK' },
        { cookie: COOKIE, origin: 'https://evil.example' }
      ),
      deviceDeps(store.deps)
    );
    expect(response.status).toBe(403);
    expect(store.calls).toEqual([]);
  });

  it('sends a POST without a session back to the entry page', async () => {
    const store = fakeSignIn();
    const response = await handleDevicePage(
      pageForm('/device', { user_code: 'BCDF-GHJK' }),
      deviceDeps(store.deps)
    );
    expect(response.status).toBe(303);
    expect(response.headers.get('Location')).toBe(pageUrl());
    expect(store.calls).toEqual([]);

    const ended = fakeSignIn({ readDeviceCode: async () => ({ outcome: 'no_session' }) });
    const redirected = await handleDevicePage(
      pageForm('/device', { user_code: 'BCDF-GHJK' }, { cookie: COOKIE }),
      deviceDeps(ended.deps)
    );
    expect(redirected.status).toBe(303);
    // The sign-in that follows keeps the linked code.
    expect(redirected.headers.get('Set-Cookie')).toBeNull();
  });

  it('answers an unknown code with the entry page, too many with 429, and a store failure with 503', async () => {
    const post = (deps: DeviceDeps, code = 'BCDF-GHJK') =>
      handleDevicePage(pageForm('/device', { user_code: code }, { cookie: COOKIE }), deps);
    const unknown = fakeSignIn({ readDeviceCode: async () => ({ outcome: 'unknown_code' }) });
    const unknownPage = await (await post(deviceDeps(unknown.deps))).text();
    expect(unknownPage).toContain('unknown or has expired');
    expect(unknownPage).toContain('data-page="device-retry"');
    const limited = fakeSignIn({ readDeviceCode: async () => ({ outcome: 'too_many_attempts' }) });
    expect((await post(deviceDeps(limited.deps))).status).toBe(429);
    const malformed = fakeSignIn();
    expect(await (await post(deviceDeps(malformed.deps), 'AAAA-1111')).text()).toContain(
      'unknown or has expired'
    );
    expect(malformed.calls).toEqual([]);
    const failing = fakeSignIn({
      readDeviceCode: async () => {
        throw storeFailure('retryable');
      },
    });
    expect((await post(deviceDeps(failing.deps))).status).toBe(503);
  });

  it('ends the issuer session, publishes its revocation and redirects to the plain device page', async () => {
    const now = Date.now();
    const entries = [
      {
        kind: 'session' as const,
        id: crypto.randomUUID(),
        revokedBefore: null,
        revokedAt: now,
        expiresAt: now + 60_000,
      },
    ];
    const familyEntry = {
      kind: 'third_party_family' as const,
      id: crypto.randomUUID(),
      revokedBefore: null,
      revokedAt: now,
      expiresAt: now + 60_000,
    };
    const store = fakeSignIn({
      endSession: async () => ({
        feedEntries: [...entries, familyEntry],
        targets: [],
      }),
    });
    const { publish, batches } = recordingPublisher();
    const deps = oauthDeps(fakeGrants().access, { signIn: store.deps, publish });
    const response = await handleOAuthRequest(
      pageForm(UTS_DEVICE_SIGN_OUT_PATH, await signOutFormOf(COOKIE), { cookie: COOKIE }),
      UTS_DEVICE_SIGN_OUT_PATH,
      deps
    );
    expect(response?.status).toBe(303);
    expect(response?.headers.get('Location')).toBe(pageUrl());
    expect(response?.headers.get('Cache-Control')).toBe('no-store');
    expect(response?.headers.get('Set-Cookie')).toBe(
      '__Host-uts_session=; Path=/; Max-Age=0; Secure; HttpOnly; SameSite=Lax'
    );
    expect(store.calls).toEqual([
      { method: 'endSession', input: [config.environment, await sha256(COOKIE)] },
    ]);
    expect(batches).toEqual([[...entries, familyEntry]]);
  });

  it('does not sign out a different issuer session from a stale approval page', async () => {
    const store = fakeSignIn({ endSession: async () => ({ feedEntries: [], targets: [] }) });
    const { publish, batches } = recordingPublisher();
    const response = await handleOAuthRequest(
      pageForm(UTS_DEVICE_SIGN_OUT_PATH, await signOutFormOf(COOKIE), {
        cookie: randomCredential(),
      }),
      UTS_DEVICE_SIGN_OUT_PATH,
      oauthDeps(fakeGrants().access, { signIn: store.deps, publish })
    );
    expect({
      status: response?.status,
      location: response?.headers.get('Location'),
      setCookie: response?.headers.get('Set-Cookie'),
      calls: store.calls.map(call => call.method),
      published: batches.length,
    }).toEqual({ status: 303, location: pageUrl(), setCookie: null, calls: [], published: 0 });
  });

  it('does not sign out on a GET or a cross-origin POST', async () => {
    const store = fakeSignIn();
    const { publish, batches } = recordingPublisher();
    const deps = oauthDeps(fakeGrants().access, { signIn: store.deps, publish });
    const get = await handleOAuthRequest(
      withCookie(`${config.endpoints.issuer}${UTS_DEVICE_SIGN_OUT_PATH}`),
      UTS_DEVICE_SIGN_OUT_PATH,
      deps
    );
    expect(get?.status).toBe(405);
    const crossOrigin = await handleOAuthRequest(
      pageForm(UTS_DEVICE_SIGN_OUT_PATH, {}, { cookie: COOKIE, origin: 'https://other.example' }),
      UTS_DEVICE_SIGN_OUT_PATH,
      deps
    );
    expect(crossOrigin?.status).toBe(403);
    expect(crossOrigin?.headers.get('Set-Cookie')).toBeNull();
    expect(store.calls).toEqual([]);
    expect(batches).toEqual([]);
  });

  it('does not clear the cookie when sign-out publication fails, so the user can retry', async () => {
    const store = fakeSignIn({ endSession: async () => ({ feedEntries: [], targets: [] }) });
    const { publish } = recordingPublisher('unpublished');
    const response = await handleOAuthRequest(
      pageForm(UTS_DEVICE_SIGN_OUT_PATH, await signOutFormOf(COOKIE), { cookie: COOKIE }),
      UTS_DEVICE_SIGN_OUT_PATH,
      oauthDeps(fakeGrants().access, { signIn: store.deps, publish })
    );
    expect(response?.status).toBe(503);
    expect(response?.headers.get('Set-Cookie')).toBeNull();
  });

  it('refuses a decision from an approval page showing a different session', async () => {
    const binding = await approvalSessionOf(COOKIE);
    const store = fakeSignIn();
    const response = await handleDeviceDecision(
      pageJson(
        '/device/decision',
        {
          user_code: 'BCDF-GHJK',
          source: 'typed',
          approval_session: binding,
          approve: true,
        },
        { cookie: randomCredential() }
      ),
      deviceDeps(store.deps)
    );
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: 'session_changed' });
    expect(store.calls).toEqual([]);
  });

  it('answers each decision outcome with its status, and passes the code source on', async () => {
    const binding = await approvalSessionOf(COOKIE);
    const linkBinding = await approvalBindingOf(COOKIE, 'link');
    for (const [outcome, status] of [
      ['approved', 200],
      ['denied', 200],
      ['gate_required', 403],
      ['unknown_code', 404],
      ['too_many_attempts', 429],
      ['no_session', 401],
    ] as const) {
      const store = fakeSignIn({ decideDeviceCode: async () => outcome });
      const response = await handleDeviceDecision(
        decisionRequest(COOKIE, {
          user_code: 'BCDF-GHJK',
          source: 'link',
          approval_session: binding,
          approval_binding: linkBinding,
          device_code_id: DEVICE_CODE_ID,
          approve: true,
        }),
        deviceDeps(store.deps)
      );
      expect(response.status).toBe(status);
      expect(z.object({ source: z.string() }).parse(store.calls[0].input[0]).source).toBe('link');
    }
    const crossOrigin = fakeSignIn();
    const refused = await handleDeviceDecision(
      pageJson(
        '/device/decision',
        { user_code: 'BCDF-GHJK', source: 'typed', approval_session: binding, approve: true },
        { cookie: COOKIE, origin: 'https://evil.example' }
      ),
      deviceDeps(crossOrigin.deps)
    );
    expect(refused.status).toBe(403);
    const sourceless = fakeSignIn();
    const invalid = await handleDeviceDecision(
      pageJson(
        '/device/decision',
        { user_code: 'BCDF-GHJK', approval_session: binding, approve: true },
        { cookie: COOKIE }
      ),
      deviceDeps(sourceless.deps)
    );
    expect(invalid.status).toBe(400);
    expect([...crossOrigin.calls, ...sourceless.calls]).toEqual([]);
  });

  it('names the Devices page when a decision hits the grant cap', async () => {
    const store = fakeSignIn({ decideDeviceCode: async () => 'grant_limit' });
    const response = await handleDeviceDecision(
      decisionRequest(COOKIE, {
        user_code: 'BCDF-GHJK',
        source: 'link',
        approval_session: await approvalSessionOf(COOKIE),
        approval_binding: await approvalBindingOf(COOKIE, 'link'),
        device_code_id: DEVICE_CODE_ID,
        approve: true,
      }),
      deviceDeps(store.deps)
    );
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({
      error: 'grant_limit',
      manage_url: 'http://localhost:3000/account/sessions',
    });
  });

  it('refuses a first-party decision that claims another source than its approval page showed', async () => {
    const binding = await approvalSessionOf(COOKIE);
    const linkBinding = await approvalBindingOf(COOKIE, 'link');
    const typedBinding = await approvalBindingOf(COOKIE, 'typed');
    expect(typedBinding).not.toBe(linkBinding);
    const store = fakeSignIn({ decideDeviceCode: async () => 'approved' });
    // The page came from a link, so approving it needs a passkey: the link page's own proof
    // posted as typed names a source the page never showed, so nothing is approved.
    const spoofed = await handleDeviceDecision(
      decisionRequest(COOKIE, {
        user_code: 'BCDF-GHJK',
        source: 'typed',
        approval_session: binding,
        approval_binding: linkBinding,
        device_code_id: DEVICE_CODE_ID,
        approve: true,
      }),
      deviceDeps(store.deps)
    );
    expect(spoofed.status).toBe(404);
    expect(await spoofed.json()).toEqual({ error: 'client_denied' });
    // Without a page binding the decision is refused too.
    const missing = await handleDeviceDecision(
      decisionRequest(COOKIE, {
        user_code: 'BCDF-GHJK',
        source: 'link',
        approval_session: binding,
        device_code_id: DEVICE_CODE_ID,
        approve: true,
      }),
      deviceDeps(store.deps)
    );
    expect(missing.status).toBe(404);
    expect(store.calls).toEqual([]);
    // The source the page showed is accepted.
    const accepted = await handleDeviceDecision(
      decisionRequest(COOKIE, {
        user_code: 'BCDF-GHJK',
        source: 'link',
        approval_session: binding,
        approval_binding: linkBinding,
        device_code_id: DEVICE_CODE_ID,
        approve: true,
      }),
      deviceDeps(store.deps)
    );
    expect(accepted.status).toBe(200);
    expect(store.calls).toHaveLength(1);
  });

  it('keeps a linked page and a typed page of one code distinct, so neither approves for the other', async () => {
    const binding = await approvalSessionOf(COOKIE);
    const typedBinding = await approvalBindingOf(COOKIE, 'typed');
    const linkBinding = await approvalBindingOf(COOKIE, 'link');
    // Both pages stay valid: the typed decision carries the typed page's proof and the linked
    // decision its own, whichever the browser rendered last.
    for (const [source, proof] of [
      ['typed', typedBinding],
      ['link', linkBinding],
    ] as const) {
      const store = fakeSignIn({ decideDeviceCode: async () => 'approved' });
      const response = await handleDeviceDecision(
        decisionRequest(COOKIE, {
          user_code: 'BCDF-GHJK',
          source,
          approval_session: binding,
          approval_binding: proof,
          device_code_id: DEVICE_CODE_ID,
          approve: true,
        }),
        deviceDeps(store.deps)
      );
      expect(response.status).toBe(200);
      expect(z.object({ source: z.string() }).parse(store.calls[0].input[0]).source).toBe(source);
    }
    // A typed page cannot approve as a link that needs a passkey the page never offered.
    const store = fakeSignIn({ decideDeviceCode: async () => 'approved' });
    const swapped = await handleDeviceDecision(
      decisionRequest(COOKIE, {
        user_code: 'BCDF-GHJK',
        source: 'link',
        approval_session: binding,
        approval_binding: typedBinding,
        device_code_id: DEVICE_CODE_ID,
        approve: true,
      }),
      deviceDeps(store.deps)
    );
    expect(swapped.status).toBe(404);
    expect(store.calls).toEqual([]);
  });

  it('cannot approve or deny a newer row that reused the short code from an older page', async () => {
    const OLD_ID = '7c1e7f1e-6a4e-4d4e-9c1e-000000000002';
    const NEW_ID = '7c1e7f1e-6a4e-4d4e-9c1e-000000000003';
    let current = OLD_ID;
    const store = fakeSignIn({
      readDeviceCode: async () => ({ ...pendingDevice, deviceCodeId: current }),
      decideDeviceCode: async input =>
        input.deviceCodeId === current ? 'approved' : 'unknown_code',
    });
    const oldHtml = await (
      await handleDevicePage(
        pageForm('/device', { user_code: 'BCDF-GHJK' }, { cookie: COOKIE }),
        deviceDeps(store.deps)
      )
    ).text();
    const approvalSession = /data-approval-session="([^"]+)"/.exec(oldHtml)?.[1];
    const oldBinding = /data-approval-binding="([^"]+)"/.exec(oldHtml)?.[1];
    expect(/data-device-code-id="([^"]+)"/.exec(oldHtml)?.[1]).toBe(OLD_ID);
    // The old row expired or was cleaned up, and a newer request reused the same short code.
    current = NEW_ID;
    for (const approve of [true, false]) {
      const response = await handleDeviceDecision(
        decisionRequest(COOKIE, {
          user_code: 'BCDF-GHJK',
          source: 'typed',
          approval_session: approvalSession,
          approval_binding: oldBinding,
          device_code_id: OLD_ID,
          approve,
        }),
        deviceDeps(store.deps)
      );
      expect(response.status).toBe(404);
      expect(await response.json()).toEqual({ error: 'unknown_code' });
    }
    // The old page's proof names the old row, so claiming the new row fails before the store.
    const claimed = await handleDeviceDecision(
      decisionRequest(COOKIE, {
        user_code: 'BCDF-GHJK',
        source: 'typed',
        approval_session: approvalSession,
        approval_binding: oldBinding,
        device_code_id: NEW_ID,
        approve: true,
      }),
      deviceDeps(store.deps)
    );
    expect(claimed.status).toBe(404);
    expect(await claimed.json()).toEqual({ error: 'client_denied' });
    // The page rendered for the new row decides it.
    const newHtml = await (
      await handleDevicePage(
        pageForm('/device', { user_code: 'BCDF-GHJK' }, { cookie: COOKIE }),
        deviceDeps(store.deps)
      )
    ).text();
    const decided = await handleDeviceDecision(
      decisionRequest(COOKIE, {
        user_code: 'BCDF-GHJK',
        source: 'typed',
        approval_session: approvalSession,
        approval_binding: /data-approval-binding="([^"]+)"/.exec(newHtml)?.[1],
        device_code_id: NEW_ID,
        approve: true,
      }),
      deviceDeps(store.deps)
    );
    expect(decided.status).toBe(200);
    expect(await decided.json()).toEqual({ outcome: 'approved' });
  });
});

describe('device grant at the token endpoint', () => {
  const deviceCode = randomCredential();
  const tokenRequest = async (clientId = 'kilo-cli', proof = true) =>
    formRequest(
      '/token',
      {
        grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
        device_code: deviceCode,
        client_id: clientId,
      },
      proof ? { DPoP: await dpopProof(await dpopKey()) } : {}
    );
  const grant = (result: DeviceExchangeResult) => {
    const store = fakeSignIn({ exchangeDeviceCode: async () => result });
    return {
      store,
      grant: deviceCodeGrant(
        {
          config,
          sign: signerAccess(env, config),
          scopes: testScopes,
          publish: recordingPublisher().publish,
          refusals: {
            write: async () => undefined,
            background: () => undefined,
            windows: new Map(),
            now: Date.now,
          },
        },
        store.deps.signIn,
        unexpectedDeviceClient
      ),
    };
  };
  const call = async (request: Request, result: DeviceExchangeResult) => {
    const { grant: hook, store } = grant(result);
    const response = await handleOAuthRequest(
      request,
      '/token',
      oauthDeps(fakeGrants().access, {
        device: { status: 'served', grant: hook, pages: deviceDeps(store.deps) },
      })
    );
    if (response === null) throw new Error('not served');
    return response;
  };

  it('answers the RFC 8628 errors before the user decided', async () => {
    for (const outcome of [
      'authorization_pending',
      'slow_down',
      'access_denied',
      'expired_token',
    ] as const) {
      const response = await call(await tokenRequest(), { outcome, feedEntries: [] });
      expect(response.status).toBe(400);
      expect(await errorOf(response)).toBe(outcome);
    }
    expect(
      await errorOf(await call(await tokenRequest(), { outcome: 'dpop_replay', feedEntries: [] }))
    ).toBe('invalid_dpop_proof');
  });

  it('publishes the revocation of a reused device code exactly once', async () => {
    const entries = [
      {
        kind: 'grant' as const,
        id: crypto.randomUUID(),
        revokedBefore: null,
        revokedAt: Date.now(),
        expiresAt: Date.now() + 60_000,
      },
    ];
    const store = fakeSignIn({
      exchangeDeviceCode: async () => ({ outcome: 'invalid_grant', feedEntries: entries }),
    });
    const { publish, batches } = recordingPublisher();
    const hook = deviceCodeGrant(
      {
        config,
        sign: signerAccess(env, config),
        scopes: testScopes,
        publish,
        refusals: {
          write: async () => undefined,
          background: () => undefined,
          windows: new Map(),
          now: Date.now,
        },
      },
      store.deps.signIn,
      unexpectedDeviceClient
    );
    const response = await handleOAuthRequest(
      await tokenRequest(),
      '/token',
      oauthDeps(fakeGrants().access, {
        device: { status: 'served', grant: hook, pages: deviceDeps(store.deps) },
      })
    );
    if (response === null) throw new Error('not served');
    expect(await errorOf(response)).toBe('invalid_grant');
    expect(batches).toEqual([entries]);
  });

  it('needs a DPoP proof and a client that uses the device grant', async () => {
    expect(
      await errorOf(
        await call(await tokenRequest('kilo-cli', false), {
          outcome: 'invalid_grant',
          feedEntries: [],
        })
      )
    ).toBe('invalid_dpop_proof');
    expect(
      await errorOf(
        await call(await tokenRequest('kilo-mobile'), { outcome: 'invalid_grant', feedEntries: [] })
      )
    ).toBe('unauthorized_client');
  });

  it('signs the tokens of an approved code and answers a refresh grant', async () => {
    const response = await call(await tokenRequest(), {
      outcome: 'issued',
      subjectId: 'oauth/runtime-user',
      grantId: crypto.randomUUID(),
      orgRole: null,
      orgId: null,
      ssoOrganizationId: null,
      authTime: new Date(Date.now() - 60_000),
      amr: ['passkey', 'device_grant'],
      tokenIds: [crypto.randomUUID()],
      scopes: ['gateway:models.read'],
      refreshExpiresAt: new Date(Date.now() + 30 * 86_400_000),
    });
    expect(response.status).toBe(200);
    const body = TokenResponseSchema.parse(await response.json());
    expect(body.refresh_token).toMatch(/^kilo_rt_/);
    expect(body.refresh_token_expires_in).toBeGreaterThan(29 * 86_400);
  });

  it('derives one refresh credential from the device code and its DPoP key', async () => {
    const result: DeviceExchangeResult = {
      outcome: 'issued',
      subjectId: 'oauth/runtime-user',
      grantId: crypto.randomUUID(),
      orgRole: null,
      orgId: null,
      ssoOrganizationId: null,
      authTime: new Date(Date.now() - 60_000),
      amr: ['passkey', 'device_grant'],
      tokenIds: [crypto.randomUUID()],
      scopes: ['gateway:models.read'],
      refreshExpiresAt: new Date(Date.now() + 30 * 86_400_000),
    };
    const { grant: hook, store } = grant(result);
    const deps = oauthDeps(fakeGrants().access, {
      device: { status: 'served', grant: hook, pages: deviceDeps(store.deps) },
    });
    const key = await dpopKey();
    const request = async () =>
      formRequest(
        '/token',
        {
          grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
          device_code: deviceCode,
          client_id: 'kilo-cli',
        },
        { DPoP: await dpopProof(key) }
      );
    // Two overlapping polls with the same code and key carry different proofs but must answer the
    // one refresh credential the grant holds, so the later answer never breaks the earlier one.
    for (let attempt = 0; attempt < 2; attempt += 1) {
      expect((await handleOAuthRequest(await request(), '/token', deps))?.status).toBe(200);
    }
    const hashes = store.calls
      .filter(call => call.method === 'exchangeDeviceCode')
      .map(
        call =>
          z.object({ refreshTokenHash: z.instanceof(Uint8Array) }).parse(call.input[0])
            .refreshTokenHash
      );
    expect(hashes).toHaveLength(2);
    expect(Buffer.from(hashes[1]).equals(Buffer.from(hashes[0]))).toBe(true);
  });
});

describe('one-time tickets', () => {
  const grantId = crypto.randomUUID();
  const refreshToken = firstPartyRefreshToken(grantId, randomCredential());
  const issueRequest = async (fields: Record<string, string> = {}, proof = true) =>
    formRequest(
      '/tickets',
      {
        client_id: 'kilo-cli',
        refresh_token: refreshToken,
        purpose: 'stream',
        resource: 'urn:kilo:service:kilo-chat',
        resource_id: 'session-1',
        ...fields,
      },
      proof ? { DPoP: await dpopProof(await dpopKey(), `${config.endpoints.issuer}/tickets`) } : {}
    );

  it('mint a 60-second ticket from the grant with a DPoP proof for the tickets URL', async () => {
    const store = fakeTickets({
      issue: async () => ({ outcome: 'issued', expiresAt: new Date(Date.now() + 60_000) }),
    });
    const response = await handleTicketIssue(await issueRequest(), store.deps);
    expect(response.status).toBe(200);
    const body = TicketResponseSchema.parse(await response.json());
    expect(body).toMatchObject({ expires_in: 60, purpose: 'stream', audience: 'kilo-chat' });
    expect(store.calls[0].input[0]).toMatchObject({
      grantId,
      clientId: 'kilo-cli',
      audience: 'kilo-chat',
      purpose: 'stream',
      resource: 'session-1',
    });
  });

  it('passes only an exact role-bound Session Sync resource to the issue statement', async () => {
    const store = fakeTickets({
      issue: async () => ({ outcome: 'issued', expiresAt: new Date(Date.now() + 60_000) }),
    });
    const resource = 'urn:kilo:service:session-sync-live';
    const marker = await sessionSyncRelayResource('viewer', 'ses_東京');
    for (const [resource_id, purpose] of [
      ['presence', 'stream'],
      ['notifications:runner', 'stream'],
      ['relay:viewer:short', 'stream'],
      [marker, 'terminal'],
    ]) {
      const request = await issueRequest({ resource, resource_id, purpose });
      expect(await errorOf(await handleTicketIssue(request, store.deps))).toBe('invalid_request');
    }
    expect(store.calls).toEqual([]);
    const response = await handleTicketIssue(
      await issueRequest({ resource, resource_id: marker }),
      store.deps
    );
    expect(response.status).toBe(200);
    expect(store.calls[0].input[0]).toMatchObject({
      audience: 'session-sync-live',
      purpose: 'stream',
      resource: marker,
    });
  });

  it('refuse a sign-in ticket, another resource form, a token proof and a missing proof', async () => {
    const store = fakeTickets();
    expect(
      await errorOf(await handleTicketIssue(await issueRequest({ purpose: 'sign_in' }), store.deps))
    ).toBe('invalid_request');
    expect(
      await errorOf(
        await handleTicketIssue(await issueRequest({ resource: 'kilo-chat' }), store.deps)
      )
    ).toBe('invalid_target');
    expect(await errorOf(await handleTicketIssue(await issueRequest({}, false), store.deps))).toBe(
      'invalid_dpop_proof'
    );
    const tokenProof = formRequest(
      '/tickets',
      {
        client_id: 'kilo-cli',
        refresh_token: refreshToken,
        purpose: 'stream',
        resource: 'urn:kilo:service:kilo-chat',
      },
      { DPoP: await dpopProof(await dpopKey()) }
    );
    expect(await errorOf(await handleTicketIssue(tokenProof, store.deps))).toBe(
      'invalid_dpop_proof'
    );
    expect(store.calls).toEqual([]);
  });

  it('map the statement refusals', async () => {
    for (const [outcome, error] of [
      ['invalid_grant', 'invalid_grant'],
      ['invalid_target', 'invalid_target'],
      ['dpop_mismatch', 'invalid_grant'],
      ['dpop_replay', 'invalid_dpop_proof'],
    ] as const) {
      const store = fakeTickets({ issue: async () => ({ outcome }) });
      expect(await errorOf(await handleTicketIssue(await issueRequest(), store.deps))).toBe(error);
    }
  });

  it('mint a stream ticket for a listed client under its session read scope and organization, capped at the stored expiry', async () => {
    const orgId = crypto.randomUUID();
    const store = fakeTickets({
      issueForScope: async () => ({ outcome: 'issued', expiresAt: new Date(Date.now() + 20_500) }),
    });
    const stream = {
      client_id: 'kilo-mobile',
      resource: 'urn:kilo:service:cloud-agent-stream',
      resource_id: 'stream:session-1',
    };
    const response = await handleTicketIssue(
      await issueRequest({ ...stream, org: orgId }),
      store.deps
    );
    expect(response.status).toBe(200);
    expect(TicketResponseSchema.parse(await response.json())).toMatchObject({
      expires_in: 20,
      purpose: 'stream',
      audience: 'cloud-agent-stream',
    });
    expect(store.calls).toHaveLength(1);
    expect(store.calls[0]).toMatchObject({ method: 'issueForScope' });
    expect(store.calls[0].input[0]).toMatchObject({
      audience: 'cloud-agent-stream',
      purpose: 'stream',
      resource: 'stream:session-1',
      clientId: 'kilo-mobile',
      scope: 'kilo-api:cloud-agent.sessions.read',
      orgId,
    });

    const refusals = fakeTickets({ issueForScope: async () => ({ outcome: 'org_denied' }) });
    const denied = await handleTicketIssue(await issueRequest(stream), refusals.deps);
    expect(denied.status).toBe(403);
    expect(await errorOf(denied)).toBe('access_denied');

    const none = fakeTickets();
    const refused: Record<string, string>[] = [
      { ...stream, purpose: 'terminal' },
      { ...stream, org: 'not-an-org' },
      { org: orgId },
    ];
    for (const fields of refused) {
      expect(await errorOf(await handleTicketIssue(await issueRequest(fields), none.deps))).toBe(
        'invalid_request'
      );
    }
    // A client the mapping does not list, and a preview ticket, mint nothing from a grant: no
    // statement runs.
    const unlisted: Record<string, string>[] = [
      { ...stream, client_id: 'kilo-cli' },
      { ...stream, resource: 'urn:kilo:service:cloud-agent-preview', purpose: 'preview' },
    ];
    for (const fields of unlisted) {
      expect(await errorOf(await handleTicketIssue(await issueRequest(fields), none.deps))).toBe(
        'invalid_target'
      );
    }
    expect(none.calls).toEqual([]);

    const elapsed = fakeTickets({
      issueForScope: async () => ({ outcome: 'issued', expiresAt: new Date(Date.now() + 500) }),
    });
    expect((await handleTicketIssue(await issueRequest(stream), elapsed.deps)).status).toBe(503);
  });

  it('mint a terminal ticket for the mobile app under its session write scope and organization', async () => {
    const orgId = crypto.randomUUID();
    const store = fakeTickets({
      issueForScope: async () => ({ outcome: 'issued', expiresAt: new Date(Date.now() + 30_500) }),
    });
    const terminal = {
      client_id: 'kilo-mobile',
      purpose: 'terminal',
      resource: 'urn:kilo:service:cloud-agent-terminal',
      resource_id: 'terminal:session-1:pty_1',
    };
    const response = await handleTicketIssue(
      await issueRequest({ ...terminal, org: orgId }),
      store.deps
    );
    expect(response.status).toBe(200);
    expect(TicketResponseSchema.parse(await response.json())).toMatchObject({
      expires_in: 30,
      purpose: 'terminal',
      audience: 'cloud-agent-terminal',
    });
    expect(store.calls).toHaveLength(1);
    expect(store.calls[0]).toMatchObject({ method: 'issueForScope' });
    expect(store.calls[0].input[0]).toMatchObject({
      audience: 'cloud-agent-terminal',
      purpose: 'terminal',
      resource: 'terminal:session-1:pty_1',
      clientId: 'kilo-mobile',
      scope: 'kilo-api:cloud-agent.sessions.write',
      orgId,
    });

    const personal = fakeTickets({
      issueForScope: async () => ({ outcome: 'issued', expiresAt: new Date(Date.now() + 60_000) }),
    });
    expect((await handleTicketIssue(await issueRequest(terminal), personal.deps)).status).toBe(200);
    expect(personal.calls[0].input[0]).toMatchObject({ orgId: null });

    // A grant without the session write scope is refused by the statement.
    const unscoped = fakeTickets({ issueForScope: async () => ({ outcome: 'invalid_target' }) });
    expect(
      await errorOf(await handleTicketIssue(await issueRequest(terminal), unscoped.deps))
    ).toBe('invalid_target');

    // Another client mints no terminal ticket, and a terminal audience opens no stream: no
    // statement runs.
    const none = fakeTickets();
    expect(
      await errorOf(
        await handleTicketIssue(
          await issueRequest({ ...terminal, client_id: 'kilo-cli' }),
          none.deps
        )
      )
    ).toBe('invalid_target');
    expect(
      await errorOf(
        await handleTicketIssue(await issueRequest({ ...terminal, purpose: 'stream' }), none.deps)
      )
    ).toBe('invalid_request');
    expect(none.calls).toEqual([]);
  });

  const redeemedStore = () =>
    fakeTickets({
      redeem: async () => ({
        outcome: 'redeemed',
        accountId: 'oauth/runtime-user',
        purpose: 'stream',
        resource: 'session-1',
        orgId: null,
        grantId,
        clientId: 'kilo-cli',
        sourceExpiresAt: 2_000_000_000,
      }),
    });

  it('redeem for a listed caller and one of its audiences, passing the purpose and resource it expects', async () => {
    const store = redeemedStore();
    const ticket = randomCredential();
    const result = await redeemTicket(
      store.deps,
      'uts-ticket-test',
      ticket,
      'kilo-chat',
      'stream',
      'session-1'
    );
    if (result.status !== 'redeemed') throw new Error('expected a redemption');
    expect(TicketRedemptionSchema.parse(result.redemption)).toEqual({
      sub: 'oauth/runtime-user',
      sid: grantId,
      client_id: 'kilo-cli',
      purpose: 'stream',
      audience: 'kilo-chat',
      resource: 'session-1',
    });
    expect(store.calls.map(call => call.input.slice(2))).toEqual([
      ['kilo-chat', 'stream', 'session-1'],
    ]);
  });

  it('returns the source deadline only to a caller that requests it', async () => {
    const store = redeemedStore();
    const result = await redeemTicket(
      store.deps,
      'uts-ticket-test',
      randomCredential(),
      'kilo-chat',
      'stream',
      'session-1',
      true
    );
    expect(result).toMatchObject({
      status: 'redeemed',
      redemption: { sourceExpiresAt: 2_000_000_000 },
    });
  });

  it('refuse an unlisted caller, a binding without props and an audience not the caller’s, before any statement', async () => {
    const store = redeemedStore();
    const ticket = randomCredential();
    const redeem = (caller: string | null, audience: unknown) =>
      redeemTicket(store.deps, caller, ticket, audience, 'stream', 'session-1');
    expect(await redeem('o11y', 'kilo-chat')).toEqual({ status: 'refused' });
    expect(await redeem(null, 'kilo-chat')).toEqual({ status: 'refused' });
    expect(await redeem('uts-ticket-test', 'session-ingest')).toEqual({ status: 'refused' });
    expect(await redeem('uts-ticket-test', 42)).toEqual({ status: 'refused' });
    // A caller name that is a property of every object is not a listed redeemer.
    for (const caller of ['constructor', '__proto__', 'toString', 'hasOwnProperty']) {
      expect(await redeem(caller, 'kilo-chat')).toEqual({ status: 'refused' });
    }
    expect(store.calls).toEqual([]);
  });

  it('refuse a malformed expected purpose or resource before any statement', async () => {
    const store = redeemedStore();
    const ticket = randomCredential();
    for (const [purpose, resource] of [
      ['streams', 'session-1'],
      [undefined, 'session-1'],
      ['stream', ''],
      ['stream', 'two words'],
      ['stream', undefined],
      ['stream', 7],
    ] as const) {
      expect(
        await redeemTicket(store.deps, 'uts-ticket-test', ticket, 'kilo-chat', purpose, resource)
      ).toEqual({ status: 'refused' });
    }
    expect(store.calls).toEqual([]);
  });

  it('list cloud-agent-next and Session Sync in production, for their own audiences', async () => {
    const audiences = ['cloud-agent-stream', 'cloud-agent-terminal', 'cloud-agent-preview'];
    expect(TICKET_REDEEMERS.production).toEqual({
      'cloud-agent-next': audiences,
      'session-sync': ['session-sync-live'],
    });
    for (const environment of ['production'] as const) {
      const refused = fakeTickets();
      const deps = { ...refused.deps, config: { ...config, environment } };
      for (const [caller, audience] of [
        ['uts-ticket-test', 'kilo-chat'],
        ['cloud-agent-next', 'kilo-chat'],
        ['uts-ticket-test', 'cloud-agent-stream'],
      ] as const) {
        expect(
          await redeemTicket(deps, caller, randomCredential(), audience, 'stream', null)
        ).toEqual({ status: 'refused' });
      }
      expect(refused.calls).toEqual([]);

      const listed = fakeTickets({
        redeem: async () => ({
          outcome: 'redeemed',
          accountId: 'oauth/runtime-user',
          purpose: 'stream',
          resource: 'stream:session-1',
          orgId: null,
          grantId,
          clientId: 'kilo-web',
        }),
      });
      expect(
        await redeemTicket(
          { ...listed.deps, config: { ...config, environment } },
          'cloud-agent-next',
          randomCredential(),
          'cloud-agent-stream',
          'stream',
          'stream:session-1'
        )
      ).toMatchObject({ status: 'redeemed' });
      expect(listed.calls).toHaveLength(1);
    }
  });

  it('admit Session Sync for its own live audience in production', async () => {
    const store = fakeTickets({
      redeem: async () => ({
        outcome: 'redeemed',
        accountId: 'oauth/runtime-user',
        purpose: 'stream',
        resource: 'presence:viewer',
        orgId: null,
        grantId,
        clientId: 'kilo-cli',
      }),
    });
    const deps = { ...store.deps, config: { ...config, environment: 'production' as const } };
    const result = await redeemTicket(
      deps,
      'session-sync',
      randomCredential(),
      'session-sync-live',
      'stream',
      'presence:viewer'
    );
    expect(result.status).toBe('redeemed');
    expect(store.calls).toEqual([
      {
        method: 'redeem',
        input: [
          'production',
          expect.any(Uint8Array),
          'session-sync-live',
          'stream',
          'presence:viewer',
        ],
      },
    ]);
  });

  it('answer invalid_ticket alike for a malformed or unknown ticket, and 503-style failures by class', async () => {
    const unknown = fakeTickets({ redeem: async () => ({ outcome: 'unknown' }) });
    expect(
      await redeemTicket(unknown.deps, 'uts-ticket-test', 'short', 'kilo-chat', 'stream', null)
    ).toEqual({ status: 'invalid_ticket' });
    expect(
      await redeemTicket(
        unknown.deps,
        'uts-ticket-test',
        randomCredential(),
        'kilo-chat',
        'stream',
        null
      )
    ).toEqual({ status: 'invalid_ticket' });
    const failing = fakeTickets({
      redeem: async () => {
        throw storeFailure('retryable');
      },
    });
    expect(
      await redeemTicket(
        failing.deps,
        'uts-ticket-test',
        randomCredential(),
        'kilo-chat',
        'stream',
        null
      )
    ).toEqual({ status: 'unavailable' });
  });

  it('refuses tokenless TicketRedeemer calls for both unlisted and listed binding props', async () => {
    // Both unlisted callers and listed callers without an STS service token are refused before
    // the identity store is touched.
    expect(
      await env.OTHER_REDEEMER.redeem(randomCredential(), 'kilo-chat', 'stream', null)
    ).toEqual({ status: 'refused' });
    const listed = await env.TICKET_REDEEMER.redeem(
      randomCredential(),
      'kilo-chat',
      'stream',
      null
    );
    expect(listed).toEqual({ status: 'refused' });
  });

  it('are not redeemable over the internet', async () => {
    expect(
      await handleOAuthRequest(
        formRequest('/tickets/redeem', { ticket: randomCredential(), audience: 'kilo-chat' }),
        '/tickets/redeem',
        oauthDeps(fakeGrants().access)
      )
    ).toBeNull();
  });
});

describe('sign-in routes', () => {
  it('serves the page script from the issuer origin', async () => {
    const response = await handleRequest(
      new Request(`${config.endpoints.issuer}/signin/assets/signin.js`),
      env,
      createExecutionContext()
    );
    expect(response.status).toBe(200);
    expect(response.headers.get('Content-Type')).toBe('text/javascript; charset=utf-8');
    expect(await response.text()).toContain('navigator.credentials.get');
  });

  it('do not serve the device pages without the user-code secret', async () => {
    for (const path of ['/device_authorization', '/device', '/device/decision']) {
      expect(
        await handleOAuthRequest(
          new Request(`${config.endpoints.issuer}${path}`),
          path,
          oauthDeps(fakeGrants().access)
        )
      ).toBeNull();
    }
  });
});

describe('mobile browser hand-off hints', () => {
  const authorizeUrl = `${config.endpoints.issuer}/authorize`;
  const mobileUrl = (extra: Record<string, string> = {}) => {
    const url = new URL(authorizeUrl);
    const params = {
      client_id: 'kilo-mobile',
      redirect_uri: 'com.kilocode.kiloapp:/oauth/callback',
      response_type: 'code',
      code_challenge: Buffer.alloc(32, 1).toString('base64url'),
      code_challenge_method: 'S256',
      dpop_jkt: Buffer.alloc(32, 2).toString('base64url'),
      scope: 'kilo-api:profile.read',
      state: 'mobile-state',
      ...extra,
    };
    for (const [name, value] of Object.entries(params)) url.searchParams.set(name, value);
    return url.toString();
  };
  /**
   * The sign-in methods of one test: Google on or off, and WorkOS SSO on or off. No store call is
   * expected, so any statement fails the request.
   */
  function methodsWith(google: boolean, sso: boolean): SignInMethods {
    return {
      config,
      settings: readSignInConfig(
        signInInput({
          ...(google
            ? {
                SIGNIN_GOOGLE_CLIENT_ID: 'google-client',
                SIGNIN_GOOGLE_CLIENT_SECRET: 'google-secret',
              }
            : {}),
          ...(sso
            ? { SIGNIN_WORKOS_CLIENT_ID: 'client_workos', SIGNIN_WORKOS_API_KEY: 'sk_test' }
            : {}),
        }),
        config
      ),
      store: async () => {
        throw new Error('unexpected sign-in method store call');
      },
      email: { status: 'off' },
    };
  }
  const mobilePending = (signInHint: AuthorizationSignInHint): PendingAuthorization => ({
    ...pending('private_use_scheme'),
    signInHint,
  });

  it('starts the named provider without the chooser and returns to the request with the hint dropped', async () => {
    const request = mobileUrl({ provider: 'google' });
    const handoff = signInHandoff(
      { ...fakeSignIn().deps, methods: methodsWith(true, false) },
      null
    );
    const result = await handoff(
      new Request(request),
      mobilePending({ kind: 'provider', provider: 'google' })
    );
    if (result.status !== 'interaction') throw new Error('expected the provider redirect');
    expect(result.response.status).toBe(302);
    expect(result.response.headers.get('Cache-Control')).toBe('no-store');
    const location = new URL(result.response.headers.get('Location') ?? '/', ORIGIN);
    expect(location.pathname).toBe('/signin/oauth/google/start');
    const returnTo = location.searchParams.get('return_to');
    if (returnTo === null) throw new Error('expected a return target');
    const returned = new URL(returnTo, ORIGIN);
    const expected = new URL(request);
    expected.searchParams.delete('provider');
    expect(`${returned.pathname}${returned.search}`).toBe(`${expected.pathname}${expected.search}`);
    expect(returned.searchParams.has('provider')).toBe(false);
  });

  it('keeps the ordinary page for a browser that already holds a session', async () => {
    const live = session(0);
    const handoff = signInHandoff(
      { ...fakeSignIn({ readSession: async () => live }).deps, methods: methodsWith(true, false) },
      null
    );
    const result = await handoff(
      withCookie(mobileUrl({ provider: 'google' })),
      mobilePending({ kind: 'provider', provider: 'google' })
    );
    if (result.status !== 'interaction') throw new Error('expected the confirm page');
    expect(result.response.status).toBe(200);
    expect(result.response.headers.get('Location')).toBeNull();
    expect(await result.response.text()).toContain('id="confirm-app"');
  });

  it('shows the company SSO form over a live session, keeping the hint for a failed start', async () => {
    const live = session(0);
    const handoff = signInHandoff(
      { ...fakeSignIn({ readSession: async () => live }).deps, methods: methodsWith(false, true) },
      null
    );
    const result = await handoff(
      withCookie(mobileUrl({ sso: 'true', domain: 'acme.com' })),
      mobilePending({ kind: 'sso', domain: 'acme.com' })
    );
    if (result.status !== 'interaction') throw new Error('expected the sign-in page');
    expect(result.response.status).toBe(200);
    const html = await result.response.text();
    // The app asked for the company account, so the form comes before the session's confirm page.
    expect(html).toContain('Continue with your company account at acme.com.');
    expect(html).not.toContain('id="confirm-app"');
    const returnTo = /<input type="hidden" name="return_to" value="([^"]+)"/.exec(html)?.[1];
    if (returnTo === undefined) throw new Error('no return target');
    // A failed or cancelled start returns to this hinted request, so the form shows again; only a
    // completed sign-in drops the hint (src/signin/flows.ts `completedReturnPath`).
    const returned = new URL(returnTo.replaceAll('&amp;', '&'), ORIGIN);
    expect(returned.pathname).toBe('/authorize');
    expect(returned.searchParams.get('sso')).toBe('true');
    expect(returned.searchParams.get('domain')).toBe('acme.com');
  });

  it('keeps the ordinary page when the named provider is not served', async () => {
    const handoff = signInHandoff(
      { ...fakeSignIn().deps, methods: methodsWith(false, false) },
      null
    );
    const result = await handoff(
      new Request(mobileUrl({ provider: 'google' })),
      mobilePending({ kind: 'provider', provider: 'google' })
    );
    if (result.status !== 'interaction') throw new Error('expected the sign-in page');
    expect(result.response.status).toBe(200);
    expect(result.response.headers.get('Location')).toBeNull();
    expect(await result.response.text()).toContain('Sign in with a passkey');
  });

  it('shows the company domain of the SSO recovery hint on the ordinary page', async () => {
    const handoff = signInHandoff(
      { ...fakeSignIn().deps, methods: methodsWith(false, true) },
      null
    );
    const result = await handoff(
      new Request(mobileUrl({ sso: 'true', domain: 'example.com' })),
      mobilePending({ kind: 'sso', domain: 'example.com' })
    );
    if (result.status !== 'interaction') throw new Error('expected the sign-in page');
    const html = await result.response.text();
    expect(result.response.status).toBe(200);
    expect(html).toContain('Continue with your company account at example.com.');
    expect(html).toContain('placeholder="you@example.com"');
  });

  it('pre-fills the hinted address and keeps it for a failed start, dropping it on completion', async () => {
    const handoff = signInHandoff(
      { ...fakeSignIn().deps, methods: methodsWith(false, true) },
      null
    );
    const request = mobileUrl({ sso: 'true', login_hint: 'user@corp.example' });
    const result = await handoff(new Request(request), {
      ...mobilePending({ kind: 'sso', domain: 'corp.example' }),
      loginHint: 'user@corp.example',
    });
    if (result.status !== 'interaction') throw new Error('expected the sign-in page');
    const html = await result.response.text();
    expect(html).toContain('Continue with your company account at corp.example.');
    expect(html).toMatch(/<input id="sso-email" [^>]*value="user@corp\.example"/);
    const returnTo = /<input type="hidden" name="return_to" value="([^"]+)"/.exec(html)?.[1];
    if (returnTo === undefined) throw new Error('no return target');
    const hinted = returnTo.replaceAll('&amp;', '&');
    expect(new URL(hinted, ORIGIN).searchParams.get('login_hint')).toBe('user@corp.example');
    const completed = new URL(completedReturnPath(hinted), ORIGIN);
    expect(completed.searchParams.has('login_hint')).toBe(false);
    expect(completed.searchParams.has('sso')).toBe(false);
    expect(completed.searchParams.get('state')).toBe('mobile-state');
  });
});

describe('switch account', () => {
  const returnTo =
    '/authorize?client_id=kilo-cli&redirect_uri=http%3A%2F%2F127.0.0.1%3A4100%2Fcallback&response_type=code&scope=gateway%3Amodels.read&state=st&code_challenge=cc&code_challenge_method=S256&org=org-1';
  const switchRequest = async (
    fields: Record<string, string>,
    options: { cookie?: string; origin?: string } = { cookie: COOKIE }
  ) => {
    const store = fakeSignIn({
      endSession: async () => ({ feedEntries: entries, targets: [] }),
    });
    const { publish, batches } = recordingPublisher();
    const response = await handleOAuthRequest(
      pageForm(UTS_SWITCH_ACCOUNT_PATH, fields, options),
      UTS_SWITCH_ACCOUNT_PATH,
      oauthDeps(fakeGrants().access, { signIn: store.deps, publish })
    );
    return { response, store, batches };
  };
  const now = Date.now();
  const entries = [
    {
      kind: 'session' as const,
      id: crypto.randomUUID(),
      revokedBefore: null,
      revokedAt: now,
      expiresAt: now + 60_000,
    },
  ];

  it('ends the session, publishes its revocation and returns to the same authorization request', async () => {
    const { response, store, batches } = await switchRequest({
      return_to: returnTo,
      approval_session: await approvalSession(COOKIE),
    });
    expect(response?.status).toBe(303);
    expect(response?.headers.get('Location')).toBe(`${config.endpoints.issuer}${returnTo}`);
    expect(response?.headers.get('Cache-Control')).toBe('no-store');
    expect(response?.headers.get('Set-Cookie')).toBe(
      '__Host-uts_session=; Path=/; Max-Age=0; Secure; HttpOnly; SameSite=Lax'
    );
    expect(store.calls).toEqual([
      { method: 'endSession', input: [config.environment, await sha256(COOKIE)] },
    ]);
    expect(batches).toEqual([entries]);
  });

  it('ends no session for a form rendered for another session', async () => {
    const { response, store, batches } = await switchRequest(
      { return_to: returnTo, approval_session: await approvalSession(COOKIE) },
      { cookie: randomCredential() }
    );
    expect(response?.status).toBe(403);
    expect(response?.headers.get('Set-Cookie')).toBeNull();
    expect(store.calls).toEqual([]);
    expect(batches).toEqual([]);
    const missing = await switchRequest({ return_to: returnTo });
    expect(missing.response?.status).toBe(403);
    expect(missing.store.calls).toEqual([]);
  });

  it('refuses a GET and a cross-origin POST', async () => {
    const store = fakeSignIn();
    const deps = oauthDeps(fakeGrants().access, { signIn: store.deps });
    const get = await handleOAuthRequest(
      withCookie(`${config.endpoints.issuer}${UTS_SWITCH_ACCOUNT_PATH}`),
      UTS_SWITCH_ACCOUNT_PATH,
      deps
    );
    expect(get?.status).toBe(405);
    expect(get?.headers.get('Allow')).toBe('POST');
    const crossOrigin = await switchRequest(
      { return_to: returnTo, approval_session: await approvalSession(COOKIE) },
      { cookie: COOKIE, origin: 'https://other.example' }
    );
    expect(crossOrigin.response?.status).toBe(403);
    expect(crossOrigin.response?.headers.get('Set-Cookie')).toBeNull();
    expect(crossOrigin.store.calls).toEqual([]);
    expect(store.calls).toEqual([]);
  });

  it('never redirects off the issuer or outside its sign-in destinations', async () => {
    const binding = await approvalSession(COOKIE);
    for (const target of [
      'https://evil.example/authorize?x=1',
      '//evil.example/authorize',
      '/\\evil.example',
      '/signin/oauth/google/start',
    ]) {
      const { response } = await switchRequest({ return_to: target, approval_session: binding });
      expect(response?.status).toBe(303);
      expect(response?.headers.get('Location')).toBe(`${config.endpoints.issuer}/signin/done`);
    }
  });

  it('keeps the session cookie for retry when its revocation cannot be published', async () => {
    const store = fakeSignIn({ endSession: async () => ({ feedEntries: [], targets: [] }) });
    const { publish } = recordingPublisher('unpublished');
    const binding = await approvalSession(COOKIE);
    const response = await handleOAuthRequest(
      pageForm(
        UTS_SWITCH_ACCOUNT_PATH,
        { return_to: returnTo, approval_session: binding },
        { cookie: COOKIE }
      ),
      UTS_SWITCH_ACCOUNT_PATH,
      oauthDeps(fakeGrants().access, { signIn: store.deps, publish })
    );
    expect(response?.status).toBe(503);
    expect(response?.headers.get('Set-Cookie')).toBeNull();
    const html = (await response?.text()) ?? '';
    expect(html).toContain(`name="approval_session" value="${binding}"`);
    expect(html).toContain(`name="return_to" value="${returnTo.replaceAll('&', '&amp;')}"`);
  });

  it('offers no switch form without a session or for a request too long to return to', async () => {
    const long = `${config.endpoints.issuer}${returnTo}&state=${'s'.repeat(4096)}`;
    expect(await switchAccountFor(withCookie(long))).toBeUndefined();
    const anonymous = new Request(`${config.endpoints.issuer}${returnTo}`);
    expect(await switchAccountFor(anonymous)).toBeUndefined();
    expect(
      await switchAccountFor(withCookie(`${config.endpoints.issuer}${returnTo}&choose_method=1`))
    ).toEqual({ returnTo, approvalSession: await approvalSession(COOKIE) });
  });

  it("offers the switch form on the confirm page, returning to the page's own request", async () => {
    const live = { ...session(0), primaryEmail: 'person@example.test' };
    const handoff = signInHandoff(fakeSignIn({ readSession: async () => live }).deps, null);
    const requested = returnTo.replace('&org=org-1', '');
    const result = await handoff(withCookie(`${config.endpoints.issuer}${requested}`), pending());
    if (result.status !== 'interaction') throw new Error('expected the confirm page');
    const html = await result.response.text();
    expect(html).toContain('id="confirm-app"');
    expect(html).toContain(`<form method="post" action="${UTS_SWITCH_ACCOUNT_PATH}"`);
    const form =
      /id="switch-account-form">\n<input type="hidden" name="return_to" value="([^"]+)">\n<input type="hidden" name="approval_session" value="([^"]+)">/.exec(
        html
      );
    expect(form?.[1]?.replaceAll('&amp;', '&')).toBe(requested);
    expect(form?.[2]).toBe(await approvalSession(COOKIE));
  });
});
