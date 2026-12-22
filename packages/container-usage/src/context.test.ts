import { describe, expect, it } from 'vitest';
import {
  getBillingContext,
  setBillingContext,
  updateBillingContext,
  usageContextFromBillingContext,
  type BillingContextStorage,
} from './context';

function memoryStorage(): BillingContextStorage {
  const values = new Map<string, unknown>();
  return {
    get: async <T>(key: string) => values.get(key) as T | undefined,
    put: async (key, value) => {
      values.set(key, value);
    },
    delete: async key => values.delete(key),
  };
}

const input = {
  service: 'cloud-agent-next',
  instanceId: 'instance-1',
  startEpochMs: 123,
  sku: 'cloud-agent-next:Sandbox',
  subject: { type: 'user' as const, id: 'user-1' },
  actor: { type: 'user' as const, id: 'user-1' },
};

describe('billing context', () => {
  it('preserves active interval state when provisioning retries', async () => {
    const storage = memoryStorage();
    const initial = await setBillingContext(storage, input);
    await updateBillingContext(storage, {
      ...initial,
      nextSeq: 2,
      pendingHeartbeat: { seq: 2, usageSinceLast: 10, measuredAtMs: 1_000 },
    });

    const retried = await setBillingContext(storage, input);

    expect(retried).toEqual(await getBillingContext(storage));
    expect(retried).toMatchObject({
      generation: initial.generation,
      nextSeq: 2,
      pendingHeartbeat: { seq: 2, usageSinceLast: 10 },
    });
  });

  it('enforces the shared stop exit-code bounds on pending stops', async () => {
    const storage = memoryStorage();
    const context = await setBillingContext(storage, input);
    const pendingStop = { seq: 1, usageSinceLast: 1, measuredAtMs: 1_000, reason: 'exit' as const };

    await expect(
      updateBillingContext(storage, {
        ...context,
        pendingStop: { ...pendingStop, exitCode: 256 },
      })
    ).rejects.toThrow();
    await updateBillingContext(storage, {
      ...context,
      pendingStop: { ...pendingStop, exitCode: 255 },
    });
    expect((await getBillingContext(storage))?.pendingStop?.exitCode).toBe(255);
  });

  it('keeps workspace attribution through the durable interval', async () => {
    const storage = memoryStorage();
    const workspace = await setBillingContext(storage, {
      ...input,
      workspaceId: 'worktree_11111111-1111-4111-8111-111111111111',
      metadata: { origin: 'sandbox-v1' },
    });
    expect(workspace.workspaceId).toBe('worktree_11111111-1111-4111-8111-111111111111');
    expect(workspace.sessionId).toBeUndefined();
    expect(await getBillingContext(storage)).toMatchObject({
      workspaceId: 'worktree_11111111-1111-4111-8111-111111111111',
    });
    expect(usageContextFromBillingContext(workspace)).toMatchObject({
      workspaceId: 'worktree_11111111-1111-4111-8111-111111111111',
      metadata: { origin: 'sandbox-v1' },
    });
  });

  it('refuses a context that carries both a session and a workspace', async () => {
    const storage = memoryStorage();
    await expect(
      setBillingContext(storage, {
        ...input,
        sessionId: 'workspace_22222222-2222-4222-8222-222222222222',
        workspaceId: 'worktree_11111111-1111-4111-8111-111111111111',
      })
    ).rejects.toThrow();
  });

  it('rejects attribution changes within the same interval', async () => {
    const storage = memoryStorage();
    await setBillingContext(storage, input);

    await expect(
      setBillingContext(storage, { ...input, sku: 'cloud-agent-next:SandboxSmall' })
    ).rejects.toThrow('cannot change within an active interval');
  });
});
