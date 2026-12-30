import React from 'react';
import { beforeEach, describe, expect, it, jest } from '@jest/globals';
import { collectElements } from '@/tests/helpers/react-tree.helper';
import { ORGANIZATION_BILLING_ROLES } from '@kilocode/app-shared/organizations';
import type * as OrganizationOnboardingChecklistModule from '@/lib/organizations/onboarding-checklist';

const ORG_ID = '123e4567-e89b-12d3-a456-426614174000';
const URL_ORG_ID = ORG_ID.toUpperCase();
const ENCODED_ORG_ID = `%31${ORG_ID.slice(1)}`;

const mockGetAuthorizedOrgContext = jest.fn<(...args: unknown[]) => Promise<unknown>>();
const mockGetOrganizationOnboardingStateForOrganization =
  jest.fn<(organization: unknown) => Promise<unknown>>();
const mockGetOrganizationOnboardingState = jest.fn<(organizationId: string) => Promise<unknown>>();
const mockCaptureException = jest.fn();
const mockRedirect = jest.fn((url: string): never => {
  throw new Error(`NEXT_REDIRECT:${url}`);
});
const mockSignInUrlWithCallbackPath = jest.fn(async () => 'https://signin.example');
const mockAdminNetworkRefusalFor = jest.fn((_denial: unknown) => ({
  message: 'off the admin network',
}));
const mockAdminStepUpGate = jest.fn((_props: unknown) => null);
const mockAdminAccessDenied = jest.fn((_props: unknown) => null);
const mockOrganizationContextProvider = jest.fn((_props: unknown) => null);
const mockOrganizationAdminContextProvider = jest.fn((_props: unknown) => null);

(globalThis as typeof globalThis & { React: typeof React }).React = React;

jest.mock('@sentry/nextjs', () => ({ captureException: mockCaptureException }));
jest.mock('next/navigation', () => ({ redirect: mockRedirect }));
jest.mock('@/lib/organizations/organization-auth', () => ({
  getAuthorizedOrgContext: mockGetAuthorizedOrgContext,
}));
jest.mock('@/lib/admin/require-admin-page', () => ({
  AdminStepUpGate: mockAdminStepUpGate,
}));
jest.mock('@/app/admin/components/AdminAccessDenied', () => ({
  AdminAccessDenied: mockAdminAccessDenied,
}));
jest.mock('@kilocode/web-shared/lib/admin/admin-network', () => ({
  adminNetworkRefusalFor: mockAdminNetworkRefusalFor,
}));
jest.mock('@kilocode/web-shared/lib/user/server', () => ({
  signInUrlWithCallbackPath: mockSignInUrlWithCallbackPath,
}));
jest.mock('@/components/organizations/OrganizationContext', () => ({
  OrganizationContextProvider: mockOrganizationContextProvider,
}));
jest.mock('@/components/organizations/OrganizationContextWrapper', () => ({
  OrganizationAdminContextProvider: mockOrganizationAdminContextProvider,
}));
jest.mock('@/components/organizations/SupportAccessRequestDialog', () => ({
  SupportAccessRequestDialog: () => null,
}));
jest.mock('@/lib/organizations/onboarding-checklist', () => {
  const actual = jest.requireActual<typeof OrganizationOnboardingChecklistModule>(
    '@/lib/organizations/onboarding-checklist'
  );
  return {
    ...actual,
    getOrganizationOnboardingStateForOrganization:
      mockGetOrganizationOnboardingStateForOrganization,
    getOrganizationOnboardingState: mockGetOrganizationOnboardingState,
  };
});

type LayoutProps = {
  children?: React.ReactNode;
  params: Promise<{ id: string }>;
};
type Layout = (props: LayoutProps) => Promise<React.ReactNode>;

// The layout module imports mocked bindings, which initialize after a static
// import would evaluate `layout.tsx`, so load it lazily.
async function loadLayout(): Promise<Layout> {
  return (await import('./layout')).default as Layout;
}

function authorizedResult() {
  return {
    success: true as const,
    data: {
      user: { id: 'user-1', role: 'owner', is_admin: false },
      organization: { id: ORG_ID, created_by_kilo_user_id: 'creator-1' },
    },
  };
}

function paramsFor(id: string): LayoutProps['params'] {
  return Promise.resolve({ id });
}

describe('WelcomeLayout authorization and rendering', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockGetAuthorizedOrgContext.mockResolvedValue(authorizedResult());
    mockGetOrganizationOnboardingStateForOrganization.mockRejectedValue(
      new Error('server checklist work must not run during layout rendering')
    );
    mockGetOrganizationOnboardingState.mockRejectedValue(
      new Error('existing organization lookup must not run')
    );
  });

  it('renders authorized children with organization context and starts no server checklist work', async () => {
    const WelcomeLayout = await loadLayout();
    const child = React.createElement('span', null, 'wizard');
    const tree = await WelcomeLayout({
      children: child,
      params: paramsFor(URL_ORG_ID),
    });

    expect(mockGetAuthorizedOrgContext).toHaveBeenCalledWith(
      URL_ORG_ID,
      ORGANIZATION_BILLING_ROLES,
      { surface: 'server-component' }
    );
    expect(mockGetOrganizationOnboardingStateForOrganization).not.toHaveBeenCalled();
    expect(mockGetOrganizationOnboardingState).not.toHaveBeenCalled();
    expect(mockCaptureException).not.toHaveBeenCalled();

    const elements = collectElements(tree);
    const provider = elements.find(
      element => element.type === mockOrganizationAdminContextProvider
    );
    expect(provider?.props.role).toBe('owner');
    expect(provider?.props.children).toBe(child);
    expect(
      elements.find(element => element.type === mockOrganizationContextProvider)
    ).toBeUndefined();
  });

  it('decodes URL organization ids before authorization', async () => {
    const WelcomeLayout = await loadLayout();
    await WelcomeLayout({
      children: React.createElement('span', null, 'wizard'),
      params: paramsFor(ENCODED_ORG_ID),
    });

    expect(mockGetAuthorizedOrgContext).toHaveBeenCalledWith(ORG_ID, ORGANIZATION_BILLING_ROLES, {
      surface: 'server-component',
    });
    expect(mockGetOrganizationOnboardingStateForOrganization).not.toHaveBeenCalled();
  });

  it('short-circuits rendering on every authorization denial branch', async () => {
    const WelcomeLayout = await loadLayout();

    mockGetAuthorizedOrgContext.mockResolvedValueOnce({
      success: false,
      nextResponse: { status: 401 },
    });
    await expect(WelcomeLayout({ children: null, params: paramsFor(ORG_ID) })).rejects.toThrow(
      'NEXT_REDIRECT:https://signin.example'
    );
    expect(mockSignInUrlWithCallbackPath).toHaveBeenCalledTimes(1);

    mockGetAuthorizedOrgContext.mockResolvedValueOnce({
      success: false,
      nextResponse: { status: 403 },
      stepUp: { action: 'organization.read' },
    });
    const stepUpTree = await WelcomeLayout({ children: null, params: paramsFor(ORG_ID) });
    expect(
      collectElements(stepUpTree).find(element => element.type === mockAdminStepUpGate)?.props
    ).toEqual({ requirement: { action: 'organization.read' } });

    const denial = { status: 403, reason: 'admin-network', isPlatformAdmin: true };
    mockGetAuthorizedOrgContext.mockResolvedValueOnce({
      success: false,
      nextResponse: { status: 403 },
      adminNetworkDenial: denial,
    });
    const denialTree = await WelcomeLayout({ children: null, params: paramsFor(ORG_ID) });
    expect(mockAdminNetworkRefusalFor).toHaveBeenCalledWith(denial);
    expect(
      collectElements(denialTree).find(element => element.type === mockAdminAccessDenied)?.props
    ).toEqual({ message: 'off the admin network' });

    mockGetAuthorizedOrgContext.mockResolvedValueOnce({
      success: false,
      nextResponse: { status: 404 },
    });
    await expect(WelcomeLayout({ children: null, params: paramsFor(ORG_ID) })).rejects.toThrow(
      'NEXT_REDIRECT:/profile'
    );

    expect(mockGetOrganizationOnboardingStateForOrganization).not.toHaveBeenCalled();
    expect(mockGetOrganizationOnboardingState).not.toHaveBeenCalled();
    expect(mockCaptureException).not.toHaveBeenCalled();
  });
});
