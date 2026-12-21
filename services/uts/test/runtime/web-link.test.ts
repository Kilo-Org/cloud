import type { UtsSignInLinkRequest, UtsSignInLinkResponse } from '@kilocode/uts-contracts';
import { describe, expect, it, vi } from 'vitest';
import { type SignInMethods, finishFlow, flowCookieName } from '../../src/signin/flows';
import { appLinkReturnTo, sealLinkHandoff } from '../../src/signin/link-handoff';
import { appOriginOf } from '../../src/signin/pages';
import { readSignInConfig } from '../../src/signin/providers/config';
import { handleProviderRequest } from '../../src/signin/providers/routes';
import type {
  ClaimWebLinkInput,
  ClaimWebLinkResult,
  CompleteFlowResult,
  ProviderIdentity,
  ProviderSignInStore,
  StartFlowInput,
  StartFlowResult,
} from '../../src/signin/providers/store';
import { SESSION_COOKIE } from '../../src/signin/session';
import { sha256 } from '../../src/token/credentials';
import { signInInput } from '../secrets-support';
import { config } from './test-env';

/**
 * A `kilo-web` link of a sign-in method through UTS: the sealed `method-add` handoff starts the
 * provider flow only for its own provider and only inside its window, and the callback of a
 * Web-managed account asks Web to attach the identity for the account the claim names, then
 * returns to the app page with the matching `/connected-accounts` answer.
 */

const ISSUER = config.endpoints.issuer;
const APP_ORIGIN = appOriginOf(config.environment) ?? '';
const SESSION_ID = crypto.randomUUID();
const GATE_PASS_ID = crypto.randomUUID();
const ACCOUNT_ID = 'web-account-1';
const ISSUER_SESSION_TOKEN = 'U'.repeat(43);

const settings = readSignInConfig(
  signInInput({
    SIGNIN_GOOGLE_CLIENT_ID: 'google-client',
    SIGNIN_GOOGLE_CLIENT_SECRET: 'google-secret',
    SIGNIN_EMAIL_HASH_KEY: 'A'.repeat(43),
  }),
  config
);
if (settings.emailHashKey.status !== 'on') throw new Error('the seal key must be configured');
const SEAL_KEY = settings.emailHashKey.hashKey;

const unexpected = async (): Promise<never> => {
  throw new Error('unexpected store call');
};

type Fixture = {
  startFlow?: (input: StartFlowInput) => Promise<StartFlowResult>;
  claimWebLink?: (input: ClaimWebLinkInput) => Promise<ClaimWebLinkResult>;
  completeFlow?: () => Promise<CompleteFlowResult>;
  link?: (input: UtsSignInLinkRequest) => Promise<UtsSignInLinkResponse>;
  returnPath?: string;
};

function methodsWith(fixture: Fixture) {
  const startFlow = vi.fn<(input: StartFlowInput) => Promise<StartFlowResult>>(
    fixture.startFlow ?? unexpected
  );
  const claimWebLink = vi.fn<(input: ClaimWebLinkInput) => Promise<ClaimWebLinkResult>>(
    fixture.claimWebLink ?? unexpected
  );
  const completeFlow = vi.fn<() => Promise<CompleteFlowResult>>(fixture.completeFlow ?? unexpected);
  const link = vi.fn<(input: UtsSignInLinkRequest) => Promise<UtsSignInLinkResponse>>(
    fixture.link ?? unexpected
  );
  const store: ProviderSignInStore = {
    startFlow,
    readFlow: async () => ({
      intent: 'link',
      returnTo: appLinkReturnTo(fixture.returnPath ?? '/connected-accounts'),
      connection: null,
      organization: null,
      appOrganizationId: null,
    }),
    reserveExchangeAttempt: async () => true,
    consumeFlow: unexpected,
    readRenewalSession: async () => null,
    completeFlow,
    claimWebLink,
    localSignInOwner: unexpected,
    startEmail: unexpected,
    settleEmailStart: unexpected,
    verifyEmailCode: unexpected,
    readRecoveryDeadline: unexpected,
    finishResolvedEmail: unexpected,
    completeEmailLink: unexpected,
    readEmailLink: unexpected,
    beginSignUp: unexpected,
    readSignUp: unexpected,
    consumeSignUp: unexpected,
    completeSignUp: unexpected,
  };
  const methods: SignInMethods = {
    config,
    settings,
    store: work => work(store),
    email: { status: 'off' },
    emailHashKey: SEAL_KEY,
    link,
  };
  return { methods, startFlow, claimWebLink, completeFlow, link };
}

async function handoff(
  overrides: { provider?: 'google' | 'github'; returnPath?: string; nowMs?: number } = {}
) {
  const { sealed } = await sealLinkHandoff(
    SEAL_KEY,
    {
      gatePassId: GATE_PASS_ID,
      sessionId: SESSION_ID,
      accountId: ACCOUNT_ID,
      provider: overrides.provider ?? 'google',
      returnPath: overrides.returnPath ?? '/connected-accounts',
    },
    overrides.nowMs ?? Date.now()
  );
  return sealed;
}

function start(
  sealed: string,
  options: { cookie?: string | null; returnTo?: string } = {}
): Request {
  const url = new URL('/signin/oauth/google/start', ISSUER);
  url.searchParams.set('intent', 'link');
  url.searchParams.set('handoff', sealed);
  if (options.returnTo !== undefined) url.searchParams.set('return_to', options.returnTo);
  const cookie = options.cookie === undefined ? ISSUER_SESSION_TOKEN : options.cookie;
  return new Request(url, {
    headers: {
      'Sec-Fetch-Mode': 'navigate',
      'Sec-Fetch-Dest': 'document',
      'CF-Connecting-IP': `203.0.113.${Math.floor(Math.random() * 200) + 1}`,
      ...(cookie === null ? {} : { Cookie: `${SESSION_COOKIE}=${cookie}` }),
    },
  });
}

const failedRedirect = (returnPath = '/connected-accounts') =>
  `${APP_ORIGIN}${returnPath}?error=LINKING-FAILED`;

describe('the link start of a sealed method-add handoff', () => {
  it('starts one link flow bound to the handoff’s pass, session, account and app page', async () => {
    const { methods, startFlow } = methodsWith({
      startFlow: async () => ({ outcome: 'started', workosConnectionId: null }),
    });
    const response = await handleProviderRequest(
      start(await handoff({ returnPath: '/app-shell/connected-accounts' })),
      '/signin/oauth/google/start',
      methods
    );
    expect(response?.status).toBe(303);
    expect(new URL(response?.headers.get('Location') ?? '').hostname).toBe('accounts.google.com');
    expect(response?.headers.get('Set-Cookie')).toContain('HttpOnly');
    expect(startFlow).toHaveBeenCalledTimes(1);
    expect(startFlow.mock.calls[0][0]).toMatchObject({
      provider: 'google',
      intent: {
        kind: 'web_link',
        sessionId: SESSION_ID,
        accountId: ACCOUNT_ID,
        gatePassId: GATE_PASS_ID,
        sessionTokenHash: await sha256(ISSUER_SESSION_TOKEN),
      },
      returnTo: appLinkReturnTo('/app-shell/connected-accounts'),
    });
  });

  it('refuses a handoff opened without the browser issuer session cookie (link CSRF defense)', async () => {
    const { methods, startFlow } = methodsWith({});
    const response = await handleProviderRequest(
      start(await handoff({ returnPath: '/app-shell/connected-accounts' }), { cookie: null }),
      '/signin/oauth/google/start',
      methods
    );
    expect(response?.status).toBe(303);
    expect(response?.headers.get('Location')).toBe(failedRedirect('/app-shell/connected-accounts'));
    expect(response?.headers.get('Set-Cookie')).toBeNull();
    expect(startFlow).not.toHaveBeenCalled();
  });

  it('preserves validated return_to page when handoff verification fails', async () => {
    const { methods, startFlow } = methodsWith({});
    const response = await handleProviderRequest(
      start('not-a-handoff', { returnTo: '/app-shell/connected-accounts' }),
      '/signin/oauth/google/start',
      methods
    );
    expect(response?.status).toBe(303);
    expect(response?.headers.get('Location')).toBe(failedRedirect('/app-shell/connected-accounts'));
    expect(startFlow).not.toHaveBeenCalled();
  });

  it('accepts max-length handoff claims and small cross-isolate clock skew', async () => {
    const { methods, startFlow } = methodsWith({
      startFlow: async () => ({ outcome: 'started', workosConnectionId: null }),
    });
    const maxReturnPath = `/${'a'.repeat(511)}`;
    const { sealed } = await sealLinkHandoff(
      SEAL_KEY,
      {
        gatePassId: GATE_PASS_ID,
        sessionId: SESSION_ID,
        accountId: 'u'.repeat(255),
        provider: 'google',
        returnPath: maxReturnPath,
      },
      Date.now() + 2_000
    );
    const response = await handleProviderRequest(
      start(sealed),
      '/signin/oauth/google/start',
      methods
    );
    expect(response?.status).toBe(303);
    expect(startFlow).toHaveBeenCalledTimes(1);
  });

  it.each([
    [
      'an altered handoff',
      async () => {
        const s = await handoff();
        return `${s.slice(0, 10)}${s[10] === 'A' ? 'B' : 'A'}${s.slice(11)}`;
      },
    ],
    ['an expired handoff', async () => await handoff({ nowMs: Date.now() - 121_000 })],
    ['a handoff for another provider', async () => await handoff({ provider: 'github' })],
    ['a handoff with no seal', async () => 'not-a-handoff'],
  ])('refuses %s before any statement and returns to the app', async (_name, sealed) => {
    const { methods, startFlow } = methodsWith({});
    const response = await handleProviderRequest(
      start(await sealed()),
      '/signin/oauth/google/start',
      methods
    );
    expect(response?.status).toBe(303);
    expect(response?.headers.get('Location')).toBe(failedRedirect());
    expect(response?.headers.get('Set-Cookie')).toBeNull();
    expect(startFlow).not.toHaveBeenCalled();
  });

  it('returns to the handoff’s page when the pass is spent or the session ended', async () => {
    for (const outcome of ['gate_required', 'no_session'] as const) {
      const { methods } = methodsWith({ startFlow: async () => ({ outcome }) });
      const response = await handleProviderRequest(
        start(await handoff({ returnPath: '/app-shell/connected-accounts' })),
        '/signin/oauth/google/start',
        methods
      );
      expect(response?.headers.get('Location')).toBe(
        failedRedirect('/app-shell/connected-accounts')
      );
    }
  });
});

describe('the callback of a kilo-web link', () => {
  const state = 'S'.repeat(43);
  const identity: ProviderIdentity = {
    subject: 'google-subject-1',
    email: 'person@example.com',
    emailProven: true,
    workosConnectionId: null,
    workosOrganizationId: null,
    profile: { clientId: 'google-client', name: 'Person', hostedDomain: 'example.com' },
  };
  async function callback(methods: SignInMethods, proved: ProviderIdentity = identity) {
    const cookie = flowCookieName(await sha256(state));
    return await finishFlow(
      new Request(`${ISSUER}/signin/oauth/google/callback?code=c&state=${state}`, {
        headers: { Cookie: `${cookie}=${'B'.repeat(43)}`, 'CF-Connecting-IP': '203.0.113.9' },
      }),
      methods,
      'google',
      state,
      async () => ({ status: 'ok', identity: proved })
    );
  }
  const claimed = async (): Promise<ClaimWebLinkResult> => ({
    outcome: 'claimed',
    accountId: ACCOUNT_ID,
    returnTo: appLinkReturnTo('/connected-accounts'),
  });

  it('asks Web to link the claimed account with the provider’s proof, then returns linked', async () => {
    const { methods, link, claimWebLink, completeFlow } = methodsWith({
      claimWebLink: claimed,
      link: async () => ({ outcome: 'linked' }),
    });
    const response = await callback(methods);
    expect(response.status).toBe(303);
    expect(response.headers.get('Location')).toBe(`${APP_ORIGIN}/connected-accounts?linked=google`);
    expect(response.headers.get('Set-Cookie')).toContain('Max-Age=0');
    expect(claimWebLink.mock.calls[0][0]).toMatchObject({
      provider: 'google',
      subject: 'google-subject-1',
      verifiedEmail: 'person@example.com',
    });
    expect(link).toHaveBeenCalledWith({
      accountId: ACCOUNT_ID,
      provider: 'google',
      subject: 'google-subject-1',
      email: 'person@example.com',
      emailVerified: true,
      clientId: 'google-client',
      observedAt: expect.any(String),
      clientIp: '203.0.113.9',
      name: 'Person',
      hostedDomain: 'example.com',
    });
    expect(completeFlow).not.toHaveBeenCalled();
  });

  it('sends the provider’s unproven address as unverified and keeps no verified address', async () => {
    const { methods, link, claimWebLink } = methodsWith({
      claimWebLink: claimed,
      link: async () => ({ outcome: 'linked' }),
    });
    await callback(methods, { ...identity, emailProven: false });
    expect(claimWebLink.mock.calls[0][0]).toMatchObject({ verifiedEmail: null });
    expect(link.mock.calls[0][0]).toMatchObject({ emailVerified: false });
  });

  it.each([
    ['method_in_use', 'ACCOUNT-ALREADY-LINKED'],
    ['provider_already_linked', 'PROVIDER-ALREADY-LINKED'],
    ['sso_required', 'SIGN-IN-METHOD-SSO-REQUIRED'],
    ['refused', 'LINKING-FAILED'],
  ] as const)('returns Web’s %s answer as the %s error', async (outcome, error) => {
    const { methods } = methodsWith({ claimWebLink: claimed, link: async () => ({ outcome }) });
    const response = await callback(methods);
    expect(response.status).toBe(303);
    expect(response.headers.get('Location')).toBe(
      `${APP_ORIGIN}/connected-accounts?error=${error}`
    );
    expect(response.headers.get('Set-Cookie')).toContain('Max-Age=0');
  });

  it('shows a retryable page that leads back to the app when Web asks for a retry', async () => {
    const { methods } = methodsWith({
      claimWebLink: claimed,
      link: async () => ({ outcome: 'retry' }),
    });
    const response = await callback(methods);
    expect(response.status).toBe(503);
    expect(response.headers.get('Retry-After')).toBe('2');
    expect(await response.text()).toContain(`href="${APP_ORIGIN}/connected-accounts"`);
  });

  it('never calls Web when the claim finds no live session or open pass', async () => {
    for (const outcome of ['no_session', 'gate_required'] as const) {
      const { methods, link } = methodsWith({
        claimWebLink: async () => ({ outcome, returnTo: appLinkReturnTo('/connected-accounts') }),
      });
      const response = await callback(methods);
      expect(response.headers.get('Location')).toBe(failedRedirect());
      expect(link).not.toHaveBeenCalled();
    }
  });

  it('links an account UTS manages itself through its own statement and returns to the app', async () => {
    const { methods, link, completeFlow } = methodsWith({
      claimWebLink: async () => ({ outcome: 'local' }),
      completeFlow: async () => ({
        outcome: 'linked',
        returnTo: appLinkReturnTo('/connected-accounts'),
      }),
    });
    const response = await callback(methods);
    expect(response.headers.get('Location')).toBe(`${APP_ORIGIN}/connected-accounts?linked=google`);
    expect(completeFlow).toHaveBeenCalledTimes(1);
    expect(link).not.toHaveBeenCalled();
  });
});
