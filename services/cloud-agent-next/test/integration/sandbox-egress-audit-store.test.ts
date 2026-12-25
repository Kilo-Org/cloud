import {
  buildEgressAuditRequest,
  GetEgressAuditResponseSchema,
} from '@kilocode/worker-utils/egress-audit';
import { EgressAuditStore } from '../../src/sandbox-containers/egress-audit.js';
import { env, reset, runInDurableObject } from 'cloudflare:test';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { egressAuditStore } from '../../src/egress/sandbox-egress.js';
import type { EgressAuditRequest } from '../../src/shared/egress-audit.js';
import {
  CurrentSessionMetadataSchema,
  type SessionMetadata,
} from '../../src/persistence/session-metadata.js';
import type { TRPCContext } from '../../src/types.js';
import type { SandboxContainers } from '../../src/sandbox-containers/SandboxContainers.js';

const access = vi.hoisted(() => ({ query: vi.fn() }));
vi.mock('@kilocode/db/client', () => ({ getWorkerDb: vi.fn(() => ({})) }));
vi.mock('@kilocode/worker-utils/cloud-agent-session-access', () => ({
  queryAccessibleCloudAgentSession: access.query,
}));

const { appRouter } = await import('../../src/router.js');

// A logical sandbox of a provider without a Containers allocation (for example AWS).
const logicalSandboxId = 'ses-egress-store-0001';

function request(decision: EgressAuditRequest['decision']): EgressAuditRequest {
  return {
    requestId: crypto.randomUUID(),
    allocationRef: 'alloc-0001',
    timestamp: '2026-11-14T12:00:00.000Z',
    method: 'GET',
    hostname: 'example.com',
    protocol: 'https:',
    port: 443,
    decision,
  };
}

/**
 * Puts a stopped fake container on the store object and returns its `start`.
 * `SandboxContainers` starts a container only through `ctx.container.start`.
 */
async function watchContainerStart(store: DurableObjectStub<SandboxContainers>) {
  const start = vi.fn();
  await runInDurableObject(store, async (_instance, state) => {
    Object.defineProperty(state, 'container', {
      configurable: true,
      value: { running: false, start },
    });
  });
  return start;
}

afterEach(async () => {
  vi.unstubAllGlobals();
  await reset();
});

describe('egress audit store of a logical sandbox', () => {
  it('preserves connection scope after storage reload and stores request rows in the historical shape', async () => {
    const store = egressAuditStore(env, { logicalSandboxId });
    const legacy = await store.recordEgressRequest(request('allowed'));
    const connection = await store.recordEgressRequest(
      buildEgressAuditRequest({
        ...request('allowed'),
        scope: 'connection',
        method: 'CONNECT',
        url: new URL('https://example.com/private?token=secret'),
      })
    );
    const http = await store.recordEgressRequest(
      buildEgressAuditRequest({
        ...request('denied'),
        method: 'POST',
        url: new URL('https://example.com/private?token=secret'),
      })
    );
    const page = await runInDurableObject(store, async (_instance, state) => {
      const reloaded = new EgressAuditStore(state.storage);
      return GetEgressAuditResponseSchema.parse(await reloaded.getEgressAudit());
    });
    expect(page.records).toEqual([legacy, connection, http]);
    expect(page.records.map(row => row.scope)).toEqual([undefined, 'connection', undefined]);
    expect(JSON.stringify(page)).not.toMatch(/private|token|secret/);
  });

  it('stores rows and starts no container, sets no alarm and writes nothing else', async () => {
    const store = egressAuditStore(env, { logicalSandboxId });
    const start = await watchContainerStart(store);
    const allowed = await store.recordEgressRequest(request('allowed'));
    const denied = await store.recordEgressRequest(request('denied'));
    await expect(store.getEgressAudit()).resolves.toEqual({
      records: [allowed, denied],
      nextCursor: null,
    });

    const sameObject = egressAuditStore(env, {
      containerId: env.SANDBOX_CONTAINERS.idFromName(logicalSandboxId).toString(),
    });
    await expect(sameObject.getEgressAudit()).resolves.toEqual({
      records: [allowed, denied],
      nextCursor: null,
    });

    expect(start).not.toHaveBeenCalled();
    await runInDurableObject(store, async (_instance, state) => {
      await expect(state.storage.getAlarm()).resolves.toBeNull();
      expect((await state.storage.list()).size).toBe(0);
      const rows = state.storage.sql
        .exec<{ request_id: string } & Record<string, SqlStorageValue>>(
          'SELECT request_id FROM egress_audit_records ORDER BY id'
        )
        .toArray();
      expect(rows.map(row => row.request_id)).toEqual([allowed.requestId, denied.requestId]);
      const meta = state.storage.sql
        .exec<{ key: string } & Record<string, SqlStorageValue>>(
          'SELECT key FROM egress_audit_meta ORDER BY key'
        )
        .toArray();
      expect(meta.map(row => row.key)).toEqual([
        'last_id',
        'legacy_migrated',
        'oldest_committed_at_ms',
        'oldest_id',
        'row_count',
      ]);
    });
  });

  it('reads the rows of a restricted AWS session through the real audit handler', async () => {
    const sandboxId = 'ses-0123456789abcdef0123456789abcdef0123456789abcdef';
    const userId = 'oauth/google:audit-owner';
    const sessionId = 'workspace_12345678-1234-4234-9234-123456789abc';
    access.query.mockResolvedValue({ kiloSessionId: 'kilo_root', organizationId: null });
    const metadata: SessionMetadata = CurrentSessionMetadataSchema.parse({
      metadataSchemaVersion: 2,
      identity: { userId, sessionId },
      auth: { kiloSessionId: 'kilo_root' },
      workspace: {
        sandboxId,
        sandboxProvider: 'aws-ec2',
        sandboxProviderBinding: {
          kind: 'aws-ec2',
          source: {
            kind: 'byoc',
            organizationId: '11111111-1111-4111-8111-111111111111',
            credentialId: '22222222-2222-4222-8222-222222222222',
          },
        },
        egressMode: 'allowlist',
        egressAllowlist: ['example.com'],
        egressAudit: true,
      },
      lifecycle: { version: 1, timestamp: 1 },
    });
    const store = egressAuditStore(env, { logicalSandboxId: sandboxId });
    const start = await watchContainerStart(store);
    const allowed = await store.recordEgressRequest(request('allowed'));
    const denied = await store.recordEgressRequest(request('denied'));

    const sessionStub = { getMetadata: async () => metadata };
    const context = {
      userId,
      authToken: 'synthetic-token',
      request: new Request('https://worker.test/trpc'),
      env: {
        ...env,
        HYPERDRIVE: { connectionString: 'postgresql://test' },
        SANDBOX_SESSION: { idFromName: (name: string) => name, get: () => sessionStub },
      },
    } as unknown as TRPCContext;
    await expect(
      appRouter.createCaller(context).getEgressAudit({ cloudAgentSessionId: sessionId })
    ).resolves.toEqual({ records: [allowed, denied], nextCursor: null });
    expect(access.query).toHaveBeenCalledOnce();

    expect(start).not.toHaveBeenCalled();
    await runInDurableObject(store, async (_instance, state) => {
      await expect(state.storage.getAlarm()).resolves.toBeNull();
      expect((await state.storage.list()).size).toBe(0);
      const rows = state.storage.sql
        .exec<{ request_id: string } & Record<string, SqlStorageValue>>(
          'SELECT request_id FROM egress_audit_records ORDER BY id'
        )
        .toArray();
      expect(rows.map(row => row.request_id)).toEqual([allowed.requestId, denied.requestId]);
    });
  });
});
