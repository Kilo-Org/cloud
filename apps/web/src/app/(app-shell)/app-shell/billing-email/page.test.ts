import { afterAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type * as SessionModule from '@/lib/app-shell/session';
import type * as UserServerModule from '@kilocode/web-shared/lib/user/server';
import type * as StripeClientModule from '@kilocode/web-shared/lib/stripe-client';
import type * as SentryModule from '@sentry/nextjs';
import type * as ActionsModule from './actions';
import type * as PageModule from './page';
import { shellUser } from '@/tests/helpers/shell-user.helper';

const mockHeaders = jest.fn<() => Promise<Headers>>();
const mockLoadBillingEmail = jest.fn<() => Promise<unknown>>();

jest.mock('next/headers', () => ({ headers: () => mockHeaders() }));
jest.mock('@/lib/app-shell/session', () => ({
  readActiveAppShellSession: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/user/server', () => ({
  getUserFromSessionForCredentialIssuance: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/stripe-client', () => ({
  getStripeClient: jest.fn(),
  isMissingStripeCustomerError: jest.fn((error: unknown) => {
    if (!error || typeof error !== 'object') return false;
    return 'code' in error && (error as { code?: unknown }).code === 'resource_missing';
  }),
  isStripeApiSkipped: jest.fn(() => false),
}));
jest.mock('@sentry/nextjs', () => ({ captureException: jest.fn() }));
jest.mock('./actions', () => ({
  loadBillingEmail: () => mockLoadBillingEmail(),
  updateBillingEmail: jest.fn(),
}));
jest.mock('./billing-email-panel', () => {
  const ReactActual = jest.requireActual('react') as typeof React;
  return {
    BillingEmailPanel: jest.fn((props: Record<string, unknown>) =>
      ReactActual.createElement('output', {
        'data-panel': 'billing-email',
        'data-email': String(props.initialEmail),
        'data-can-edit': String(props.canEdit),
      })
    ),
  };
});
jest.mock('../components/shell-outcome', () => {
  const ReactActual = jest.requireActual('react') as typeof React;
  return {
    ShellOutcome: ({
      kind,
      title,
      description,
    }: {
      kind: string;
      title: string;
      description: string;
    }) => ReactActual.createElement('output', { 'data-outcome': kind }, `${title}: ${description}`),
  };
});

const { readActiveAppShellSession } =
  jest.requireMock<typeof SessionModule>('@/lib/app-shell/session');
const { getUserFromSessionForCredentialIssuance } = jest.requireMock<typeof UserServerModule>(
  '@kilocode/web-shared/lib/user/server'
);
const { getStripeClient, isMissingStripeCustomerError, isStripeApiSkipped } = jest.requireMock<
  typeof StripeClientModule
>('@kilocode/web-shared/lib/stripe-client');
const { captureException } = jest.requireMock<typeof SentryModule>('@sentry/nextjs');
const { BillingEmailPanel } = jest.requireMock<{
  BillingEmailPanel: jest.Mock<(props: Record<string, unknown>) => React.ReactNode>;
}>('./billing-email-panel');
const actions = jest.requireActual<typeof ActionsModule>('./actions');
const AppShellBillingEmailPage = jest.requireActual<typeof PageModule>('./page').default;

const mockActiveSession = jest.mocked(readActiveAppShellSession);
const mockGetAuth = jest.mocked(getUserFromSessionForCredentialIssuance);
const mockGetStripeClient = jest.mocked(getStripeClient);
const mockIsMissingStripeCustomerError = jest.mocked(isMissingStripeCustomerError);
const mockIsStripeApiSkipped = jest.mocked(isStripeApiSkipped);
const mockCaptureException = jest.mocked(captureException);

const USER_ID = '00000000-0000-4000-8000-000000000001';
const USER = shellUser(USER_ID);
const STRIPE_RETRIEVE = jest.fn<(...args: unknown[]) => Promise<unknown>>();
const STRIPE_UPDATE = jest.fn<(...args: unknown[]) => Promise<unknown>>();

const previousReact = Reflect.get(globalThis, 'React');
Reflect.set(globalThis, 'React', React);

let requestHeaders: Headers;

function activeSession(user = USER) {
  return {
    session: { userId: user.id, webSessionBinding: null, utsSessionId: 'uts-session' },
    user,
  };
}

function utsAuth(user = USER) {
  return {
    user,
    browserSessionFamily: 'uts',
    authFailedResponse: null,
  };
}

async function renderPage(): Promise<string> {
  return renderToStaticMarkup(await AppShellBillingEmailPage());
}

beforeEach(() => {
  jest.clearAllMocks();
  requestHeaders = new Headers({ cookie: 'kilo_session=browser-cookie' });
  mockHeaders.mockResolvedValue(requestHeaders);
  mockActiveSession.mockResolvedValue(activeSession() as never);
  mockGetAuth.mockResolvedValue(utsAuth() as never);
  mockLoadBillingEmail.mockResolvedValue({
    status: 'ready',
    email: 'billing@example.com',
    canEdit: true,
  });
  mockGetStripeClient.mockResolvedValue({
    customers: {
      retrieve: STRIPE_RETRIEVE,
      update: STRIPE_UPDATE,
    },
  } as never);
  mockIsMissingStripeCustomerError.mockImplementation(error => {
    if (!error || typeof error !== 'object') return false;
    return 'code' in error && (error as { code?: unknown }).code === 'resource_missing';
  });
  mockIsStripeApiSkipped.mockReturnValue(false);
  STRIPE_RETRIEVE.mockReset();
  STRIPE_RETRIEVE.mockResolvedValue({ deleted: false, email: 'stripe-billing@example.com' });
  STRIPE_UPDATE.mockReset();
  STRIPE_UPDATE.mockResolvedValue({});
});

afterAll(() => {
  if (previousReact === undefined) Reflect.deleteProperty(globalThis, 'React');
  else Reflect.set(globalThis, 'React', previousReact);
});

describe('AppShellBillingEmailPage', () => {
  it('renders the billing email panel for a matching UTS browser session', async () => {
    const html = await renderPage();

    expect(html).toContain('data-panel="billing-email"');
    expect(html).toContain('data-email="billing@example.com"');
    expect(html).toContain('data-can-edit="true"');
    expect(mockGetAuth).toHaveBeenCalledWith({ requestHeaders });
    expect(mockLoadBillingEmail).toHaveBeenCalledTimes(1);
    expect(BillingEmailPanel).toHaveBeenCalledTimes(1);
    expect(BillingEmailPanel.mock.calls[0]?.[0]).toMatchObject({
      initialEmail: 'billing@example.com',
      canEdit: true,
    });
  });

  it('renders the read-only panel when the load reports no editable billing profile', async () => {
    mockLoadBillingEmail.mockResolvedValue({
      status: 'ready',
      email: USER.google_user_email,
      canEdit: false,
    });

    const html = await renderPage();

    expect(html).toContain('data-panel="billing-email"');
    expect(html).toContain('data-can-edit="false"');
  });

  it('reads request headers before async session I/O', async () => {
    let phase: 'render' | 'after' = 'render';
    mockHeaders.mockImplementation(async () => {
      if (phase === 'after') throw new Error('headers() called during after()');
      return requestHeaders;
    });
    mockActiveSession.mockImplementation(async () => {
      phase = 'after';
      return activeSession() as never;
    });

    await renderPage();

    expect(mockHeaders).toHaveBeenCalledTimes(1);
    expect(mockGetAuth).toHaveBeenCalledWith({ requestHeaders });
  });

  it('keeps a retry message when the browser session cannot be checked', async () => {
    mockGetAuth.mockResolvedValue({
      user: null,
      sessionCheckUnavailable: { retryAfterSeconds: 7 },
    } as never);

    const html = await renderPage();

    expect(html).toContain('role="status"');
    expect(html).toContain('Try again in 7 seconds.');
    expect(html).not.toContain('data-panel="billing-email"');
    expect(mockLoadBillingEmail).not.toHaveBeenCalled();
    expect(BillingEmailPanel).not.toHaveBeenCalled();
  });

  it('fails closed when the shell session is missing', async () => {
    mockActiveSession.mockResolvedValue(null);

    const html = await renderPage();

    expect(html).toContain('data-outcome="failure"');
    expect(html).not.toContain('data-panel="billing-email"');
    expect(mockGetAuth).not.toHaveBeenCalled();
    expect(mockLoadBillingEmail).not.toHaveBeenCalled();
    expect(BillingEmailPanel).not.toHaveBeenCalled();
  });

  it('fails closed when the browser session belongs to another user', async () => {
    mockGetAuth.mockResolvedValue(
      utsAuth(shellUser('00000000-0000-4000-8000-000000000002')) as never
    );

    const html = await renderPage();

    expect(html).toContain('data-outcome="failure"');
    expect(html).not.toContain('data-panel="billing-email"');
    expect(mockLoadBillingEmail).not.toHaveBeenCalled();
    expect(BillingEmailPanel).not.toHaveBeenCalled();
  });

  it('fails closed when the browser session is not a UTS session', async () => {
    mockGetAuth.mockResolvedValue({
      user: USER,
      browserSessionFamily: undefined,
    } as never);

    const html = await renderPage();

    expect(html).toContain('data-outcome="failure"');
    expect(html).not.toContain('data-panel="billing-email"');
    expect(mockLoadBillingEmail).not.toHaveBeenCalled();
    expect(BillingEmailPanel).not.toHaveBeenCalled();
  });

  it('renders a retry message when the server load cannot check the session', async () => {
    mockLoadBillingEmail.mockResolvedValue({
      status: 'unavailable',
      retryAfterSeconds: null,
    });

    const html = await renderPage();

    expect(html).toContain('role="status"');
    expect(html).toContain('Try again in a moment.');
    expect(html).not.toContain('data-panel="billing-email"');
    expect(BillingEmailPanel).not.toHaveBeenCalled();
  });

  it('fails closed when the server load reports a signed-out session', async () => {
    mockLoadBillingEmail.mockResolvedValue({ status: 'signed-out' });

    const html = await renderPage();

    expect(html).toContain('data-outcome="failure"');
    expect(html).not.toContain('data-panel="billing-email"');
    expect(BillingEmailPanel).not.toHaveBeenCalled();
  });
});

describe('billing email server actions', () => {
  it('loads the Stripe customer email for a matching UTS browser session', async () => {
    const result = await actions.loadBillingEmail();

    expect(result).toEqual({
      status: 'ready',
      email: 'stripe-billing@example.com',
      canEdit: true,
    });
    expect(STRIPE_RETRIEVE).toHaveBeenCalledWith(USER.stripe_customer_id);
  });

  it('falls back to the login email and read-only when the user has no Stripe customer', async () => {
    const userWithoutCustomer = { ...USER, stripe_customer_id: '' };
    mockActiveSession.mockResolvedValue(activeSession(userWithoutCustomer) as never);
    mockGetAuth.mockResolvedValue(utsAuth(userWithoutCustomer) as never);

    const result = await actions.loadBillingEmail();

    expect(result).toEqual({
      status: 'ready',
      email: userWithoutCustomer.google_user_email,
      canEdit: false,
    });
    expect(mockGetStripeClient).not.toHaveBeenCalled();
    expect(STRIPE_RETRIEVE).not.toHaveBeenCalled();
  });

  it('falls back to the login email when the Stripe customer is missing', async () => {
    STRIPE_RETRIEVE.mockRejectedValue({ code: 'resource_missing' });

    const result = await actions.loadBillingEmail();

    expect(result).toEqual({
      status: 'ready',
      email: USER.google_user_email,
      canEdit: true,
    });
    expect(mockCaptureException).not.toHaveBeenCalled();
  });

  it('captures a Stripe read failure and falls back to the login email', async () => {
    const failure = new Error('Stripe read failed');
    STRIPE_RETRIEVE.mockRejectedValue(failure);

    const result = await actions.loadBillingEmail();

    expect(result).toEqual({
      status: 'ready',
      email: USER.google_user_email,
      canEdit: true,
    });
    expect(mockCaptureException).toHaveBeenCalledWith(
      failure,
      expect.objectContaining({ tags: { section: 'billing-email', step: 'read' } })
    );
  });

  it('refuses a load when the shell session is missing', async () => {
    mockActiveSession.mockResolvedValue(null);

    await expect(actions.loadBillingEmail()).resolves.toEqual({ status: 'signed-out' });
    expect(mockGetStripeClient).not.toHaveBeenCalled();
  });

  it('refuses a load when the browser session is not a matching UTS session', async () => {
    mockGetAuth.mockResolvedValue({
      user: USER,
      browserSessionFamily: undefined,
    } as never);

    await expect(actions.loadBillingEmail()).resolves.toEqual({ status: 'signed-out' });
    expect(mockGetStripeClient).not.toHaveBeenCalled();
  });

  it('does not read Stripe when the Authorization header is present', async () => {
    requestHeaders = new Headers({ authorization: 'Bearer browser-token' });
    mockHeaders.mockResolvedValue(requestHeaders);

    await expect(actions.loadBillingEmail()).resolves.toEqual({ status: 'signed-out' });
    expect(mockActiveSession).not.toHaveBeenCalled();
    expect(mockGetStripeClient).not.toHaveBeenCalled();
  });

  it('returns the retry wait when the session check is unavailable', async () => {
    mockGetAuth.mockResolvedValue({
      user: null,
      sessionCheckUnavailable: { retryAfterSeconds: 9 },
    } as never);

    await expect(actions.loadBillingEmail()).resolves.toEqual({
      status: 'unavailable',
      retryAfterSeconds: 9,
    });
    expect(mockGetStripeClient).not.toHaveBeenCalled();
  });

  it('updates the Stripe billing email for a matching UTS browser session', async () => {
    const result = await actions.updateBillingEmail({ email: '  new-billing@example.com  ' });

    expect(result).toEqual({ ok: true, email: 'new-billing@example.com' });
    expect(STRIPE_UPDATE).toHaveBeenCalledWith(USER.stripe_customer_id, {
      email: 'new-billing@example.com',
      metadata: { send_billing_email: 'true' },
    });
  });

  it('rejects an invalid email before reading the session or Stripe', async () => {
    const result = await actions.updateBillingEmail({ email: 'not-an-email' });

    expect(result).toEqual({ ok: false, error: 'Enter a valid billing email address.' });
    expect(mockActiveSession).not.toHaveBeenCalled();
    expect(mockGetStripeClient).not.toHaveBeenCalled();
    expect(STRIPE_UPDATE).not.toHaveBeenCalled();
  });

  it('refuses an update when the Authorization header is present', async () => {
    requestHeaders = new Headers({ authorization: 'Bearer browser-token' });
    mockHeaders.mockResolvedValue(requestHeaders);

    const result = await actions.updateBillingEmail({ email: 'new-billing@example.com' });

    expect(result).toEqual({
      ok: false,
      error: "This page's session has ended. Close this window and start again from the Kilo App.",
    });
    expect(mockActiveSession).not.toHaveBeenCalled();
    expect(STRIPE_UPDATE).not.toHaveBeenCalled();
  });

  it('refuses an update when the shell session is missing', async () => {
    mockActiveSession.mockResolvedValue(null);

    const result = await actions.updateBillingEmail({ email: 'new-billing@example.com' });

    expect(result.ok).toBe(false);
    expect(STRIPE_UPDATE).not.toHaveBeenCalled();
  });

  it('refuses an update when the browser session is not a matching UTS session', async () => {
    mockGetAuth.mockResolvedValue({
      user: shellUser('00000000-0000-4000-8000-000000000002'),
      browserSessionFamily: 'uts',
    } as never);

    const result = await actions.updateBillingEmail({ email: 'new-billing@example.com' });

    expect(result.ok).toBe(false);
    expect(STRIPE_UPDATE).not.toHaveBeenCalled();
  });

  it('refuses an update when the user has no Stripe customer', async () => {
    const userWithoutCustomer = { ...USER, stripe_customer_id: '' };
    mockActiveSession.mockResolvedValue(activeSession(userWithoutCustomer) as never);
    mockGetAuth.mockResolvedValue(utsAuth(userWithoutCustomer) as never);

    const result = await actions.updateBillingEmail({ email: 'new-billing@example.com' });

    expect(result).toEqual({
      ok: false,
      error: 'This account has no billing profile to update.',
    });
    expect(mockGetStripeClient).not.toHaveBeenCalled();
    expect(STRIPE_UPDATE).not.toHaveBeenCalled();
  });

  it('captures a Stripe update failure and returns an error', async () => {
    const failure = new Error('Stripe update failed');
    STRIPE_UPDATE.mockRejectedValue(failure);

    const result = await actions.updateBillingEmail({ email: 'new-billing@example.com' });

    expect(result).toEqual({
      ok: false,
      error: 'Could not update billing email. Try again.',
    });
    expect(mockCaptureException).toHaveBeenCalledWith(
      failure,
      expect.objectContaining({ tags: { section: 'billing-email', step: 'update' } })
    );
  });
});
