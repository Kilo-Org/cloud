jest.mock('@/components/organizations/OrganizationByPageLayout', () => ({
  OrganizationByPageLayout: jest.fn(),
}));
jest.mock('@/components/cloud-agent-next/NewSessionPanel', () => ({
  NewSessionPanel: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/user/server', () => ({
  getUserFromAuthOrRedirect: jest.fn(),
}));

import { afterAll, beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import React from 'react';
import type OrganizationCloudPageDefault from './page';
import type * as LayoutModule from '@/components/organizations/OrganizationByPageLayout';
import type * as NewSessionPanelModule from '@/components/cloud-agent-next/NewSessionPanel';
import type * as UserServerModule from '@kilocode/web-shared/lib/user/server';

const { OrganizationByPageLayout: mockLayout } = jest.requireMock<typeof LayoutModule>(
  '@/components/organizations/OrganizationByPageLayout'
);
const { NewSessionPanel: mockNewSessionPanel } = jest.requireMock<typeof NewSessionPanelModule>(
  '@/components/cloud-agent-next/NewSessionPanel'
);
const { getUserFromAuthOrRedirect: mockGetUserFromAuthOrRedirect } = jest.requireMock<
  typeof UserServerModule
>('@kilocode/web-shared/lib/user/server');

const previousReact = Reflect.get(globalThis, 'React');
let OrganizationCloudPage: typeof OrganizationCloudPageDefault;

beforeAll(async () => {
  Reflect.set(globalThis, 'React', React);
  ({ default: OrganizationCloudPage } = await import('./page'));
});

afterAll(() => {
  if (previousReact === undefined) Reflect.deleteProperty(globalThis, 'React');
  else Reflect.set(globalThis, 'React', previousReact);
});

describe('OrganizationCloudPage', () => {
  beforeEach(() => {
    jest.resetAllMocks();
  });

  it('delegates auth to OrganizationByPageLayout and reuses its resolved userId', async () => {
    const params = Promise.resolve({ id: 'org-1' });
    const panel = jest.mocked(mockNewSessionPanel).mockReturnValue({ type: 'panel' } as never);

    const result = await OrganizationCloudPage({ params });

    expect(React.isValidElement(result)).toBe(true);
    const element = result as React.ReactElement<{
      params: Promise<{ id: string }>;
      render: (props: {
        userId: string;
        organization: { id: string };
        role: string;
        isGlobalAdmin: boolean;
        isSupport: boolean;
      }) => React.ReactNode;
    }>;
    expect(element.type).toBe(mockLayout);
    expect(element.props.params).toBe(params);

    const rendered = element.props.render({
      userId: 'user-1',
      organization: { id: 'org-1' },
      role: 'member',
      isGlobalAdmin: false,
      isSupport: false,
    });
    expect(React.isValidElement(rendered)).toBe(true);
    expect((rendered as React.ReactElement).props).toEqual({
      userId: 'user-1',
      organizationId: 'org-1',
    });
    expect(panel).not.toHaveBeenCalled();
    expect(mockGetUserFromAuthOrRedirect).not.toHaveBeenCalled();
  });

  it('does not authenticate or render NewSessionPanel outside the layout gate', async () => {
    const params = Promise.resolve({ id: 'org-1' });

    const result = await OrganizationCloudPage({ params });

    expect(React.isValidElement(result)).toBe(true);
    expect((result as React.ReactElement).type).toBe(mockLayout);
    expect(mockGetUserFromAuthOrRedirect).not.toHaveBeenCalled();
    expect(mockLayout).not.toHaveBeenCalled();
    expect(mockNewSessionPanel).not.toHaveBeenCalled();
  });
});
