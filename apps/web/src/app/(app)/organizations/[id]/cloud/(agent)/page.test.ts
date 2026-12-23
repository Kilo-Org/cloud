import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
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

const ORG_ID = 'org-123';
const USER_ID = 'user-456';

const mockGetUserFromAuthOrRedirect = jest.fn(async () => {
  throw new Error('OrganizationCloudPage must not authenticate directly');
});
const mockNewSessionPanel = jest.fn((_props: { userId: string; organizationId: string }) =>
  React.createElement('div', { 'data-testid': 'new-session-panel' })
);
let mockAuthorized = true;
const mockOrganizationByPageLayout = jest.fn((props: LayoutProps) => {
  if (!mockAuthorized) {
    return React.createElement('div', { 'data-testid': 'denied' });
  }
  return props.render({
    role: 'owner',
    organization: { id: ORG_ID },
    isGlobalAdmin: false,
    isSupport: false,
    auth: { user: { id: USER_ID } },
  });
});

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

describe('OrganizationCloudPage', () => {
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

  beforeEach(() => {
    jest.clearAllMocks();
    mockAuthorized = true;
  });

  it('authenticates once via OrganizationByPageLayout and reuses its auth context', async () => {
    const params = Promise.resolve({ id: ORG_ID });
    const OrganizationCloudPage = await loadPage();

    const page = await OrganizationCloudPage({ params });

    const markup = renderToStaticMarkup(page);

    expect(mockGetUserFromAuthOrRedirect).not.toHaveBeenCalled();
    expect(mockOrganizationByPageLayout).toHaveBeenCalledTimes(1);
    expect(markup).toContain('new-session-panel');
    expect(mockNewSessionPanel).toHaveBeenCalledTimes(1);
    expect(mockNewSessionPanel.mock.calls[0]?.[0]).toEqual({
      userId: USER_ID,
      organizationId: ORG_ID,
    });
  });

  it('does not render the panel when the layout denies access', async () => {
    mockAuthorized = false;
    const OrganizationCloudPage = await loadPage();

    const page = await OrganizationCloudPage({ params: Promise.resolve({ id: ORG_ID }) });

    const markup = renderToStaticMarkup(page);

    expect(mockGetUserFromAuthOrRedirect).not.toHaveBeenCalled();
    expect(markup).toContain('denied');
    expect(mockNewSessionPanel).not.toHaveBeenCalled();
  });
});
