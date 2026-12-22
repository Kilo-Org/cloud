import { beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import React, { createElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type OrganizationsLoadingComponent from '../../app/(app)/organizations/loading';
import type OrganizationsPageComponent from '../../app/(app)/organizations/page';
import type {
  OrganizationCard as OrganizationCardComponent,
  OrganizationCardOrg,
} from './OrganizationCard';
import type { OrganizationsErrorState as OrganizationsErrorStateComponent } from './OrganizationsErrorState';
import type { OrganizationsList as OrganizationsListComponent } from './OrganizationsList';
import type { NoOrganizationsState as NoOrganizationsStateComponent } from './NoOrganizationsState';

(globalThis as typeof globalThis & { React: typeof React }).React = React;

const mockGetUserFromAuthOrRedirect = jest.fn<(url: string) => Promise<{ id: string }>>();
const mockGetUserOrganizationsWithSeats = jest.fn<(userId: string) => Promise<unknown>>();
const mockCaptureException = jest.fn<(error: unknown, context?: unknown) => void>();

jest.mock('@/components/PageLayout', () => {
  const ReactActual = jest.requireActual('react') as typeof React;
  return {
    PageLayout: ({
      title,
      subtitle,
      children,
    }: {
      title?: ReactNode;
      subtitle?: ReactNode;
      children?: ReactNode;
    }) =>
      ReactActual.createElement(
        'div',
        null,
        ReactActual.createElement('h1', null, title),
        subtitle
          ? ReactActual.createElement('div', { 'data-testid': 'page-subtitle' }, subtitle)
          : null,
        children
      ),
  };
});

jest.mock('next/link', () => {
  const ReactActual = jest.requireActual('react') as typeof React;
  return {
    __esModule: true,
    default: ({
      href,
      children,
      prefetch: _prefetch,
      ...props
    }: {
      href: string;
      children?: ReactNode;
      prefetch?: boolean;
      [key: string]: unknown;
    }) => ReactActual.createElement('a', { href, ...props }, children),
  };
});

jest.mock('@kilocode/web-shared/lib/user/server', () => ({
  getUserFromAuthOrRedirect: (url: string) => mockGetUserFromAuthOrRedirect(url),
}));

jest.mock('@kilocode/web-shared/lib/organizations/organizations', () => ({
  getUserOrganizationsWithSeats: (userId: string) => mockGetUserOrganizationsWithSeats(userId),
}));

jest.mock('@sentry/nextjs', () => ({
  captureException: (error: unknown, context?: unknown) => mockCaptureException(error, context),
}));

let OrganizationCard!: typeof OrganizationCardComponent;
let OrganizationsList!: typeof OrganizationsListComponent;
let NoOrganizationsState!: typeof NoOrganizationsStateComponent;
let OrganizationsErrorState!: typeof OrganizationsErrorStateComponent;
let OrganizationsLoading!: typeof OrganizationsLoadingComponent;
let OrganizationsPage!: typeof OrganizationsPageComponent;

beforeAll(async () => {
  ({ OrganizationCard } = await import('./OrganizationCard'));
  ({ OrganizationsList } = await import('./OrganizationsList'));
  ({ NoOrganizationsState } = await import('./NoOrganizationsState'));
  ({ OrganizationsErrorState } = await import('./OrganizationsErrorState'));
  OrganizationsLoading = (await import('../../app/(app)/organizations/loading')).default;
  OrganizationsPage = (await import('../../app/(app)/organizations/page')).default;
});

const ownerOrg: OrganizationCardOrg = {
  organizationId: 'org-1',
  organizationName: 'Acme Corporation',
  role: 'owner',
  memberCount: 8,
  balance: 12_750_000,
  created_at: '2025-11-10T00:00:00.000Z',
  seatCount: {
    used: 6,
    total: 10,
  },
};

const longNamedOrg: OrganizationCardOrg = {
  organizationId: 'org-2',
  organizationName:
    'Engineering Team With A Very Long Organization Name That Must Wrap Cleanly Across Lines',
  role: 'billing_manager',
  memberCount: 15,
  balance: 0,
  created_at: '2025-10-10T00:00:00.000Z',
  seatCount: {
    used: 12,
    total: 20,
  },
};

beforeEach(() => {
  jest.clearAllMocks();
  mockGetUserFromAuthOrRedirect.mockResolvedValue({ id: 'user-1' });
  mockGetUserOrganizationsWithSeats.mockResolvedValue([ownerOrg]);
  mockCaptureException.mockReturnValue(undefined);
});

describe('OrganizationsList', () => {
  it('renders responsive, wrapping cards with accessible focus and touch targets', () => {
    const html = renderToStaticMarkup(
      createElement(OrganizationsList, { orgs: [ownerOrg, longNamedOrg] })
    );

    expect(html).toContain('grid min-w-0 grid-cols-1 gap-4');
    expect(html).toContain('min-w-0 flex-1');
    expect(html).toContain(
      'flex min-w-0 flex-col gap-4 sm:flex-row sm:items-center sm:justify-between'
    );
    expect(html).toContain('flex-wrap');
    expect(html).toContain('break-words');
    expect(html).toContain('shrink-0');
    expect(html).toContain('whitespace-nowrap');
    expect(html).toContain('focus-visible:ring-[3px]');
    expect(html).toContain('focus-visible:ring-ring');
    expect(html).toContain('motion-reduce:transition-none');
    expect(html).toContain('min-h-11');
    expect(html).toContain('tabular-nums');
    expect(html).toContain('font-mono');

    expect(html).not.toContain('hover:shadow-md');
    expect(html).not.toContain('truncate');
    expect(html).not.toContain('space-x-4');
    expect(html).not.toContain('from-green-50');

    expect(html).toContain('href="/organizations/org-1"');
    expect(html).toContain('Acme Corporation');
    expect(html).toContain('Owner');
    expect(html).toContain('8 members');
    expect(html).toContain('View details');
    expect(html).toContain('Create new organization');
    expect(html).toContain('Get started');
    expect(html).toContain('href="/organizations/new"');
  });
});

describe('OrganizationCard', () => {
  it('keeps identity content shrinkable and preserves the action label', () => {
    const html = renderToStaticMarkup(createElement(OrganizationCard, { org: longNamedOrg }));

    expect(html).toContain('flex min-w-0 flex-1 items-start gap-3');
    expect(html).toContain(
      'flex min-w-0 flex-col gap-4 sm:flex-row sm:items-center sm:justify-between'
    );
    expect(html).toContain('inline-flex min-h-11 shrink-0 items-center self-start');
    expect(html).toContain('whitespace-nowrap');
    expect(html).toContain('focus-visible:ring-[3px]');
    expect(html).toContain('min-h-11');
    expect(html).not.toContain('truncate');
    expect(html).not.toContain('space-x-4');
  });
});

describe('NoOrganizationsState', () => {
  it('renders the empty state CTA and keeps the preview list inert', () => {
    const html = renderToStaticMarkup(createElement(NoOrganizationsState));

    expect(html).toContain('not part of any organizations yet');
    expect(html).toContain('Scale with Kilo Code teams');
    expect(html).toContain('Start free trial');
    expect(html).toContain('href="/organizations/new"');
    expect(html).toContain('type-title');
    expect(html).toContain('min-h-11');
    expect(html).toContain('aria-hidden="true"');
    expect(html).toContain('inert');
    expect(html).not.toContain('from-green-50');
    expect(html).not.toContain('hover:border-primary/20');
  });
});

describe('OrganizationsLoading', () => {
  it('announces the loading state and mirrors the responsive card layout', () => {
    const html = renderToStaticMarkup(createElement(OrganizationsLoading));

    expect(html).toContain('aria-busy="true"');
    expect(html).toContain('role="status"');
    expect(html).toContain('Loading organizations');
    expect(html).toContain('animate-pulse');
    expect(html).toContain('grid min-w-0 grid-cols-1 gap-4');
    expect(html).toContain(
      'flex min-w-0 flex-col gap-4 sm:flex-row sm:items-center sm:justify-between'
    );
  });
});

describe('OrganizationsErrorState', () => {
  it('offers a retry action for retryable failures using semantic destructive tokens', () => {
    const html = renderToStaticMarkup(createElement(OrganizationsErrorState, { retryable: true }));

    expect(html).toContain('role="alert"');
    expect(html).toContain('Unable to load organizations');
    expect(html).toContain('Try again');
    expect(html).toContain('min-h-11');
    expect(html).toContain('text-status-destructive');
    expect(html).not.toContain('Contact support');
    expect(html).not.toContain('text-red-600');
  });

  it('offers a support path for non-retryable failures', () => {
    const html = renderToStaticMarkup(createElement(OrganizationsErrorState, { retryable: false }));

    expect(html).toContain('role="alert"');
    expect(html).toContain('Organizations unavailable');
    expect(html).not.toContain('Try again');
    expect(html).toContain('href="https://kilo.ai/support"');
    expect(html).toContain('Contact support');
    expect(html).toContain('rel="noopener noreferrer"');
  });
});

describe('OrganizationsPage', () => {
  it('renders the organizations list and preserves auth redirect handling', async () => {
    const markup = renderToStaticMarkup(await OrganizationsPage());

    expect(mockGetUserFromAuthOrRedirect).toHaveBeenCalledWith('/users/sign_in');
    expect(mockGetUserOrganizationsWithSeats).toHaveBeenCalledWith('user-1');
    expect(markup).toContain('Organizations');
    expect(markup).toContain('Manage and access your organizations');
    expect(markup).toContain('href="/organizations/org-1"');
    expect(markup).not.toContain('role="alert"');
  });

  it('renders the empty state when the user belongs to no organizations', async () => {
    mockGetUserOrganizationsWithSeats.mockResolvedValue([]);

    const markup = renderToStaticMarkup(await OrganizationsPage());

    expect(markup).toContain('Scale with Kilo Code teams');
    expect(markup).toContain('Start free trial');
    expect(markup).not.toContain('Manage and access your organizations');
    expect(markup).not.toContain('role="alert"');
  });

  it('renders a retryable alert and reports transient load failures', async () => {
    mockGetUserOrganizationsWithSeats.mockRejectedValue(
      Object.assign(new Error('Connection terminated unexpectedly'), { code: 'ECONNRESET' })
    );

    const markup = renderToStaticMarkup(await OrganizationsPage());

    expect(markup).toContain('role="alert"');
    expect(markup).toContain('Unable to load organizations');
    expect(markup).toContain('Try again');
    expect(mockCaptureException).toHaveBeenCalledWith(
      expect.any(Error),
      expect.objectContaining({
        tags: { section: 'organizations' },
        extra: { userId: 'user-1' },
      })
    );
  });

  it('renders a non-retryable alert for permanent load failures', async () => {
    mockGetUserOrganizationsWithSeats.mockRejectedValue(
      new Error('permission denied for table organizations')
    );

    const markup = renderToStaticMarkup(await OrganizationsPage());

    expect(markup).toContain('role="alert"');
    expect(markup).toContain('Organizations unavailable');
    expect(markup).toContain('Contact support');
    expect(markup).not.toContain('Try again');
  });
});
