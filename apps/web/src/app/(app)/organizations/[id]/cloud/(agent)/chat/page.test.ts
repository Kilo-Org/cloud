jest.mock('@/lib/organizations/organization-auth', () => ({
  getAuthorizedOrgContext: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/user/server', () => ({
  signInUrlWithCallbackPath: jest.fn(),
  getUserFromAuth: jest.fn(),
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
jest.mock('@/components/cloud-agent-next/server/PrefetchedCloudChat', () => {
  const ReactActual = jest.requireActual('react') as typeof React;
  return {
    PrefetchedCloudChat: ({
      sessionId,
      organizationId,
      resolvedAuth,
      children,
    }: {
      sessionId: string;
      organizationId: string | null;
      resolvedAuth?: unknown;
      children?: unknown;
    }) =>
      ReactActual.createElement(
        'aside',
        {
          'data-prefetch-session': sessionId,
          'data-prefetch-organization': organizationId ?? '',
          'data-prefetch-auth': resolvedAuth === undefined ? 'none' : 'resolved',
        },
        children as never
      ),
  };
});
jest.mock('@/components/cloud-agent-next/server/read-known-models', () => ({
  readKnownModels: jest.fn(async () => []),
}));
jest.mock('@/components/cloud-agent-next/server/redirect-to-session-scope', () => ({
  redirectToSessionScope: jest.fn(),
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
import type * as ReadKnownModels from '@/components/cloud-agent-next/server/read-known-models';
import type * as RedirectToSessionScope from '@/components/cloud-agent-next/server/redirect-to-session-scope';
import OrganizationCloudChatPage from './page';

type AuthResult = Awaited<ReturnType<typeof OrganizationAuth.getAuthorizedOrgContext>>;

const previousReact = Reflect.get(globalThis, 'React');
const { getAuthorizedOrgContext } = jest.requireMock<typeof OrganizationAuth>(
  '@/lib/organizations/organization-auth'
);
const { signInUrlWithCallbackPath, getUserFromAuth } = jest.requireMock<typeof UserServer>(
  '@kilocode/web-shared/lib/user/server'
);
const { redirect } = jest.requireMock<typeof NextNavigation>('next/navigation');
const { redirectToSessionScope } = jest.requireMock<typeof RedirectToSessionScope>(
  '@/components/cloud-agent-next/server/redirect-to-session-scope'
);
const { readKnownModels } = jest.requireMock<typeof ReadKnownModels>(
  '@/components/cloud-agent-next/server/read-known-models'
);
const mockAuth = jest.mocked(getAuthorizedOrgContext);
const mockSignInUrl = jest.mocked(signInUrlWithCallbackPath);
const mockGetUserFromAuth = jest.mocked(getUserFromAuth);
const mockRedirect = jest.mocked(redirect);
const mockRedirectToSessionScope = jest.mocked(redirectToSessionScope);
const mockReadKnownModels = jest.mocked(readKnownModels);

beforeAll(() => {
  Reflect.set(globalThis, 'React', React);
});

afterAll(() => {
  if (previousReact === undefined) Reflect.deleteProperty(globalThis, 'React');
  else Reflect.set(globalThis, 'React', previousReact);
});

function render(organizationId: string, searchParams: { sessionId?: string; at?: string } = {}) {
  return OrganizationCloudChatPage({
    params: Promise.resolve({ id: organizationId }),
    searchParams: Promise.resolve(searchParams),
  });
}

function refusal(status: number, error: string): Extract<AuthResult, { success: false }> {
  return { success: false, nextResponse: NextResponse.json({ error }, { status }) };
}

describe('OrganizationCloudChatPage', () => {
  let organization: Organization;

  beforeEach(async () => {
    mockAuth.mockReset();
    mockRedirect.mockClear();
    mockSignInUrl.mockReset();
    mockGetUserFromAuth.mockReset();
    mockGetUserFromAuth.mockResolvedValue({
      user: { id: 'resolved-user' } as never,
      authFailedResponse: null,
    });
    mockRedirectToSessionScope.mockReset();
    mockRedirectToSessionScope.mockResolvedValue(undefined);
    mockReadKnownModels.mockReset();
    mockReadKnownModels.mockResolvedValue([]);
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

  it('keeps the profile redirect for a refusal without a step-up requirement', async () => {
    mockAuth.mockResolvedValue(refusal(404, 'Organization not found'));

    await expect(render(organization.id)).rejects.toThrow('redirect:/profile');
  });

  it('keeps the sign-in redirect for an unauthenticated request', async () => {
    mockSignInUrl.mockResolvedValue('/users/sign_in');
    mockAuth.mockResolvedValue(refusal(401, 'Unauthorized'));

    await expect(render(organization.id)).rejects.toThrow('redirect:/users/sign_in');
  });

  it('resolves params, searchParams, and request auth concurrently', async () => {
    const member = await insertTestUser();
    const auth: UserServer.GetAuthResponse = { user: member, authFailedResponse: null };
    mockAuth.mockResolvedValue({
      success: true,
      data: {
        user: { ...member, role: 'member' },
        organization,
        access: { kind: 'member', role: 'member' },
      },
    });
    const params = Promise.withResolvers<{ id: string }>();
    const searchParams = Promise.withResolvers<{ sessionId?: string; at?: string }>();
    const authDeferred = Promise.withResolvers<UserServer.GetAuthResponse>();
    mockGetUserFromAuth.mockReturnValue(authDeferred.promise);

    const pending = OrganizationCloudChatPage({
      params: params.promise,
      searchParams: searchParams.promise,
    });

    expect(mockGetUserFromAuth).toHaveBeenCalledTimes(1);
    expect(mockAuth).not.toHaveBeenCalled();
    params.resolve({ id: organization.id });
    searchParams.resolve({});
    authDeferred.resolve(auth);

    const html = renderToStaticMarkup(await pending);

    expect(html).toContain('data-role="member"');
    expect(mockAuth).toHaveBeenCalledWith(
      organization.id,
      undefined,
      expect.objectContaining({ resolvedAuth: auth })
    );
  });

  it('reuses resolved auth and starts session-scope redirect and model reads together', async () => {
    const member = await insertTestUser();
    const auth: UserServer.GetAuthResponse = { user: member, authFailedResponse: null };
    mockGetUserFromAuth.mockResolvedValue(auth);
    mockAuth.mockResolvedValue({
      success: true,
      data: {
        user: { ...member, role: 'member' },
        organization,
        access: { kind: 'member', role: 'member' },
      },
    });
    const redirectStarted = Promise.withResolvers<void>();
    const redirectGate = Promise.withResolvers<void>();
    mockRedirectToSessionScope.mockImplementation(async () => {
      redirectStarted.resolve();
      await redirectGate.promise;
    });
    mockReadKnownModels.mockResolvedValue([]);

    const pending = render(organization.id, {
      sessionId: 'ses_12345678901234567890123456',
    });
    await redirectStarted.promise;

    expect(mockReadKnownModels).toHaveBeenCalledTimes(1);
    expect(mockAuth).toHaveBeenCalledWith(
      organization.id,
      undefined,
      expect.objectContaining({ resolvedAuth: auth })
    );
    expect(mockRedirectToSessionScope).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: 'ses_12345678901234567890123456',
        resolvedAuth: auth,
      })
    );
    redirectGate.resolve();
    await pending;
  });

  it('renders the chat shell beside a streamed Suspense hydration boundary', async () => {
    const member = await insertTestUser();
    const auth: UserServer.GetAuthResponse = { user: member, authFailedResponse: null };
    mockGetUserFromAuth.mockResolvedValue(auth);
    mockAuth.mockResolvedValue({
      success: true,
      data: {
        user: { ...member, role: 'member' },
        organization,
        access: { kind: 'member', role: 'member' },
      },
    });
    const sessionId = 'ses_12345678901234567890123456';

    const element = await render(organization.id, { sessionId });
    const root = element as React.ReactElement<{ children: React.ReactNode }>;

    expect(root.type).toBe(React.Fragment);
    const children = React.Children.toArray(root.props.children);
    const shell = children.find(
      child => React.isValidElement(child) && child.type !== React.Suspense
    );
    const boundary = children.find(
      child => React.isValidElement(child) && child.type === React.Suspense
    );
    expect(shell).toBeDefined();
    expect(boundary).toBeDefined();
    const boundaryElement = boundary as React.ReactElement<{
      fallback: unknown;
      children: React.ReactNode;
    }>;
    expect(boundaryElement.props.fallback).toBeNull();
    const prefetch = React.Children.toArray(
      boundaryElement.props.children
    )[0] as React.ReactElement<{
      sessionId: string;
      organizationId: string | null;
      resolvedAuth: unknown;
      children?: unknown;
    }>;
    expect(prefetch.props.sessionId).toBe(sessionId);
    expect(prefetch.props.organizationId).toBe(organization.id);
    expect(prefetch.props.resolvedAuth).toBe(auth);
    expect(prefetch.props.children).toBeUndefined();

    const html = renderToStaticMarkup(element as React.ReactElement);
    expect(html).toContain('data-role="member"');
    expect(html).toContain(`data-prefetch-session="${sessionId}"`);
    expect(html).toContain('data-prefetch-auth="resolved"');
  });
});
