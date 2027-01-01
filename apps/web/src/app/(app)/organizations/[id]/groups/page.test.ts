import React from 'react';
import { afterAll, beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import type { OrganizationRole } from '@kilocode/app-shared/organizations';

type LayoutRenderArgs = {
  role: OrganizationRole;
  organization: { id: string; plan: string };
};
type LayoutProps = {
  params: Promise<{ id: string }>;
  render: (args: LayoutRenderArgs) => React.ReactNode;
};
type GroupsPageProps = {
  organizationId: string;
  role: OrganizationRole;
  plan: string;
};

const ORG_ID = '00000000-0000-4000-8000-000000000008';
const previousReact = Reflect.get(globalThis, 'React');

beforeAll(() => {
  Reflect.set(globalThis, 'React', React);
});

afterAll(() => {
  if (previousReact === undefined) {
    Reflect.deleteProperty(globalThis, 'React');
  } else {
    Reflect.set(globalThis, 'React', previousReact);
  }
});

const mockRedirect = jest.fn((_url: string) => {
  throw new Error('NEXT_REDIRECT');
});
const mockIsOrganizationGroupsEnabled = jest.fn((_plan: string | null | undefined) => false);
const mockOrganizationByPageLayout = jest.fn((_props: LayoutProps) => null);
const mockOrganizationGroupsPage = jest.fn((_props: GroupsPageProps) => null);

jest.mock('next/navigation', () => ({
  redirect: mockRedirect,
}));
jest.mock('@kilocode/app-shared/organizations', () => ({
  isOrganizationGroupsEnabled: mockIsOrganizationGroupsEnabled,
}));
jest.mock('@/components/organizations/OrganizationByPageLayout', () => ({
  OrganizationByPageLayout: mockOrganizationByPageLayout,
}));
jest.mock('@/components/organizations/groups/OrganizationGroupsPage', () => ({
  OrganizationGroupsPage: mockOrganizationGroupsPage,
}));

async function renderGroupsPage(args: LayoutRenderArgs) {
  const { default: GroupsPage } = await import('./page');
  const output = (await GroupsPage({
    params: Promise.resolve({ id: ORG_ID }),
  })) as React.ReactElement<LayoutProps>;
  expect(output.type).toBe(mockOrganizationByPageLayout);
  return output.props.render(args);
}

describe('GroupsPage', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('redirects when the canonical entitlement predicate denies the plan', async () => {
    mockIsOrganizationGroupsEnabled.mockReturnValue(false);

    await expect(
      renderGroupsPage({
        role: 'owner',
        organization: { id: ORG_ID, plan: 'enterprise' },
      })
    ).rejects.toThrow('NEXT_REDIRECT');

    expect(mockIsOrganizationGroupsEnabled).toHaveBeenCalledWith('enterprise');
    expect(mockRedirect).toHaveBeenCalledWith(`/organizations/${ORG_ID}`);
    expect(mockOrganizationGroupsPage).not.toHaveBeenCalled();
  });

  it('renders the groups page when the canonical entitlement predicate allows the plan', async () => {
    mockIsOrganizationGroupsEnabled.mockReturnValue(true);

    const element = await renderGroupsPage({
      role: 'owner',
      organization: { id: ORG_ID, plan: 'pro' },
    });

    expect(mockIsOrganizationGroupsEnabled).toHaveBeenCalledWith('pro');
    expect(mockRedirect).not.toHaveBeenCalled();
    expect(element).toEqual(
      expect.objectContaining({
        type: mockOrganizationGroupsPage,
        props: { organizationId: ORG_ID, role: 'owner', plan: 'pro' },
      })
    );
  });
});
