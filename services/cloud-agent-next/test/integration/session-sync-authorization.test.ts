import { createExecutionContext, env, reset, runInDurableObject } from 'cloudflare:test';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { drizzle } from 'drizzle-orm/pg-proxy';
import { SessionSyncAuthorization } from '../../src/session-sync-authorization.js';
import type { SandboxSessionV2 } from '../../src/control-plane/session/session-do.js';
import {
  createRuntimeProxyGrant,
  issueRuntimeCredentialProxyHandle,
} from '../../src/runtime-credential-proxy.js';
import { getSandboxSessionStub } from '../../src/sandbox-session/session-stub.js';
import type * as SessionRpc from '../../src/sandbox-session/session-rpc.js';
import type { Env } from '../../src/types.js';
import type { ScopeGrantView } from '../../src/control-plane/sandbox/scope-view.js';
import { seedRegistration } from './helpers/seed-registration.js';

const { getPgDb } = vi.hoisted(() => ({ getPgDb: vi.fn() }));
vi.mock('../../src/db/pg.js', () => ({ getPgDb }));

/**
 * Injects faults at the session RPC call site instead of rejecting through a
 * mocked Durable Object method, which the Workers runtime logs as an uncaught rejection.
 */
const rpcFaults = vi.hoisted(() => ({
  runtimeCredentialGrant: undefined as Error | undefined,
  presenceRunnerGrant: undefined as Error | undefined,
  descendantState: undefined as
    | ((
        ...args: Parameters<typeof SessionRpc.readSessionSyncDescendantState>
      ) => ReturnType<typeof SessionRpc.readSessionSyncDescendantState>)
    | undefined,
}));
vi.mock('../../src/sandbox-session/session-rpc.js', async importOriginal => {
  const actual = await importOriginal<typeof SessionRpc>();
  return {
    ...actual,
    readRuntimeCredentialProxyGrant: (
      ...args: Parameters<typeof actual.readRuntimeCredentialProxyGrant>
    ) => {
      if (rpcFaults.runtimeCredentialGrant) {
        return Promise.reject(rpcFaults.runtimeCredentialGrant);
      }
      return actual.readRuntimeCredentialProxyGrant(...args);
    },
    readPresenceRunnerGrant: (...args: Parameters<typeof actual.readPresenceRunnerGrant>) => {
      if (rpcFaults.presenceRunnerGrant) return Promise.reject(rpcFaults.presenceRunnerGrant);
      return actual.readPresenceRunnerGrant(...args);
    },
    readSessionSyncDescendantState: (
      ...args: Parameters<typeof actual.readSessionSyncDescendantState>
    ) => {
      if (rpcFaults.descendantState) return rpcFaults.descendantState(...args);
      return actual.readSessionSyncDescendantState(...args);
    },
  };
});

type Statement = { sql: string; params: unknown[] };

type ManifestWorkspace = {
  userId: string;
  organizationId: string | null;
  manifest: { sessionId: string; cloudAgentSessionId: string }[];
};

type OwnerRow = {
  userId: string;
  organizationId?: string | null;
  parentSessionId?: string | null;
  cloudAgentSessionId?: string | null;
  cloudAgentSessionScopeId?: string | null;
};

type LineageReply = {
  parentID?: string | null;
  registered?: boolean;
  owned?: boolean;
};

/**
 * Answers the workspace-manifest read, the caller-first owner lookup, the recursive lineage check
 * and the owned-root lookup by the shape of the statement.
 */
function postgres(input: {
  owner?: string | OwnerRow;
  lineage?: LineageReply;
  roots?: [string, string][];
  workspace?: ManifestWorkspace;
}) {
  const statements: Statement[] = [];
  getPgDb.mockReturnValue(
    drizzle(async (sql, params) => {
      statements.push({ sql, params });
      if (sql.includes('jsonb_array_elements')) {
        return {
          rows: input.workspace
            ? [[input.workspace.userId, input.workspace.organizationId, input.workspace.manifest]]
            : [],
        };
      }
      if (/order by/i.test(sql)) {
        if (!input.owner) return { rows: [] };
        const owner = typeof input.owner === 'string' ? { userId: input.owner } : input.owner;
        return {
          rows: [
            [
              owner.userId,
              owner.organizationId ?? null,
              owner.parentSessionId ?? null,
              owner.cloudAgentSessionId ?? null,
              owner.cloudAgentSessionScopeId ?? null,
            ],
          ],
        };
      }
      if (sql.includes('WITH RECURSIVE')) {
        const lineage = input.lineage;
        return {
          rows: [
            [
              lineage?.parentID ?? null,
              lineage?.registered ?? lineage !== undefined,
              lineage?.owned ?? false,
            ],
          ],
        };
      }
      return { rows: input.roots ?? [] };
    })
  );
  return statements;
}

function statementMatching(statements: Statement[], pattern: RegExp): Statement {
  const match = statements.find(statement => pattern.test(statement.sql));
  if (match === undefined) throw new Error(`No statement matching ${String(pattern)}`);
  return match;
}

function warnings(spy: { mock: { calls: unknown[][] } }) {
  return spy.mock.calls.map(([line]) => line as Record<string, unknown>);
}

afterEach(async () => {
  rpcFaults.runtimeCredentialGrant = undefined;
  rpcFaults.presenceRunnerGrant = undefined;
  rpcFaults.descendantState = undefined;
  vi.restoreAllMocks();
  await reset();
});

async function fixture(scopeView?: ScopeGrantView) {
  const bindings = env as Env;
  const userId = 'synthetic-sync-owner';
  const sessionId = `workspace_${crypto.randomUUID()}`;
  const kiloSessionId = `ses_${crypto.randomUUID().replaceAll('-', '')}`;
  const grant = createRuntimeProxyGrant({
    plane: 'control',
    authorizationId: crypto.randomUUID(),
    sessionId,
    kiloSessionId,
    userId,
    mode: 'contained',
    allocationId: crypto.randomUUID(),
    providerInstanceId: 'synthetic-provider',
    connectionId: 'synthetic-connection',
    wrapperInstanceId: 'synthetic-wrapper',
    leaseExpiresAt: Date.now() + 60_000,
    state: 'active',
  });
  const handle = await issueRuntimeCredentialProxyHandle(bindings, grant);
  const stub = getSandboxSessionStub(bindings, userId, sessionId);
  await runInDurableObject(stub, instance => {
    vi.spyOn(
      Object.getPrototypeOf(instance),
      'resolveRuntimeCredentialProxyGrant'
    ).mockResolvedValue({
      token: 'synthetic-backing-token-never-returned',
      runtimeAuthorization: {
        userId,
        authorizationId: grant.authorizationId,
        resourceId: sessionId,
      },
      ...(scopeView ? { scopeView } : {}),
    });
  });
  return {
    bindings,
    handle,
    stub,
    userId,
    sessionId,
    kiloSessionId,
    service: new SessionSyncAuthorization(createExecutionContext(), bindings),
  };
}

describe('Session Sync binding-only authorization', () => {
  it('returns the current owner, but no backing credential', async () => {
    const f = await fixture();
    expect(
      await f.service.authorizeUpload({ handle: f.handle, sessionID: f.kiloSessionId })
    ).toEqual({ userID: f.userId, expiresAt: expect.any(Number) });
  });
  it.each(['revoked', 'expired'])('rejects a signed handle with %s authorization', async reason => {
    const f = await fixture();
    await runInDurableObject(f.stub, instance => {
      vi.spyOn(
        Object.getPrototypeOf(instance),
        'resolveRuntimeCredentialProxyGrant'
      ).mockResolvedValue({ type: 'denied', reason });
    });
    expect(
      await f.service.authorizeUpload({ handle: f.handle, sessionID: f.kiloSessionId })
    ).toBeNull();
  });
  it('propagates grant resolution faults so the uploader can retry', async () => {
    const f = await fixture();
    rpcFaults.runtimeCredentialGrant = new Error('storage unavailable');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await expect(
      f.service.authorizeUpload({ handle: f.handle, sessionID: f.kiloSessionId })
    ).rejects.toThrow('storage unavailable');
    expect(warnings(warn)).toContainEqual({
      event: 'session_sync_upload_authorization_failed',
      step: 'grant_resolution',
      errorName: 'Error',
    });
  });
  it('names the owner lookup and its database code when that read fails', async () => {
    const f = await fixture();
    getPgDb.mockReturnValue(
      drizzle(async () => {
        throw Object.assign(new Error('synthetic database fault'), { code: '57P01' });
      })
    );
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    // Drizzle wraps a driver fault and keeps the driver error as its cause.
    await expect(
      f.service.authorizeUpload({ handle: f.handle, sessionID: 'ses_syntheticchild' })
    ).rejects.toThrow(/Failed query/);
    expect(warnings(warn)).toContainEqual({
      event: 'session_sync_upload_authorization_failed',
      step: 'ownership_owner_lookup',
      errorName: 'Error',
      code: '57P01',
    });
  });
  it('reports the interrupted step once when the authorization budget expires', async () => {
    const f = await fixture();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    try {
      let queryStarted: (() => void) | undefined;
      const started = new Promise<void>(resolve => {
        queryStarted = resolve;
      });
      let rejectQuery: ((error: unknown) => void) | undefined;
      getPgDb.mockReturnValue(
        drizzle(
          () =>
            new Promise<{ rows: unknown[][] }>((_resolve, reject) => {
              queryStarted?.();
              rejectQuery = reject;
            })
        )
      );
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const pending = f.service.authorizeUpload({
        handle: f.handle,
        sessionID: 'ses_syntheticchild',
      });
      const timedOut = expect(pending).rejects.toThrow(
        'Cloud Agent upload authorization timed out'
      );
      await started;
      await vi.advanceTimersByTimeAsync(4_600);
      await timedOut;
      // The interrupted query rejects after the timeout; it must not add a second line.
      rejectQuery?.(new Error('synthetic late failure'));
      await vi.advanceTimersByTimeAsync(0);
      const failures = warnings(warn).filter(
        line => line['event'] === 'session_sync_upload_authorization_failed'
      );
      expect(failures).toEqual([
        {
          event: 'session_sync_upload_authorization_failed',
          step: 'deadline',
          pendingStep: 'ownership_owner_lookup',
        },
      ]);
    } finally {
      vi.useRealTimers();
    }
  });
  it('omits the interrupted step when the budget is spent between steps', async () => {
    const f = await fixture();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    try {
      let queryStarted: (() => void) | undefined;
      const started = new Promise<void>(resolve => {
        queryStarted = resolve;
      });
      let resolveQuery: ((value: { rows: unknown[][] }) => void) | undefined;
      getPgDb.mockReturnValue(
        drizzle(
          () =>
            new Promise<{ rows: unknown[][] }>(resolve => {
              queryStarted?.();
              resolveQuery = resolve;
            })
        )
      );
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const pending = f.service.authorizeUpload({
        handle: f.handle,
        sessionID: 'ses_syntheticchild',
      });
      const expired = expect(pending).rejects.toThrow('Native session ownership lookup timed out');
      await started;
      // Past the 4 s ownership budget but before the outer 4.5 s timeout: the query completes and
      // the next step never starts, so no operation was interrupted.
      await vi.advanceTimersByTimeAsync(4_100);
      resolveQuery?.({ rows: [] });
      await vi.advanceTimersByTimeAsync(0);
      await expired;
      const failures = warnings(warn).filter(
        line => line['event'] === 'session_sync_upload_authorization_failed'
      );
      expect(failures).toEqual([
        {
          event: 'session_sync_upload_authorization_failed',
          step: 'deadline',
          errorName: 'Error',
        },
      ]);
    } finally {
      vi.useRealTimers();
    }
  });
  it('forwards the committed hosted producer allocation and epoch', async () => {
    const f = await fixture();
    await runInDurableObject(f.stub, instance => {
      vi.spyOn(
        Object.getPrototypeOf(instance),
        'resolveRuntimeCredentialProxyGrant'
      ).mockResolvedValue({
        token: 'synthetic-backing-token-never-returned',
        runtimeAuthorization: {
          userId: f.userId,
          authorizationId: 'synthetic-authorization',
          resourceId: 'workspace_synthetic',
        },
        hostedProducer: { allocationID: 'alloc-a', producerEpoch: 7 },
      });
    });
    expect(
      await f.service.authorizeUpload({ handle: f.handle, sessionID: f.kiloSessionId })
    ).toEqual({
      userID: f.userId,
      expiresAt: expect.any(Number),
      allocationID: 'alloc-a',
      producerEpoch: 7,
    });
  });

  it('rejects forged handles and caller-supplied identity fields', async () => {
    const f = await fixture();
    expect(await f.service.authorizeUpload({ handle: 'synthetic-invalid-handle' })).toBeNull();
    expect(
      await f.service.authorizeUpload({ handle: f.handle, userId: 'synthetic-other-owner' })
    ).toBeNull();
  });
});

describe('Session Sync presence runner authorization', () => {
  const originProof = 'a'.repeat(43);

  /** Simulates a receiver on a Worker version that predates the presence-runner method. */
  async function rejectGrant(_f: Awaited<ReturnType<typeof fixture>>, error: Error) {
    rpcFaults.presenceRunnerGrant = error;
  }

  it('reports a receiver without the grant method as retryable skew, not a dependency failure', async () => {
    const f = await fixture();
    await rejectGrant(
      f,
      new Error('The RPC receiver does not implement the method "resolvePresenceRunnerGrant".')
    );
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await expect(
      f.service.authorizePresenceRunner({ handle: f.handle, originProof })
    ).rejects.toThrow('Presence runner grant RPC is not available on the receiver');
    expect(warnings(warn)).toContainEqual({
      event: 'session_sync_runner_authorization_skew',
      code: 'presence_runner_grant_rpc_unimplemented',
    });
    expect(
      warnings(warn).some(line => line['event'] === 'session_sync_runner_authorization_failed')
    ).toBe(false);
  });

  it('keeps other receiver faults as dependency failures', async () => {
    const f = await fixture();
    await rejectGrant(f, new Error('storage unavailable'));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await expect(
      f.service.authorizePresenceRunner({ handle: f.handle, originProof })
    ).rejects.toThrow('storage unavailable');
    expect(warnings(warn)).toContainEqual({
      event: 'session_sync_runner_authorization_failed',
      reason: 'dependency_failure',
    });
  });
});

describe('Session Sync descendant authorization', () => {
  const childId = 'ses_syntheticchild';
  const memberRoot = 'ses_syntheticmember';
  const memberCloudSessionId = `workspace_${crypto.randomUUID()}`;

  type DescendantState = 'owned' | 'settled' | 'missing';

  /** Answers each root separately, including the settle wait budget when one is requested. */
  async function spyDescendantStatesFor(
    f: Awaited<ReturnType<typeof fixture>>,
    stateFor: (root: string, settleMs: number) => DescendantState
  ) {
    const calls: [string, string][] = [];
    const settleBudgets: number[] = [];
    await runInDurableObject(f.stub, instance => {
      vi.spyOn(Object.getPrototypeOf(instance), 'getSessionSyncDescendantState').mockImplementation(
        async (root: unknown, child: unknown, settleMs: unknown = 0) => {
          calls.push([String(root), String(child)]);
          const budget = Number(settleMs);
          settleBudgets.push(budget);
          return stateFor(String(root), budget);
        }
      );
    });
    return { calls, settleBudgets };
  }

  async function spyDescendant(f: Awaited<ReturnType<typeof fixture>>, owned: boolean) {
    return (await spyDescendantStatesFor(f, () => (owned ? 'owned' : 'missing'))).calls;
  }

  /**
   * Answers `owner` with `'owned'` only after `firstProbed` has run, so the concurrent probe batch
   * deterministically exercises both roots before short-circuiting. The wait is bounded so a
   * skipped probe fails the calls assertion instead of deadlocking until the test timeout.
   */
  async function spyRootOwnsAfterProbe(
    f: Awaited<ReturnType<typeof fixture>>,
    order: { owner: string; firstProbed: string }
  ) {
    const calls: [string, string][] = [];
    const firstProbeStarted = Promise.withResolvers<void>();
    const waitForFirstProbe = async () => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          firstProbeStarted.promise,
          new Promise<void>(resolve => {
            timer = setTimeout(resolve, 2_000);
          }),
        ]);
      } finally {
        clearTimeout(timer);
      }
    };
    await runInDurableObject(f.stub, instance => {
      vi.spyOn(Object.getPrototypeOf(instance), 'getSessionSyncDescendantState').mockImplementation(
        async (root: unknown, child: unknown) => {
          const rootId = String(root);
          const call: [string, string] = [rootId, String(child)];
          if (rootId === order.firstProbed) {
            calls.push(call);
            firstProbeStarted.resolve();
            return rootId === order.owner ? 'owned' : 'missing';
          }
          await waitForFirstProbe();
          calls.push(call);
          return rootId === order.owner ? 'owned' : 'missing';
        }
      );
    });
    return calls;
  }

  it('keeps the handle root when the scope view is empty', async () => {
    const f = await fixture({
      scopeId: 'synthetic-scope',
      expectedOrganizationId: null,
      memberRoots: [],
    });
    expect(
      await f.service.authorizeUpload({ handle: f.handle, sessionID: f.kiloSessionId })
    ).toEqual({ userID: f.userId, expiresAt: expect.any(Number) });
  });

  it('checks the handle root and then every scope member until one owns the descendant', async () => {
    const f = await fixture({
      scopeId: 'synthetic-scope',
      expectedOrganizationId: null,
      memberRoots: [{ kiloSessionId: memberRoot, cloudAgentSessionId: memberCloudSessionId }],
    });
    const statement = postgres({});
    const calls = await spyRootOwnsAfterProbe(f, {
      owner: memberRoot,
      firstProbed: f.kiloSessionId,
    });
    expect(await f.service.authorizeUpload({ handle: f.handle, sessionID: childId })).toEqual({
      userID: f.userId,
      expiresAt: expect.any(Number),
    });
    // Only the owner lookup runs: the native lineage proves the member root.
    expect(statement).toHaveLength(1);
    expect(calls).toEqual([
      [f.kiloSessionId, childId],
      [memberRoot, childId],
    ]);
  });

  it('authorizes a standalone root descendant with no cli_sessions_v2 rows', async () => {
    const f = await fixture({ scopeId: 'synthetic-scope', expectedOrganizationId: null });
    const statements = postgres({});
    const calls = await spyDescendant(f, true);
    expect(await f.service.authorizeUpload({ handle: f.handle, sessionID: childId })).toEqual({
      userID: f.userId,
      expiresAt: expect.any(Number),
    });
    expect(statements).toHaveLength(1);
    expect(calls).toEqual([[f.kiloSessionId, childId]]);
  });

  it('authorizes a second sibling root descendant with no cli_sessions_v2 rows', async () => {
    const f = await fixture({
      scopeId: 'synthetic-scope',
      expectedOrganizationId: null,
      memberRoots: [{ kiloSessionId: memberRoot, cloudAgentSessionId: memberCloudSessionId }],
    });
    postgres({});
    const calls = await spyRootOwnsAfterProbe(f, {
      owner: memberRoot,
      firstProbed: f.kiloSessionId,
    });
    expect(await f.service.authorizeUpload({ handle: f.handle, sessionID: childId })).toEqual({
      userID: f.userId,
      expiresAt: expect.any(Number),
    });
    expect(calls).toEqual([
      [f.kiloSessionId, childId],
      [memberRoot, childId],
    ]);
  });

  it('rejects a session that another user owns before it reads runtime lineage', async () => {
    const f = await fixture();
    postgres({ owner: 'synthetic-other-owner', roots: [[memberCloudSessionId, f.kiloSessionId]] });
    const calls = await spyDescendant(f, true);
    expect(await f.service.authorizeUpload({ handle: f.handle, sessionID: childId })).toBeNull();
    expect(calls).toEqual([]);
  });

  it('keeps authorizing an owned session when another user adds a row for its ID', async () => {
    const f = await fixture();
    // The lookup orders the caller's row first, so the database returns it before the foreign row.
    const statements = postgres({
      owner: {
        userId: f.userId,
        organizationId: null,
        parentSessionId: f.kiloSessionId,
        cloudAgentSessionId: null,
        cloudAgentSessionScopeId: f.sessionId,
      },
      lineage: { parentID: f.kiloSessionId, registered: true, owned: true },
      roots: [[memberCloudSessionId, f.kiloSessionId]],
    });
    const calls = await spyDescendant(f, true);
    expect(await f.service.authorizeUpload({ handle: f.handle, sessionID: childId })).toEqual({
      userID: f.userId,
      expiresAt: expect.any(Number),
    });
    expect(statementMatching(statements, /order by/i).sql).toMatch(
      /order by .*"kilo_user_id" = \$2.* desc/i
    );
    // The stored cli_sessions_v2 row is authoritative, so SQLite lineage is never consulted.
    expect(calls).toEqual([]);
  });

  it('authorizes an existing cli_sessions_v2 descendant from recursive Postgres lineage', async () => {
    const f = await fixture();
    const statements = postgres({
      owner: {
        userId: f.userId,
        organizationId: null,
        parentSessionId: f.kiloSessionId,
        cloudAgentSessionId: null,
        cloudAgentSessionScopeId: f.sessionId,
      },
      lineage: { parentID: f.kiloSessionId, registered: true, owned: true },
    });
    const calls = await spyDescendant(f, true);
    expect(await f.service.authorizeUpload({ handle: f.handle, sessionID: childId })).toEqual({
      userID: f.userId,
      expiresAt: expect.any(Number),
    });
    expect(statements.some(statement => statement.sql.includes('WITH RECURSIVE'))).toBe(true);
    expect(calls).toEqual([]);
  });

  it('resolves a missing authorized member root pair before verifying its registered child', async () => {
    const f = await fixture({
      scopeId: 'synthetic-scope',
      expectedOrganizationId: null,
      memberRoots: [
        { kiloSessionId: memberRoot, cloudAgentSessionId: `${memberCloudSessionId}_stale` },
      ],
    });
    const statements = postgres({
      owner: {
        userId: f.userId,
        organizationId: null,
        parentSessionId: memberRoot,
        cloudAgentSessionId: null,
        cloudAgentSessionScopeId: memberCloudSessionId,
      },
      lineage: { parentID: memberRoot, registered: true, owned: true },
      roots: [[memberCloudSessionId, memberRoot]],
    });
    const calls = await spyDescendant(f, true);
    expect(await f.service.authorizeUpload({ handle: f.handle, sessionID: childId })).toEqual({
      userID: f.userId,
      expiresAt: expect.any(Number),
    });
    const recursive = statements.find(statement => statement.sql.includes('WITH RECURSIVE'));
    expect(recursive?.params).toContain(memberRoot);
    expect(calls).toEqual([]);
  });

  const rejectedOwnerOverrides: [string, Partial<OwnerRow>][] = [
    ['another organization', { organizationId: 'synthetic-foreign-org' }],
    ['a root or CLI session with no parent', { parentSessionId: null }],
    ['a Cloud Agent root session', { cloudAgentSessionId: 'workspace_root_child' }],
    ['a scope outside the authorized roots', { cloudAgentSessionScopeId: 'workspace_other_scope' }],
  ];
  it.each(rejectedOwnerOverrides)('rejects a stored row owned by %s', async (_label, overrides) => {
    const f = await fixture();
    postgres({
      owner: {
        userId: f.userId,
        organizationId: null,
        parentSessionId: f.kiloSessionId,
        cloudAgentSessionId: null,
        cloudAgentSessionScopeId: f.sessionId,
        ...overrides,
      },
      lineage: { parentID: f.kiloSessionId, registered: true, owned: true },
    });
    const calls = await spyDescendant(f, true);
    expect(await f.service.authorizeUpload({ handle: f.handle, sessionID: childId })).toBeNull();
    expect(calls).toEqual([]);
  });

  it('rejects an existing cli_sessions_v2 descendant whose Postgres lineage is not owned', async () => {
    const f = await fixture();
    postgres({
      owner: {
        userId: f.userId,
        organizationId: null,
        parentSessionId: f.kiloSessionId,
        cloudAgentSessionId: null,
        cloudAgentSessionScopeId: f.sessionId,
      },
      lineage: { parentID: 'ses_other_root', registered: true, owned: false },
    });
    const calls = await spyDescendant(f, true);
    expect(await f.service.authorizeUpload({ handle: f.handle, sessionID: childId })).toBeNull();
    expect(calls).toEqual([]);
  });

  it('keeps a caller workspace that holds the uploaded session', async () => {
    const f = await fixture({ scopeId: 'synthetic-scope', expectedOrganizationId: null });
    const statements = postgres({
      workspace: {
        userId: f.userId,
        organizationId: null,
        manifest: [{ sessionId: childId, cloudAgentSessionId: memberCloudSessionId }],
      },
    });
    const calls = await spyDescendant(f, true);
    expect(await f.service.authorizeUpload({ handle: f.handle, sessionID: childId })).toEqual({
      userID: f.userId,
      expiresAt: expect.any(Number),
    });
    // The caller's own manifest entry is membership, not an ownership proof: the owner lookup and
    // the native lineage decide, so no manifest statement runs.
    expect(statements).toHaveLength(1);
    expect(calls).toEqual([[f.kiloSessionId, childId]]);
  });

  it('does not let another user manifest entry veto the owner upload', async () => {
    const f = await fixture({
      scopeId: 'synthetic-scope',
      expectedOrganizationId: null,
      memberRoots: [{ kiloSessionId: memberRoot, cloudAgentSessionId: memberCloudSessionId }],
    });
    // The runtime id in a manifest entry is client-supplied when its chat is created, so another
    // owner's entry names the session without owning it.
    postgres({
      workspace: {
        userId: 'synthetic-other-owner',
        organizationId: null,
        manifest: [{ sessionId: childId, cloudAgentSessionId: memberCloudSessionId }],
      },
    });
    // Only the handle root owns the descendant, and the member root probe finishes first, so the
    // assertion cannot depend on which concurrent probe wins the race to abort its siblings.
    const calls = await spyRootOwnsAfterProbe(f, {
      owner: f.kiloSessionId,
      firstProbed: memberRoot,
    });
    expect(await f.service.authorizeUpload({ handle: f.handle, sessionID: childId })).toEqual({
      userID: f.userId,
      expiresAt: expect.any(Number),
    });
    expect(calls).toEqual([
      [memberRoot, childId],
      [f.kiloSessionId, childId],
    ]);
  });

  it('retries a pending lineage while another user manifest entry claims the session', async () => {
    const f = await fixture();
    postgres({
      workspace: {
        userId: 'synthetic-other-owner',
        organizationId: null,
        manifest: [{ sessionId: childId, cloudAgentSessionId: memberCloudSessionId }],
      },
    });
    await spyDescendant(f, false);
    // A foreign claim neither authorizes nor denies: with no stored lineage the uploader gets the
    // retryable answer, so a later retry can still prove the session.
    expect(await f.service.authorizeUpload({ handle: f.handle, sessionID: childId })).toEqual({
      retryable: 'ownership_unproven',
    });

    await spyDescendant(f, true);
    expect(await f.service.authorizeUpload({ handle: f.handle, sessionID: childId })).toEqual({
      userID: f.userId,
      expiresAt: expect.any(Number),
    });
  });

  it('asks the uploader to retry while descendant lineage is not stored yet', async () => {
    const f = await fixture();
    postgres({ roots: [[memberCloudSessionId, f.kiloSessionId]] });
    await spyDescendant(f, false);
    expect(await f.service.authorizeUpload({ handle: f.handle, sessionID: childId })).toEqual({
      retryable: 'ownership_unproven',
    });
  });

  it('names the lineage RPC step when the root ancestry check fails', async () => {
    const f = await fixture();
    postgres({});
    rpcFaults.descendantState = async () => {
      throw new Error('synthetic lineage fault');
    };
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await expect(
      f.service.authorizeUpload({ handle: f.handle, sessionID: childId })
    ).rejects.toThrow('synthetic lineage fault');
    expect(warnings(warn)).toContainEqual({
      event: 'session_sync_upload_authorization_failed',
      step: 'ownership_lineage',
      errorName: 'Error',
    });
  });

  it('names the lineage RPC step when the stored-root ancestry check fails', async () => {
    const f = await fixture();
    postgres({ roots: [[memberCloudSessionId, f.kiloSessionId]] });
    let checks = 0;
    rpcFaults.descendantState = async () => {
      checks += 1;
      if (checks === 1) return 'missing' as const;
      throw new Error('synthetic lineage fault');
    };
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await expect(
      f.service.authorizeUpload({ handle: f.handle, sessionID: childId })
    ).rejects.toThrow('synthetic lineage fault');
    expect(checks).toBe(2);
    expect(warnings(warn)).toContainEqual({
      event: 'session_sync_upload_authorization_failed',
      step: 'ownership_lineage',
      errorName: 'Error',
    });
  });

  it('names unproven ownership apart from a lineage RPC failure', async () => {
    const f = await fixture();
    postgres({});
    await spyDescendant(f, false);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(await f.service.authorizeUpload({ handle: f.handle, sessionID: childId })).toEqual({
      retryable: 'ownership_unproven',
    });
    // The result is the designed retry for a capture that arrives before the ancestry event;
    // it must not read like a lineage dependency failure.
    const failures = warnings(warn).filter(
      line => line['event'] === 'session_sync_upload_authorization_failed'
    );
    expect(failures).toEqual([
      {
        event: 'session_sync_upload_authorization_failed',
        step: 'ownership_unproven',
      },
    ]);
  });

  it('denies a settled chain outside the root without retrying or waiting', async () => {
    const f = await fixture();
    postgres({});
    const { calls, settleBudgets } = await spyDescendantStatesFor(f, () => 'settled');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(await f.service.authorizeUpload({ handle: f.handle, sessionID: childId })).toBeNull();
    // A settled chain can never gain this root: skip the settle wait and the retryable answer.
    expect(calls).toEqual([[f.kiloSessionId, childId]]);
    expect(settleBudgets).toEqual([0]);
    expect(warnings(warn)).toEqual([]);
  });

  it('denies when the handle lineage settles outside the root during the settle wait', async () => {
    const f = await fixture();
    postgres({});
    const { calls, settleBudgets } = await spyDescendantStatesFor(f, (_root, settleMs) =>
      settleMs > 0 ? 'settled' : 'missing'
    );
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(await f.service.authorizeUpload({ handle: f.handle, sessionID: childId })).toBeNull();
    expect(calls).toEqual([
      [f.kiloSessionId, childId],
      [f.kiloSessionId, childId],
    ]);
    expect(settleBudgets[0]).toBe(0);
    expect(settleBudgets[1]).toBeGreaterThan(0);
    expect(warnings(warn)).toEqual([]);
  });

  it('skips the handle settle wait when another root is still missing', async () => {
    const f = await fixture({
      scopeId: 'synthetic-scope',
      expectedOrganizationId: null,
      memberRoots: [{ kiloSessionId: memberRoot, cloudAgentSessionId: memberCloudSessionId }],
    });
    postgres({});
    const { calls, settleBudgets } = await spyDescendantStatesFor(f, root =>
      root === f.kiloSessionId ? 'settled' : 'missing'
    );
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(await f.service.authorizeUpload({ handle: f.handle, sessionID: childId })).toEqual({
      retryable: 'ownership_unproven',
    });
    expect(calls).toHaveLength(2);
    expect(calls).toEqual(
      expect.arrayContaining([
        [f.kiloSessionId, childId],
        [memberRoot, childId],
      ])
    );
    expect(settleBudgets).toEqual([0, 0]);
    expect(warnings(warn)).toContainEqual({
      event: 'session_sync_upload_authorization_failed',
      step: 'ownership_unproven',
    });
  });

  it('waits on the handle root when it is missing and another root has settled', async () => {
    const f = await fixture({
      scopeId: 'synthetic-scope',
      expectedOrganizationId: null,
      memberRoots: [{ kiloSessionId: memberRoot, cloudAgentSessionId: memberCloudSessionId }],
    });
    postgres({});
    const { calls, settleBudgets } = await spyDescendantStatesFor(f, root =>
      root === f.kiloSessionId ? 'missing' : 'settled'
    );
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(await f.service.authorizeUpload({ handle: f.handle, sessionID: childId })).toEqual({
      retryable: 'ownership_unproven',
    });
    expect(calls).toHaveLength(3);
    expect(calls.slice(0, 2)).toEqual(
      expect.arrayContaining([
        [f.kiloSessionId, childId],
        [memberRoot, childId],
      ])
    );
    expect(calls[2]).toEqual([f.kiloSessionId, childId]);
    expect(settleBudgets[0]).toBe(0);
    expect(settleBudgets[1]).toBe(0);
    expect(settleBudgets[2]).toBeGreaterThan(0);
    expect(warnings(warn)).toContainEqual({
      event: 'session_sync_upload_authorization_failed',
      step: 'ownership_unproven',
    });
  });

  it(
    'probes candidate roots at a bounded concurrency and short-circuits on the first owner',
    { timeout: 10_000 },
    async () => {
      const memberCloudSessionId = `workspace_${crypto.randomUUID()}`;
      const memberRoots = Array.from({ length: 5 }, (_, index) => ({
        kiloSessionId: `ses_syntheticmember${index}`,
        cloudAgentSessionId: memberCloudSessionId,
      }));
      const f = await fixture({
        scopeId: 'synthetic-scope',
        expectedOrganizationId: null,
        memberRoots,
      });
      postgres({});
      const rootIds = [f.kiloSessionId, ...memberRoots.map(root => root.kiloSessionId)];
      const winningRoot = memberRoots[0].kiloSessionId;
      const gates = new Map(
        rootIds.map(id => [id, Promise.withResolvers<DescendantState>()] as const)
      );
      const yieldStub = getSandboxSessionStub(
        f.bindings,
        f.userId,
        `workspace_${crypto.randomUUID()}`
      );
      const pump = async (condition: () => boolean) => {
        for (let turn = 0; turn < 1000 && !condition(); turn += 1) {
          await runInDurableObject(yieldStub, () => undefined);
        }
      };
      const calls: string[] = [];
      let started = 0;
      let active = 0;
      let maxActive = 0;
      rpcFaults.descendantState = async (_stub, root) => {
        const id = String(root);
        const gate = gates.get(id);
        if (gate === undefined) throw new Error(`unexpected root probe ${id}`);
        calls.push(id);
        started += 1;
        active += 1;
        maxActive = Math.max(maxActive, active);
        try {
          return await gate.promise;
        } finally {
          active -= 1;
        }
      };
      const result = f.service.authorizeUpload({ handle: f.handle, sessionID: childId });
      try {
        await pump(() => started >= 4);
        const startedAtCheck = started;
        if (!calls.includes(winningRoot)) {
          gates.get(f.kiloSessionId)?.resolve('missing');
          await pump(() => calls.includes(winningRoot));
        }
        gates.get(winningRoot)?.resolve('owned');
        expect(await result).toEqual({ userID: f.userId, expiresAt: expect.any(Number) });
        expect(startedAtCheck).toBe(4);
        expect(maxActive).toBe(4);
        expect([...calls].sort()).toEqual([...rootIds.slice(0, 4)].sort());
      } finally {
        for (const gate of gates.values()) gate.resolve('missing');
        await pump(() => active === 0);
        for (let turn = 0; turn < 5; turn += 1) {
          await runInDurableObject(yieldStub, () => undefined);
        }
      }
    }
  );

  it('lets an in-flight owner win over a sibling RPC failure', { timeout: 10_000 }, async () => {
    const memberCloudSessionId = `workspace_${crypto.randomUUID()}`;
    const memberRoots = [{ kiloSessionId: memberRoot, cloudAgentSessionId: memberCloudSessionId }];
    const f = await fixture({
      scopeId: 'synthetic-scope',
      expectedOrganizationId: null,
      memberRoots,
    });
    postgres({});
    const rootIds = [f.kiloSessionId, memberRoot];
    const gates = new Map(
      rootIds.map(id => [id, Promise.withResolvers<DescendantState>()] as const)
    );
    const memberFailure = Promise.withResolvers<void>();
    const yieldStub = getSandboxSessionStub(
      f.bindings,
      f.userId,
      `workspace_${crypto.randomUUID()}`
    );
    const pump = async (condition: () => boolean) => {
      for (let turn = 0; turn < 1000 && !condition(); turn += 1) {
        await runInDurableObject(yieldStub, () => undefined);
      }
    };
    const calls: string[] = [];
    let active = 0;
    rpcFaults.descendantState = async (_stub, root) => {
      const id = String(root);
      const gate = gates.get(id);
      if (gate === undefined) throw new Error(`unexpected root probe ${id}`);
      calls.push(id);
      active += 1;
      try {
        if (id === memberRoot) {
          await memberFailure.promise;
          throw new Error('synthetic sibling fault');
        }
        return await gate.promise;
      } finally {
        active -= 1;
      }
    };
    const result = f.service.authorizeUpload({ handle: f.handle, sessionID: childId });
    try {
      await pump(() => calls.length >= 2);
      // The sibling fault reaches the batch while the handle root probe is still in flight.
      memberFailure.resolve();
      await pump(() => active === 1);
      for (let turn = 0; turn < 100; turn += 1) {
        await runInDurableObject(yieldStub, () => undefined);
      }
      gates.get(f.kiloSessionId)?.resolve('owned');
      expect(await result).toEqual({ userID: f.userId, expiresAt: expect.any(Number) });
    } finally {
      for (const gate of gates.values()) gate.resolve('missing');
      await pump(() => active === 0);
      for (let turn = 0; turn < 5; turn += 1) {
        await runInDurableObject(yieldStub, () => undefined);
      }
    }
  });

  it(
    'deduplicates stored fallback roots and probes them at the bounded concurrency',
    { timeout: 10_000 },
    async () => {
      const f = await fixture();
      const storedCloudSessionId = `workspace_${crypto.randomUUID()}`;
      const storedRoots = Array.from({ length: 6 }, (_, index) => ({
        rootId: `ses_syntheticstored${index}`,
        cloudSessionId: storedCloudSessionId,
      }));
      postgres({
        roots: [
          [f.sessionId, f.kiloSessionId],
          [f.sessionId, f.kiloSessionId],
          ...storedRoots.flatMap(root => [
            [root.cloudSessionId, root.rootId] as [string, string],
            [root.cloudSessionId, root.rootId] as [string, string],
          ]),
        ],
      });
      const rootIds = [f.kiloSessionId, ...storedRoots.map(root => root.rootId)];
      const gates = new Map(
        rootIds.map(id => [id, Promise.withResolvers<DescendantState>()] as const)
      );
      const yieldStub = getSandboxSessionStub(
        f.bindings,
        f.userId,
        `workspace_${crypto.randomUUID()}`
      );
      const pump = async (condition: () => boolean) => {
        for (let turn = 0; turn < 1000 && !condition(); turn += 1) {
          await runInDurableObject(yieldStub, () => undefined);
        }
      };
      const calls: string[] = [];
      const startedIds = new Set<string>();
      let storedStarted = 0;
      let active = 0;
      let maxActive = 0;
      await runInDurableObject(f.stub, instance => {
        vi.spyOn(
          Object.getPrototypeOf(instance),
          'getSessionSyncDescendantState'
        ).mockImplementation(async (root: unknown) => {
          const id = String(root);
          const gate = gates.get(id);
          if (gate === undefined) throw new Error(`unexpected root probe ${id}`);
          calls.push(id);
          if (id === f.kiloSessionId) return 'settled';
          startedIds.add(id);
          storedStarted += 1;
          active += 1;
          maxActive = Math.max(maxActive, active);
          try {
            return await gate.promise;
          } finally {
            active -= 1;
          }
        });
      });
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const result = f.service.authorizeUpload({ handle: f.handle, sessionID: childId });
      try {
        await pump(() => storedStarted >= 4);
        const initiallyStarted = storedStarted;
        const resolveStarted = () => {
          for (const id of startedIds) gates.get(id)?.resolve('missing');
        };
        resolveStarted();
        await pump(() => storedStarted >= storedRoots.length);
        resolveStarted();
        expect(await result).toEqual({ retryable: 'ownership_unproven' });
        expect(initiallyStarted).toBe(4);
        expect(maxActive).toBe(4);
        expect([...calls].sort()).toEqual([...rootIds].sort());
        expect(warnings(warn)).toContainEqual({
          event: 'session_sync_upload_authorization_failed',
          step: 'ownership_unproven',
        });
      } finally {
        for (const gate of gates.values()) gate.resolve('missing');
        await pump(() => active === 0 && startedIds.size >= storedRoots.length);
        for (let turn = 0; turn < 5; turn += 1) {
          await runInDurableObject(yieldStub, () => undefined);
        }
      }
    }
  );

  it(
    'keeps the batch step pending when a sibling settles before the deadline',
    { timeout: 10_000 },
    async () => {
      const memberCloudSessionId = `workspace_${crypto.randomUUID()}`;
      const memberRoots = Array.from({ length: 4 }, (_, index) => ({
        kiloSessionId: `ses_syntheticmember${index}`,
        cloudAgentSessionId: memberCloudSessionId,
      }));
      const f = await fixture({
        scopeId: 'synthetic-scope',
        expectedOrganizationId: null,
        memberRoots,
      });
      postgres({});
      const rootIds = [f.kiloSessionId, ...memberRoots.map(root => root.kiloSessionId)];
      const gates = new Map(
        rootIds.map(id => [id, Promise.withResolvers<DescendantState>()] as const)
      );
      const yieldStub = getSandboxSessionStub(
        f.bindings,
        f.userId,
        `workspace_${crypto.randomUUID()}`
      );
      const pump = async (condition: () => boolean) => {
        for (let turn = 0; turn < 1000 && !condition(); turn += 1) {
          await runInDurableObject(yieldStub, () => undefined);
        }
      };
      let callCount = 0;
      let active = 0;
      await runInDurableObject(f.stub, instance => {
        vi.spyOn(
          Object.getPrototypeOf(instance),
          'getSessionSyncDescendantState'
        ).mockImplementation(async (root: unknown) => {
          const id = String(root);
          const gate = gates.get(id);
          if (gate === undefined) throw new Error(`unexpected root probe ${id}`);
          callCount += 1;
          active += 1;
          try {
            return await gate.promise;
          } finally {
            active -= 1;
          }
        });
      });
      let now = Date.now();
      let advanceAfter = 0;
      const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => {
        if (advanceAfter > 0) {
          advanceAfter -= 1;
          if (advanceAfter === 0) now += 5_000;
        }
        return now;
      });
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        const result = f.service.authorizeUpload({ handle: f.handle, sessionID: childId });
        const rejected = expect(result).rejects.toThrow(
          'Native session ownership lookup timed out'
        );
        await pump(() => callCount >= 4);
        // After the sibling probe settles, withCallScope checks the clock twice and the worker loop
        // checks it once before taking the next queued candidate; advancing after the second check
        // expires the budget between probes while the other sibling probes are still in flight.
        advanceAfter = 3;
        gates.get(rootIds[0])?.resolve('missing');
        await rejected;
        const failures = warnings(warn).filter(
          line => line['event'] === 'session_sync_upload_authorization_failed'
        );
        expect(failures).toEqual([
          {
            event: 'session_sync_upload_authorization_failed',
            step: 'deadline',
            errorName: 'Error',
            pendingStep: 'ownership_lineage',
          },
        ]);
      } finally {
        nowSpy.mockRestore();
        for (const gate of gates.values()) gate.resolve('missing');
        await pump(() => active === 0);
        for (let turn = 0; turn < 5; turn += 1) {
          await runInDurableObject(yieldStub, () => undefined);
        }
      }
    }
  );
});

/**
 * The bulk descendant path: one root uploads many descendant sessions, each authorized before the
 * runtime's creation event has reached the root's Session DO. This is the real DO and the real
 * lineage read; only the grant resolution and PostgreSQL are the fixture's answers.
 */
describe('Session Sync bulk descendant authorization', () => {
  const nativeId = () => `ses_${crypto.randomUUID().replaceAll('-', '')}`;

  /** A fixture whose Session DO has the registration the lineage read requires. */
  async function registeredFixture() {
    const f = await fixture();
    await seedRegistration(f.stub, {
      sandboxId: `ses-${crypto.randomUUID().replaceAll('-', '')}`,
      spec: {
        sessionId: f.sessionId,
        kiloSessionId: f.kiloSessionId,
        directory: `/workspace/${f.sessionId}`,
        attemptId: `${f.sessionId}-requested`,
      },
      credentials: {
        userId: f.userId,
        kiloSessionId: f.kiloSessionId,
        kiloToken: 'synthetic-runtime-token',
        scopeId: f.sessionId,
      },
    });
    return f;
  }

  async function publish(
    stub: DurableObjectStub<SandboxSessionV2>,
    id: string,
    parentID: string | undefined,
    type: 'session.created' | 'session.updated' = 'session.created'
  ) {
    await stub.onEvents({
      events: [
        {
          type,
          properties: { info: { id, ...(parentID === undefined ? {} : { parentID }) } },
        },
      ],
    });
  }

  it('settles a bulk upload whose descendants are created while it waits', async () => {
    const f = await registeredFixture();
    const statements = postgres({});
    const children = Array.from({ length: 8 }, nativeId);
    const pending = children.map(sessionID =>
      f.service.authorizeUpload({ handle: f.handle, sessionID })
    );
    // The runtime forwards each creation to the root Session DO while the authorizations wait.
    await new Promise(resolve => setTimeout(resolve, 150));
    for (const id of children) await publish(f.stub, id, f.kiloSessionId);
    const results = await Promise.all(pending);
    for (const result of results) {
      expect(result).toEqual({ userID: f.userId, expiresAt: expect.any(Number) });
    }
    // One PostgreSQL owner lookup per child: the deferred read adds no PostgreSQL work. This count
    // does not include the Session DO's SQLite lineage reads.
    expect(statements.filter(statement => /order by/i.test(statement.sql))).toHaveLength(
      children.length
    );
  });

  it('settles a deep descendant whose parent link arrives after the upload starts', async () => {
    const f = await registeredFixture();
    postgres({});
    const child = nativeId();
    const grandchild = nativeId();
    const pending = f.service.authorizeUpload({ handle: f.handle, sessionID: grandchild });
    await new Promise(resolve => setTimeout(resolve, 100));
    // The uploaded session's own row arrives first; the parent link it still needs arrives later.
    await publish(f.stub, grandchild, child);
    await new Promise(resolve => setTimeout(resolve, 150));
    await publish(f.stub, child, f.kiloSessionId);
    expect(await pending).toEqual({ userID: f.userId, expiresAt: expect.any(Number) });
  });

  it('settles a deep descendant whose late parent link arrives as a session update', async () => {
    const f = await registeredFixture();
    postgres({});
    const child = nativeId();
    const grandchild = nativeId();
    const pending = f.service.authorizeUpload({ handle: f.handle, sessionID: grandchild });
    await new Promise(resolve => setTimeout(resolve, 100));
    await publish(f.stub, grandchild, child);
    await new Promise(resolve => setTimeout(resolve, 150));
    // The late parent link arrives as an update, not a creation.
    const updatedAt = Date.now();
    await publish(f.stub, child, f.kiloSessionId, 'session.updated');
    expect(await pending).toEqual({ userID: f.userId, expiresAt: expect.any(Number) });
    // The update woke the waiter: the upload settles well before its one-second deadline.
    expect(Date.now() - updatedAt).toBeLessThan(500);
  });

  it('keeps the retryable rejection when the lineage never arrives, after a bounded wait', async () => {
    const f = await registeredFixture();
    postgres({});
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const startedAt = Date.now();
    expect(await f.service.authorizeUpload({ handle: f.handle, sessionID: nativeId() })).toEqual({
      retryable: 'ownership_unproven',
    });
    const elapsed = Date.now() - startedAt;
    // The wait is bounded by the authorization budget, not by the caller's retry.
    expect(elapsed).toBeGreaterThanOrEqual(500);
    expect(elapsed).toBeLessThan(4_000);
    expect(warnings(warn)).toContainEqual({
      event: 'session_sync_upload_authorization_failed',
      step: 'ownership_unproven',
    });
  });

  it('authorizes a parentless stored row once a live creation fills its parent', async () => {
    const f = await registeredFixture();
    postgres({});
    const child = nativeId();
    await publish(f.stub, child, undefined, 'session.updated');
    await runInDurableObject(f.stub, instance => {
      let resolveWaiter!: () => void;
      const waiterRegistered = new Promise<void>(resolve => {
        resolveWaiter = resolve;
      });
      (
        instance as unknown as {
          lineageWaiterRegistered?: Promise<void>;
        }
      ).lineageWaiterRegistered = waiterRegistered;
      const proto = Object.getPrototypeOf(instance) as {
        waitForLineageRow: (
          this: unknown,
          kiloSessionId: string,
          deadline: number
        ) => { promise: Promise<void>; cancel: () => void } | null;
      };
      const original = proto.waitForLineageRow;
      vi.spyOn(proto, 'waitForLineageRow').mockImplementation(function (
        this: unknown,
        kiloSessionId,
        deadline
      ) {
        const waiter = original.call(this, kiloSessionId, deadline);
        if (kiloSessionId === child && waiter !== null) resolveWaiter();
        return waiter;
      });
    });
    const pending = f.service.authorizeUpload({ handle: f.handle, sessionID: child });
    await runInDurableObject(f.stub, instance => {
      const target = instance as unknown as {
        lineageWaiterRegistered?: Promise<void>;
      };
      return target.lineageWaiterRegistered;
    });
    await publish(f.stub, child, f.kiloSessionId, 'session.created');
    expect(await pending).toEqual({ userID: f.userId, expiresAt: expect.any(Number) });
  });

  it('keeps a parentless stored row retryable instead of denying it', async () => {
    const f = await registeredFixture();
    postgres({});
    const child = nativeId();
    await publish(f.stub, child, undefined, 'session.updated');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(await f.service.authorizeUpload({ handle: f.handle, sessionID: child })).toEqual({
      retryable: 'ownership_unproven',
    });
    expect(warnings(warn)).toContainEqual({
      event: 'session_sync_upload_authorization_failed',
      step: 'ownership_unproven',
    });
  });

  it('denies a stored lineage cycle without waiting or retrying', async () => {
    const f = await registeredFixture();
    postgres({});
    const child = nativeId();
    const sibling = nativeId();
    await publish(f.stub, child, sibling);
    await publish(f.stub, sibling, child);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const startedAt = Date.now();
    expect(await f.service.authorizeUpload({ handle: f.handle, sessionID: child })).toBeNull();
    // A stored cycle is immutable: it can never prove this root.
    expect(Date.now() - startedAt).toBeLessThan(800);
    expect(warnings(warn)).toEqual([]);
  });
});
