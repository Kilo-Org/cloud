import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { stopDetailsSchema, usageContextSchema } from './contracts';
import {
  getBillingContext,
  setBillingContext,
  updateBillingContext,
  usageContextFromBillingContext,
  writeBillingContext,
  type BillingContext,
  type BillingContextStorage,
} from './context';

const BILLING_CONTEXT_KEY = 'container-usage:billing-context:v1';

const nMinus1BillingContextSchema = usageContextSchema
  .extend({
    startEpochMs: z.number().int().nonnegative().finite(),
    generation: z.uuid(),
    measurementStarted: z.boolean(),
    nextSeq: z.number().int().positive().max(2_147_483_647).default(1),
    usageMeasuredAtMs: z.number().int().nonnegative().finite(),
    stoppedObservedAtMs: z.number().int().nonnegative().finite().optional(),
    pendingHeartbeat: z
      .object({
        seq: z.number().int().positive().finite(),
        usageSinceLast: z.number().int().nonnegative().max(2_147_483_647),
        measuredAtMs: z.number().int().nonnegative().finite(),
      })
      .strict()
      .optional(),
    pendingStop: stopDetailsSchema
      .extend({
        seq: z.number().int().positive().max(2_147_483_647),
        usageSinceLast: z.number().int().nonnegative().max(2_147_483_647),
        measuredAtMs: z.number().int().nonnegative().finite(),
      })
      .strict()
      .optional(),
  })
  .strict();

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

  it('enforces the shared sequence bounds on pending heartbeats', async () => {
    const storage = memoryStorage();
    const context = await setBillingContext(storage, input);

    await expect(
      updateBillingContext(storage, {
        ...context,
        pendingHeartbeat: { seq: 2_147_483_648, usageSinceLast: 1, measuredAtMs: 1_000 },
      })
    ).rejects.toThrow();
    await updateBillingContext(storage, {
      ...context,
      pendingHeartbeat: { seq: 2_147_483_647, usageSinceLast: 1, measuredAtMs: 1_000 },
    });
    expect((await getBillingContext(storage))?.pendingHeartbeat?.seq).toBe(2_147_483_647);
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

  it('reads an N-1 v1 record that omits defaulted nextSeq', async () => {
    const storage = memoryStorage();
    const legacyRecord = {
      service: input.service,
      instanceId: input.instanceId,
      startEpochMs: input.startEpochMs,
      sku: input.sku,
      subject: input.subject,
      actor: input.actor,
      generation: '11111111-1111-4111-8111-111111111111',
      measurementStarted: false,
      usageMeasuredAtMs: 123,
    };
    await storage.put(BILLING_CONTEXT_KEY, legacyRecord);

    const parsed = await getBillingContext(storage);

    expect(parsed).toMatchObject({
      generation: legacyRecord.generation,
      nextSeq: 1,
    });
    expect(parsed?.pendingHeartbeat).toBeUndefined();
    expect(parsed?.pendingStop).toBeUndefined();
    expect(nMinus1BillingContextSchema.parse(parsed)).toMatchObject(legacyRecord);
  });

  it('reads N+1 additive fields and preserves them across same-generation updates', async () => {
    const storage = memoryStorage();
    const botInput = {
      ...input,
      actor: { type: 'bot' as const, id: 'bot-1' },
      onBehalfOf: input.subject,
    };
    const created = await setBillingContext(storage, botInput);
    const nPlusOne = {
      ...created,
      futureTopLevel: { version: 2 },
      subject: { ...created.subject, futureSubject: 'subject-extra' },
      actor: { ...created.actor, futureActor: 'actor-extra' },
      onBehalfOf: { ...botInput.onBehalfOf, futureOnBehalfOf: 'on-behalf-of-extra' },
      pendingHeartbeat: {
        seq: 1,
        usageSinceLast: 0,
        measuredAtMs: 123,
        futureHeartbeat: 'heartbeat-extra',
      },
      pendingStop: {
        seq: 1,
        usageSinceLast: 0,
        measuredAtMs: 123,
        reason: 'exit' as const,
        futureStop: 'stop-extra',
      },
    };
    await storage.put(BILLING_CONTEXT_KEY, nPlusOne);

    const parsed = await getBillingContext(storage);
    expect(parsed).toMatchObject(nPlusOne);

    const usage = usageContextFromBillingContext(parsed!);
    expect(usage).toMatchObject({
      service: botInput.service,
      instanceId: botInput.instanceId,
      sku: botInput.sku,
      subject: input.subject,
      actor: botInput.actor,
      onBehalfOf: input.subject,
    });
    expect(Object.keys(usage.subject).sort()).toEqual(['id', 'type']);
    expect(Object.keys(usage.actor).sort()).toEqual(['id', 'type']);
    expect(Object.keys(usage.onBehalfOf!).sort()).toEqual(['id', 'type']);

    const { futureTopLevel: _futureTopLevel, ...withoutAdditiveTopLevel } = nPlusOne;
    await updateBillingContext(storage, withoutAdditiveTopLevel as BillingContext);

    const afterSameGenerationUpdate = await getBillingContext(storage);
    expect(afterSameGenerationUpdate).toMatchObject({
      futureTopLevel: { version: 2 },
      subject: { futureSubject: 'subject-extra' },
      actor: { futureActor: 'actor-extra' },
      onBehalfOf: { futureOnBehalfOf: 'on-behalf-of-extra' },
      pendingHeartbeat: { futureHeartbeat: 'heartbeat-extra' },
      pendingStop: { futureStop: 'stop-extra' },
    });

    await updateBillingContext(storage, {
      ...withoutAdditiveTopLevel,
      generation: '22222222-2222-4222-8222-222222222222',
    } as BillingContext);
    const afterGenerationChange = await storage.get<Record<string, unknown>>(BILLING_CONTEXT_KEY);
    expect(afterGenerationChange).not.toHaveProperty('futureTopLevel');
  });

  it('writes an already-loaded context without re-reading storage', async () => {
    const storage = memoryStorage();
    const created = await setBillingContext(storage, input);
    const loaded = (await getBillingContext(storage))!;
    const get = vi.spyOn(storage, 'get');

    await writeBillingContext(storage, { ...loaded, nextSeq: 2 });

    expect(get).not.toHaveBeenCalled();
    expect(await getBillingContext(storage)).toMatchObject({
      generation: created.generation,
      nextSeq: 2,
    });
  });

  it('writes standard v1 records that remain parseable by an N-1 strict reader', async () => {
    const storage = memoryStorage();
    const created = await setBillingContext(storage, input);
    await updateBillingContext(storage, {
      ...created,
      nextSeq: 2,
      pendingHeartbeat: { seq: 2, usageSinceLast: 10, measuredAtMs: 1_000 },
      pendingStop: { seq: 2, usageSinceLast: 10, measuredAtMs: 1_000, reason: 'exit' },
    });

    const stored = await storage.get(BILLING_CONTEXT_KEY);
    expect(nMinus1BillingContextSchema.parse(stored)).toMatchObject({
      service: input.service,
      instanceId: input.instanceId,
      startEpochMs: input.startEpochMs,
      nextSeq: 2,
      measurementStarted: false,
      pendingHeartbeat: { seq: 2, usageSinceLast: 10, measuredAtMs: 1_000 },
      pendingStop: { seq: 2, usageSinceLast: 10, measuredAtMs: 1_000, reason: 'exit' },
    });
  });
});
