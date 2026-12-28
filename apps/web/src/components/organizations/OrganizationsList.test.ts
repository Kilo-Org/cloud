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

const mockGetServerComponentUserOrRedirect =
  jest.fn<(url: string) => Promise<{ user: { id: string } }>>();
const mockGetUserOrganizationsWithSeats = jest.fn<(userId: string) => Promise<unknown>>();
const mockCaptureException = jest.fn<(error: unknown, context?: unknown) => void>();

jest.mock('@/components/PageLayout', () => {
  const ReactActual = jest.requireActual('react') as typeof React;
  return {
    PageLayout: ({
      title,
      subtitle,
      children,
      headerActions,
    }: {
      title?: ReactNode;
      subtitle?: ReactNode;
      children?: ReactNode;
      headerActions?: ReactNode;
    }) =>
      ReactActual.createElement(
        'div',
        { 'data-testid': 'page-layout' },
        title ? ReactActual.createElement('div', { 'data-testid': 'topbar-title' }, title) : null,
        subtitle
          ? ReactActual.createElement('div', { 'data-testid': 'page-subtitle' }, subtitle)
          : null,
        headerActions
          ? ReactActual.createElement('div', { 'data-testid': 'header-actions' }, headerActions)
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

jest.mock('@/lib/auth/server-component-auth', () => ({
  getServerComponentUserOrRedirect: (url: string) => mockGetServerComponentUserOrRedirect(url),
}));

jest.mock('@/lib/organizations/server-component-organizations', () => ({
  getRequestUserOrganizationsWithSeats: (userId: string) =>
    mockGetUserOrganizationsWithSeats(userId),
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
  mockGetServerComponentUserOrRedirect.mockResolvedValue({ user: { id: 'user-1' } });
  mockGetUserOrganizationsWithSeats.mockResolvedValue([ownerOrg]);
  mockCaptureException.mockReturnValue(undefined);
});

describe('OrganizationsList', () => {
  it('renders a single divided list with compact rows and accessible workspace actions', () => {
    const html = renderToStaticMarkup(
      createElement(OrganizationsList, { orgs: [ownerOrg, longNamedOrg] })
    );

    expect(html).toContain('<ul');
    expect(html).toContain('divide-y divide-border');
    expect(html).toContain('bg-surface-raised');
    expect(html).toContain('border-border');
    expect(html).toContain('rounded-xl border');
    expect(html.match(/<li /g)).toHaveLength(2);
    expect(html.match(/group\/org-row/g)).toHaveLength(2);
    expect(html).toContain('type-eyebrow');
    expect(html).toContain('2 organizations');
    expect(html).toContain('>Role</span>');
    expect(html).toContain('>Members</span>');
    expect(html).toContain(
      'lg:grid lg:grid-cols-[minmax(0,1fr)_9.5rem_7.5rem_10.5rem] lg:items-center lg:gap-4'
    );
    expect(html).toContain('min-w-0 flex-1');
    expect(html).toContain(
      'flex min-w-0 items-center justify-between gap-3 p-4 transition-colors duration-150'
    );
    expect(html).toContain('group-last/org-row:rounded-b-xl');
    expect(html).toContain('focus-visible:ring-inset');
    expect(html).toContain(
      'bg-surface-overlay text-foreground flex size-10 shrink-0 items-center justify-center rounded-lg'
    );
    expect(html).not.toContain('border-border text-foreground flex size-10');
    expect(html).not.toContain('flex-col');
    expect(html).not.toContain('self-start');
    expect(html).toContain('sm:gap-4 sm:px-5 sm:py-4');
    expect(html).toContain('sr-only sm:not-sr-only');
    expect(html).toContain('flex-wrap');
    expect(html).toContain('break-words');
    expect(html).toContain('size-10 shrink-0');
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
    expect(html).toContain('Billing Manager');
    expect(html).toContain('8 members');
    expect(html).toContain('15 members');
    expect(html).toContain('Manage workspace');
    expect(html).toContain('Open workspace');
    expect(html).not.toContain('View details');

    expect(html).not.toContain('Create new organization');
    expect(html).not.toContain('Get started');
    expect(html).not.toContain('border-dashed');
    expect(html).not.toContain('href="/organizations/new"');
  });

  it('labels a single organization count with singular grammar and keeps column headings decorative', () => {
    const html = renderToStaticMarkup(createElement(OrganizationsList, { orgs: [ownerOrg] }));

    expect(html).toContain('1 organization');
    expect(html).not.toContain('1 organizations');
    expect(html).toContain('aria-hidden="true"');
    expect(html).toContain('type-eyebrow text-muted-foreground hidden lg:block');
  });
});

describe('OrganizationCard', () => {
  it('keeps identity content shrinkable, uses h2, and renders a single non-nested action link', () => {
    const html = renderToStaticMarkup(createElement(OrganizationCard, { org: longNamedOrg }));

    expect(html).toContain(
      'flex min-w-0 flex-1 flex-wrap items-center gap-x-3 gap-y-2 lg:contents'
    );
    expect(html).toContain(
      'flex min-w-0 items-center justify-between gap-3 p-4 transition-colors duration-150'
    );
    const linkClassMatch = html.match(/<a href="[^"]+" class="([^"]+)"/);
    expect(linkClassMatch).not.toBeNull();
    const linkClasses = linkClassMatch?.[1].split(/\s+/) ?? [];
    expect(linkClasses).not.toContain('rounded-xl');
    expect(linkClasses).toContain('group-last/org-row:rounded-b-xl');
    expect(html).not.toContain('flex-col');
    expect(html).not.toContain('self-start');
    expect(html).toContain('inline-flex min-h-11 shrink-0 items-center gap-1');
    expect(html).toContain('<span class="sr-only sm:not-sr-only">Open workspace</span>');
    expect(html).toContain('lucide-chevron-right');
    expect(html.indexOf('sr-only sm:not-sr-only')).toBeLessThan(
      html.indexOf('lucide-chevron-right')
    );
    expect(html).toContain('whitespace-nowrap');
    expect(html).toContain('focus-visible:ring-[3px]');
    expect(html).toContain('min-h-11');
    expect(html).toContain('<h2');
    expect(html).not.toContain('<h3');
    expect(html).not.toContain('truncate');
    expect(html).not.toContain('space-x-4');
    expect(html.match(/<a /g)).toHaveLength(1);
    expect(html).not.toContain('<button');
    expect(html).toContain('Open workspace');
  });

  it('aligns role, members, and workspace action on a shared desktop grid with high-contrast, motion-safe affordance', () => {
    const html = renderToStaticMarkup(createElement(OrganizationCard, { org: ownerOrg }));

    expect(html).toContain(
      'lg:grid lg:grid-cols-[minmax(0,1fr)_9.5rem_7.5rem_10.5rem] lg:items-center lg:gap-4'
    );
    expect(html).toContain(
      'bg-surface-overlay text-foreground flex size-10 shrink-0 items-center justify-center rounded-lg lg:col-start-1 lg:row-start-1'
    );
    expect(html).not.toContain('bg-surface-overlay border-border');
    const iconContainerMatch = html.match(/<div class="([^"]*bg-surface-overlay[^"]*)">\s*<svg/);
    expect(iconContainerMatch).not.toBeNull();
    const iconContainerClasses = iconContainerMatch?.[1].split(/\s+/) ?? [];
    expect(iconContainerClasses).toContain('bg-surface-overlay');
    expect(iconContainerClasses).not.toContain('border');
    expect(iconContainerClasses).not.toContain('border-border');
    expect(html).toContain('lg:col-start-1 lg:row-start-1 lg:pl-13');
    expect(html).toContain('pl-13 lg:contents');
    expect(html).toContain('lg:col-start-2 lg:row-start-1');
    expect(html).toContain('lg:col-start-3 lg:row-start-1');
    expect(html).toContain('lg:col-start-4 lg:row-start-1 lg:justify-self-end');
    expect(html).toContain('group-last/org-row:rounded-b-xl');
    expect(html).toContain('focus-visible:ring-inset');
    expect(html).toContain('motion-safe:group-hover:translate-x-0.5');
    expect(html).toContain('motion-safe:group-focus-visible:translate-x-0.5');
    expect(html.match(/Owner/g)).toHaveLength(1);
    expect(html.match(/8 members/g)).toHaveLength(1);

    const actionMatch = html.match(
      /<span class="([^"]*)"[^>]*><span class="sr-only sm:not-sr-only">Manage workspace<\/span>/
    );
    expect(actionMatch).not.toBeNull();
    const actionClasses = actionMatch?.[1].split(/\s+/) ?? [];
    expect(actionClasses).toContain('text-foreground');
    expect(actionClasses).not.toContain('text-muted-foreground');
    expect(actionClasses).toContain('min-h-11');

    const chevronMatch = html.match(/<svg[^>]*class="([^"]*lucide-chevron-right[^"]*)"/);
    expect(chevronMatch).not.toBeNull();
    const chevronClasses = chevronMatch?.[1].split(/\s+/) ?? [];
    expect(chevronClasses).toContain('text-muted-foreground');
    expect(chevronClasses).toContain('group-hover:text-foreground');
    expect(chevronClasses).toContain('group-focus-visible:text-foreground');
    expect(chevronClasses).toContain('transition-[color,translate]');
    expect(chevronClasses).toContain('motion-safe:group-hover:translate-x-0.5');
    expect(chevronClasses).toContain('motion-safe:group-focus-visible:translate-x-0.5');
    expect(chevronClasses).not.toContain('motion-reduce:transform-none');
    expect(chevronClasses).toContain('motion-reduce:transition-none');
    expect(html).toContain('lucide-piggy-bank');
  });

  it('distinguishes all four roles with semantic badges, decorative icons, and action copy', () => {
    const renderRole = (role: string) =>
      renderToStaticMarkup(createElement(OrganizationCard, { org: { ...ownerOrg, role } }));

    const ownerHtml = renderRole('owner');
    const adminHtml = renderRole('admin');
    const billingHtml = renderRole('billing_manager');
    const memberHtml = renderRole('member');

    expect(ownerHtml).toContain('Owner');
    expect(ownerHtml).toContain('lucide-crown');
    expect(ownerHtml).toContain('bg-status-warning-surface');
    expect(ownerHtml).toContain('text-status-warning');
    expect(ownerHtml).not.toContain('text-yellow-600');
    expect(ownerHtml).toContain('Manage workspace');

    expect(adminHtml).toContain('Admin');
    expect(adminHtml).toContain('lucide-shield-check');
    expect(adminHtml).toContain('bg-secondary');
    expect(adminHtml).toContain('Manage workspace');

    expect(billingHtml).toContain('Billing Manager');
    expect(billingHtml).toContain('lucide-wallet');
    expect(billingHtml).toContain('border-border bg-secondary');
    expect(billingHtml).toContain('Open workspace');

    expect(memberHtml).toContain('Member');
    expect(memberHtml).toContain('lucide-user');
    expect(memberHtml).toContain('Open workspace');

    for (const html of [ownerHtml, adminHtml, billingHtml, memberHtml]) {
      expect(html).toContain('aria-hidden="true"');
    }
    expect(new Set([ownerHtml, adminHtml, billingHtml, memberHtml]).size).toBe(4);
  });
});

describe('NoOrganizationsState', () => {
  it('renders a legible example list with all four roles above feature tiles and no duplicate CTA', () => {
    const html = renderToStaticMarkup(createElement(NoOrganizationsState));

    expect(html).toContain('not part of any organizations yet');
    expect(html).toContain('Example preview');
    expect(html).toContain('When you join an organization');
    expect(html).toContain('<ul');
    expect(html).toContain('divide-y divide-border');
    expect(html).toContain('bg-surface-overlay');
    expect(html).toContain('tabular-nums');
    expect(html).toContain('Owner');
    expect(html).toContain('Admin');
    expect(html).toContain('Billing Manager');
    expect(html).toContain('Member');
    expect(html).toContain('Manage workspace');
    expect(html).toContain('Open workspace');
    expect(html.match(/<li /g)).toHaveLength(4);
    expect(html).not.toContain('blur(');
    expect(html).toContain('Scale with Kilo Code teams');
    expect(html).toContain('Organization controls');
    expect(html).toContain('Usage insights');
    expect(html).toContain('Consolidated billing');
    expect(html).toContain('bg-surface-raised');
    expect(html).toContain('bg-surface-inset');
    expect(html).toContain('aria-hidden="true"');
    expect(html).toContain('inert');
    expect(html).toContain('<h2');
    expect(html).toContain('<h3');
    expect(html).not.toContain('<h4');
    expect(html).not.toContain('Start free trial');
    expect(html).not.toContain('Create organization');
    expect(html).not.toContain('href="/organizations/new"');
    expect(html).not.toContain('Contact our support team');
    expect(html).not.toContain('from-green-50');
    expect(html).not.toContain('hover:border-primary/20');
    expect(html.indexOf('Example preview')).toBeLessThan(
      html.indexOf('Scale with Kilo Code teams')
    );
  });
});

describe('OrganizationsLoading', () => {
  it('announces the loading state and mirrors the constrained header and list layout', () => {
    const html = renderToStaticMarkup(createElement(OrganizationsLoading));

    expect(html).toContain('aria-busy="true"');
    expect(html).toContain('role="status"');
    expect(html).toContain('Loading organizations');
    expect(html).toContain('animate-pulse');
    expect(html).toContain('<h1');
    expect(html).toContain('Organizations');
    expect(html).toContain('Manage and access your organizations');
    expect(html).toContain('<div data-testid="topbar-title">Personal workspace</div>');
    expect(html).toContain('flex w-full min-w-0 flex-col gap-6');
    expect(html).not.toContain('mx-auto flex w-full min-w-0 max-w-4xl');
    expect(html).not.toContain('max-w-4xl');
    expect(html).toContain('bg-surface-raised');
    expect(html).toContain('divide-y divide-border');
    expect(html).toContain('h-11 w-40 max-w-full sm:h-9');
    expect(html).not.toContain('h-11 w-full');
    expect(html).toContain('shrink-0 self-start sm:self-auto');
    expect(html).toContain(
      'flex min-w-0 items-center justify-between gap-3 p-4 sm:gap-4 sm:px-5 sm:py-4'
    );
    expect(html).toContain(
      'flex min-w-0 flex-1 flex-wrap items-center gap-x-3 gap-y-2 lg:contents'
    );
    expect(html).toContain('lg:pl-13');
    expect(html).toContain('pl-13 lg:contents');
    expect(html).toContain('size-4 rounded-sm sm:hidden');
    expect(html).toContain('hidden h-11 w-32 rounded-md sm:block');
    expect(html.match(/size-10 shrink-0 rounded-lg/g)).toHaveLength(3);
    expect(html.match(/hidden h-11 w-32/g)).toHaveLength(3);
    expect(
      html.match(
        /lg:grid lg:grid-cols-\[minmax\(0,1fr\)_9\.5rem_7\.5rem_10\.5rem\] lg:items-center lg:gap-4/g
      )
    ).toHaveLength(4);
    expect(html).toContain('border-b px-4 py-2.5 sm:px-5');
  });
});

describe('OrganizationsErrorState', () => {
  it('offers a retry action for retryable failures using semantic destructive tokens', () => {
    const html = renderToStaticMarkup(createElement(OrganizationsErrorState, { retryable: true }));

    expect(html).toContain('role="alert"');
    expect(html).toContain('<h1');
    expect(html).toContain('Organizations');
    expect(html).toContain('Manage and access your organizations');
    expect(html).toContain('Unable to load organizations');
    expect(html).toContain('Try again');
    expect(html).toContain('min-h-11 w-full sm:min-h-9 sm:w-auto sm:pointer-coarse:min-h-11');
    expect(html).toContain('text-status-destructive');
    expect(html).toContain('<div data-testid="topbar-title">Personal workspace</div>');
    expect(html).toContain('flex w-full min-w-0 flex-col gap-6');
    expect(html).not.toContain('max-w-4xl');
    expect(html).not.toContain('Contact support');
    expect(html).not.toContain('text-red-600');
  });

  it('offers a support path for non-retryable failures', () => {
    const html = renderToStaticMarkup(createElement(OrganizationsErrorState, { retryable: false }));

    expect(html).toContain('role="alert"');
    expect(html).toContain('<h1');
    expect(html).toContain('Organizations');
    expect(html).toContain('Organizations unavailable');
    expect(html).not.toContain('Try again');
    expect(html).toContain('href="https://kilo.ai/support"');
    expect(html).toContain('Contact support');
    expect(html).toContain('rel="noopener noreferrer"');
  });
});

describe('OrganizationsPage', () => {
  it('renders the page heading, single primary CTA, and organizations list', async () => {
    const markup = renderToStaticMarkup(await OrganizationsPage());

    expect(mockGetServerComponentUserOrRedirect).toHaveBeenCalledWith('/users/sign_in');
    expect(mockGetUserOrganizationsWithSeats).toHaveBeenCalledWith('user-1');
    expect(markup).toContain('<h1');
    expect(markup).toContain('type-title');
    expect(markup).toContain('Organizations');
    expect(markup).toContain('Manage and access your organizations');
    expect(markup).toContain('<div data-testid="topbar-title">Personal workspace</div>');
    expect(markup).not.toContain('<div data-testid="topbar-title">Organizations</div>');
    expect(markup).toContain('flex w-full min-w-0 flex-col gap-6');
    expect(markup).not.toContain('max-w-4xl');
    expect(markup).toContain('href="/organizations/org-1"');
    expect(markup).toContain('Manage workspace');
    expect(markup).toContain('Create organization');
    expect(markup).toContain('href="/organizations/new"');
    expect(markup).toContain('bg-primary');
    expect(markup).toContain('text-primary-foreground');
    expect(markup).toContain('min-h-11');
    expect(markup).toContain('lucide-plus');
    expect(markup).toContain('shrink-0 self-start sm:self-auto');
    expect(markup).not.toContain('w-full sm:w-auto');
    expect(markup.match(/Create organization/g)).toHaveLength(1);
    expect(markup).not.toContain('Create new organization');
    expect(markup).not.toContain('border-dashed');
    expect(markup).not.toContain('role="alert"');
  });

  it('renders the page heading and single primary CTA in the empty state', async () => {
    mockGetUserOrganizationsWithSeats.mockResolvedValue([]);

    const markup = renderToStaticMarkup(await OrganizationsPage());

    expect(markup).toContain('<h1');
    expect(markup).toContain('Organizations');
    expect(markup).toContain('Manage and access your organizations');
    expect(markup).toContain('<div data-testid="topbar-title">Personal workspace</div>');
    expect(markup).toContain('flex w-full min-w-0 flex-col gap-6');
    expect(markup).not.toContain('max-w-4xl');
    expect(markup).toContain('Scale with Kilo Code teams');
    expect(markup).toContain('Create organization');
    expect(markup).toContain('href="/organizations/new"');
    expect(markup).toContain('lucide-plus');
    expect(markup).toContain('shrink-0 self-start sm:self-auto');
    expect(markup).not.toContain('w-full sm:w-auto');
    expect(markup.match(/Create organization/g)).toHaveLength(1);
    expect(markup.match(/href="\/organizations\/new"/g)).toHaveLength(1);
    expect(markup).not.toContain('Start free trial');
    expect(markup).not.toContain('role="alert"');
  });

  it('constrains the CTA width and keeps organization cards in one horizontal row', async () => {
    const markup = renderToStaticMarkup(await OrganizationsPage());

    const createHrefIndex = markup.indexOf('href="/organizations/new"');
    const createLinkTag = markup.slice(
      markup.lastIndexOf('<a', createHrefIndex),
      markup.indexOf('>', createHrefIndex) + 1
    );
    expect(createLinkTag).toContain('min-h-11');
    expect(createLinkTag).toContain('sm:min-h-9');
    expect(createLinkTag).toContain('sm:pointer-coarse:min-h-11');
    expect(createLinkTag).toContain('h-control-default');
    expect(createLinkTag).not.toContain('h-10');
    expect(createLinkTag).not.toContain('w-full');
    expect(markup).toContain('lucide-plus');

    const cardHrefIndex = markup.indexOf('href="/organizations/org-1"');
    const cardStart = markup.lastIndexOf('<a', cardHrefIndex);
    const cardLinkTag = markup.slice(cardStart, markup.indexOf('>', cardHrefIndex) + 1);
    const cardHtml = markup.slice(cardStart, markup.indexOf('</a>', cardHrefIndex) + 4);
    expect(cardLinkTag).toContain('items-center justify-between');
    expect(cardHtml).not.toContain('flex-col');
    expect(cardHtml).not.toContain('self-start');
    expect(cardHtml).toContain('sr-only sm:not-sr-only');
  });

  it('renders a retryable alert with the page heading and reports transient load failures', async () => {
    mockGetUserOrganizationsWithSeats.mockRejectedValue(
      Object.assign(new Error('Connection terminated unexpectedly'), { code: 'ECONNRESET' })
    );

    const markup = renderToStaticMarkup(await OrganizationsPage());

    expect(markup).toContain('<h1');
    expect(markup).toContain('Organizations');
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

  it('renders a non-retryable alert with the page heading for permanent load failures', async () => {
    mockGetUserOrganizationsWithSeats.mockRejectedValue(
      new Error('permission denied for table organizations')
    );

    const markup = renderToStaticMarkup(await OrganizationsPage());

    expect(markup).toContain('<h1');
    expect(markup).toContain('Organizations');
    expect(markup).toContain('role="alert"');
    expect(markup).toContain('Organizations unavailable');
    expect(markup).toContain('Contact support');
    expect(markup).not.toContain('Try again');
  });
});
