import React from 'react';
import { afterAll, beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';

type LayoutRenderArgs = {
  role: string;
  organization: { id: string };
  isGlobalAdmin: boolean;
  isSupport: boolean;
  auth: { user: { id: string } };
};
type LayoutProps = {
  params: Promise<{ id: string }>;
  render: (args: LayoutRenderArgs) => React.ReactNode;
};
type PanelProps = { userId: string; organizationId: string };

const ORG_ID = 'org-123';
const USER_ID = 'user-456';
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

const mockGetUserFromAuthOrRedirect = jest.fn(async () => ({ id: USER_ID }));
const mockNewSessionPanel = jest.fn((_props: PanelProps) => null);
const mockOrganizationByPageLayout = jest.fn((_props: LayoutProps) => null);

jest.mock('@kilocode/web-shared/lib/user/server', () => ({
  getUserFromAuthOrRedirect: mockGetUserFromAuthOrRedirect,
}));
jest.mock('@/components/organizations/OrganizationByPageLayout', () => ({
  OrganizationByPageLayout: mockOrganizationByPageLayout,
}));
jest.mock('@/components/cloud-agent-next/NewSessionPanel', () => ({
  NewSessionPanel: mockNewSessionPanel,
}));

async function loadPage() {
  const { default: OrganizationCloudPage } = await import('./page');
  return OrganizationCloudPage;
}

function renderArgs(overrides: Partial<LayoutRenderArgs> = {}): LayoutRenderArgs {
  return {
    role: 'owner',
    organization: { id: ORG_ID },
    isGlobalAdmin: false,
    isSupport: false,
    auth: { user: { id: USER_ID } },
    ...overrides,
  };
}

describe('OrganizationCloudPage', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('delegates auth to the layout and maps its auth context onto the new-session panel', async () => {
    const params = Promise.resolve({ id: ORG_ID });
    const OrganizationCloudPage = await loadPage();

    const output = (await OrganizationCloudPage({ params })) as React.ReactElement<LayoutProps>;
    const layout = output;

    expect(layout.type).toBe(mockOrganizationByPageLayout);
    expect(layout.props.params).toBe(params);
    expect(mockGetUserFromAuthOrRedirect).not.toHaveBeenCalled();
    expect(mockOrganizationByPageLayout).not.toHaveBeenCalled();
    expect(mockNewSessionPanel).not.toHaveBeenCalled();

    const panel = layout.props.render(renderArgs()) as React.ReactElement<PanelProps>;

    expect(panel.type).toBe(mockNewSessionPanel);
    expect(panel.props).toEqual({ userId: USER_ID, organizationId: ORG_ID });
  });

  it('uses the auth context supplied by the layout instead of a separate user lookup', async () => {
    const layoutAuth = { user: { id: 'user-789' } };
    const layoutOrganization = { id: 'org-999' };
    const OrganizationCloudPage = await loadPage();

    const output = (await OrganizationCloudPage({
      params: Promise.resolve({ id: ORG_ID }),
    })) as React.ReactElement<LayoutProps>;
    const panel = output.props.render(
      renderArgs({ auth: layoutAuth, organization: layoutOrganization })
    ) as React.ReactElement<PanelProps>;

    expect(panel.type).toBe(mockNewSessionPanel);
    expect(panel.props).toEqual({
      userId: layoutAuth.user.id,
      organizationId: layoutOrganization.id,
    });
    expect(mockGetUserFromAuthOrRedirect).not.toHaveBeenCalled();
  });
});
