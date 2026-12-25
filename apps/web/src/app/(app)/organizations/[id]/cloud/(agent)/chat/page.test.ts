jest.mock('@/lib/organizations/organization-auth', () => ({
  getAuthorizedOrgContext: jest.fn(),
}));
jest.mock('@/lib/auth/server-component-auth', () => ({
  getServerComponentAuth: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/user/server', () => ({
  signInUrlWithCallbackPath: jest.fn(),
}));
jest.mock('next/navigation', () => ({
  redirect: jest.fn((url: string) => {
    throw new Error(`redirect:${url}`);
  }),
}));
jest.mock('@/lib/admin/require-admin-page', () => {
  const ReactActual = jest.requireActual('react') as typeof React;
  return {
    AdminStepUpGate: ({ requirement }: { requirement: { code: string } }) =>
      ReactActual.createElement('div', { 'data-step-up': requirement.code }),
  };
});
jest.mock('./CloudChatPageWrapperNext', () => {
  const ReactActual = jest.requireActual('react') as typeof React;
  return {
    CloudChatPageWrapperNext: ({ organizationRole }: { organizationRole: string }) =>
      ReactActual.createElement('main', { 'data-role': organizationRole }),
  };
});
jest.mock('@/components/cloud-agent-next/LegacySessionViewer', () => ({
  LegacySessionViewer: () => null,
}));
jest.mock('@/components/cloud-agent-next/server/PrefetchedCloudChat', () => ({
  PrefetchedCloudChat: () => null,
}));
jest.mock('@/components/cloud-agent-next/server/read-known-models', () => ({
  readKnownModels: jest.fn(async () => []),
}));
jest.mock('@/components/cloud-agent-next/server/redirect-to-session-scope', () => ({
  redirectToSessionScope: jest.fn(),
}));
jest.mock('@/components/organizations/SupportAccessRequestDialog', () => ({
  SupportAccessRequestDialog: () => null,
}));

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from '@jest/globals';
import React from 'react';
import { NextResponse } from 'next/server';
import { renderToStaticMarkup } from 'react-dom/server';
import type { Organization } from '@kilocode/db/schema';
import { cleanupDbForTest } from '@kilocode/web-shared/lib/drizzle';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { createTestOrganization } from '@kilocode/web-shared/tests/helpers/organization.helper';
import type * as OrganizationAuth from '@/lib/organizations/organization-auth';
import type * as UserServer from '@kilocode/web-shared/lib/user/server';
import type * as NextNavigation from 'next/navigation';
import type * as ServerComponentAuth from '@/lib/auth/server-component-auth';
import type * as RedirectToSessionScope from '@/components/cloud-agent-next/server/redirect-to-session-scope';
import OrganizationCloudChatPage from './page';

type AuthResult = Awaited<ReturnType<typeof OrganizationAuth.getAuthorizedOrgContext>>;

const previousReact = Reflect.get(globalThis, 'React');
const { getAuthorizedOrgContext } = jest.requireMock<typeof OrganizationAuth>(
  '@/lib/organizations/organization-auth'
);
const { getServerComponentAuth } = jest.requireMock<typeof ServerComponentAuth>(
  '@/lib/auth/server-component-auth'
);
const { signInUrlWithCallbackPath } = jest.requireMock<typeof UserServer>(
  '@kilocode/web-shared/lib/user/server'
);
const { redirect } = jest.requireMock<typeof NextNavigation>('next/navigation');
const { redirectToSessionScope } = jest.requireMock<typeof RedirectToSessionScope>(
  '@/components/cloud-agent-next/server/redirect-to-session-scope'
);
const { CloudChatPageWrapperNext } = jest.requireMock<{
  CloudChatPageWrapperNext: unknown;
}>('./CloudChatPageWrapperNext');
const { PrefetchedCloudChat } = jest.requireMock<{
  PrefetchedCloudChat: unknown;
}>('@/components/cloud-agent-next/server/PrefetchedCloudChat');
const mockAuth = jest.mocked(getAuthorizedOrgContext);
const mockGetServerComponentAuth = jest.mocked(getServerComponentAuth);
const mockSignInUrl = jest.mocked(signInUrlWithCallbackPath);
const mockRedirect = jest.mocked(redirect);
const mockRedirectToSessionScope = jest.mocked(redirectToSessionScope);

beforeAll(() => {
  Reflect.set(globalThis, 'React', React);
});

afterAll(() => {
  if (previousReact === undefined) Reflect.deleteProperty(globalThis, 'React');
  else Reflect.set(globalThis, 'React', previousReact);
});

function render(organizationId: string) {
  return OrganizationCloudChatPage({
    params: Promise.resolve({ id: organizationId }),
    searchParams: Promise.resolve({}),
  });
}

function refusal(status: number, error: string): Extract<AuthResult, { success: false }> {
  return { success: false, nextResponse: NextResponse.json({ error }, { status }) };
}

describe('OrganizationCloudChatPage', () => {
  let organization: Organization;

  beforeEach(async () => {
    mockAuth.mockReset();
    mockGetServerComponentAuth.mockReset();
    mockGetServerComponentAuth.mockResolvedValue({
      user: { id: 'auth-user' },
      authFailedResponse: null,
    } as never);
    mockRedirectToSessionScope.mockReset();
    mockRedirect.mockClear();
    mockSignInUrl.mockReset();
    const owner = await insertTestUser();
    organization = await createTestOrganization('Chat org', owner.id, 0);
  });

  afterEach(async () => {
    await cleanupDbForTest();
  });

  it('renders the chat for a member with the granted role', async () => {
    const member = await insertTestUser();
    mockAuth.mockResolvedValue({
      success: true,
      data: {
        user: { ...member, role: 'member' },
        organization,
        access: { kind: 'member', role: 'member' },
      },
    });

    const html = renderToStaticMarkup(await render(organization.id));

    expect(html).toContain('data-role="member"');
    expect(mockRedirect).not.toHaveBeenCalled();
  });

  it('renders the step-up gate in place when the staff guard needs a proof', async () => {
    mockAuth.mockResolvedValue({
      ...refusal(403, 'MFA_REQUIRED'),
      stepUp: {
        code: 'MFA_REQUIRED',
        actionClass: 'support_read',
        purpose: 'session',
        maxAgeSeconds: 1800,
      },
    });

    const html = renderToStaticMarkup(await render(organization.id));

    expect(html).toBe('<div data-step-up="MFA_REQUIRED"></div>');
    expect(mockRedirect).not.toHaveBeenCalled();
  });

  it('renders the admin network refusal for staff off the corporate network', async () => {
    mockAuth.mockResolvedValue({
      ...refusal(403, 'Admin access is limited to the corporate network'),
      adminNetworkDenial: 'outside-allowlist',
    });

    const html = renderToStaticMarkup(await render(organization.id));

    expect(html).toContain('Access Denied');
    expect(html).toContain('limited to the corporate network');
    expect(mockRedirect).not.toHaveBeenCalled();
  });

  it('renders the support access needed state for a platform admin denied with 403', async () => {
    mockAuth.mockResolvedValue({
      ...refusal(403, 'Support access required'),
      denial: { status: 403, reason: 'support_grant_required', isPlatformAdmin: true },
    });

    const html = renderToStaticMarkup(await render(organization.id));

    expect(html).toContain('Access needed');
    expect(html).toContain(organization.name);
    expect(mockRedirect).not.toHaveBeenCalled();
  });

  it('renders the support access needed state for a platform admin denied with 503', async () => {
    mockAuth.mockResolvedValue({
      ...refusal(503, 'Support access lookup failed'),
      denial: { status: 503, reason: 'support_grant_lookup_failed', isPlatformAdmin: true },
    });

    const html = renderToStaticMarkup(await render(organization.id));

    expect(html).toContain('Access needed');
    expect(html).toContain('Refresh the page to try again');
    expect(mockRedirect).not.toHaveBeenCalled();
  });

  it('keeps the profile redirect for a non-admin 403 denial', async () => {
    mockAuth.mockResolvedValue({
      ...refusal(403, 'Support access required'),
      denial: { status: 403, reason: 'support_grant_required', isPlatformAdmin: false },
    });

    await expect(render(organization.id)).rejects.toThrow('redirect:/profile');
  });

  it('keeps the profile redirect for a refusal without a step-up requirement', async () => {
    mockAuth.mockResolvedValue(refusal(404, 'Organization not found'));

    await expect(render(organization.id)).rejects.toThrow('redirect:/profile');
  });

  it('keeps the sign-in redirect for an unauthenticated request', async () => {
    mockSignInUrl.mockResolvedValue('/users/sign_in');
    mockAuth.mockResolvedValue(refusal(401, 'Unauthorized'));

    await expect(render(organization.id)).rejects.toThrow('redirect:/users/sign_in');
  });

  it('renders the shell immediately while transcript hydration streams behind Suspense with the resolved auth', async () => {
    const member = await insertTestUser();
    const resolvedAuth = {
      user: { ...member, role: 'member' },
      authFailedResponse: null,
    };
    const prefetched = {
      session_id: 'ses_12345678901234567890123456',
      kilo_user_id: member.id,
      organization_id: organization.id,
      cloud_agent_session_id: null,
      cloud_agent_worktree_id: null,
      parent_session_id: null,
    } as never;
    mockGetServerComponentAuth.mockResolvedValue(resolvedAuth as never);
    mockAuth.mockResolvedValue({
      success: true,
      data: {
        user: { ...member, role: 'member' },
        organization,
        access: { kind: 'member', role: 'member' },
      },
    });
    mockRedirectToSessionScope.mockResolvedValue(prefetched);

    const element = await OrganizationCloudChatPage({
      params: Promise.resolve({ id: organization.id }),
      searchParams: Promise.resolve({ sessionId: 'ses_12345678901234567890123456' }),
    });

    expect(mockAuth).toHaveBeenCalledWith(organization.id, undefined, {
      surface: 'server-component',
      resolvedAuth,
    });
    expect(mockRedirectToSessionScope).toHaveBeenCalledWith(
      expect.objectContaining({ resolvedAuth })
    );
    expect(element.type).toBe(React.Fragment);
    const children = React.Children.toArray(
      (element as React.ReactElement<{ children: React.ReactNode }>).props.children
    );
    expect(children).toHaveLength(2);
    const [shell, hydration] = children;
    expect(React.isValidElement(shell) ? shell.type : null).toBe(CloudChatPageWrapperNext);
    expect(React.isValidElement(hydration) ? hydration.type : null).toBe(React.Suspense);
    const hydrationChildren = React.Children.toArray(
      (hydration as React.ReactElement<{ children: React.ReactNode }>).props.children
    );
    expect(hydrationChildren).toHaveLength(1);
    const prefetch = hydrationChildren[0];
    expect(React.isValidElement(prefetch) ? prefetch.type : null).toBe(PrefetchedCloudChat);
    expect(
      (prefetch as React.ReactElement<{ resolvedAuth?: unknown; prefetchedSession?: unknown }>)
        .props.resolvedAuth
    ).toBe(resolvedAuth);
    expect(
      (prefetch as React.ReactElement<{ resolvedAuth?: unknown; prefetchedSession?: unknown }>)
        .props.prefetchedSession
    ).toBe(prefetched);
  });
});
