import type { TRPCContext } from '@kilocode/web-shared/lib/trpc/init';
import { assertOrganizationSso } from '@kilocode/web-shared/lib/organizations/organization-sso-policy';
import { browserSessionPepperBinding } from '@kilocode/web-shared/lib/uts-bff/browser-session-config';
import { existingBrowserSessionSetup } from '@kilocode/web-shared/lib/uts-bff/browser-session';
import { createKiloWebClient } from '@kilocode/web-shared/lib/uts-bff/kilo-web-client';
import { readBrowserAuthorityWithUser } from '@kilocode/web-shared/lib/uts-bff/web-browser-authority';
import { isOrganizationMember } from '@kilocode/worker-utils/account-access';
import { TRPCError } from '@trpc/server';
import { getFactoryBrowserAccess } from './browser-access';
import { updateFactoryWorkflowGrant, type FactoryWorkflowController } from './workflow-grants';

jest.mock('./browser-access', () => ({ getFactoryBrowserAccess: jest.fn() }));
jest.mock('@kilocode/web-shared/lib/drizzle', () => ({ db: {} }));
jest.mock('@kilocode/worker-utils/account-access', () => ({ isOrganizationMember: jest.fn() }));
jest.mock('@kilocode/web-shared/lib/organizations/organization-sso-policy', () => ({
  assertOrganizationSso: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/admin/admin-guard', () => ({
  isAppOriginRequest: (headers: Headers) => headers.get('sec-fetch-site') === 'same-origin',
}));
jest.mock('@kilocode/web-shared/lib/uts-bff/browser-session', () => ({
  existingBrowserSessionSetup: jest.fn(),
  decodeBrowserSessionCookie(value: string) {
    const [handle, binding] = value.split('.');
    return { handle, binding };
  },
}));
jest.mock('@kilocode/web-shared/lib/uts-bff/web-browser-authority', () => ({
  readBrowserAuthorityWithUser: jest.fn(),
  browserReservationIsLive: () => false,
}));
jest.mock('@kilocode/web-shared/lib/uts-bff/kilo-web-key', () => ({
  signClientAssertion: async () => 'synthetic-assertion',
}));

const ownerId = 'oauth/synthetic-owner';
const organizationId = crypto.randomUUID();
const factory = {
  workspaceId: crypto.randomUUID(),
  workflowId: crypto.randomUUID(),
  activationVersion: crypto.randomUUID(),
  repository: 'example/repo',
};
const approval = { ownerId, organizationId, factory };
const { workspaceId, workflowId, activationVersion } = factory;
const selection = { organizationId, workspaceId, workflowId, activationVersion };
const handle = 'A'.repeat(43);
const generation = crypto.randomUUID();
const issuer = 'http://127.0.0.1:9417';
const created = crypto.randomUUID();
const previous = { ...approval, grantId: crypto.randomUUID() };
type State = NonNullable<Awaited<ReturnType<FactoryWorkflowController['read']>>>;
type Grant = NonNullable<State['active']>;

function response(body: object, status = 200) {
  return Response.json(body, { status, headers: { 'Cache-Control': 'no-store' } });
}

function fixture() {
  const ctx = {
    user: { id: ownerId },
    credential: 'uts_session',
    interactiveUtsBrowser: true,
    headersList: new Headers({ cookie: 'synthetic', 'sec-fetch-site': 'same-origin' }),
    webSessionId: crypto.randomUUID(),
    browserSso: {},
    utsBrowserSession: {
      handle,
      generation,
      reservationLive: false,
      expiresAt: Date.now() / 1000 + 600,
      sso: null,
    },
  } as TRPCContext;
  const current = {
    kind: 'current' as const,
    authority: { family: 'uts' as const, user_id: ownerId, generation },
    credential: `${handle}.${browserSessionPepperBinding('pepper')}`,
    user: { id: ownerId, web_session_pepper: 'pepper' },
  };
  jest
    .mocked(readBrowserAuthorityWithUser)
    .mockResolvedValue(current as Awaited<ReturnType<typeof readBrowserAuthorityWithUser>>);
  jest.mocked(getFactoryBrowserAccess).mockResolvedValue('allowed');
  jest.mocked(isOrganizationMember).mockResolvedValue(true);
  jest.mocked(assertOrganizationSso).mockResolvedValue(undefined);

  const send = jest.fn(async (url: string, form: URLSearchParams) => {
    if (url === `${issuer}/account/workflow-grants`) return response({ grant_id: created });
    if (url === `${issuer}/account/devices/revoke` && form.has('sid'))
      return response({ status: 'ended' });
    throw new Error('Unexpected UTS request');
  });
  const client = createKiloWebClient({
    issuer,
    environment: 'development',
    signingKey: async () => {
      const { privateKey } = await crypto.subtle.generateKey({ name: 'Ed25519' }, false, ['sign']);
      return { status: 'ready', key: { kid: 'test', privateKey } };
    },
    fetch: async (url, init) => {
      if (!(init?.body instanceof URLSearchParams)) throw new Error('Expected a form');
      return send(String(url), init.body);
    },
  });
  const setup = {
    client,
    environment: 'development' as const,
    issuer,
    appOrigin: issuer,
    cookies: { session: 'session', transaction: 'transaction' },
    redirectUri: issuer,
  };
  jest.mocked(existingBrowserSessionSetup).mockReturnValue(setup);

  const state: State = {
    revision: '1',
    approval: structuredClone(approval),
    active: null,
    pendingRevocations: [],
  };
  const controller = {
    read: jest.fn(async () => structuredClone(state)),
    suspend: jest.fn(async (id: string, revision: string, withdrawVersion: string | null) => {
      if (id !== workflowId || revision !== state.revision) return null;
      if (state.approval?.factory.activationVersion === withdrawVersion) state.approval = null;
      if (state.active) state.pendingRevocations.push(state.active);
      state.active = null;
      state.revision = crypto.randomUUID();
      return state.revision;
    }),
    activate: jest.fn(async (revision: string, grant: Grant) => {
      if (revision !== state.revision || state.active || state.pendingRevocations.length)
        return false;
      state.active = grant;
      state.revision = crypto.randomUUID();
      return true;
    }),
    settleRevocation: jest.fn(async (grant: Grant, revoked: boolean) => {
      if (state.active?.grantId === grant.grantId) state.active = null;
      state.pendingRevocations = state.pendingRevocations.filter(
        item => item.grantId !== grant.grantId
      );
      if (!revoked) state.pendingRevocations.push(grant);
    }),
  } satisfies FactoryWorkflowController;
  const update = (action: 'enable' | 'disable' = 'enable') =>
    updateFactoryWorkflowGrant(ctx, controller, action, selection);
  return { ctx, current, setup, state, controller, send, update };
}

beforeEach(() => {
  jest.resetAllMocks();
});

it('posts only the selected organization and sandbox use binding, and hands off no credentials', async () => {
  const { state, send, update } = fixture();
  await expect(update()).resolves.toBeUndefined();
  expect(getFactoryBrowserAccess).toHaveBeenCalledWith(ownerId, 'uts_session');
  expect(isOrganizationMember).toHaveBeenCalledWith(expect.anything(), organizationId, ownerId);
  expect(assertOrganizationSso).toHaveBeenCalledWith({ browserSso: {} }, organizationId);
  const [[url, form]] = send.mock.calls;
  expect(url).toBe(`${issuer}/account/workflow-grants`);
  expect(form.get('session_handle')).toBe(handle);
  expect(form.get('purpose')).toBe('factory-workflow');
  expect(form.get('org')).toBe(organizationId);
  expect(form.getAll('scope')).toEqual(['cloud-agent-next:sandboxes.v1.use']);
  expect(form.getAll('factory')).toEqual([JSON.stringify(factory)]);
  expect(form.has('target')).toBe(false);
  expect(state.active).toEqual({ ...approval, grantId: created });
  await update();
  expect(send).toHaveBeenCalledTimes(1);
});

it.each([
  'bearer',
  'legacy',
  'cross-origin',
  'stale',
  'reserved',
  'wrong user',
  'rotated',
  'hosted',
])('rejects %s browser authority', async reason => {
  const { ctx, current, setup, controller, send, update } = fixture();
  if (reason === 'bearer') ctx.headersList?.set('authorization', 'Bearer synthetic');
  if (reason === 'legacy') ctx.credential = 'session';
  if (reason === 'cross-origin') ctx.headersList?.set('sec-fetch-site', 'cross-site');
  if (reason === 'stale') current.authority.generation = crypto.randomUUID();
  if (reason === 'reserved' && ctx.utsBrowserSession) ctx.utsBrowserSession.reservationLive = true;
  if (reason === 'wrong user') current.authority.user_id = 'another-owner';
  if (reason === 'rotated') current.user.web_session_pepper = 'changed';
  if (reason === 'hosted')
    jest
      .mocked(existingBrowserSessionSetup)
      .mockReturnValue({ ...setup, environment: 'production' });
  await expect(update()).rejects.toBeInstanceOf(TRPCError);
  expect(controller.read).not.toHaveBeenCalled();
  expect(send).not.toHaveBeenCalled();
});

it.each([
  'denied',
  'unavailable',
  'membership',
  'SSO',
  'workspace',
  'organization',
  'owner',
  'version',
  'repository',
  'missing',
])('requires verified approval: %s', async reason => {
  const { state, send, update } = fixture();
  if (reason === 'denied' || reason === 'unavailable')
    jest.mocked(getFactoryBrowserAccess).mockResolvedValue(reason);
  if (reason === 'membership') jest.mocked(isOrganizationMember).mockResolvedValue(false);
  if (reason === 'SSO')
    jest.mocked(assertOrganizationSso).mockRejectedValue(new TRPCError({ code: 'FORBIDDEN' }));
  if (!state.approval) throw new Error('Missing fixture approval');
  if (reason === 'workspace') state.approval.factory.workspaceId = crypto.randomUUID();
  if (reason === 'organization') state.approval.organizationId = crypto.randomUUID();
  if (reason === 'owner') state.approval.ownerId = 'another-owner';
  if (reason === 'version') state.approval.factory.activationVersion = crypto.randomUUID();
  if (reason === 'repository')
    state.approval.factory.repository = 'https://github.com/example/repo';
  if (reason === 'missing') state.approval = null;
  await expect(update()).rejects.toMatchObject({
    code: reason === 'unavailable' ? 'SERVICE_UNAVAILABLE' : 'FORBIDDEN',
  });
  expect(send).not.toHaveBeenCalled();
});

it('rejects injected metadata before reading or changing controller state', async () => {
  const { ctx, controller, send } = fixture();
  const injected = { ...selection, repository: 'evil/repo', ownerId, grantId: created };
  await expect(updateFactoryWorkflowGrant(ctx, controller, 'enable', injected)).rejects.toThrow();
  expect(controller.read).not.toHaveBeenCalled();
  expect(send).not.toHaveBeenCalled();
});

it.each([
  [403, 'FORBIDDEN'],
  [400, 'UNAUTHORIZED'],
  [503, 'SERVICE_UNAVAILABLE'],
] as const)('does not publish or retry UTS failure %s', async (status, code) => {
  const { controller, send, update } = fixture();
  send.mockResolvedValueOnce(
    response({ error: status === 400 ? 'invalid_session' : 'refused' }, status)
  );
  await expect(update()).rejects.toMatchObject({ code });
  expect(controller.activate).not.toHaveBeenCalled();
  expect(send).toHaveBeenCalledTimes(1);
});

it('fences and revokes the previous approval before replacing it', async () => {
  const { state, send, update } = fixture();
  state.active = {
    ...previous,
    organizationId: crypto.randomUUID(),
    factory: { ...factory, repository: 'old/repo', activationVersion: crypto.randomUUID() },
  };
  await update();
  expect(send.mock.calls.map(([url, form]) => [url, form.get('sid')])).toEqual([
    [`${issuer}/account/devices/revoke`, previous.grantId],
    [`${issuer}/account/workflow-grants`, null],
  ]);
  expect(state.active).toEqual({ ...approval, grantId: created });
});

it('does not replace a grant until the previous retirement succeeds', async () => {
  const { state, send, update } = fixture();
  state.active = { ...previous, factory: { ...factory, activationVersion: crypto.randomUUID() } };
  send.mockResolvedValueOnce(response({}, 503));
  await expect(update()).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' });
  expect(state.active).toBeNull();
  expect(send).toHaveBeenCalledTimes(1);
  await update();
  expect(send.mock.calls.map(([, form]) => form.get('sid'))).toEqual([
    previous.grantId,
    previous.grantId,
    null,
  ]);
  expect(state.active).toEqual({ ...approval, grantId: created });
});

it('drains pending compensation on a repeated enable without replacing the winner', async () => {
  const { state, send, update } = fixture();
  state.active = previous;
  state.pendingRevocations.push({ ...approval, grantId: created });
  await update();
  expect(send).toHaveBeenCalledTimes(1);
  expect(send.mock.calls[0][1].get('sid')).toBe(created);
  expect(state.active).toEqual(previous);
  expect(state.pendingRevocations).toEqual([]);
});

it('withdraws an activation version reused for a different repository', async () => {
  const { state, send, update } = fixture();
  state.active = { ...previous, factory: { ...factory, repository: 'old/repo' } };
  await expect(update()).rejects.toMatchObject({ code: 'CONFLICT' });
  await expect(update()).rejects.toMatchObject({ code: 'FORBIDDEN' });
  expect(state.active).toBeNull();
  expect(send).toHaveBeenCalledTimes(1);
  expect(send.mock.calls[0][1].get('sid')).toBe(previous.grantId);
});

it('fences a changed owner without using the new owner to revoke or replace the old grant', async () => {
  const { state, send, update } = fixture();
  state.active = { ...previous, ownerId: 'old-owner' };
  await expect(update()).rejects.toMatchObject({ code: 'CONFLICT' });
  expect(state.active).toBeNull();
  expect(state.pendingRevocations).toEqual([{ ...previous, ownerId: 'old-owner' }]);
  expect(send).not.toHaveBeenCalled();
});

it('keeps a failed retirement disabled and permits owner cleanup after access loss', async () => {
  const { state, send, update } = fixture();
  state.active = previous;
  state.approval = null;
  jest.mocked(getFactoryBrowserAccess).mockResolvedValue('denied');
  send.mockResolvedValueOnce(response({}, 503));
  await expect(update('disable')).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' });
  expect(state.active).toBeNull();
  expect(state.pendingRevocations).toEqual([previous]);
  await update('disable');
  expect(state.pendingRevocations).toEqual([]);
  expect(send.mock.calls.map(([, form]) => form.get('sid'))).toEqual([
    previous.grantId,
    previous.grantId,
  ]);
});

it('compensates a concurrent disable even before the grant has been handed off', async () => {
  const { state, send, update } = fixture();
  send.mockImplementationOnce(async () => {
    await update('disable');
    return response({ grant_id: created });
  });
  await expect(update()).rejects.toMatchObject({ code: 'CONFLICT' });
  expect(state.active).toBeNull();
  expect(send.mock.calls[1][1].get('sid')).toBe(created);
  await expect(update()).rejects.toMatchObject({ code: 'FORBIDDEN' });
  expect(send).toHaveBeenCalledTimes(2);
});

it('revokes only the losing grant when a concurrent enrollment wins', async () => {
  const { controller, state, send, update } = fixture();
  controller.activate.mockImplementationOnce(async () => {
    state.active = previous;
    return false;
  });
  await expect(update()).rejects.toMatchObject({ code: 'CONFLICT' });
  expect(state.active).toEqual(previous);
  expect(send.mock.calls[1][1].get('sid')).toBe(created);
});

it('does not publish after access is lost during consent', async () => {
  const { controller, send, update } = fixture();
  jest.mocked(isOrganizationMember).mockResolvedValueOnce(true).mockResolvedValue(false);
  await expect(update()).rejects.toMatchObject({ code: 'FORBIDDEN' });
  expect(controller.activate).not.toHaveBeenCalled();
  expect(send.mock.calls[1][1].get('sid')).toBe(created);
});

it('fences a lost handoff receipt and retains failed compensation for the next owner retry', async () => {
  const { controller, state, send, update } = fixture();
  controller.activate.mockImplementationOnce(async (_, grant) => {
    state.active = grant;
    send.mockResolvedValueOnce(response({}, 503));
    throw new Error('Lost receipt');
  });
  await expect(update()).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' });
  expect(state.active).toBeNull();
  expect(state.pendingRevocations).toEqual([{ ...approval, grantId: created }]);
  await update('disable');
  expect(state.pendingRevocations).toEqual([]);
});
