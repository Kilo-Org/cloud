import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import type { Container } from '@cloudflare/containers';
import {
  ContainerUsageAdmissionError,
  ContainerUsageClient,
  ContainerUsageContractError,
} from './client';
import {
  getBillingContext,
  setBillingContext,
  updateBillingContext,
  type BillingContext,
  type BillingContextStorage,
} from './context';
import type { ContainerUsageRpcMethods, HeartbeatAck, RecordAck } from './contracts';
import { stopDetailsSchema, usageContextSchema } from './contracts';
import { BILLING_HEARTBEAT_CALLBACK, installBillingHeartbeat } from './heartbeat';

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

function usageClient(verdict: 'continue' | 'warn' | 'stop'): ContainerUsageClient {
  const rpc: ContainerUsageRpcMethods = {
    recordStart: async input => ({
      success: true,
      ack: {
        intervalId: `${input.instanceId}:${input.startEpochMs}`,
        durable: 'pg',
        dedup: false,
      },
    }),
    recordHeartbeat: async input => ({
      intervalId: `${input.instanceId}:${input.startEpochMs}`,
      durable: 'pg',
      dedup: false,
      budget: { verdict },
    }),
    recordStop: async input => ({
      intervalId: `${input.instanceId}:${input.startEpochMs}`,
      durable: 'pg',
      dedup: false,
    }),
  };
  return new ContainerUsageClient(rpc, { service: 'cloud-agent-next' });
}

async function storedContext(storage: BillingContextStorage): Promise<void> {
  await setBillingContext(storage, {
    service: 'cloud-agent-next',
    instanceId: 'instance-1',
    startEpochMs: 123,
    sku: 'cloud-agent-next:Sandbox',
    subject: { type: 'user', id: 'user-1' },
    actor: { type: 'user', id: 'user-1' },
  });
}

describe('installBillingHeartbeat', () => {
  it('reschedules when liveness is unknown', async () => {
    const storage = memoryStorage();
    await storedContext(storage);
    const schedule = vi.fn(async () => ({
      taskId: 'task-1',
      callback: BILLING_HEARTBEAT_CALLBACK,
      payload: '',
      type: 'delayed' as const,
      time: Date.now(),
      delayInSeconds: 300,
    }));
    const controller = installBillingHeartbeat(
      {
        deleteSchedules: vi.fn(),
        getState: vi.fn(async () => {
          throw new Error('state unavailable');
        }),
        schedule: schedule as Container['schedule'],
      },
      { client: usageClient('continue'), storage, enforceBudgetStop: vi.fn() }
    );

    await expect(controller.billingHeartbeatTick()).rejects.toThrow('state unavailable');
    expect(schedule).toHaveBeenCalledWith(300, BILLING_HEARTBEAT_CALLBACK, expect.any(String));
  });

  it('installs the scheduled callback on the container instance', async () => {
    const storage = memoryStorage();
    await storedContext(storage);
    const container = {
      deleteSchedules: vi.fn(),
      getState: vi.fn(),
      schedule: vi.fn(async function (this: Record<string, unknown>, _when, callback) {
        if (typeof this[callback] !== 'function') throw new Error(`${callback} is not installed`);
        return {
          taskId: 'task-1',
          callback,
          payload: undefined,
          type: 'delayed' as const,
          time: Date.now(),
          delayInSeconds: 300,
        };
      }) as Container['schedule'],
    };
    const controller = installBillingHeartbeat(container, {
      client: usageClient('continue'),
      storage,
      enforceBudgetStop: vi.fn(),
    });

    await expect(controller.scheduleHeartbeat()).resolves.toBeUndefined();
    expect(Object.hasOwn(container, BILLING_HEARTBEAT_CALLBACK)).toBe(true);
  });

  it('does not mark measurement started when initial scheduling fails', async () => {
    const storage = memoryStorage();
    await storedContext(storage);
    const controller = installBillingHeartbeat(
      {
        deleteSchedules: vi.fn(),
        getState: vi.fn(),
        schedule: vi.fn(async () => {
          throw new Error('schedule unavailable');
        }) as Container['schedule'],
      },
      { client: usageClient('continue'), storage, enforceBudgetStop: vi.fn() }
    );

    await expect(controller.scheduleHeartbeat()).rejects.toThrow('schedule unavailable');
    expect((await getBillingContext(storage))?.measurementStarted).toBe(false);
  });

  it('keeps a stopped-state probe scheduled until stop is durably acknowledged', async () => {
    const storage = memoryStorage();
    await storedContext(storage);
    const schedule = vi.fn();
    const enforceBudgetStop = vi.fn(async () => undefined);
    const controller = installBillingHeartbeat(
      {
        deleteSchedules: vi.fn(),
        getState: vi.fn(async () => ({ status: 'running' as const, lastChange: Date.now() })),
        schedule: schedule as Container['schedule'],
      },
      { client: usageClient('stop'), storage, enforceBudgetStop }
    );

    await controller.billingHeartbeatTick();
    expect(enforceBudgetStop).toHaveBeenCalledWith(
      { verdict: 'stop' },
      expect.objectContaining({ startEpochMs: 123 })
    );
    expect(schedule).toHaveBeenCalledWith(300, BILLING_HEARTBEAT_CALLBACK, expect.any(String));
  });

  it.each(['stop', 'warn'] as const)('surfaces a failed budget %s action', async verdict => {
    const storage = memoryStorage();
    await storedContext(storage);
    const error = new Error('budget action failed');
    const budgetAction = vi.fn(async () => {
      throw error;
    });
    const schedule = vi.fn();
    const controller = installBillingHeartbeat(
      {
        deleteSchedules: vi.fn(),
        getState: vi.fn(async () => ({ status: 'running' as const, lastChange: Date.now() })),
        schedule: schedule as Container['schedule'],
      },
      {
        client: usageClient(verdict),
        storage,
        enforceBudgetStop: budgetAction,
        onBudgetWarning: budgetAction,
      }
    );

    await expect(controller.billingHeartbeatTick()).rejects.toBe(error);
    expect(budgetAction).toHaveBeenCalledOnce();
    expect(schedule).toHaveBeenCalledTimes(1);
    expect(schedule).toHaveBeenCalledWith(300, BILLING_HEARTBEAT_CALLBACK, expect.any(String));
    expect((await getBillingContext(storage))?.nextSeq).toBe(2);
  });

  it('retries the recovery reschedule when a nested reschedule fails after cancelling the alarm', async () => {
    const storage = memoryStorage();
    await storedContext(storage);
    const client = usageClient('stop');
    vi.spyOn(client, 'recordStop').mockRejectedValueOnce(new Error('stop timed out'));
    const scheduleError = new Error('schedule unavailable');
    const schedule = vi
      .fn()
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(scheduleError)
      .mockResolvedValueOnce(undefined);
    const controller = installBillingHeartbeat(
      {
        deleteSchedules: vi.fn(),
        getState: vi.fn(async () => ({ status: 'running' as const, lastChange: Date.now() })),
        schedule: schedule as Container['schedule'],
      },
      {
        client,
        storage,
        enforceBudgetStop: vi.fn(async () => undefined),
      }
    );

    await expect(controller.billingHeartbeatTick()).rejects.toBe(scheduleError);
    expect(schedule).toHaveBeenCalledTimes(3);
  });

  it('reschedules after a failed tick when an earlier alarm had armed the heartbeat', async () => {
    const storage = memoryStorage();
    await storedContext(storage);
    const schedule = vi.fn();
    const warningError = new Error('warning failed');
    const controller = installBillingHeartbeat(
      {
        deleteSchedules: vi.fn(),
        getState: vi.fn(async () => ({ status: 'running' as const, lastChange: Date.now() })),
        schedule: schedule as Container['schedule'],
      },
      {
        client: usageClient('warn'),
        storage,
        enforceBudgetStop: vi.fn(async () => undefined),
        onBudgetWarning: vi.fn(async () => {
          throw warningError;
        }),
      }
    );

    await controller.scheduleHeartbeat();
    expect(schedule).toHaveBeenCalledTimes(1);
    await expect(controller.billingHeartbeatTick()).rejects.toBe(warningError);
    expect(schedule).toHaveBeenCalledTimes(2);
  });

  it.each(['stop verdict', 'unreadable verdict'])(
    'defers stop delivery after a %s',
    async verdict => {
      const storage = memoryStorage();
      await storedContext(storage);
      const client = usageClient('stop');
      if (verdict === 'unreadable verdict') {
        vi.spyOn(client, 'recordHeartbeat').mockRejectedValueOnce(
          new ContainerUsageContractError('recordHeartbeat', new Error('invalid ack'))
        );
      }
      const recordStop = vi
        .spyOn(client, 'recordStop')
        .mockRejectedValueOnce(new Error('stop timed out'));
      const enforceBudgetStop = vi.fn();
      const schedule = vi.fn();
      const controller = installBillingHeartbeat(
        {
          deleteSchedules: vi.fn(),
          getState: vi.fn(async () => ({ status: 'running' as const, lastChange: Date.now() })),
          schedule: schedule as Container['schedule'],
        },
        { client, storage, enforceBudgetStop }
      );

      await expect(controller.billingHeartbeatTick()).resolves.toBeUndefined();
      expect(enforceBudgetStop).toHaveBeenCalledOnce();
      expect((await getBillingContext(storage))?.pendingStop).toMatchObject({ seq: 2 });
      expect(schedule).toHaveBeenCalledWith(300, BILLING_HEARTBEAT_CALLBACK, expect.any(String));

      await expect(controller.billingHeartbeatTick()).resolves.toBeUndefined();
      expect(recordStop).toHaveBeenCalledTimes(2);
      expect(recordStop.mock.calls[1]).toEqual(recordStop.mock.calls[0]);
      expect(await getBillingContext(storage)).toBeUndefined();
    }
  );

  it('surfaces a failed post-ack write and keeps the pending heartbeat', async () => {
    const storage = memoryStorage();
    await storedContext(storage);
    const error = new Error('heartbeat acknowledgement write failed');
    const put = storage.put;
    vi.spyOn(storage, 'put').mockImplementation(async (key, value) => {
      if ((value as BillingContext).nextSeq === 2) throw error;
      await put(key, value);
    });
    const controller = installBillingHeartbeat(
      {
        deleteSchedules: vi.fn(),
        getState: vi.fn(async () => ({ status: 'running' as const, lastChange: Date.now() })),
        schedule: vi.fn() as Container['schedule'],
      },
      { client: usageClient('continue'), storage, enforceBudgetStop: vi.fn() }
    );

    await expect(controller.billingHeartbeatTick()).rejects.toBe(error);
    expect((await getBillingContext(storage))?.pendingHeartbeat?.seq).toBe(1);
  });

  it('surfaces a failed stop acknowledgement cleanup without cancelling the alarm', async () => {
    const storage = memoryStorage();
    await storedContext(storage);
    const error = new Error('billing context cleanup failed');
    vi.spyOn(storage, 'delete').mockRejectedValue(error);
    const deleteSchedules = vi.fn();
    const controller = installBillingHeartbeat(
      {
        deleteSchedules,
        getState: vi.fn(async () => ({ status: 'stopped' as const, lastChange: Date.now() })),
        schedule: vi.fn() as Container['schedule'],
      },
      { client: usageClient('continue'), storage, enforceBudgetStop: vi.fn() }
    );

    await expect(controller.billingHeartbeatTick()).rejects.toBe(error);
    expect(deleteSchedules).not.toHaveBeenCalled();
    expect((await getBillingContext(storage))?.pendingStop).toBeDefined();
  });

  it('treats an unreadable heartbeat verdict as a budget stop and settles the generation', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_000);
    try {
      const storage = memoryStorage();
      await storedContext(storage);
      const recordHeartbeat = vi.fn<ContainerUsageRpcMethods['recordHeartbeat']>(async () => ({
        intervalId: 'instance-1:123',
        durable: 'pg',
        dedup: false,
        // Violates the budget contract: a stop verdict must not report a
        // negative balance.
        budget: { verdict: 'stop', remainingMicrodollars: -1 },
      }));
      const recordStop = vi.fn<ContainerUsageRpcMethods['recordStop']>(async input => ({
        intervalId: `${input.instanceId}:${input.startEpochMs}`,
        durable: 'pg',
        dedup: false,
      }));
      const client = new ContainerUsageClient(
        {
          recordStart: async () => ({
            success: true,
            ack: { intervalId: 'instance-1:123', durable: 'pg', dedup: false },
          }),
          recordHeartbeat,
          recordStop,
        },
        { service: 'cloud-agent-next', retry: { attempts: 1 } }
      );
      const enforceBudgetStop = vi.fn(async () => undefined);
      const controller = installBillingHeartbeat(
        {
          deleteSchedules: vi.fn(),
          getState: vi.fn(async () => ({ status: 'running' as const, lastChange: Date.now() })),
          schedule: vi.fn() as Container['schedule'],
        },
        { client, storage, enforceBudgetStop }
      );

      await controller.billingHeartbeatTick();

      expect(enforceBudgetStop).toHaveBeenCalledWith(
        { verdict: 'stop' },
        expect.objectContaining({ startEpochMs: 123 }),
        'BILLING_UNAVAILABLE'
      );
      expect(recordStop).toHaveBeenCalledOnce();
      expect(await getBillingContext(storage)).toBeUndefined();
    } finally {
      now.mockRestore();
    }
  });

  it('advances past an unreadable verdict without resending the settled sequence', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_000);
    try {
      const storage = memoryStorage();
      await storedContext(storage);
      const context = await getBillingContext(storage);
      if (!context) throw new Error('Expected billing context');
      await updateBillingContext(storage, {
        ...context,
        pendingHeartbeat: { seq: 1, usageSinceLast: 4, measuredAtMs: 5_000 },
      });
      const recordHeartbeat = vi.fn<ContainerUsageRpcMethods['recordHeartbeat']>(async () => ({
        intervalId: 'instance-1:123',
        durable: 'pg',
        dedup: false,
        budget: { verdict: 'stop', remainingMicrodollars: -5 },
      }));
      const client = new ContainerUsageClient(
        {
          recordStart: async () => ({
            success: true,
            ack: { intervalId: 'instance-1:123', durable: 'pg', dedup: false },
          }),
          recordHeartbeat,
          recordStop: async () => ({
            intervalId: 'instance-1:123',
            durable: 'pg',
            dedup: false,
          }),
        },
        { service: 'cloud-agent-next', retry: { attempts: 3, initialDelayMs: 0 } }
      );
      const controller = installBillingHeartbeat(
        {
          deleteSchedules: vi.fn(),
          getState: vi.fn(async () => ({ status: 'running' as const, lastChange: Date.now() })),
          schedule: vi.fn() as Container['schedule'],
        },
        { client, storage, deferBudgetStopFinalSettlement: true, enforceBudgetStop: vi.fn() }
      );

      await controller.billingHeartbeatTick();

      // One delivery, no retry loop over the same sequence.
      expect(recordHeartbeat).toHaveBeenCalledOnce();
      expect(recordHeartbeat.mock.calls[0]?.[0].seq).toBe(1);
      const advanced = await getBillingContext(storage);
      expect(advanced?.nextSeq).toBe(2);
      expect(advanced?.pendingHeartbeat).toBeUndefined();
      expect(advanced?.usageMeasuredAtMs).toBe(5_000);
    } finally {
      now.mockRestore();
    }
  });

  it('keeps the default controller behavior of settling immediately after a budget stop', async () => {
    const storage = memoryStorage();
    await storedContext(storage);
    const recordStop = vi.fn<ContainerUsageRpcMethods['recordStop']>(async input => ({
      intervalId: `${input.instanceId}:${input.startEpochMs}`,
      durable: 'pg',
      dedup: false,
    }));
    const client = new ContainerUsageClient(
      {
        recordStart: async () => ({
          success: true,
          ack: { intervalId: 'instance-1:123', durable: 'pg', dedup: false },
        }),
        recordHeartbeat: async () => ({
          intervalId: 'instance-1:123',
          durable: 'pg',
          dedup: false,
          budget: { verdict: 'stop' },
        }),
        recordStop,
      },
      { service: 'gastown' }
    );
    const controller = installBillingHeartbeat(
      {
        deleteSchedules: vi.fn(),
        getState: vi.fn(async () => ({ status: 'running' as const, lastChange: Date.now() })),
        schedule: vi.fn() as Container['schedule'],
      },
      { client, storage, enforceBudgetStop: vi.fn() }
    );

    await controller.billingHeartbeatTick();

    expect(recordStop).toHaveBeenCalledOnce();
    expect(await getBillingContext(storage)).toBeUndefined();
  });

  it('defers budget-stop settlement when the producer owns physical shutdown', async () => {
    const storage = memoryStorage();
    await storedContext(storage);
    const recordStop = vi.fn<ContainerUsageRpcMethods['recordStop']>(async input => ({
      intervalId: `${input.instanceId}:${input.startEpochMs}`,
      durable: 'pg',
      dedup: false,
    }));
    const client = new ContainerUsageClient(
      {
        recordStart: async () => ({
          success: true,
          ack: { intervalId: 'instance-1:123', durable: 'pg', dedup: false },
        }),
        recordHeartbeat: async () => ({
          intervalId: 'instance-1:123',
          durable: 'pg',
          dedup: false,
          budget: { verdict: 'stop' },
        }),
        recordStop,
      },
      { service: 'cloud-agent-next' }
    );
    const controller = installBillingHeartbeat(
      {
        deleteSchedules: vi.fn(),
        getState: vi.fn(async () => ({ status: 'running' as const, lastChange: Date.now() })),
        schedule: vi.fn() as Container['schedule'],
      },
      {
        client,
        storage,
        deferBudgetStopFinalSettlement: true,
        enforceBudgetStop: vi.fn(),
      }
    );

    await controller.billingHeartbeatTick();

    expect(recordStop).not.toHaveBeenCalled();
    expect(await getBillingContext(storage)).toBeDefined();
  });

  it('defers stopped-state closure when the producer owns an authoritative stop hook', async () => {
    const storage = memoryStorage();
    await storedContext(storage);
    const schedule = vi.fn();
    const recordStop = vi.fn<ContainerUsageRpcMethods['recordStop']>(async input => ({
      intervalId: `${input.instanceId}:${input.startEpochMs}`,
      durable: 'pg',
      dedup: false,
    }));
    const client = new ContainerUsageClient(
      {
        recordStart: async () => ({
          success: true,
          ack: { intervalId: 'instance-1:123', durable: 'pg', dedup: false },
        }),
        recordHeartbeat: async () => ({
          intervalId: 'instance-1:123',
          durable: 'pg',
          dedup: false,
          budget: { verdict: 'continue' },
        }),
        recordStop,
      },
      { service: 'cloud-agent-next' }
    );
    const controller = installBillingHeartbeat(
      {
        deleteSchedules: vi.fn(),
        getState: vi.fn(async () => ({
          status: 'stopped_with_code' as const,
          lastChange: Date.now(),
          exitCode: 17,
        })),
        schedule: schedule as Container['schedule'],
      },
      { client, storage, stopOnStoppedState: false, enforceBudgetStop: vi.fn() }
    );

    await controller.billingHeartbeatTick();

    expect(recordStop).not.toHaveBeenCalled();
    expect(await getBillingContext(storage)).toBeDefined();
    expect(schedule).toHaveBeenCalledWith(300, BILLING_HEARTBEAT_CALLBACK, expect.any(String));
  });

  it('closes a repeatedly stopped generation after the deferred stale grace', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_000);
    try {
      const storage = memoryStorage();
      await storedContext(storage);
      const recordStop = vi.fn<ContainerUsageRpcMethods['recordStop']>(async input => ({
        intervalId: `${input.instanceId}:${input.startEpochMs}`,
        durable: 'pg',
        dedup: false,
      }));
      const client = new ContainerUsageClient(
        {
          recordStart: async () => ({
            success: true,
            ack: { intervalId: 'instance-1:123', durable: 'pg', dedup: false },
          }),
          recordHeartbeat: async () => ({
            intervalId: 'instance-1:123',
            durable: 'pg',
            dedup: false,
            budget: { verdict: 'continue' },
          }),
          recordStop,
        },
        { service: 'cloud-agent-next' }
      );
      const controller = installBillingHeartbeat(
        {
          deleteSchedules: vi.fn(),
          getState: vi.fn(async () => ({ status: 'stopped' as const, lastChange: Date.now() })),
          schedule: vi.fn() as Container['schedule'],
        },
        {
          client,
          storage,
          stopOnStoppedState: false,
          stoppedStateGraceSeconds: 900,
          enforceBudgetStop: vi.fn(),
        }
      );

      now.mockReturnValue(10_000);
      await controller.billingHeartbeatTick();
      expect(recordStop).not.toHaveBeenCalled();
      expect((await getBillingContext(storage))?.stoppedObservedAtMs).toBe(10_000);

      now.mockReturnValue(910_000);
      await controller.billingHeartbeatTick();

      expect(recordStop).toHaveBeenCalledWith(
        expect.objectContaining({ reason: 'runtime_signal', usageSinceLast: 9 })
      );
      expect(await getBillingContext(storage)).toBeUndefined();
    } finally {
      now.mockRestore();
    }
  });

  it('uses the container transition time when stopped state is detected late', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_000);
    try {
      const storage = memoryStorage();
      await storedContext(storage);
      const recordStop = vi.fn<ContainerUsageRpcMethods['recordStop']>(async input => ({
        intervalId: `${input.instanceId}:${input.startEpochMs}`,
        durable: 'pg',
        dedup: false,
      }));
      const client = new ContainerUsageClient(
        {
          recordStart: async () => ({
            success: true,
            ack: { intervalId: 'instance-1:123', durable: 'pg', dedup: false },
          }),
          recordHeartbeat: async () => ({
            intervalId: 'instance-1:123',
            durable: 'pg',
            dedup: false,
            budget: { verdict: 'continue' },
          }),
          recordStop,
        },
        { service: 'cloud-agent-next' }
      );
      const controller = installBillingHeartbeat(
        {
          deleteSchedules: vi.fn(),
          getState: vi.fn(async () => ({ status: 'stopped' as const, lastChange: 2_000 })),
          schedule: vi.fn() as Container['schedule'],
        },
        {
          client,
          storage,
          stopOnStoppedState: false,
          stoppedStateGraceSeconds: 900,
          enforceBudgetStop: vi.fn(),
        }
      );

      now.mockReturnValue(10_000);
      await controller.billingHeartbeatTick();
      expect((await getBillingContext(storage))?.stoppedObservedAtMs).toBe(2_000);
      now.mockReturnValue(902_000);
      await controller.billingHeartbeatTick();

      expect(recordStop).toHaveBeenCalledWith(
        expect.objectContaining({ reason: 'runtime_signal', usageSinceLast: 1 })
      );
    } finally {
      now.mockRestore();
    }
  });

  it('delivers a pending heartbeat before the final stop remainder', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_000);
    try {
      const storage = memoryStorage();
      await storedContext(storage);
      const context = await getBillingContext(storage);
      if (!context) throw new Error('Expected billing context');
      await updateBillingContext(storage, {
        ...context,
        pendingHeartbeat: { seq: 1, usageSinceLast: 4, measuredAtMs: 5_000 },
      });
      const recordHeartbeat = vi.fn<ContainerUsageRpcMethods['recordHeartbeat']>(async input => ({
        intervalId: `${input.instanceId}:${input.startEpochMs}`,
        durable: 'pg',
        dedup: false,
        budget: { verdict: 'continue' },
      }));
      const recordStop = vi.fn<ContainerUsageRpcMethods['recordStop']>(async input => ({
        intervalId: `${input.instanceId}:${input.startEpochMs}`,
        durable: 'pg',
        dedup: false,
      }));
      const client = new ContainerUsageClient(
        {
          recordStart: async () => ({
            success: true,
            ack: { intervalId: 'instance-1:123', durable: 'pg', dedup: false },
          }),
          recordHeartbeat,
          recordStop,
        },
        { service: 'cloud-agent-next' }
      );
      const controller = installBillingHeartbeat(
        {
          deleteSchedules: vi.fn(),
          getState: vi.fn(),
          schedule: vi.fn() as Container['schedule'],
        },
        { client, storage, enforceBudgetStop: vi.fn() }
      );

      await controller.persistStop({ reason: 'exit', exitCode: 0 }, 7_000);
      await controller.recordStop({ reason: 'exit', exitCode: 0 }, 7_000);

      expect(recordHeartbeat).toHaveBeenCalledWith(
        expect.objectContaining({ seq: 1, usageSinceLast: 4 })
      );
      expect(recordStop).toHaveBeenCalledWith(
        expect.objectContaining({ seq: 2, usageSinceLast: 2, reason: 'exit' })
      );
      expect(recordHeartbeat.mock.invocationCallOrder[0]).toBeLessThan(
        recordStop.mock.invocationCallOrder[0] ?? Number.POSITIVE_INFINITY
      );
    } finally {
      now.mockRestore();
    }
  });

  it('abandons a failed authoritative stop after its captured cutoff', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_000);
    try {
      const storage = memoryStorage();
      await storedContext(storage);
      const recordStop = vi.fn<ContainerUsageRpcMethods['recordStop']>(async () => {
        throw new Error('meter unavailable');
      });
      const client = new ContainerUsageClient(
        {
          recordStart: async () => ({
            success: true,
            ack: { intervalId: 'instance-1:123', durable: 'pg', dedup: false },
          }),
          recordHeartbeat: async () => ({
            intervalId: 'instance-1:123',
            durable: 'pg',
            dedup: false,
            budget: { verdict: 'continue' },
          }),
          recordStop,
        },
        { service: 'cloud-agent-next', retry: { attempts: 1 } }
      );
      const controller = installBillingHeartbeat(
        {
          deleteSchedules: vi.fn(),
          getState: vi.fn(),
          schedule: vi.fn() as Container['schedule'],
        },
        {
          client,
          storage,
          stoppedStateAbandonSeconds: 3_600,
          enforceBudgetStop: vi.fn(),
        }
      );
      await controller.persistStop({ reason: 'exit', exitCode: 1 }, 10_000);

      now.mockReturnValue(3_610_000);
      await controller.billingHeartbeatTick();

      expect(recordStop).toHaveBeenCalledOnce();
      expect(await getBillingContext(storage)).toBeUndefined();
    } finally {
      now.mockRestore();
    }
  });

  it('does not abandon a replacement generation after a pending-stop failure', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_000);
    try {
      const storage = memoryStorage();
      await storedContext(storage);
      let replacement: Awaited<ReturnType<typeof setBillingContext>> | undefined;
      const recordStop = vi.fn<ContainerUsageRpcMethods['recordStop']>(async () => {
        replacement = await setBillingContext(storage, {
          service: 'cloud-agent-next',
          instanceId: 'instance-1',
          startEpochMs: 456,
          sku: 'cloud-agent-next:Sandbox',
          subject: { type: 'user', id: 'user-1' },
          actor: { type: 'user', id: 'user-1' },
        });
        throw new Error('meter unavailable');
      });
      const deleteSchedules = vi.fn();
      const onGenerationClosed = vi.fn();
      const controller = installBillingHeartbeat(
        {
          deleteSchedules,
          getState: vi.fn(),
          schedule: vi.fn() as Container['schedule'],
        },
        {
          client: new ContainerUsageClient(
            {
              recordStart: async () => ({
                success: true,
                ack: { intervalId: 'instance-1:123', durable: 'pg', dedup: false },
              }),
              recordHeartbeat: async () => ({
                intervalId: 'instance-1:123',
                durable: 'pg',
                dedup: false,
                budget: { verdict: 'continue' },
              }),
              recordStop,
            },
            { service: 'cloud-agent-next', retry: { attempts: 1 } }
          ),
          storage,
          stoppedStateAbandonSeconds: 3_600,
          onGenerationClosed,
          enforceBudgetStop: vi.fn(),
        }
      );
      await controller.persistStop({ reason: 'exit', exitCode: 1 }, 10_000);

      now.mockReturnValue(3_610_000);
      await controller.billingHeartbeatTick();

      expect(await getBillingContext(storage)).toEqual(replacement);
      expect(deleteSchedules).not.toHaveBeenCalled();
      expect(onGenerationClosed).not.toHaveBeenCalled();
    } finally {
      now.mockRestore();
    }
  });

  it('abandons local stopped-state retries after the hard ceiling', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_000);
    try {
      const storage = memoryStorage();
      await storedContext(storage);
      const recordStop = vi.fn<ContainerUsageRpcMethods['recordStop']>(async () => {
        throw new Error('meter unavailable');
      });
      const client = new ContainerUsageClient(
        {
          recordStart: async () => ({
            success: true,
            ack: { intervalId: 'instance-1:123', durable: 'pg', dedup: false },
          }),
          recordHeartbeat: async () => ({
            intervalId: 'instance-1:123',
            durable: 'pg',
            dedup: false,
            budget: { verdict: 'continue' },
          }),
          recordStop,
        },
        { service: 'cloud-agent-next', retry: { attempts: 1 } }
      );
      const deleteSchedules = vi.fn();
      const controller = installBillingHeartbeat(
        {
          deleteSchedules,
          getState: vi.fn(async () => ({ status: 'stopped' as const, lastChange: Date.now() })),
          schedule: vi.fn() as Container['schedule'],
        },
        {
          client,
          storage,
          stopOnStoppedState: false,
          stoppedStateGraceSeconds: 900,
          stoppedStateAbandonSeconds: 3_600,
          enforceBudgetStop: vi.fn(),
        }
      );

      now.mockReturnValue(10_000);
      await controller.billingHeartbeatTick();
      now.mockReturnValue(3_610_000);
      await controller.billingHeartbeatTick();

      expect(recordStop).toHaveBeenCalledOnce();
      expect(await getBillingContext(storage)).toBeUndefined();
      expect(deleteSchedules).toHaveBeenCalledWith(BILLING_HEARTBEAT_CALLBACK);
    } finally {
      now.mockRestore();
    }
  });

  it('does not abandon a replacement generation after a stopped-state failure', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_000);
    try {
      const storage = memoryStorage();
      await storedContext(storage);
      let replacement: Awaited<ReturnType<typeof setBillingContext>> | undefined;
      const recordStop = vi.fn<ContainerUsageRpcMethods['recordStop']>(async () => {
        replacement = await setBillingContext(storage, {
          service: 'cloud-agent-next',
          instanceId: 'instance-1',
          startEpochMs: 456,
          sku: 'cloud-agent-next:Sandbox',
          subject: { type: 'user', id: 'user-1' },
          actor: { type: 'user', id: 'user-1' },
        });
        throw new Error('meter unavailable');
      });
      const deleteSchedules = vi.fn();
      const onGenerationClosed = vi.fn();
      const controller = installBillingHeartbeat(
        {
          deleteSchedules,
          getState: vi.fn(async () => ({ status: 'stopped' as const, lastChange: Date.now() })),
          schedule: vi.fn() as Container['schedule'],
        },
        {
          client: new ContainerUsageClient(
            {
              recordStart: async () => ({
                success: true,
                ack: { intervalId: 'instance-1:123', durable: 'pg', dedup: false },
              }),
              recordHeartbeat: async () => ({
                intervalId: 'instance-1:123',
                durable: 'pg',
                dedup: false,
                budget: { verdict: 'continue' },
              }),
              recordStop,
            },
            { service: 'cloud-agent-next', retry: { attempts: 1 } }
          ),
          storage,
          stopOnStoppedState: false,
          stoppedStateGraceSeconds: 900,
          stoppedStateAbandonSeconds: 3_600,
          onGenerationClosed,
          enforceBudgetStop: vi.fn(),
        }
      );

      now.mockReturnValue(10_000);
      await controller.billingHeartbeatTick();
      now.mockReturnValue(3_610_000);
      await controller.billingHeartbeatTick();

      expect(await getBillingContext(storage)).toEqual(replacement);
      expect(deleteSchedules).not.toHaveBeenCalled();
      expect(onGenerationClosed).not.toHaveBeenCalled();
    } finally {
      now.mockRestore();
    }
  });

  it('does not cancel the schedule before arming a normal running heartbeat tick', async () => {
    const storage = memoryStorage();
    await storedContext(storage);
    const deleteSchedules = vi.fn();
    const schedule = vi.fn();
    const controller = installBillingHeartbeat(
      {
        deleteSchedules,
        getState: vi.fn(async () => ({ status: 'running' as const, lastChange: Date.now() })),
        schedule: schedule as Container['schedule'],
      },
      { client: usageClient('continue'), storage, enforceBudgetStop: vi.fn() }
    );

    await controller.billingHeartbeatTick();

    expect(schedule).toHaveBeenCalledOnce();
    expect(schedule).toHaveBeenCalledWith(300, BILLING_HEARTBEAT_CALLBACK, expect.any(String));
    expect(deleteSchedules).not.toHaveBeenCalled();
  });

  it('settles a running heartbeat tick without re-reading the billing context', async () => {
    const storage = memoryStorage();
    await storedContext(storage);
    const get = vi.spyOn(storage, 'get');
    const controller = installBillingHeartbeat(
      {
        deleteSchedules: vi.fn(),
        getState: vi.fn(async () => ({ status: 'running' as const, lastChange: Date.now() })),
        schedule: vi.fn() as Container['schedule'],
      },
      { client: usageClient('continue'), storage, enforceBudgetStop: vi.fn() }
    );

    await controller.billingHeartbeatTick();

    expect(get).toHaveBeenCalledTimes(3);
  });

  it('settles a stopped-state tick without re-reading the billing context', async () => {
    const storage = memoryStorage();
    await storedContext(storage);
    const get = vi.spyOn(storage, 'get');
    const controller = installBillingHeartbeat(
      {
        deleteSchedules: vi.fn(),
        getState: vi.fn(async () => ({ status: 'stopped' as const, lastChange: Date.now() })),
        schedule: vi.fn() as Container['schedule'],
      },
      { client: usageClient('continue'), storage, enforceBudgetStop: vi.fn() }
    );

    await controller.billingHeartbeatTick();

    expect(get).toHaveBeenCalledTimes(3);
    expect(await getBillingContext(storage)).toBeUndefined();
  });

  it('persists a stop while an outbound heartbeat delivery is in flight', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_000);
    try {
      const storage = memoryStorage();
      await storedContext(storage);
      let resolveHeartbeat = (_ack: HeartbeatAck): void => undefined;
      const recordHeartbeat = vi.fn<ContainerUsageRpcMethods['recordHeartbeat']>(
        () =>
          new Promise(resolve => {
            resolveHeartbeat = resolve;
          })
      );
      const client = new ContainerUsageClient(
        {
          recordStart: async () => ({
            success: true,
            ack: { intervalId: 'instance-1:123', durable: 'pg', dedup: false },
          }),
          recordHeartbeat,
          recordStop: async () => ({ intervalId: 'instance-1:123', durable: 'pg', dedup: false }),
        },
        { service: 'cloud-agent-next' }
      );
      const controller = installBillingHeartbeat(
        {
          deleteSchedules: vi.fn(),
          getState: vi.fn(async () => ({ status: 'running' as const, lastChange: Date.now() })),
          schedule: vi.fn() as Container['schedule'],
        },
        { client, storage, enforceBudgetStop: vi.fn() }
      );

      const tick = controller.billingHeartbeatTick();
      await vi.waitFor(() => expect(recordHeartbeat).toHaveBeenCalledOnce());

      let stopSettled = false;
      const stop = controller.persistStop({ reason: 'exit', exitCode: 1 }, 4_000).then(context => {
        stopSettled = true;
        return context;
      });
      for (let index = 0; index < 50; index += 1) await Promise.resolve();
      expect(stopSettled).toBe(true);
      const persisted = await stop;
      expect(persisted?.pendingStop).toMatchObject({ seq: 2, reason: 'exit', exitCode: 1 });

      resolveHeartbeat({
        intervalId: 'instance-1:123',
        durable: 'pg',
        dedup: false,
        budget: { verdict: 'continue' },
      });
      await tick;

      const settled = await getBillingContext(storage);
      expect(settled?.nextSeq).toBe(2);
      expect(settled?.pendingHeartbeat).toBeUndefined();
      expect(settled?.pendingStop).toMatchObject({ seq: 2, reason: 'exit', exitCode: 1 });
    } finally {
      now.mockRestore();
    }
  });

  it('delivers a stop persisted while getState is in flight instead of writing a conflicting heartbeat', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_000);
    try {
      const storage = memoryStorage();
      await storedContext(storage);
      let resolveState = (_state: { status: 'running'; lastChange: number }): void => undefined;
      const getState = vi.fn(
        () =>
          new Promise<{ status: 'running'; lastChange: number }>(resolve => {
            resolveState = resolve;
          })
      );
      const recordHeartbeat = vi.fn<ContainerUsageRpcMethods['recordHeartbeat']>(async input => ({
        intervalId: `${input.instanceId}:${input.startEpochMs}`,
        durable: 'pg',
        dedup: false,
        budget: { verdict: 'continue' },
      }));
      const recordStop = vi.fn<ContainerUsageRpcMethods['recordStop']>(async input => ({
        intervalId: `${input.instanceId}:${input.startEpochMs}`,
        durable: 'pg',
        dedup: false,
      }));
      const client = new ContainerUsageClient(
        {
          recordStart: async () => ({
            success: true,
            ack: { intervalId: 'instance-1:123', durable: 'pg', dedup: false },
          }),
          recordHeartbeat,
          recordStop,
        },
        { service: 'cloud-agent-next' }
      );
      const controller = installBillingHeartbeat(
        {
          deleteSchedules: vi.fn(),
          getState,
          schedule: vi.fn() as Container['schedule'],
        },
        { client, storage, enforceBudgetStop: vi.fn() }
      );

      const tick = controller.billingHeartbeatTick();
      await vi.waitFor(() => expect(getState).toHaveBeenCalledOnce());
      const persisted = await controller.persistStop({ reason: 'exit', exitCode: 1 }, 4_000);
      const pendingStopSeq = persisted?.pendingStop?.seq;
      expect(pendingStopSeq).toBe(1);
      resolveState({ status: 'running', lastChange: Date.now() });
      await tick;

      expect(recordHeartbeat).not.toHaveBeenCalled();
      expect(recordStop).toHaveBeenCalledOnce();
      expect(recordStop).toHaveBeenCalledWith(
        expect.objectContaining({
          seq: pendingStopSeq,
          usageSinceLast: 3,
          reason: 'exit',
          exitCode: 1,
        })
      );
      expect(await getBillingContext(storage)).toBeUndefined();
    } finally {
      now.mockRestore();
    }
  });

  it('runs stop-delivery prerequisites before retrying a persisted stop', async () => {
    const storage = memoryStorage();
    await storedContext(storage);
    const beforeStopDelivery = vi.fn(async () => undefined);
    const recordStop = vi.fn<ContainerUsageRpcMethods['recordStop']>(async input => ({
      intervalId: `${input.instanceId}:${input.startEpochMs}`,
      durable: 'pg',
      dedup: false,
    }));
    const client = new ContainerUsageClient(
      {
        recordStart: async () => ({
          success: true,
          ack: { intervalId: 'instance-1:123', durable: 'pg', dedup: false },
        }),
        recordHeartbeat: async () => ({
          intervalId: 'instance-1:123',
          durable: 'pg',
          dedup: false,
          budget: { verdict: 'continue' },
        }),
        recordStop,
      },
      { service: 'cloud-agent-next' }
    );
    const controller = installBillingHeartbeat(
      {
        deleteSchedules: vi.fn(),
        getState: vi.fn(async () => ({ status: 'running' as const, lastChange: Date.now() })),
        schedule: vi.fn() as Container['schedule'],
      },
      { client, storage, beforeStopDelivery, enforceBudgetStop: vi.fn() }
    );
    await controller.persistStop({ reason: 'exit', exitCode: 9 });

    await controller.billingHeartbeatTick();

    expect(beforeStopDelivery).toHaveBeenCalledOnce();
    expect(beforeStopDelivery.mock.invocationCallOrder[0]).toBeLessThan(
      recordStop.mock.invocationCallOrder[0] ?? Number.POSITIVE_INFINITY
    );
  });

  it('immediately retries an unacknowledged heartbeat with the same segment payload', async () => {
    const storage = memoryStorage();
    await storedContext(storage);
    const recordHeartbeat = vi
      .fn<ContainerUsageRpcMethods['recordHeartbeat']>()
      .mockRejectedValueOnce(new Error('ack lost'))
      .mockResolvedValue({
        intervalId: 'instance-1:123',
        durable: 'pg',
        dedup: true,
        budget: { verdict: 'continue' },
      });
    const client = new ContainerUsageClient(
      {
        recordStart: async () => ({
          success: true,
          ack: { intervalId: 'instance-1:123', durable: 'pg', dedup: false },
        }),
        recordHeartbeat,
        recordStop: async () => ({ intervalId: 'instance-1:123', durable: 'pg', dedup: false }),
      },
      { service: 'cloud-agent-next' }
    );
    const schedule = vi.fn();
    const controller = installBillingHeartbeat(
      {
        deleteSchedules: vi.fn(),
        getState: vi.fn(async () => ({ status: 'healthy' as const, lastChange: Date.now() })),
        schedule: schedule as Container['schedule'],
      },
      { client, storage, enforceBudgetStop: vi.fn() }
    );

    await controller.billingHeartbeatTick();

    expect(recordHeartbeat).toHaveBeenCalledTimes(2);
    expect(recordHeartbeat.mock.calls[1]?.[0]).toEqual(recordHeartbeat.mock.calls[0]?.[0]);
    expect(schedule).toHaveBeenCalledOnce();
  });

  it('starts measuring usage when onStart schedules the heartbeat', async () => {
    const now = vi.spyOn(Date, 'now');
    try {
      now.mockReturnValue(1_000);
      const storage = memoryStorage();
      await storedContext(storage);
      const recordHeartbeat = vi.fn<ContainerUsageRpcMethods['recordHeartbeat']>(async input => ({
        intervalId: `${input.instanceId}:${input.startEpochMs}`,
        durable: 'pg',
        dedup: false,
        budget: { verdict: 'continue' },
      }));
      const client = new ContainerUsageClient(
        {
          recordStart: async () => ({
            success: true,
            ack: { intervalId: 'instance-1:123', durable: 'pg', dedup: false },
          }),
          recordHeartbeat,
          recordStop: async () => ({ intervalId: 'instance-1:123', durable: 'pg', dedup: false }),
        },
        { service: 'cloud-agent-next' }
      );
      const controller = installBillingHeartbeat(
        {
          deleteSchedules: vi.fn(),
          getState: vi.fn(async () => ({ status: 'healthy' as const, lastChange: Date.now() })),
          schedule: vi.fn() as Container['schedule'],
        },
        { client, storage, enforceBudgetStop: vi.fn() }
      );

      now.mockReturnValue(5_000);
      await controller.scheduleHeartbeat();
      now.mockReturnValue(8_000);
      await controller.billingHeartbeatTick();

      expect(recordHeartbeat).toHaveBeenCalledWith(expect.objectContaining({ usageSinceLast: 3 }));
    } finally {
      now.mockRestore();
    }
  });

  it('does not let late scheduling restore an abandoned generation', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_000);
    try {
      const storage = memoryStorage();
      await storedContext(storage);
      let resolveSchedule = (): void => undefined;
      const schedule = vi.fn(
        () =>
          new Promise(resolve => {
            resolveSchedule = () => resolve({});
          })
      );
      const recordStop = vi.fn<ContainerUsageRpcMethods['recordStop']>(async () => {
        throw new Error('meter unavailable');
      });
      const controller = installBillingHeartbeat(
        {
          deleteSchedules: vi.fn(),
          getState: vi.fn(),
          schedule: schedule as Container['schedule'],
        },
        {
          client: new ContainerUsageClient(
            {
              recordStart: async () => ({
                success: true,
                ack: { intervalId: 'instance-1:123', durable: 'pg', dedup: false },
              }),
              recordHeartbeat: async () => ({
                intervalId: 'instance-1:123',
                durable: 'pg',
                dedup: false,
                budget: { verdict: 'continue' },
              }),
              recordStop,
            },
            { service: 'cloud-agent-next', retry: { attempts: 1 } }
          ),
          storage,
          stoppedStateAbandonSeconds: 3_600,
          enforceBudgetStop: vi.fn(),
        }
      );
      await controller.persistStop({ reason: 'exit', exitCode: 1 }, 1_000);
      const scheduling = controller.scheduleHeartbeat();
      await vi.waitFor(() => expect(schedule).toHaveBeenCalledOnce());

      now.mockReturnValue(3_601_000);
      await controller.billingHeartbeatTick();
      const replacement = await setBillingContext(storage, {
        service: 'cloud-agent-next',
        instanceId: 'instance-1',
        startEpochMs: 456,
        sku: 'cloud-agent-next:Sandbox',
        subject: { type: 'user', id: 'user-1' },
        actor: { type: 'user', id: 'user-1' },
      });
      resolveSchedule();
      await scheduling;

      expect(await getBillingContext(storage)).toEqual(replacement);
    } finally {
      now.mockRestore();
    }
  });

  it('carries subsecond remainder into the next acknowledged heartbeat', async () => {
    const now = vi.spyOn(Date, 'now');
    try {
      now.mockReturnValue(1_000);
      const storage = memoryStorage();
      await storedContext(storage);
      const recordHeartbeat = vi.fn<ContainerUsageRpcMethods['recordHeartbeat']>(async input => ({
        intervalId: `${input.instanceId}:${input.startEpochMs}`,
        durable: 'pg',
        dedup: false,
        budget: { verdict: 'continue' },
      }));
      const client = new ContainerUsageClient(
        {
          recordStart: async input => ({
            success: true,
            ack: {
              intervalId: `${input.instanceId}:${input.startEpochMs}`,
              durable: 'pg',
              dedup: false,
            },
          }),
          recordHeartbeat,
          recordStop: async input => ({
            intervalId: `${input.instanceId}:${input.startEpochMs}`,
            durable: 'pg',
            dedup: false,
          }),
        },
        { service: 'cloud-agent-next' }
      );
      const controller = installBillingHeartbeat(
        {
          deleteSchedules: vi.fn(),
          getState: vi.fn(async () => ({ status: 'healthy' as const, lastChange: Date.now() })),
          schedule: vi.fn() as Container['schedule'],
        },
        { client, storage, enforceBudgetStop: vi.fn() }
      );

      await controller.scheduleHeartbeat();
      now.mockReturnValue(2_500);
      await controller.billingHeartbeatTick();
      now.mockReturnValue(3_100);
      await controller.billingHeartbeatTick();

      expect(recordHeartbeat).toHaveBeenNthCalledWith(
        1,
        expect.objectContaining({ usageSinceLast: 1 })
      );
      expect(recordHeartbeat).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({ usageSinceLast: 1 })
      );
    } finally {
      now.mockRestore();
    }
  });

  it('does not let a stale heartbeat acknowledgement overwrite a new interval', async () => {
    const storage = memoryStorage();
    await storedContext(storage);
    let resolveHeartbeat = (_result: HeartbeatAck): void => undefined;
    const recordHeartbeat = vi.fn<ContainerUsageRpcMethods['recordHeartbeat']>(
      () =>
        new Promise(resolve => {
          resolveHeartbeat = resolve;
        })
    );
    const client = new ContainerUsageClient(
      {
        recordStart: async () => ({
          success: true,
          ack: { intervalId: 'instance-1:123', durable: 'pg', dedup: false },
        }),
        recordHeartbeat,
        recordStop: async () => ({ intervalId: 'instance-1:123', durable: 'pg', dedup: false }),
      },
      { service: 'cloud-agent-next' }
    );
    const controller = installBillingHeartbeat(
      {
        deleteSchedules: vi.fn(),
        getState: vi.fn(async () => ({ status: 'running' as const, lastChange: Date.now() })),
        schedule: vi.fn() as Container['schedule'],
      },
      { client, storage, enforceBudgetStop: vi.fn() }
    );

    const tick = controller.billingHeartbeatTick();
    await vi.waitFor(() => expect(recordHeartbeat).toHaveBeenCalledOnce());
    const replacement = await setBillingContext(storage, {
      service: 'cloud-agent-next',
      instanceId: 'instance-1',
      startEpochMs: 456,
      sku: 'cloud-agent-next:Sandbox',
      subject: { type: 'user', id: 'user-1' },
      actor: { type: 'user', id: 'user-1' },
    });
    resolveHeartbeat({
      intervalId: 'instance-1:123',
      durable: 'pg',
      dedup: false,
      budget: { verdict: 'continue' },
    });
    await tick;

    expect(await getBillingContext(storage)).toEqual(replacement);
  });

  it('serializes overlapping heartbeat ticks', async () => {
    const storage = memoryStorage();
    await storedContext(storage);
    const resolvers: Array<(ack: HeartbeatAck) => void> = [];
    const recordHeartbeat = vi.fn<ContainerUsageRpcMethods['recordHeartbeat']>(
      () => new Promise(resolve => resolvers.push(resolve))
    );
    const client = new ContainerUsageClient(
      {
        recordStart: async () => ({
          success: true,
          ack: { intervalId: 'instance-1:123', durable: 'pg', dedup: false },
        }),
        recordHeartbeat,
        recordStop: async () => ({ intervalId: 'instance-1:123', durable: 'pg', dedup: false }),
      },
      { service: 'cloud-agent-next' }
    );
    const controller = installBillingHeartbeat(
      {
        deleteSchedules: vi.fn(),
        getState: vi.fn(async () => ({ status: 'running' as const, lastChange: Date.now() })),
        schedule: vi.fn() as Container['schedule'],
      },
      { client, storage, enforceBudgetStop: vi.fn() }
    );

    const first = controller.billingHeartbeatTick();
    await vi.waitFor(() => expect(recordHeartbeat).toHaveBeenCalledOnce());
    const second = controller.billingHeartbeatTick();
    await Promise.resolve();
    expect(recordHeartbeat).toHaveBeenCalledOnce();
    resolvers[0]?.({
      intervalId: 'instance-1:123',
      durable: 'pg',
      dedup: false,
      budget: { verdict: 'continue' },
    });
    await first;
    await vi.waitFor(() => expect(recordHeartbeat).toHaveBeenCalledTimes(2));
    resolvers[1]?.({
      intervalId: 'instance-1:123',
      durable: 'pg',
      dedup: false,
      budget: { verdict: 'continue' },
    });
    await second;

    expect(recordHeartbeat).toHaveBeenNthCalledWith(1, expect.objectContaining({ seq: 1 }));
    expect(recordHeartbeat).toHaveBeenNthCalledWith(2, expect.objectContaining({ seq: 2 }));
  });

  it('serializes an external stop behind an in-flight heartbeat', async () => {
    const storage = memoryStorage();
    await storedContext(storage);
    let resolveHeartbeat = (_result: HeartbeatAck): void => undefined;
    let resolveStop = (_result: RecordAck): void => undefined;
    const recordHeartbeat = vi.fn<ContainerUsageRpcMethods['recordHeartbeat']>(
      () =>
        new Promise(resolve => {
          resolveHeartbeat = resolve;
        })
    );
    const recordStop = vi.fn<ContainerUsageRpcMethods['recordStop']>(
      () =>
        new Promise(resolve => {
          resolveStop = resolve;
        })
    );
    const client = new ContainerUsageClient(
      {
        recordStart: async () => ({
          success: true,
          ack: { intervalId: 'instance-1:123', durable: 'pg', dedup: false },
        }),
        recordHeartbeat,
        recordStop,
      },
      { service: 'cloud-agent-next' }
    );
    const controller = installBillingHeartbeat(
      {
        deleteSchedules: vi.fn(),
        getState: vi.fn(async () => ({ status: 'running' as const, lastChange: Date.now() })),
        schedule: vi.fn() as Container['schedule'],
      },
      { client, storage, enforceBudgetStop: vi.fn() }
    );

    const heartbeat = controller.billingHeartbeatTick();
    await vi.waitFor(() => expect(recordHeartbeat).toHaveBeenCalledOnce());
    const stopping = controller.recordStop({ reason: 'exit', exitCode: 0 });
    await Promise.resolve();
    expect(recordStop).not.toHaveBeenCalled();

    resolveHeartbeat({
      intervalId: 'instance-1:123',
      durable: 'pg',
      dedup: false,
      budget: { verdict: 'continue' },
    });
    await heartbeat;
    await vi.waitFor(() => expect(recordStop).toHaveBeenCalledOnce());
    expect(recordHeartbeat).toHaveBeenCalledWith(expect.objectContaining({ seq: 1 }));
    expect(recordStop).toHaveBeenCalledWith(expect.objectContaining({ seq: 2 }));
    resolveStop({ intervalId: 'instance-1:123', durable: 'pg', dedup: false });
    await stopping;
  });

  it('retries the first persisted stop intent before another heartbeat', async () => {
    const storage = memoryStorage();
    await storedContext(storage);
    const recordStop = vi
      .fn<ContainerUsageRpcMethods['recordStop']>()
      .mockRejectedValueOnce(new Error('ack lost'))
      .mockRejectedValueOnce(new Error('ack lost'))
      .mockRejectedValueOnce(new Error('ack lost'))
      .mockResolvedValue({ intervalId: 'instance-1:123', durable: 'pg', dedup: true });
    const recordHeartbeat = vi.fn(async () => ({
      intervalId: 'instance-1:123',
      durable: 'pg' as const,
      dedup: false,
      budget: { verdict: 'continue' as const },
    }));
    const client = new ContainerUsageClient(
      {
        recordStart: async () => ({
          success: true,
          ack: { intervalId: 'instance-1:123', durable: 'pg', dedup: false },
        }),
        recordHeartbeat,
        recordStop,
      },
      { service: 'cloud-agent-next', retry: { attempts: 3, initialDelayMs: 0 } }
    );
    const getState = vi.fn();
    const controller = installBillingHeartbeat(
      {
        deleteSchedules: vi.fn(),
        getState,
        schedule: vi.fn() as Container['schedule'],
      },
      { client, storage, enforceBudgetStop: vi.fn() }
    );

    await expect(controller.recordStop({ reason: 'exit', exitCode: 7 })).rejects.toThrow(
      'ack lost'
    );
    await controller.billingHeartbeatTick();

    expect(recordStop).toHaveBeenLastCalledWith(
      expect.objectContaining({ reason: 'exit', exitCode: 7 })
    );
    expect(recordHeartbeat).not.toHaveBeenCalled();
    expect(getState).not.toHaveBeenCalled();
  });

  it('does not close a replacement generation after budget enforcement', async () => {
    const storage = memoryStorage();
    await storedContext(storage);
    const recordStop = vi.fn<ContainerUsageRpcMethods['recordStop']>(async input => ({
      intervalId: `${input.instanceId}:${input.startEpochMs}`,
      durable: 'pg',
      dedup: false,
    }));
    const client = new ContainerUsageClient(
      {
        recordStart: async () => ({
          success: true,
          ack: { intervalId: 'instance-1:123', durable: 'pg', dedup: false },
        }),
        recordHeartbeat: async () => ({
          intervalId: 'instance-1:123',
          durable: 'pg',
          dedup: false,
          budget: { verdict: 'stop' },
        }),
        recordStop,
      },
      { service: 'cloud-agent-next' }
    );
    let replacementGeneration = '';
    const controller = installBillingHeartbeat(
      {
        deleteSchedules: vi.fn(),
        getState: vi.fn(async () => ({ status: 'running' as const, lastChange: Date.now() })),
        schedule: vi.fn() as Container['schedule'],
      },
      {
        client,
        storage,
        enforceBudgetStop: async () => {
          const replacement = await setBillingContext(storage, {
            service: 'cloud-agent-next',
            instanceId: 'instance-1',
            startEpochMs: 456,
            sku: 'cloud-agent-next:Sandbox',
            subject: { type: 'user', id: 'user-1' },
            actor: { type: 'user', id: 'user-1' },
          });
          replacementGeneration = replacement.generation;
        },
      }
    );

    await controller.billingHeartbeatTick();

    expect(await getBillingContext(storage)).toMatchObject({
      generation: replacementGeneration,
      startEpochMs: 456,
    });
    expect(recordStop).not.toHaveBeenCalled();
  });

  it('does not let a stale stop acknowledgement clear a new interval', async () => {
    const storage = memoryStorage();
    await storedContext(storage);
    let resolveStop = (_result: RecordAck): void => undefined;
    const recordStop = vi.fn<ContainerUsageRpcMethods['recordStop']>(
      () =>
        new Promise(resolve => {
          resolveStop = resolve;
        })
    );
    const client = new ContainerUsageClient(
      {
        recordStart: async () => ({
          success: true,
          ack: { intervalId: 'instance-1:123', durable: 'pg', dedup: false },
        }),
        recordHeartbeat: async () => ({
          intervalId: 'instance-1:123',
          durable: 'pg',
          dedup: false,
          budget: { verdict: 'continue' },
        }),
        recordStop,
      },
      { service: 'cloud-agent-next' }
    );
    const deleteSchedules = vi.fn();
    const controller = installBillingHeartbeat(
      {
        deleteSchedules,
        getState: vi.fn(),
        schedule: vi.fn() as Container['schedule'],
      },
      { client, storage, enforceBudgetStop: vi.fn() }
    );

    const stopping = controller.recordStop({ reason: 'exit', exitCode: 0 });
    await vi.waitFor(() => expect(recordStop).toHaveBeenCalledOnce());
    const replacement = await setBillingContext(storage, {
      service: 'cloud-agent-next',
      instanceId: 'instance-1',
      startEpochMs: 456,
      sku: 'cloud-agent-next:Sandbox',
      subject: { type: 'user', id: 'user-1' },
      actor: { type: 'user', id: 'user-1' },
    });
    resolveStop({ intervalId: 'instance-1:123', durable: 'pg', dedup: false });
    await stopping;

    expect(await getBillingContext(storage)).toEqual(replacement);
    expect(deleteSchedules).not.toHaveBeenCalled();
  });

  it('abandons a pending-stop generation when heartbeat delivery is rejected with sku_not_found', async () => {
    const storage = memoryStorage();
    await storedContext(storage);
    const context = await getBillingContext(storage);
    if (!context) throw new Error('Expected billing context');
    await updateBillingContext(storage, {
      ...context,
      pendingHeartbeat: { seq: 1, usageSinceLast: 4, measuredAtMs: 5_000 },
    });
    const schedule = vi.fn();
    const deleteSchedules = vi.fn();
    const onGenerationClosed = vi.fn();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const controller = installBillingHeartbeat(
        {
          deleteSchedules,
          getState: vi.fn(),
          schedule: schedule as Container['schedule'],
        },
        {
          client: usageClient('continue'),
          storage,
          beforeHeartbeatDelivery: async () => {
            throw new ContainerUsageAdmissionError('sku_not_found', 'Billing SKU not found');
          },
          onGenerationClosed,
          enforceBudgetStop: vi.fn(),
        }
      );
      await controller.persistStop({ reason: 'exit', exitCode: 0 }, 7_000);
      schedule.mockClear();

      await expect(controller.billingHeartbeatTick()).resolves.toBeUndefined();

      expect(await getBillingContext(storage)).toBeUndefined();
      expect(onGenerationClosed).toHaveBeenCalledOnce();
      expect(onGenerationClosed).toHaveBeenCalledWith(
        expect.objectContaining({ generation: context.generation }),
        { nonRetryableSkuAdmissionCode: 'sku_not_found' }
      );
      expect(schedule).not.toHaveBeenCalled();
      expect(deleteSchedules).toHaveBeenCalledWith(BILLING_HEARTBEAT_CALLBACK);
      expect(warn).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({ code: 'sku_not_found' })
      );
    } finally {
      warn.mockRestore();
    }
  });

  it('abandons a pending-stop generation when stop delivery is rejected with sku_unit_mismatch', async () => {
    const storage = memoryStorage();
    await storedContext(storage);
    const schedule = vi.fn();
    const onGenerationClosed = vi.fn();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const controller = installBillingHeartbeat(
        {
          deleteSchedules: vi.fn(),
          getState: vi.fn(),
          schedule: schedule as Container['schedule'],
        },
        {
          client: usageClient('continue'),
          storage,
          beforeStopDelivery: async () => {
            throw new ContainerUsageAdmissionError('sku_unit_mismatch', 'SKU unit is not seconds');
          },
          onGenerationClosed,
          enforceBudgetStop: vi.fn(),
        }
      );
      await controller.persistStop({ reason: 'exit', exitCode: 0 }, 7_000);
      schedule.mockClear();

      await expect(controller.billingHeartbeatTick()).resolves.toBeUndefined();

      expect(await getBillingContext(storage)).toBeUndefined();
      expect(onGenerationClosed).toHaveBeenCalledOnce();
      expect(onGenerationClosed).toHaveBeenCalledWith(expect.anything(), {
        nonRetryableSkuAdmissionCode: 'sku_unit_mismatch',
      });
      expect(schedule).not.toHaveBeenCalled();
      expect(warn).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({ code: 'sku_unit_mismatch' })
      );
    } finally {
      warn.mockRestore();
    }
  });

  it('abandons a stopped-state generation when the stop attempt is rejected with a terminal SKU code', async () => {
    const storage = memoryStorage();
    await storedContext(storage);
    const schedule = vi.fn();
    const onGenerationClosed = vi.fn();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const controller = installBillingHeartbeat(
        {
          deleteSchedules: vi.fn(),
          getState: vi.fn(async () => ({ status: 'stopped' as const, lastChange: Date.now() })),
          schedule: schedule as Container['schedule'],
        },
        {
          client: usageClient('continue'),
          storage,
          beforeStopDelivery: async () => {
            throw new ContainerUsageAdmissionError('sku_not_accepting_new_usage', 'SKU is retired');
          },
          onGenerationClosed,
          enforceBudgetStop: vi.fn(),
        }
      );
      schedule.mockClear();

      await expect(controller.billingHeartbeatTick()).resolves.toBeUndefined();

      expect(await getBillingContext(storage)).toBeUndefined();
      expect(onGenerationClosed).toHaveBeenCalledOnce();
      expect(onGenerationClosed).toHaveBeenCalledWith(expect.anything(), {
        nonRetryableSkuAdmissionCode: 'sku_not_accepting_new_usage',
      });
      expect(schedule).not.toHaveBeenCalled();
      expect(warn).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({ code: 'sku_not_accepting_new_usage' })
      );
    } finally {
      warn.mockRestore();
    }
  });

  it('stops and abandons a running generation when heartbeat delivery is rejected with sku_not_found', async () => {
    const storage = memoryStorage();
    await storedContext(storage);
    const schedule = vi.fn();
    const deleteSchedules = vi.fn();
    const enforceBudgetStop = vi.fn(async () => undefined);
    const onGenerationClosed = vi.fn();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const controller = installBillingHeartbeat(
        {
          deleteSchedules,
          getState: vi.fn(async () => ({ status: 'healthy' as const, lastChange: Date.now() })),
          schedule: schedule as Container['schedule'],
        },
        {
          client: usageClient('continue'),
          storage,
          beforeHeartbeatDelivery: async () => {
            throw new ContainerUsageAdmissionError('sku_not_found', 'Billing SKU not found');
          },
          onGenerationClosed,
          enforceBudgetStop,
        }
      );
      schedule.mockClear();

      await expect(controller.billingHeartbeatTick()).resolves.toBeUndefined();

      expect(enforceBudgetStop).toHaveBeenCalledWith(
        { verdict: 'stop' },
        { generation: expect.any(String), startEpochMs: 123 },
        'BILLING_UNAVAILABLE'
      );
      expect(schedule).toHaveBeenCalledWith(300, BILLING_HEARTBEAT_CALLBACK, expect.any(String));
      expect(schedule.mock.invocationCallOrder[0]).toBeLessThan(
        enforceBudgetStop.mock.invocationCallOrder[0]
      );
      expect(await getBillingContext(storage)).toBeUndefined();
      expect(onGenerationClosed).toHaveBeenCalledOnce();
      expect(onGenerationClosed).toHaveBeenCalledWith(expect.anything(), {
        nonRetryableSkuAdmissionCode: 'sku_not_found',
      });
      expect(deleteSchedules).toHaveBeenCalledWith(BILLING_HEARTBEAT_CALLBACK);
      expect(warn).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({ code: 'sku_not_found' })
      );
    } finally {
      warn.mockRestore();
    }
  });

  it.each([
    'sku_not_found',
    'sku_unit_mismatch',
    'sku_not_accepting_new_usage',
    'invalid_billing_attribution',
  ] as const)(
    'keeps a running generation active after %s stop when settlement is deferred',
    async code => {
      const storage = memoryStorage();
      await storedContext(storage);
      const schedule = vi.fn();
      const enforceBudgetStop = vi.fn(async () => undefined);
      const onGenerationClosed = vi.fn();
      const controller = installBillingHeartbeat(
        {
          deleteSchedules: vi.fn(),
          getState: vi.fn(async () => ({ status: 'healthy' as const, lastChange: Date.now() })),
          schedule: schedule as Container['schedule'],
        },
        {
          client: usageClient('continue'),
          storage,
          deferBudgetStopFinalSettlement: true,
          beforeHeartbeatDelivery: async () => {
            throw new ContainerUsageAdmissionError(code, 'Billing admission rejected');
          },
          enforceBudgetStop,
          onGenerationClosed,
        }
      );

      await expect(controller.billingHeartbeatTick()).resolves.toBeUndefined();

      expect(enforceBudgetStop).toHaveBeenCalledWith(
        { verdict: 'stop' },
        { generation: expect.any(String), startEpochMs: 123 },
        'BILLING_UNAVAILABLE'
      );
      expect(schedule).toHaveBeenCalledWith(300, BILLING_HEARTBEAT_CALLBACK, expect.any(String));
      expect(await getBillingContext(storage)).toBeDefined();
      expect(onGenerationClosed).not.toHaveBeenCalled();
    }
  );

  it('propagates a failed budget stop after a non-Shadow SKU rejection with the alarm armed', async () => {
    const storage = memoryStorage();
    await storedContext(storage);
    const schedule = vi.fn();
    const enforceError = new Error('budget stop failed');
    const enforceBudgetStop = vi.fn(async () => {
      throw enforceError;
    });
    const onGenerationClosed = vi.fn();
    const controller = installBillingHeartbeat(
      {
        deleteSchedules: vi.fn(),
        getState: vi.fn(async () => ({ status: 'healthy' as const, lastChange: Date.now() })),
        schedule: schedule as Container['schedule'],
      },
      {
        client: usageClient('continue'),
        storage,
        beforeHeartbeatDelivery: async () => {
          throw new ContainerUsageAdmissionError('sku_not_found', 'Billing SKU not found');
        },
        enforceBudgetStop,
        onGenerationClosed,
      }
    );

    await expect(controller.billingHeartbeatTick()).rejects.toBe(enforceError);

    expect(enforceBudgetStop).toHaveBeenCalledOnce();
    expect(schedule).toHaveBeenCalledWith(300, BILLING_HEARTBEAT_CALLBACK, expect.any(String));
    expect(await getBillingContext(storage)).toBeDefined();
    expect(onGenerationClosed).not.toHaveBeenCalled();
  });

  it('does not stop a replacement generation after a non-Shadow SKU rejection', async () => {
    const storage = memoryStorage();
    await storedContext(storage);
    let replacement: BillingContext | undefined;
    const schedule = vi.fn();
    const deleteSchedules = vi.fn();
    const enforceBudgetStop = vi.fn();
    const onGenerationClosed = vi.fn();
    const controller = installBillingHeartbeat(
      {
        deleteSchedules,
        getState: vi.fn(async () => ({ status: 'healthy' as const, lastChange: Date.now() })),
        schedule: schedule as Container['schedule'],
      },
      {
        client: usageClient('continue'),
        storage,
        beforeHeartbeatDelivery: async () => {
          replacement = await setBillingContext(storage, {
            service: 'cloud-agent-next',
            instanceId: 'instance-1',
            startEpochMs: 456,
            sku: 'cloud-agent-next:Sandbox',
            subject: { type: 'user', id: 'user-1' },
            actor: { type: 'user', id: 'user-1' },
          });
          throw new ContainerUsageAdmissionError('sku_not_found', 'Billing SKU not found');
        },
        enforceBudgetStop,
        onGenerationClosed,
      }
    );

    await expect(controller.billingHeartbeatTick()).resolves.toBeUndefined();

    expect(await getBillingContext(storage)).toEqual(replacement);
    expect(enforceBudgetStop).not.toHaveBeenCalled();
    expect(onGenerationClosed).not.toHaveBeenCalled();
    expect(deleteSchedules).not.toHaveBeenCalled();
    expect(schedule).not.toHaveBeenCalled();
  });

  it('abandons a running generation without a budget stop when heartbeat delivery is rejected with shadow_not_admitted', async () => {
    const storage = memoryStorage();
    await storedContext(storage);
    const schedule = vi.fn();
    const onGenerationClosed = vi.fn();
    const enforceBudgetStop = vi.fn();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const controller = installBillingHeartbeat(
        {
          deleteSchedules: vi.fn(),
          getState: vi.fn(async () => ({ status: 'healthy' as const, lastChange: Date.now() })),
          schedule: schedule as Container['schedule'],
        },
        {
          client: usageClient('continue'),
          storage,
          beforeHeartbeatDelivery: async () => {
            throw new ContainerUsageAdmissionError(
              'shadow_not_admitted',
              'Shadow admission is not allowed'
            );
          },
          onGenerationClosed,
          enforceBudgetStop,
        }
      );
      schedule.mockClear();

      await expect(controller.billingHeartbeatTick()).resolves.toBeUndefined();

      expect(await getBillingContext(storage)).toBeUndefined();
      expect(enforceBudgetStop).not.toHaveBeenCalled();
      expect(onGenerationClosed).toHaveBeenCalledWith(expect.anything(), {
        nonRetryableSkuAdmissionCode: 'shadow_not_admitted',
      });
      expect(schedule).not.toHaveBeenCalled();
      expect(warn).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({ code: 'shadow_not_admitted' })
      );
    } finally {
      warn.mockRestore();
    }
  });

  it('logs and swallows a close-callback rejection after a terminal SKU abandon', async () => {
    const storage = memoryStorage();
    await storedContext(storage);
    const deleteSchedules = vi.fn();
    const onGenerationClosed = vi.fn(async () => {
      throw new Error('close callback unavailable');
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const controller = installBillingHeartbeat(
        {
          deleteSchedules,
          getState: vi.fn(async () => ({ status: 'healthy' as const, lastChange: Date.now() })),
          schedule: vi.fn() as Container['schedule'],
        },
        {
          client: usageClient('continue'),
          storage,
          beforeHeartbeatDelivery: async () => {
            throw new ContainerUsageAdmissionError('sku_not_found', 'Billing SKU not found');
          },
          onGenerationClosed,
          enforceBudgetStop: vi.fn(),
        }
      );

      await expect(controller.billingHeartbeatTick()).resolves.toBeUndefined();

      expect(await getBillingContext(storage)).toBeUndefined();
      expect(deleteSchedules).toHaveBeenCalledWith(BILLING_HEARTBEAT_CALLBACK);
      expect(warn).toHaveBeenCalledWith(
        'Billing generation close notification failed',
        expect.objectContaining({ error: 'close callback unavailable' })
      );
    } finally {
      warn.mockRestore();
    }
  });

  it('logs and swallows a close-callback rejection after a successful stop', async () => {
    const storage = memoryStorage();
    await storedContext(storage);
    const onGenerationClosed = vi.fn(async () => {
      throw new Error('close callback unavailable');
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const controller = installBillingHeartbeat(
        {
          deleteSchedules: vi.fn(),
          getState: vi.fn(),
          schedule: vi.fn() as Container['schedule'],
        },
        {
          client: usageClient('continue'),
          storage,
          onGenerationClosed,
          enforceBudgetStop: vi.fn(),
        }
      );

      const ack = await controller.recordStop({ reason: 'exit', exitCode: 0 });

      expect(ack).toBeDefined();
      expect(await getBillingContext(storage)).toBeUndefined();
      expect(warn).toHaveBeenCalledWith(
        'Billing generation close notification failed',
        expect.objectContaining({ error: 'close callback unavailable' })
      );
    } finally {
      warn.mockRestore();
    }
  });

  it('does not swallow a billing-context storage failure during a terminal SKU abandon', async () => {
    const storage = memoryStorage();
    await storedContext(storage);
    const deleteSpy = vi
      .spyOn(storage, 'delete')
      .mockRejectedValue(new Error('storage delete failed'));
    const onGenerationClosed = vi.fn();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const controller = installBillingHeartbeat(
        {
          deleteSchedules: vi.fn(),
          getState: vi.fn(async () => ({ status: 'healthy' as const, lastChange: Date.now() })),
          schedule: vi.fn() as Container['schedule'],
        },
        {
          client: usageClient('continue'),
          storage,
          beforeHeartbeatDelivery: async () => {
            throw new ContainerUsageAdmissionError('sku_not_found', 'Billing SKU not found');
          },
          onGenerationClosed,
          enforceBudgetStop: vi.fn(),
        }
      );

      await expect(controller.billingHeartbeatTick()).rejects.toThrow('storage delete failed');

      expect(onGenerationClosed).not.toHaveBeenCalled();
      expect(deleteSpy).toHaveBeenCalled();
    } finally {
      warn.mockRestore();
      deleteSpy.mockRestore();
    }
  });

  it('reschedules and defers a retryable running heartbeat failure without an alarm error', async () => {
    const storage = memoryStorage();
    await storedContext(storage);
    const schedule = vi.fn();
    const onGenerationClosed = vi.fn();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const controller = installBillingHeartbeat(
        {
          deleteSchedules: vi.fn(),
          getState: vi.fn(async () => ({ status: 'healthy' as const, lastChange: Date.now() })),
          schedule: schedule as Container['schedule'],
        },
        {
          client: usageClient('continue'),
          storage,
          beforeHeartbeatDelivery: async () => {
            throw new Error('meter unavailable');
          },
          onGenerationClosed,
          enforceBudgetStop: vi.fn(),
        }
      );
      schedule.mockClear();

      await expect(controller.billingHeartbeatTick()).resolves.toBeUndefined();

      expect(await getBillingContext(storage)).toBeDefined();
      expect((await getBillingContext(storage))?.pendingHeartbeat).toBeDefined();
      expect(onGenerationClosed).not.toHaveBeenCalled();
      expect(schedule).toHaveBeenCalledWith(300, BILLING_HEARTBEAT_CALLBACK, expect.any(String));
      expect(warn).toHaveBeenCalledWith(
        'Billing usage delivery deferred after a retryable failure',
        expect.objectContaining({ error: 'meter unavailable' })
      );
    } finally {
      warn.mockRestore();
    }
  });

  it('defers a retryable running heartbeat failure without touching a replacement generation', async () => {
    const storage = memoryStorage();
    await storedContext(storage);
    let replacement: BillingContext | undefined;
    const schedule = vi.fn();
    const onGenerationClosed = vi.fn();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const controller = installBillingHeartbeat(
        {
          deleteSchedules: vi.fn(),
          getState: vi.fn(async () => ({ status: 'healthy' as const, lastChange: Date.now() })),
          schedule: schedule as Container['schedule'],
        },
        {
          client: usageClient('continue'),
          storage,
          beforeHeartbeatDelivery: async () => {
            replacement = await setBillingContext(storage, {
              service: 'cloud-agent-next',
              instanceId: 'instance-1',
              startEpochMs: 456,
              sku: 'cloud-agent-next:Sandbox',
              subject: { type: 'user', id: 'user-1' },
              actor: { type: 'user', id: 'user-1' },
            });
            throw new Error('meter unavailable');
          },
          onGenerationClosed,
          enforceBudgetStop: vi.fn(),
        }
      );
      schedule.mockClear();

      await expect(controller.billingHeartbeatTick()).resolves.toBeUndefined();

      expect(await getBillingContext(storage)).toEqual(replacement);
      expect(onGenerationClosed).not.toHaveBeenCalled();
      expect(schedule).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  it('redelivers the same pending heartbeat after a transient timeout recovers on the next tick', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_000);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const storage = memoryStorage();
      await storedContext(storage);
      let meterHealthy = false;
      const recordHeartbeat = vi.fn<ContainerUsageRpcMethods['recordHeartbeat']>(async input => {
        if (!meterHealthy) throw new Error('Meter heartbeat timed out');
        return {
          intervalId: `${input.instanceId}:${input.startEpochMs}`,
          durable: 'pg',
          dedup: true,
          budget: { verdict: 'continue' },
        };
      });
      const client = new ContainerUsageClient(
        {
          recordStart: async () => ({
            success: true,
            ack: { intervalId: 'instance-1:123', durable: 'pg', dedup: false },
          }),
          recordHeartbeat,
          recordStop: async () => ({ intervalId: 'instance-1:123', durable: 'pg', dedup: false }),
        },
        { service: 'cloud-agent-next', retry: { attempts: 3, initialDelayMs: 0 } }
      );
      const schedule = vi.fn();
      const controller = installBillingHeartbeat(
        {
          deleteSchedules: vi.fn(),
          getState: vi.fn(async () => ({ status: 'running' as const, lastChange: Date.now() })),
          schedule: schedule as Container['schedule'],
        },
        { client, storage, enforceBudgetStop: vi.fn() }
      );

      now.mockReturnValue(5_000);
      await expect(controller.billingHeartbeatTick()).resolves.toBeUndefined();

      expect(recordHeartbeat).toHaveBeenCalledTimes(3);
      expect((await getBillingContext(storage))?.pendingHeartbeat).toMatchObject({
        seq: 1,
        usageSinceLast: 4,
      });
      expect(schedule).toHaveBeenCalledWith(300, BILLING_HEARTBEAT_CALLBACK, expect.any(String));

      meterHealthy = true;
      schedule.mockClear();
      now.mockReturnValue(305_000);
      await expect(controller.billingHeartbeatTick()).resolves.toBeUndefined();

      expect(recordHeartbeat).toHaveBeenCalledTimes(4);
      const firstAttempt = recordHeartbeat.mock.calls[0]?.[0];
      const redelivery = recordHeartbeat.mock.calls[3]?.[0];
      expect(redelivery).toMatchObject({ seq: 1, usageSinceLast: 4 });
      expect(redelivery?.idempotencyKey).toBe(firstAttempt?.idempotencyKey);
      expect(schedule).toHaveBeenCalledOnce();
      const advanced = await getBillingContext(storage);
      expect(advanced?.nextSeq).toBe(2);
      expect(advanced?.pendingHeartbeat).toBeUndefined();
      expect(advanced?.usageMeasuredAtMs).toBe(5_000);
    } finally {
      now.mockRestore();
      warn.mockRestore();
    }
  });

  it('keeps a persistent heartbeat timeout bounded and durable without abandoning a running generation', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_000);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const storage = memoryStorage();
      await storedContext(storage);
      const recordHeartbeat = vi.fn<ContainerUsageRpcMethods['recordHeartbeat']>(async () => {
        throw new Error('Meter heartbeat timed out');
      });
      const client = new ContainerUsageClient(
        {
          recordStart: async () => ({
            success: true,
            ack: { intervalId: 'instance-1:123', durable: 'pg', dedup: false },
          }),
          recordHeartbeat,
          recordStop: async () => ({ intervalId: 'instance-1:123', durable: 'pg', dedup: false }),
        },
        { service: 'cloud-agent-next', retry: { attempts: 3, initialDelayMs: 0 } }
      );
      const schedule = vi.fn();
      const onGenerationClosed = vi.fn();
      const controller = installBillingHeartbeat(
        {
          deleteSchedules: vi.fn(),
          getState: vi.fn(async () => ({ status: 'running' as const, lastChange: Date.now() })),
          schedule: schedule as Container['schedule'],
        },
        { client, storage, onGenerationClosed, enforceBudgetStop: vi.fn() }
      );

      const ticks = 3;
      for (let tick = 0; tick < ticks; tick += 1) {
        now.mockReturnValue(5_000 + tick * 300_000);
        await expect(controller.billingHeartbeatTick()).resolves.toBeUndefined();
      }

      expect(recordHeartbeat).toHaveBeenCalledTimes(ticks * 3);
      expect(recordHeartbeat.mock.calls.every(call => call[0].seq === 1)).toBe(true);
      expect(recordHeartbeat.mock.calls.every(call => call[0].usageSinceLast === 4)).toBe(true);
      const pending = await getBillingContext(storage);
      expect(pending?.pendingHeartbeat).toMatchObject({ seq: 1, usageSinceLast: 4 });
      expect(pending?.nextSeq).toBe(1);
      expect(onGenerationClosed).not.toHaveBeenCalled();
      expect(schedule).toHaveBeenCalledTimes(ticks);
    } finally {
      now.mockRestore();
      warn.mockRestore();
    }
  });

  it('abandons a stopped generation after the abandon window when stop delivery keeps timing out', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_000);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const storage = memoryStorage();
      await storedContext(storage);
      const recordStop = vi.fn<ContainerUsageRpcMethods['recordStop']>(async () => {
        throw new Error('Meter stop timed out');
      });
      const client = new ContainerUsageClient(
        {
          recordStart: async () => ({
            success: true,
            ack: { intervalId: 'instance-1:123', durable: 'pg', dedup: false },
          }),
          recordHeartbeat: async () => ({
            intervalId: 'instance-1:123',
            durable: 'pg',
            dedup: false,
            budget: { verdict: 'continue' },
          }),
          recordStop,
        },
        { service: 'cloud-agent-next', retry: { attempts: 3, initialDelayMs: 0 } }
      );
      const deleteSchedules = vi.fn();
      const schedule = vi.fn();
      const onGenerationClosed = vi.fn();
      const controller = installBillingHeartbeat(
        {
          deleteSchedules,
          getState: vi.fn(async () => ({ status: 'stopped' as const, lastChange: Date.now() })),
          schedule: schedule as Container['schedule'],
        },
        {
          client,
          storage,
          stopOnStoppedState: false,
          stoppedStateGraceSeconds: 900,
          stoppedStateAbandonSeconds: 3_600,
          onGenerationClosed,
          enforceBudgetStop: vi.fn(),
        }
      );

      now.mockReturnValue(10_000);
      await expect(controller.billingHeartbeatTick()).resolves.toBeUndefined();
      expect(recordStop).not.toHaveBeenCalled();
      expect((await getBillingContext(storage))?.stoppedObservedAtMs).toBe(10_000);

      now.mockReturnValue(910_000);
      await expect(controller.billingHeartbeatTick()).resolves.toBeUndefined();
      expect(recordStop).toHaveBeenCalledTimes(3);
      expect((await getBillingContext(storage))?.pendingStop).toBeDefined();
      expect(onGenerationClosed).not.toHaveBeenCalled();

      now.mockReturnValue(3_610_000);
      await expect(controller.billingHeartbeatTick()).resolves.toBeUndefined();
      expect(await getBillingContext(storage)).toBeUndefined();
      expect(onGenerationClosed).toHaveBeenCalledOnce();
      expect(deleteSchedules).toHaveBeenCalledWith(BILLING_HEARTBEAT_CALLBACK);
    } finally {
      now.mockRestore();
      warn.mockRestore();
    }
  });

  it('stops and abandons a running generation after insufficient_credits admission rejection', async () => {
    const storage = memoryStorage();
    await storedContext(storage);
    const schedule = vi.fn();
    const deleteSchedules = vi.fn();
    const enforceBudgetStop = vi.fn(async () => undefined);
    const onGenerationClosed = vi.fn();
    const controller = installBillingHeartbeat(
      {
        deleteSchedules,
        getState: vi.fn(async () => ({ status: 'healthy' as const, lastChange: Date.now() })),
        schedule: schedule as Container['schedule'],
      },
      {
        client: usageClient('continue'),
        storage,
        beforeHeartbeatDelivery: async () => {
          throw new ContainerUsageAdmissionError('insufficient_credits', 'Insufficient credits', {
            remainingMicrodollars: 25,
            minimumRequiredMicrodollars: 100,
          });
        },
        enforceBudgetStop,
        onGenerationClosed,
      }
    );

    await expect(controller.billingHeartbeatTick()).resolves.toBeUndefined();

    expect(enforceBudgetStop).toHaveBeenCalledWith(
      { verdict: 'stop', remainingMicrodollars: 25, minimumRequiredMicrodollars: 100 },
      expect.objectContaining({ startEpochMs: 123 })
    );
    expect(enforceBudgetStop.mock.calls[0]).toHaveLength(2);
    expect(schedule).toHaveBeenCalledWith(300, BILLING_HEARTBEAT_CALLBACK, expect.any(String));
    expect(schedule.mock.invocationCallOrder[0]).toBeLessThan(
      enforceBudgetStop.mock.invocationCallOrder[0]
    );
    expect(await getBillingContext(storage)).toBeUndefined();
    expect(deleteSchedules).toHaveBeenCalledWith(BILLING_HEARTBEAT_CALLBACK);
    expect(onGenerationClosed).toHaveBeenCalledOnce();
    expect(onGenerationClosed).toHaveBeenCalledWith(
      expect.objectContaining({ instanceId: 'instance-1' }),
      undefined
    );
  });

  it('keeps a running generation active after insufficient_credits stop when settlement is deferred', async () => {
    const storage = memoryStorage();
    await storedContext(storage);
    const schedule = vi.fn();
    const enforceBudgetStop = vi.fn(async () => undefined);
    const onGenerationClosed = vi.fn();
    const controller = installBillingHeartbeat(
      {
        deleteSchedules: vi.fn(),
        getState: vi.fn(async () => ({ status: 'healthy' as const, lastChange: Date.now() })),
        schedule: schedule as Container['schedule'],
      },
      {
        client: usageClient('continue'),
        storage,
        deferBudgetStopFinalSettlement: true,
        beforeHeartbeatDelivery: async () => {
          throw new ContainerUsageAdmissionError('insufficient_credits', 'Insufficient credits', {
            remainingMicrodollars: 25,
            minimumRequiredMicrodollars: 100,
          });
        },
        enforceBudgetStop,
        onGenerationClosed,
      }
    );

    await expect(controller.billingHeartbeatTick()).resolves.toBeUndefined();

    expect(enforceBudgetStop).toHaveBeenCalledWith(
      { verdict: 'stop', remainingMicrodollars: 25, minimumRequiredMicrodollars: 100 },
      expect.objectContaining({ startEpochMs: 123 })
    );
    expect(schedule).toHaveBeenCalledWith(300, BILLING_HEARTBEAT_CALLBACK, expect.any(String));
    expect(await getBillingContext(storage)).toBeDefined();
    expect(onGenerationClosed).not.toHaveBeenCalled();
  });

  it.each(['pendingStop', 'stoppedState'] as const)(
    'abandons a %s generation immediately on insufficient_credits stop rejection',
    async mode => {
      const storage = memoryStorage();
      await storedContext(storage);
      const schedule = vi.fn();
      const deleteSchedules = vi.fn();
      const enforceBudgetStop = vi.fn();
      const onGenerationClosed = vi.fn();
      const controller = installBillingHeartbeat(
        {
          deleteSchedules,
          getState: vi.fn(async () => ({ status: 'stopped' as const, lastChange: Date.now() })),
          schedule: schedule as Container['schedule'],
        },
        {
          client: usageClient('continue'),
          storage,
          stoppedStateAbandonSeconds: 3_600,
          beforeStopDelivery: async () => {
            throw new ContainerUsageAdmissionError('insufficient_credits', 'Insufficient credits');
          },
          enforceBudgetStop,
          onGenerationClosed,
        }
      );
      if (mode === 'pendingStop') {
        await controller.persistStop({ reason: 'exit', exitCode: 0 }, 7_000);
      }

      await expect(controller.billingHeartbeatTick()).resolves.toBeUndefined();

      expect(await getBillingContext(storage)).toBeUndefined();
      expect(onGenerationClosed).toHaveBeenCalledOnce();
      expect(onGenerationClosed).toHaveBeenCalledWith(expect.anything(), undefined);
      expect(deleteSchedules).toHaveBeenCalledWith(BILLING_HEARTBEAT_CALLBACK);
      expect(schedule).not.toHaveBeenCalled();
      expect(enforceBudgetStop).not.toHaveBeenCalled();
    }
  );

  it('does not stop a replacement generation after an insufficient_credits rejection', async () => {
    const storage = memoryStorage();
    await storedContext(storage);
    let replacement: BillingContext | undefined;
    const schedule = vi.fn();
    const deleteSchedules = vi.fn();
    const enforceBudgetStop = vi.fn();
    const onGenerationClosed = vi.fn();
    const controller = installBillingHeartbeat(
      {
        deleteSchedules,
        getState: vi.fn(async () => ({ status: 'healthy' as const, lastChange: Date.now() })),
        schedule: schedule as Container['schedule'],
      },
      {
        client: usageClient('continue'),
        storage,
        beforeHeartbeatDelivery: async () => {
          replacement = await setBillingContext(storage, {
            service: 'cloud-agent-next',
            instanceId: 'instance-1',
            startEpochMs: 456,
            sku: 'cloud-agent-next:Sandbox',
            subject: { type: 'user', id: 'user-1' },
            actor: { type: 'user', id: 'user-1' },
          });
          throw new ContainerUsageAdmissionError('insufficient_credits', 'Insufficient credits');
        },
        enforceBudgetStop,
        onGenerationClosed,
      }
    );

    await expect(controller.billingHeartbeatTick()).resolves.toBeUndefined();

    expect(await getBillingContext(storage)).toEqual(replacement);
    expect(enforceBudgetStop).not.toHaveBeenCalled();
    expect(onGenerationClosed).not.toHaveBeenCalled();
    expect(deleteSchedules).not.toHaveBeenCalled();
    expect(schedule).not.toHaveBeenCalled();
  });

  it('propagates a failed budget stop after an insufficient_credits rejection with the alarm armed', async () => {
    const storage = memoryStorage();
    await storedContext(storage);
    const schedule = vi.fn();
    const enforceError = new Error('budget stop failed');
    const enforceBudgetStop = vi.fn(async () => {
      throw enforceError;
    });
    const onGenerationClosed = vi.fn();
    const controller = installBillingHeartbeat(
      {
        deleteSchedules: vi.fn(),
        getState: vi.fn(async () => ({ status: 'healthy' as const, lastChange: Date.now() })),
        schedule: schedule as Container['schedule'],
      },
      {
        client: usageClient('continue'),
        storage,
        beforeHeartbeatDelivery: async () => {
          throw new ContainerUsageAdmissionError('insufficient_credits', 'Insufficient credits');
        },
        enforceBudgetStop,
        onGenerationClosed,
      }
    );

    await expect(controller.billingHeartbeatTick()).rejects.toBe(enforceError);

    expect(enforceBudgetStop).toHaveBeenCalledOnce();
    expect(schedule).toHaveBeenCalledWith(300, BILLING_HEARTBEAT_CALLBACK, expect.any(String));
    expect(await getBillingContext(storage)).toBeDefined();
    expect(onGenerationClosed).not.toHaveBeenCalled();
  });

  it('preserves N+1 additive fields and projects strict meter context across heartbeat and stop', async () => {
    const storage = memoryStorage();
    await storedContext(storage);
    const base = (await storage.get<Record<string, unknown>>(BILLING_CONTEXT_KEY))!;
    const nPlusOne = {
      ...base,
      futureTopLevel: { version: 2 },
      subject: { ...(base.subject as Record<string, unknown>), futureSubject: 'subject-extra' },
      actor: { ...(base.actor as Record<string, unknown>), futureActor: 'actor-extra' },
      pendingHeartbeat: {
        seq: 1,
        usageSinceLast: 0,
        measuredAtMs: 123,
        futureHeartbeat: 'heartbeat-extra',
      },
    };
    await storage.put(BILLING_CONTEXT_KEY, nPlusOne);
    const client = usageClient('continue');
    const recordHeartbeat = vi.spyOn(client, 'recordHeartbeat');
    const controller = installBillingHeartbeat(
      {
        deleteSchedules: vi.fn(),
        getState: vi.fn(async () => ({ status: 'running' as const, lastChange: Date.now() })),
        schedule: vi.fn() as Container['schedule'],
      },
      { client, storage, enforceBudgetStop: vi.fn() }
    );

    await controller.billingHeartbeatTick();

    const sentContext = recordHeartbeat.mock.calls[0]?.[0].context;
    expect(sentContext).toMatchObject({
      subject: { type: 'user', id: 'user-1' },
      actor: { type: 'user', id: 'user-1' },
    });
    expect(sentContext?.subject).not.toHaveProperty('futureSubject');
    expect(sentContext?.actor).not.toHaveProperty('futureActor');
    expect(await getBillingContext(storage)).toMatchObject({
      futureTopLevel: { version: 2 },
      subject: { futureSubject: 'subject-extra' },
      actor: { futureActor: 'actor-extra' },
      nextSeq: 2,
    });

    await controller.persistStop({ reason: 'exit' }, 2_000);

    expect(await getBillingContext(storage)).toMatchObject({
      futureTopLevel: { version: 2 },
      subject: { futureSubject: 'subject-extra' },
      actor: { futureActor: 'actor-extra' },
      pendingStop: { seq: 2, reason: 'exit' },
    });
  });

  it('preserves N+1 additive fields when creating a pending heartbeat on a running tick', async () => {
    const storage = memoryStorage();
    const subject = { type: 'user' as const, id: 'user-1' };
    await setBillingContext(storage, {
      service: 'cloud-agent-next',
      instanceId: 'instance-1',
      startEpochMs: 123,
      sku: 'cloud-agent-next:Sandbox',
      subject,
      actor: { type: 'bot', id: 'bot-1' },
      onBehalfOf: subject,
    });
    const base = (await storage.get<Record<string, unknown>>(BILLING_CONTEXT_KEY))!;
    await storage.put(BILLING_CONTEXT_KEY, {
      ...base,
      futureTopLevel: { version: 2 },
      subject: { ...(base.subject as Record<string, unknown>), futureSubject: 'subject-extra' },
      actor: { ...(base.actor as Record<string, unknown>), futureActor: 'actor-extra' },
      onBehalfOf: {
        ...(base.onBehalfOf as Record<string, unknown>),
        futureOnBehalfOf: 'on-behalf-of-extra',
      },
    });
    const client = usageClient('continue');
    vi.spyOn(client, 'recordHeartbeat').mockRejectedValueOnce(new Error('delivery failed'));
    const controller = installBillingHeartbeat(
      {
        deleteSchedules: vi.fn(),
        getState: vi.fn(async () => ({ status: 'running' as const, lastChange: Date.now() })),
        schedule: vi.fn() as Container['schedule'],
      },
      { client, storage, enforceBudgetStop: vi.fn() }
    );

    await controller.billingHeartbeatTick();

    expect(await getBillingContext(storage)).toMatchObject({
      futureTopLevel: { version: 2 },
      subject: { futureSubject: 'subject-extra' },
      actor: { futureActor: 'actor-extra' },
      onBehalfOf: { futureOnBehalfOf: 'on-behalf-of-extra' },
      pendingHeartbeat: { seq: 1 },
    });
  });

  it('rejects sequence overflow when acknowledging a pending heartbeat at the maximum seq', async () => {
    const storage = memoryStorage();
    await storedContext(storage);
    const base = (await storage.get<Record<string, unknown>>(BILLING_CONTEXT_KEY))!;
    await storage.put(BILLING_CONTEXT_KEY, {
      ...base,
      nextSeq: 2_147_483_647,
      pendingHeartbeat: { seq: 2_147_483_647, usageSinceLast: 1, measuredAtMs: 1_000 },
    });
    const controller = installBillingHeartbeat(
      {
        deleteSchedules: vi.fn(),
        getState: vi.fn(async () => ({ status: 'running' as const, lastChange: Date.now() })),
        schedule: vi.fn() as Container['schedule'],
      },
      { client: usageClient('continue'), storage, enforceBudgetStop: vi.fn() }
    );

    await expect(controller.billingHeartbeatTick()).rejects.toThrow();
    expect(await getBillingContext(storage)).toMatchObject({
      nextSeq: 2_147_483_647,
      pendingHeartbeat: { seq: 2_147_483_647 },
    });
  });

  it('persists standard v1 heartbeat and stop records readable by an N-1 strict reader', async () => {
    const storage = memoryStorage();
    await storedContext(storage);
    const controller = installBillingHeartbeat(
      {
        deleteSchedules: vi.fn(),
        getState: vi.fn(async () => ({ status: 'running' as const, lastChange: Date.now() })),
        schedule: vi.fn() as Container['schedule'],
      },
      { client: usageClient('continue'), storage, enforceBudgetStop: vi.fn() }
    );

    await controller.billingHeartbeatTick();
    expect(nMinus1BillingContextSchema.parse(await storage.get(BILLING_CONTEXT_KEY))).toMatchObject(
      { nextSeq: 2 }
    );

    await controller.persistStop({ reason: 'exit', exitCode: 0 }, 2_000);
    expect(nMinus1BillingContextSchema.parse(await storage.get(BILLING_CONTEXT_KEY))).toMatchObject(
      { nextSeq: 2, pendingStop: { seq: 2, reason: 'exit', exitCode: 0 } }
    );
  });
});
