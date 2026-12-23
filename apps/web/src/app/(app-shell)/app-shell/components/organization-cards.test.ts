import { afterAll, beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import React, { createElement, Fragment } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { SSOSignupOrganization } from '@/components/organizations/SSOSignupCard';
import type * as OrganizationCardsModule from './organization-cards';

const mockUseOrganizationWithMembers = jest.fn(() => {
  throw new Error('AppShellSsoCard must not call useOrganizationWithMembers');
});
const mockSsoProps: Array<Record<string, unknown>> = [];
const mockDataCollectionProps: Array<Record<string, unknown>> = [];

jest.mock('@/app/api/organizations/hooks', () => ({
  useOrganizationWithMembers: mockUseOrganizationWithMembers,
}));
jest.mock('@/components/organizations/SSOSignupCard', () => ({
  SSOSignupCard: (props: Record<string, unknown>) => {
    mockSsoProps.push(props);
    return createElement('output', {
      'data-card': 'sso',
      'data-shell': String(props.shell),
    });
  },
}));
jest.mock('@/components/organizations/OrganizationDataCollectionCard', () => ({
  OrganizationDataCollectionCard: (props: Record<string, unknown>) => {
    mockDataCollectionProps.push(props);
    return createElement('output', { 'data-card': 'data-collection' });
  },
}));
jest.mock('@/components/organizations/OrganizationContext', () => ({
  OrganizationContextProvider: ({ children }: { children?: React.ReactNode }) =>
    createElement(Fragment, null, children),
}));

const organization: SSOSignupOrganization = {
  id: '00000000-0000-0000-0000-000000000000',
  sso_domains: ['example.com'],
  effectiveSsoPolicy: { required: false, source: null, domains: [], configurationError: false },
};

const initialSsoConfig = {
  kind: 'status' as const,
  isDomainVerified: true,
  hasConnection: false,
  domain: 'example.com',
};

const previousReact = Reflect.get(globalThis, 'React');
let AppShellSsoCard: typeof OrganizationCardsModule.AppShellSsoCard;
let AppShellDataCollectionCard: typeof OrganizationCardsModule.AppShellDataCollectionCard;

beforeAll(async () => {
  Object.assign(globalThis, { React });
  ({ AppShellSsoCard, AppShellDataCollectionCard } = await import('./organization-cards'));
});

afterAll(() => {
  if (previousReact === undefined) Reflect.deleteProperty(globalThis, 'React');
  else Reflect.set(globalThis, 'React', previousReact);
});

beforeEach(() => {
  mockUseOrganizationWithMembers.mockClear();
  mockSsoProps.length = 0;
  mockDataCollectionProps.length = 0;
});

describe('AppShellSsoCard', () => {
  it('renders SSOSignupCard with shell and server-loaded SSO data', () => {
    const markup = renderToStaticMarkup(
      createElement(AppShellSsoCard, {
        organization,
        role: 'owner' as const,
        initialSsoConfig,
      })
    );

    expect(markup).toContain('data-card="sso"');
    expect(markup).toContain('data-shell="true"');
    expect(mockUseOrganizationWithMembers).not.toHaveBeenCalled();
    expect(mockSsoProps).toHaveLength(1);
    expect(mockSsoProps[0]).toMatchObject({
      organization,
      role: 'owner',
      shell: true,
      initialSsoConfig,
    });
  });

  it('forwards a server-loaded false SSO configuration', () => {
    renderToStaticMarkup(
      createElement(AppShellSsoCard, {
        organization,
        role: 'member' as const,
        initialSsoConfig: false,
      })
    );

    expect(mockSsoProps[0]).toMatchObject({
      organization,
      role: 'member',
      shell: true,
      initialSsoConfig: false,
    });
  });
});

describe('AppShellDataCollectionCard', () => {
  it('passes a null data-collection policy and server read-only state', () => {
    const markup = renderToStaticMarkup(
      createElement(AppShellDataCollectionCard, {
        organizationId: organization.id,
        role: 'owner' as const,
        initialDataCollection: null,
        initialReadOnly: true,
      })
    );

    expect(markup).toContain('data-card="data-collection"');
    expect(mockDataCollectionProps).toHaveLength(1);
    expect(mockDataCollectionProps[0]).toMatchObject({
      organizationId: organization.id,
      initialDataCollection: null,
      initialReadOnly: true,
    });
  });
});
