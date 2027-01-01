import { Hono } from 'hono';
import { TRPCError } from '@trpc/server';
import { createUtsFixture, type FixtureClaims } from '@kilocode/worker-uts-auth/testing';
import {
  SANDBOX_V1_SCOPES,
  UTS_FACTORY_WORKFLOW_VERIFY_PATH,
  type UtsPatLookupResult,
} from '@kilocode/uts-contracts';
import { decodeJwt } from 'jose';
import { createClient } from '../../../../packages/sandbox-sdk/src/index.js';
import { createPatString } from '@kilocode/verify';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  ACCOUNT_REVALIDATION_CACHE_TTL_MS,
  ORG_REVALIDATION_CACHE_TTL_MS,
  REVALIDATION_INFLIGHT_TTL_MS,
  authenticateV1,
  clearAccountRevalidationCache,
  clearOrgRevalidationCache,
  revalidatePreviewCredential,
} from '../../src/v1/auth.js';
import type * as ChatsModule from '../../src/v1/chats.js';
import type { V1RouteId } from '../../src/v1/scopes.js';
import { registerV1Routes } from '../../src/v1/routes.js';
import { conflict, notFound, unavailable } from '../../src/v1/errors.js';
import { admitWorkspaceCompute, clearBillingPolicyCache } from '../../src/v1/admission.js';
import * as containersProvider from '../../src/sandbox-control/cloudflare-containers-provider.js';
import * as workspaceScm from '../../src/control-plane/sandbox/workspace-scm.js';
import type { WorkspaceSpecPayload } from '../../src/control-plane/sandbox/workspace-spec.js';
import type { HonoContext } from '../../src/hono-context.js';
import { gitCredential, type SandboxHandle } from '../../src/v1/workspaces.js';
import type { IdempotencyRequest } from '../../src/v1/idempotency.js';
import type { Env } from '../../src/types.js';

const mocks = vi.hoisted(() => ({
  access: vi.fn(),
  pepper: vi.fn(),
  serviceToken: vi.fn(),
  billing: vi.fn(),
  balance: vi.fn(),
  createSandbox: vi.fn(),
  patchSandbox: vi.fn(),
  requireSandbox: vi.fn(),
  deleteSandbox: vi.fn(),
  createChat: vi.fn(),
  getTurn: vi.fn(),
  claim: vi.fn(),
  findWorkspace: vi.fn(),
  findWorkspaceDeletion: vi.fn(),
  requireChat: vi.fn(),
  loadChat: vi.fn(),
  listWorkspaceChats: vi.fn(),
  interrupt: vi.fn(),
  stop: vi.fn(),
  reject: vi.fn(),
  purgeChat: vi.fn(),
  sendMessage: vi.fn(),
  reply: vi.fn(),
  membership: vi.fn(),
}));

vi.mock('@kilocode/db/client', async importOriginal => ({
  ...(await importOriginal<object>()),
  getWorkerDb: vi.fn(),
}));
vi.mock('@kilocode/worker-utils/organization-sso', () => ({
  readOrganizationCredentialAccess: mocks.access,
}));
vi.mock('@kilocode/worker-utils/organization-membership', async importOriginal => ({
  ...(await importOriginal<object>()),
  hasEffectiveOrganizationAccess: mocks.membership,
}));
vi.mock('@kilocode/worker-utils/kilo-token-auth', async importOriginal => ({
  ...(await importOriginal<object>()),
  findKiloUserPepper: mocks.pepper,
}));
vi.mock('@kilocode/worker-utils/sts-sender', async importOriginal => ({
  ...(await importOriginal<object>()),
  readStsToken: mocks.serviceToken,
}));
vi.mock('../../src/secrets.js', async importOriginal => ({
  ...(await importOriginal<object>()),
  readCloudAgentNextSecret: async () => 'fixture-signing-value',
}));

vi.mock('../../src/v1/workspaces.js', async importOriginal => ({
  ...(await importOriginal<object>()),
  createSandbox: mocks.createSandbox,
  patchSandbox: mocks.patchSandbox,
  requireSandbox: mocks.requireSandbox,
  deleteSandbox: mocks.deleteSandbox,
  loadChat: mocks.loadChat,
  listWorkspaceChats: mocks.listWorkspaceChats,
}));
vi.mock('../../src/router/handlers/hosted-workspace-mutations.js', () => ({
  deleteSandboxV1Chat: mocks.purgeChat,
}));
vi.mock('../../src/v1/chats.js', async importOriginal => ({
  ...(await importOriginal<object>()),
  createChat: mocks.createChat,
  requireChat: mocks.requireChat,
  getTurn: mocks.getTurn,
  interruptChat: mocks.interrupt,
  stopChat: mocks.stop,
  rejectInteraction: mocks.reject,
  sendMessage: mocks.sendMessage,
  replyInteraction: mocks.reply,
}));
vi.mock('../../src/balance-validation.js', async importOriginal => ({
  ...(await importOriginal<object>()),
  validateBalanceOnly: mocks.balance,
}));

vi.mock('../../src/v1/admission.js', async importOriginal => ({
  ...(await importOriginal<object>()),
  loadWorkspaceForOwner: mocks.findWorkspace,
  loadWorkspaceDeletionForOwner: mocks.findWorkspaceDeletion,
}));
vi.mock('../../src/v1/idempotency.js', async importOriginal => ({
  ...(await importOriginal<object>()),
  claimIdempotency: mocks.claim,
}));

const app = new Hono<HonoContext>();
registerV1Routes(app);

const ORG_ID = crypto.randomUUID();
const USER = 'user-1';
let fixture = await createUtsFixture();
const CHAT_SESSION = `workspace_${crypto.randomUUID()}`;
type ChangesSessionStub = Record<string, unknown>;
let changesSession: ChangesSessionStub;
const getFactoryChatClaim = vi.fn();
const env = {
  ENVIRONMENT: 'development',
  SANDBOX_V1_ENABLED_IDS: USER,
  CONTAINER_USAGE_METER: {
    getBillingMode: mocks.billing,
    getBillingPolicy: async () => {
      const mode = await mocks.billing();
      return mode === 'paid'
        ? { policy: 'charged', admitted: true }
        : { policy: 'shadow', admitted: false };
    },
  },
  HYPERDRIVE: { connectionString: 'postgres://fixture' },
  UTS_FEED: fixture.feed,
  STS_BROKER_CALLER_HMAC_KEY: 'synthetic-cloud-agent-next-test-broker-key',
  STS: {},
  SANDBOX_SESSION: {
    idFromName: (name: string) => name,
    get: () => changesSession,
  },
  SANDBOX_CONTROL: { getByName: () => ({ getFactoryChatClaim }) },
} as Env;
const ctx = { waitUntil: vi.fn(), passThroughOnException() {}, props: {} };
type UtsPatRecord = Extract<UtsPatLookupResult, { status: 'found' }>['record'];
const records = new Map<string, UtsPatRecord>();
const request = (bearer: string, org?: string, ip = true) =>
  new Request('https://example.test/v1', {
    headers: {
      authorization: `Bearer ${bearer}`,
      ...(org === undefined ? {} : { 'x-kilocode-organizationid': org }),
      ...(ip ? { 'cf-connecting-ip': '192.0.2.1' } : {}),
    },
  });

function admit(bearer: string, org?: string, route: V1RouteId = 'POST /v1/sandboxes') {
  return authenticateV1(env, request(bearer, org), route, ctx);
}

async function personalAccessToken(overrides: Partial<UtsPatRecord> = {}) {
  const token = createPatString();
  const bytes = new Uint8Array(
    await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token))
  );
  const hash = Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
  const patId = crypto.randomUUID();
  records.set(hash, {
    patId,
    subject: USER,
    audience: 'cloud-agent-next',
    scope: SANDBOX_V1_SCOPES.use,
    org: null,
    expiresAt: Math.floor(Date.now() / 1000) + 120,
    ...overrides,
  });
  return { token, patId };
}

let interactiveSession = crypto.randomUUID();
const interactive = (org?: string, exp?: number) =>
  fixture.mint({
    sub: USER,
    sid: interactiveSession,
    aud: 'cloud-agent-next',
    scope: SANDBOX_V1_SCOPES.use,
    ...(org === undefined ? {} : { org, amr: ['sso'] }),
    ...(exp === undefined ? {} : { exp }),
  });

async function credentialFor(kind: 'UTS' | 'PAT'): Promise<string> {
  return kind === 'UTS' ? interactive() : (await personalAccessToken()).token;
}

async function organizationCredential(kind: 'UTS' | 'PAT', orgId = ORG_ID): Promise<string> {
  return kind === 'UTS'
    ? await interactive(orgId)
    : (await personalAccessToken({ org: orgId, ssoOrg: 'workos-own' })).token;
}

beforeEach(async () => {
  interactiveSession = crypto.randomUUID();
  records.clear();
  clearAccountRevalidationCache();
  clearOrgRevalidationCache();
  clearBillingPolicyCache();
  for (const mock of Object.values(mocks)) mock.mockReset();
  mocks.billing.mockResolvedValue('paid');
  mocks.balance.mockResolvedValue({ success: true });
  fixture = await createUtsFixture();
  env.UTS_FEED = fixture.feed;
  mocks.access.mockReset().mockResolvedValue('admitted');
  mocks.pepper.mockReset().mockResolvedValue({ pepper: 'fixture-pepper', blocked: false });
  mocks.serviceToken.mockReset().mockResolvedValue({ kind: 'token', token: 'fixture-caller' });
  mocks.membership.mockReset().mockResolvedValue(true);
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: URL, init: RequestInit) => {
      const outgoing = new Request(url, init);
      expect(outgoing.redirect).toBe('manual');
      const { hash } = await outgoing.json<{ hash: string }>();
      const record = records.get(hash);
      return Response.json(record ? { status: 'found', record } : { status: 'not_found' });
    })
  );
});
afterEach(() => vi.unstubAllGlobals());

it.each(['UTS', 'organization PAT'] as const)(
  'checks current organization membership and SSO for %s',
  async kind => {
    const bearer =
      kind === 'UTS'
        ? await interactive(ORG_ID)
        : (await personalAccessToken({ org: ORG_ID, ssoOrg: 'workos-own' })).token;
    const admitted = await admit(bearer, ORG_ID);
    expect(admitted).toMatchObject({ principal: { userId: USER, orgId: ORG_ID } });
    expect(await admitted?.revalidate()).toBe(true);
    expect(mocks.access).toHaveBeenCalledWith(undefined, {
      kiloUserId: USER,
      organizationId: ORG_ID,
      proof:
        kind === 'UTS'
          ? { kind: 'interactive', amr: ['sso'], tokenOrganizationId: ORG_ID }
          : { kind: 'pat', tokenOrganizationId: ORG_ID, workosOrganizationId: 'workos-own' },
    });
    mocks.access.mockResolvedValue('not_member');
    clearOrgRevalidationCache();
    expect(await admitted?.revalidate()).toBe(false);
    await expect(admit(bearer, ORG_ID)).rejects.toMatchObject({
      status: 403,
      code: 'organization_not_admitted',
    });
    mocks.access.mockResolvedValue('admitted');
    clearOrgRevalidationCache();
    expect(await admitted?.revalidate()).toBe(true);
    mocks.access.mockResolvedValue('sso_required');
    clearOrgRevalidationCache();
    expect(await admitted?.revalidate()).toBe(false);
    await expect(admit(bearer, ORG_ID)).rejects.toMatchObject({
      status: 403,
      code: 'sso_required',
    });
  }
);

it.each(['UTS', 'PAT'] as const)(
  'reports %s revalidation as unavailable while the revocation feed is down',
  async kind => {
    // A separate feed binding isolates the unavailable cooldown from the shared development feed.
    const outage = await createUtsFixture('production');
    const outageEnv = { ...env, ENVIRONMENT: 'production', UTS_FEED: outage.feed } as Env;
    const bearer =
      kind === 'UTS'
        ? await outage.mint({
            sub: USER,
            aud: 'cloud-agent-next',
            scope: SANDBOX_V1_SCOPES.use,
          })
        : (await personalAccessToken()).token;
    const admitted = await authenticateV1(outageEnv, request(bearer), 'POST /v1/sandboxes', ctx);
    outage.setAvailable(false);
    await expect(admitted?.revalidate()).rejects.toMatchObject({
      status: 503,
      code: 'authentication_unavailable',
    });
  }
);

it.each(['UTS', 'organization PAT'] as const)(
  'reports %s revalidation as unavailable while organization policy cannot be read',
  async kind => {
    const bearer =
      kind === 'UTS'
        ? await interactive(ORG_ID)
        : (await personalAccessToken({ org: ORG_ID, ssoOrg: 'workos-own' })).token;
    const admitted = await admit(bearer, ORG_ID);
    mocks.access.mockRejectedValue(new Error('database unavailable'));
    clearOrgRevalidationCache();
    await expect(admitted?.revalidate()).rejects.toMatchObject({
      status: 503,
      code: 'authentication_unavailable',
    });
  }
);

it('refuses a personal PAT when an organization header is sent', async () => {
  const { token } = await personalAccessToken({ org: null });
  await expect(admit(token, ORG_ID)).rejects.toMatchObject({
    status: 403,
    code: 'org_mismatch',
  });
  expect(mocks.access).not.toHaveBeenCalled();
});

it('refuses an SSO session signed through another organization', async () => {
  mocks.access.mockImplementation(
    async (_db, params: { proof?: { workosOrganizationId?: string } }) => {
      return params.proof?.workosOrganizationId === 'workos-own' ? 'admitted' : 'sso_required';
    }
  );
  const mint = (ssoOrg: string) =>
    fixture.mint({
      sub: USER,
      aud: 'cloud-agent-next',
      scope: SANDBOX_V1_SCOPES.use,
      org: ORG_ID,
      amr: ['sso'],
      sso_org: ssoOrg,
    });

  await expect(admit(await mint('workos-foreign'), ORG_ID)).rejects.toMatchObject({
    status: 403,
    code: 'sso_required',
  });
  expect(mocks.access).toHaveBeenCalledWith(undefined, {
    kiloUserId: USER,
    organizationId: ORG_ID,
    proof: {
      kind: 'interactive',
      amr: ['sso'],
      tokenOrganizationId: ORG_ID,
      workosOrganizationId: 'workos-foreign',
    },
  });

  const admitted = await admit(await mint('workos-own'), ORG_ID);
  expect(admitted).toMatchObject({ principal: { userId: USER, orgId: ORG_ID } });
  expect(await admitted?.revalidate()).toBe(true);
  expect(mocks.access).toHaveBeenLastCalledWith(
    undefined,
    expect.objectContaining({
      proof: expect.objectContaining({ workosOrganizationId: 'workos-own' }),
    })
  );
});

it('refuses a missing client address, legacy and bot credentials, and a missing account pepper', async () => {
  const { token } = await personalAccessToken();
  await expect(
    authenticateV1(env, request(token, undefined, false), 'GET /v1/me', ctx)
  ).rejects.toMatchObject({ status: 401 });
  for (const refused of ['kilo_bot_fixture', 'eyJhbGciOiJIUzI1NiJ9.e30.fixture']) {
    await expect(admit(refused)).rejects.toMatchObject({ status: 401 });
  }
  mocks.pepper.mockResolvedValue({ pepper: null, blocked: false });
  await expect(admit(token)).rejects.toMatchObject({ status: 401 });
  expect(mocks.serviceToken).toHaveBeenCalledWith(env.STS, expect.any(Object), ctx, {
    brokerProof: {
      key: env.STS_BROKER_CALLER_HMAC_KEY,
      caller: 'cloud-agent-next',
      environment: 'production',
    },
    signal: expect.any(AbortSignal),
  });
});

it.each([
  [SANDBOX_V1_SCOPES.read, 'POST /v1/sandboxes'],
  [SANDBOX_V1_SCOPES.config, 'POST /v1/sandboxes'],
  [SANDBOX_V1_SCOPES.config, 'GET /v1/sandboxes/:id'],
] as const)('refuses %s on %s', async (scope, route) => {
  const { token } = await personalAccessToken({ scope });
  await expect(admit(token, undefined, route)).rejects.toMatchObject({ status: 403 });
});

it('refuses an inference PAT and does not follow a PAT lookup redirect', async () => {
  const { token } = await personalAccessToken({
    audience: 'kilo-gateway',
    scope: 'kilo-gateway:inference',
  });
  await expect(admit(token)).rejects.toBeDefined();
  const lookup = vi.fn(async (url: URL, init: RequestInit) => {
    expect(new Request(url, init).redirect).toBe('manual');
    return new Response('redirect', { status: 302, headers: { location: 'https://example.test' } });
  });
  vi.stubGlobal('fetch', lookup);
  await expect(admit(createPatString())).rejects.toMatchObject({ status: 503 });
  expect(lookup).toHaveBeenCalledTimes(1);
});

it.each(['UTS', 'PAT'] as const)(
  'closes a running %s authorization after feed revocation',
  async kind => {
    // The verifier only accepts a different list under a later signed head.
    const pat = await personalAccessToken();
    const auth = await admit(kind === 'PAT' ? pat.token : await interactive());
    expect(await auth?.revalidate()).toBe(true);
    fixture.advanceHeadClockSeconds(1);
    if (kind === 'PAT') await fixture.setRevokedPats([pat.patId]);
    else await fixture.setRevokedSessions([interactiveSession]);
    expect(await auth?.revalidate()).toBe(false);
    if (!auth) throw new Error('Missing authorization');
    expect(
      await revalidatePreviewCredential(env, auth.principal, auth.previewCredential, ctx)
    ).toBe(false);
  }
);

it('expires an admitted UTS stream at the exact expiry time', async () => {
  const exp = Math.floor(Date.now() / 1000) + 30;
  const auth = await admit(await interactive(undefined, exp));
  const clock = vi.spyOn(Date, 'now').mockReturnValue(exp * 1000);
  try {
    expect(await auth?.revalidate()).toBe(false);
  } finally {
    clock.mockRestore();
  }
});

it('preserves cleanup after an account block', async () => {
  const { token } = await personalAccessToken();
  mocks.pepper.mockResolvedValue({ pepper: 'fixture-pepper', blocked: true });
  await expect(admit(token)).rejects.toMatchObject({ status: 403, code: 'account_blocked' });
  for (const route of [
    'POST /v1/sandboxes/:id/stop',
    'DELETE /v1/sandboxes/:id',
    'POST /v1/chats/:id/interrupt',
    'POST /v1/chats/:id/stop',
    'DELETE /v1/chats/:id',
    'POST /v1/chats/:id/interactions/:iid/reject',
  ] as const) {
    await expect(admit(token, undefined, route)).resolves.toMatchObject({ credential: 'pat' });
  }
});

it.each(['UTS', 'PAT'] as const)(
  'closes a running %s authorization after an account block unless the route is exempt',
  async kind => {
    const bearer = kind === 'UTS' ? await interactive() : (await personalAccessToken()).token;
    const auth = await admit(bearer);
    expect(await auth?.revalidate()).toBe(true);
    mocks.pepper.mockResolvedValue({ pepper: 'fixture-pepper', blocked: true });
    clearAccountRevalidationCache();
    expect(await auth?.revalidate()).toBe(false);

    const cleanup = await admit(bearer, undefined, 'POST /v1/sandboxes/:id/stop');
    expect(await cleanup?.revalidate()).toBe(true);
  }
);

it('closes a running workflow authorization after an account block', async () => {
  liveGrant();
  const auth = await admit(await workflow(), ORG_ID);
  expect(await auth?.revalidate()).toBe(true);
  mocks.pepper.mockResolvedValue({ pepper: 'fixture-pepper', blocked: true });
  clearAccountRevalidationCache();
  expect(await auth?.revalidate()).toBe(false);
});

it.each(['UTS', 'PAT'] as const)(
  'closes a running %s authorization when the account or pepper is missing',
  async kind => {
    const bearer = kind === 'UTS' ? await interactive() : (await personalAccessToken()).token;
    const auth = await admit(bearer);
    mocks.pepper.mockResolvedValue(null);
    clearAccountRevalidationCache();
    expect(await auth?.revalidate()).toBe(false);
    clearAccountRevalidationCache();
    mocks.pepper.mockResolvedValue({ pepper: null, blocked: false });
    expect(await auth?.revalidate()).toBe(false);
  }
);

it.each(['UTS', 'PAT'] as const)(
  'reports %s stream and preview revalidation as unavailable when the account lookup fails',
  async kind => {
    const bearer = kind === 'UTS' ? await interactive() : (await personalAccessToken()).token;
    const auth = await admit(bearer);
    if (!auth) throw new Error('Missing authorization');
    mocks.pepper.mockRejectedValue(new Error('database unavailable'));
    clearAccountRevalidationCache();
    await expect(auth.revalidate()).rejects.toMatchObject({
      status: 503,
      code: 'authentication_unavailable',
    });
    await expect(
      revalidatePreviewCredential(env, auth.principal, auth.previewCredential, ctx)
    ).rejects.toMatchObject({ status: 503, code: 'authentication_unavailable' });
  }
);

it.each(['UTS', 'PAT'] as const)(
  'denies preview revalidation after an account block or missing account for %s',
  async kind => {
    const bearer = kind === 'UTS' ? await interactive() : (await personalAccessToken()).token;
    const auth = await admit(bearer);
    if (!auth) throw new Error('Missing authorization');
    const preview = () =>
      revalidatePreviewCredential(env, auth.principal, auth.previewCredential, ctx);
    mocks.pepper.mockResolvedValue({ pepper: 'fixture-pepper', blocked: true });
    clearAccountRevalidationCache();
    await expect(preview()).rejects.toMatchObject({ status: 403, code: 'account_blocked' });
    clearAccountRevalidationCache();
    mocks.pepper.mockResolvedValue(null);
    expect(await preview()).toBe(false);
    clearAccountRevalidationCache();
    mocks.pepper.mockResolvedValue({ pepper: null, blocked: true });
    expect(await preview()).toBe(false);
  }
);

it.each(['UTS', 'PAT'] as const)(
  'reuses cached %s account status across admission and revalidation within the TTL',
  async kind => {
    const input = await credentialFor(kind);
    const auth = await admit(input);
    if (!auth) throw new Error('Missing authorization');
    const callsAfterAdmission = mocks.pepper.mock.calls.length;
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now());
    try {
      expect(await auth.revalidate()).toBe(true);
      expect(await admit(input)).toMatchObject({ principal: { userId: USER } });
      expect(await auth.revalidate()).toBe(true);
      expect(
        await revalidatePreviewCredential(env, auth.principal, auth.previewCredential, ctx)
      ).toBe(true);
      expect(mocks.pepper).toHaveBeenCalledTimes(callsAfterAdmission);
    } finally {
      clock.mockRestore();
    }
  }
);

it.each(['UTS', 'PAT'] as const)('rechecks %s account status after the cache TTL', async kind => {
  const input = await credentialFor(kind);
  const auth = await admit(input);
  if (!auth) throw new Error('Missing authorization');
  const start = Date.now();
  const clock = vi.spyOn(Date, 'now').mockReturnValue(start);
  try {
    expect(await auth.revalidate()).toBe(true);
    mocks.pepper.mockResolvedValue({ pepper: 'fixture-pepper', blocked: true });
    expect(await auth.revalidate()).toBe(true);
    clock.mockReturnValue(start + ACCOUNT_REVALIDATION_CACHE_TTL_MS);
    expect(await auth.revalidate()).toBe(false);
  } finally {
    clock.mockRestore();
  }
});

it.each(['UTS', 'PAT'] as const)('does not cache a failed %s account lookup', async kind => {
  const input = await credentialFor(kind);
  const auth = await admit(input);
  if (!auth) throw new Error('Missing authorization');
  const callsAfterAdmission = mocks.pepper.mock.calls.length;
  clearAccountRevalidationCache();
  mocks.pepper.mockRejectedValueOnce(new Error('database unavailable'));
  await expect(auth.revalidate()).rejects.toMatchObject({
    status: 503,
    code: 'authentication_unavailable',
  });
  expect(await auth.revalidate()).toBe(true);
  expect(mocks.pepper).toHaveBeenCalledTimes(callsAfterAdmission + 2);
});

it.each(['UTS', 'PAT'] as const)('coalesces concurrent %s account lookups', async kind => {
  const input = await credentialFor(kind);
  const auth = await admit(input);
  if (!auth) throw new Error('Missing authorization');
  const callsAfterAdmission = mocks.pepper.mock.calls.length;
  clearAccountRevalidationCache();
  let release!: () => void;
  const gate = new Promise<void>(resolve => {
    release = resolve;
  });
  mocks.pepper.mockImplementationOnce(async () => {
    await gate;
    return { pepper: 'fixture-pepper', blocked: false };
  });
  const stream = auth.revalidate();
  const preview = revalidatePreviewCredential(env, auth.principal, auth.previewCredential, ctx);
  await vi.waitFor(() => expect(mocks.pepper).toHaveBeenCalledTimes(callsAfterAdmission + 1));
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(mocks.pepper).toHaveBeenCalledTimes(callsAfterAdmission + 1);
  release();
  expect(await Promise.all([stream, preview])).toEqual([true, true]);
  expect(mocks.pepper).toHaveBeenCalledTimes(callsAfterAdmission + 1);
});

it.each(['UTS', 'organization PAT'] as const)(
  'starts %s organization and account revalidation concurrently',
  async kind => {
    const bearer =
      kind === 'UTS'
        ? await interactive(ORG_ID)
        : (await personalAccessToken({ org: ORG_ID, ssoOrg: 'workos-own' })).token;
    const admitted = await admit(bearer, ORG_ID);
    if (!admitted) throw new Error('Missing authorization');
    clearOrgRevalidationCache();
    clearAccountRevalidationCache();
    let accessStarted!: () => void;
    let releaseAccess!: () => void;
    let releaseAccount!: () => void;
    const started = new Promise<void>(resolve => {
      accessStarted = resolve;
    });
    const accessGate = new Promise<void>(resolve => {
      releaseAccess = resolve;
    });
    const accountGate = new Promise<void>(resolve => {
      releaseAccount = resolve;
    });
    mocks.access.mockImplementation(async () => {
      accessStarted();
      await accessGate;
      return 'admitted';
    });
    mocks.pepper.mockImplementation(async () => {
      await accountGate;
      return { pepper: 'fixture-pepper', blocked: false };
    });
    const pending = admitted.revalidate();
    try {
      await started;
      expect(mocks.pepper).toHaveBeenCalled();
      releaseAccount();
      releaseAccess();
      expect(await pending).toBe(true);
    } finally {
      releaseAccount();
      releaseAccess();
      await pending.catch(() => undefined);
    }
  }
);

it('starts workflow grant and account revalidation concurrently', async () => {
  liveGrant();
  const token = await workflow();
  const admitted = await admit(token, ORG_ID);
  if (!admitted) throw new Error('Missing authorization');
  clearOrgRevalidationCache();
  clearAccountRevalidationCache();
  let verifyStarted!: () => void;
  let releaseVerify!: () => void;
  let releaseAccount!: () => void;
  const started = new Promise<void>(resolve => {
    verifyStarted = resolve;
  });
  const verifyGate = new Promise<void>(resolve => {
    releaseVerify = resolve;
  });
  const accountGate = new Promise<void>(resolve => {
    releaseAccount = resolve;
  });
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => {
      verifyStarted();
      await verifyGate;
      return Response.json({ factory });
    })
  );
  mocks.pepper.mockImplementation(async () => {
    await accountGate;
    return { pepper: 'fixture-pepper', blocked: false };
  });
  const pending = admitted.revalidate();
  try {
    await started;
    expect(mocks.pepper).toHaveBeenCalled();
    releaseAccount();
    releaseVerify();
    expect(await pending).toBe(true);
  } finally {
    releaseAccount();
    releaseVerify();
    await pending.catch(() => undefined);
  }
});

it.each(['UTS', 'organization PAT'] as const)(
  'keeps organization refusal precedence over a rejecting %s account lookup',
  async kind => {
    const bearer =
      kind === 'UTS'
        ? await interactive(ORG_ID)
        : (await personalAccessToken({ org: ORG_ID, ssoOrg: 'workos-own' })).token;
    const admitted = await admit(bearer, ORG_ID);
    if (!admitted) throw new Error('Missing authorization');
    clearOrgRevalidationCache();
    clearAccountRevalidationCache();
    mocks.access.mockResolvedValue('not_member');
    mocks.pepper.mockRejectedValue(new Error('database unavailable'));
    await expect(admitted.revalidate()).resolves.toBe(false);
  }
);

it.each(['UTS', 'organization PAT'] as const)(
  'keeps %s organization lookup failure precedence over a denied account',
  async kind => {
    const bearer =
      kind === 'UTS'
        ? await interactive(ORG_ID)
        : (await personalAccessToken({ org: ORG_ID, ssoOrg: 'workos-own' })).token;
    const admitted = await admit(bearer, ORG_ID);
    if (!admitted) throw new Error('Missing authorization');
    clearOrgRevalidationCache();
    clearAccountRevalidationCache();
    mocks.access.mockRejectedValue(new Error('database unavailable'));
    mocks.pepper.mockResolvedValue({ pepper: 'fixture-pepper', blocked: true });
    await expect(admitted.revalidate()).rejects.toMatchObject({
      status: 503,
      code: 'authentication_unavailable',
    });
  }
);

it.each(['UTS', 'organization PAT'] as const)(
  'reports %s account lookup failure after organization admission',
  async kind => {
    const bearer =
      kind === 'UTS'
        ? await interactive(ORG_ID)
        : (await personalAccessToken({ org: ORG_ID, ssoOrg: 'workos-own' })).token;
    const admitted = await admit(bearer, ORG_ID);
    if (!admitted) throw new Error('Missing authorization');
    clearOrgRevalidationCache();
    clearAccountRevalidationCache();
    mocks.access.mockResolvedValue('admitted');
    mocks.pepper.mockRejectedValue(new Error('database unavailable'));
    await expect(admitted.revalidate()).rejects.toMatchObject({
      status: 503,
      code: 'authentication_unavailable',
    });
  }
);

it('keeps factory grant mismatch precedence over a rejecting account lookup', async () => {
  liveGrant();
  const token = await workflow();
  const admitted = await admit(token, ORG_ID);
  if (!admitted) throw new Error('Missing authorization');
  clearOrgRevalidationCache();
  clearAccountRevalidationCache();
  vi.stubGlobal(
    'fetch',
    vi.fn(async () =>
      Response.json({ factory: { ...factory, activationVersion: crypto.randomUUID() } })
    )
  );
  mocks.pepper.mockRejectedValue(new Error('database unavailable'));
  await expect(admitted.revalidate()).resolves.toBe(false);
});

it.each(['UTS', 'organization PAT'] as const)(
  'reuses cached %s organization access when only the account cache is cold',
  async kind => {
    const bearer =
      kind === 'UTS'
        ? await interactive(ORG_ID)
        : (await personalAccessToken({ org: ORG_ID, ssoOrg: 'workos-own' })).token;
    const admitted = await admit(bearer, ORG_ID);
    if (!admitted) throw new Error('Missing authorization');
    clearOrgRevalidationCache();
    clearAccountRevalidationCache();
    expect(await admitted.revalidate()).toBe(true);
    const accessCalls = mocks.access.mock.calls.length;
    clearAccountRevalidationCache();
    mocks.pepper.mockClear();
    expect(await admitted.revalidate()).toBe(true);
    expect(mocks.access).toHaveBeenCalledTimes(accessCalls);
    expect(mocks.pepper).toHaveBeenCalled();
  }
);

it('revalidates personal credentials without a concurrent organization wrapper', async () => {
  const input = await credentialFor('PAT');
  const admitted = await admit(input);
  if (!admitted) throw new Error('Missing authorization');
  clearOrgRevalidationCache();
  clearAccountRevalidationCache();
  const allSettled = vi.spyOn(Promise, 'allSettled');
  try {
    expect(await admitted.revalidate()).toBe(true);
    expect(allSettled).not.toHaveBeenCalled();
    expect(mocks.access).not.toHaveBeenCalled();
  } finally {
    allSettled.mockRestore();
  }
});

it.each(['UTS', 'PAT'] as const)(
  'coalesces concurrent %s /v1 admissions within one execution context',
  async kind => {
    const input = await organizationCredential(kind);
    let releaseAccess!: () => void;
    let releaseAccount!: () => void;
    const accessGate = new Promise<void>(resolve => {
      releaseAccess = resolve;
    });
    const accountGate = new Promise<void>(resolve => {
      releaseAccount = resolve;
    });
    mocks.access.mockImplementationOnce(async () => {
      await accessGate;
      return 'admitted';
    });
    mocks.pepper.mockImplementationOnce(async () => {
      await accountGate;
      return { pepper: 'fixture-pepper', blocked: false };
    });
    const first = admit(input, ORG_ID);
    const second = admit(input, ORG_ID);
    await vi.waitFor(() => expect(mocks.access).toHaveBeenCalledTimes(1));
    releaseAccess();
    await vi.waitFor(() => expect(mocks.pepper).toHaveBeenCalledTimes(1));
    releaseAccount();
    await expect(Promise.all([first, second])).resolves.toEqual([
      expect.objectContaining({ principal: { userId: USER, orgId: ORG_ID } }),
      expect.objectContaining({ principal: { userId: USER, orgId: ORG_ID } }),
    ]);
    expect(mocks.access).toHaveBeenCalledTimes(1);
    expect(mocks.pepper).toHaveBeenCalledTimes(1);
  }
);

it.each(['UTS', 'PAT'] as const)(
  'does not cache a failed %s account lookup during /v1 admission',
  async kind => {
    const input = await credentialFor(kind);
    mocks.pepper.mockRejectedValueOnce(new Error('database unavailable'));
    await expect(admit(input)).rejects.toMatchObject({
      status: 503,
      code: 'authentication_unavailable',
    });
    expect(mocks.pepper).toHaveBeenCalledTimes(1);
    await expect(admit(input)).resolves.toMatchObject({ principal: { userId: USER } });
    expect(mocks.pepper).toHaveBeenCalledTimes(2);
  }
);

it.each(['UTS', 'PAT'] as const)(
  'does not share concurrent %s account lookups across execution contexts',
  async kind => {
    const input = await credentialFor(kind);
    const auth = await admit(input);
    if (!auth) throw new Error('Missing authorization');
    const callsAfterAdmission = mocks.pepper.mock.calls.length;
    clearAccountRevalidationCache();
    let release!: () => void;
    const gate = new Promise<void>(resolve => {
      release = resolve;
    });
    mocks.pepper.mockImplementation(async () => {
      await gate;
      return { pepper: 'fixture-pepper', blocked: false };
    });
    try {
      const stream = auth.revalidate();
      const preview = revalidatePreviewCredential(env, auth.principal, auth.previewCredential, {
        waitUntil: vi.fn(),
      });
      await vi.waitFor(() => expect(mocks.pepper).toHaveBeenCalledTimes(callsAfterAdmission + 2));
      release();
      expect(await Promise.all([stream, preview])).toEqual([true, true]);
      expect(mocks.pepper).toHaveBeenCalledTimes(callsAfterAdmission + 2);
    } finally {
      release();
    }
  }
);

it.each(['UTS', 'PAT'] as const)(
  'does not let an older %s account lookup overwrite a newer blocked result',
  async kind => {
    const input = await credentialFor(kind);
    const auth = await admit(input);
    if (!auth) throw new Error('Missing authorization');
    const callsAfterAdmission = mocks.pepper.mock.calls.length;
    clearAccountRevalidationCache();
    let release!: () => void;
    const gate = new Promise<void>(resolve => {
      release = resolve;
    });
    mocks.pepper.mockImplementationOnce(async () => {
      await gate;
      return { pepper: 'fixture-pepper', blocked: false };
    });
    mocks.pepper.mockResolvedValueOnce({ pepper: 'fixture-pepper', blocked: true });
    try {
      const older = auth.revalidate();
      const newer = expect(
        revalidatePreviewCredential(env, auth.principal, auth.previewCredential, {
          waitUntil: vi.fn(),
        })
      ).rejects.toMatchObject({ status: 403, code: 'account_blocked' });
      await vi.waitFor(() => expect(mocks.pepper).toHaveBeenCalledTimes(callsAfterAdmission + 2));
      await newer;
      release();
      expect(await older).toBe(true);
      expect(await auth.revalidate()).toBe(false);
      expect(mocks.pepper).toHaveBeenCalledTimes(callsAfterAdmission + 2);
    } finally {
      release();
    }
  }
);

it.each(['UTS', 'PAT'] as const)(
  'does not let an in-flight %s account lookup repopulate a cleared cache',
  async kind => {
    const input = await credentialFor(kind);
    const auth = await admit(input);
    if (!auth) throw new Error('Missing authorization');
    const callsAfterAdmission = mocks.pepper.mock.calls.length;
    clearAccountRevalidationCache();
    let release!: () => void;
    const gate = new Promise<void>(resolve => {
      release = resolve;
    });
    mocks.pepper.mockImplementationOnce(async () => {
      await gate;
      return { pepper: 'fixture-pepper', blocked: false };
    });
    const inFlight = auth.revalidate();
    await vi.waitFor(() => expect(mocks.pepper).toHaveBeenCalledTimes(callsAfterAdmission + 1));

    clearAccountRevalidationCache();
    release();
    expect(await inFlight).toBe(true);

    mocks.pepper.mockResolvedValueOnce({ pepper: 'fixture-pepper', blocked: true });
    expect(await auth.revalidate()).toBe(false);
    expect(mocks.pepper).toHaveBeenCalledTimes(callsAfterAdmission + 2);
  }
);

it.each(['UTS', 'PAT'] as const)(
  'does not coalesce an expired in-flight %s account lookup',
  async kind => {
    const input = await credentialFor(kind);
    const auth = await admit(input);
    if (!auth) throw new Error('Missing authorization');
    const callsAfterAdmission = mocks.pepper.mock.calls.length;
    clearAccountRevalidationCache();
    const start = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(start);
    let release!: () => void;
    const gate = new Promise<void>(resolve => {
      release = resolve;
    });
    mocks.pepper.mockImplementationOnce(async () => {
      await gate;
      return { pepper: 'fixture-pepper', blocked: false };
    });
    mocks.pepper.mockResolvedValueOnce({ pepper: 'fixture-pepper', blocked: false });
    try {
      const first = revalidatePreviewCredential(env, auth.principal, auth.previewCredential, ctx, {
        fresh: false,
      });
      await vi.waitFor(() => expect(mocks.pepper).toHaveBeenCalledTimes(callsAfterAdmission + 1));
      clock.mockReturnValue(start + REVALIDATION_INFLIGHT_TTL_MS);
      const second = revalidatePreviewCredential(env, auth.principal, auth.previewCredential, ctx, {
        fresh: false,
      });
      await vi.waitFor(() => expect(mocks.pepper).toHaveBeenCalledTimes(callsAfterAdmission + 2));
      release();
      expect(await Promise.all([first, second])).toEqual([true, true]);
    } finally {
      release();
      clock.mockRestore();
    }
  }
);

it.each(['UTS', 'PAT'] as const)(
  'does not let an older expired %s organization lookup remove its pending replacement',
  async kind => {
    const input = await organizationCredential(kind);
    const auth = await admit(input, ORG_ID);
    if (!auth) throw new Error('Missing authorization');
    const start = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(start);
    let releaseOlder!: () => void;
    let releaseReplacement!: () => void;
    let releaseCoalescedAccount!: () => void;
    const olderGate = new Promise<void>(resolve => {
      releaseOlder = resolve;
    });
    const replacementGate = new Promise<void>(resolve => {
      releaseReplacement = resolve;
    });
    const coalescedAccountGate = new Promise<void>(resolve => {
      releaseCoalescedAccount = resolve;
    });
    let signalOrgLookup!: () => void;
    const orgLookupReached = new Promise<void>(resolve => {
      signalOrgLookup = resolve;
    });
    let accessLookups = 0;
    let extraLookups = 0;
    try {
      expect(
        await revalidatePreviewCredential(env, auth.principal, auth.previewCredential, ctx, {
          fresh: false,
        })
      ).toBe(true);
      clearOrgRevalidationCache();
      mocks.access.mockImplementation(async (_db, params: { organizationId: string }) => {
        if (params.organizationId !== ORG_ID) throw new Error('Unexpected organization lookup');
        accessLookups += 1;
        if (accessLookups === 1) {
          await olderGate;
          return 'admitted';
        }
        if (accessLookups === 2) {
          await replacementGate;
          return 'not_member';
        }
        extraLookups += 1;
        return 'admitted';
      });

      const older = revalidatePreviewCredential(env, auth.principal, auth.previewCredential, ctx, {
        fresh: false,
      });
      await vi.waitFor(() => expect(accessLookups).toBe(1));

      clock.mockReturnValue(start + REVALIDATION_INFLIGHT_TTL_MS);
      const replacement = revalidatePreviewCredential(
        env,
        auth.principal,
        auth.previewCredential,
        ctx,
        { fresh: false }
      ).catch((error: unknown) => error);
      await vi.waitFor(() => expect(accessLookups).toBe(2));

      releaseOlder();
      expect(await older).toBe(true);

      clock.mockReturnValue(
        start + REVALIDATION_INFLIGHT_TTL_MS + ACCOUNT_REVALIDATION_CACHE_TTL_MS + 1
      );
      const pepperCallsBefore = mocks.pepper.mock.calls.length;
      mocks.pepper.mockImplementationOnce(async () => {
        await coalescedAccountGate;
        return { pepper: 'fixture-pepper', blocked: false };
      });
      const coalescedPrincipal = {
        ...auth.principal,
        get orgId() {
          signalOrgLookup();
          return auth.principal.orgId;
        },
      };
      const coalesced = revalidatePreviewCredential(
        env,
        coalescedPrincipal,
        auth.previewCredential,
        ctx,
        { fresh: false }
      ).catch((error: unknown) => error);
      await vi.waitFor(() => expect(mocks.pepper).toHaveBeenCalledTimes(pepperCallsBefore + 1));
      releaseCoalescedAccount();
      await orgLookupReached;
      expect(extraLookups).toBe(0);
      expect(accessLookups).toBe(2);

      releaseReplacement();
      expect(await replacement).toMatchObject({ status: 403 });
      expect(await coalesced).toMatchObject({ status: 403 });
      expect(extraLookups).toBe(0);
      expect(accessLookups).toBe(2);
    } finally {
      releaseOlder();
      releaseReplacement();
      releaseCoalescedAccount();
      clock.mockRestore();
    }
  }
);

it.each(['UTS', 'PAT'] as const)(
  'reuses the held %s revocation feed for non-fresh preview revalidation',
  async kind => {
    const input = await credentialFor(kind);
    const auth = await admit(input);
    if (!auth) throw new Error('Missing authorization');
    const callsBefore = fixture.calls.head + fixture.calls.list;
    expect(
      await revalidatePreviewCredential(env, auth.principal, auth.previewCredential, ctx, {
        fresh: false,
      })
    ).toBe(true);
    expect(fixture.calls.head + fixture.calls.list).toBe(callsBefore);
  }
);

it.each(['UTS', 'PAT'] as const)(
  'reuses cached admitted %s organization SSO across admission and preview revalidation within TTL',
  async kind => {
    const input = await organizationCredential(kind);
    const auth = await admit(input, ORG_ID);
    if (!auth) throw new Error('Missing authorization');
    const start = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(start);
    try {
      const afterAdmit = mocks.access.mock.calls.length;
      const pepperAfterAdmit = mocks.pepper.mock.calls.length;
      expect(await admit(input, ORG_ID)).toMatchObject({
        principal: { userId: USER, orgId: ORG_ID },
      });
      expect(
        await revalidatePreviewCredential(env, auth.principal, auth.previewCredential, ctx, {
          fresh: false,
        })
      ).toBe(true);
      expect(
        await revalidatePreviewCredential(env, auth.principal, auth.previewCredential, ctx, {
          fresh: false,
        })
      ).toBe(true);
      expect(mocks.access).toHaveBeenCalledTimes(afterAdmit);
      expect(mocks.pepper).toHaveBeenCalledTimes(pepperAfterAdmit);
      clock.mockReturnValue(start + ORG_REVALIDATION_CACHE_TTL_MS);
      expect(
        await revalidatePreviewCredential(env, auth.principal, auth.previewCredential, ctx, {
          fresh: false,
        })
      ).toBe(true);
      expect(mocks.access).toHaveBeenCalledTimes(afterAdmit + 1);
    } finally {
      clock.mockRestore();
    }
  }
);

it('canonicalizes uppercase token organization claims in preview revalidation cache keys', async () => {
  const input = await interactive(ORG_ID.toUpperCase());
  const auth = await admit(input, ORG_ID);
  if (!auth) throw new Error('Missing authorization');
  expect(auth.principal.orgId).toBe(ORG_ID);
  expect(auth.previewCredential).toMatchObject({ org: ORG_ID.toUpperCase() });
  const afterAdmit = mocks.access.mock.calls.length;
  expect(
    await revalidatePreviewCredential(env, auth.principal, auth.previewCredential, ctx, {
      fresh: false,
    })
  ).toBe(true);
  expect(mocks.access).toHaveBeenCalledTimes(afterAdmit);
  mocks.access.mockResolvedValueOnce('not_member');
  await expect(
    revalidatePreviewCredential(env, auth.principal, auth.previewCredential, ctx)
  ).rejects.toMatchObject({ status: 403 });
  mocks.access.mockResolvedValueOnce('admitted');
  expect(
    await revalidatePreviewCredential(env, auth.principal, auth.previewCredential, ctx, {
      fresh: false,
    })
  ).toBe(true);
  expect(mocks.access).toHaveBeenCalledTimes(afterAdmit + 2);
});

it.each(['UTS', 'PAT'] as const)(
  'bypasses cached %s organization SSO on fresh preview revalidation and evicts on denial',
  async kind => {
    const input = await organizationCredential(kind);
    const auth = await admit(input, ORG_ID);
    if (!auth) throw new Error('Missing authorization');
    const afterAdmit = mocks.access.mock.calls.length;
    expect(
      await revalidatePreviewCredential(env, auth.principal, auth.previewCredential, ctx, {
        fresh: false,
      })
    ).toBe(true);
    mocks.access.mockResolvedValueOnce('admitted');
    expect(
      await revalidatePreviewCredential(env, auth.principal, auth.previewCredential, ctx)
    ).toBe(true);
    expect(mocks.access).toHaveBeenCalledTimes(afterAdmit + 1);
    mocks.access.mockResolvedValueOnce('not_member');
    await expect(
      revalidatePreviewCredential(env, auth.principal, auth.previewCredential, ctx)
    ).rejects.toMatchObject({ status: 403 });
    mocks.access.mockResolvedValueOnce('admitted');
    expect(
      await revalidatePreviewCredential(env, auth.principal, auth.previewCredential, ctx, {
        fresh: false,
      })
    ).toBe(true);
    expect(mocks.access).toHaveBeenCalledTimes(afterAdmit + 3);
  }
);

it.each(['UTS', 'PAT'] as const)(
  'does not cache non-admitted %s organization decisions for non-fresh preview revalidation',
  async kind => {
    const input = await organizationCredential(kind);
    const auth = await admit(input, ORG_ID);
    if (!auth) throw new Error('Missing authorization');
    const afterAdmit = mocks.access.mock.calls.length;
    clearOrgRevalidationCache();
    mocks.access.mockResolvedValueOnce('not_member');
    await expect(
      revalidatePreviewCredential(env, auth.principal, auth.previewCredential, ctx, {
        fresh: false,
      })
    ).rejects.toMatchObject({ status: 403 });
    mocks.access.mockResolvedValueOnce('unavailable');
    await expect(
      revalidatePreviewCredential(env, auth.principal, auth.previewCredential, ctx, {
        fresh: false,
      })
    ).rejects.toMatchObject({ status: 503 });
    mocks.access.mockResolvedValueOnce('admitted');
    expect(
      await revalidatePreviewCredential(env, auth.principal, auth.previewCredential, ctx, {
        fresh: false,
      })
    ).toBe(true);
    expect(mocks.access).toHaveBeenCalledTimes(afterAdmit + 3);
  }
);

it.each(['UTS', 'PAT'] as const)(
  'coalesces concurrent non-fresh %s organization SSO lookups',
  async kind => {
    const input = await organizationCredential(kind);
    const auth = await admit(input, ORG_ID);
    if (!auth) throw new Error('Missing authorization');
    const afterAdmit = mocks.access.mock.calls.length;
    clearOrgRevalidationCache();
    let release!: () => void;
    const gate = new Promise<void>(resolve => {
      release = resolve;
    });
    mocks.access.mockImplementationOnce(async () => {
      await gate;
      return 'admitted';
    });
    const first = revalidatePreviewCredential(env, auth.principal, auth.previewCredential, ctx, {
      fresh: false,
    });
    const second = revalidatePreviewCredential(env, auth.principal, auth.previewCredential, ctx, {
      fresh: false,
    });
    await vi.waitFor(() => expect(mocks.access).toHaveBeenCalledTimes(afterAdmit + 1));
    expect(mocks.access).toHaveBeenCalledTimes(afterAdmit + 1);
    release();
    expect(await Promise.all([first, second])).toEqual([true, true]);
    expect(mocks.access).toHaveBeenCalledTimes(afterAdmit + 1);
  }
);

it.each(['UTS', 'PAT'] as const)(
  'still coalesces concurrent non-fresh %s organization SSO lookups one millisecond before TTL expiry',
  async kind => {
    const input = await organizationCredential(kind);
    const auth = await admit(input, ORG_ID);
    if (!auth) throw new Error('Missing authorization');
    const afterAdmit = mocks.access.mock.calls.length;
    clearOrgRevalidationCache();
    const start = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(start);
    let release!: () => void;
    const gate = new Promise<void>(resolve => {
      release = resolve;
    });
    let signalSecondLookup!: () => void;
    const secondLookupReached = new Promise<void>(resolve => {
      signalSecondLookup = resolve;
    });
    mocks.access.mockImplementationOnce(async () => {
      await gate;
      return 'not_member';
    });
    try {
      const first = revalidatePreviewCredential(env, auth.principal, auth.previewCredential, ctx, {
        fresh: false,
      });
      await vi.waitFor(() => expect(mocks.access).toHaveBeenCalledTimes(afterAdmit + 1));
      clock.mockReturnValue(start + REVALIDATION_INFLIGHT_TTL_MS - 1);
      const secondPrincipal = {
        ...auth.principal,
        get orgId() {
          signalSecondLookup();
          return auth.principal.orgId;
        },
      };
      const second = revalidatePreviewCredential(
        env,
        secondPrincipal,
        auth.previewCredential,
        ctx,
        { fresh: false }
      );
      await secondLookupReached;
      expect(mocks.access).toHaveBeenCalledTimes(afterAdmit + 1);
      release();
      await expect(first).rejects.toMatchObject({ status: 403 });
      await expect(second).rejects.toMatchObject({ status: 403 });
      expect(mocks.access).toHaveBeenCalledTimes(afterAdmit + 1);
    } finally {
      release();
      clock.mockRestore();
    }
  }
);

it.each(['UTS', 'PAT'] as const)(
  'does not let a newer in-flight %s org admission repopulate the cache after an earlier-started denial finishes first',
  async kind => {
    const input = await organizationCredential(kind);
    const auth = await admit(input, ORG_ID);
    if (!auth) throw new Error('Missing authorization');
    const afterAdmit = mocks.access.mock.calls.length;
    clearOrgRevalidationCache();
    let releaseDenial!: () => void;
    let releaseAdmission!: () => void;
    const denialGate = new Promise<void>(resolve => {
      releaseDenial = resolve;
    });
    const admissionGate = new Promise<void>(resolve => {
      releaseAdmission = resolve;
    });
    mocks.access.mockImplementationOnce(async () => {
      await denialGate;
      return 'not_member';
    });
    mocks.access.mockImplementationOnce(async () => {
      await admissionGate;
      return 'admitted';
    });
    try {
      const denial = revalidatePreviewCredential(env, auth.principal, auth.previewCredential, ctx);
      await vi.waitFor(() => expect(mocks.access).toHaveBeenCalledTimes(afterAdmit + 1));

      const admission = revalidatePreviewCredential(
        env,
        auth.principal,
        auth.previewCredential,
        ctx,
        { fresh: false }
      );
      await vi.waitFor(() => expect(mocks.access).toHaveBeenCalledTimes(afterAdmit + 2));

      releaseDenial();
      await expect(denial).rejects.toMatchObject({ status: 403 });
      releaseAdmission();
      expect(await admission).toBe(true);

      mocks.access.mockResolvedValueOnce('admitted');
      expect(
        await revalidatePreviewCredential(env, auth.principal, auth.previewCredential, ctx, {
          fresh: false,
        })
      ).toBe(true);
      expect(mocks.access).toHaveBeenCalledTimes(afterAdmit + 3);
    } finally {
      releaseDenial();
      releaseAdmission();
    }
  }
);

it.each(['UTS', 'PAT'] as const)(
  'does not share concurrent non-fresh %s organization SSO lookups across execution contexts',
  async kind => {
    const input = await organizationCredential(kind);
    const auth = await admit(input, ORG_ID);
    if (!auth) throw new Error('Missing authorization');
    const afterAdmit = mocks.access.mock.calls.length;
    clearOrgRevalidationCache();
    let release!: () => void;
    const gate = new Promise<void>(resolve => {
      release = resolve;
    });
    mocks.access.mockImplementation(async () => {
      await gate;
      return 'admitted';
    });
    try {
      const first = revalidatePreviewCredential(env, auth.principal, auth.previewCredential, ctx, {
        fresh: false,
      });
      const second = revalidatePreviewCredential(
        env,
        auth.principal,
        auth.previewCredential,
        { waitUntil: vi.fn() },
        { fresh: false }
      );
      await vi.waitFor(() => expect(mocks.access).toHaveBeenCalledTimes(afterAdmit + 2));
      release();
      expect(await Promise.all([first, second])).toEqual([true, true]);
      expect(mocks.access).toHaveBeenCalledTimes(afterAdmit + 2);
    } finally {
      release();
    }
  }
);

it.each(['UTS', 'PAT'] as const)(
  'does not let an in-flight non-fresh %s org lookup repopulate the cache after a fresh denial',
  async kind => {
    const input = await organizationCredential(kind);
    const auth = await admit(input, ORG_ID);
    if (!auth) throw new Error('Missing authorization');
    const afterAdmit = mocks.access.mock.calls.length;
    clearOrgRevalidationCache();
    let release!: () => void;
    const gate = new Promise<void>(resolve => {
      release = resolve;
    });
    mocks.access.mockImplementationOnce(async () => {
      await gate;
      return 'admitted';
    });
    const nonFresh = revalidatePreviewCredential(env, auth.principal, auth.previewCredential, ctx, {
      fresh: false,
    });
    await vi.waitFor(() => expect(mocks.access).toHaveBeenCalledTimes(afterAdmit + 1));

    mocks.access.mockResolvedValueOnce('not_member');
    await expect(
      revalidatePreviewCredential(env, auth.principal, auth.previewCredential, ctx)
    ).rejects.toMatchObject({ status: 403 });
    release();
    expect(await nonFresh).toBe(true);

    mocks.access.mockResolvedValueOnce('admitted');
    expect(
      await revalidatePreviewCredential(env, auth.principal, auth.previewCredential, ctx, {
        fresh: false,
      })
    ).toBe(true);
    expect(mocks.access).toHaveBeenCalledTimes(afterAdmit + 3);
  }
);

it.each(['UTS', 'PAT'] as const)(
  'does not let an in-flight non-fresh %s org lookup repopulate a cleared cache',
  async kind => {
    const input = await organizationCredential(kind);
    const auth = await admit(input, ORG_ID);
    if (!auth) throw new Error('Missing authorization');
    const afterAdmit = mocks.access.mock.calls.length;
    clearOrgRevalidationCache();
    let release!: () => void;
    const gate = new Promise<void>(resolve => {
      release = resolve;
    });
    mocks.access.mockImplementationOnce(async () => {
      await gate;
      return 'admitted';
    });
    const nonFresh = revalidatePreviewCredential(env, auth.principal, auth.previewCredential, ctx, {
      fresh: false,
    });
    await vi.waitFor(() => expect(mocks.access).toHaveBeenCalledTimes(afterAdmit + 1));

    clearOrgRevalidationCache();
    release();
    expect(await nonFresh).toBe(true);

    mocks.access.mockResolvedValueOnce('admitted');
    expect(
      await revalidatePreviewCredential(env, auth.principal, auth.previewCredential, ctx, {
        fresh: false,
      })
    ).toBe(true);
    expect(mocks.access).toHaveBeenCalledTimes(afterAdmit + 2);
  }
);

it.each(['UTS', 'PAT'] as const)(
  'does not let an in-flight non-fresh %s org lookup survive a denial in another context',
  async kind => {
    const input = await organizationCredential(kind);
    const auth = await admit(input, ORG_ID);
    if (!auth) throw new Error('Missing authorization');
    const afterAdmit = mocks.access.mock.calls.length;
    clearOrgRevalidationCache();
    let release!: () => void;
    const gate = new Promise<void>(resolve => {
      release = resolve;
    });
    mocks.access.mockImplementationOnce(async () => {
      await gate;
      return 'admitted';
    });
    mocks.access.mockResolvedValueOnce('not_member');
    mocks.access.mockResolvedValueOnce('not_member');
    mocks.access.mockResolvedValueOnce('admitted');
    try {
      const older = revalidatePreviewCredential(env, auth.principal, auth.previewCredential, ctx, {
        fresh: false,
      });
      await vi.waitFor(() => expect(mocks.access).toHaveBeenCalledTimes(afterAdmit + 1));

      const otherCtx = { waitUntil: vi.fn() };
      await expect(
        revalidatePreviewCredential(env, auth.principal, auth.previewCredential, otherCtx, {
          fresh: false,
        })
      ).rejects.toMatchObject({ status: 403 });
      await expect(
        revalidatePreviewCredential(env, auth.principal, auth.previewCredential, ctx, {
          fresh: false,
        })
      ).rejects.toMatchObject({ status: 403 });
      expect(mocks.access).toHaveBeenCalledTimes(afterAdmit + 3);

      release();
      expect(await older).toBe(true);
      expect(
        await revalidatePreviewCredential(env, auth.principal, auth.previewCredential, ctx, {
          fresh: false,
        })
      ).toBe(true);
      expect(mocks.access).toHaveBeenCalledTimes(afterAdmit + 4);
    } finally {
      release();
    }
  }
);

it.each(['UTS', 'PAT'] as const)(
  'isolates an unrelated organization cache and in-flight lookup from a denial',
  async kind => {
    const otherOrg = crypto.randomUUID();
    const inputA = await organizationCredential(kind, ORG_ID);
    const inputB = await organizationCredential(kind, otherOrg);
    const authA = await admit(inputA, ORG_ID);
    const authB = await admit(inputB, otherOrg);
    if (!authA || !authB) throw new Error('Missing authorization');
    let aLookups = 0;
    let bLookups = 0;
    let releaseB!: () => void;
    let releaseCoalescedAccount!: () => void;
    const bGate = new Promise<void>(resolve => {
      releaseB = resolve;
    });
    const coalescedAccountGate = new Promise<void>(resolve => {
      releaseCoalescedAccount = resolve;
    });
    let signalOrgLookup!: () => void;
    const orgLookupReached = new Promise<void>(resolve => {
      signalOrgLookup = resolve;
    });
    mocks.access.mockImplementation(async (_db, params: { organizationId: string }) => {
      if (params.organizationId === ORG_ID) {
        aLookups += 1;
        return 'not_member';
      }
      if (params.organizationId !== otherOrg) throw new Error('Unexpected organization lookup');
      bLookups += 1;
      if (bLookups === 1) await bGate;
      return 'admitted';
    });
    try {
      clearOrgRevalidationCache();
      const bPending = revalidatePreviewCredential(
        env,
        authB.principal,
        authB.previewCredential,
        ctx,
        { fresh: false }
      );
      await vi.waitFor(() => expect(bLookups).toBe(1));

      await expect(
        revalidatePreviewCredential(env, authA.principal, authA.previewCredential, ctx)
      ).rejects.toMatchObject({ status: 403 });
      expect(aLookups).toBe(1);

      clearAccountRevalidationCache();
      const pepperCallsBefore = mocks.pepper.mock.calls.length;
      mocks.pepper.mockImplementationOnce(async () => {
        await coalescedAccountGate;
        return { pepper: 'fixture-pepper', blocked: false };
      });
      const bCoalescedPrincipal = {
        ...authB.principal,
        get orgId() {
          signalOrgLookup();
          return authB.principal.orgId;
        },
      };
      const bCoalesced = revalidatePreviewCredential(
        env,
        bCoalescedPrincipal,
        authB.previewCredential,
        ctx,
        { fresh: false }
      );
      await vi.waitFor(() => expect(mocks.pepper).toHaveBeenCalledTimes(pepperCallsBefore + 1));
      releaseCoalescedAccount();
      await orgLookupReached;
      expect(bLookups).toBe(1);

      releaseB();
      expect(await Promise.all([bPending, bCoalesced])).toEqual([true, true]);
      expect(bLookups).toBe(1);

      expect(
        await revalidatePreviewCredential(env, authB.principal, authB.previewCredential, ctx, {
          fresh: false,
        })
      ).toBe(true);
      expect(bLookups).toBe(1);

      await expect(
        revalidatePreviewCredential(env, authA.principal, authA.previewCredential, ctx)
      ).rejects.toMatchObject({ status: 403 });
      expect(aLookups).toBe(2);
      expect(
        await revalidatePreviewCredential(env, authB.principal, authB.previewCredential, ctx, {
          fresh: false,
        })
      ).toBe(true);
      expect(bLookups).toBe(1);
    } finally {
      releaseB();
      releaseCoalescedAccount();
    }
  }
);

const SANDBOX_ID = crypto.randomUUID();
const SANDBOX = `/v1/sandboxes/${SANDBOX_ID}`;
const CHAT = '/v1/chats/chat-1';
const WORKTREE = `worktree_${SANDBOX_ID}`;
const TURN = { prompt: 'Continue', model: 'test/model' };
const COMMAND = { argv: ['echo', 'ok'] };
const BINDING = { kind: 'cloudflare-containers' };

const grantId = crypto.randomUUID();
const factory = {
  workspaceId: crypto.randomUUID(),
  workflowId: crypto.randomUUID(),
  activationVersion: crypto.randomUUID(),
  repository: 'org/repo',
};
const factoryHeaders = { 'x-kilocode-organizationid': ORG_ID };
const approvedRepository = {
  platform: 'github',
  fullName: factory.repository,
  branch: 'main',
} as const;

function workflow(overrides: Partial<FixtureClaims> = {}) {
  const iat = Math.floor(Date.now() / 1000);
  return fixture.mint({
    aud: 'cloud-agent-next',
    sub: USER,
    org: ORG_ID,
    client_id: 'kilo-web',
    scope: SANDBOX_V1_SCOPES.use,
    workflow_grant: true,
    sid: grantId,
    req: 'factory',
    act: { sub: 'factory' },
    iat,
    exp: iat + 300,
    ...overrides,
  });
}

function liveGrant() {
  const verify = vi.fn(async (url: string, init: RequestInit) => {
    expect(new URL(url).pathname).toBe(UTS_FACTORY_WORKFLOW_VERIFY_PATH);
    expect(init.redirect).toBe('manual');
    if (typeof init.body !== 'string') throw new Error('Expected JSON verification');
    expect(JSON.parse(init.body)).toEqual({ grant_id: grantId, user_id: USER, org: ORG_ID });
    return Response.json({ factory });
  });
  vi.stubGlobal('fetch', verify);
  return verify;
}

it('admits only org-bound Factory calls on the selected routes, without interactive or preview authority', async () => {
  const verify = liveGrant();
  const token = await workflow();
  for (const route of [
    'GET /v1/sandboxes',
    'GET /v1/chats',
    'POST /v1/sandboxes/:id/exec',
    'GET /v1/sandboxes/:id/files',
    'POST /v1/sandboxes/:id/previews',
    'POST /v1/profiles',
    'POST /v1/sandboxes/:id/terminals',
    'POST /v1/chats/:id/interrupt',
  ] as const)
    await expect(admit(token, ORG_ID, route)).rejects.toBeDefined();
  for (const claims of [
    { req: 'web' },
    { act: { sub: 'factory', act: { sub: 'web' } } },
    { org: crypto.randomUUID() },
  ]) {
    await expect(admit(await workflow(claims), ORG_ID)).rejects.toBeDefined();
  }
  await expect(admit(token)).rejects.toBeDefined();
  expect(verify).not.toHaveBeenCalled();
  const auth = await admit(token, ORG_ID);
  if (!auth) throw new Error('Missing grant');
  expect(auth.factory).toEqual({ ...factory, grantId });
  for (const route of [
    'POST /v1/chats/:id/messages',
    'GET /v1/chats/:id/interactions',
    'POST /v1/chats/:id/interactions/:iid/reply',
    'POST /v1/chats/:id/interactions/:iid/reject',
  ] as const) {
    await expect(admit(token, ORG_ID, route)).resolves.toMatchObject({
      factory: { ...factory, grantId },
    });
  }
  expect(decodeJwt(auth.token)).toMatchObject({
    tokenPurpose: 'internal-service',
    organizationId: ORG_ID,
    runtimeAdmission: { source: 'automation', authorizationUserId: USER, factoryGrantId: grantId },
  });
  expect(mocks.access).not.toHaveBeenCalled();
  expect(await revalidatePreviewCredential(env, auth.principal, auth.previewCredential)).toBe(
    false
  );
  expect(await auth.revalidate()).toBe(true);
  verify.mockResolvedValueOnce(
    Response.json({ factory: { ...factory, activationVersion: crypto.randomUUID() } })
  );
  expect(await auth.revalidate()).toBe(false);
  verify.mockResolvedValue(new Response(null, { status: 403 }));
  expect(await auth.revalidate()).toBe(false);
  await expect(admit(token, ORG_ID)).rejects.toMatchObject({ status: 403 });
  verify.mockResolvedValue(Response.json({}));
  await expect(admit(token, ORG_ID)).rejects.toMatchObject({ status: 503 });
});

it('does not cache workflow organization proofs across /v1 admissions', async () => {
  const verify = liveGrant();
  const token = await workflow();
  await expect(admit(token, ORG_ID)).resolves.toMatchObject({ credential: 'workflow' });
  await expect(admit(token, ORG_ID)).resolves.toMatchObject({ credential: 'workflow' });
  expect(verify).toHaveBeenCalledTimes(2);
  expect(mocks.access).not.toHaveBeenCalled();
  expect(mocks.pepper).toHaveBeenCalledTimes(1);
});

it('preflights the live Factory grant without claiming an operation or starting a workspace', async () => {
  const verify = liveGrant();
  const token = await workflow();
  const provider = vi.spyOn(containersProvider, 'supportsIsolatedReadOnlyRepository');
  const repository = vi.spyOn(workspaceScm, 'preflightIsolatedReadOnlyWorkspaceScm');
  provider.mockResolvedValueOnce(true);
  repository.mockResolvedValueOnce({ integrationId: crypto.randomUUID(), repositoryId: 42 });
  try {
    const response = await http(
      token,
      'POST',
      '/v1/sandboxes/preflight',
      { repositoryPolicy: 'isolated-read-only', repositories: [approvedRepository] },
      factoryHeaders,
      { ...env, SANDBOX_V1_ENABLED_IDS: ORG_ID, SANDBOX_V1_MANAGED_COMPUTE_IDS: ORG_ID }
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      organizationId: ORG_ID,
      repository: approvedRepository.fullName.toLowerCase(),
      repositoryPolicy: 'isolated-read-only',
      provider: 'kilo-managed',
      model: 'anthropic/claude-sonnet-4.6',
    });
    expect(verify).toHaveBeenCalledOnce();
    expect(repository).toHaveBeenCalledWith(expect.anything(), {
      organizationId: ORG_ID,
      repository: approvedRepository.fullName.toLowerCase(),
      userId: USER,
    });
    expect(mocks.claim).not.toHaveBeenCalled();
    expect(mocks.createSandbox).not.toHaveBeenCalled();
    expect(mocks.createChat).not.toHaveBeenCalled();
  } finally {
    provider.mockRestore();
    repository.mockRestore();
  }
});

it('refuses an authenticated Factory preflight when local provider controls are unavailable', async () => {
  const verify = liveGrant();
  const response = await http(
    await workflow(),
    'POST',
    '/v1/sandboxes/preflight',
    { repositoryPolicy: 'isolated-read-only', repositories: [approvedRepository] },
    factoryHeaders,
    {
      ...env,
      SANDBOX_V1_ENABLED_IDS: ORG_ID,
      SANDBOX_V1_MANAGED_COMPUTE_IDS: ORG_ID,
      WORKER_URL: 'http://localhost:8794',
    }
  );
  expect(verify).toHaveBeenCalledOnce();
  expect(response.status).toBe(503);
  expect(await response.json()).toMatchObject({
    error: { code: 'repository_policy_unavailable', retryable: true },
  });
  expect(mocks.claim).not.toHaveBeenCalled();
  expect(mocks.createSandbox).not.toHaveBeenCalled();
  expect(mocks.createChat).not.toHaveBeenCalled();
});

it('refuses Factory preflight for a different organization or repository, or an unavailable verifier', async () => {
  const verify = liveGrant();
  const token = await workflow();
  const preflight = '/v1/sandboxes/preflight';
  const body = { repositoryPolicy: 'isolated-read-only', repositories: [approvedRepository] };

  const wrongOrg = await http(token, 'POST', preflight, body, {
    'x-kilocode-organizationid': crypto.randomUUID(),
  });
  expect(wrongOrg.status).toBe(403);
  expect(await wrongOrg.json()).toMatchObject({ error: { code: 'org_mismatch' } });
  expect(verify).not.toHaveBeenCalled();

  const wrongRepo = await http(
    token,
    'POST',
    preflight,
    { ...body, repositories: [{ ...approvedRepository, fullName: 'org/other' }] },
    factoryHeaders
  );
  expect(wrongRepo.status).toBe(403);
  expect(await wrongRepo.json()).toMatchObject({ error: { code: 'repository_not_authorized' } });

  verify.mockResolvedValueOnce(new Response(null, { status: 503 }));
  const unavailable = await http(token, 'POST', preflight, body, factoryHeaders);
  expect(unavailable.status).toBe(503);
  expect(await unavailable.json()).toMatchObject({
    error: { code: 'organization_policy_unavailable', retryable: true },
  });
  expect(mocks.claim).not.toHaveBeenCalled();
  expect(mocks.createSandbox).not.toHaveBeenCalled();
});

it('logs only allowlisted Factory admission fields', async () => {
  liveGrant();
  const token = await workflow();
  const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
  try {
    await expect(admit(token, ORG_ID)).resolves.toMatchObject({ credential: 'workflow' });
    const entries = log.mock.calls
      .flat()
      .filter(entry => entry?.diagnosticEvent === 'cloud_agent_sandbox_v1_workflow_admitted');
    expect(entries).toHaveLength(1);
    expect(entries[0]).toEqual({
      diagnosticEvent: 'cloud_agent_sandbox_v1_workflow_admitted',
      logTag: 'sandbox_control',
      route: 'POST__v1_sandboxes',
      actor: 'factory',
      message: 'Sandbox control diagnostic',
      level: 'info',
      time: expect.any(String),
      tags: expect.any(Object),
    });
  } finally {
    log.mockRestore();
  }
});

it('rejects unapproved repositories and indirect access before reserving a sandbox', async () => {
  liveGrant();
  const token = await workflow();
  const approved = { repositories: [approvedRepository] };
  for (const body of [
    {},
    { repositories: [{ ...approvedRepository, fullName: 'org/another' }] },
    { repositories: [{ ...approvedRepository, platform: 'gitlab' }] },
    { repositories: [approvedRepository, approvedRepository] },
    { ...approved, environmentId: crypto.randomUUID() },
    { ...approved, profileId: crypto.randomUUID() },
  ]) {
    expect((await http(token, 'POST', '/v1/sandboxes', body, factoryHeaders)).status).toBe(403);
  }
  expect((await http(token, 'POST', '/v1/sandboxes', approved, factoryHeaders)).status).toBe(400);
  expect(mocks.claim).not.toHaveBeenCalled();
  expect(mocks.createSandbox).not.toHaveBeenCalled();
});

it('recovers a lost Factory create response and replays the chat after browser sign-out', async () => {
  const verify = liveGrant();
  await fixture.setRevokedSessions([interactiveSession]);
  const { handle } = installWorkspace();
  handle.row.orgId = ORG_ID;
  const receipts = new Map<string, { status: number; body: unknown; resourceId: string }>();
  mocks.claim.mockImplementation(async (_env: Env, input: IdempotencyRequest) => {
    const key = JSON.stringify([input.operation, input.parentId, input.key]);
    const prior = receipts.get(key);
    if (prior) {
      await input.beforeReplay?.(prior.resourceId);
      return { kind: 'replay', ...prior };
    }
    return {
      kind: 'fresh',
      resourceId: input.resourceId ?? SANDBOX_ID,
      complete: (receipt: { status: number; body: unknown; resourceId: string }) =>
        receipts.set(key, receipt),
      fail: vi.fn(),
    };
  });
  const installation = vi
    .fn()
    .mockResolvedValue({ success: true, githubToken: 'fixture-installation' });
  mocks.createSandbox.mockImplementation(
    async (_env: Env, auth: NonNullable<Awaited<ReturnType<typeof admit>>>) => {
      await gitCredential(
        { ...env, GIT_TOKEN_SERVICE: { getCloudAgentAuthForRepo: installation } } as Env,
        auth,
        approvedRepository
      );
      return {
        id: SANDBOX_ID,
        status: 'running',
        provider: 'kilo-managed',
        size: 'small',
        persistence: 'durable',
        workspaceMode: 'repository',
        repositories: [approvedRepository],
        label: null,
        environmentId: null,
        profileId: null,
        idleTimeoutSeconds: null,
        createdAt: null,
        updatedAt: null,
        deletionState: 'active',
        errorCode: null,
      };
    }
  );
  const chat = {
    id: 'chat-1',
    sandboxId: SANDBOX_ID,
    kiloSessionId: 'ses_1',
    status: 'idle',
    createdAt: null,
  };
  mocks.createChat.mockResolvedValue({ chat, initialTurn: { messageId: 'initial' } });
  mocks.requireChat.mockResolvedValue({
    cloudAgentSessionId: chat.id,
    sessionId: chat.kiloSessionId,
    worktreeId: WORKTREE,
    stub: { getSession: async () => ({ type: 'session', status: 'idle' }) },
  });
  await expect(admit(await interactive(ORG_ID), ORG_ID)).rejects.toMatchObject({ status: 401 });
  let loseCreateResponse = true;
  const client = createClient({
    url: 'https://example.test',
    token: await workflow(),
    organizationId: ORG_ID,
    scope: SANDBOX_V1_SCOPES.use,
    fetch: async (url, init) => {
      const target = new URL(url);
      const response = await app.request(target.href, init, env, ctx);
      if (loseCreateResponse && target.pathname === '/v1/sandboxes') {
        loseCreateResponse = false;
        expect(response.status).toBe(201);
        await response.body?.cancel();
        throw new Error('Synthetic lost response');
      }
      return response;
    },
  });
  for (let attempt = 0; attempt < 2; attempt++) {
    const sandbox = await client.sandboxes.create(
      { repositories: [approvedRepository] },
      { idempotencyKey: 'sandbox' }
    );
    expect(sandbox.id).toBe(SANDBOX_ID);
    const created = await sandbox.chats.create(TURN, { idempotencyKey: 'chat' });
    expect(created.chat.id).toBe(chat.id);
    expect(created.initialTurn.messageId).toBe('initial');
  }
  verify.mockResolvedValue(new Response(null, { status: 403 }));
  await expect(client.chats.get(chat.id)).rejects.toMatchObject({ status: 403 });
  expect(loseCreateResponse).toBe(false);
  expect(mocks.claim.mock.calls[0]?.[1]).toMatchObject({ orgId: ORG_ID, parentId: grantId });
  expect(mocks.createSandbox).toHaveBeenCalledOnce();
  expect(mocks.createChat).toHaveBeenCalledOnce();
  expect(mocks.balance).toHaveBeenCalledWith(expect.any(String), ORG_ID, env);
  expect(installation).toHaveBeenCalledExactlyOnceWith({
    githubRepo: factory.repository,
    userId: USER,
    orgId: ORG_ID,
    accessPurpose: 'workflow',
    allowUserAuthorization: false,
  });
});

it('checks the grant organization balance before dispatching a Factory chat', async () => {
  liveGrant();
  installWorkspace();
  const token = await workflow();
  mocks.claim.mockResolvedValue({ kind: 'fresh', fail: vi.fn() });
  mocks.balance.mockResolvedValue({ success: false, status: 402 });
  const response = await http(token, 'POST', `${SANDBOX}/chats`, TURN, {
    ...factoryHeaders,
    'idempotency-key': 'initial-chat',
  });
  expect(response.status).toBe(402);
  expect(await response.json()).toMatchObject({ error: { code: 'insufficient_credits' } });
  expect(mocks.balance).toHaveBeenCalledExactlyOnceWith(expect.any(String), ORG_ID, env);
  expect(mocks.createChat).not.toHaveBeenCalled();
});

it('refuses a Factory chat when the grant is revoked during admission', async () => {
  const verify = liveGrant();
  installWorkspace();
  const token = await workflow();
  const fail = vi.fn();
  mocks.claim.mockResolvedValue({ kind: 'fresh', fail });
  mocks.balance.mockImplementation(async () => {
    verify.mockResolvedValue(new Response(null, { status: 403 }));
    return { success: true };
  });
  const response = await http(token, 'POST', `${SANDBOX}/chats`, TURN, {
    ...factoryHeaders,
    'idempotency-key': 'initial-chat',
  });
  expect(response.status).toBe(401);
  expect(fail).toHaveBeenCalledOnce();
  expect(mocks.createChat).not.toHaveBeenCalled();
});

it('rejects Factory BYOC chat admission but still accepts its stop request', async () => {
  liveGrant();
  const { control, handle } = installWorkspace();
  const spec = handle.runtime?.workspace?.spec;
  if (!spec) throw new Error('Missing workspace fixture');
  spec.factoryGrantId = grantId;
  spec.providerBinding = {
    kind: 'aws-ec2',
    source: { kind: 'byoc', userId: USER, credentialId: crypto.randomUUID() },
  };
  const token = await workflow();
  mocks.claim.mockResolvedValue({ kind: 'fresh', fail: vi.fn() });
  const chat = await http(token, 'POST', `${SANDBOX}/chats`, TURN, {
    ...factoryHeaders,
    'idempotency-key': 'initial-chat',
  });
  expect(chat.status).toBe(403);
  expect(await chat.json()).toMatchObject({ error: { code: 'compute_not_entitled' } });
  expect(mocks.createChat).not.toHaveBeenCalled();
  const stop = await http(token, 'POST', `${SANDBOX}/stop`, undefined, {
    ...factoryHeaders,
    'idempotency-key': 'cleanup',
  });
  expect(stop.status).toBe(200);
  expect(control.stopFactoryWorkspace).toHaveBeenCalledOnce();
});

it('does not turn an expired, revoked or unavailable Factory grant into stop evidence', async () => {
  const verify = liveGrant();
  const { control } = installWorkspace();
  control.stopFactoryWorkspace.mockResolvedValueOnce('pending').mockResolvedValueOnce('confirmed');
  const stop = (bearer: string) =>
    http(bearer, 'POST', `${SANDBOX}/stop`, undefined, {
      ...factoryHeaders,
      'idempotency-key': 'original-stop',
    });
  const token = await workflow();
  const pending = await stop(token);
  expect(pending.status).toBe(202);
  expect(pending.headers.get('retry-after')).toBe('2');
  const { operationId } = await pending.json<{ operationId: string }>();
  const past = Math.floor(Date.now() / 1000) - 60;
  const expired = await stop(await workflow({ iat: past - 300, exp: past }));
  expect(expired.status).toBe(401);
  const renewed = await stop(await workflow({ exp: Math.floor(Date.now() / 1000) + 240 }));
  expect(renewed.status).toBe(200);
  expect(await renewed.json()).toEqual({ operationId, status: 'stopped' });
  expect(control.stopFactoryWorkspace.mock.calls[0]).toEqual(
    control.stopFactoryWorkspace.mock.calls[1]
  );

  verify.mockResolvedValueOnce(new Response(null, { status: 403 }));
  const revoked = await stop(token);
  expect(revoked.status).toBe(403);
  expect(await revoked.json()).toMatchObject({ error: { code: 'organization_not_admitted' } });
  verify.mockResolvedValueOnce(new Response(null, { status: 503 }));
  const unavailable = await stop(token);
  expect(unavailable.status).toBe(503);
  expect(await unavailable.json()).not.toHaveProperty('status', 'stopped');
  expect(control.stopFactoryWorkspace).toHaveBeenCalledTimes(2);
  expect(mocks.createSandbox).not.toHaveBeenCalled();
});

it('refuses a Factory sandbox create replay after deletion starts, before reading the receipt', async () => {
  liveGrant();
  installWorkspace();
  const token = await workflow();
  const readReceipt = vi.fn(() => ({
    kind: 'replay',
    status: 201,
    body: { id: SANDBOX_ID },
    resourceId: SANDBOX_ID,
  }));
  mocks.claim.mockImplementation(async (_env: Env, request: IdempotencyRequest) => {
    await request.beforeReplay?.(SANDBOX_ID);
    return readReceipt();
  });
  const replay = () =>
    http(
      token,
      'POST',
      '/v1/sandboxes',
      { repositories: [approvedRepository] },
      {
        ...factoryHeaders,
        'idempotency-key': 'sandbox',
      }
    );

  mocks.requireSandbox.mockRejectedValueOnce(
    conflict('workspace_deleting', 'The sandbox is being deleted')
  );
  const deleted = await replay();
  expect(deleted.status).toBe(404);
  await expect(deleted.json()).resolves.toMatchObject({
    error: { code: 'not_found', message: 'No such sandbox', retryable: false },
  });

  mocks.requireSandbox.mockRejectedValueOnce(
    unavailable('workspace_unavailable', 'The workspace is unavailable', 2)
  );
  expect((await replay()).status).toBe(503);
  expect(readReceipt).not.toHaveBeenCalled();
  expect(mocks.createSandbox).not.toHaveBeenCalled();
});

it('returns retryable 503 on Factory chat operations when the Session metadata read fails', async () => {
  liveGrant();
  installWorkspace();
  const token = await workflow();
  const getMetadata = vi.fn().mockRejectedValue(new Error('Session DO reset'));
  Object.assign(changesSession, { getMetadata });
  mocks.loadChat.mockResolvedValue({
    orgId: ORG_ID,
    sessionId: 'ses_1',
    cloudAgentSessionId: CHAT_SESSION,
    worktreeId: WORKTREE,
  });
  getFactoryChatClaim.mockResolvedValue({
    grantId,
    sessionId: CHAT_SESSION,
    kiloSessionId: 'ses_1',
  });
  const { requireChat } = await vi.importActual<typeof ChatsModule>('../../src/v1/chats.js');
  mocks.requireChat.mockImplementation(requireChat);
  const chatPath = `/v1/chats/${CHAT_SESSION}`;
  for (const [method, path] of [
    ['GET', chatPath],
    ['GET', `${chatPath}/events`],
    ['POST', `${chatPath}/stop`],
  ]) {
    const response = await http(token, method, path, undefined, factoryHeaders);
    expect(response.status).toBe(503);
    expect(response.headers.get('retry-after')).toBe('1');
    await expect(response.json()).resolves.toMatchObject({
      error: { code: 'chat_unavailable', retryable: true },
    });
  }
  expect(getMetadata).toHaveBeenCalledTimes(3);
  expect(mocks.stop).not.toHaveBeenCalled();

  getMetadata.mockResolvedValueOnce(null);
  expect((await http(token, 'GET', chatPath, undefined, factoryHeaders)).status).toBe(404);
});

it.each([
  { name: 'absent', body: undefined, error: null },
  { name: 'explicitly empty', body: '', error: null },
  { name: 'whitespace-only', body: ' \t\r\n ', error: null },
  { name: 'an empty JSON object', body: {}, error: null },
  { name: 'a nonempty JSON object', body: { unexpected: true }, error: 'invalid_request' },
  { name: 'JSON null', body: 'null', error: 'invalid_request' },
  { name: 'a JSON array', body: [], error: 'invalid_request' },
  { name: 'malformed JSON', body: '{', error: 'invalid_json' },
  { name: 'oversized whitespace', body: ' '.repeat(64 * 1024 + 1), error: 'payload_too_large' },
])('validates a body that is $name on Factory stop and delete routes', async ({ body, error }) => {
  liveGrant();
  const { control } = installWorkspace();
  const stopFactoryMessages = vi
    .fn<ChatsModule.ChatHandle['stub']['stopFactoryMessages']>()
    .mockResolvedValue({ type: 'stopped', dropped: 0, interrupted: false });
  mocks.requireChat.mockResolvedValue({ stub: { stopFactoryMessages } });
  const token = await workflow();
  const headers = {
    ...factoryHeaders,
    'idempotency-key': 'cleanup',
    'content-type': 'application/json',
  };

  const sandboxStop = await http(token, 'POST', `${SANDBOX}/stop`, body, headers);
  const sandboxDelete = await http(token, 'DELETE', SANDBOX, body, headers);
  const chatStop = await http(token, 'POST', `${CHAT}/stop`, body, headers);
  const responses = [sandboxStop, sandboxDelete, chatStop];
  const mutations = [control.stopFactoryWorkspace, mocks.deleteSandbox, stopFactoryMessages];

  if (error === null) {
    expect(responses.map(response => response.status)).toEqual([200, 202, 200]);
    for (const mutate of mutations) expect(mutate).toHaveBeenCalledOnce();
  } else {
    const status = error === 'payload_too_large' ? 413 : 400;
    for (const response of responses) {
      expect(response.status).toBe(status);
      await expect(response.json()).resolves.toMatchObject({ error: { code: error } });
    }
    for (const mutate of mutations) expect(mutate).not.toHaveBeenCalled();
  }
});

it('routes renewed Factory tokens through exact chat claims and the questions-only API', async () => {
  const verifier = liveGrant();
  const { handle } = installWorkspace();
  const token = await workflow();
  const fresh = await workflow({ exp: Math.floor(Date.now() / 1000) + 240 });
  const worktreeId = handle.row.worktreeId;
  const getMetadata = vi.fn().mockResolvedValue({
    metadataSchemaVersion: 2,
    auth: { factoryGrantId: grantId, kiloSessionId: 'ses_1' },
    identity: {
      userId: USER,
      orgId: ORG_ID,
      sessionId: CHAT_SESSION,
      createdOnPlatform: 'sandbox-v1',
    },
    workspace: {
      worktreeId,
      sandboxId: handle.sandboxId,
      workspacePath: `/workspace/${worktreeId}`,
      sandboxProvider: 'cloudflare-containers',
    },
    repository: { type: 'github', repo: factory.repository },
    lifecycle: { version: 1, timestamp: 1 },
  });
  const claimFactoryMessage = vi
    .fn()
    .mockResolvedValueOnce({ type: 'message', messageId: 'msg_followup', admitted: false })
    .mockResolvedValue({ type: 'message', messageId: 'msg_followup', admitted: true });
  const answerFactoryQuestion = vi
    .fn()
    .mockResolvedValueOnce('accepted')
    .mockResolvedValue('settled');
  const getFactoryQuestions = vi.fn().mockResolvedValue([{ id: 'q1', sessionID: 'ses_1' }]);
  Object.assign(changesSession, {
    getMetadata,
    claimFactoryMessage,
    answerFactoryQuestion,
    getFactoryQuestions,
  });
  mocks.loadChat.mockResolvedValue({
    orgId: ORG_ID,
    sessionId: 'ses_1',
    cloudAgentSessionId: CHAT_SESSION,
    worktreeId,
  });
  getFactoryChatClaim.mockResolvedValue({
    grantId,
    sessionId: CHAT_SESSION,
    kiloSessionId: 'ses_1',
  });
  const { requireChat } = await vi.importActual<typeof ChatsModule>('../../src/v1/chats.js');
  mocks.requireChat.mockImplementation(requireChat);
  const chatPath = `/v1/chats/${CHAT_SESSION}`;
  const requestBody = { answers: [['continue']] };
  const replyPath = `${chatPath}/interactions/q1/reply`;
  const rejectPath = `${chatPath}/interactions/q1/reject`;
  const key = (name: string) => ({ ...factoryHeaders, 'idempotency-key': name });

  expect((await http(token, 'POST', replyPath, requestBody, factoryHeaders)).status).toBe(400);
  expect((await http(token, 'POST', rejectPath, {}, factoryHeaders)).status).toBe(400);
  expect((await http(token, 'POST', `${chatPath}/messages`, TURN, factoryHeaders)).status).toBe(
    400
  );
  await expect(
    (await http(token, 'GET', `${chatPath}/interactions`, undefined, factoryHeaders)).json()
  ).resolves.toEqual({
    items: [
      { id: 'q1', kind: 'question', createdAt: null, payload: { id: 'q1', sessionID: 'ses_1' } },
    ],
  });
  expect(getFactoryQuestions).toHaveBeenCalledWith(grantId);
  const reply = await http(token, 'POST', replyPath, requestBody, key('reply'));
  expect(reply.status).toBe(202);
  await expect(reply.json()).resolves.toEqual({ interactionId: 'q1', status: 'accepted' });
  const recovered = await http(fresh, 'POST', replyPath, requestBody, key('reply'));
  expect(recovered.status).toBe(200);
  await expect(recovered.json()).resolves.toEqual({
    interactionId: 'q1',
    status: 'settled',
    replied: true,
  });
  expect(answerFactoryQuestion.mock.calls[0]).toEqual(answerFactoryQuestion.mock.calls[1]);
  expect(mocks.reply).not.toHaveBeenCalled();
  expect(mocks.reject).not.toHaveBeenCalled();

  mocks.sendMessage.mockResolvedValueOnce({ messageId: 'msg_followup', delivery: 'sent' });
  const sent = await http(token, 'POST', `${chatPath}/messages`, TURN, key('followup'));
  expect(sent.status).toBe(200);
  await expect(sent.json()).resolves.toEqual({ messageId: 'msg_followup', delivery: 'queued' });
  const replay = await http(fresh, 'POST', `${chatPath}/messages`, TURN, key('followup'));
  expect(replay.headers.get('idempotent-replayed')).toBe('true');
  await expect(replay.json()).resolves.toEqual({ messageId: 'msg_followup', delivery: 'queued' });
  expect(mocks.sendMessage).toHaveBeenCalledOnce();
  expect(mocks.balance).toHaveBeenCalledExactlyOnceWith(expect.any(String), ORG_ID, env);

  expect(
    (
      await http(fresh, 'POST', replyPath, requestBody, {
        ...key('reply'),
        'x-kilocode-organizationid': crypto.randomUUID(),
      })
    ).status
  ).toBe(403);
  getFactoryChatClaim.mockResolvedValueOnce({
    grantId,
    sessionId: 'another-chat',
    kiloSessionId: 'ses_1',
  });
  expect((await http(fresh, 'POST', replyPath, requestBody, key('reply'))).status).toBe(404);
  verifier.mockResolvedValueOnce(new Response(null, { status: 503 }));
  expect((await http(fresh, 'POST', replyPath, requestBody, key('reply'))).status).toBe(503);
  verifier.mockResolvedValueOnce(new Response(null, { status: 403 }));
  expect((await http(fresh, 'POST', replyPath, requestBody, key('reply'))).status).toBe(403);
  expect(answerFactoryQuestion).toHaveBeenCalledTimes(2);

  mocks.billing.mockResolvedValue('shadow');
  clearBillingPolicyCache();
  const notEntitled = await http(fresh, 'POST', replyPath, requestBody, key('new-answer'));
  expect(notEntitled.status).toBe(403);
  await expect(notEntitled.json()).resolves.toMatchObject({
    error: { code: 'byoc_or_paid_compute_required' },
  });
  expect(answerFactoryQuestion).toHaveBeenCalledTimes(2);
  for (const body of [undefined, '', ' \t\r\n ']) {
    const missingObject = await http(fresh, 'POST', rejectPath, body, key('reject'));
    expect(missingObject.status).toBe(400);
    await expect(missingObject.json()).resolves.toMatchObject({
      error: { code: 'invalid_request' },
    });
  }
  const rejected = await http(fresh, 'POST', rejectPath, {}, key('reject'));
  expect(rejected.status).toBe(200);
  await expect(rejected.json()).resolves.toMatchObject({ rejected: true });
  expect(answerFactoryQuestion).toHaveBeenCalledTimes(3);
});

function http(
  token: string,
  method: string,
  path: string,
  body?: object | string,
  extraHeaders?: HeadersInit,
  requestEnv = env
) {
  const headers = request(token).headers;
  new Headers(extraHeaders).forEach((value, name) => headers.set(name, value));
  if (body && typeof body === 'object') headers.set('content-type', 'application/json');
  return app.request(
    `https://example.test${path}`,
    {
      method,
      headers,
      ...(body === undefined
        ? {}
        : { body: typeof body === 'string' ? body : JSON.stringify(body) }),
    },
    requestEnv,
    ctx
  );
}

function installWorkspace() {
  mocks.listWorkspaceChats.mockResolvedValue([
    { sessionId: 'ses_1', cloudAgentSessionId: CHAT_SESSION },
  ]);
  changesSession = {} as ChangesSessionStub;
  const getSavedWorktreeChanges: ReturnType<typeof vi.fn> = vi.fn(async () => ({
    snapshot: { revision: 7, files: [{ path: 'note.txt', revision: 7 }], truncated: false },
  }));
  const getSavedWorktreeFile: ReturnType<typeof vi.fn> = vi.fn(async () => ({
    status: 'available',
    file: {
      revision: 7,
      content: { status: 'available', source: 'current', text: 'fixture file contents' },
      diff: { status: 'available', patch: 'fixture patch' },
    },
    capturedAt: '2026-01-01T00:00:00.000Z',
    comparison: { status: 'available' },
  }));
  const control = {
    getSavedWorktreeChanges,
    getSavedWorktreeFile,
    startWorkspaceProcess: vi.fn(async ({ processId }: { processId: string }) => ({
      ok: true,
      processId,
    })),
    readWorkspaceProcessOutput: vi.fn().mockResolvedValue({ ok: true, chunks: [], process: null }),
    getWorkspaceProcess: vi.fn(),
    getWorkspaceProcesses: vi.fn(),
    getV1WorkspaceSummary: vi.fn(),
    wakeWorkspaceSandbox: vi.fn().mockResolvedValue({
      preparing: false,
      error: { code: 'quota_exceeded', message: 'Quota exceeded', retryable: false },
    }),
    stopWorkspaceSandbox: vi.fn().mockResolvedValue({ stopRequested: true }),
    stopFactoryWorkspace: vi
      .fn<SandboxHandle['control']['stopFactoryWorkspace']>()
      .mockResolvedValue('confirmed'),
    stopIsolatedRepositoryWorkspace: vi
      .fn<SandboxHandle['control']['stopIsolatedRepositoryWorkspace']>()
      .mockResolvedValue('confirmed'),
    listWorkspaceFiles: vi
      .fn()
      .mockResolvedValue({ ok: true, value: { items: [], nextCursor: null } }),
    readWorkspaceFile: vi.fn().mockResolvedValue({ ok: true, value: new Uint8Array([42]) }),
    writeWorkspaceFile: vi.fn().mockResolvedValue({ ok: true, value: { size: 4 } }),
    removeWorkspacePath: vi.fn().mockResolvedValue({ ok: true }),
    signalWorkspaceProcess: vi.fn().mockResolvedValue({ ok: true }),
    createWorkspaceTerminal: vi.fn().mockResolvedValue({ ok: true, result: {} }),
    closeWorkspaceTerminal: vi.fn().mockResolvedValue({ ok: true, result: {} }),
    execWorkspaceCommand: vi.fn(async (input: { processId: string }) => ({
      ok: true,
      processId: input.processId,
      exitCode: 0,
      signal: null,
      stdout: 'ok',
      stderr: '',
      timedOut: false,
      truncated: false,
      outputGaps: [],
    })),
  };
  const handle = {
    row: {
      worktreeId: WORKTREE,
      userId: USER,
      orgId: null,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    },
    status: 'running',
    sandboxId: 'ses-0123456789abcdef',
    control,
    runtime: {
      status: 'active',
      workspace: {
        workspaceId: WORKTREE,
        contract: 'sandbox_v1',
        desiredState: 'ready',
        spec: {
          owner: { userId: USER, orgId: null },
          providerBinding: BINDING,
          allocation: 'cloudflare-containers-standard-3',
        },
      },
    },
  } as unknown as SandboxHandle;
  control.getV1WorkspaceSummary.mockResolvedValue(handle.runtime);
  mocks.requireSandbox.mockResolvedValue(handle);
  mocks.findWorkspaceDeletion.mockResolvedValue({
    deletionStartedAt: null,
    deletionCompletedAt: null,
  });
  const chat = { worktreeId: WORKTREE, cloudAgentSessionId: 'chat-1', sessionId: 'session-1' };
  mocks.requireChat.mockResolvedValue(chat);
  mocks.loadChat.mockResolvedValue(chat);
  mocks.purgeChat.mockResolvedValue({ cleanup: 'complete' });
  return { control, handle };
}

it('uses one real sandbox use PAT for HTTP create, files, exec, chat and delete', async () => {
  const { token } = await personalAccessToken();
  const { control } = installWorkspace();
  mocks.createSandbox.mockResolvedValue({ id: SANDBOX.split('/').at(-1) });
  mocks.createChat.mockResolvedValue({
    chat: { id: 'chat-1' },
    initialTurn: { messageId: 'message-1' },
  });
  mocks.deleteSandbox.mockImplementation(async () => {
    mocks.requireSandbox.mockRejectedValue(notFound('No such sandbox'));
  });
  expect((await http(token, 'POST', '/v1/sandboxes', { provider: 'kilo-managed' })).status).toBe(
    201
  );
  expect((await http(token, 'GET', `${SANDBOX}/files/list`)).status).toBe(200);
  expect(control.listWorkspaceFiles).toHaveBeenCalledWith('/', undefined, undefined);
  expect((await http(token, 'PUT', `${SANDBOX}/files?path=note.txt`, 'test')).status).toBe(200);
  control.writeWorkspaceFile.mockResolvedValueOnce({
    ok: false,
    error: { code: 'not_found', message: 'The parent directory does not exist' },
  });
  expect((await http(token, 'PUT', `${SANDBOX}/files?path=missing/note.txt`, 'test')).status).toBe(
    404
  );
  const exec = await http(token, 'POST', `${SANDBOX}/exec`, COMMAND);
  expect(exec.status).toBe(200);
  expect(await exec.json()).toMatchObject({ stdout: 'ok', exitCode: 0 });
  expect((await http(token, 'POST', `${SANDBOX}/chats`, TURN)).status).toBe(201);
  expect((await http(token, 'DELETE', SANDBOX)).status).toBe(202);
  expect((await http(token, 'GET', SANDBOX)).status).toBe(404);
});

it('refuses terminal create and delete on an older wrapper with 409 terminal_unsupported', async () => {
  const { token } = await personalAccessToken();
  const { control } = installWorkspace();
  const unsupported = {
    ok: false,
    error: {
      code: 'terminal_unsupported',
      message: 'This sandbox runs an older runtime without terminals.',
      retryable: false,
    },
  };
  control.createWorkspaceTerminal.mockResolvedValue(unsupported);
  control.closeWorkspaceTerminal.mockResolvedValue(unsupported);
  const terminalId = '00000000-0000-4000-8000-000000000001';

  const create = await http(token, 'POST', `${SANDBOX}/terminals`, { cols: 80, rows: 24 });
  expect(create.status).toBe(409);
  expect(await create.json()).toMatchObject({ error: { code: 'terminal_unsupported' } });

  const remove = await http(token, 'DELETE', `${SANDBOX}/terminals/${terminalId}`);
  expect(remove.status).toBe(409);
  expect(await remove.json()).toMatchObject({ error: { code: 'terminal_unsupported' } });
  expect(control.closeWorkspaceTerminal).toHaveBeenCalledWith(terminalId);
});

it('answers terminal delete on a stopped sandbox with not_found', async () => {
  const { token } = await personalAccessToken();
  const { handle } = installWorkspace();
  mocks.requireSandbox.mockResolvedValue({
    ...handle,
    status: 'stopped',
  } as unknown as SandboxHandle);
  const terminalId = '00000000-0000-4000-8000-000000000001';
  const remove = await http(token, 'DELETE', `${SANDBOX}/terminals/${terminalId}`);
  expect(remove.status).toBe(404);
  expect(await remove.json()).toMatchObject({ error: { code: 'not_found' } });
});

it('replays a settled chat turn without re-running the balance or compute gates', async () => {
  const { token } = await personalAccessToken();
  installWorkspace();
  mocks.claim.mockResolvedValueOnce({
    kind: 'replay',
    status: 200,
    body: { messageId: 'message-1', delivery: 'queued' },
    resourceId: 'message-1',
  });
  mocks.getTurn.mockResolvedValue({ messageId: 'message-1', status: 'completed' });
  mocks.balance.mockResolvedValue({ success: false, status: 402 });
  mocks.billing.mockResolvedValue('shadow');
  clearBillingPolicyCache();

  const response = await http(token, 'POST', `${CHAT}/messages`, TURN, {
    'idempotency-key': 'replay-1',
  });

  expect(response.status).toBe(200);
  expect(response.headers.get('idempotent-replayed')).toBe('true');
  expect(mocks.balance).not.toHaveBeenCalled();
  expect(mocks.sendMessage).not.toHaveBeenCalled();
});

it('matches the HTTP request and response contract in OpenAPI', async () => {
  const { token } = await personalAccessToken({ org: ORG_ID, ssoOrg: 'workos-own' });
  const { control } = installWorkspace();
  const doc = (await (await http(token, 'GET', '/v1/openapi.json')).json()) as {
    paths: Record<
      string,
      Record<
        string,
        {
          responses: Record<
            string,
            { content?: Record<string, unknown>; headers?: Record<string, unknown> }
          >;
          parameters?: { name: string; in: string; required?: boolean; description?: string }[];
          requestBody?: { content: Record<string, { schema: unknown }> };
        }
      >
    >;
  };
  const base = '/v1/sandboxes/{id}';
  const create = doc.paths['/v1/sandboxes'].post;
  const patch = doc.paths[base].patch;
  const removeChat = doc.paths['/v1/chats/{id}'].delete;
  const listChats = doc.paths['/v1/chats'].get;
  expect(listChats.parameters?.some(parameter => parameter.name === 'cursor')).toBe(false);
  expect(create.requestBody?.content['application/json'].schema).toMatchObject({
    additionalProperties: false,
    properties: {
      repositories: {
        items: { properties: { platform: { enum: ['github', 'gitlab'] } } },
      },
      environmentId: { type: 'string', format: 'uuid' },
      profileId: { type: 'string', format: 'uuid' },
    },
  });
  expect(patch.requestBody?.content['application/json'].schema).toMatchObject({
    additionalProperties: false,
    required: ['label'],
  });
  const patchSchema = patch.requestBody?.content['application/json'].schema as
    | { properties?: object }
    | undefined;
  expect(Object.keys(patchSchema?.properties ?? {})).toEqual(['label']);
  const organizationHeader = 'X-Kilocode-OrganizationId';
  const idempotencyHeader = 'Idempotency-Key';
  for (const operation of [create, patch, removeChat]) {
    expect(operation.parameters).toContainEqual(
      expect.objectContaining({ name: organizationHeader, in: 'header', required: false })
    );
  }
  expect(removeChat.parameters).toContainEqual(
    expect.objectContaining({
      name: idempotencyHeader,
      in: 'header',
      required: false,
      description: expect.stringMatching(/recommended/i),
    })
  );
  const organization = { [organizationHeader]: ORG_ID };
  mocks.createSandbox.mockResolvedValue({ id: SANDBOX_ID });
  for (const platform of ['github', 'gitlab']) {
    const repository = { platform, fullName: 'o/r' };
    const response = await http(
      token,
      'POST',
      '/v1/sandboxes',
      { repositories: [repository] },
      organization
    );
    expect(response.status).toBe(201);
    expect(mocks.createSandbox).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.objectContaining({ principal: { userId: USER, orgId: ORG_ID } }),
      expect.objectContaining({ repositories: [repository] })
    );
  }
  mocks.patchSandbox.mockResolvedValue({ id: SANDBOX_ID });
  expect((await http(token, 'PATCH', SANDBOX, { label: null }, organization)).status).toBe(200);
  expect(mocks.patchSandbox).toHaveBeenCalledWith(
    expect.anything(),
    expect.objectContaining({ principal: { userId: USER, orgId: ORG_ID } }),
    expect.anything(),
    null
  );
  for (const body of [
    {},
    { idleTimeoutSeconds: 60 },
    { egressMode: 'allowlist' },
    { egressAllowlist: [] },
  ]) {
    expect((await http(token, 'PATCH', SANDBOX, body)).status).toBe(400);
  }
  expect(
    (await http(token, 'PATCH', SANDBOX, { label: null }, { [organizationHeader]: 'invalid' }))
      .status
  ).toBe(400);
  const deletionId = crypto.randomUUID();
  mocks.claim.mockResolvedValue({ kind: 'claimed', resourceId: deletionId, complete: vi.fn() });
  const deleteKey = 'delete-chat-fixture';
  expect(
    (
      await http(token, 'DELETE', CHAT, undefined, {
        ...organization,
        [idempotencyHeader]: deleteKey,
      })
    ).status
  ).toBe(200);
  expect(mocks.claim).toHaveBeenCalledWith(
    expect.anything(),
    expect.objectContaining({ orgId: ORG_ID, key: deleteKey, operation: 'chats.delete' })
  );
  expect((await http(token, 'DELETE', CHAT, undefined, { [idempotencyHeader]: '' })).status).toBe(
    400
  );
  const processId = crypto.randomUUID();
  const missingProcessId = crypto.randomUUID();
  const signal = `${SANDBOX}/processes/${processId}/signal`;
  const processRecord = {
    pid: processId,
    status: 'exited',
    exitCode: 0,
    signal: null,
    startedAt: 1000,
    endedAt: 2000,
  };
  control.startWorkspaceProcess.mockResolvedValue({ ok: true, processId });
  control.getWorkspaceProcess.mockImplementation(async (pid: string) =>
    pid === processId ? processRecord : null
  );
  control.getWorkspaceProcesses.mockResolvedValue([processRecord]);
  control.signalWorkspaceProcess
    .mockResolvedValueOnce({
      ok: false,
      error: { code: 'not_ready', retryable: true, message: 'Not ready' },
    })
    .mockResolvedValueOnce({
      ok: false,
      deferred: { operationId: crypto.randomUUID(), generation: crypto.randomUUID() },
    });
  mocks.sendMessage.mockResolvedValue({ messageId: 'message-1', delivery: 'queued' });
  for (const [method, path, template, requestBody, status, media, headers] of [
    [
      'GET',
      `${SANDBOX}/files?path=file.txt`,
      `${base}/files`,
      undefined,
      200,
      'application/octet-stream',
    ],
    [
      'PUT',
      `${SANDBOX}/files?path=file.txt&fileMode=append`,
      `${base}/files`,
      'test',
      200,
      'application/json',
    ],
    ['DELETE', `${SANDBOX}/files?path=file.txt`, `${base}/files`, undefined, 204, null],
    ['POST', `${SANDBOX}/exec`, `${base}/exec`, COMMAND, 200, 'application/json'],
    [
      'POST',
      `${SANDBOX}/exec`,
      `${base}/exec`,
      COMMAND,
      200,
      'application/x-ndjson',
      { accept: 'application/x-ndjson' },
    ],
    ['POST', `${CHAT}/messages`, '/v1/chats/{id}/messages', TURN, 200, 'application/json'],
    [
      'GET',
      `${SANDBOX}/processes/${processId}`,
      `${base}/processes/{pid}`,
      undefined,
      200,
      'application/json',
    ],
    [
      'GET',
      `${SANDBOX}/processes/${missingProcessId}`,
      `${base}/processes/{pid}`,
      undefined,
      404,
      'application/json',
    ],
    ['POST', signal, `${base}/processes/{pid}/signal`, { signal: 'TERM' }, 409, 'application/json'],
    ['POST', signal, `${base}/processes/{pid}/signal`, { signal: 'TERM' }, 202, 'application/json'],
    ['POST', signal, `${base}/processes/{pid}/signal`, { signal: 'TERM' }, 200, 'application/json'],
    ['POST', `${SANDBOX}/start`, `${base}/start`, undefined, 202, 'application/json'],
    ['POST', `${SANDBOX}/stop`, `${base}/stop`, undefined, 202, 'application/json'],
    ['DELETE', SANDBOX, base, undefined, 202, 'application/json'],
  ] as const) {
    const response = await http(token, method, path, requestBody, headers);
    expect(response.status, `${method} ${template}`).toBe(status);
    expect(response.headers.get('content-type'), template).toBe(media);
    const responses = doc.paths[template][method.toLowerCase()].responses;
    const description = responses[String(response.status)] ?? responses.default;
    expect(description, template).toBeDefined();
    if (media !== null) expect(description.content).toHaveProperty([media]);
    else expect(description.content).toBeUndefined();
    if (status === 202) {
      for (const header of ['Location', 'Retry-After']) {
        expect(description.headers).toHaveProperty([header]);
        expect(response.headers.has(header)).toBe(true);
      }
    }
    await response.arrayBuffer();
  }
  expect(doc.paths[`${base}/files`].put.requestBody?.content).toHaveProperty([
    'application/octet-stream',
  ]);
  for (const method of ['get', 'put', 'delete']) {
    expect(doc.paths[`${base}/files`][method].parameters).toContainEqual(
      expect.objectContaining({ name: 'path', required: true })
    );
  }
  expect(control.writeWorkspaceFile).toHaveBeenCalledWith(
    'file.txt',
    expect.any(Uint8Array),
    undefined,
    'append'
  );
  expect(control.readWorkspaceFile).toHaveBeenCalledTimes(1);
});

it('checks live compute and balance before use, and permits cleanup after a block', async () => {
  const { token } = await personalAccessToken();
  const { control } = installWorkspace();
  mocks.balance.mockResolvedValueOnce({ success: false, status: 402 });
  expect((await http(token, 'POST', `${SANDBOX}/chats`, TURN)).status).toBe(402);
  expect(mocks.createChat).not.toHaveBeenCalled();

  mocks.billing.mockResolvedValue('shadow');
  clearBillingPolicyCache();
  for (const [path, body] of [
    [`${SANDBOX}/start`, {}],
    [`${SANDBOX}/exec`, COMMAND],
    [`${CHAT}/messages`, TURN],
    [`${CHAT}/interactions/request-1/reply`, { answers: [['yes']] }],
  ] as const) {
    const response = await http(token, 'POST', path, body);
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({
      error: { code: 'byoc_or_paid_compute_required' },
    });
  }
  expect(mocks.sendMessage).not.toHaveBeenCalled();
  expect(mocks.reply).not.toHaveBeenCalled();
  expect(control.wakeWorkspaceSandbox).not.toHaveBeenCalled();
  expect(control.execWorkspaceCommand).not.toHaveBeenCalled();
  mocks.pepper.mockResolvedValue({ pepper: 'fixture-pepper', blocked: true });
  clearAccountRevalidationCache();
  mocks.interrupt.mockResolvedValue({ interrupted: true });
  mocks.stop.mockResolvedValue({ interrupted: true });
  for (const [method, path, body, status] of [
    ['POST', `${SANDBOX}/stop`, {}, 202],
    ['POST', `${CHAT}/interrupt`, {}, 200],
    ['POST', `${CHAT}/stop`, {}, 200],
    ['POST', `${CHAT}/interactions/request-1/reject`, {}, 200],
    ['DELETE', CHAT, undefined, 200],
    ['DELETE', SANDBOX, undefined, 202],
  ] as const) {
    expect((await http(token, method, path, body)).status).toBe(status);
  }
  expect(control.stopWorkspaceSandbox).toHaveBeenCalledOnce();
  expect(mocks.purgeChat).toHaveBeenCalledOnce();
});

it('does not stop a sandbox with a PAT while its summary is unavailable', async () => {
  const { token } = await personalAccessToken();
  const { handle, control } = installWorkspace();
  const workspace = handle.runtime?.workspace;
  if (!workspace) throw new Error('Expected a workspace fixture');
  workspace.spec.repositoryPolicy = 'isolated-read-only';
  const headers = { 'idempotency-key': 'original-stop' };
  mocks.requireSandbox.mockResolvedValue({ ...handle, runtime: null, summaryUnavailable: true });

  for (const requestHeaders of [undefined, headers]) {
    const response = await http(token, 'POST', `${SANDBOX}/stop`, undefined, requestHeaders);
    expect(response.status).toBe(503);
    expect(response.headers.get('retry-after')).toBe('2');
    expect(await response.json()).toMatchObject({
      error: { code: 'sandbox_summary_unavailable', retryable: true },
    });
  }
  expect(control.stopWorkspaceSandbox).not.toHaveBeenCalled();
  expect(control.stopIsolatedRepositoryWorkspace).not.toHaveBeenCalled();

  mocks.requireSandbox.mockResolvedValue(handle);
  const retry = await http(token, 'POST', `${SANDBOX}/stop`, undefined, headers);
  expect(retry.status).toBe(200);
  expect(control.stopIsolatedRepositoryWorkspace).toHaveBeenCalledExactlyOnceWith(
    expect.stringMatching(/^[a-f0-9]{64}$/)
  );
  expect(control.stopWorkspaceSandbox).not.toHaveBeenCalled();
});

it('answers a live interaction without a balance check', async () => {
  const { token } = await personalAccessToken();
  installWorkspace();
  mocks.reply.mockResolvedValue(undefined);
  const balanceChecks = mocks.balance.mock.calls.length;
  const res = await http(token, 'POST', `${CHAT}/interactions/request-1/reply`, {
    answers: [['yes']],
  });
  expect(res.status).toBe(200);
  expect(mocks.balance.mock.calls.length).toBe(balanceChecks);
  expect(mocks.reply).toHaveBeenCalledOnce();
});

it('answers a shared service refusal with its status and hides an internal message', async () => {
  const { token } = await personalAccessToken();
  mocks.requireSandbox.mockRejectedValueOnce(
    new TRPCError({ code: 'TOO_MANY_REQUESTS', message: 'Too many queued messages' })
  );
  const limited = await http(token, 'GET', SANDBOX);
  expect(limited.status).toBe(429);
  expect(limited.headers.get('retry-after')).toBe('2');
  expect(await limited.json()).toMatchObject({
    error: { kind: 'RateLimited', retryable: true, message: 'Too many queued messages' },
  });

  mocks.requireSandbox.mockRejectedValueOnce(
    new TRPCError({ code: 'INTERNAL_SERVER_ERROR', message: 'pg pool worktree_secret exploded' })
  );
  const internal = await http(token, 'GET', SANDBOX);
  expect(internal.status).toBe(500);
  expect(await internal.json()).toMatchObject({
    error: { code: 'internal_error', message: 'An internal error occurred' },
  });
});

it('refuses explicit start and implicit wake at the allocation quota', async () => {
  const { token } = await personalAccessToken();
  const { handle, control } = installWorkspace();
  handle.status = 'stopped';
  for (const [path, body] of [
    [`${SANDBOX}/start`, {}],
    [`${SANDBOX}/exec`, COMMAND],
  ] as const) {
    const res = await http(token, 'POST', path, body);
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ error: { code: 'quota_exceeded' } });
  }
  expect(control.wakeWorkspaceSandbox).toHaveBeenCalledTimes(2);
  expect(control.execWorkspaceCommand).not.toHaveBeenCalled();
});

it('rechecks the live grant before renewing physical compute even without a chat', async () => {
  const verify = liveGrant();
  const owner = { userId: USER, orgId: ORG_ID };
  const options = {
    env,
    owner,
    providerBinding: BINDING,
    allocation: 'cloudflare-containers-standard-3',
    factoryWorkspace: {
      factoryGrantId: grantId,
      mode: 'repository',
      owner,
      payer: { type: 'org', id: ORG_ID },
      environmentId: null,
      environment: null,
      profileId: null,
      repositories: [{ fullName: factory.repository }],
    } as WorkspaceSpecPayload,
  };
  await expect(admitWorkspaceCompute(options)).resolves.toMatchObject({ ok: true });
  await expect(
    admitWorkspaceCompute({
      ...options,
      factoryWorkspace: { ...options.factoryWorkspace, provider: 'aws-ec2' },
      allocation: 'aws-ec2-4g',
      providerBinding: {
        kind: 'aws-ec2',
        source: { kind: 'byoc', userId: USER, credentialId: crypto.randomUUID() },
      },
    })
  ).resolves.toEqual({ ok: false, reason: 'factory_managed_compute_required' });
  mocks.pepper.mockRejectedValueOnce(new Error('Account lookup offline'));
  verify.mockRejectedValueOnce(new Error('Offline'));
  await expect(admitWorkspaceCompute(options)).resolves.toEqual({
    ok: false,
    reason: 'authentication_unavailable',
    retryable: true,
    factoryVerifierUnavailable: true,
  });
  await expect(admitWorkspaceCompute(options)).resolves.toEqual({
    ok: false,
    reason: 'account_check_unavailable',
    retryable: true,
  });
  verify.mockResolvedValueOnce(new Response(null, { status: 403 }));
  await expect(admitWorkspaceCompute(options)).resolves.toEqual({
    ok: false,
    reason: 'workflow_not_authorized',
  });
  await expect(
    admitWorkspaceCompute({ ...options, env: { ...env, ENVIRONMENT: 'production' } })
  ).resolves.toEqual({ ok: false, reason: 'workflow_not_authorized' });
  expect(verify).toHaveBeenCalledTimes(5);
});

it('checks the Factory grant even when the billing generation cannot be read', async () => {
  const verify = liveGrant();
  const owner = { userId: USER, orgId: ORG_ID };
  const loadRecordedAdmission = vi.fn(async () => 'unavailable' as const);
  const options = {
    env,
    owner,
    providerBinding: BINDING,
    allocation: 'cloudflare-containers-standard-3',
    factoryWorkspace: {
      factoryGrantId: grantId,
      mode: 'repository',
      owner,
      payer: { type: 'org', id: ORG_ID },
      environmentId: null,
      environment: null,
      profileId: null,
      repositories: [{ fullName: factory.repository }],
    } as WorkspaceSpecPayload,
    loadRecordedAdmission,
  };
  verify.mockResolvedValueOnce(new Response(null, { status: 403 }));
  await expect(admitWorkspaceCompute(options)).resolves.toEqual({
    ok: false,
    reason: 'workflow_not_authorized',
  });
  expect(loadRecordedAdmission).not.toHaveBeenCalled();
  await expect(admitWorkspaceCompute(options)).resolves.toEqual({
    ok: false,
    reason: 'billing_generation_unavailable',
    retryable: true,
  });
  expect(loadRecordedAdmission).toHaveBeenCalledOnce();
});

it('denies an org workspace with a recorded admission after organization membership is revoked', async () => {
  mocks.membership.mockResolvedValue(false);
  await expect(
    admitWorkspaceCompute({
      env,
      owner: { userId: USER, orgId: ORG_ID },
      providerBinding: BINDING,
      allocation: 'cloudflare-containers-standard-3',
      recordedAdmission: { admitted: true, policy: 'charged', billingGeneration: 'gen-1' },
    })
  ).resolves.toEqual({ ok: false, reason: 'organization_access_revoked' });
  expect(mocks.membership).toHaveBeenCalledOnce();
  expect(mocks.membership.mock.calls[0]?.[1]).toEqual({
    kiloUserId: USER,
    organizationId: ORG_ID,
  });
});

it('rechecks a downgrade, preserves the managed allowlist, and treats billing failure as retryable', async () => {
  const options = {
    env,
    owner: { userId: USER, orgId: null },
    providerBinding: BINDING,
    allocation: 'cloudflare-containers-standard-3',
  };
  await expect(admitWorkspaceCompute(options)).resolves.toEqual({
    ok: true,
    freshAdmission: { policy: 'charged', admitted: true },
  });
  mocks.billing.mockResolvedValue('shadow');
  clearBillingPolicyCache();
  await expect(admitWorkspaceCompute(options)).resolves.toEqual({
    ok: false,
    reason: 'managed_compute_not_paid',
  });
  await expect(
    admitWorkspaceCompute({
      ...options,
      env: { ...env, SANDBOX_V1_MANAGED_COMPUTE_IDS: USER },
    })
  ).resolves.toEqual({
    ok: true,
    freshAdmission: { policy: 'shadow', admitted: true },
  });
  mocks.billing.mockRejectedValue(new Error('Billing unavailable'));
  clearBillingPolicyCache();
  await expect(admitWorkspaceCompute(options)).resolves.toEqual({
    ok: false,
    reason: 'billing_policy_unavailable',
    retryable: true,
  });
});

it('replays a buffered exec without running its command again', async () => {
  const { token } = await personalAccessToken();
  const { control } = installWorkspace();
  const completed = vi.fn();
  const headers = { 'idempotency-key': 'exec-once' };
  mocks.claim.mockResolvedValueOnce({
    kind: 'fresh',
    resourceId: 'process-1',
    complete: completed,
  });
  const initial = await http(token, 'POST', `${SANDBOX}/exec`, COMMAND, headers);
  expect(initial.status).toBe(200);
  const result = await initial.json();
  mocks.claim.mockResolvedValueOnce({
    kind: 'replay',
    status: 200,
    body: result,
    resourceId: 'process-1',
  });

  const replay = await http(token, 'POST', `${SANDBOX}/exec`, COMMAND, headers);
  expect(replay.status).toBe(200);
  expect(replay.headers.get('idempotent-replayed')).toBe('true');
  expect(await replay.json()).toEqual(result);
  expect(control.execWorkspaceCommand).toHaveBeenCalledOnce();
  expect(completed).toHaveBeenCalledWith({ status: 200, body: result, resourceId: 'process-1' });
});

it('refuses a streamed exec replay after the workspace loses its compute entitlement', async () => {
  const { token } = await personalAccessToken();
  const { control } = installWorkspace();
  mocks.billing.mockResolvedValue('shadow');
  clearBillingPolicyCache();
  mocks.claim.mockResolvedValueOnce({
    kind: 'replay',
    status: 200,
    body: null,
    resourceId: 'process-1',
  });
  const replay = await http(token, 'POST', `${SANDBOX}/exec`, COMMAND, {
    accept: 'application/x-ndjson',
    'idempotency-key': 'exec-once',
  });
  expect(replay.status).toBe(403);
  expect(await replay.json()).toMatchObject({ error: { code: 'byoc_or_paid_compute_required' } });
  expect(control.readWorkspaceProcessOutput).not.toHaveBeenCalled();
});

it('refuses deleted sandbox, chat or message data during HTTP replay', async () => {
  const { token } = await personalAccessToken();
  installWorkspace();
  const headers = { 'idempotency-key': 'replay' };
  for (const [path, body, resourceId] of [
    ['/v1/sandboxes', {}, SANDBOX.split('/').at(-1)],
    [`${SANDBOX}/chats`, TURN, 'chat-1'],
    [`${CHAT}/messages`, TURN, 'message-1'],
  ] as const) {
    mocks.claim.mockImplementation(
      async (_env: Env, request: { beforeReplay?: (id: string | null) => Promise<void> }) => {
        await request.beforeReplay?.(resourceId ?? null);
        return { kind: 'replay', status: 201, body: { id: resourceId }, resourceId };
      }
    );
    mocks.findWorkspace.mockResolvedValue(null);
    mocks.getTurn.mockResolvedValue(null);
    if (resourceId === 'chat-1') {
      mocks.requireChat.mockRejectedValueOnce(notFound('No such chat'));
    }
    expect((await http(token, 'POST', path, body, headers)).status).toBe(404);
  }
  expect(mocks.createSandbox).not.toHaveBeenCalled();
  expect(mocks.createChat).not.toHaveBeenCalled();
  expect(mocks.sendMessage).not.toHaveBeenCalled();
});

it.each(['expired UTS', 'revoked UTS', 'revoked PAT'] as const)(
  'ends a real NDJSON stream with an %s credential',
  async authority => {
    const { control } = installWorkspace();
    const pat = await personalAccessToken();
    const expiresAt = Math.floor(Date.now() / 1000) + 30;
    const token = authority === 'revoked PAT' ? pat.token : await interactive(undefined, expiresAt);
    control.readWorkspaceProcessOutput.mockImplementation(
      async ({ processId }: { processId: string }) => ({
        ok: true,
        chunks: [],
        process: {
          pid: processId,
          status: 'running',
          exitCode: null,
          signal: null,
          timedOut: false,
          error: null,
          lastSeq: 0,
        },
      })
    );
    const response = await http(token, 'POST', `${SANDBOX}/exec`, COMMAND, {
      accept: 'application/x-ndjson',
    });
    expect(response.status).toBe(200);
    const reader = response.body?.getReader();
    if (!reader) throw new Error('Expected a response stream');
    try {
      const start = await reader.read();
      expect(JSON.parse(new TextDecoder().decode(start.value))).toMatchObject({ type: 'start' });
      if (authority === 'expired UTS') {
        vi.spyOn(Date, 'now').mockReturnValue(expiresAt * 1000);
      } else {
        fixture.advanceHeadClockSeconds(1);
        if (authority === 'revoked PAT') await fixture.setRevokedPats([pat.patId]);
        else await fixture.setRevokedSessions([interactiveSession]);
        vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 5_100);
      }
      const exit = await reader.read();
      expect(JSON.parse(new TextDecoder().decode(exit.value))).toMatchObject({
        type: 'exit',
        error: 'unauthorized',
      });
      expect((await reader.read()).done).toBe(true);
    } finally {
      vi.restoreAllMocks();
      await reader.cancel();
    }
  }
);

it('allows passive change metadata with read scope and refuses access to file contents', async () => {
  installWorkspace();
  const { token } = await personalAccessToken({ scope: SANDBOX_V1_SCOPES.read });
  const response = await http(token, 'GET', `${SANDBOX}/changes`);
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({
    revision: 7,
    files: [{ path: 'note.txt', revision: 7 }],
    truncated: false,
  });
  expect(mocks.listWorkspaceChats).not.toHaveBeenCalled();
  expect(
    (await http(token, 'GET', `${SANDBOX}/changes/file?path=note.txt&revision=7`)).status
  ).toBe(403);
});

it('refuses an unsafe change-file path or revision before reading any changes', async () => {
  const { control } = installWorkspace();
  const { token } = await personalAccessToken();
  for (const query of [
    'path=a%2F%2Fb&revision=1',
    'path=a%2F..%2Fb&revision=1',
    'path=..&revision=1',
    'path=a%00b&revision=1',
    'path=src%2Fa.ts&revision=9007199254740992',
    'path=src%2Fa.ts&revision=0',
  ]) {
    const response = await http(token, 'GET', `${SANDBOX}/changes/file?${query}`);
    expect(response.status, query).toBe(400);
    await expect(response.json()).resolves.toMatchObject({ error: { code: 'invalid_request' } });
  }
  expect(control.getSavedWorktreeFile).not.toHaveBeenCalled();
  expect(mocks.listWorkspaceChats).not.toHaveBeenCalled();
});

it('binds change-file bytes and the ETag to the captured revision', async () => {
  const { control } = installWorkspace();
  const { token } = await personalAccessToken();
  const first = await http(token, 'GET', `${SANDBOX}/changes/file?path=note.txt&revision=7`);
  expect(first.status).toBe(200);
  expect(first.headers.get('etag')).toBe('"7"');
  expect(await first.text()).toBe('fixture file contents');

  control.getSavedWorktreeFile.mockImplementation(
    async (_worktreeId: string, query: { expectedRevision: number }) =>
      query.expectedRevision === 8
        ? {
            status: 'available',
            file: {
              revision: 8,
              content: { status: 'available', source: 'current', text: 'second revision' },
              diff: { status: 'available', patch: 'second patch' },
            },
            capturedAt: '2026-01-01T00:00:00.000Z',
            comparison: { status: 'available' },
          }
        : { status: 'stale', currentRevision: 8 }
  );

  const second = await http(token, 'GET', `${SANDBOX}/changes/file?path=note.txt&revision=8`);
  expect(second.status).toBe(200);
  expect(second.headers.get('etag')).toBe('"8"');
  expect(await second.text()).toBe('second revision');
  const stale = await http(token, 'GET', `${SANDBOX}/changes/file?path=note.txt&revision=7`);
  expect(stale.status).toBe(409);
  expect(await stale.json()).toMatchObject({ error: { code: 'revision_mismatch' } });
});

it('honors If-None-Match on change-file reads without changing failure behavior', async () => {
  const { control } = installWorkspace();
  const { token } = await personalAccessToken();

  const cached = await http(
    token,
    'GET',
    `${SANDBOX}/changes/file?path=note.txt&revision=7`,
    undefined,
    { 'If-None-Match': 'W/"7"' }
  );
  expect(cached.status).toBe(304);
  expect(cached.headers.get('etag')).toBe('"7"');
  expect(cached.headers.get('cache-control')).toBe('no-store');
  expect(await cached.text()).toBe('');

  const fresh = await http(
    token,
    'GET',
    `${SANDBOX}/changes/file?path=note.txt&revision=7`,
    undefined,
    { 'If-None-Match': '"6"' }
  );
  expect(fresh.status).toBe(200);
  expect(await fresh.text()).toBe('fixture file contents');

  const malformed = await http(
    token,
    'GET',
    `${SANDBOX}/changes/file?path=note.txt&revision=7`,
    undefined,
    { 'If-None-Match': '"7' }
  );
  expect(malformed.status).toBe(200);
  expect(await malformed.text()).toBe('fixture file contents');

  control.getSavedWorktreeFile.mockResolvedValueOnce({
    status: 'stale',
    currentRevision: 8,
  });
  const stale = await http(
    token,
    'GET',
    `${SANDBOX}/changes/file?path=note.txt&revision=7`,
    undefined,
    { 'If-None-Match': '*' }
  );
  expect(stale.status).toBe(409);
  await expect(stale.json()).resolves.toMatchObject({ error: { code: 'revision_mismatch' } });

  control.getSavedWorktreeFile.mockResolvedValueOnce({ status: 'not_captured' });
  mocks.listWorkspaceChats.mockResolvedValue([]);
  const uncaptured = await http(
    token,
    'GET',
    `${SANDBOX}/changes/file?path=note.txt&revision=7`,
    undefined,
    { 'If-None-Match': '*' }
  );
  expect(uncaptured.status).toBe(409);
  await expect(uncaptured.json()).resolves.toMatchObject({
    error: { code: 'changes_not_captured' },
  });

  const { token: readOnly } = await personalAccessToken({ scope: SANDBOX_V1_SCOPES.read });
  const forbidden = await http(
    readOnly,
    'GET',
    `${SANDBOX}/changes/file?path=note.txt&revision=7`,
    undefined,
    { 'If-None-Match': '*' }
  );
  expect(forbidden.status).toBe(403);
});

it('reads change files from the capture after compute stops', async () => {
  const { handle } = installWorkspace();
  handle.status = 'stopped';
  const { token } = await personalAccessToken();
  const response = await http(token, 'GET', `${SANDBOX}/changes/file?path=note.txt&revision=7`);
  expect(response.status).toBe(200);
  expect(await response.text()).toBe('fixture file contents');
});

it('refuses a command the wrapper would reject before reserving a process', async () => {
  const { control } = installWorkspace();
  const { token } = await personalAccessToken();
  for (const body of [
    { argv: ['echo', 'ok'], stdin: 'a'.repeat(65_537) },
    { argv: ['echo', 'ok'], env: { FIXTURE: 'a'.repeat(8_193) } },
    { argv: ['echo', ''] },
  ]) {
    expect((await http(token, 'POST', `${SANDBOX}/processes`, body)).status).toBe(400);
  }
  expect((await http(token, 'PUT', `${SANDBOX}/files?path=note.txt&mode=1777`, 'x')).status).toBe(
    400
  );
  expect(mocks.claim).not.toHaveBeenCalled();
  expect(control.startWorkspaceProcess).not.toHaveBeenCalled();
});

it('answers 409 when the workspace has no captured changes', async () => {
  const { control } = installWorkspace();
  control.getSavedWorktreeChanges.mockResolvedValue({ snapshot: null });
  control.getSavedWorktreeFile.mockResolvedValue({ status: 'not_captured' });
  mocks.listWorkspaceChats.mockResolvedValue([]);
  const { token } = await personalAccessToken();
  const metadata = await http(token, 'GET', `${SANDBOX}/changes`);
  expect(metadata.status).toBe(409);
  expect(await metadata.json()).toMatchObject({ error: { code: 'changes_not_captured' } });
  const file = await http(token, 'GET', `${SANDBOX}/changes/file?path=note.txt&revision=7`);
  expect(file.status).toBe(409);
  expect(mocks.listWorkspaceChats).toHaveBeenCalledTimes(2);
  expect(control.getSavedWorktreeChanges).toHaveBeenCalledWith(WORKTREE);
  expect(control.getSavedWorktreeFile).toHaveBeenCalledWith(WORKTREE, {
    path: 'note.txt',
    expectedRevision: 7,
  });
});

it('seeds a legacy session-local capture when the Sandbox object has none', async () => {
  const { control } = installWorkspace();
  control.getSavedWorktreeChanges.mockResolvedValue({ snapshot: null });
  control.getSavedWorktreeFile.mockResolvedValue({ status: 'not_captured' });
  const getWorktreeChangeStates = vi.fn(async () => ({
    snapshot: { revision: 7, files: [{ path: 'note.txt', revision: 7 }], truncated: false },
    states: [],
  }));
  const getWorktreeFile = vi.fn(async () => ({
    status: 'available',
    file: {
      schemaVersion: 1,
      revision: 7,
      path: 'note.txt',
      diff: { status: 'available', patch: 'fixture patch' },
      content: { status: 'available', source: 'current', text: 'fixture file contents' },
    },
    capturedAt: '2026-01-01T00:00:00.000Z',
    comparison: { baseRef: 'main', mergeBase: 'a'.repeat(40), head: 'b'.repeat(40) },
  }));
  Object.assign(changesSession, { getWorktreeChangeStates, getWorktreeFile });
  const { token } = await personalAccessToken();

  const metadata = await http(token, 'GET', `${SANDBOX}/changes`);
  expect(metadata.status).toBe(200);
  expect(await metadata.json()).toEqual({
    revision: 7,
    files: [{ path: 'note.txt', revision: 7 }],
    truncated: false,
  });
  expect(mocks.listWorkspaceChats).toHaveBeenCalledTimes(1);
  expect(getWorktreeChangeStates).toHaveBeenCalledTimes(1);

  const file = await http(token, 'GET', `${SANDBOX}/changes/file?path=note.txt&revision=7`);
  expect(file.status).toBe(200);
  expect(await file.text()).toBe('fixture file contents');
  expect(getWorktreeFile).toHaveBeenCalledWith({ path: 'note.txt', expectedRevision: 7 });
  expect(mocks.listWorkspaceChats).toHaveBeenCalledTimes(2);
});

it('answers the terminal failure observed during Prefer: wait', async () => {
  const { handle, control } = installWorkspace();
  mocks.requireSandbox.mockResolvedValueOnce({ ...handle, status: 'starting' });
  control.getV1WorkspaceSummary.mockResolvedValue({
    status: 'error',
    workspace: {
      ...handle.runtime.workspace,
      spec: { ...handle.runtime.workspace.spec, repositories: [] },
      lastError: 'workspace_setup_failed',
    },
  });
  const { token } = await personalAccessToken();
  const response = await http(token, 'POST', `${SANDBOX}/exec`, COMMAND, { prefer: 'wait=1' });
  expect(response.status).toBe(409);
  expect(await response.json()).toMatchObject({
    error: {
      code: 'sandbox_start_failed',
      retryable: true,
      details: { reason: 'workspace_setup_failed' },
    },
  });
});

it('advertises only the provider sizes that select a distinct allocation', async () => {
  installWorkspace();
  const { token } = await personalAccessToken();
  const response = await http(token, 'GET', '/v1/sandboxes/options');
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({
    providers: [{ provider: 'kilo-managed', sizes: ['small', 'large'] }],
  });
});
