import { beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import React from 'react';
import { HydrationBoundary, QueryClient, hydrate } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import type { Metadata } from 'next';
import type { IntegrationsPageClient as IntegrationsPageClientExport } from './IntegrationsPageClient';
import type UserIntegrationsPageExport from './page';

type AuthResponse = { user: { id: string } };
type RequestContext = { user: { id: string }; signedOrganizationId?: string | null };
type QueryOptions = {
  queryKey: unknown[];
  queryFn: () => Promise<unknown>;
};

const SETUP_STATUS = [{ platform: 'github', installed: true }];
const GITHUB_AUTHORIZATION = { connected: true, revoked: false };

Object.assign(globalThis, { React });

const AUTH = { user: { id: 'user-1' } };
const REQUEST_CONTEXT: RequestContext = { user: { id: 'user-1' }, signedOrganizationId: 'org-1' };
const mockGetServerComponentUserOrRedirect =
  jest.fn<(redirect?: string) => Promise<{ auth: AuthResponse; user: { id: string } }>>();
const mockCreateTRPCContext =
  jest.fn<(opts: { resolvedAuth: AuthResponse }) => Promise<RequestContext>>();
const mockSetPageTitle = jest.fn<(props: { title: string }) => void>();
const mockCaptureException = jest.fn();
const mockListSetupStatusQueryOptions = jest.fn<(input: unknown) => QueryOptions>(input => ({
  queryKey: ['platformIntegrations', 'listSetupStatus', input],
  queryFn: () => Promise.resolve(SETUP_STATUS),
}));
const mockGetUserAuthorizationQueryOptions = jest.fn<() => QueryOptions>(() => ({
  queryKey: ['githubApps', 'getUserAuthorization'],
  queryFn: () => Promise.resolve(GITHUB_AUTHORIZATION),
}));
const mockCreateTRPCOptionsProxy = jest.fn((_args: unknown) => ({
  platformIntegrations: {
    listSetupStatus: { queryOptions: mockListSetupStatusQueryOptions },
  },
  githubApps: {
    getUserAuthorization: { queryOptions: mockGetUserAuthorizationQueryOptions },
  },
}));

jest.mock('@sentry/nextjs', () => ({ captureException: mockCaptureException }));

jest.mock('@/routers/root-router', () => ({ rootRouter: {} }));

jest.mock('@trpc/tanstack-react-query', () => ({
  createTRPCOptionsProxy: mockCreateTRPCOptionsProxy,
}));

jest.mock('@kilocode/web-shared/lib/trpc/init', () => ({
  createTRPCContext: mockCreateTRPCContext,
}));

jest.mock('@/lib/auth/server-component-auth', () => ({
  getServerComponentUserOrRedirect: mockGetServerComponentUserOrRedirect,
}));

jest.mock('next/link', () => ({
  __esModule: true,
  default: (props: { children?: React.ReactNode; href: string }) =>
    React.createElement('a', props, props.children),
}));

jest.mock('@/components/SetPageTitle', () => ({
  SetPageTitle: (props: { title: string }) => {
    mockSetPageTitle(props);
    return null;
  },
}));

jest.mock('@/components/integrations/IntegrationsHub', () => ({
  IntegrationsHub: () => React.createElement('section', { 'data-testid': 'integrations-hub' }),
}));

// The jest.mock factories read the mock bindings above, which initialize after
// static imports would evaluate the page modules, so load them lazily.
let IntegrationsPageClient: typeof IntegrationsPageClientExport;
let UserIntegrationsPage: typeof UserIntegrationsPageExport;
let metadata: Metadata;

beforeAll(async () => {
  ({ IntegrationsPageClient } = await import('./IntegrationsPageClient'));
  ({ default: UserIntegrationsPage, metadata } = await import('./page'));
});

type PageElementProps = { children?: React.ReactNode; state?: unknown };
type PageElement = React.ReactElement<PageElementProps>;

function collectElements(node: React.ReactNode): PageElement[] {
  if (!React.isValidElement<PageElementProps>(node)) return [];
  return [node, ...React.Children.toArray(node.props.children).flatMap(collectElements)];
}

function hydratedQueryData(node: React.ReactNode, key: readonly unknown[]): unknown {
  const boundary = collectElements(node).find(element => element.type === HydrationBoundary);
  if (!boundary) throw new Error('missing HydrationBoundary');
  const client = new QueryClient();
  hydrate(client, boundary.props.state as Parameters<typeof hydrate>[1]);
  const data = client.getQueryData(key);
  client.clear();
  return data;
}

function renderPageClient(): string {
  return renderToStaticMarkup(<IntegrationsPageClient />);
}

beforeEach(() => {
  jest.clearAllMocks();
  mockGetServerComponentUserOrRedirect.mockResolvedValue({
    auth: AUTH,
    user: { id: 'user-1' },
  });
  mockCreateTRPCContext.mockResolvedValue(REQUEST_CONTEXT);
  mockListSetupStatusQueryOptions.mockImplementation((input: unknown) => ({
    queryKey: ['platformIntegrations', 'listSetupStatus', input],
    queryFn: () => Promise.resolve(SETUP_STATUS),
  }));
  mockGetUserAuthorizationQueryOptions.mockImplementation(() => ({
    queryKey: ['githubApps', 'getUserAuthorization'],
    queryFn: () => Promise.resolve(GITHUB_AUTHORIZATION),
  }));
});

describe('Integrations page metadata', () => {
  it('sets an Integrations-specific document title and description', () => {
    expect(metadata.title).toBe('Integrations | Kilo Code');
    expect(metadata.description).toContain('Kilo Code');
    expect(metadata.description).not.toContain('Kilocode');
  });
});

describe('Integrations page heading and copy', () => {
  it('renders a single semantic h1 with the page title inside a header', () => {
    const markup = renderPageClient();

    expect(markup).toContain('<header');
    expect(markup).toContain('</header>');
    expect(markup.match(/<h1\b/g)).toHaveLength(1);
    expect(markup).toMatch(/<h1 class="type-title text-foreground">Integrations<\/h1>/);
  });

  it('keeps the topbar title registration and corrects the brand copy', () => {
    const markup = renderPageClient();

    expect(mockSetPageTitle).toHaveBeenCalledWith({ title: 'Integrations' });
    expect(markup).toContain('Connect your development tools and workflows with Kilo Code.');
    expect(markup).not.toContain('Kilocode');
  });

  it('uses PageContainer spacing without stacked header margins', () => {
    const markup = renderPageClient();

    expect(markup).toContain('gap-6');
    expect(markup).not.toContain('mb-8');
    expect(markup).not.toContain('mt-2');
  });

  it('renders the integrations hub after the header', () => {
    const markup = renderPageClient();

    const headerEnd = markup.indexOf('</header>');
    const hubStart = markup.indexOf('data-testid="integrations-hub"');
    expect(headerEnd).toBeGreaterThan(-1);
    expect(hubStart).toBeGreaterThan(headerEnd);
  });
});

describe('Integrations page Webhooks / Triggers link', () => {
  it('links to /cloud/triggers with accessible focus and motion classes', () => {
    const markup = renderPageClient();
    const linkMatch = markup.match(/<a href="\/cloud\/triggers"[^>]*>([^<]*)<\/a>/);

    expect(linkMatch).not.toBeNull();
    expect(linkMatch?.[1]).toBe('Webhooks / Triggers');

    const className = linkMatch?.[0] ?? '';
    expect(className).toContain('text-link');
    expect(className).toContain('hover:text-link-hover');
    expect(className).toContain('focus-visible:ring-2');
    expect(className).toContain('motion-safe:transition-colors');
  });

  it('expands the touch target without inflating the header line height', () => {
    const markup = renderPageClient();
    const linkMatch = markup.match(/<a href="\/cloud\/triggers"[^>]*>([^<]*)<\/a>/);
    const className = linkMatch?.[0] ?? '';

    expect(className).toContain('before:absolute');
    expect(className).toContain('before:-inset-y-2');
    expect(className).toContain('pointer-coarse:before:-inset-y-3.5');
    expect(className).not.toContain('min-h-control-touch');
    expect(className).not.toContain('inline-flex');
  });

  it('keeps the automations prompt and link in the same paragraph', () => {
    const markup = renderPageClient();
    const paragraphMatch = markup.match(/<p[^>]*>([\s\S]*?)<\/p>/);

    expect(paragraphMatch?.[1]).toContain('Kilo Code');
    expect(paragraphMatch?.[1]).toContain('event-driven automations');
    expect(paragraphMatch?.[1]).toContain('Webhooks / Triggers');
  });
});

describe('Integrations server page auth guard and prefetch', () => {
  it('verifies authentication and seeds integration queries for the first render', async () => {
    const page = await UserIntegrationsPage();

    expect(mockGetServerComponentUserOrRedirect).toHaveBeenCalledWith('/users/sign_in');
    expect(mockCreateTRPCContext).toHaveBeenCalledWith({ resolvedAuth: AUTH });
    expect(mockCreateTRPCOptionsProxy).toHaveBeenCalledWith(
      expect.objectContaining({ ctx: REQUEST_CONTEXT })
    );
    expect(mockListSetupStatusQueryOptions).toHaveBeenCalledWith(undefined);
    expect(mockGetUserAuthorizationQueryOptions).toHaveBeenCalledWith();
    expect(hydratedQueryData(page, ['platformIntegrations', 'listSetupStatus', undefined])).toEqual(
      SETUP_STATUS
    );
    expect(hydratedQueryData(page, ['githubApps', 'getUserAuthorization'])).toEqual(
      GITHUB_AUTHORIZATION
    );
    expect(collectElements(page).some(element => element.type === IntegrationsPageClient)).toBe(
      true
    );
    expect(mockCaptureException).not.toHaveBeenCalled();
  });

  it('renders the client page when a prefetched query fails', async () => {
    const prefetchError = new Error('backend unavailable');
    mockListSetupStatusQueryOptions.mockImplementation((input: unknown) => ({
      queryKey: ['platformIntegrations', 'listSetupStatus', input],
      queryFn: () => Promise.reject(prefetchError),
    }));

    const page = await UserIntegrationsPage();

    expect(mockCaptureException).toHaveBeenCalledWith(prefetchError);
    expect(hydratedQueryData(page, ['platformIntegrations', 'listSetupStatus', undefined])).toBe(
      undefined
    );
    expect(hydratedQueryData(page, ['githubApps', 'getUserAuthorization'])).toEqual(
      GITHUB_AUTHORIZATION
    );
    expect(collectElements(page).some(element => element.type === IntegrationsPageClient)).toBe(
      true
    );
  });

  it('propagates the sign-in redirect when authentication fails', async () => {
    mockGetServerComponentUserOrRedirect.mockRejectedValue(new Error('NEXT_REDIRECT'));

    await expect(UserIntegrationsPage()).rejects.toThrow('NEXT_REDIRECT');
    expect(mockCreateTRPCOptionsProxy).not.toHaveBeenCalled();
  });

  it('reports a prefetch setup failure once', async () => {
    const contextError = new Error('request context unavailable');
    mockCreateTRPCContext.mockRejectedValueOnce(contextError);

    const page = await UserIntegrationsPage();

    expect(mockCaptureException).toHaveBeenCalledTimes(1);
    expect(mockCaptureException).toHaveBeenCalledWith(contextError);
    expect(mockCreateTRPCOptionsProxy).not.toHaveBeenCalled();
    expect(collectElements(page).some(element => element.type === IntegrationsPageClient)).toBe(
      true
    );
  });

  it('reports a fast query failure even when its sibling hangs past the deadline', async () => {
    jest.useFakeTimers();
    try {
      const prefetchError = new Error('setup status unavailable');
      mockListSetupStatusQueryOptions.mockImplementation((input: unknown) => ({
        queryKey: ['platformIntegrations', 'listSetupStatus', input],
        queryFn: () => Promise.reject(prefetchError),
      }));
      mockGetUserAuthorizationQueryOptions.mockImplementation(() => ({
        queryKey: ['githubApps', 'getUserAuthorization'],
        queryFn: () => new Promise(() => undefined),
      }));

      const pagePromise = UserIntegrationsPage();
      await jest.advanceTimersByTimeAsync(0);

      expect(mockCaptureException).toHaveBeenCalledWith(prefetchError);

      await jest.advanceTimersByTimeAsync(1500);
      const page = await pagePromise;
      expect(collectElements(page).some(element => element.type === IntegrationsPageClient)).toBe(
        true
      );
      expect(mockCaptureException).toHaveBeenCalledTimes(1);
    } finally {
      jest.useRealTimers();
    }
  });

  it('cancels in-flight prefetches on timeout without reporting cancellation', async () => {
    jest.useFakeTimers();
    const cancelSpy = jest.spyOn(QueryClient.prototype, 'cancelQueries');
    try {
      mockListSetupStatusQueryOptions.mockImplementation((input: unknown) => ({
        queryKey: ['platformIntegrations', 'listSetupStatus', input],
        queryFn: () => new Promise(() => undefined),
      }));
      mockGetUserAuthorizationQueryOptions.mockImplementation(() => ({
        queryKey: ['githubApps', 'getUserAuthorization'],
        queryFn: () => new Promise(() => undefined),
      }));
      const pagePromise = UserIntegrationsPage();
      await jest.advanceTimersByTimeAsync(1500);
      const page = await pagePromise;

      expect(cancelSpy).toHaveBeenCalled();
      expect(hydratedQueryData(page, ['platformIntegrations', 'listSetupStatus', undefined])).toBe(
        undefined
      );
      expect(hydratedQueryData(page, ['githubApps', 'getUserAuthorization'])).toBe(undefined);
      expect(mockCaptureException).not.toHaveBeenCalled();
    } finally {
      cancelSpy.mockRestore();
      jest.useRealTimers();
    }
  });
});
