import * as React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextResponse } from 'next/server';
import { eq } from 'drizzle-orm';
import {
  github_app_installations,
  organization_memberships,
  organization_sso_domains,
  platform_integrations,
  type User,
} from '@kilocode/db/schema';
import { SANDBOX_V1_SCOPES } from '@kilocode/uts-contracts';
import { cleanupDbForTest, db } from '@kilocode/web-shared/lib/drizzle';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { createTestOrganization } from '@kilocode/web-shared/tests/helpers/organization.helper';
import {
  createKiloWebClient,
  type KiloWebClient,
} from '@kilocode/web-shared/lib/uts-bff/kilo-web-client';
import { browserSessionCookieNames } from '@kilocode/web-shared/lib/uts-bff/browser-session-config';
import { POST as browserPost } from '@/app/api/factory/workflow-approval/route';
import { POST as handoffPost } from '@/app/api/internal/factory/workflow-approval/route';
import ApprovalPage from '@/app/factory-workflow-approval/page';
import {
  approvalBrowserAuth,
  approvalCsrf,
  browserGrantHandle,
  factoryApprovalSetup,
  recoverFactoryGrant,
  revokeFactoryGrant,
  type FactoryApprovalSetup,
  type FactoryBrowser,
} from './approval-authority';
import { approvalKey, type ApprovalBinding, readApproval } from './approval-state';

Object.assign(globalThis, { React });

jest.mock('next/headers', () => ({ headers: async () => new Headers() }));
jest.mock('@/app/passkey-approval/PasskeyApprovalSignOutButton', () => ({
  PasskeyApprovalSignOutButton: ({ label }: { label: string }) => label,
}));
jest.mock('@kilocode/web-shared/lib/user/server', () => ({}));
jest.mock('./approval-authority', () => ({
  ...jest.requireActual<object>('./approval-authority'),
  approvalBrowserAuth: jest.fn(),
  browserGrantHandle: jest.fn(),
  factoryApprovalSetup: jest.fn(),
  recoverFactoryGrant: jest.fn(),
  revokeFactoryGrant: jest.fn(),
}));

const mockRedisData = new Map<string, string>();
jest.mock('@kilocode/web-shared/lib/redis', () => ({
  getRedisClient: async () => ({
    get: async (key: string) => mockRedisData.get(key) ?? null,
    set: async (key: string, value: string) => {
      if (mockRedisData.has(key)) return null;
      mockRedisData.set(key, value);
      return 'OK';
    },
    eval: async (
      _script: string,
      [key]: [string],
      [before, after, deadline]: [string, string, string]
    ) => {
      if (mockRedisData.get(key) !== before || (deadline && Date.now() >= Number(deadline)))
        return 0;
      mockRedisData.set(key, after);
      return 1;
    },
  }),
}));

const appOrigin = 'http://localhost:3000';
const secret = Buffer.alloc(32, 213).toString('base64url');
const grantId = crypto.randomUUID();
const createGrant = jest.fn<
  ReturnType<KiloWebClient['createWorkflowGrant']>,
  Parameters<KiloWebClient['createWorkflowGrant']>
>();
const makeSession = (user: User): FactoryBrowser => ({
  user,
  authFailedResponse: null,
  webSessionId: crypto.randomUUID(),
  browserSessionFamily: 'uts',
});
const signedOut = () => ({
  user: null,
  authFailedResponse: NextResponse.json(
    { success: false as const, error: 'Unauthorized' },
    { status: 401 }
  ),
});

let binding: ApprovalBinding;
let session: FactoryBrowser;
let setup: FactoryApprovalSetup;
let associationId: string;

function handoff(action: string, override: Partial<ApprovalBinding> = {}, headers?: HeadersInit) {
  return handoffPost(
    new Request(`${appOrigin}/api/internal/factory/workflow-approval`, {
      method: 'POST',
      headers: headers ?? { Authorization: `Bearer ${secret}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ action, ...binding, ...override }),
    })
  );
}

async function browserSubmit(
  action: string,
  csrf?: string,
  headers: HeadersInit = { Origin: appOrigin }
) {
  const record = await readApproval(
    approvalKey(appOrigin, setup.deployment, binding.factory.activationVersion)
  );
  if (!record) throw new Error('Expected a pending approval');
  return browserPost(
    new Request(`${appOrigin}/api/factory/workflow-approval`, {
      method: 'POST',
      headers,
      body: new URLSearchParams({
        request: binding.factory.activationVersion,
        action,
        csrf: csrf ?? approvalCsrf(setup, record, session),
      }),
    })
  );
}

async function html() {
  return renderToStaticMarkup(
    await ApprovalPage({
      searchParams: Promise.resolve({ request: binding.factory.activationVersion }),
    })
  );
}

beforeEach(async () => {
  jest.resetAllMocks();
  mockRedisData.clear();
  const user = await insertTestUser({ id: `oauth/${crypto.randomUUID()}` });
  const org = await createTestOrganization('Synthetic Factory Team', user.id, 0);
  session = makeSession(user);
  binding = {
    userId: user.id,
    deployment: 'factory-fixture',
    organizationId: org.id,
    workflowRevision: 3,
    factory: {
      workspaceId: crypto.randomUUID(),
      workflowId: crypto.randomUUID(),
      activationVersion: crypto.randomUUID(),
      repository: 'acme/example',
    },
  };
  setup = {
    browser: {
      appOrigin,
      environment: 'development',
      issuer: 'http://localhost:9417',
      redirectUri: `${appOrigin}/api/auth/uts/callback`,
      cookies: browserSessionCookieNames('development'),
      client: {
        ...createKiloWebClient({
          environment: 'development',
          issuer: 'http://localhost:9417',
          signingKey: async () => ({ status: 'unavailable' }),
        }),
        createWorkflowGrant: createGrant,
      },
    },
    deployment: binding.deployment,
    organizationId: org.id,
    secret,
  };
  jest.mocked(factoryApprovalSetup).mockReturnValue(setup);
  jest.mocked(approvalBrowserAuth).mockResolvedValue(session);
  jest.mocked(browserGrantHandle).mockResolvedValue('fixture-browser-handle');
  jest.mocked(recoverFactoryGrant).mockResolvedValue(grantId);
  jest.mocked(revokeFactoryGrant).mockResolvedValue(true);
  createGrant.mockResolvedValue({ kind: 'ok', value: grantId });

  const [install] = await db
    .insert(github_app_installations)
    .values({
      github_app_type: 'standard',
      installation_id: '12345',
      lifecycle_state: 'active',
      repository_access: 'selected',
      repositories: [{ id: 123, name: 'example', full_name: 'Acme/Example', private: true }],
    })
    .returning();
  if (!install) throw new Error('Expected fixture installation');
  const [association] = await db
    .insert(platform_integrations)
    .values({
      owned_by_organization_id: org.id,
      platform: 'github',
      integration_type: 'app',
      integration_status: 'active',
      github_connection_role: 'workflow',
      github_app_type: 'standard',
      platform_installation_id: install.installation_id,
      github_installation_id: install.id,
    })
    .returning();
  if (!association) throw new Error('Expected fixture association');
  associationId = association.id;
});

afterEach(async () => {
  jest.restoreAllMocks();
  await cleanupDbForTest();
});

it('separates sign-in from consent, issues once, and recovers only the bound receipt after sign-out', async () => {
  const start = await (await handoff('begin')).json();
  expect(start.approvalUrl).toBe(
    `${appOrigin}/factory-workflow-approval?request=${binding.factory.activationVersion}`
  );
  await expect((await handoff('begin')).json()).resolves.toEqual(start);
  jest.mocked(approvalBrowserAuth).mockResolvedValueOnce(signedOut());
  expect(await html()).toContain('Signing in does not approve the workflow');
  const page = await html();
  for (const value of [
    'Synthetic Factory Team',
    ...Object.values(binding.factory),
    'Approve workflow and spending',
  ])
    expect(page).toContain(value);
  expect(page).not.toContain(grantId);
  expect(page).not.toContain(secret);
  expect(page).not.toContain(binding.userId);
  expect(createGrant).not.toHaveBeenCalled();
  const [first, second] = await Promise.all([browserSubmit('approve'), browserSubmit('approve')]);
  expect([first.status, second.status]).toContain(303);
  expect(createGrant).toHaveBeenCalledTimes(1);
  expect(createGrant).toHaveBeenCalledWith('fixture-browser-handle', {
    purpose: 'factory-workflow',
    scopes: [SANDBOX_V1_SCOPES.use],
    org: binding.organizationId,
    factory: binding.factory,
    idempotency_key: expect.any(String),
  });
  expect(await first.text()).not.toContain(grantId);
  expect(await second.text()).not.toContain(grantId);
  jest.mocked(approvalBrowserAuth).mockResolvedValue(signedOut());
  await expect((await handoff('status')).json()).resolves.toEqual({
    status: 'approved',
    grantId,
    organizationId: binding.organizationId,
    factory: binding.factory,
    workflowRevision: 3,
  });
  await expect((await handoff('status')).json()).resolves.toMatchObject({ grantId });
  expect((await browserSubmit('revoke')).status).toBe(403);
  jest.mocked(approvalBrowserAuth).mockResolvedValue(session);
  expect((await browserSubmit('revoke')).status).toBe(303);
  await expect((await handoff('status')).json()).resolves.toEqual({ status: 'revoked' });
});

it('rejects foreign service and browser credentials, tenants, sessions, and changed activation inputs', async () => {
  expect((await handoff('begin', {}, { Authorization: 'Bearer wrong' })).status).toBe(401);
  expect(
    (await handoff('begin', {}, { Authorization: `Bearer ${secret}`, Cookie: 'session=wrong' }))
      .status
  ).toBe(401);
  expect((await handoff('begin', { deployment: 'other' })).status).toBe(403);
  expect((await handoff('begin', { organizationId: crypto.randomUUID() })).status).toBe(403);
  expect((await handoff('begin')).status).toBe(200);
  expect((await handoff('status', { workflowRevision: 4 })).status).toBe(409);
  expect((await handoff('status', { userId: 'another-user' })).status).toBe(409);
  expect(
    (await handoff('revoke', { factory: { ...binding.factory, repository: 'acme/other' } })).status
  ).toBe(409);
  expect((await browserSubmit('approve', undefined, { Origin: 'http://other.local' })).status).toBe(
    403
  );
  expect((await browserSubmit('approve', secret)).status).toBe(403);
  jest
    .mocked(approvalBrowserAuth)
    .mockResolvedValueOnce(makeSession({ ...session.user, id: 'wrong-account' }));
  expect((await browserSubmit('approve')).status).toBe(403);
  jest.mocked(approvalBrowserAuth).mockResolvedValueOnce(makeSession(session.user));
  expect((await browserSubmit('approve')).status).toBe(403);
  expect(createGrant).not.toHaveBeenCalled();
});

it('checks current SSO, membership and the exact organization repository again at consent', async () => {
  expect(
    (await handoff('begin', { factory: { ...binding.factory, repository: 'acme/unapproved' } }))
      .status
  ).toBe(403);
  expect((await handoff('begin')).status).toBe(200);
  await db
    .insert(organization_sso_domains)
    .values({ organization_id: binding.organizationId, domain: 'factory.example' });
  expect(await html()).toContain('Sign in with organization SSO');
  await browserSubmit('approve');
  expect(createGrant).not.toHaveBeenCalled();
  await db
    .delete(organization_sso_domains)
    .where(eq(organization_sso_domains.organization_id, binding.organizationId));
  await db
    .update(organization_memberships)
    .set({ role: 'billing_manager' })
    .where(eq(organization_memberships.organization_id, binding.organizationId));
  await browserSubmit('approve');
  expect(createGrant).not.toHaveBeenCalled();
  await db
    .update(organization_memberships)
    .set({ role: 'member' })
    .where(eq(organization_memberships.organization_id, binding.organizationId));
  await db
    .update(platform_integrations)
    .set({ integration_status: 'suspended' })
    .where(eq(platform_integrations.id, associationId));
  await browserSubmit('approve');
  expect(createGrant).not.toHaveBeenCalled();
});

it('never issues on denial, expiry, or revocation before approval', async () => {
  expect((await handoff('begin')).status).toBe(200);
  expect((await browserSubmit('deny')).status).toBe(303);
  expect((await browserSubmit('approve')).status).toBe(409);
  await expect((await handoff('status')).json()).resolves.toEqual({ status: 'denied' });
  binding.factory.activationVersion = crypto.randomUUID();
  expect((await handoff('revoke')).status).toBe(200);
  expect((await handoff('begin')).status).toBe(409);
  binding.factory.activationVersion = crypto.randomUUID();
  expect((await handoff('begin')).status).toBe(200);
  jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 10 * 60_000);
  expect((await browserSubmit('approve')).status).toBe(409);
  await expect((await handoff('status')).json()).resolves.toEqual({ status: 'expired' });
  expect(createGrant).not.toHaveBeenCalled();
});

it('reconciles a lost issuer response without issuing from a second browser POST', async () => {
  expect((await handoff('begin')).status).toBe(200);
  createGrant.mockResolvedValueOnce({
    kind: 'retryable',
    reason: 'timeout',
    retryAfterSeconds: null,
  });
  expect((await browserSubmit('approve')).status).toBe(303);
  expect((await browserSubmit('approve')).status).toBe(409);
  expect(createGrant).toHaveBeenCalledTimes(1);
  await expect((await handoff('status')).json()).resolves.toMatchObject({
    status: 'approved',
    grantId,
  });
});

it('reports a definitive issuer refusal instead of presenting it as pending', async () => {
  expect((await handoff('begin')).status).toBe(200);
  createGrant.mockResolvedValueOnce({
    kind: 'failed',
    reason: 'refused',
    error: 'access_denied',
    httpStatus: 403,
  });
  expect((await browserSubmit('approve')).status).toBe(303);
  await expect((await handoff('status')).json()).resolves.toEqual({ status: 'refused' });
  expect(await html()).toContain('Approval refused');
  expect(recoverFactoryGrant).not.toHaveBeenCalled();
});

it('keeps revoke unresolved on missing issuer state and fences late receipt publication', async () => {
  expect((await handoff('begin')).status).toBe(200);
  jest.mocked(revokeFactoryGrant).mockResolvedValueOnce(false);
  createGrant.mockImplementationOnce(async () => {
    const revoke = await handoff('revoke');
    expect(revoke.status).toBe(202);
    await expect(revoke.json()).resolves.toEqual({ status: 'revoking' });
    return { kind: 'ok', value: grantId };
  });
  expect((await browserSubmit('approve')).status).toBe(303);
  await expect((await handoff('status')).json()).resolves.toEqual({ status: 'revoked' });
  expect(revokeFactoryGrant).toHaveBeenCalledTimes(2);
  expect(recoverFactoryGrant).not.toHaveBeenCalled();
  expect((await handoff('begin')).status).toBe(409);
});

it('revokes the original UTS grant after losing the Redis approval record', async () => {
  expect((await handoff('begin')).status).toBe(200);
  expect((await browserSubmit('approve')).status).toBe(303);
  const issuedKey = createGrant.mock.calls[0]?.[1].idempotency_key;
  expect(issuedKey).toEqual(expect.any(String));
  mockRedisData.clear();

  const revoke = jest.mocked(revokeFactoryGrant);
  revoke.mockResolvedValueOnce(false);
  revoke.mockImplementation(async (_, record) => record.idempotencyKey === issuedKey);
  const unresolved = await handoff('revoke');
  expect(unresolved.status).toBe(202);
  await expect(unresolved.json()).resolves.toEqual({ status: 'revoking' });
  expect(revoke).toHaveBeenLastCalledWith(setup, expect.objectContaining({ binding }));
  expect((await handoff('begin')).status).toBe(409);

  mockRedisData.clear();
  const confirmed = await handoff('revoke');
  expect(confirmed.status).toBe(200);
  await expect(confirmed.json()).resolves.toEqual({ status: 'revoked' });
  expect(revoke).toHaveBeenCalledTimes(2);
  expect((await handoff('begin')).status).toBe(409);
});

it('invalidates a consent form when its Redis approval record is recreated', async () => {
  expect((await handoff('begin')).status).toBe(200);
  const key = approvalKey(appOrigin, setup.deployment, binding.factory.activationVersion);
  const record = await readApproval(key);
  if (!record) throw new Error('Expected a pending approval');
  const oldCsrf = approvalCsrf(setup, record, session);

  mockRedisData.clear();
  jest.spyOn(Date, 'now').mockReturnValue(record.expiresAt);
  expect((await handoff('begin')).status).toBe(200);
  expect((await browserSubmit('approve', oldCsrf)).status).toBe(403);
  expect(createGrant).not.toHaveBeenCalled();
  expect((await browserSubmit('approve')).status).toBe(303);
});

it('fails closed when the development handoff is unavailable', async () => {
  expect(
    jest
      .requireActual<{ factoryApprovalSetup: typeof factoryApprovalSetup }>('./approval-authority')
      .factoryApprovalSetup()
  ).toBeNull();
  jest.mocked(factoryApprovalSetup).mockReturnValue(null);
  expect((await handoff('begin')).status).toBe(404);
  expect(createGrant).not.toHaveBeenCalled();
});
