import * as React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { HydrationBoundary, QueryClient, hydrate } from '@tanstack/react-query';
import { createTRPCOptionsProxy } from '@trpc/tanstack-react-query';
import { TRPCError } from '@trpc/server';
import { createTRPCContext } from '@kilocode/web-shared/lib/trpc/init';
import * as Sentry from '@sentry/nextjs';

// @swc/jest compiles JSX with the classic runtime, and the page imports no
// React default, so its `React.createElement` calls need React on the global.
Object.assign(globalThis, { React });

jest.mock('next/navigation', () => ({
  redirect: jest.fn((url: string) => {
    throw new Error(`NEXT_REDIRECT:${url}`);
  }),
}));

jest.mock('@kilocode/web-shared/lib/user/server', () => ({
  getUserFromAuth: jest.fn(),
}));

jest.mock('./_components/SlackGetStartedFlow', () => ({
  SlackGetStartedFlow: () => null,
}));

jest.mock('@kilocode/web-shared/lib/trpc/init', () => ({ createTRPCContext: jest.fn() }));

jest.mock('@/routers/root-router', () => ({ rootRouter: {} }));

jest.mock('@sentry/nextjs', () => ({ captureException: jest.fn() }));

jest.mock('@trpc/tanstack-react-query', () => ({
  createTRPCOptionsProxy: jest.fn(() => ({
    organizations: {
      list: { queryOptions: () => ({ queryKey: ['organizations'], queryFn: () => [] }) },
    },
  })),
}));

jest.mock('@/components/auth/SignInForm', () => ({
  SignInForm: () => null,
}));

jest.mock('@/components/auth/AuthPageLayout', () => ({
  AuthPageLayout: ({ children }: { children: React.ReactNode }) => children,
}));

import { redirect } from 'next/navigation';
import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import { SignInForm } from '@/components/auth/SignInForm';
import { GetStartedPage } from '@/components/auth/GetStartedPage';
import { SlackGetStartedFlow } from './_components/SlackGetStartedFlow';
import GetStartedSlackPage from './page';

const mockedRedirect = jest.mocked(redirect);
const mockedGetUserFromAuth = jest.mocked(getUserFromAuth);

function renderPage(searchParams: Record<string, string> = {}) {
  return GetStartedSlackPage({ searchParams: Promise.resolve(searchParams) });
}

type TestElementProps = { children?: React.ReactNode; [key: string]: unknown };

function findElement(
  node: React.ReactNode,
  type: unknown
): React.ReactElement<TestElementProps> | undefined {
  if (!React.isValidElement<TestElementProps>(node)) return undefined;
  if (node.type === type) return node;

  let found: React.ReactElement<TestElementProps> | undefined;
  React.Children.forEach(node.props.children, child => {
    found ??= findElement(child, type);
  });
  return found;
}

function collectElements(node: React.ReactNode): React.ReactElement<TestElementProps>[] {
  if (!React.isValidElement<TestElementProps>(node)) return [];
  return [node, ...React.Children.toArray(node.props.children).flatMap(collectElements)];
}

function hydratedOrganizations(node: React.ReactNode) {
  const boundary = collectElements(node).find(element => element.type === HydrationBoundary);
  if (!boundary) throw new Error('missing HydrationBoundary');
  const client = new QueryClient();
  hydrate(client, boundary.props.state as Parameters<typeof hydrate>[1]);
  const data = client.getQueryData(['organizations']);
  client.clear();
  return data;
}

function signInUser(overrides: Record<string, unknown>) {
  mockedGetUserFromAuth.mockResolvedValue({
    user: {
      id: 'user-1',
      google_user_email: 'ada@kilo.test',
      google_user_name: 'Ada Lovelace',
      blocked_reason: null,
      has_validation_stytch: true,
      ...overrides,
    },
  } as never);
}

describe('GetStartedSlackPage', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    jest.mocked(createTRPCContext).mockResolvedValue({ user: { id: 'user-1' } } as never);
    jest.replaceProperty(process, 'env', {
      ...process.env,
      VERCEL: '1',
      VERCEL_ENV: 'preview',
      VERCEL_TARGET_ENV: 'preview',
    });
  });
  afterEach(() => jest.restoreAllMocks());

  test('sends a restricted account to the restricted-account page', async () => {
    signInUser({ blocked_reason: 'policy violation' });

    await expect(renderPage()).rejects.toThrow('NEXT_REDIRECT:/account-blocked');

    expect(mockedRedirect).toHaveBeenCalledWith('/account-blocked');
    expect(mockedGetUserFromAuth).toHaveBeenCalledWith({
      adminOnly: false,
      DANGEROUS_allowBlockedUsers: true,
    });
    expect(createTRPCContext).not.toHaveBeenCalled();
    expect(createTRPCOptionsProxy).not.toHaveBeenCalled();
  });

  test('sends an account whose block timestamp is set to the restricted-account page', async () => {
    signInUser({ blocked_at: '2026-01-15T12:00:00.000Z' });

    await expect(renderPage()).rejects.toThrow('NEXT_REDIRECT:/account-blocked');

    expect(mockedRedirect).toHaveBeenCalledWith('/account-blocked');
  });

  test('stops a restricted account before the account-verification redirect', async () => {
    signInUser({ blocked_reason: 'policy violation', has_validation_stytch: null });

    await expect(renderPage()).rejects.toThrow('NEXT_REDIRECT:/account-blocked');

    expect(mockedRedirect).toHaveBeenCalledTimes(1);
    expect(mockedRedirect).toHaveBeenCalledWith('/account-blocked');
  });

  test('returns the onboarding flow for a normal account with hydrated organizations', async () => {
    signInUser({});

    const element = await renderPage();

    expect(collectElements(element).some(el => el.type === SlackGetStartedFlow)).toBe(true);
    expect(collectElements(element).some(el => el.type === HydrationBoundary)).toBe(true);
    expect(hydratedOrganizations(element)).toEqual([]);
    expect(createTRPCOptionsProxy).toHaveBeenCalledWith(
      expect.objectContaining({ router: {}, ctx: { user: { id: 'user-1' } } })
    );
    expect(mockedRedirect).not.toHaveBeenCalled();
  });

  test('keeps the account-verification redirect for an unverified account', async () => {
    signInUser({ has_validation_stytch: null });

    await expect(renderPage()).rejects.toThrow(
      'NEXT_REDIRECT:/account-verification?callbackPath=/get-started/slack'
    );

    expect(mockedRedirect).toHaveBeenCalledTimes(1);
    expect(mockedRedirect).toHaveBeenCalledWith(
      '/account-verification?callbackPath=/get-started/slack'
    );
    expect(createTRPCContext).not.toHaveBeenCalled();
    expect(createTRPCOptionsProxy).not.toHaveBeenCalled();
  });

  test('links a signed-out visitor to the UTS sign-up with one auth read', async () => {
    delete process.env.VERCEL;
    delete process.env.VERCEL_ENV;
    delete process.env.VERCEL_TARGET_ENV;
    mockedGetUserFromAuth.mockResolvedValue({ user: null } as never);

    const html = renderToStaticMarkup(await renderPage({ utm_source: 'blog' }));

    expect(html).toContain('Get Started with Kilo for Slack');
    expect(html).toContain(
      'href="/api/auth/uts/start?callbackPath=%2Fusers%2Fafter-sign-in%3Futm_source%3Dblog%26callbackPath%3D%252Fget-started%252Fslack%26signup%3Dtrue&amp;mode=signup"'
    );
    expect(mockedGetUserFromAuth).toHaveBeenCalledTimes(1);
    expect(mockedRedirect).not.toHaveBeenCalled();
    expect(createTRPCContext).not.toHaveBeenCalled();
    expect(createTRPCOptionsProxy).not.toHaveBeenCalled();
  });

  test('renders error guidance on the UTS surface with one auth read', async () => {
    delete process.env.VERCEL;
    delete process.env.VERCEL_ENV;
    delete process.env.VERCEL_TARGET_ENV;
    mockedGetUserFromAuth.mockResolvedValue({ user: null } as never);

    const html = renderToStaticMarkup(await renderPage({ error: 'DIFFERENT-OAUTH' }));

    expect(html).toContain('Get Started with Kilo for Slack');
    expect(html).toContain('data-error-notification="true"');
    expect(html).toContain('An account already exists with this email');
    expect(mockedGetUserFromAuth).toHaveBeenCalledTimes(1);
    expect(mockedRedirect).not.toHaveBeenCalled();
    expect(createTRPCContext).not.toHaveBeenCalled();
    expect(createTRPCOptionsProxy).not.toHaveBeenCalled();
  });

  test('keeps the sign-up form for a signed-out visitor on the NextAuth fallback', async () => {
    mockedGetUserFromAuth.mockResolvedValue({ user: null } as never);

    const element = await renderPage();
    expect(element.type).toBe(GetStartedPage);
    const signInForm = findElement(GetStartedPage(element.props), SignInForm);

    expect(signInForm).toBeDefined();
    expect(signInForm?.props).toMatchObject({
      isSignUp: true,
      title: 'Get Started with Kilo for Slack',
    });
    expect(signInForm?.props.searchParams).toEqual(
      expect.objectContaining({ callbackPath: '/get-started/slack' })
    );
    expect(mockedRedirect).not.toHaveBeenCalled();
    expect(createTRPCContext).not.toHaveBeenCalled();
    expect(createTRPCOptionsProxy).not.toHaveBeenCalled();
  });

  test('renders the flow after the prefetch deadline and reports late failures', async () => {
    jest.useFakeTimers();
    signInUser({});
    let rejectContext!: (error: Error) => void;
    jest.mocked(createTRPCContext).mockReturnValueOnce(
      new Promise((_, reject) => {
        rejectContext = reject;
      }) as ReturnType<typeof createTRPCContext>
    );

    const page = renderPage();
    await jest.advanceTimersByTimeAsync(1500);
    const element = await page;

    expect(collectElements(element).some(el => el.type === SlackGetStartedFlow)).toBe(true);
    expect(createTRPCOptionsProxy).not.toHaveBeenCalled();
    expect(hydratedOrganizations(element)).toBeUndefined();
    expect(Sentry.captureException).not.toHaveBeenCalled();

    rejectContext(new Error('Late context failure'));
    await jest.advanceTimersByTimeAsync(0);
    expect(Sentry.captureException).toHaveBeenCalledWith(expect.any(Error));
    jest.useRealTimers();
  });

  test('skips the organizations query when context resolves after the deadline', async () => {
    jest.useFakeTimers();
    signInUser({});
    let resolveContext!: () => void;
    jest.mocked(createTRPCContext).mockReturnValueOnce(
      new Promise(resolve => {
        resolveContext = () => resolve({ user: { id: 'user-1' } } as never);
      }) as ReturnType<typeof createTRPCContext>
    );

    const page = renderPage();
    await jest.advanceTimersByTimeAsync(1500);
    const element = await page;
    expect(createTRPCOptionsProxy).not.toHaveBeenCalled();

    resolveContext();
    await jest.advanceTimersByTimeAsync(0);
    expect(createTRPCOptionsProxy).not.toHaveBeenCalled();
    expect(hydratedOrganizations(element)).toBeUndefined();
    expect(Sentry.captureException).not.toHaveBeenCalled();
    jest.useRealTimers();
  });

  test('still renders the flow when the prefetch fails and reports unexpected errors', async () => {
    signInUser({});
    jest.mocked(createTRPCOptionsProxy).mockImplementationOnce(() => {
      throw new Error('prefetch exploded');
    });

    const element = await renderPage();

    expect(collectElements(element).some(el => el.type === SlackGetStartedFlow)).toBe(true);
    expect(hydratedOrganizations(element)).toBeUndefined();
    expect(Sentry.captureException).toHaveBeenCalledWith(expect.any(Error));
  });

  test.each(['UNAUTHORIZED', 'FORBIDDEN'] as const)(
    'suppresses expected %s prefetch refusals from Sentry',
    async code => {
      signInUser({});
      const attempts = jest.fn().mockRejectedValue(new TRPCError({ code, message: 'denied' }));
      jest.mocked(createTRPCOptionsProxy).mockReturnValueOnce({
        organizations: {
          list: { queryOptions: () => ({ queryKey: ['organizations'], queryFn: attempts }) },
        },
      } as unknown as ReturnType<typeof createTRPCOptionsProxy>);

      const element = await renderPage();

      expect(collectElements(element).some(el => el.type === SlackGetStartedFlow)).toBe(true);
      expect(Sentry.captureException).not.toHaveBeenCalled();
    }
  );

  test('reports unexpected query failures from Sentry', async () => {
    signInUser({});
    const attempts = jest.fn().mockRejectedValue(new Error('database unavailable'));
    jest.mocked(createTRPCOptionsProxy).mockReturnValueOnce({
      organizations: {
        list: { queryOptions: () => ({ queryKey: ['organizations'], queryFn: attempts }) },
      },
    } as unknown as ReturnType<typeof createTRPCOptionsProxy>);

    const element = await renderPage();

    expect(collectElements(element).some(el => el.type === SlackGetStartedFlow)).toBe(true);
    expect(Sentry.captureException).toHaveBeenCalledWith(expect.any(Error));
  });
});
