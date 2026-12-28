import { KILO_WEB_CLIENT_ID, UTS_RUNTIME_DELEGATION_ACTOR } from '@kilocode/uts-contracts';
import { WORKSPACE_PARENT_SCOPE } from '@kilocode/worker-utils/workspace-sidebar-grant';
import { WORKTREE_CHAT_SCOPE } from '@kilocode/worker-utils/worktree-runtime-grant';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type * as DbClientModule from '../../src/db/client';
import type * as EndpointModule from '../../src/exchange/endpoint';
import type { IdentityStore } from '../../src/db/client';
import { handleWorkspaceSidebarGrant } from '../../src/exchange/workspace-sidebar';
import { SignableClaimsSchema } from '../../src/keys/claims';
import {
  handleWorktreeRuntimeGrant,
  withWorkspaceGrantPrefetch,
  type WorkspaceGrantDeps,
} from '../../src/exchange/worktree-runtime';
import type * as SsoAuthorityPorts from '../../src/sso-authority/ports';
import type { OrgAuthority, OrgAuthorityAnswer } from '../../src/sso-authority/ports';
import type * as SsoAuthorityPrefetch from '../../src/sso-authority/prefetch';
import type * as WorkspaceGrantStore from '../../src/exchange/workspace-grant-store';
import { noPersonalGrantSso } from '../../src/grants/personal-sso';

const mocks = vi.hoisted(() => ({
  withIdentityStore: vi.fn(),
  resolveOrgAuthorityOrNull: vi.fn(),
  ssoAuthorityForConnection: vi.fn(),
  browserSessionConnectionById: vi.fn(),
  sidebarSessionConnection: vi.fn(),
  worktreeSessionConnection: vi.fn(),
  sidebarGrant: vi.fn(),
  worktreeGrant: vi.fn(),
  revokeWorktreeGrant: vi.fn(),
  verifySubject: vi.fn(),
}));

vi.mock('../../src/db/client', async importOriginal => {
  const actual = await importOriginal<typeof DbClientModule>();
  return { ...actual, withIdentityStore: mocks.withIdentityStore };
});

vi.mock('../../src/sso-authority/ports', async importOriginal => {
  const actual = await importOriginal<typeof SsoAuthorityPorts>();
  return {
    ...actual,
    resolveOrgAuthorityOrNull: mocks.resolveOrgAuthorityOrNull,
    ssoAuthorityForConnection: mocks.ssoAuthorityForConnection,
  };
});

vi.mock('../../src/sso-authority/prefetch', async importOriginal => {
  const actual = await importOriginal<typeof SsoAuthorityPrefetch>();
  return {
    ...actual,
    browserSessionConnectionById: mocks.browserSessionConnectionById,
    sidebarSessionConnection: mocks.sidebarSessionConnection,
    worktreeSessionConnection: mocks.worktreeSessionConnection,
  };
});

vi.mock('../../src/exchange/workspace-grant-store', async importOriginal => {
  const actual = await importOriginal<typeof WorkspaceGrantStore>();
  return {
    ...actual,
    sidebarGrant: mocks.sidebarGrant,
    worktreeGrant: mocks.worktreeGrant,
    revokeWorktreeGrant: mocks.revokeWorktreeGrant,
  };
});

vi.mock('../../src/exchange/endpoint', async importOriginal => {
  const actual = await importOriginal<typeof EndpointModule>();
  return {
    ...actual,
    verifySubject: mocks.verifySubject,
  };
});

const ORG = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const flush = () => new Promise(resolve => setImmediate(resolve));

const fakeStore = {
  drizzle: async (work: (db: object) => Promise<unknown>) => work({}),
  transaction: async (work: (tx: object) => Promise<unknown>) => work({}),
} as unknown as IdentityStore;

function deps(): WorkspaceGrantDeps {
  return {
    callers: async () => ({ status: 'verified', workload: 'cloud-agent-next' }),
    keys: {} as WorkspaceGrantDeps['keys'],
    sign: async () => ({ status: 'unavailable' }),
    config: {
      environment: 'development',
      endpoints: { issuer: 'https://issuer.test' },
    } as WorkspaceGrantDeps['config'],
    connectionString: 'postgres://unused',
    ctx: { waitUntil: () => undefined },
    ports: {
      orgs: async () => ({ outcome: 'ok', organizations: [] }),
      sso: async () => ({ outcome: 'retry' }),
    },
    publish: async () => 'published',
  };
}

const uuid = () => crypto.randomUUID();

function sidebarParent() {
  return {
    grantId: uuid(),
    authorizationId: uuid(),
    workspaceSessionId: `workspace_${uuid()}`,
    worktreeId: `worktree_${uuid()}`,
    ownerId: 'dev:subject',
    organizationId: ORG,
    deadline: Math.floor(Date.now() / 1000) + 600,
  };
}

function worktreeBinding(grantId = uuid()) {
  return {
    grantId,
    destinationSessionId: `workspace_${uuid()}`,
    destinationKiloSessionId: 'ses_destination',
    ownerId: 'dev:subject',
    organizationId: ORG,
    sourceSessionId: `workspace_${uuid()}`,
    sourceKiloSessionId: 'ses_source',
    worktreeId: `worktree_${uuid()}`,
    operationKey: uuid(),
    allocationId: 'allocation',
    payer: { type: 'organization' as const, organizationId: ORG },
  };
}

const post = (body: unknown) =>
  new Request('https://issuer.test/internal/workspace-sidebar-grants', {
    method: 'POST',
    headers: { Authorization: 'Bearer caller' },
    body: JSON.stringify(body),
  });

describe('workspace grant prefetch', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.withIdentityStore.mockImplementation(
      async (_connectionString, _ctx, work) => await work(fakeStore)
    );
    mocks.resolveOrgAuthorityOrNull.mockResolvedValue(null);
    mocks.ssoAuthorityForConnection.mockResolvedValue({ kind: 'absent' });
    mocks.browserSessionConnectionById.mockResolvedValue(null);
    mocks.sidebarSessionConnection.mockResolvedValue(null);
    mocks.worktreeSessionConnection.mockResolvedValue(null);
    mocks.sidebarGrant.mockResolvedValue(null);
    mocks.worktreeGrant.mockResolvedValue(null);
    mocks.revokeWorktreeGrant.mockResolvedValue([]);
    mocks.verifySubject.mockResolvedValue({ status: 'invalid' });
  });

  it('skips authority, session-connection, and SSO prefetch on sidebar revoke', async () => {
    const parent = sidebarParent();

    const response = await handleWorkspaceSidebarGrant(post({ action: 'revoke', parent }), deps());

    expect(response.status).toBe(204);
    expect(mocks.withIdentityStore).toHaveBeenCalledTimes(1);
    expect(mocks.sidebarGrant).toHaveBeenCalledTimes(1);
    expect(mocks.resolveOrgAuthorityOrNull).not.toHaveBeenCalled();
    expect(mocks.sidebarSessionConnection).not.toHaveBeenCalled();
    expect(mocks.browserSessionConnectionById).not.toHaveBeenCalled();
    expect(mocks.ssoAuthorityForConnection).not.toHaveBeenCalled();
  });

  it('skips authority, session-connection, and SSO prefetch on worktree revoke', async () => {
    const binding = {
      grantId: uuid(),
      destinationSessionId: `workspace_${uuid()}`,
      destinationKiloSessionId: 'ses_destination',
      ownerId: 'dev:subject',
      organizationId: ORG,
      sourceSessionId: `workspace_${uuid()}`,
      sourceKiloSessionId: 'ses_source',
      worktreeId: `worktree_${uuid()}`,
      operationKey: uuid(),
      allocationId: 'allocation',
      payer: { type: 'organization', organizationId: ORG },
    };

    const response = await handleWorktreeRuntimeGrant(
      new Request('https://issuer.test/internal/worktree-runtime-grants', {
        method: 'POST',
        headers: { Authorization: 'Bearer caller' },
        body: JSON.stringify({ action: 'revoke', binding }),
      }),
      deps()
    );

    expect(response.status).toBe(204);
    expect(mocks.revokeWorktreeGrant).toHaveBeenCalledTimes(1);
    expect(mocks.resolveOrgAuthorityOrNull).not.toHaveBeenCalled();
    expect(mocks.worktreeSessionConnection).not.toHaveBeenCalled();
    expect(mocks.browserSessionConnectionById).not.toHaveBeenCalled();
    expect(mocks.ssoAuthorityForConnection).not.toHaveBeenCalled();
  });

  it('overlaps authority and prefetch I/O before entering the transaction', async () => {
    const authority = deferred<OrgAuthorityAnswer | null>();
    const target = deferred<{ connection: string | null } | null>();
    const sso = deferred<OrgAuthority>();
    mocks.resolveOrgAuthorityOrNull.mockReturnValue(authority.promise);
    mocks.ssoAuthorityForConnection.mockReturnValue(sso.promise);
    const order: string[] = [];
    const run = vi.fn(async (_store, gotAuthority, gotSessionSso) => {
      order.push('transaction');
      return { gotAuthority, gotSessionSso };
    });
    const grantDeps = deps();

    const pending = withWorkspaceGrantPrefetch(
      grantDeps,
      { ownerId: 'dev:subject', organizationId: ORG },
      async () => {
        order.push('connection');
        return await target.promise;
      },
      run
    );

    expect(mocks.resolveOrgAuthorityOrNull).toHaveBeenCalledWith(
      grantDeps.ports,
      'dev:subject',
      ORG
    );
    await flush();
    expect(order).toEqual(['connection']);
    expect(run).not.toHaveBeenCalled();

    target.resolve({ connection: 'conn_1' });
    await flush();
    expect(mocks.ssoAuthorityForConnection).toHaveBeenCalledWith(grantDeps.ports.sso, 'conn_1');
    expect(run).not.toHaveBeenCalled();

    const ssoAnswer: OrgAuthority = { kind: 'absent' };
    sso.resolve(ssoAnswer);
    await flush();
    expect(run).not.toHaveBeenCalled();

    const authorityAnswer: OrgAuthorityAnswer = { kind: 'not_member' };
    authority.resolve(authorityAnswer);
    await expect(pending).resolves.toEqual({
      gotAuthority: authorityAnswer,
      gotSessionSso: ssoAnswer,
    });
    expect(order).toEqual(['connection', 'transaction']);
  });

  it('maps session-connection targets to session SSO without extra calls', async () => {
    const ssoAnswer: OrgAuthority = { kind: 'absent' };
    const scopes = [
      { target: null, expected: undefined, ssoCalls: 0 },
      { target: { connection: null }, expected: null, ssoCalls: 0 },
      { target: { connection: 'conn_1' }, expected: ssoAnswer, ssoCalls: 1 },
    ] as const;

    for (const scope of scopes) {
      mocks.ssoAuthorityForConnection.mockClear();
      mocks.ssoAuthorityForConnection.mockResolvedValue(ssoAnswer);
      const run = vi.fn(
        async (_store: IdentityStore, _authority: unknown, sessionSso: unknown) => sessionSso
      );
      const result = await withWorkspaceGrantPrefetch(
        deps(),
        { ownerId: 'dev:subject', organizationId: ORG },
        async () => scope.target,
        run
      );
      expect(result).toBe(scope.expected);
      expect(mocks.ssoAuthorityForConnection).toHaveBeenCalledTimes(scope.ssoCalls);
    }
  });

  it('overlaps prefetch in handleWorkspaceSidebarGrant for status and register actions', async () => {
    const parent = sidebarParent();
    const authority = deferred<OrgAuthorityAnswer | null>();
    const target = deferred<{ connection: string | null } | null>();
    const ssoAnswer: OrgAuthority = { kind: 'absent' };
    const authorityAnswer: OrgAuthorityAnswer = { kind: 'not_member' };
    mocks.resolveOrgAuthorityOrNull.mockReturnValue(authority.promise);
    mocks.sidebarSessionConnection.mockReturnValue(target.promise);
    mocks.ssoAuthorityForConnection.mockResolvedValue(ssoAnswer);
    mocks.sidebarGrant.mockResolvedValue({ allowed: true });

    const statusPending = handleWorkspaceSidebarGrant(post({ action: 'status', parent }), deps());
    await flush();
    expect(mocks.resolveOrgAuthorityOrNull).toHaveBeenCalledTimes(1);
    expect(mocks.sidebarSessionConnection).toHaveBeenCalledWith({}, parent.grantId);
    expect(mocks.browserSessionConnectionById).not.toHaveBeenCalled();
    expect(mocks.sidebarGrant).not.toHaveBeenCalled();

    target.resolve({ connection: 'conn_sidebar' });
    authority.resolve(authorityAnswer);
    const statusResponse = await statusPending;
    expect(statusResponse.status).toBe(200);
    await expect(statusResponse.json()).resolves.toEqual({ allowed: true });
    expect(mocks.sidebarGrant).toHaveBeenCalledWith(
      fakeStore,
      'development',
      { action: 'status', parent },
      undefined,
      authorityAnswer,
      undefined,
      undefined,
      ssoAnswer,
      noPersonalGrantSso
    );

    vi.clearAllMocks();
    mocks.withIdentityStore.mockImplementation(
      async (_connectionString, _ctx, work) => await work(fakeStore)
    );
    const now = Math.floor(Date.now() / 1000);
    mocks.verifySubject.mockResolvedValue({
      status: 'ok',
      subject: {
        kid: 'kid_1',
        claims: {
          client_id: KILO_WEB_CLIENT_ID,
          scope: WORKSPACE_PARENT_SCOPE,
          sub: parent.ownerId,
          org: parent.organizationId,
          sid: 'browser_session_1',
          iat: now - 10,
          exp: now + 60,
        },
      },
    });
    mocks.resolveOrgAuthorityOrNull.mockResolvedValue(authorityAnswer);
    mocks.browserSessionConnectionById.mockResolvedValue({ connection: null });
    mocks.sidebarGrant.mockResolvedValue({ deadline: parent.deadline, parent });

    const registerResponse = await handleWorkspaceSidebarGrant(
      post({ action: 'register', parent, admission: 'token' }),
      deps()
    );
    expect(registerResponse.status).toBe(204);
    expect(mocks.browserSessionConnectionById).toHaveBeenCalledWith({}, 'browser_session_1');
    expect(mocks.sidebarSessionConnection).not.toHaveBeenCalled();
    expect(mocks.ssoAuthorityForConnection).not.toHaveBeenCalled();
  });

  it('overlaps prefetch in handleWorktreeRuntimeGrant for renew and issue actions', async () => {
    const binding = {
      grantId: uuid(),
      destinationSessionId: `workspace_${uuid()}`,
      destinationKiloSessionId: 'ses_destination',
      ownerId: 'dev:subject',
      organizationId: ORG,
      sourceSessionId: `workspace_${uuid()}`,
      sourceKiloSessionId: 'ses_source',
      worktreeId: `worktree_${uuid()}`,
      operationKey: uuid(),
      allocationId: 'allocation',
      payer: { type: 'organization' as const, organizationId: ORG },
    };
    const now = Math.floor(Date.now() / 1000);
    const authority = deferred<OrgAuthorityAnswer | null>();
    const target = deferred<{ connection: string | null } | null>();
    const ssoAnswer: OrgAuthority = { kind: 'absent' };
    const authorityAnswer: OrgAuthorityAnswer = { kind: 'not_member' };
    mocks.resolveOrgAuthorityOrNull.mockReturnValue(authority.promise);
    mocks.worktreeSessionConnection.mockReturnValue(target.promise);
    mocks.ssoAuthorityForConnection.mockResolvedValue(ssoAnswer);
    mocks.worktreeGrant.mockResolvedValue({
      destination: binding,
      browser_session_id: 'browser_session_1',
      issued_at: now,
      deadline: now + 600,
    });
    const grantDeps = {
      ...deps(),
      sign: async () => ({ status: 'signed' as const, tokens: ['signed_jwt'] }),
    };

    const renewPending = handleWorktreeRuntimeGrant(
      new Request('https://issuer.test/internal/worktree-runtime-grants', {
        method: 'POST',
        headers: { Authorization: 'Bearer caller' },
        body: JSON.stringify({ action: 'renew', binding }),
      }),
      grantDeps
    );
    await flush();
    expect(mocks.resolveOrgAuthorityOrNull).toHaveBeenCalledTimes(1);
    expect(mocks.worktreeSessionConnection).toHaveBeenCalledWith({}, binding.grantId);
    expect(mocks.browserSessionConnectionById).not.toHaveBeenCalled();
    expect(mocks.worktreeGrant).not.toHaveBeenCalled();

    target.resolve({ connection: 'conn_worktree' });
    authority.resolve(authorityAnswer);
    const renewResponse = await renewPending;
    expect(renewResponse.status).toBe(200);
    await expect(renewResponse.json()).resolves.toMatchObject({ token: 'signed_jwt' });

    vi.clearAllMocks();
    mocks.withIdentityStore.mockImplementation(
      async (_connectionString, _ctx, work) => await work(fakeStore)
    );
    mocks.verifySubject.mockResolvedValue({
      status: 'ok',
      subject: {
        kid: 'kid_1',
        claims: {
          client_id: KILO_WEB_CLIENT_ID,
          scope: WORKTREE_CHAT_SCOPE,
          sub: binding.ownerId,
          org: binding.organizationId,
          sid: 'browser_session_2',
          iat: now - 10,
          exp: now + 60,
        },
      },
    });
    mocks.resolveOrgAuthorityOrNull.mockResolvedValue(authorityAnswer);
    mocks.browserSessionConnectionById.mockResolvedValue({ connection: null });
    mocks.worktreeGrant.mockResolvedValue({
      destination: binding,
      browser_session_id: 'browser_session_2',
      issued_at: now,
      deadline: now + 600,
    });

    const issueResponse = await handleWorktreeRuntimeGrant(
      new Request('https://issuer.test/internal/worktree-runtime-grants', {
        method: 'POST',
        headers: { Authorization: 'Bearer caller' },
        body: JSON.stringify({ action: 'issue', binding, admission: 'token' }),
      }),
      grantDeps
    );
    expect(issueResponse.status).toBe(200);
    expect(mocks.browserSessionConnectionById).toHaveBeenCalledWith({}, 'browser_session_2');
    expect(mocks.worktreeSessionConnection).not.toHaveBeenCalled();
    expect(mocks.ssoAuthorityForConnection).not.toHaveBeenCalled();
  });

  it('releases the lookup store before authority and SSO calls and opens the transaction store after both settle', async () => {
    const authority = deferred<OrgAuthorityAnswer | null>();
    const sso = deferred<OrgAuthority>();
    let open = 0;
    const stores: IdentityStore[] = [];
    mocks.withIdentityStore.mockImplementation(async (_connectionString, _ctx, work) => {
      open++;
      const store = {} as IdentityStore;
      stores.push(store);
      try {
        return await work(store);
      } finally {
        open--;
      }
    });
    mocks.resolveOrgAuthorityOrNull.mockReturnValue(authority.promise);
    mocks.ssoAuthorityForConnection.mockReturnValue(sso.promise);
    const grantDeps = deps();
    const run = vi.fn(
      async (
        _store: IdentityStore,
        _authority: OrgAuthorityAnswer | null,
        _sessionSso: OrgAuthority | null | undefined
      ) => 'done'
    );
    const sessionConnection = vi.fn(async () => ({ connection: 'conn_1' }));

    const pending = withWorkspaceGrantPrefetch(
      grantDeps,
      { ownerId: 'dev:subject', organizationId: ORG },
      sessionConnection,
      run
    );
    await flush();
    expect(sessionConnection).toHaveBeenCalledTimes(1);
    expect(mocks.ssoAuthorityForConnection).toHaveBeenCalledWith(grantDeps.ports.sso, 'conn_1');
    expect(open).toBe(0);
    expect(run).not.toHaveBeenCalled();

    sso.resolve({ kind: 'absent' });
    await flush();
    expect(open).toBe(0);
    expect(run).not.toHaveBeenCalled();

    const authorityAnswer: OrgAuthorityAnswer = { kind: 'not_member' };
    authority.resolve(authorityAnswer);
    await expect(pending).resolves.toBe('done');
    expect(run).toHaveBeenCalledTimes(1);
    expect(stores).toHaveLength(2);
    expect(run.mock.calls[0]?.[1]).toBe(authorityAnswer);
    expect(open).toBe(0);
  });

  it('skips session queries when authority fails before store opens and awaits in-flight queries before closing store', async () => {
    const unhandled: unknown[] = [];
    const listener = (reason: unknown) => unhandled.push(reason);
    process.on('unhandledRejection', listener);
    try {
      // 1. Authority rejects before withIdentityStore opens the store: sessionConnection must not run.
      const storeOpen = deferred<void>();
      mocks.withIdentityStore.mockImplementationOnce(async (_connectionString, _ctx, work) => {
        await storeOpen.promise;
        return await work(fakeStore);
      });
      const earlyAuthority = deferred<OrgAuthorityAnswer | null>();
      mocks.resolveOrgAuthorityOrNull.mockReturnValue(earlyAuthority.promise);
      const sessionConnection = vi.fn(async () => ({ connection: 'conn_1' }));
      const pendingEarly = withWorkspaceGrantPrefetch(
        deps(),
        { ownerId: 'dev:subject', organizationId: ORG },
        sessionConnection,
        async () => 'never'
      );
      earlyAuthority.reject(new Error('authority failed before store open'));
      await flush();
      storeOpen.resolve();
      await expect(pendingEarly).rejects.toThrow('authority failed before store open');
      expect(sessionConnection).not.toHaveBeenCalled();
      expect(mocks.ssoAuthorityForConnection).not.toHaveBeenCalled();

      // 2. Authority rejects while sessionConnection is in-flight: store stays open until
      //    sessionConnection settles, and ssoAuthorityForConnection is skipped.
      let storeClosed = false;
      mocks.withIdentityStore.mockImplementationOnce(async (_connectionString, _ctx, work) => {
        try {
          return await work(fakeStore);
        } finally {
          storeClosed = true;
        }
      });
      const authorityFirst = deferred<OrgAuthorityAnswer | null>();
      const targetFirst = deferred<{ connection: string | null } | null>();
      mocks.resolveOrgAuthorityOrNull.mockReturnValue(authorityFirst.promise);
      const pendingAuthority = withWorkspaceGrantPrefetch(
        deps(),
        { ownerId: 'dev:subject', organizationId: ORG },
        async () => await targetFirst.promise,
        async () => 'never'
      );
      await flush();
      authorityFirst.reject(new Error('authority failed first'));
      await flush();
      expect(storeClosed).toBe(false);
      targetFirst.resolve({ connection: 'conn_late' });
      await expect(pendingAuthority).rejects.toThrow('authority failed first');
      expect(storeClosed).toBe(true);
      expect(mocks.ssoAuthorityForConnection).not.toHaveBeenCalled();

      // 3. sessionConnection rejects while authority is in-flight: no unhandled rejection.
      const authority = deferred<OrgAuthorityAnswer | null>();
      const target = deferred<{ connection: string | null } | null>();
      mocks.resolveOrgAuthorityOrNull.mockReturnValue(authority.promise);
      const pending = withWorkspaceGrantPrefetch(
        deps(),
        { ownerId: 'dev:subject', organizationId: ORG },
        async () => await target.promise,
        async () => 'never'
      );
      target.reject(new Error('connection failed'));
      authority.reject(new Error('authority failed'));
      await expect(pending).rejects.toThrow('authority failed');
      await flush();
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', listener);
    }
  });

  it.each([
    { name: 'exact', sid: (grantId: string) => grantId },
    { name: 'uppercase', sid: (grantId: string) => grantId.toUpperCase() },
  ])(
    'rejects a worktree grant issue whose admission sid matches grantId ($name) before side effects',
    async ({ sid }) => {
      const grantId = uuid();
      const binding = worktreeBinding(grantId);
      const now = Math.floor(Date.now() / 1000);
      mocks.verifySubject.mockResolvedValue({
        status: 'ok',
        subject: {
          kid: 'kid_1',
          claims: {
            client_id: KILO_WEB_CLIENT_ID,
            scope: WORKTREE_CHAT_SCOPE,
            sub: binding.ownerId,
            org: binding.organizationId,
            sid: sid(grantId),
            iat: now - 10,
            exp: now + 60,
          },
        },
      });
      mocks.worktreeGrant.mockResolvedValue({
        destination: binding,
        browser_session_id: sid(grantId),
        issued_at: now,
        deadline: now + 600,
      });
      const sign = vi.fn(async (_grantId: string, _claims: readonly unknown[]) => ({
        status: 'signed' as const,
        tokens: ['signed_jwt'],
      }));

      const response = await handleWorktreeRuntimeGrant(
        post({ action: 'issue', binding, admission: 'token' }),
        { ...deps(), sign }
      );

      expect(response.status).toBe(403);
      await expect(response.json()).resolves.toEqual({ error: 'invalid_grant' });
      expect(mocks.worktreeGrant).not.toHaveBeenCalled();
      expect(mocks.withIdentityStore).not.toHaveBeenCalled();
      expect(mocks.resolveOrgAuthorityOrNull).not.toHaveBeenCalled();
      expect(mocks.browserSessionConnectionById).not.toHaveBeenCalled();
      expect(sign).not.toHaveBeenCalled();
    }
  );

  it.each([
    { name: 'exact', sid: (grantId: string) => grantId },
    { name: 'uppercase', sid: (grantId: string) => grantId.toUpperCase() },
  ])(
    'rejects a worktree grant renew whose stored browser session matches grantId ($name) before signing',
    async ({ sid }) => {
      const grantId = uuid();
      const binding = worktreeBinding(grantId);
      const now = Math.floor(Date.now() / 1000);
      mocks.worktreeGrant.mockResolvedValue({
        destination: binding,
        browser_session_id: sid(grantId),
        issued_at: now,
        deadline: now + 600,
      });
      const sign = vi.fn(async (_grantId: string, _claims: readonly unknown[]) => ({
        status: 'signed' as const,
        tokens: ['signed_jwt'],
      }));

      const response = await handleWorktreeRuntimeGrant(post({ action: 'renew', binding }), {
        ...deps(),
        sign,
      });

      expect(response.status).toBe(403);
      await expect(response.json()).resolves.toEqual({ error: 'invalid_grant' });
      expect(mocks.worktreeGrant).toHaveBeenCalledTimes(1);
      expect(sign).not.toHaveBeenCalled();
    }
  );

  it('signs distinct worktree child sid and root claims accepted by SignableClaimsSchema', async () => {
    const grantId = uuid();
    const binding = worktreeBinding(grantId);
    const browserSessionId = uuid();
    const now = Math.floor(Date.now() / 1000);
    mocks.verifySubject.mockResolvedValue({
      status: 'ok',
      subject: {
        kid: 'kid_1',
        claims: {
          client_id: KILO_WEB_CLIENT_ID,
          scope: WORKTREE_CHAT_SCOPE,
          sub: binding.ownerId,
          org: binding.organizationId,
          sid: browserSessionId,
          iat: now - 10,
          exp: now + 60,
        },
      },
    });
    mocks.worktreeGrant.mockResolvedValue({
      destination: binding,
      browser_session_id: browserSessionId,
      issued_at: now,
      deadline: now + 600,
    });
    const sign = vi.fn(async (_grantId: string, _claims: readonly unknown[]) => ({
      status: 'signed' as const,
      tokens: ['signed_jwt'],
    }));

    const verifyStartedAt = Math.floor(Date.now() / 1000);
    const response = await handleWorktreeRuntimeGrant(
      post({ action: 'issue', binding, admission: 'token' }),
      { ...deps(), sign }
    );
    const verifyFinishedAt = Math.floor(Date.now() / 1000);

    expect(response.status).toBe(200);
    expect(mocks.verifySubject).toHaveBeenCalledTimes(1);
    expect(mocks.verifySubject).toHaveBeenCalledWith(
      'token',
      expect.any(Object),
      expect.any(Object),
      UTS_RUNTIME_DELEGATION_ACTOR,
      expect.any(Number)
    );
    const verifyNow = mocks.verifySubject.mock.calls[0]?.[4];
    expect(verifyNow).toBeGreaterThanOrEqual(verifyStartedAt);
    expect(verifyNow).toBeLessThanOrEqual(verifyFinishedAt);
    const claims = sign.mock.calls[0]?.[1];
    expect(claims).toHaveLength(1);
    expect(SignableClaimsSchema.safeParse(claims?.[0]).success).toBe(true);
    expect(claims?.[0]).toMatchObject({
      aud: UTS_RUNTIME_DELEGATION_ACTOR,
      client_id: UTS_RUNTIME_DELEGATION_ACTOR,
      act: { sub: UTS_RUNTIME_DELEGATION_ACTOR },
      req: UTS_RUNTIME_DELEGATION_ACTOR,
    });
  });
});
