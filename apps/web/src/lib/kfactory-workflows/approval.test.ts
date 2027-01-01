import * as React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextResponse } from 'next/server';
import { eq } from 'drizzle-orm';
import {
  github_app_installations,
  kilocode_users,
  organization_memberships,
  organization_sso_domains,
  organizations,
  platform_integrations,
  type User,
} from '@kilocode/db/schema';
import {
  deriveFactoryWorkflowGrantId,
  SANDBOX_V1_SCOPES,
  UTS_FACTORY_WORKFLOW_INACTIVE_HEADER,
  UTS_FACTORY_WORKFLOW_MANAGE_SCOPE,
  UTS_FACTORY_WORKFLOW_RECOVER_PATH,
} from '@kilocode/uts-contracts';
import { cleanupDbForTest, db, primaryDatabaseHost } from '@kilocode/web-shared/lib/drizzle';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { createTestOrganization } from '@kilocode/web-shared/tests/helpers/organization.helper';
import {
  createKiloWebClient,
  type KiloWebClient,
} from '@kilocode/web-shared/lib/uts-bff/kilo-web-client';
import { browserSessionCookieNames } from '@kilocode/web-shared/lib/uts-bff/browser-session-config';
import { stsCallerToken } from '@kilocode/web-shared/lib/sts-service-tokens';
import { POST as browserPost } from '@/app/api/auth/kfactory/workflow-approval/route';
import { POST as handoffPost } from '@/app/api/internal/kfactory/workflow-approval/route';
import ApprovalPage from '@/app/kfactory-workflow-approval/page';
import {
  approvalBrowserAuth,
  approvalCsrf,
  browserGrantHandle,
  kfactoryApprovalSetup,
  recoverKFactoryGrant,
  revokeKFactoryGrant,
  type KFactoryApprovalSetup,
  type KFactoryBrowser,
} from './approval-authority';
import {
  APPROVAL_RETENTION_MS,
  APPROVAL_WINDOW_MS,
  approvalKey,
  insertApproval,
  type Approval,
  type ApprovalBinding,
  type DispatchVerification,
  readApproval,
  revokeApproval,
  transitionApproval,
} from './approval-state';

Object.assign(globalThis, { React });

jest.mock('next/headers', () => ({ headers: async () => new Headers() }));
jest.mock('@/app/passkey-approval/PasskeyApprovalSignOutButton', () => ({
  PasskeyApprovalSignOutButton: ({ label }: { label: string }) => label,
}));
jest.mock('@kilocode/web-shared/lib/drizzle', () => ({
  ...jest.requireActual<object>('@kilocode/web-shared/lib/drizzle'),
  primaryDatabaseHost: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/user/server', () => ({}));
jest.mock('@kilocode/web-shared/lib/sts-service-tokens', () => ({ stsCallerToken: jest.fn() }));
jest.mock('./approval-authority', () => ({
  ...jest.requireActual<object>('./approval-authority'),
  approvalBrowserAuth: jest.fn(),
  browserGrantHandle: jest.fn(),
  kfactoryApprovalSetup: jest.fn(),
  recoverKFactoryGrant: jest.fn(),
  revokeKFactoryGrant: jest.fn(),
}));

const mockRedisData = new Map<string, string>();
const mockRedisExpiries = new Map<string, number>();
const mockEvalScripts: string[] = [];
function mockRedisEntry(key: string): string | undefined {
  const expiry = mockRedisExpiries.get(key);
  if (expiry !== undefined && Date.now() >= expiry) {
    mockRedisData.delete(key);
    mockRedisExpiries.delete(key);
    return undefined;
  }
  return mockRedisData.get(key);
}
jest.mock('@kilocode/web-shared/lib/redis', () => ({
  getRedisClient: async () => ({
    get: async (key: string) => mockRedisEntry(key) ?? null,
    set: async (key: string, value: string, options?: { nx?: boolean; px?: number }) => {
      if (options?.nx && mockRedisEntry(key) !== undefined) return null;
      mockRedisData.set(key, value);
      if (options?.px === undefined) mockRedisExpiries.delete(key);
      else mockRedisExpiries.set(key, Date.now() + options.px);
      return 'OK';
    },
    eval: async (script: string, [key]: [string], args: string[]) => {
      mockEvalScripts.push(script);
      const stored = mockRedisEntry(key);
      if (script.includes('PTTL')) {
        if (stored === undefined) return null;
        const current = JSON.parse(stored) as Approval;
        const now = Date.now();
        const retentionDeadline = current.expiresAt + Number(args[0]);
        if (now >= retentionDeadline) {
          mockRedisData.delete(key);
          mockRedisExpiries.delete(key);
          return null;
        }
        if (!mockRedisExpiries.has(key)) mockRedisExpiries.set(key, retentionDeadline);
        return stored;
      }
      const [revision, fromPhase, expiry, idempotencyKey, toPhase, after, retentionMs] = args;
      if (stored === undefined) return 0;
      const current = JSON.parse(stored) as Approval;
      if (
        (current.revision ?? '') !== revision ||
        current.phase !== fromPhase ||
        current.expiresAt !== Number(expiry) ||
        current.idempotencyKey !== idempotencyKey
      ) {
        return 0;
      }
      const now = Date.now();
      const retentionDeadline = current.expiresAt + Number(retentionMs);
      if (now >= retentionDeadline) return 0;
      if (toPhase === 'issuing' && now >= current.expiresAt) return 0;
      mockRedisData.set(key, after);
      if (script.includes("'PX'")) mockRedisExpiries.set(key, retentionDeadline);
      else mockRedisExpiries.delete(key);
      return 1;
    },
  }),
}));

const appOrigin = 'http://localhost:3000';
const secret = Buffer.alloc(32, 213).toString('base64url');
let grantId: string;
const createGrant = jest.fn<
  ReturnType<KiloWebClient['createWorkflowGrant']>,
  Parameters<KiloWebClient['createWorkflowGrant']>
>();
const makeSession = (user: User): KFactoryBrowser => ({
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
let session: KFactoryBrowser;
let setup: KFactoryApprovalSetup;
let associationId: string;

function handoff(
  action: string,
  override: Partial<DispatchVerification> = {},
  headers?: HeadersInit
) {
  return handoffPost(
    new Request(`${appOrigin}/api/internal/kfactory/workflow-approval`, {
      method: 'POST',
      headers: headers ?? { Authorization: `Bearer ${secret}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ action, ...binding, ...override }),
    })
  );
}

function verify(override: Partial<DispatchVerification> = {}, headers?: HeadersInit) {
  return handoff('verify', { grantId, integrationId: associationId, ...override }, headers);
}

async function approveForDispatch() {
  const upstream = useLiveInventory();
  expect((await handoff('begin')).status).toBe(200);
  await pinFixtureGrantId();
  expect((await browserSubmit('approve')).status).toBe(303);
  expect(createGrant).toHaveBeenCalledTimes(1);
  jest.mocked(approvalBrowserAuth).mockResolvedValue(signedOut()).mockClear();
  jest.mocked(browserGrantHandle).mockClear();
  return upstream;
}

async function pinFixtureGrantId() {
  const record = await readApproval(
    approvalKey(appOrigin, setup.deployment, binding.factory.activationVersion)
  );
  if (!record) throw new Error('Expected an approval record');
  grantId = await deriveFactoryWorkflowGrantId({
    accountId: binding.userId,
    environment: 'development',
    idempotencyKey: record.idempotencyKey,
  });
  createGrant.mockResolvedValue({ kind: 'ok', value: grantId });
  jest.mocked(recoverKFactoryGrant).mockResolvedValue(grantId);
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
    new Request(`${appOrigin}/api/auth/kfactory/workflow-approval`, {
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

function useLiveInventory() {
  jest.replaceProperty(process, 'env', {
    ...process.env,
    FACTORY_IDENTITY_DEV_SECRET: Buffer.alloc(32, 2).toString('base64url'),
    FACTORY_GITHUB_DEV_ORIGIN: 'http://127.0.0.1:4790',
  });
  return jest.spyOn(globalThis, 'fetch').mockImplementation(async () => liveInventory());
}

function liveInventory(disabled = false) {
  return Response.json({
    installation_id: 12345,
    account: { login: 'acme' },
    suspended_at: null,
    repositories: [{ id: 123, full_name: binding.factory.repository, archived: false, disabled }],
  });
}

beforeEach(async () => {
  jest.resetAllMocks();
  grantId = crypto.randomUUID();
  const env = { ...process.env };
  delete env.FACTORY_IDENTITY_DEV_SECRET;
  jest.replaceProperty(process, 'env', env);
  mockRedisData.clear();
  mockRedisExpiries.clear();
  mockEvalScripts.length = 0;
  const user = await insertTestUser({ id: `oauth/${crypto.randomUUID()}` });
  const org = await createTestOrganization('Synthetic KFactory Team', user.id, 0);
  session = makeSession(user);
  binding = {
    userId: user.id,
    deployment: 'kfactory-fixture',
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
  jest.mocked(kfactoryApprovalSetup).mockReturnValue(setup);
  jest.mocked(approvalBrowserAuth).mockResolvedValue(session);
  jest.mocked(browserGrantHandle).mockResolvedValue('fixture-browser-handle');
  jest.mocked(recoverKFactoryGrant).mockResolvedValue(grantId);
  jest.mocked(revokeKFactoryGrant).mockResolvedValue(true);
  createGrant.mockResolvedValue({ kind: 'ok', value: grantId });

  const [install] = await db
    .insert(github_app_installations)
    .values({
      github_app_type: 'standard',
      installation_id: '12345',
      account_login: 'acme',
      account_type: 'Organization',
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
    `${appOrigin}/kfactory-workflow-approval?request=${binding.factory.activationVersion}`
  );
  await expect((await handoff('begin')).json()).resolves.toEqual(start);
  jest.mocked(approvalBrowserAuth).mockResolvedValueOnce(signedOut());
  expect(await html()).toContain('Signing in does not approve the workflow');
  const page = await html();
  for (const value of [
    'Synthetic KFactory Team',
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

it('verifies the exact enrolled binding after sign-out using only the existing Web-to-UTS scope', async () => {
  const upstream = await approveForDispatch();
  const issuer = `${setup.browser.issuer}${UTS_FACTORY_WORKFLOW_RECOVER_PATH}`;
  const scopedToken = 'synthetic-web-sts-token';
  const { recoverKFactoryGrant: actualRecover } = jest.requireActual<{
    recoverKFactoryGrant: typeof recoverKFactoryGrant;
  }>('./approval-authority');
  jest.mocked(recoverKFactoryGrant).mockImplementation(actualRecover);
  jest.mocked(stsCallerToken).mockResolvedValue(scopedToken);
  let recover = () => Response.json({ grant_id: grantId });
  upstream.mockImplementation(async url => {
    if (url === issuer) return recover();
    if (url === 'http://127.0.0.1:4790/app/installations/12345/repositories')
      return liveInventory();
    throw new Error('Unexpected fixture endpoint');
  });

  const response = await verify();
  expect(response.status).toBe(200);
  expect(response.headers.get('Cache-Control')).toBe('no-store');
  await expect(response.json()).resolves.toEqual({
    status: 'verified',
    ...binding,
    grantId,
    integrationId: associationId,
  });
  expect(approvalBrowserAuth).not.toHaveBeenCalled();
  expect(browserGrantHandle).not.toHaveBeenCalled();
  expect(createGrant).toHaveBeenCalledTimes(1);
  expect(stsCallerToken).toHaveBeenCalledTimes(1);
  expect(stsCallerToken).toHaveBeenCalledWith('development', {
    audience: 'uts',
    scope: UTS_FACTORY_WORKFLOW_MANAGE_SCOPE,
  });
  expect(upstream).toHaveBeenCalledWith(
    issuer,
    expect.objectContaining({
      method: 'POST',
      redirect: 'error',
      headers: { Authorization: `Bearer ${scopedToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        idempotency_key: createGrant.mock.calls[0]?.[1].idempotency_key,
        user_id: binding.userId,
        org: binding.organizationId,
        factory: binding.factory,
      }),
    })
  );

  const inactive = () =>
    Response.json(
      { error: 'not_found' },
      {
        status: 404,
        headers: { [UTS_FACTORY_WORKFLOW_INACTIVE_HEADER]: 'true' },
      }
    );
  recover = inactive;
  const webDbRead = jest.spyOn(db, 'select').mockImplementation(() => {
    throw new Error('Web authority database unavailable');
  });
  expect((await verify()).status).toBe(403);
  expect(webDbRead).toHaveBeenCalled();
  recover = () => Response.json({ grant_id: grantId });
  expect((await verify()).status).toBe(503);
  webDbRead.mockRestore();
  recover = () => Response.json({ error: 'not_found' }, { status: 404 });
  expect((await verify()).status).toBe(503);
  const unavailableStatus = await handoff('status');
  expect(unavailableStatus.status).toBe(503);
  await expect(unavailableStatus.json()).resolves.toEqual({ error: 'approval_unavailable' });
  recover = () => new Response(null, { status: 503 });
  const retry = await verify();
  expect(retry.status).toBe(503);
  await expect(retry.json()).resolves.toEqual({ error: 'dispatch_unavailable' });
  expect((await handoff('status')).status).toBe(503);
  recover = () => Response.json({ grant_id: grantId });
  await expect((await handoff('status')).json()).resolves.toMatchObject({
    status: 'approved',
    grantId,
    integrationId: associationId,
  });
  recover = inactive;
  await expect((await handoff('status')).json()).resolves.toEqual({ status: 'inactive' });
});

it('refuses a changed pin and credentials outside the dedicated development handoff', async () => {
  await approveForDispatch();
  for (const override of [
    { userId: 'different-actor' },
    { workflowRevision: binding.workflowRevision + 1 },
    { factory: { ...binding.factory, workspaceId: crypto.randomUUID() } },
    { factory: { ...binding.factory, workflowId: crypto.randomUUID() } },
    { factory: { ...binding.factory, activationVersion: crypto.randomUUID() } },
    { factory: { ...binding.factory, repository: 'acme/other' } },
    { integrationId: crypto.randomUUID() },
    { grantId: crypto.randomUUID() },
  ]) {
    const response = await verify(override);
    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toEqual({ error: 'dispatch_denied' });
  }
  for (const override of [
    { organizationId: crypto.randomUUID() },
    { deployment: 'different-deployment' },
  ]) {
    const response = await verify(override);
    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toEqual({ error: 'forbidden' });
  }
  expect((await verify({}, { Authorization: 'Bearer unrelated-identity' })).status).toBe(401);
  for (const [name, value] of [
    ['Origin', appOrigin],
    ['Cookie', 'session=fixture'],
  ] as const) {
    expect((await verify({}, { [name]: value, Authorization: `Bearer ${secret}` })).status).toBe(
      401
    );
  }
  expect((await handoff('verify')).status).toBe(400);
  const extraScope = { grantId, integrationId: associationId, scopes: [SANDBOX_V1_SCOPES.use] };
  expect((await handoff('verify', extraScope)).status).toBe(400);
  jest.mocked(kfactoryApprovalSetup).mockReturnValue(null);
  expect((await verify()).status).toBe(404);
  expect(recoverKFactoryGrant).not.toHaveBeenCalled();
});

it('retries the exact issuing pin within the consent window without verifying it', async () => {
  useLiveInventory();
  expect((await handoff('begin')).status).toBe(200);
  await pinFixtureGrantId();
  createGrant.mockResolvedValueOnce({
    kind: 'retryable',
    reason: 'timeout',
    retryAfterSeconds: null,
  });
  expect((await browserSubmit('approve')).status).toBe(303);

  const response = await verify();
  expect(response.status).toBe(503);
  await expect(response.json()).resolves.toEqual({ error: 'dispatch_unavailable' });
  expect((await verify({ grantId: crypto.randomUUID() })).status).toBe(403);
  expect((await verify({ integrationId: crypto.randomUUID() })).status).toBe(403);
  const clock = jest.spyOn(Date, 'now').mockReturnValue(Date.now() + APPROVAL_WINDOW_MS);
  expect((await verify()).status).toBe(403);
  clock.mockRestore();
  expect(recoverKFactoryGrant).not.toHaveBeenCalled();

  await expect((await handoff('status')).json()).resolves.toMatchObject({
    status: 'approved',
    grantId,
  });
  expect((await verify()).status).toBe(200);
});

it('refuses expired enrollment, cached inventory, and approvals missing a consent-time SSO pin', async () => {
  expect((await handoff('begin')).status).toBe(200);
  await pinFixtureGrantId();
  const clock = jest.spyOn(Date, 'now').mockReturnValue(Date.now() + APPROVAL_WINDOW_MS);
  await expect((await handoff('status')).json()).resolves.toEqual({ status: 'expired' });
  expect((await verify()).status).toBe(403);
  clock.mockRestore();
  binding.factory.activationVersion = crypto.randomUUID();
  expect((await handoff('begin')).status).toBe(200);
  await pinFixtureGrantId();
  expect((await browserSubmit('approve')).status).toBe(303);
  expect((await verify()).status).toBe(403);
  useLiveInventory();
  await expect((await handoff('status')).json()).resolves.toMatchObject({ status: 'approved' });
  jest.spyOn(Date, 'now').mockReturnValue(Date.now() + APPROVAL_WINDOW_MS);
  expect((await verify()).status).toBe(200);

  const key = approvalKey(appOrigin, setup.deployment, binding.factory.activationVersion);
  const record = await readApproval(key);
  if (!record) throw new Error('Expected an approval');
  mockRedisData.set(key, JSON.stringify({ ...record, ssoPolicyPin: undefined }));
  expect((await verify()).status).toBe(403);
  await expect((await handoff('status')).json()).resolves.toMatchObject({ status: 'approved' });
});

it.each(['issuing', 'expired issuance', 'cached inventory', 'UTS unavailable'])(
  'fences SSO drift before status can recover dispatch with %s',
  async state => {
    if (state !== 'cached inventory') useLiveInventory();
    expect((await handoff('begin')).status).toBe(200);
    await pinFixtureGrantId();
    if (state === 'issuing' || state === 'expired issuance') {
      createGrant.mockResolvedValueOnce({
        kind: 'retryable',
        reason: 'timeout',
        retryAfterSeconds: null,
      });
    }
    expect((await browserSubmit('approve')).status).toBe(303);
    if (state === 'UTS unavailable') {
      jest.mocked(recoverKFactoryGrant).mockRejectedValueOnce(new Error('UTS unavailable'));
    }
    await db.insert(organization_sso_domains).values({
      organization_id: binding.organizationId,
      domain: 'kfactory.example',
    });
    if (state === 'expired issuance') {
      jest.spyOn(Date, 'now').mockReturnValue(Date.now() + APPROVAL_WINDOW_MS);
    }

    const duringDrift = await verify();
    const key = approvalKey(appOrigin, setup.deployment, binding.factory.activationVersion);
    const fenced = await readApproval(key);
    await db
      .delete(organization_sso_domains)
      .where(eq(organization_sso_domains.organization_id, binding.organizationId));
    if (state === 'cached inventory') useLiveInventory();
    const status = await (await handoff('status')).json();
    const afterRollback = await verify();

    expect({
      duringDrift: duringDrift.status,
      phase: fenced?.phase,
      status,
      afterRollback: afterRollback.status,
    }).toEqual({
      duringDrift: 403,
      phase: 'revoked',
      status: { status: 'revoked' },
      afterRollback: 403,
    });
    expect(revokeKFactoryGrant).toHaveBeenCalledTimes(1);
  }
);

it.each(['membership removed', 'account blocked', 'organization deleted', 'repository removed'])(
  'rechecks live authority after an earlier verification when %s',
  async change => {
    const upstream = await approveForDispatch();
    expect((await verify()).status).toBe(200);
    switch (change) {
      case 'membership removed':
        await db
          .delete(organization_memberships)
          .where(eq(organization_memberships.organization_id, binding.organizationId));
        break;
      case 'account blocked':
        await db
          .update(kilocode_users)
          .set({ blocked_at: new Date().toISOString() })
          .where(eq(kilocode_users.id, binding.userId));
        break;
      case 'organization deleted':
        await db
          .update(organizations)
          .set({ deleted_at: new Date().toISOString() })
          .where(eq(organizations.id, binding.organizationId));
        break;
      case 'repository removed':
        upstream.mockImplementation(async () => liveInventory(true));
        break;
    }
    expect((await verify()).status).toBe(403);
  }
);

it.each([false, true])(
  'invalidates the activation when SSO changes (SSO at consent: %s)',
  async required => {
    const domain = { organization_id: binding.organizationId, domain: 'kfactory.example' };
    if (required) {
      await db.insert(organization_sso_domains).values(domain);
      jest
        .mocked(approvalBrowserAuth)
        .mockResolvedValue({ ...session, ssoSourceOrganizationId: binding.organizationId });
    }
    await approveForDispatch();
    expect((await verify()).status).toBe(200);

    jest.mocked(recoverKFactoryGrant).mockImplementationOnce(async () => {
      if (required) {
        await db
          .update(organization_sso_domains)
          .set({ domain: 'changed.example' })
          .where(eq(organization_sso_domains.organization_id, binding.organizationId));
      } else {
        await db.insert(organization_sso_domains).values(domain);
      }
      const key = approvalKey(appOrigin, setup.deployment, binding.factory.activationVersion);
      const before = await readApproval(key);
      expect((await verify({ grantId: crypto.randomUUID() })).status).toBe(403);
      expect(await readApproval(key)).toEqual(before);
      return required ? grantId : null;
    });
    expect((await verify()).status).toBe(403);
    expect(revokeKFactoryGrant).toHaveBeenCalledWith(
      setup,
      expect.objectContaining({ phase: 'revoking' })
    );
    const key = approvalKey(appOrigin, setup.deployment, binding.factory.activationVersion);
    expect(await readApproval(key)).toMatchObject({ phase: 'revoked' });
    await db
      .delete(organization_sso_domains)
      .where(eq(organization_sso_domains.organization_id, binding.organizationId));
    if (required) await db.insert(organization_sso_domains).values(domain);
    expect((await verify()).status).toBe(403);
    await expect((await handoff('status')).json()).resolves.toEqual({ status: 'revoked' });
  }
);

it('keeps an invalidated approval fenced if UTS revocation is unavailable and settles on status', async () => {
  await approveForDispatch();
  const domain = { organization_id: binding.organizationId, domain: 'kfactory.example' };
  await db.insert(organization_sso_domains).values(domain);
  jest.mocked(recoverKFactoryGrant).mockResolvedValueOnce(null);
  jest.mocked(revokeKFactoryGrant).mockRejectedValueOnce(new Error('UTS unavailable'));

  const response = await verify();
  expect(response.status).toBe(403);
  await expect(response.json()).resolves.toEqual({ error: 'dispatch_denied' });
  const key = approvalKey(appOrigin, setup.deployment, binding.factory.activationVersion);
  expect(await readApproval(key)).toMatchObject({ phase: 'revoking' });
  await db
    .delete(organization_sso_domains)
    .where(eq(organization_sso_domains.organization_id, binding.organizationId));
  expect((await verify()).status).toBe(403);
  await expect((await handoff('status')).json()).resolves.toEqual({ status: 'revoked' });
  expect(revokeKFactoryGrant).toHaveBeenCalledTimes(2);
});

it('retries verification on inventory outage and never authorizes across concurrent revocation', async () => {
  const upstream = await approveForDispatch();
  expect((await verify()).status).toBe(200);
  upstream.mockRejectedValueOnce(new Error('Inventory temporarily unavailable'));
  expect((await verify()).status).toBe(503);
  expect((await verify()).status).toBe(200);

  jest.mocked(recoverKFactoryGrant).mockImplementationOnce(async () => {
    await expect((await handoff('revoke')).json()).resolves.toEqual({ status: 'revoked' });
    return grantId;
  });
  expect((await verify()).status).toBe(403);
  expect((await verify()).status).toBe(403);
});

it('refuses the repository if its integration is suspended during UTS recovery', async () => {
  await approveForDispatch();
  expect((await verify()).status).toBe(200);
  jest.mocked(recoverKFactoryGrant).mockImplementationOnce(async () => {
    await db
      .update(platform_integrations)
      .set({ integration_status: 'suspended' })
      .where(eq(platform_integrations.id, associationId));
    return grantId;
  });
  expect((await verify()).status).toBe(403);
});

it.each(['all', 'selected'] as const)(
  'keeps the %s installation pin live after logout, including through configuration outages',
  async access => {
    await db
      .update(github_app_installations)
      .set({
        repository_access: access,
        repositories:
          access === 'all'
            ? null
            : [
                {
                  id: '123',
                  name: 'example',
                  full_name: binding.factory.repository,
                  private: true,
                },
              ],
      })
      .where(eq(github_app_installations.installation_id, '12345'));
    const upstream = useLiveInventory();
    await handoff('begin');
    expect((await browserSubmit('approve')).status).toBe(303);
    jest.mocked(approvalBrowserAuth).mockResolvedValue(signedOut());
    const identity = process.env.FACTORY_IDENTITY_DEV_SECRET;
    delete process.env.FACTORY_IDENTITY_DEV_SECRET;
    expect((await handoff('status')).status).toBe(503);
    process.env.FACTORY_IDENTITY_DEV_SECRET = identity;
    upstream
      .mockResolvedValueOnce(liveInventory())
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce(new Response(null, { status: 404 }))
      .mockResolvedValueOnce(liveInventory(true));
    await expect((await handoff('status')).json()).resolves.toMatchObject({
      status: 'approved',
      integrationId: associationId,
    });
    expect((await handoff('status')).status).toBe(503);
    expect((await handoff('status')).status).toBe(503);
    await expect((await handoff('status')).json()).resolves.toEqual({ status: 'revoked' });
  }
);

it.each(['issuing', 'approved'] as const)(
  'persists the live pin before publishing a previously cached %s approval',
  async phase => {
    expect((await handoff('begin')).status).toBe(200);
    if (phase === 'issuing') {
      createGrant.mockResolvedValueOnce({
        kind: 'retryable',
        reason: 'timeout',
        retryAfterSeconds: null,
      });
    }
    expect((await browserSubmit('approve')).status).toBe(303);
    const key = approvalKey(appOrigin, setup.deployment, binding.factory.activationVersion);
    const original = await readApproval(key);
    expect(original?.phase).toBe(phase);
    expect(original?.repository?.liveInventory).toBeUndefined();
    jest.spyOn(Date, 'now').mockReturnValue(Date.now() + APPROVAL_WINDOW_MS);
    useLiveInventory();
    jest.mocked(approvalBrowserAuth).mockResolvedValue(signedOut());

    await expect((await handoff('status')).json()).resolves.toMatchObject({
      status: 'approved',
      integrationId: associationId,
    });
    expect(await readApproval(key)).toMatchObject({
      phase: 'approved',
      repository: { ...original?.repository, liveInventory: true },
    });

    delete process.env.FACTORY_IDENTITY_DEV_SECRET;
    expect((await handoff('status')).status).toBe(503);
    expect(recoverKFactoryGrant).toHaveBeenCalledTimes(1);
    await expect((await handoff('revoke')).json()).resolves.toEqual({ status: 'revoked' });
  }
);

it('settles a definitive issuer refusal even when live status sees issuance in flight', async () => {
  expect((await handoff('begin')).status).toBe(200);
  createGrant.mockImplementationOnce(async () => {
    useLiveInventory();
    jest.mocked(recoverKFactoryGrant).mockResolvedValueOnce(null);
    await expect((await handoff('status')).json()).resolves.toEqual({ status: 'issuing' });
    return { kind: 'failed', reason: 'refused', error: 'access_denied', httpStatus: 403 };
  });

  expect((await browserSubmit('approve')).status).toBe(303);
  await expect((await handoff('status')).json()).resolves.toEqual({ status: 'refused' });
});

it('pins a cached pending request on live review and binds the form to the updated record', async () => {
  expect((await handoff('begin')).status).toBe(200);
  const cachedCsrf = /name="csrf" value="([^"]+)"/.exec(await html())?.[1];
  expect(cachedCsrf).toEqual(expect.any(String));

  useLiveInventory();
  const liveCsrf = /name="csrf" value="([^"]+)"/.exec(await html())?.[1];
  expect(liveCsrf).toEqual(expect.any(String));
  expect(liveCsrf).not.toBe(cachedCsrf);
  expect((await browserSubmit('approve', cachedCsrf)).status).toBe(403);

  const identity = process.env.FACTORY_IDENTITY_DEV_SECRET;
  delete process.env.FACTORY_IDENTITY_DEV_SECRET;
  expect((await browserSubmit('approve', liveCsrf)).status).toBe(503);
  expect(createGrant).not.toHaveBeenCalled();

  process.env.FACTORY_IDENTITY_DEV_SECRET = identity;
  expect((await browserSubmit('approve', liveCsrf)).status).toBe(303);
  expect(createGrant).toHaveBeenCalledTimes(1);
});

it('does not overwrite a revocation that wins during live promotion', async () => {
  expect((await handoff('begin')).status).toBe(200);
  expect((await browserSubmit('approve')).status).toBe(303);
  useLiveInventory().mockImplementationOnce(async () => {
    await expect((await handoff('revoke')).json()).resolves.toEqual({ status: 'revoked' });
    return liveInventory();
  });

  const status = await handoff('status');
  expect(await status.json()).not.toHaveProperty('grantId');
  expect(recoverKFactoryGrant).not.toHaveBeenCalled();
  await expect((await handoff('status')).json()).resolves.toEqual({ status: 'revoked' });
});

it('rejects a personal GitHub installation in cached mode and revokes an existing approval', async () => {
  expect((await handoff('begin')).status).toBe(200);
  expect((await browserSubmit('approve')).status).toBe(303);
  await db
    .update(github_app_installations)
    .set({ account_type: 'User' })
    .where(eq(github_app_installations.installation_id, '12345'));

  await expect((await handoff('status')).json()).resolves.toEqual({ status: 'revoked' });
  expect(recoverKFactoryGrant).not.toHaveBeenCalled();
  binding.factory.activationVersion = crypto.randomUUID();
  expect((await handoff('begin')).status).toBe(403);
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
  expect((await browserSubmit('approve', undefined, { Origin: 'null' })).status).toBe(403);
  expect((await browserSubmit('approve', 'x'.repeat(43))).status).toBe(403);
  jest
    .mocked(approvalBrowserAuth)
    .mockResolvedValueOnce(makeSession({ ...session.user, id: 'wrong-account' }));
  expect((await browserSubmit('approve')).status).toBe(403);
  jest.mocked(approvalBrowserAuth).mockResolvedValueOnce(makeSession(session.user));
  expect((await browserSubmit('approve')).status).toBe(403);
  expect(createGrant).not.toHaveBeenCalled();
  await expect((await handoff('status')).json()).resolves.toEqual({ status: 'pending' });
});

it('checks current SSO, membership and the exact organization repository again at consent', async () => {
  expect(
    (await handoff('begin', { factory: { ...binding.factory, repository: 'acme/unapproved' } }))
      .status
  ).toBe(403);
  expect((await handoff('begin')).status).toBe(200);
  await db
    .insert(organization_sso_domains)
    .values({ organization_id: binding.organizationId, domain: 'kfactory.example' });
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

it('asks the user to sign in again when the grant handle is missing without consuming consent', async () => {
  expect((await handoff('begin')).status).toBe(200);
  expect(await html()).toContain('Approve workflow and spending');

  jest.mocked(browserGrantHandle).mockResolvedValue(null);
  const response = await browserSubmit('approve');
  expect(response.status).toBe(303);
  expect(response.headers.get('Location')).toBe(
    `${appOrigin}/kfactory-workflow-approval?request=${binding.factory.activationVersion}`
  );
  const page = await html();
  expect(page).toContain('Sign in again to approve this workflow');
  expect(page).toContain('No approval was recorded.');
  expect(page).not.toContain('Approve workflow and spending');
  expect(page).toContain('value="deny"');
  expect(createGrant).not.toHaveBeenCalled();
  await expect((await handoff('status')).json()).resolves.toEqual({ status: 'pending' });

  jest.mocked(approvalBrowserAuth).mockResolvedValue(makeSession(session.user));
  jest.mocked(browserGrantHandle).mockResolvedValue('fresh-browser-handle');
  expect(await html()).toContain('Approve workflow and spending');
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

it.each([false, true])(
  'does not publish a recovered grant after the Redis record is replaced (binding changed: %s)',
  async changedBinding => {
    jest.spyOn(Date, 'now').mockReturnValue(Date.now());
    expect((await handoff('begin')).status).toBe(200);
    expect((await browserSubmit('approve')).status).toBe(303);
    const original = binding;
    const key = approvalKey(appOrigin, setup.deployment, original.factory.activationVersion);
    const initial = await readApproval(key);
    if (!initial) throw new Error('Expected an approved record');
    jest.mocked(recoverKFactoryGrant).mockImplementationOnce(async () => {
      mockRedisData.clear();
      if (changedBinding)
        binding = { ...original, workflowRevision: original.workflowRevision + 1 };
      expect((await handoff('begin')).status).toBe(200);
      expect((await browserSubmit('approve')).status).toBe(303);
      expect(await readApproval(key)).toMatchObject({
        idempotencyKey: initial.idempotencyKey,
        expiresAt: initial.expiresAt,
        phase: 'approved',
      });
      return grantId;
    });

    const response = await handoff('status');
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ status: 'unconfirmed' });
  }
);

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
  expect(recoverKFactoryGrant).not.toHaveBeenCalled();
});

it('keeps revoke unresolved on missing issuer state and fences late receipt publication', async () => {
  expect((await handoff('begin')).status).toBe(200);
  jest.mocked(revokeKFactoryGrant).mockResolvedValueOnce(false);
  createGrant.mockImplementationOnce(async () => {
    const revoke = await handoff('revoke');
    expect(revoke.status).toBe(202);
    await expect(revoke.json()).resolves.toEqual({ status: 'revoking' });
    return { kind: 'ok', value: grantId };
  });
  expect((await browserSubmit('approve')).status).toBe(303);
  await expect((await handoff('status')).json()).resolves.toEqual({ status: 'revoked' });
  expect(revokeKFactoryGrant).toHaveBeenCalledTimes(2);
  expect(recoverKFactoryGrant).not.toHaveBeenCalled();
  expect((await handoff('begin')).status).toBe(409);
});

it('revokes the original UTS grant after losing the Redis approval record', async () => {
  expect((await handoff('begin')).status).toBe(200);
  expect((await browserSubmit('approve')).status).toBe(303);
  const issuedKey = createGrant.mock.calls[0]?.[1].idempotency_key;
  expect(issuedKey).toEqual(expect.any(String));
  mockRedisData.clear();

  const revoke = jest.mocked(revokeKFactoryGrant);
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

it('does not retarget revocation to a different binding after a lost Redis transition', async () => {
  expect((await handoff('begin')).status).toBe(200);
  const key = approvalKey(appOrigin, setup.deployment, binding.factory.activationVersion);
  const original = await readApproval(key);
  if (!original) throw new Error('Expected a pending approval');
  mockRedisData.clear();
  const replacement = { ...binding, workflowRevision: binding.workflowRevision + 1 };
  expect((await handoff('begin', replacement)).status).toBe(200);

  const revoke = jest.mocked(revokeKFactoryGrant);
  await expect(revokeApproval(key, original, row => revoke(setup, row))).resolves.toBe('revoking');
  expect(revoke).not.toHaveBeenCalled();
  expect(await readApproval(key)).toMatchObject({ binding: replacement, phase: 'pending' });
});

it('invalidates a consent form when its Redis approval record is recreated', async () => {
  jest.spyOn(Date, 'now').mockReturnValue(Date.now());
  expect((await handoff('begin')).status).toBe(200);
  const key = approvalKey(appOrigin, setup.deployment, binding.factory.activationVersion);
  const record = await readApproval(key);
  if (!record) throw new Error('Expected a pending approval');
  const oldCsrf = approvalCsrf(setup, record, session);

  mockRedisData.clear();
  expect((await handoff('begin')).status).toBe(200);
  const recreated = await readApproval(key);
  expect(recreated).toMatchObject({
    expiresAt: record.expiresAt,
    idempotencyKey: record.idempotencyKey,
  });
  await expect(transitionApproval(key, record, 'issuing')).resolves.toBeNull();
  expect((await browserSubmit('approve', oldCsrf)).status).toBe(403);
  expect(createGrant).not.toHaveBeenCalled();
  expect((await browserSubmit('approve')).status).toBe(303);
});

it('transitions a versioned Redis approval regardless of serialized key order', async () => {
  expect((await handoff('begin')).status).toBe(200);
  const key = approvalKey(appOrigin, setup.deployment, binding.factory.activationVersion);
  const record = await readApproval(key);
  if (!record) throw new Error('Expected a pending approval');
  mockRedisData.set(key, JSON.stringify(Object.fromEntries(Object.entries(record).reverse())));

  expect((await browserSubmit('approve')).status).toBe(303);
  expect(createGrant).toHaveBeenCalledTimes(1);
  const approved = await readApproval(key);
  expect(approved).toMatchObject({ phase: 'approved', revision: expect.any(String) });
  expect(approved?.revision).not.toBe(record.revision);
  await expect(transitionApproval(key, record, 'denied')).resolves.toBeNull();
});

it('settles an existing revocation that was saved without a Redis revision', async () => {
  jest.mocked(revokeKFactoryGrant).mockResolvedValueOnce(false);
  expect((await handoff('revoke')).status).toBe(202);
  const key = approvalKey(appOrigin, setup.deployment, binding.factory.activationVersion);
  const record = await readApproval(key);
  if (!record) throw new Error('Expected a revoking approval');
  const legacyFields = Object.entries(record).filter(([field]) => field !== 'revision');
  mockRedisData.set(key, JSON.stringify(Object.fromEntries(legacyFields.reverse())));

  await expect((await handoff('status')).json()).resolves.toEqual({ status: 'revoked' });
  await expect(readApproval(key)).resolves.toMatchObject({
    phase: 'revoked',
    revision: expect.any(String),
  });
});

it('applies bounded retention on initial writes and every transition, including revoked', async () => {
  const start = Date.now();
  const clock = jest.spyOn(Date, 'now').mockReturnValue(start);
  const key = approvalKey(appOrigin, setup.deployment, binding.factory.activationVersion);
  const initial = await insertApproval(key, binding, {
    associationId: crypto.randomUUID(),
    installationId: crypto.randomUUID(),
    repositoryId: '123',
  });
  const deadline = initial.expiresAt + APPROVAL_RETENTION_MS;
  expect(initial.expiresAt).toBe(start + APPROVAL_WINDOW_MS);
  expect(mockRedisExpiries.get(key)).toBe(deadline);

  clock.mockReturnValue(start + 60_000);
  for (const phase of [
    'denied',
    'refused',
    'issuing',
    'approved',
    'revoking',
    'revoked',
  ] as const) {
    const current = await readApproval(key);
    if (!current) throw new Error('Expected a current approval');
    await expect(transitionApproval(key, current, phase)).resolves.toMatchObject({ phase });
    expect(mockRedisExpiries.get(key)).toBe(deadline);
  }
  expect(mockEvalScripts).not.toHaveLength(0);
  for (const script of mockEvalScripts.filter(s => !s.includes('PTTL')))
    expect(script).toContain("'PX'");

  clock.mockReturnValue(deadline - 1);
  await expect(readApproval(key)).resolves.toMatchObject({ phase: 'revoked' });
  clock.mockReturnValue(deadline);
  await expect(readApproval(key)).resolves.toBeNull();
});

it('refuses transitions and removes legacy records once the retention deadline is reached', async () => {
  const start = Date.now();
  const clock = jest.spyOn(Date, 'now').mockReturnValue(start);
  const key = approvalKey(appOrigin, setup.deployment, binding.factory.activationVersion);
  const record = await insertApproval(key, binding, null);
  const deadline = record.expiresAt + APPROVAL_RETENTION_MS;
  clock.mockReturnValue(deadline);
  mockRedisExpiries.delete(key);

  await expect(transitionApproval(key, record, 'revoked')).resolves.toBeNull();
  await expect(readApproval(key)).resolves.toBeNull();
  expect(mockRedisData.has(key)).toBe(false);
});

it('anchors the retention expiry when reading a legacy record without a Redis TTL', async () => {
  const start = Date.now();
  const clock = jest.spyOn(Date, 'now').mockReturnValue(start);
  const key = approvalKey(appOrigin, setup.deployment, binding.factory.activationVersion);
  const record = await insertApproval(key, binding, null);
  const deadline = record.expiresAt + APPROVAL_RETENTION_MS;
  mockRedisExpiries.delete(key);

  clock.mockReturnValue(start + 60_000);
  await expect(readApproval(key)).resolves.toMatchObject({ phase: 'revoking' });
  expect(mockRedisExpiries.get(key)).toBe(deadline);

  clock.mockReturnValue(deadline);
  await expect(readApproval(key)).resolves.toBeNull();
  expect(mockRedisData.has(key)).toBe(false);
});

it('replaces an expired legacy record without a Redis TTL on insert', async () => {
  const start = Date.now();
  const clock = jest.spyOn(Date, 'now').mockReturnValue(start);
  const key = approvalKey(appOrigin, setup.deployment, binding.factory.activationVersion);
  const initial = await insertApproval(key, binding, null);
  mockRedisExpiries.delete(key);

  const replacedAt = initial.expiresAt + APPROVAL_RETENTION_MS;
  clock.mockReturnValue(replacedAt);
  const replacement = await insertApproval(key, binding, null);
  expect(replacement.expiresAt).toBe(replacedAt + APPROVAL_WINDOW_MS);
  expect(mockRedisExpiries.get(key)).toBe(replacement.expiresAt + APPROVAL_RETENTION_MS);
});

it('fails closed outside development or when the development handoff is unavailable', async () => {
  expect(
    jest
      .requireActual<{ kfactoryApprovalSetup: typeof kfactoryApprovalSetup }>(
        './approval-authority'
      )
      .kfactoryApprovalSetup()
  ).toBeNull();
  jest.mocked(kfactoryApprovalSetup).mockReturnValue(null);
  expect((await handoff('begin')).status).toBe(404);
  expect(createGrant).not.toHaveBeenCalled();
});

it.each([
  ['a remote primary', 'shared.example'],
  ['an unavailable primary target', null],
] as const)('disables the development handoff for %s', async (_description, host) => {
  const env: NodeJS.ProcessEnv = { ...process.env, NODE_ENV: 'development' };
  delete env.VERCEL;
  jest.replaceProperty(process, 'env', env);
  jest.mocked(primaryDatabaseHost).mockImplementation(() => {
    if (host === null) throw new Error('Primary connection target unavailable');
    return host;
  });
  const authority = jest.requireActual<{ kfactoryApprovalSetup: typeof kfactoryApprovalSetup }>(
    './approval-authority'
  );
  jest.mocked(kfactoryApprovalSetup).mockImplementation(authority.kfactoryApprovalSetup);

  expect((await handoff('begin')).status).toBe(404);
  expect(primaryDatabaseHost).toHaveBeenCalled();
});
