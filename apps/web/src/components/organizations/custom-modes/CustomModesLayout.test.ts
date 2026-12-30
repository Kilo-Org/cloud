import React, { createElement } from 'react';
import type * as ReactModule from 'react';
import type * as ReactQuery from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import {
  accountQueryRetryDelay,
  retryTransientAccountQuery,
} from '@/components/profile/account-query-retry';
import type * as OrganizationHooks from '@/app/api/organizations/hooks';
import type { CustomModesLayout as CustomModesLayoutComponent } from './CustomModesLayout';

(globalThis as typeof globalThis & { React: typeof React }).React = React;

type QueryOptionsInput = {
  trpc?: { context?: { skipBatch?: boolean } };
  retry?: (failureCount: number, error: unknown) => boolean;
  retryDelay?: (failureCount: number, error: unknown) => number;
};

type ErrorCardProps = {
  title: string;
  description: string;
  error: unknown;
  onRetry: () => void;
};

const mockUseQuery = jest.fn();
const mockModesListQueryOptions = jest.fn((input: unknown, options?: QueryOptionsInput) => ({
  queryKey: ['organizations', 'modes', 'list', input],
  ...options,
}));
const mockUseOrganizationModes = jest.fn();
const mockUseOrganizationWithMembers = jest.fn();
const mockRouterRefresh = jest.fn();
const mockUseFeatureFlagEnabled = jest.fn(() => false);
const mockRefetch = jest.fn<() => Promise<void>>();
const mockErrorCard = jest.fn((_props: ErrorCardProps) => null);
const mockModeDrawer = jest.fn((_props: { children?: React.ReactNode }) => null);
let CustomModesLayout: typeof CustomModesLayoutComponent;

jest.mock('@tanstack/react-query', () => ({
  ...jest.requireActual<typeof ReactQuery>('@tanstack/react-query'),
  useQuery: (...args: unknown[]) => mockUseQuery(...args),
  useMutation: () => ({ isPending: false, mutateAsync: jest.fn() }),
  useQueryClient: () => ({ invalidateQueries: jest.fn(), setQueryData: jest.fn() }),
}));

jest.mock('@/lib/trpc/utils', () => ({
  useTRPC: () => ({
    organizations: {
      modes: {
        list: { queryOptions: mockModesListQueryOptions },
      },
    },
  }),
}));

jest.mock('@/app/api/organizations/hooks', () => ({
  useOrganizationModes: (...args: unknown[]) => mockUseOrganizationModes(...args),
  useDeleteOrganizationMode: () => ({ isPending: false, mutateAsync: jest.fn() }),
  useOrganizationWithMembers: (...args: unknown[]) => mockUseOrganizationWithMembers(...args),
  useOrganizationTrialStatus: () => 'active',
}));

jest.mock('next/navigation', () => ({
  useRouter: () => ({ refresh: mockRouterRefresh }),
}));

jest.mock('@/components/ErrorCard', () => ({
  ErrorCard: (props: ErrorCardProps) => mockErrorCard(props),
}));

jest.mock('@/components/SetPageTitle', () => ({
  SetPageTitle: () => null,
}));

jest.mock('../LockableContainer', () => ({
  LockableContainer: ({ children }: { children?: React.ReactNode }) =>
    jest
      .requireActual<typeof ReactModule>('react')
      .createElement(jest.requireActual<typeof ReactModule>('react').Fragment, null, children),
}));

jest.mock('../OrganizationContextWrapper', () => ({
  useEffectiveOrganizationRole: () => ({ userRole: 'owner', isKiloAdmin: false }),
}));

jest.mock('@/lib/organizations/use-organization-read-only', () => ({
  useOrganizationReadOnly: () => false,
}));

jest.mock('posthog-js/react', () => ({
  useFeatureFlagEnabled: () => mockUseFeatureFlagEnabled(),
}));

jest.mock('sonner', () => ({
  toast: { success: jest.fn(), error: jest.fn() },
}));

jest.mock('motion/react', () => ({
  motion: {
    div: ({ children }: { children?: React.ReactNode }) =>
      jest.requireActual<typeof ReactModule>('react').createElement('div', null, children),
  },
}));

jest.mock('@/components/ui/button', () => ({
  Button: ({ children }: { children?: React.ReactNode }) => {
    const React = jest.requireActual<typeof ReactModule>('react');
    return React.createElement('button', { type: 'button' }, children);
  },
}));

jest.mock('@/components/ui/badge', () => ({
  Badge: ({ children }: { children?: React.ReactNode }) => {
    const React = jest.requireActual<typeof ReactModule>('react');
    return React.createElement('span', null, children);
  },
}));

jest.mock('@/components/ui/card', () => {
  const React = jest.requireActual<typeof ReactModule>('react');
  const Wrapper = ({ children }: { children?: React.ReactNode }) =>
    React.createElement('div', null, children);
  const Title = ({ children }: { children?: React.ReactNode }) =>
    React.createElement('h3', null, children);
  return {
    Card: Wrapper,
    CardContent: Wrapper,
    CardHeader: Wrapper,
    CardTitle: Title,
  };
});

jest.mock('@/components/ui/tooltip', () => {
  const React = jest.requireActual<typeof ReactModule>('react');
  const Wrapper = ({ children }: { children?: React.ReactNode }) =>
    React.createElement(React.Fragment, null, children);
  return {
    Tooltip: Wrapper,
    TooltipContent: () => null,
    TooltipTrigger: Wrapper,
  };
});

jest.mock('@/components/ui/dialog', () => ({
  Dialog: () => null,
  DialogContent: () => null,
  DialogDescription: () => null,
  DialogFooter: () => null,
  DialogHeader: () => null,
  DialogTitle: () => null,
}));

jest.mock('./ModeDrawer', () => ({
  ModeDrawer: (props: { children?: React.ReactNode }) => mockModeDrawer(props),
}));

jest.mock('./NewModeForm', () => ({
  NewModeForm: () => null,
}));

jest.mock('./EditModeForm', () => ({
  EditModeForm: () => null,
}));

describe('CustomModesLayout', () => {
  beforeAll(async () => {
    ({ CustomModesLayout } = await import('./CustomModesLayout'));
  });

  beforeEach(() => {
    jest.clearAllMocks();
    mockUseOrganizationModes.mockReturnValue({
      data: undefined,
      isLoading: false,
      error: new Error('Failed to fetch'),
      refetch: mockRefetch,
    });
    mockUseOrganizationWithMembers.mockReturnValue({ data: undefined });
    mockUseFeatureFlagEnabled.mockReturnValue(false);
  });

  it('retries loading modes when the error card retry action is clicked', () => {
    renderToStaticMarkup(
      createElement(CustomModesLayout, { organizationId: 'org-1', role: 'owner' })
    );

    expect(mockErrorCard).toHaveBeenCalledTimes(1);
    const props = mockErrorCard.mock.calls[0]?.[0];
    expect(props).toMatchObject({
      title: 'Custom Modes',
      description: 'Error loading custom modes',
    });

    props?.onRetry();
    expect(mockRefetch).toHaveBeenCalledTimes(1);
  });

  it('keeps rendering loaded modes when a background refetch fails', () => {
    mockUseOrganizationModes.mockReturnValue({
      data: { modes: [] },
      isLoading: false,
      error: new Error('Failed to fetch'),
      refetch: mockRefetch,
    });

    const html = renderToStaticMarkup(
      createElement(CustomModesLayout, { organizationId: 'org-1', role: 'owner' })
    );

    expect(mockErrorCard).not.toHaveBeenCalled();
    expect(html).toContain('Built-in Modes');
  });

  it('disables the organization query when initialOrganization is provided', () => {
    mockUseOrganizationModes.mockReturnValue({
      data: { modes: [] },
      isLoading: false,
      error: null,
      refetch: mockRefetch,
    });

    renderToStaticMarkup(
      createElement(CustomModesLayout, {
        organizationId: 'org-1',
        role: 'owner',
        initialOrganization: { plan: 'teams', settings: {} as never },
      })
    );

    expect(mockUseOrganizationWithMembers).toHaveBeenCalledWith('org-1', { enabled: false });
  });

  it('enables the organization query when initialOrganization is omitted', () => {
    renderToStaticMarkup(
      createElement(CustomModesLayout, { organizationId: 'org-1', role: 'owner' })
    );

    expect(mockUseOrganizationWithMembers).toHaveBeenCalledWith('org-1', { enabled: true });
  });

  it('renders plan and route settings from initialOrganization without organization data', () => {
    mockUseFeatureFlagEnabled.mockReturnValue(true);
    mockUseOrganizationModes.mockReturnValue({
      data: { modes: [] },
      isLoading: false,
      error: null,
      refetch: mockRefetch,
    });

    const html = renderToStaticMarkup(
      createElement(CustomModesLayout, {
        organizationId: 'org-1',
        role: 'owner',
        initialOrganization: {
          plan: 'enterprise',
          settings: {
            org_auto_model: { routes: { code: 'org/route' } },
          } as never,
        },
      })
    );

    expect(html).toContain('org/route');
    expect(html).toContain('Saved Organization Auto route (inactive)');
    const drawerProps = mockModeDrawer.mock.calls[0]?.[0];
    const modeForm = React.isValidElement<{ canSetDefaultModel?: boolean }>(drawerProps?.children)
      ? drawerProps.children
      : undefined;
    expect(modeForm?.props.canSetDefaultModel).toBe(true);
  });

  it('does not let stale cached organization data shadow initialOrganization', () => {
    mockUseFeatureFlagEnabled.mockReturnValue(true);
    mockUseOrganizationModes.mockReturnValue({
      data: { modes: [] },
      isLoading: false,
      error: null,
      refetch: mockRefetch,
    });
    mockUseOrganizationWithMembers.mockReturnValue({
      data: {
        plan: 'teams',
        settings: { org_auto_model: { routes: { code: 'stale/route' } } },
      },
      dataUpdatedAt: 1,
    });

    const html = renderToStaticMarkup(
      createElement(CustomModesLayout, {
        organizationId: 'org-1',
        role: 'owner',
        initialOrganization: {
          plan: 'enterprise',
          settings: {
            org_auto_model: { routes: { code: 'fresh/route' } },
          } as never,
        },
      })
    );

    expect(html).toContain('fresh/route');
    expect(html).not.toContain('stale/route');
    const drawerProps = mockModeDrawer.mock.calls[0]?.[0];
    const modeForm = React.isValidElement<{ canSetDefaultModel?: boolean }>(drawerProps?.children)
      ? drawerProps.children
      : undefined;
    expect(modeForm?.props.canSetDefaultModel).toBe(true);
  });

  it('prefers the server snapshot on first render even when cached data has a newer timestamp', () => {
    mockUseFeatureFlagEnabled.mockReturnValue(true);
    mockUseOrganizationModes.mockReturnValue({
      data: { modes: [] },
      isLoading: false,
      error: null,
      refetch: mockRefetch,
    });
    mockUseOrganizationWithMembers.mockReturnValue({
      data: {
        plan: 'teams',
        settings: { org_auto_model: { routes: { code: 'cached/route' } } },
      },
      dataUpdatedAt: Number.MAX_SAFE_INTEGER,
    });

    const html = renderToStaticMarkup(
      createElement(CustomModesLayout, {
        organizationId: 'org-1',
        role: 'owner',
        initialOrganization: {
          plan: 'enterprise',
          settings: {
            org_auto_model: { routes: { code: 'fresh/route' } },
          } as never,
        },
      })
    );

    expect(html).toContain('fresh/route');
    expect(html).not.toContain('cached/route');
    const drawerProps = mockModeDrawer.mock.calls[0]?.[0];
    const modeForm = React.isValidElement<{ canSetDefaultModel?: boolean }>(drawerProps?.children)
      ? drawerProps.children
      : undefined;
    expect(modeForm?.props.canSetDefaultModel).toBe(true);
  });

  it('queries organization modes unbatched with bounded transient retries', () => {
    const actualHooks = jest.requireActual<typeof OrganizationHooks>(
      '@/app/api/organizations/hooks'
    );

    function ModesHookProbe() {
      actualHooks.useOrganizationModes('org-1');
      return null;
    }
    renderToStaticMarkup(createElement(ModesHookProbe));

    expect(mockModesListQueryOptions).toHaveBeenCalledWith(
      { organizationId: 'org-1' },
      {
        trpc: { context: { skipBatch: true } },
        retry: retryTransientAccountQuery,
        retryDelay: accountQueryRetryDelay,
      }
    );
    const options = mockModesListQueryOptions.mock.calls[0]?.[1];
    if (!options) throw new Error('missing organization modes query options');
    expect(options.retry?.(0, new Error('Failed to fetch'))).toBe(true);
    expect(options.retry?.(3, new Error('Failed to fetch'))).toBe(false);
    expect(options.retry?.(0, { data: { code: 'BAD_REQUEST', httpStatus: 400 } })).toBe(false);
  });
});
