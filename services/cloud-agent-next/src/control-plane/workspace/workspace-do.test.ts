import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import jwt from 'jsonwebtoken';
import {
  CLOUD_AGENT_STACK_TARGET_DENIED,
  CloudAgentAuthoritySchema,
} from '@kilocode/worker-utils/cloud-agent-authority';
import { signModernKiloToken } from '@kilocode/worker-utils/kilo-token-policy';
import type { RuntimeAuthorization } from '@kilocode/worker-utils/runtime-authorization-contract';
import type * as RuntimeAuthorizationModule from '@kilocode/worker-utils/runtime-authorization';
import {
  RuntimeAuthorizationRevokedError,
  sealRuntimeAuthorization,
  unsealRuntimeAuthorization,
} from '@kilocode/worker-utils/runtime-authorization';
import type { SessionMetadata } from '../../persistence/session-metadata.js';
import type { WorkspaceAuthoritySeed } from '../../cloud-agent-authority.js';
import type { Env } from '../../types.js';
import { WorkspaceParentBindingSchema } from '@kilocode/worker-utils/workspace-sidebar-grant';
import type * as WorkspaceUtsGrants from '../../workspace-uts-grants.js';
import { logger } from '../../logger.js';

const callWorkspaceUtsGrant = vi.hoisted(() =>
  vi.fn<typeof WorkspaceUtsGrants.callWorkspaceUtsGrant>()
);
vi.mock('../../workspace-uts-grants.js', async importActual => ({
  ...(await importActual<typeof WorkspaceUtsGrants>()),
  callWorkspaceUtsGrant,
}));

vi.mock('cloudflare:workers', () => ({
  DurableObject: class DurableObject {
    ctx: unknown;
    env: unknown;
    constructor(ctx: unknown, env: unknown) {
      this.ctx = ctx;
      this.env = env;
    }
  },
}));

// Every live check goes through `renew`; the wrappers record which kind ran.
const { renew, checkOnly, singleToken } = vi.hoisted(() => ({
  renew: vi.fn(),
  checkOnly: vi.fn(),
  singleToken: vi.fn(),
}));
vi.mock('@kilocode/worker-utils/runtime-authorization', async importActual => ({
  ...(await importActual<typeof RuntimeAuthorizationModule>()),
  renewRuntimeAuthorization: renew,
  checkRuntimeAuthorization: async (input: unknown) => {
    checkOnly(input);
    await renew(input);
  },
  renewRuntimeToken: async (input: { destination: 'kilo-api' }) => {
    singleToken(input);
    const issued = await renew(input);
    return { token: issued.tokens[input.destination], expiresAt: issued.expiresAt };
  },
}));

const resolveCurrentSessionsAccessMock = vi.hoisted(() => vi.fn());
vi.mock('../../session-access.js', () => ({
  resolveCurrentSessionsAccess: resolveCurrentSessionsAccessMock,
  requireCurrentSessionAccess: vi.fn(),
}));
const { listCloudAgentChildSessions } = await import('../../cloud-agent-child-management.js');

const { CloudAgentWorkspaceDO, STACK_TARGET_PROBE_CONCURRENCY } = await import('./workspace-do.js');

const secret = 'workspace-authority-fixture-secret';
const now = new Date('2026-10-13T19:00:00Z');
const ownerId = 'oauth/fixture-user';
const workspaceSessionId = 'workspace_12345678-1234-4234-8234-123456789abc';
const siblingSessionId = 'workspace_12345678-1234-4234-8234-123456789abd';
const childSessionId = 'workspace_22345678-1234-4234-8234-123456789abc';
const worktreeId = 'worktree_12345678-1234-4234-8234-123456789abc';
const childWorktreeId = 'worktree_22345678-1234-4234-8234-123456789abc';
const childChatSessionId = 'workspace_32345678-1234-4234-8234-123456789abc';
const authorizationId = '12345678-1234-4234-8234-123456789abc';
const binding = { workspaceSessionId, worktreeId, ownerId, organizationId: null };

function authorization(overrides: Partial<RuntimeAuthorization> = {}): RuntimeAuthorization {
  return {
    version: 1,
    id: authorizationId,
    resourceKind: 'cloud-agent-next',
    resourceId: workspaceSessionId,
    userId: ownerId,
    authorizationUserId: ownerId,
    issuedAt: now.toISOString(),
    delegationExpiresAt: new Date(now.getTime() + 24 * 3600_000).toISOString(),
    state: 'active',
    bindings: { userPepperDigest: 'a'.repeat(64), authorizationPepperDigest: 'a'.repeat(64) },
    source: { admissionSource: 'user', createdOnPlatform: 'cloud-agent-web' },
    env: 'production',
    ...overrides,
  };
}

function anchorMetadata(): SessionMetadata {
  return {
    metadataSchemaVersion: 2,
    identity: {
      sessionId: workspaceSessionId,
      userId: ownerId,
      createdOnPlatform: 'cloud-agent-web',
    },
    auth: { kiloSessionId: 'ses_12345678901234567890123456' },
    allowSubagentSessions: true,
    workspace: { worktreeId },
    lifecycle: { version: now.getTime(), timestamp: now.getTime() },
  };
}

class MemoryStorage {
  readonly values = new Map<string, unknown>();
  readonly kv = {
    get: (key: string): unknown => structuredClone(this.values.get(key)),
    put: (key: string, value: unknown): void => {
      this.values.set(key, structuredClone(value));
    },
    delete: (key: string): void => {
      this.values.delete(key);
    },
  };
  async get(key: string | string[]): Promise<unknown> {
    if (Array.isArray(key)) {
      return new Map(key.map(entry => [entry, structuredClone(this.values.get(entry))]));
    }
    return structuredClone(this.values.get(key));
  }
  async put(key: string | Record<string, unknown>, value?: unknown): Promise<void> {
    if (typeof key === 'string') {
      this.values.set(key, structuredClone(value));
      return;
    }
    for (const [entryKey, entryValue] of Object.entries(key)) {
      this.values.set(entryKey, structuredClone(entryValue));
    }
  }
  async delete(key: string | string[]): Promise<void> {
    for (const entry of Array.isArray(key) ? key : [key]) this.values.delete(entry);
  }
  async list(options: { prefix?: string; startAfter?: string; limit?: number }) {
    const keys = [...this.values.keys()]
      .filter(key => key.startsWith(options.prefix ?? ''))
      .filter(key => options.startAfter === undefined || key > options.startAfter)
      .sort()
      .slice(0, options.limit ?? 1000);
    return new Map(keys.map(key => [key, structuredClone(this.values.get(key))]));
  }
}

type Fixture = {
  workspace: InstanceType<typeof CloudAgentWorkspaceDO>;
  storage: MemoryStorage;
  seed: { current: WorkspaceAuthoritySeed | null };
  exportSeed: ReturnType<typeof vi.fn>;
  getMetadata: ReturnType<typeof vi.fn<(sessionId: string) => Promise<SessionMetadata | null>>>;
  env: Record<string, unknown>;
};

function fixture(options: { name?: string } = {}): Fixture {
  const storage = new MemoryStorage();
  const seed: { current: WorkspaceAuthoritySeed | null } = {
    current: {
      metadata: anchorMetadata(),
      authorization: authorization(),
      children: [{ cloudAgentSessionId: childSessionId, initialMessageId: 'msg_initial' }],
    },
  };
  const exportSeed = vi.fn(async () => structuredClone(seed.current));
  const getMetadata = vi.fn<(sessionId: string) => Promise<SessionMetadata | null>>(
    async () => null
  );
  const env = {
    NEXTAUTH_SECRET: secret,
    HYPERDRIVE: { connectionString: 'postgres://fixture' },
    SANDBOX_SESSION: {
      idFromName: (name: string) => name,
      get: (name: string) => ({
        exportWorkspaceAuthoritySeed: exportSeed,
        getMetadata: () => getMetadata(name.slice(name.lastIndexOf(':') + 1)),
      }),
    },
  } as unknown as Env;
  const ctx = {
    id: { name: options.name ?? `${ownerId}:${workspaceSessionId}` },
    storage,
  } as unknown as DurableObjectState;
  return {
    workspace: new CloudAgentWorkspaceDO(ctx, env),
    storage,
    seed,
    exportSeed,
    getMetadata,
    env: env as unknown as Record<string, unknown>,
  };
}

function discardableResponse(options: { cancelMode?: 'reject' } = {}) {
  let cancelCalls = 0;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new Uint8Array([123, 125]));
    },
    cancel() {
      cancelCalls += 1;
      if (options.cancelMode === 'reject') return Promise.reject(new Error('cancel refused'));
      return undefined;
    },
  });
  return { response: new Response(stream, { status: 200 }), cancelCalls: () => cancelCalls };
}

function sidebarFixture() {
  const linked = fixture();
  const parent = WorkspaceParentBindingSchema.parse({
    ...binding,
    authorizationId,
    grantId: '00000000-0000-4000-8000-000000000001',
    deadline: Math.floor(now.getTime() / 1000) + 3600,
  });
  if (!linked.seed.current) throw new Error('Missing fixture anchor');
  linked.seed.current.sidebarParent = parent;
  return { ...linked, parent };
}

function childMetadata(sessionId: string, parentId = workspaceSessionId): SessionMetadata {
  const metadata = anchorMetadata();
  return {
    ...metadata,
    identity: { ...metadata.identity, sessionId },
    workspace: { worktreeId: childWorktreeId },
    parentCloudAgentSessionId: parentId,
  };
}

function scopeOf(token: string | undefined) {
  return (jwt.decode(token ?? '') as { cloudAgentAuthority: Record<string, unknown> })
    .cloudAgentAuthority;
}

async function freshSeal(overrides: Partial<RuntimeAuthorization> = {}) {
  return sealRuntimeAuthorization(
    authorization({
      id: '32345678-1234-4234-8234-123456789abc',
      issuedAt: new Date().toISOString(),
      delegationExpiresAt: new Date(Date.now() + 24 * 3600_000).toISOString(),
      ...overrides,
    }),
    secret
  );
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(now);
  renew.mockReset();
  checkOnly.mockReset();
  singleToken.mockReset();
  callWorkspaceUtsGrant.mockReset();
  renew.mockImplementation(
    async ({ authorization: record }: { authorization: RuntimeAuthorization }) => {
      const sign = (audience: string) =>
        signModernKiloToken({
          userId: record.userId,
          pepper: 'current-account-pepper',
          secret,
          audience,
          tokenPurpose: 'delegated-workload',
          credentialExchange: false,
          expiresInSeconds: 3600,
          extra: {
            runtimeAuthorization: {
              id: record.id,
              resourceKind: record.resourceKind,
              resourceId: record.resourceId,
            },
          },
        });
      const [api, gateway, ingest] = await Promise.all([
        sign('kilo-api'),
        sign('kilo-gateway'),
        sign('session-ingest'),
      ]);
      return {
        tokens: {
          'kilo-api': api.token,
          'kilo-gateway': gateway.token,
          'session-ingest': ingest.token,
        },
        expiresAt: api.expiresAt,
      };
    }
  );
});

afterEach(() => {
  vi.useRealTimers();
});

describe('workspace sidebar authority', () => {
  it('uses the creating anchor link and refuses a different child or an unlinked workspace', async () => {
    const linked = fixture();
    const parent = WorkspaceParentBindingSchema.parse({
      ...binding,
      authorizationId,
      grantId: '4a345678-1234-4234-9234-123456789abc',
      deadline: Math.floor(now.getTime() / 1000) + 3600,
    });
    if (!linked.seed.current) throw new Error('Missing fixture anchor');
    linked.seed.current.sidebarParent = parent;
    linked.getMetadata.mockResolvedValue(childMetadata(childSessionId));
    const authority = CloudAgentAuthoritySchema.parse(
      scopeOf((await linked.workspace.issueMcpGrant(binding))?.token)
    );
    const operation = { type: 'move', childSessionId, worktreeId: childWorktreeId };
    callWorkspaceUtsGrant.mockResolvedValueOnce(Response.json({ token: 'fixture-sidebar-proof' }));
    await expect(linked.workspace.authorizeSidebar({ authority, operation })).resolves.toEqual({
      proof: 'fixture-sidebar-proof',
    });
    await expect(
      linked.workspace.authorizeSidebar({
        authority,
        operation: { ...operation, worktreeId },
      })
    ).rejects.toThrow('Cloud Agent parent authority denied');
    const unlinked = fixture();
    await expect(
      unlinked.workspace.authorizeSidebar({ authority, operation: { type: 'list' } })
    ).rejects.toThrow('Cloud Agent parent authority denied');
    expect(callWorkspaceUtsGrant).toHaveBeenCalledTimes(1);
    expect(callWorkspaceUtsGrant).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      '/internal/workspace-sidebar-grants',
      { action: 'derive', parent, operation }
    );
  });

  it('records the workspace of a sidebar refusal that has no sidebar parent', async () => {
    const warn = vi.fn();
    const withFields = vi
      .spyOn(logger, 'withFields')
      .mockReturnValue({ info: vi.fn(), warn } as never);
    try {
      const { workspace } = fixture();
      const authority = CloudAgentAuthoritySchema.parse(
        scopeOf((await workspace.issueMcpGrant(binding))?.token)
      );
      await expect(
        workspace.authorizeSidebar({ authority, operation: { type: 'list' } })
      ).rejects.toThrow('Cloud Agent parent authority denied');
      expect(withFields).toHaveBeenCalledWith({
        sessionId: workspaceSessionId,
        stage: 'workspace_authority',
        reason: 'sidebar_parent_missing',
      });
      expect(warn).toHaveBeenCalledWith('Runtime authorization diagnostic');
    } finally {
      withFields.mockRestore();
    }
  });

  it('answers the live grant status without minting a proof', async () => {
    const linked = fixture();
    const parent = WorkspaceParentBindingSchema.parse({
      ...binding,
      authorizationId,
      grantId: '4a345678-1234-4234-9234-123456789abc',
      deadline: Math.floor(now.getTime() / 1000) + 3600,
    });
    if (!linked.seed.current) throw new Error('Missing fixture anchor');
    linked.seed.current.sidebarParent = parent;
    const authority = CloudAgentAuthoritySchema.parse(
      scopeOf((await linked.workspace.issueMcpGrant(binding))?.token)
    );

    callWorkspaceUtsGrant.mockResolvedValueOnce(Response.json({ allowed: true }));
    await expect(linked.workspace.sidebarGrantStatus(authority)).resolves.toEqual({
      allowed: true,
    });
    expect(callWorkspaceUtsGrant).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      '/internal/workspace-sidebar-grants',
      { action: 'status', parent }
    );

    callWorkspaceUtsGrant.mockResolvedValueOnce(Response.json({ allowed: false }));
    await expect(linked.workspace.sidebarGrantStatus(authority)).resolves.toEqual({
      allowed: false,
    });

    // A workspace that never registered a grant answers false without a grant-service call.
    const unlinked = fixture();
    callWorkspaceUtsGrant.mockClear();
    await expect(unlinked.workspace.sidebarGrantStatus(authority)).resolves.toEqual({
      allowed: false,
    });
    expect(callWorkspaceUtsGrant).not.toHaveBeenCalled();
  });

  it('discards a successful verification response body even when cancellation refuses', async () => {
    const { workspace, parent } = sidebarFixture();
    const authority = CloudAgentAuthoritySchema.parse(
      scopeOf((await workspace.issueMcpGrant(binding))?.token)
    );
    const { response, cancelCalls } = discardableResponse({ cancelMode: 'reject' });
    callWorkspaceUtsGrant.mockResolvedValueOnce(response);

    await expect(
      workspace.authorizeSidebar({
        authority,
        operation: { type: 'list' },
        proof: 'fixture-sidebar-proof',
      })
    ).resolves.toEqual({ verified: true });
    expect(callWorkspaceUtsGrant).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      '/internal/workspace-sidebar-grants',
      {
        action: 'verify',
        parent,
        operation: { type: 'list' },
        proof: 'fixture-sidebar-proof',
      }
    );
    expect(cancelCalls()).toBe(1);
  });

  it('cancels a status response discarded after deletion changes the workspace mid-call', async () => {
    const { workspace, parent } = sidebarFixture();
    const authority = CloudAgentAuthoritySchema.parse(
      scopeOf((await workspace.issueMcpGrant(binding))?.token)
    );
    const { response, cancelCalls } = discardableResponse({ cancelMode: 'reject' });
    callWorkspaceUtsGrant.mockImplementationOnce(async () => {
      await workspace.markDeleted();
      return response;
    });

    await expect(workspace.sidebarGrantStatus(authority)).rejects.toThrow(
      'Cloud Agent parent authority denied'
    );
    expect(callWorkspaceUtsGrant).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      '/internal/workspace-sidebar-grants',
      { action: 'status', parent }
    );
    expect(cancelCalls()).toBe(1);
  });

  it('refuses a forged authority and a malformed status response', async () => {
    const linked = fixture();
    const parent = WorkspaceParentBindingSchema.parse({
      ...binding,
      authorizationId,
      grantId: '4a345678-1234-4234-9234-123456789abc',
      deadline: Math.floor(now.getTime() / 1000) + 3600,
    });
    if (!linked.seed.current) throw new Error('Missing fixture anchor');
    linked.seed.current.sidebarParent = parent;
    const authority = CloudAgentAuthoritySchema.parse(
      scopeOf((await linked.workspace.issueMcpGrant(binding))?.token)
    );

    await expect(
      linked.workspace.sidebarGrantStatus({ ...authority, authorizationId: crypto.randomUUID() })
    ).rejects.toThrow('Cloud Agent parent authority denied');
    expect(callWorkspaceUtsGrant).not.toHaveBeenCalled();

    callWorkspaceUtsGrant.mockResolvedValueOnce(Response.json({ allowed: 'yes' }));
    await expect(linked.workspace.sidebarGrantStatus(authority)).rejects.toThrow();
    expect(callWorkspaceUtsGrant).toHaveBeenCalledTimes(1);
  });
});

describe('workspace MCP authority', () => {
  it('adopts the creating chat once and issues a workspace-scoped credential', async () => {
    const { workspace, exportSeed } = fixture();
    const issued = await workspace.issueMcpGrant(binding);
    expect(scopeOf(issued?.token)).toEqual({
      version: 1,
      ownerId,
      parentSessionId: workspaceSessionId,
      organizationId: null,
      authorizationId,
      expiresAt: Math.floor(now.getTime() / 1000) + 24 * 3600,
    });
    await workspace.issueMcpGrant(binding);
    expect(exportSeed).toHaveBeenCalledTimes(1);
    expect(renew).toHaveBeenCalledTimes(2);
    expect(await workspace.listChildren({ limit: 5 })).toEqual({
      sessions: [{ cloudAgentSessionId: childSessionId, initialMessageId: 'msg_initial' }],
    });
  });

  it('keeps issuing after the creating chat is deleted', async () => {
    const { workspace, seed } = fixture();
    await workspace.describe();
    seed.current = null;
    await expect(workspace.issueMcpGrant(binding)).resolves.toMatchObject({
      expiresAt: Math.floor(now.getTime() / 1000) + 24 * 3600,
    });
  });

  it('issues nothing for a workspace whose creating chat cannot launch or is gone', async () => {
    const { workspace, seed } = fixture();
    seed.current = null;
    await expect(workspace.issueMcpGrant(binding)).resolves.toBeUndefined();
    await expect(workspace.describe()).resolves.toMatchObject({ state: 'unestablished' });
    expect(renew).not.toHaveBeenCalled();
  });

  it('asks a creating chat that cannot launch again only after a bounded wait', async () => {
    const { workspace, seed, exportSeed } = fixture();
    seed.current = null;
    await workspace.describe();
    await workspace.issueMcpGrant(binding);
    expect(exportSeed).toHaveBeenCalledTimes(1);
    vi.setSystemTime(now.getTime() + 10 * 60_000 + 1);
    await workspace.describe();
    expect(exportSeed).toHaveBeenCalledTimes(2);
  });

  it.each([
    { worktreeId: 'worktree_22345678-1234-4234-8234-123456789abc' },
    { ownerId: 'other-user' },
    { organizationId: 'other-organization' },
    { workspaceSessionId: siblingSessionId },
  ])('issues nothing for a route bound elsewhere %j', async mismatch => {
    const { workspace } = fixture();
    await expect(workspace.issueMcpGrant({ ...binding, ...mismatch })).resolves.toBeUndefined();
    expect(renew).not.toHaveBeenCalled();
  });

  it('refuses a Durable Object named for a different owner than the adopted chat', async () => {
    const { workspace } = fixture({ name: `other-user:${workspaceSessionId}` });
    await expect(
      workspace.issueMcpGrant({ ...binding, ownerId: 'other-user' })
    ).resolves.toBeUndefined();
  });
});

describe('workspace authority expiry and renewal', () => {
  it('issues nothing once expired, and restores only through a fresh owner delegation', async () => {
    const { workspace } = fixture();
    const first = await workspace.issueMcpGrant(binding);
    vi.setSystemTime(now.getTime() + 24 * 3600_000 + 1_000);
    await expect(workspace.issueMcpGrant(binding)).resolves.toBeUndefined();
    await expect(workspace.describe()).resolves.toMatchObject({
      state: 'expired',
      authorizationId,
      delegationExpiresAt: authorization().delegationExpiresAt,
    });

    await expect(
      workspace.reauthorize({
        expectedAuthorizationId: authorizationId,
        runtimeAuthorizationSeal: await freshSeal(),
      })
    ).resolves.toEqual({ status: 'renewed' });
    await expect(workspace.describe()).resolves.toMatchObject({
      state: 'active',
      delegationExpiresAt: new Date(now.getTime() + 48 * 3600_000 + 1_000).toISOString(),
    });
    const renewed = await workspace.issueMcpGrant(binding);
    expect(scopeOf(renewed?.token)).toMatchObject({
      authorizationId: '32345678-1234-4234-8234-123456789abc',
    });
    await expect(workspace.assertAuthority(scopeOf(first?.token))).rejects.toThrow(
      'Cloud Agent parent authority denied'
    );
    await expect(workspace.assertAuthority(scopeOf(renewed?.token))).resolves.toBeUndefined();
  });

  it.each([
    ['another owner', { userId: 'other-user' }],
    ['another organization', { organizationId: 'other-organization' }],
    ['another resource', { resourceId: siblingSessionId }],
    ['a revoked delegation', { state: 'revoked' as const }],
  ])('refuses renewal from %s', async (_name, overrides) => {
    const { workspace } = fixture();
    await workspace.describe();
    vi.setSystemTime(now.getTime() + 24 * 3600_000 + 1_000);
    await expect(
      workspace.reauthorize({
        expectedAuthorizationId: authorizationId,
        runtimeAuthorizationSeal: await freshSeal(overrides),
      })
    ).resolves.toEqual({ status: 'denied' });
  });

  it('leaves an active authority unchanged and retries on a changed one', async () => {
    const { workspace } = fixture();
    await workspace.describe();
    await expect(
      workspace.reauthorize({
        expectedAuthorizationId: authorizationId,
        runtimeAuthorizationSeal: await freshSeal(),
      })
    ).resolves.toEqual({ status: 'not-needed' });
    vi.setSystemTime(now.getTime() + 24 * 3600_000 + 1_000);
    await expect(
      workspace.reauthorize({
        expectedAuthorizationId: '42345678-1234-4234-8234-123456789abc',
        runtimeAuthorizationSeal: await freshSeal(),
      })
    ).resolves.toEqual({ status: 'retry' });
  });
});

describe('workspace authority revocation', () => {
  it('persists a failed live binding check, which no renewal, restart or stale token restores', async () => {
    const { workspace } = fixture();
    const issued = await workspace.issueMcpGrant(binding);
    renew.mockImplementationOnce(async ({ onBindingRejected }) => {
      onBindingRejected?.('membership_missing');
      throw new RuntimeAuthorizationRevokedError();
    });
    await expect(workspace.assertAuthority(scopeOf(issued?.token))).rejects.toThrow(
      'Cloud Agent parent authority denied'
    );
    await expect(workspace.describe()).resolves.toMatchObject({ state: 'revoked' });
    await expect(workspace.issueMcpGrant(binding)).resolves.toBeUndefined();
    await expect(workspace.assertAuthority(scopeOf(issued?.token))).rejects.toThrow();
    await expect(
      workspace.reauthorize({
        expectedAuthorizationId: authorizationId,
        runtimeAuthorizationSeal: await freshSeal(),
      })
    ).resolves.toEqual({ status: 'denied' });
    await expect(
      workspace.authorizeChild({
        authority: scopeOf(issued?.token) as never,
        childSessionId: siblingSessionId,
      })
    ).rejects.toThrow();
  });

  it('adopts a creating chat whose authorization is already revoked as revoked', async () => {
    const { workspace, seed } = fixture();
    if (seed.current) seed.current.authorization = authorization({ state: 'revoked' });
    await expect(workspace.issueMcpGrant(binding)).resolves.toBeUndefined();
    await expect(workspace.describe()).resolves.toMatchObject({ state: 'revoked' });
  });

  it('treats a transient binding read failure as unavailable, not revoked', async () => {
    const { workspace } = fixture();
    const issued = await workspace.issueMcpGrant(binding);
    renew.mockRejectedValueOnce(new Error('database unavailable'));
    await expect(workspace.assertAuthority(scopeOf(issued?.token))).rejects.toThrow(
      'database unavailable'
    );
    await expect(workspace.describe()).resolves.toMatchObject({ state: 'active' });
  });

  it('ends every authority once the workspace is deleted, without adopting again', async () => {
    const { workspace, exportSeed, storage } = fixture();
    const issued = await workspace.issueMcpGrant(binding);
    await workspace.markDeleted();
    await expect(workspace.describe()).resolves.toMatchObject({ state: 'deleted' });
    await expect(workspace.issueMcpGrant(binding)).resolves.toBeUndefined();
    await expect(workspace.assertAuthority(scopeOf(issued?.token))).rejects.toThrow();
    await storage.put(`child:${childSessionId}`, { createdAt: Date.now() });
    await expect(workspace.listChildren({ limit: 5 })).rejects.toThrow('denied');
    expect(exportSeed).toHaveBeenCalledTimes(1);
  });

  it.each([
    [
      'recordChild',
      async (workspace: Fixture['workspace']): Promise<void> => {
        await workspace.recordChild({
          cloudAgentSessionId: childChatSessionId,
          worktreeId: childWorktreeId,
        });
      },
    ],
    [
      'establishFromWorkspace',
      async (workspace: Fixture['workspace']): Promise<void> => {
        await workspace.establishFromWorkspace({ ownerId, organizationId: null, worktreeId });
      },
    ],
  ])('leaves only the tombstone when %s overlaps a deletion', async (_name, write) => {
    // Pause the write at each of its storage reads in turn, so the deletion
    // finishes at every point where the two can interleave.
    for (let pauseAt = 1; pauseAt <= 6; pauseAt += 1) {
      const { workspace, storage } = fixture();
      const read = storage.get.bind(storage);
      const paused = Promise.withResolvers<void>();
      const resume = Promise.withResolvers<void>();
      let reads = 0;
      const spy = vi.spyOn(storage, 'get').mockImplementation(async key => {
        reads += 1;
        const value = await read(key);
        if (reads === pauseAt) {
          paused.resolve();
          await resume.promise;
        }
        return value;
      });

      const writing = write(workspace).catch(() => undefined);
      await Promise.race([paused.promise, writing]);
      spy.mockRestore();
      await workspace.markDeleted();
      resume.resolve();
      await writing;

      expect([...storage.values.keys()]).toEqual(['deleted']);
    }
  });

  it('deletes registry entries beyond the storage list limit', async () => {
    const { workspace, storage } = fixture();
    for (let i = 0; i < 1001; i += 1) {
      await storage.put(`child:workspace_00000000-0000-4000-8000-${String(i).padStart(12, '0')}`, {
        createdAt: Date.now(),
      });
    }
    await workspace.markDeleted();
    expect(await storage.list({ prefix: 'child:' })).toEqual(new Map());
  });
});

describe('workspace delegation and child registry', () => {
  it('delegates an own-worktree stack without a registry scan or duplicate binding check', async () => {
    const { workspace, storage, getMetadata } = fixture();
    const issued = await workspace.issueMcpGrant(binding);
    const authority = CloudAgentAuthoritySchema.parse(scopeOf(issued?.token));
    const list = vi.spyOn(storage, 'list');
    renew.mockClear();

    await expect(
      workspace.authorizeChild({
        authority,
        childSessionId,
        stackOnWorktreeId: worktreeId,
      })
    ).resolves.toHaveProperty('seal');
    expect(list).not.toHaveBeenCalled();
    expect(getMetadata).not.toHaveBeenCalled();
    expect(renew).toHaveBeenCalledTimes(1);
    expect(checkOnly).not.toHaveBeenCalled();
  });

  it.each(['registry', 'anchor'] as const)(
    'accepts a direct child worktree via the %s',
    async source => {
      const { workspace, getMetadata } = fixture();
      const issued = await workspace.issueMcpGrant(binding);
      const authority = CloudAgentAuthoritySchema.parse(scopeOf(issued?.token));
      const sessionId = source === 'registry' ? childChatSessionId : childSessionId;
      await workspace.forgetChild(childSessionId);
      if (source === 'registry') {
        await workspace.recordChild({
          cloudAgentSessionId: sessionId,
          worktreeId: childWorktreeId,
        });
      }
      getMetadata.mockImplementation(async id => (id === sessionId ? childMetadata(id) : null));

      await expect(
        workspace.assertStackTarget(authority, childWorktreeId)
      ).resolves.toBeUndefined();
      if (source === 'anchor') {
        expect(getMetadata).toHaveBeenCalledExactlyOnceWith(sessionId);
      } else {
        expect(getMetadata).toHaveBeenCalledWith(sessionId);
      }
    }
  );

  it('short-circuits checkStackTarget on the anchor without any KV scan', async () => {
    const { workspace, storage, getMetadata } = fixture();
    const issued = await workspace.issueMcpGrant(binding);
    const authority = CloudAgentAuthoritySchema.parse(scopeOf(issued?.token));
    await storage.delete('child_worktree_index_ready');
    getMetadata.mockImplementation(async id => (id === childSessionId ? childMetadata(id) : null));
    const list = vi.spyOn(storage, 'list');

    await expect(workspace.assertStackTarget(authority, childWorktreeId)).resolves.toBeUndefined();
    expect(list).not.toHaveBeenCalled();
    expect(getMetadata).toHaveBeenCalledExactlyOnceWith(childSessionId);
  });

  it('probes only the first indexed child when it matches', async () => {
    const { workspace, getMetadata } = fixture();
    const issued = await workspace.issueMcpGrant(binding);
    const authority = CloudAgentAuthoritySchema.parse(scopeOf(issued?.token));
    const candidates = [
      'workspace_00000000-0000-4000-8000-000000000001',
      'workspace_00000000-0000-4000-8000-000000000002',
      'workspace_00000000-0000-4000-8000-000000000003',
    ];
    for (const candidate of candidates) {
      await workspace.recordChild({
        cloudAgentSessionId: candidate,
        worktreeId: childWorktreeId,
      });
    }
    getMetadata.mockImplementation(async id => (id === candidates[0] ? childMetadata(id) : null));

    await expect(workspace.assertStackTarget(authority, childWorktreeId)).resolves.toBeUndefined();
    expect(getMetadata.mock.calls.map(([id]) => id)).toEqual([childSessionId, candidates[0]]);
  });

  it('returns from a fallback batch without waiting for unrelated probes', async () => {
    const { workspace, getMetadata } = fixture();
    const issued = await workspace.issueMcpGrant(binding);
    const authority = CloudAgentAuthoritySchema.parse(scopeOf(issued?.token));
    const candidates = [
      'workspace_00000000-0000-4000-8000-000000000001',
      'workspace_00000000-0000-4000-8000-000000000002',
      'workspace_00000000-0000-4000-8000-000000000003',
      'workspace_00000000-0000-4000-8000-000000000004',
    ];
    for (const candidate of candidates) {
      await workspace.recordChild({
        cloudAgentSessionId: candidate,
        worktreeId: childWorktreeId,
      });
    }
    let releaseDelayed!: (metadata: SessionMetadata | null) => void;
    const delayed = new Promise<SessionMetadata | null>(resolve => {
      releaseDelayed = resolve;
    });
    let markDelayedStarted!: () => void;
    const delayedStarted = new Promise<void>(resolve => {
      markDelayedStarted = resolve;
    });
    getMetadata.mockImplementation(id => {
      if (id === childSessionId) return Promise.resolve(null);
      if (id === candidates[0]) return Promise.resolve(null);
      if (id === candidates[1]) return Promise.resolve(childMetadata(id));
      if (id === candidates[2]) {
        markDelayedStarted();
        return delayed;
      }
      return Promise.resolve(null);
    });

    const result = workspace.assertStackTarget(authority, childWorktreeId);
    let settled = false;
    const observed = result.then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      }
    );
    await delayedStarted;
    for (let index = 0; index < 10; index += 1) await Promise.resolve();
    const settledBeforeRelease = settled;
    releaseDelayed(null);
    await observed;

    expect(settledBeforeRelease).toBe(true);
    await expect(result).resolves.toBeUndefined();
  });

  it('reads only the per-worktree index on an anchor miss', async () => {
    const { workspace, storage, getMetadata } = fixture();
    const issued = await workspace.issueMcpGrant(binding);
    const authority = CloudAgentAuthoritySchema.parse(scopeOf(issued?.token));
    await workspace.recordChild({
      cloudAgentSessionId: childChatSessionId,
      worktreeId: childWorktreeId,
    });
    getMetadata.mockImplementation(async id => {
      if (id === childSessionId) return null;
      return id === childChatSessionId ? childMetadata(id) : null;
    });
    const list = vi.spyOn(storage, 'list');

    await expect(workspace.assertStackTarget(authority, childWorktreeId)).resolves.toBeUndefined();
    const calls = list.mock.calls.map(([options]) => options.prefix);
    expect(calls).toEqual([`child_worktree:${childWorktreeId}:`]);
  });

  it('probes fallback candidates concurrently in bounded batches', async () => {
    const { workspace, getMetadata } = fixture();
    const issued = await workspace.issueMcpGrant(binding);
    const authority = CloudAgentAuthoritySchema.parse(scopeOf(issued?.token));
    const candidates = Array.from(
      { length: STACK_TARGET_PROBE_CONCURRENCY + 4 },
      (_, index) => `workspace_00000000-0000-4000-8000-${String(index + 1).padStart(12, '0')}`
    );
    for (const candidate of candidates) {
      await workspace.recordChild({
        cloudAgentSessionId: candidate,
        worktreeId: childWorktreeId,
      });
    }
    const matchingCandidate = candidates.at(-1);
    let inFlight = 0;
    let maxInFlight = 0;
    getMetadata.mockImplementation(id => {
      if (id === childSessionId) return Promise.resolve(null);
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      return Promise.resolve().then(() => {
        inFlight -= 1;
        return id === matchingCandidate ? childMetadata(id) : null;
      });
    });

    await expect(workspace.assertStackTarget(authority, childWorktreeId)).resolves.toBeUndefined();
    expect(maxInFlight).toBeGreaterThan(1);
    expect(maxInFlight).toBeLessThanOrEqual(STACK_TARGET_PROBE_CONCURRENCY);
  });

  it('backfills the worktree index once for legacy workspaces and marks it ready', async () => {
    const { workspace, storage, getMetadata } = fixture();
    const issued = await workspace.issueMcpGrant(binding);
    const authority = CloudAgentAuthoritySchema.parse(scopeOf(issued?.token));
    await storage.delete('child_worktree_index_ready');
    await storage.put(`child:${childChatSessionId}`, {
      worktreeId: childWorktreeId,
      createdAt: Date.now(),
    });
    getMetadata.mockImplementation(async id => {
      if (id === childSessionId) return null;
      return id === childChatSessionId ? childMetadata(id) : null;
    });
    const list = vi.spyOn(storage, 'list');

    await expect(workspace.assertStackTarget(authority, childWorktreeId)).resolves.toBeUndefined();
    expect(list.mock.calls.some(([options]) => options.prefix === 'child:')).toBe(true);
    expect(await storage.get('child_worktree_index_ready')).toBe(true);
    expect(
      await storage.get(`child_worktree:${childWorktreeId}:${childChatSessionId}`)
    ).toBeDefined();
  });

  it('maintains the per-worktree index across record, forget, adoption and deletion', async () => {
    const { workspace, storage, seed } = fixture();
    if (seed.current) {
      seed.current.children = [
        { cloudAgentSessionId: childChatSessionId, worktreeId: childWorktreeId },
      ];
    }
    await workspace.issueMcpGrant(binding);
    const adoptedIndexKey = `child_worktree:${childWorktreeId}:${childChatSessionId}`;
    expect(await storage.get(adoptedIndexKey)).toBeDefined();
    expect(await storage.get('child_worktree_index_ready')).toBe(true);

    const recordedId = 'workspace_52345678-1234-4234-8234-123456789abc';
    await workspace.recordChild({
      cloudAgentSessionId: recordedId,
      worktreeId: childWorktreeId,
    });
    const recordedIndexKey = `child_worktree:${childWorktreeId}:${recordedId}`;
    expect(await storage.get(`child:${recordedId}`)).toBeDefined();
    expect(await storage.get(recordedIndexKey)).toBeDefined();
    await workspace.forgetChild(recordedId);
    expect(await storage.get(`child:${recordedId}`)).toBeUndefined();
    expect(await storage.get(recordedIndexKey)).toBeUndefined();

    await workspace.markDeleted();
    expect(await storage.get('child_worktree_index_ready')).toBeUndefined();
    expect(await storage.list({ prefix: 'child_worktree:' })).toEqual(new Map());
  });

  it.each([false, true])(
    'denies an unrelated worktree (stale registry hint: %s)',
    async hasRegistryHint => {
      const { workspace, getMetadata } = fixture();
      const issued = await workspace.issueMcpGrant(binding);
      const authority = CloudAgentAuthoritySchema.parse(scopeOf(issued?.token));
      if (hasRegistryHint) {
        await workspace.recordChild({
          cloudAgentSessionId: childChatSessionId,
          worktreeId: childWorktreeId,
        });
        getMetadata.mockImplementation(async id =>
          id === childChatSessionId ? childMetadata(id, siblingSessionId) : null
        );
      }

      await expect(workspace.assertStackTarget(authority, childWorktreeId)).rejects.toMatchObject({
        message: CLOUD_AGENT_STACK_TARGET_DENIED,
      });
    }
  );

  it('checks fallback candidates after a failed anchor read and preserves the error if no child matches', async () => {
    const { workspace, getMetadata } = fixture();
    const issued = await workspace.issueMcpGrant(binding);
    const authority = CloudAgentAuthoritySchema.parse(scopeOf(issued?.token));
    await workspace.recordChild({
      cloudAgentSessionId: childChatSessionId,
      worktreeId: childWorktreeId,
    });
    const error = new Error('Metadata unavailable');
    getMetadata
      .mockRejectedValueOnce(error)
      .mockResolvedValueOnce(childMetadata(childChatSessionId));

    await expect(workspace.assertStackTarget(authority, childWorktreeId)).resolves.toBeUndefined();
    getMetadata.mockRejectedValueOnce(error);
    await expect(workspace.assertStackTarget(authority, childWorktreeId)).rejects.toBe(error);
  });

  it('delegates a chat only for a verified direct child worktree', async () => {
    const { workspace, getMetadata } = fixture();
    const issued = await workspace.issueMcpGrant(binding);
    const authority = CloudAgentAuthoritySchema.parse(scopeOf(issued?.token));
    const input = { authority, childSessionId, chatSessionId: childChatSessionId };
    renew.mockClear();
    checkOnly.mockClear();
    getMetadata.mockResolvedValueOnce(childMetadata(childSessionId));
    await expect(workspace.authorizeChildChat(input)).resolves.toHaveProperty('seal');
    expect(renew).toHaveBeenCalledTimes(1);
    expect(checkOnly).not.toHaveBeenCalled();
    expect(getMetadata).toHaveBeenCalledWith(childSessionId);

    getMetadata.mockResolvedValueOnce(childMetadata(childSessionId, siblingSessionId));
    await expect(workspace.authorizeChildChat(input)).rejects.toThrow(
      'Cloud Agent parent authority denied'
    );
  });

  it('verifies the live binding before probing child DOs and persists revocation', async () => {
    const { workspace, getMetadata } = fixture();
    const issued = await workspace.issueMcpGrant(binding);
    const authority = CloudAgentAuthoritySchema.parse(scopeOf(issued?.token));
    renew.mockRejectedValueOnce(new RuntimeAuthorizationRevokedError());

    await expect(
      workspace.authorizeChild({
        authority,
        childSessionId: childChatSessionId,
        stackOnWorktreeId: childWorktreeId,
      })
    ).rejects.toThrow('Cloud Agent parent authority denied');
    expect(getMetadata).not.toHaveBeenCalled();
    await expect(workspace.describe()).resolves.toMatchObject({ state: 'revoked' });
  });

  it('verifies the live binding before reading child chat metadata', async () => {
    const { workspace, getMetadata } = fixture();
    const issued = await workspace.issueMcpGrant(binding);
    const authority = CloudAgentAuthoritySchema.parse(scopeOf(issued?.token));
    renew.mockRejectedValueOnce(new RuntimeAuthorizationRevokedError());

    await expect(
      workspace.authorizeChildChat({
        authority,
        childSessionId,
        chatSessionId: childChatSessionId,
      })
    ).rejects.toThrow('Cloud Agent parent authority denied');
    expect(getMetadata).not.toHaveBeenCalled();
    await expect(workspace.describe()).resolves.toMatchObject({ state: 'revoked' });
  });

  it('delegates to a direct child within the workspace delegation', async () => {
    const { workspace } = fixture();
    const issued = await workspace.issueMcpGrant(binding);
    const delegated = await workspace.authorizeChild({
      authority: scopeOf(issued?.token) as never,
      childSessionId: siblingSessionId,
    });
    // The authority check signs nothing; the MCP grant signed only the web API token.
    expect(checkOnly).not.toHaveBeenCalled();
    expect(singleToken).toHaveBeenCalledTimes(1);
    expect(singleToken).toHaveBeenCalledWith(expect.objectContaining({ destination: 'kilo-api' }));
    const record = await unsealRuntimeAuthorization(delegated.seal, secret, {
      resourceKind: 'cloud-agent-next',
      resourceId: siblingSessionId,
      userId: ownerId,
      organizationId: undefined,
    });
    expect(record.delegationExpiresAt).toBe(authorization().delegationExpiresAt);
    expect(record.id).not.toBe(authorizationId);
    expect(renew).toHaveBeenLastCalledWith(
      expect.objectContaining({ audienceMode: 'per-destination' })
    );
    expect(delegated.token).toBe(delegated.tokens?.['kilo-api']);
    for (const destination of ['kilo-api', 'kilo-gateway', 'session-ingest'] as const) {
      expect(jwt.decode(delegated.tokens?.[destination] ?? '')).toMatchObject({
        aud: destination,
        runtimeAuthorization: { id: record.id, resourceId: siblingSessionId },
      });
    }
    const spawn = await workspace.getSpawnContext(scopeOf(issued?.token));
    expect(jwt.decode(spawn.token)).toMatchObject({ aud: 'kilo-api' });
    expect(singleToken).toHaveBeenCalledTimes(2);
    await expect(
      workspace.authorizeChild({
        authority: scopeOf(issued?.token) as never,
        childSessionId: workspaceSessionId,
      })
    ).rejects.toThrow();
  });

  it('delegates a callback chat in this worktree', async () => {
    const { workspace } = fixture();
    await expect(
      workspace.authorizeChat({ chatSessionId: siblingSessionId, expectedOrganizationId: null })
    ).resolves.toMatchObject({ worktreeId, organizationId: null });
    vi.setSystemTime(now.getTime() + 24 * 3600_000 + 1_000);
    await expect(
      workspace.authorizeChat({ chatSessionId: siblingSessionId, expectedOrganizationId: null })
    ).rejects.toThrow('Cloud Agent parent authority denied');
  });

  it('rejects a callback chat from another organization', async () => {
    const { workspace, seed } = fixture();
    seed.current!.metadata.identity.orgId = 'org-fixture';
    seed.current!.authorization = { ...authorization(), organizationId: 'org-fixture' };
    await expect(
      workspace.authorizeChat({
        chatSessionId: siblingSessionId,
        expectedOrganizationId: 'other-org',
      })
    ).rejects.toThrow('Cloud Agent parent authority denied');
    await expect(
      workspace.authorizeChat({
        chatSessionId: siblingSessionId,
        expectedOrganizationId: 'org-fixture',
      })
    ).resolves.toMatchObject({ worktreeId, organizationId: 'org-fixture' });
  });

  it('rejects a callback chat for a workspace without a worktree', async () => {
    const { workspace, seed } = fixture();
    delete seed.current!.metadata.workspace;
    await expect(
      workspace.authorizeChat({ chatSessionId: siblingSessionId, expectedOrganizationId: null })
    ).rejects.toThrow('Cloud Agent parent authority denied');
  });

  it('records, pages and forgets direct children idempotently', async () => {
    const { workspace } = fixture();
    const ids = [
      'workspace_32345678-1234-4234-8234-123456789abc',
      'workspace_42345678-1234-4234-8234-123456789abc',
    ];
    for (const id of ids) await workspace.recordChild({ cloudAgentSessionId: id });
    await workspace.recordChild({ cloudAgentSessionId: ids[0], initialMessageId: 'msg_replay' });
    const first = await workspace.listChildren({ limit: 2 });
    expect(first.sessions.map(entry => entry.cloudAgentSessionId)).toEqual([
      childSessionId,
      ids[0],
    ]);
    expect(first.sessions[1]).not.toHaveProperty('initialMessageId');
    const second = await workspace.listChildren({ limit: 2, cursor: first.nextCursor });
    expect(second).toEqual({ sessions: [{ cloudAgentSessionId: ids[1] }] });
    await workspace.forgetChild(ids[1]);
    await expect(workspace.listChildren({ limit: 5 })).resolves.toMatchObject({
      sessions: [{ cloudAgentSessionId: childSessionId }, { cloudAgentSessionId: ids[0] }],
    });
    await expect(
      workspace.recordChild({ cloudAgentSessionId: workspaceSessionId })
    ).rejects.toThrow();
  });

  it('validates an optional authority while listing children', async () => {
    const { workspace } = fixture();
    const issued = await workspace.issueMcpGrant(binding);
    const authority = CloudAgentAuthoritySchema.parse(scopeOf(issued?.token));
    await expect(workspace.listChildren({ authority, limit: 5 })).resolves.toEqual({
      sessions: [{ cloudAgentSessionId: childSessionId, initialMessageId: 'msg_initial' }],
    });
    await expect(
      workspace.listChildren({
        authority: { ...authority, authorizationId: crypto.randomUUID() },
        limit: 5,
      })
    ).rejects.toThrow('Cloud Agent parent authority denied');
    renew.mockRejectedValueOnce(new RuntimeAuthorizationRevokedError());
    await expect(workspace.listChildren({ authority, limit: 5 })).rejects.toThrow(
      'Cloud Agent parent authority denied'
    );
  });

  it('persists verified lineage in a batch and lists it as lineage verified', async () => {
    const { workspace, storage } = fixture();
    const issued = await workspace.issueMcpGrant(binding);
    const authority = CloudAgentAuthoritySchema.parse(scopeOf(issued?.token));
    await expect(
      workspace.recordVerifiedChildren({
        authority,
        children: [
          {
            cloudAgentSessionId: childSessionId,
            initialMessageId: 'msg_verified',
            worktreeId: childWorktreeId,
          },
        ],
      })
    ).resolves.toEqual({ success: true });
    expect(await storage.get(`child:${childSessionId}`)).toMatchObject({
      initialMessageId: 'msg_verified',
      worktreeId: childWorktreeId,
      verifiedLineage: {
        ownerId,
        organizationId: null,
        parentSessionId: workspaceSessionId,
      },
    });
    expect(await storage.get(`child_worktree:${childWorktreeId}:${childSessionId}`)).toBeDefined();
    await expect(workspace.listChildren({ limit: 5 })).resolves.toEqual({
      sessions: [
        {
          cloudAgentSessionId: childSessionId,
          initialMessageId: 'msg_verified',
          worktreeId: childWorktreeId,
          lineageVerified: true,
        },
      ],
    });
    // A replay hint never overwrites the verified entry.
    await workspace.recordChild({
      cloudAgentSessionId: childSessionId,
      initialMessageId: 'msg_unverified',
      worktreeId: 'worktree_old',
    });
    await expect(workspace.listChildren({ limit: 5 })).resolves.toMatchObject({
      sessions: [
        {
          cloudAgentSessionId: childSessionId,
          initialMessageId: 'msg_verified',
          worktreeId: childWorktreeId,
          lineageVerified: true,
        },
      ],
    });
  });

  it('records a freshly registered child as verified and lists it without child metadata RPCs', async () => {
    const { workspace, env } = fixture();
    const issued = await workspace.issueMcpGrant(binding);
    const authority = CloudAgentAuthoritySchema.parse(scopeOf(issued?.token));
    await workspace.forgetChild(childSessionId);
    const children = Array.from({ length: 50 }, (_, index) => {
      const hex = index.toString(16).padStart(12, '0');
      return {
        cloudAgentSessionId: `workspace_bbbbbbbb-bbbb-4bbb-8bbb-${hex}`,
        initialMessageId: `msg_${String(index).padStart(26, '0')}`,
        worktreeId: `worktree_bbbbbbbb-bbbb-4bbb-8bbb-${hex}`,
      };
    });
    for (const child of children) {
      await workspace.recordChild({ ...child, authority });
    }

    const childMetadata = vi.fn().mockRejectedValue(new Error('unexpected child metadata RPC'));
    const listEnv = {
      ...env,
      CLOUD_AGENT_WORKSPACE: {
        idFromName: (name: string) => name,
        get: () => workspace,
      },
      SANDBOX_SESSION: {
        idFromName: (name: string) => name,
        get: () => ({ getMetadata: childMetadata }),
      },
    } as unknown as Env;
    resolveCurrentSessionsAccessMock.mockResolvedValue(
      new Map(
        children.map(child => [
          child.cloudAgentSessionId,
          { kiloSessionId: `kilo_${child.cloudAgentSessionId}`, organizationId: null },
        ])
      )
    );

    await expect(
      listCloudAgentChildSessions({ env: listEnv, authority, limit: 50 })
    ).resolves.toEqual({ sessions: children });
    expect(childMetadata).not.toHaveBeenCalled();
    expect(resolveCurrentSessionsAccessMock).toHaveBeenCalledExactlyOnceWith({
      env: listEnv,
      kiloUserId: ownerId,
      cloudAgentSessionIds: children.map(child => child.cloudAgentSessionId),
      expectedOrganizationId: null,
    });
    const listed = await workspace.listChildren({ limit: 50 });
    expect(listed.sessions).toContainEqual(
      expect.objectContaining({
        cloudAgentSessionId: children[0]?.cloudAgentSessionId,
        initialMessageId: children[0]?.initialMessageId,
        worktreeId: children[0]?.worktreeId,
        lineageVerified: true,
      })
    );
  });

  it('rejects a mismatched verified child authority without writing or indexing it', async () => {
    for (const mismatch of [
      { ownerId: 'other-user' },
      { parentSessionId: siblingSessionId },
      { organizationId: 'other-organization' },
      { authorizationId: '33333333-3333-4333-8333-333333333333' },
    ]) {
      const { workspace, storage } = fixture();
      const issued = await workspace.issueMcpGrant(binding);
      const authority = CloudAgentAuthoritySchema.parse(scopeOf(issued?.token));
      await expect(
        workspace.recordChild({
          cloudAgentSessionId: childChatSessionId,
          worktreeId: childWorktreeId,
          authority: { ...authority, ...mismatch },
        })
      ).rejects.toThrow('Cloud Agent parent authority denied');
      expect(await storage.get(`child:${childChatSessionId}`)).toBeUndefined();
      expect(
        await storage.get(`child_worktree:${childWorktreeId}:${childChatSessionId}`)
      ).toBeUndefined();
    }
  });

  it('upgrades an unverified hint once, while replays never overwrite canonical verified data', async () => {
    const { workspace, storage } = fixture();
    const issued = await workspace.issueMcpGrant(binding);
    const authority = CloudAgentAuthoritySchema.parse(scopeOf(issued?.token));
    const staleWorktreeId = 'worktree_32345678-1234-4234-8234-123456789abc';
    await workspace.recordChild({
      cloudAgentSessionId: childChatSessionId,
      initialMessageId: 'msg_hint',
      worktreeId: staleWorktreeId,
    });
    await workspace.recordChild({
      cloudAgentSessionId: childChatSessionId,
      initialMessageId: 'msg_created',
      worktreeId: childWorktreeId,
      authority,
    });
    expect(
      await storage.get(`child_worktree:${staleWorktreeId}:${childChatSessionId}`)
    ).toBeUndefined();
    expect(
      await storage.get(`child_worktree:${childWorktreeId}:${childChatSessionId}`)
    ).toMatchObject({
      initialMessageId: 'msg_created',
      worktreeId: childWorktreeId,
    });

    await workspace.recordChild({
      cloudAgentSessionId: childChatSessionId,
      initialMessageId: 'msg_conflict',
      worktreeId: staleWorktreeId,
    });
    await workspace.recordChild({
      cloudAgentSessionId: childChatSessionId,
      initialMessageId: 'msg_conflict',
      worktreeId: staleWorktreeId,
      authority,
    });
    const listed = await workspace.listChildren({ limit: 5 });
    expect(listed.sessions).toContainEqual({
      cloudAgentSessionId: childChatSessionId,
      initialMessageId: 'msg_created',
      worktreeId: childWorktreeId,
      lineageVerified: true,
    });
  });

  it('updates the worktree index and deletes the stale key when verified worktree changes', async () => {
    const { workspace, storage } = fixture();
    const issued = await workspace.issueMcpGrant(binding);
    const authority = CloudAgentAuthoritySchema.parse(scopeOf(issued?.token));
    const staleWorktreeId = 'worktree_32345678-1234-4234-8234-123456789abc';
    await workspace.recordChild({
      cloudAgentSessionId: childChatSessionId,
      worktreeId: staleWorktreeId,
    });
    await workspace.recordVerifiedChildren({
      authority,
      children: [
        {
          cloudAgentSessionId: childChatSessionId,
          worktreeId: childWorktreeId,
        },
      ],
    });
    expect(
      await storage.get(`child_worktree:${staleWorktreeId}:${childChatSessionId}`)
    ).toBeUndefined();
    expect(
      await storage.get(`child_worktree:${childWorktreeId}:${childChatSessionId}`)
    ).toMatchObject({ worktreeId: childWorktreeId });
    expect(await storage.get(`child:${childChatSessionId}`)).toMatchObject({
      worktreeId: childWorktreeId,
      verifiedLineage: {
        ownerId,
        organizationId: null,
        parentSessionId: workspaceSessionId,
      },
    });
  });

  it('rejects a mismatched verified lineage authority without writing', async () => {
    const { workspace, storage } = fixture();
    const issued = await workspace.issueMcpGrant(binding);
    const authority = CloudAgentAuthoritySchema.parse(scopeOf(issued?.token));
    const mismatches = [
      { ownerId: 'other-user' },
      { parentSessionId: siblingSessionId },
      { organizationId: 'other-organization' },
    ];
    for (const mismatch of mismatches) {
      await expect(
        workspace.recordVerifiedChildren({
          authority: { ...authority, ...mismatch },
          children: [{ cloudAgentSessionId: childSessionId }],
        })
      ).rejects.toThrow('Cloud Agent parent authority denied');
    }
    expect(await storage.get(`child:${childSessionId}`)).not.toHaveProperty('verifiedLineage');
  });

  it('skips children removed from the registry and refuses a deleted workspace', async () => {
    const { workspace, storage } = fixture();
    const issued = await workspace.issueMcpGrant(binding);
    const authority = CloudAgentAuthoritySchema.parse(scopeOf(issued?.token));
    await workspace.forgetChild(childSessionId);
    await expect(
      workspace.recordVerifiedChildren({
        authority,
        children: [{ cloudAgentSessionId: childSessionId }],
      })
    ).resolves.toEqual({ success: true });
    expect(await storage.get(`child:${childSessionId}`)).toBeUndefined();

    await workspace.markDeleted();
    await expect(
      workspace.recordVerifiedChildren({
        authority,
        children: [{ cloudAgentSessionId: childSessionId }],
      })
    ).rejects.toThrow('Cloud Agent parent authority denied');
    expect([...storage.values.keys()]).toEqual(['deleted']);
  });

  it('lists persisted lineage as unverified when it does not match the stored authority', async () => {
    const { workspace, storage } = fixture();
    await workspace.describe();
    await storage.put(`child:${childSessionId}`, {
      createdAt: Date.now(),
      verifiedLineage: {
        ownerId,
        organizationId: null,
        parentSessionId: siblingSessionId,
      },
    });
    await expect(workspace.listChildren({ limit: 5 })).resolves.toEqual({
      sessions: [{ cloudAgentSessionId: childSessionId }],
    });
  });
});

describe('workspace-first establishment', () => {
  const organizationId = '44444444-4444-4444-8444-444444444444';

  it('records identity without granting authority, delegation or child launch', async () => {
    const { workspace, seed } = fixture();
    // A workspace created before its first chat has no anchor chat to adopt.
    seed.current = null;
    await expect(
      workspace.establishFromWorkspace({
        ownerId,
        organizationId: null,
        worktreeId,
      })
    ).resolves.toBe('established');

    await expect(workspace.describe()).resolves.toEqual({
      state: 'unestablished',
      authorizationId: null,
      worktreeId,
      organizationId: null,
      delegationExpiresAt: null,
    });
    await expect(workspace.issueMcpGrant(binding)).resolves.toBeUndefined();
    await expect(workspace.listChildren({ limit: 5 })).rejects.toThrow(
      'Cloud Agent parent authority denied'
    );
    await expect(
      workspace.authorizeChild({
        authority: {
          version: 1,
          ownerId,
          parentSessionId: workspaceSessionId,
          organizationId: null,
          authorizationId,
          expiresAt: Math.floor(now.getTime() / 1000) + 3600,
        },
        childSessionId,
      })
    ).rejects.toThrow('Cloud Agent parent authority denied');
  });

  it('is idempotent and refuses a different identity', async () => {
    const { workspace, storage } = fixture();
    const principal = { ownerId, organizationId: null, worktreeId };
    await expect(workspace.establishFromWorkspace(principal)).resolves.toBe('established');
    await expect(workspace.establishFromWorkspace(principal)).resolves.toBe('unchanged');
    await expect(workspace.establishFromWorkspace({ ...principal, organizationId })).resolves.toBe(
      'denied'
    );
    await expect(
      workspace.establishFromWorkspace({
        ...principal,
        worktreeId: 'worktree_22345678-1234-4234-8234-123456789abc',
      })
    ).resolves.toBe('denied');
    expect(await storage.get('identity')).toMatchObject({
      ownerId,
      organizationId: null,
      worktreeId,
    });
  });

  it('refuses adoption when the first chat is from another scope', async () => {
    const { workspace, seed } = fixture();
    await workspace.establishFromWorkspace({ ownerId, organizationId, worktreeId });
    expect(seed.current).not.toBeNull();

    await expect(workspace.describe()).resolves.toMatchObject({
      state: 'unestablished',
      worktreeId,
      organizationId,
    });
    await expect(workspace.issueMcpGrant({ ...binding, organizationId })).resolves.toBeUndefined();
  });

  it('deletes a workspace that never established an authority, repeatedly', async () => {
    const { workspace, seed, storage } = fixture();
    seed.current = null;
    await expect(workspace.describe()).resolves.toMatchObject({ state: 'unestablished' });
    await workspace.markDeleted();
    await expect(workspace.describe()).resolves.toMatchObject({ state: 'deleted' });
    const tombstone = await storage.get('deleted');
    await workspace.markDeleted();
    expect(await storage.get('deleted')).toEqual(tombstone);
    expect(await storage.get('authority')).toBeUndefined();
    expect(await storage.get('identity')).toBeUndefined();
  });
});

describe('workspace authority read batching and caching', () => {
  it('batches multi-key authority reads into a single storage get', async () => {
    const { workspace, storage } = fixture();
    const get = vi.spyOn(storage, 'get');

    await expect(
      workspace.establishFromWorkspace({ ownerId, organizationId: null, worktreeId })
    ).resolves.toBe('established');
    expect(get).toHaveBeenCalledTimes(1);
    expect(get).toHaveBeenCalledWith(['deleted', 'identity', 'authority']);

    get.mockClear();
    await workspace.markDeleted();
    expect(get).toHaveBeenCalledTimes(1);
    expect(get).toHaveBeenCalledWith(['deleted', 'identity', 'authority']);
  });

  it('serves warm authority reads from cache and batches renewal checks', async () => {
    const { workspace, storage } = fixture();
    const issued = await workspace.issueMcpGrant(binding);
    const authority = CloudAgentAuthoritySchema.parse(scopeOf(issued?.token));
    const get = vi.spyOn(storage, 'get');

    await workspace.describe();
    expect(get).not.toHaveBeenCalled();

    await workspace.assertAuthority(authority);
    expect(get).toHaveBeenCalledTimes(1);
    expect(get).toHaveBeenCalledWith(['authority', 'deleted']);
  });

  it('keeps expiration checks live while the authority record is cached', async () => {
    const { workspace, seed, storage } = fixture();
    seed.current!.authorization = authorization({
      delegationExpiresAt: new Date(now.getTime() + 1000).toISOString(),
    });
    await workspace.issueMcpGrant(binding);
    vi.setSystemTime(now.getTime() + 2000);

    const get = vi.spyOn(storage, 'get');
    await expect(workspace.describe()).resolves.toMatchObject({ state: 'expired' });
    expect(get).not.toHaveBeenCalled();

    await expect(
      workspace.reauthorize({
        expectedAuthorizationId: authorizationId,
        runtimeAuthorizationSeal: await freshSeal(),
      })
    ).resolves.toEqual({ status: 'renewed' });
    expect(get).toHaveBeenCalledTimes(2);
    expect(get).toHaveBeenNthCalledWith(1, ['authority', 'deleted']);
    expect(get).toHaveBeenNthCalledWith(2, ['authority', 'deleted']);

    get.mockClear();
    await expect(workspace.describe()).resolves.toMatchObject({
      state: 'active',
      authorizationId: '32345678-1234-4234-8234-123456789abc',
    });
    expect(get).not.toHaveBeenCalled();
  });

  it('invalidates the memoized authority when a binding check revokes it', async () => {
    const { workspace, storage } = fixture();
    const issued = await workspace.issueMcpGrant(binding);
    renew.mockRejectedValueOnce(new RuntimeAuthorizationRevokedError());

    await expect(workspace.assertAuthority(scopeOf(issued?.token))).rejects.toThrow(
      'Cloud Agent parent authority denied'
    );
    const get = vi.spyOn(storage, 'get');
    await expect(workspace.describe()).resolves.toMatchObject({ state: 'revoked' });
    expect(get).not.toHaveBeenCalled();
  });

  it('invalidates the memoized authority synchronously on deletion', async () => {
    const { workspace, storage } = fixture();
    await workspace.issueMcpGrant(binding);
    await workspace.markDeleted();

    const get = vi.spyOn(storage, 'get');
    await expect(workspace.describe()).resolves.toMatchObject({ state: 'deleted' });
    await expect(workspace.issueMcpGrant(binding)).resolves.toBeUndefined();
    expect(get).not.toHaveBeenCalled();
  });

  it('rereads storage after the authority cache TTL expires', async () => {
    const { workspace, storage } = fixture();
    await workspace.issueMcpGrant(binding);
    const get = vi.spyOn(storage, 'get');

    await workspace.describe();
    expect(get).not.toHaveBeenCalled();

    vi.setSystemTime(now.getTime() + 60_000 + 1);
    await storage.put('deleted', { deletedAt: Date.now() });
    await expect(workspace.describe()).resolves.toMatchObject({ state: 'deleted' });
    expect(get).toHaveBeenCalledWith(['deleted', 'authority', 'unadoptable_until']);
  });

  it('memoizes child worktree index readiness after the first observation', async () => {
    const { workspace, storage, getMetadata } = fixture();
    const issued = await workspace.issueMcpGrant(binding);
    const authority = CloudAgentAuthoritySchema.parse(scopeOf(issued?.token));
    await workspace.recordChild({
      cloudAgentSessionId: childChatSessionId,
      worktreeId: childWorktreeId,
    });
    getMetadata.mockImplementation(async id =>
      id === childChatSessionId ? childMetadata(id) : null
    );
    const get = vi.spyOn(storage, 'get');

    await expect(workspace.assertStackTarget(authority, childWorktreeId)).resolves.toBeUndefined();
    await expect(workspace.assertStackTarget(authority, childWorktreeId)).resolves.toBeUndefined();
    const flagReads = get.mock.calls.filter(([key]) => key === 'child_worktree_index_ready');
    expect(flagReads).toHaveLength(1);
  });

  it('rechecks the tombstone after a batched authorization read', async () => {
    const { workspace, storage } = fixture();
    const issued = await workspace.issueMcpGrant(binding);
    const authority = CloudAgentAuthoritySchema.parse(scopeOf(issued?.token));
    const read = storage.get.bind(storage);
    const paused = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    let pausing = true;
    vi.spyOn(storage, 'get').mockImplementation(async key => {
      const value = await read(key);
      if (pausing && Array.isArray(key) && key.join(',') === 'authority,deleted') {
        pausing = false;
        paused.resolve();
        await resume.promise;
      }
      return value;
    });

    const checking = workspace.assertAuthority(authority);
    await paused.promise;
    await workspace.markDeleted();
    resume.resolve();
    await expect(checking).rejects.toThrow('Cloud Agent parent authority denied');
  });

  it('does not cache a batched authority read that raced with deletion', async () => {
    const { workspace, storage } = fixture();
    await workspace.issueMcpGrant(binding);
    vi.setSystemTime(now.getTime() + 60_000 + 1);
    const read = storage.get.bind(storage);
    const paused = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    let pausing = true;
    const readSpy = vi.spyOn(storage, 'get').mockImplementation(async key => {
      const value = await read(key);
      if (
        pausing &&
        Array.isArray(key) &&
        key.join(',') === 'deleted,authority,unadoptable_until'
      ) {
        pausing = false;
        paused.resolve();
        await resume.promise;
      }
      return value;
    });

    const describing = workspace.describe();
    await paused.promise;
    await workspace.markDeleted();
    resume.resolve();
    await expect(describing).resolves.toMatchObject({ state: 'deleted' });
    readSpy.mockRestore();

    const get = vi.spyOn(storage, 'get');
    await expect(workspace.describe()).resolves.toMatchObject({ state: 'deleted' });
    await expect(workspace.issueMcpGrant(binding)).resolves.toBeUndefined();
    expect(get).not.toHaveBeenCalled();
  });

  it('does not cache an adoption read that raced with deletion', async () => {
    const { workspace, storage } = fixture();
    const read = storage.get.bind(storage);
    const paused = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    let pausing = true;
    const readSpy = vi.spyOn(storage, 'get').mockImplementation(async key => {
      const value = await read(key);
      if (pausing && Array.isArray(key) && key.join(',') === 'deleted,authority,identity') {
        pausing = false;
        paused.resolve();
        await resume.promise;
      }
      return value;
    });

    const describing = workspace.describe();
    await paused.promise;
    await workspace.markDeleted();
    resume.resolve();
    await expect(describing).resolves.toMatchObject({ state: 'deleted' });
    readSpy.mockRestore();

    const get = vi.spyOn(storage, 'get');
    await expect(workspace.issueMcpGrant(binding)).resolves.toBeUndefined();
    expect(get).not.toHaveBeenCalled();
  });

  it('does not overwrite an invalidation queued after the batch snapshot is produced', async () => {
    const { workspace, storage } = fixture();
    await workspace.issueMcpGrant(binding);
    vi.setSystemTime(now.getTime() + 60_000 + 1);

    const read = storage.get.bind(storage);
    const paused = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const markDeletedDone = Promise.withResolvers<void>();
    let pauseDeletionRead = false;
    const getSpy = vi.spyOn(storage, 'get').mockImplementation(async key => {
      if (
        pauseDeletionRead &&
        Array.isArray(key) &&
        key.join(',') === 'deleted,identity,authority'
      ) {
        pauseDeletionRead = false;
        paused.resolve();
        await resume.promise;
      }
      return read(key);
    });

    const readKey = storage.kv.get;
    let armed = true;
    const kvGet = vi.spyOn(storage.kv, 'get').mockImplementation((key: string) => {
      const value = readKey(key);
      if (armed && key === 'deleted') {
        armed = false;
        pauseDeletionRead = true;
        void Promise.resolve().then(() =>
          workspace.markDeleted().then(() => markDeletedDone.resolve())
        );
      }
      return value;
    });

    const describing = workspace.describe();
    await paused.promise;
    await describing;

    await expect(workspace.describe()).resolves.toMatchObject({ state: 'deleted' });
    await expect(workspace.issueMcpGrant(binding)).resolves.toBeUndefined();

    resume.resolve();
    await markDeletedDone.promise;
    kvGet.mockRestore();
    getSpy.mockRestore();

    const get = vi.spyOn(storage, 'get');
    await expect(workspace.describe()).resolves.toMatchObject({ state: 'deleted' });
    expect(get).not.toHaveBeenCalled();
  });
});
