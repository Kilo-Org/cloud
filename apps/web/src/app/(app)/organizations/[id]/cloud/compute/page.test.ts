import React from 'react';
import { afterAll, beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import type { OrganizationRole } from '@kilocode/app-shared/organizations';

type LayoutRenderArgs = {
  role: OrganizationRole;
  organization: { id: string };
  isGlobalAdmin: boolean;
};
type LayoutProps = {
  params: Promise<{ id: string }>;
  render: (args: LayoutRenderArgs) => React.ReactNode;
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

const mockNotFound = jest.fn(() => {
  throw new Error('NEXT_NOT_FOUND');
});
const mockRedirect = jest.fn((_url: string) => {
  throw new Error('NEXT_REDIRECT');
});
const mockCanManageOrganization = jest.fn((_role: OrganizationRole | undefined) => false);
const mockOrganizationByPageLayout = jest.fn((_props: LayoutProps) => null);

jest.mock('next/navigation', () => ({
  notFound: mockNotFound,
  redirect: mockRedirect,
}));
jest.mock('@kilocode/app-shared/organizations', () => ({
  canManageOrganization: mockCanManageOrganization,
}));
jest.mock('@/components/organizations/OrganizationByPageLayout', () => ({
  OrganizationByPageLayout: mockOrganizationByPageLayout,
}));

async function renderPage(args: LayoutRenderArgs) {
  const { default: OrganizationComputePage } = await import('./page');
  const output = (await OrganizationComputePage({
    params: Promise.resolve({ id: ORG_ID }),
  })) as React.ReactElement<LayoutProps>;
  expect(output.type).toBe(mockOrganizationByPageLayout);
  void output.props.render(args);
}

function layoutArgs(overrides: Partial<LayoutRenderArgs> = {}): LayoutRenderArgs {
  return {
    role: 'member',
    organization: { id: ORG_ID },
    isGlobalAdmin: false,
    ...overrides,
  };
}

describe('OrganizationComputePage', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('redirects when the shared predicate authorizes a role that is not owner/admin', async () => {
    mockCanManageOrganization.mockReturnValue(true);

    await expect(renderPage(layoutArgs({ role: 'billing_manager' }))).rejects.toThrow(
      'NEXT_REDIRECT'
    );

    expect(mockCanManageOrganization).toHaveBeenCalledWith('billing_manager');
    expect(mockRedirect).toHaveBeenCalledWith(`/organizations/${ORG_ID}/cloud?settings=compute`);
    expect(mockNotFound).not.toHaveBeenCalled();
  });

  it('calls notFound when the shared predicate denies a role that is owner/admin', async () => {
    mockCanManageOrganization.mockReturnValue(false);

    await expect(renderPage(layoutArgs({ role: 'owner' }))).rejects.toThrow('NEXT_NOT_FOUND');

    expect(mockCanManageOrganization).toHaveBeenCalledWith('owner');
    expect(mockNotFound).toHaveBeenCalledTimes(1);
    expect(mockRedirect).not.toHaveBeenCalled();
  });

  it('allows global admins without consulting the organization role predicate', async () => {
    mockCanManageOrganization.mockReturnValue(false);

    await expect(renderPage(layoutArgs({ role: 'member', isGlobalAdmin: true }))).rejects.toThrow(
      'NEXT_REDIRECT'
    );

    expect(mockCanManageOrganization).not.toHaveBeenCalled();
    expect(mockRedirect).toHaveBeenCalledWith(`/organizations/${ORG_ID}/cloud?settings=compute`);
    expect(mockNotFound).not.toHaveBeenCalled();
  });
});
