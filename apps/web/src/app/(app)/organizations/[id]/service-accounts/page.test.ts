import React from 'react';
import { afterAll, beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import type { AuthorizedOrgData } from '@/lib/organizations/organization-auth';

const ORG_ID = 'org-1';
const previousReact = Reflect.get(globalThis, 'React');

beforeAll(() => {
  Reflect.set(globalThis, 'React', React);
});

afterAll(() => {
  if (previousReact === undefined) Reflect.deleteProperty(globalThis, 'React');
  else Reflect.set(globalThis, 'React', previousReact);
});

const mockGetAuthorizedOrgContext = jest.fn();
const mockGetCredentialCardReference = jest.fn(
  async (_userId: string, _auth: unknown) => 'session-ref-1'
);
const mockCanManageOrganization = jest.fn((_role: string | undefined) => false);

jest.mock('@kilocode/app-shared/organizations', () => ({
  canManageOrganization: mockCanManageOrganization,
}));
jest.mock('@/lib/organizations/organization-auth', () => ({
  getAuthorizedOrgContext: mockGetAuthorizedOrgContext,
}));
jest.mock('@/components/organizations/OrganizationByPageLayout', () => ({
  OrganizationByPageLayout: () => null,
}));
jest.mock('@/components/organizations/ServiceAccountsManager', () => ({
  ServiceAccountsManager: () => null,
}));
jest.mock('@kilocode/web-shared/lib/uts-bff/credential-management', () => ({
  getCredentialCardReference: mockGetCredentialCardReference,
}));

type LayoutProps = {
  params: Promise<{ id: string }>;
  render: (args: {
    role: AuthorizedOrgData['user']['role'];
    organization: AuthorizedOrgData['organization'];
    isGlobalAdmin: boolean;
    isSupport: boolean;
    auth: AuthorizedOrgData;
  }) => React.ReactNode;
};

function authFor(access: AuthorizedOrgData['access'], role: string): AuthorizedOrgData {
  return {
    user: { id: 'user-1', role, is_admin: false },
    organization: { id: ORG_ID, name: 'Org One' },
    access,
  } as unknown as AuthorizedOrgData;
}

async function renderServiceAccounts(auth: AuthorizedOrgData, role: string) {
  const { default: OrganizationServiceAccountsPage } = await import('./page');
  const output = await OrganizationServiceAccountsPage({ params: Promise.resolve({ id: ORG_ID }) });
  const layout = output as React.ReactElement<LayoutProps>;
  const content = layout.props.render({
    role: role as AuthorizedOrgData['user']['role'],
    organization: auth.organization,
    isGlobalAdmin: false,
    isSupport: false,
    auth,
  });
  if (
    React.isValidElement<Record<string, unknown>>(content) &&
    typeof content.type === 'function'
  ) {
    const Component = content.type as unknown as (
      props: Record<string, unknown>
    ) => Promise<React.ReactNode>;
    return await Component(content.props);
  }
  return content;
}

function propsOf(node: React.ReactNode): { organizationId: string; sessionRef: string | null } {
  return (node as React.ReactElement<{ organizationId: string; sessionRef: string | null }>).props;
}

describe('OrganizationServiceAccountsPage', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockCanManageOrganization.mockImplementation(
      (role: string | undefined) => role === 'owner' || role === 'admin'
    );
  });

  it('reuses the layout auth context for member owners without re-authorizing', async () => {
    const auth = authFor({ kind: 'member', role: 'owner' }, 'owner');

    const result = await renderServiceAccounts(auth, 'owner');

    expect(mockGetAuthorizedOrgContext).not.toHaveBeenCalled();
    expect(mockCanManageOrganization.mock.calls).toEqual([['owner'], ['owner']]);
    expect(mockGetCredentialCardReference).toHaveBeenCalledTimes(1);
    expect(mockGetCredentialCardReference).toHaveBeenCalledWith('user-1', auth);
    expect(propsOf(result)).toEqual({
      organizationId: ORG_ID,
      sessionRef: 'session-ref-1',
    });
  });

  it('reuses the layout auth context for member admins', async () => {
    const auth = authFor({ kind: 'member', role: 'admin' }, 'admin');

    const result = await renderServiceAccounts(auth, 'admin');

    expect(mockGetAuthorizedOrgContext).not.toHaveBeenCalled();
    expect(mockCanManageOrganization.mock.calls).toEqual([['admin'], ['admin']]);
    expect(mockGetCredentialCardReference).toHaveBeenCalledTimes(1);
    expect(mockGetCredentialCardReference).toHaveBeenCalledWith('user-1', auth);
    expect(propsOf(result)).toEqual({
      organizationId: ORG_ID,
      sessionRef: 'session-ref-1',
    });
  });

  it('does not issue a credential card reference for non-member staff admissions', async () => {
    const auth = authFor({ kind: 'legacy_admin', role: 'owner' }, 'owner');

    const result = await renderServiceAccounts(auth, 'owner');

    expect(mockGetAuthorizedOrgContext).not.toHaveBeenCalled();
    expect(mockGetCredentialCardReference).not.toHaveBeenCalled();
    expect(propsOf(result)).toEqual({
      organizationId: ORG_ID,
      sessionRef: null,
    });
  });

  it('renders the notice for members without an owner or admin role', async () => {
    const auth = authFor({ kind: 'member', role: 'member' }, 'member');

    const result = await renderServiceAccounts(auth, 'member');

    expect(mockGetAuthorizedOrgContext).not.toHaveBeenCalled();
    expect(mockGetCredentialCardReference).not.toHaveBeenCalled();
    expect((result as React.ReactElement<{ children: string }>).props.children).toContain(
      'Only organization owners and admins can manage service accounts.'
    );
  });

  it('renders the notice for billing managers', async () => {
    const auth = authFor({ kind: 'member', role: 'billing_manager' }, 'billing_manager');

    const result = await renderServiceAccounts(auth, 'billing_manager');

    expect(mockGetAuthorizedOrgContext).not.toHaveBeenCalled();
    expect(mockCanManageOrganization.mock.calls).toEqual([['billing_manager']]);
    expect(mockGetCredentialCardReference).not.toHaveBeenCalled();
    expect((result as React.ReactElement<{ children: string }>).props.children).toContain(
      'Only organization owners and admins can manage service accounts.'
    );
  });

  it('delegates the page gate to the canonical organization role helper', async () => {
    const auth = authFor({ kind: 'member', role: 'owner' }, 'owner');
    mockCanManageOrganization.mockImplementationOnce(() => false);

    const result = await renderServiceAccounts(auth, 'owner');

    expect(mockGetCredentialCardReference).not.toHaveBeenCalled();
    expect((result as React.ReactElement<{ children: string }>).props.children).toContain(
      'Only organization owners and admins can manage service accounts.'
    );
  });

  it('delegates the credential card gate to the canonical organization role helper', async () => {
    const auth = authFor({ kind: 'member', role: 'owner' }, 'owner');
    mockCanManageOrganization.mockReturnValueOnce(true).mockReturnValueOnce(false);

    const result = await renderServiceAccounts(auth, 'owner');

    expect(mockGetCredentialCardReference).not.toHaveBeenCalled();
    expect(propsOf(result)).toEqual({
      organizationId: ORG_ID,
      sessionRef: null,
    });
  });
});
