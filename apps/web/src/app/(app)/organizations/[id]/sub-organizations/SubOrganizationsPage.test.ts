import * as React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import { SubOrganizationsPage } from './SubOrganizationsPage';
import type { SubOrganizationSection } from './sections';

const mockOverview = jest.fn();
const mockUsage = jest.fn();
const mockPeople = jest.fn();
const mockCredits = jest.fn();
const mockModels = jest.fn();
const mockPermissions = jest.fn();
const mockUsageBreakdown = jest.fn();
const mockRouterPush = jest.fn();
const mockRouterPrefetch = jest.fn();

jest.mock('next/navigation', () => ({
  useRouter: () => ({ push: mockRouterPush, replace: jest.fn(), prefetch: mockRouterPrefetch }),
  useSearchParams: () => new URLSearchParams(),
}));

const mockTriggerProps = new Map<string, { onMouseEnter?: () => void; onFocus?: () => void }>();

jest.mock('@/components/ui/tabs', () => ({
  Tabs: (props: { children?: unknown }) => props.children ?? null,
  TabsList: (props: { children?: unknown }) => props.children ?? null,
  TabsContent: (props: { children?: unknown }) => props.children ?? null,
  TabsTrigger: (props: { value: string; onMouseEnter?: () => void; onFocus?: () => void }) => {
    mockTriggerProps.set(props.value, {
      onMouseEnter: props.onMouseEnter,
      onFocus: props.onFocus,
    });
    return null;
  },
}));

jest.mock('@/app/api/organizations/hooks', () => ({
  useOrganizationWithMembers: () => emptyQuery,
  useSubOrganizationOverview: (...args: unknown[]) => mockOverview(...args),
  useSubOrganizationUsage: (...args: unknown[]) => mockUsage(...args),
  useSubOrganizationPeople: (...args: unknown[]) => mockPeople(...args),
  useSubOrganizationCredits: (...args: unknown[]) => mockCredits(...args),
  useSubOrganizationModelPolicy: (...args: unknown[]) => mockModels(...args),
  useSubOrganizationPermissions: (...args: unknown[]) => mockPermissions(...args),
}));

jest.mock('@/components/usage-analytics/hooks', () => {
  const actual = jest.requireActual<Record<string, unknown>>('@/components/usage-analytics/hooks');
  return {
    ...actual,
    useUsageBreakdown: (...args: unknown[]) => mockUsageBreakdown(...args),
  };
});

jest.mock('@/components/SetPageTitle', () => ({
  SetPageTitle: () => null,
}));

jest.mock('./distribute-funds/DistributeFundsPage', () => ({
  DistributeFundsPage: () => null,
}));

globalThis.React = React;

const organizationId = '00000000-0000-0000-0000-000000000000';

const emptyQuery = { isLoading: false, error: null, data: undefined };

function renderPage(activeSection: SubOrganizationSection) {
  return renderToStaticMarkup(
    React.createElement(SubOrganizationsPage, { organizationId, activeSection })
  );
}

beforeEach(() => {
  jest.clearAllMocks();
  mockTriggerProps.clear();
  mockOverview.mockReturnValue(emptyQuery);
  mockUsage.mockReturnValue(emptyQuery);
  mockPeople.mockReturnValue(emptyQuery);
  mockCredits.mockReturnValue(emptyQuery);
  mockModels.mockReturnValue(emptyQuery);
  mockPermissions.mockReturnValue(emptyQuery);
});

describe('SubOrganizationsPage query gating', () => {
  it.each(['people', 'distribute-funds', 'models', 'permissions'] as const)(
    'does not request overview, spend, or usage data on the %s section',
    section => {
      renderPage(section);

      expect(mockOverview).toHaveBeenCalledWith(organizationId, { enabled: false });
      expect(mockUsage).toHaveBeenCalledTimes(2);
      for (const call of mockUsage.mock.calls) {
        expect(call[0]).toMatchObject({ organizationId, enabled: false });
      }
      expect(mockUsageBreakdown).not.toHaveBeenCalled();
    }
  );

  it.each(['overview', 'credits'] as const)(
    'requests the 30-day spend and only the layout queries needed on %s',
    section => {
      renderPage(section);

      expect(mockOverview).toHaveBeenCalledWith(organizationId, {
        enabled: section === 'overview',
      });
      expect(mockUsage).toHaveBeenCalledTimes(2);
      expect(mockUsage).toHaveBeenCalledWith(
        expect.objectContaining({
          organizationId,
          granularity: 'day',
          enabled: true,
        })
      );
      expect(mockUsage).toHaveBeenCalledWith(
        expect.objectContaining({
          organizationId,
          enabled: false,
        })
      );
      expect(mockUsageBreakdown).not.toHaveBeenCalled();
    }
  );

  it('requests only the selected-period usage query on the usage section', () => {
    renderPage('usage');

    expect(mockOverview).toHaveBeenCalledWith(organizationId, { enabled: false });
    expect(mockUsage).toHaveBeenCalledTimes(2);
    expect(mockUsage).toHaveBeenCalledWith(
      expect.objectContaining({
        organizationId,
        granularity: 'day',
        enabled: false,
      })
    );
    expect(mockUsage).toHaveBeenCalledWith(
      expect.objectContaining({
        organizationId,
        granularity: 'day',
        enabled: true,
      })
    );
    expect(mockUsageBreakdown).not.toHaveBeenCalled();
  });
});

describe('SubOrganizationsPage tab prefetch', () => {
  it.each([
    'overview',
    'people',
    'usage',
    'credits',
    'distribute-funds',
    'models',
    'permissions',
  ] as const)('prefetches the %s route on hover and focus intent', section => {
    renderPage('overview');
    const handlers = mockTriggerProps.get(section);
    if (!handlers) throw new Error(`missing trigger handlers for ${section}`);
    const expectedHref = `/organizations/${encodeURIComponent(organizationId)}/sub-organizations/${section}`;

    handlers.onMouseEnter?.();
    expect(mockRouterPrefetch).toHaveBeenCalledWith(expectedHref);

    mockRouterPrefetch.mockClear();
    handlers.onFocus?.();
    expect(mockRouterPrefetch).toHaveBeenCalledWith(expectedHref);
  });
});
