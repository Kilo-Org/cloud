import { describe, expect, it, vi } from 'vitest';
import {
  ContainerUsageAdmissionError,
  ContainerUsageClient,
  ContainerUsageContractError,
  isNonRetryableAdmissionError,
  isNonRetryableSkuAdmissionError,
} from './client';
import type { ContainerUsageRpcMethods } from './contracts';

function binding(overrides: Partial<ContainerUsageRpcMethods> = {}): ContainerUsageRpcMethods {
  return {
    recordStart: vi.fn(async input => ({
      success: true as const,
      ack: {
        intervalId: `${input.instanceId}:${input.startEpochMs}`,
        durable: 'pg' as const,
        dedup: false,
      },
    })),
    recordHeartbeat: vi.fn(async input => ({
      intervalId: `${input.instanceId}:${input.startEpochMs}`,
      durable: 'pg' as const,
      dedup: false,
      budget: { verdict: 'continue' as const },
    })),
    recordStop: vi.fn(async input => ({
      intervalId: `${input.instanceId}:${input.startEpochMs}`,
      durable: 'pg' as const,
      dedup: false,
    })),
    ...overrides,
  };
}

const context = {
  instanceId: 'instance-1',
  sku: 'cloud-agent-next:Sandbox',
  subject: { type: 'user' as const, id: 'user-1' },
  actor: { type: 'user' as const, id: 'user-1' },
};

describe('ContainerUsageClient', () => {
  it('adds service and deterministic idempotency keys', async () => {
    const rpc = binding();
    const client = new ContainerUsageClient(rpc, { service: 'cloud-agent-next' });

    await client.recordStart({ ...context, startEpochMs: 123 });
    await client.recordHeartbeat({
      instanceId: 'instance-1',
      startEpochMs: 123,
      seq: 7,
      context,
    });
    await client.recordStop({
      instanceId: 'instance-1',
      startEpochMs: 123,
      seq: 8,
      usageSinceLast: 3,
      reason: 'runtime_signal',
      context,
    });

    expect(rpc.recordStart).toHaveBeenCalledWith(
      expect.objectContaining({
        service: 'cloud-agent-next',
        idempotencyKey: 'v1:cloud-agent-next:instance-1:123:start',
      })
    );
    expect(rpc.recordHeartbeat).toHaveBeenCalledWith(
      expect.objectContaining({
        service: 'cloud-agent-next',
        idempotencyKey: 'v1:cloud-agent-next:instance-1:123:heartbeat:7',
      })
    );
    expect(rpc.recordStop).toHaveBeenCalledWith(
      expect.objectContaining({
        service: 'cloud-agent-next',
        idempotencyKey: 'v1:cloud-agent-next:instance-1:123:stop',
      })
    );
  });

  it('scopes heartbeat idempotency keys to the interval', async () => {
    const rpc = binding();
    const client = new ContainerUsageClient(rpc, { service: 'cloud-agent-next' });

    await client.recordHeartbeat({
      instanceId: 'instance-1',
      startEpochMs: 123,
      seq: 1,
      context,
    });
    await client.recordHeartbeat({
      instanceId: 'instance-1',
      startEpochMs: 456,
      seq: 1,
      context,
    });

    expect(rpc.recordHeartbeat).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        idempotencyKey: 'v1:cloud-agent-next:instance-1:123:heartbeat:1',
      })
    );
    expect(rpc.recordHeartbeat).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        idempotencyKey: 'v1:cloud-agent-next:instance-1:456:heartbeat:1',
      })
    );
  });

  it('retries recordStart with the same idempotency key', async () => {
    const recordStart = vi
      .fn<ContainerUsageRpcMethods['recordStart']>()
      .mockRejectedValueOnce(new Error('unavailable'))
      .mockResolvedValue({
        success: true,
        ack: { intervalId: 'instance-1:123', durable: 'pg', dedup: true },
      });
    const client = new ContainerUsageClient(binding({ recordStart }), {
      service: 'cloud-agent-next',
      retry: { attempts: 2, initialDelayMs: 0 },
    });

    await expect(client.recordStart({ ...context, startEpochMs: 123 })).resolves.toMatchObject({
      durable: 'pg',
      dedup: true,
    });
    expect(recordStart).toHaveBeenCalledTimes(2);
    expect(recordStart.mock.calls[0]?.[0].idempotencyKey).toBe(
      recordStart.mock.calls[1]?.[0].idempotencyKey
    );
  });

  it('retries recordHeartbeat with the same request', async () => {
    const recordHeartbeat = vi
      .fn<ContainerUsageRpcMethods['recordHeartbeat']>()
      .mockRejectedValueOnce(new Error('unavailable'))
      .mockResolvedValue({
        intervalId: 'instance-1:123',
        durable: 'pg',
        dedup: true,
        budget: { verdict: 'continue' },
      });
    const client = new ContainerUsageClient(binding({ recordHeartbeat }), {
      service: 'cloud-agent-next',
      retry: { attempts: 2, initialDelayMs: 0 },
    });

    await expect(
      client.recordHeartbeat({
        instanceId: 'instance-1',
        startEpochMs: 123,
        seq: 7,
        usageSinceLast: 3,
        context,
      })
    ).resolves.toMatchObject({ durable: 'pg', dedup: true });
    expect(recordHeartbeat).toHaveBeenCalledTimes(2);
    expect(recordHeartbeat.mock.calls[0]?.[0]).toEqual(recordHeartbeat.mock.calls[1]?.[0]);
  });

  it('throws a structured SKU rejection without retrying', async () => {
    const recordStart = vi.fn<ContainerUsageRpcMethods['recordStart']>().mockResolvedValue({
      success: false,
      error: { code: 'sku_not_found', message: 'SKU is not configured' },
    });
    const client = new ContainerUsageClient(binding({ recordStart }), {
      service: 'cloud-agent-next',
      retry: { attempts: 3, initialDelayMs: 0 },
    });

    const error = await client.recordStart({ ...context, startEpochMs: 123 }).catch(error => error);

    expect(error).toBeInstanceOf(ContainerUsageAdmissionError);
    expect(error).toMatchObject({
      code: 'sku_not_found',
      message: 'SKU is not configured',
    });
    expect(recordStart).toHaveBeenCalledOnce();
  });

  it('throws a non-retryable admission error for shadow_not_admitted without a contract error', async () => {
    const recordStart = vi.fn<ContainerUsageRpcMethods['recordStart']>().mockResolvedValue({
      success: false,
      error: {
        code: 'shadow_not_admitted',
        message: 'Compute billing shadow admission is not allowed',
      },
    });
    const client = new ContainerUsageClient(binding({ recordStart }), {
      service: 'cloud-agent-next',
      retry: { attempts: 3, initialDelayMs: 0 },
    });

    const error = await client.recordStart({ ...context, startEpochMs: 123 }).catch(error => error);

    expect(error).toBeInstanceOf(ContainerUsageAdmissionError);
    expect(error).not.toBeInstanceOf(ContainerUsageContractError);
    expect(error).toMatchObject({
      code: 'shadow_not_admitted',
      message: 'Compute billing shadow admission is not allowed',
    });
    expect(isNonRetryableAdmissionError(error)).toBe(true);
    expect(isNonRetryableSkuAdmissionError(error)).toBe(false);
    expect(recordStart).toHaveBeenCalledOnce();
  });

  it('preserves insufficient-credit balance details without retrying', async () => {
    const recordStart = vi.fn<ContainerUsageRpcMethods['recordStart']>().mockResolvedValue({
      success: false,
      error: {
        code: 'insufficient_credits',
        message: 'Insufficient credits',
        remainingMicrodollars: 5_000_000,
        minimumRequiredMicrodollars: 10_000_000,
      },
    });
    const client = new ContainerUsageClient(binding({ recordStart }), {
      service: 'cloud-agent-next',
    });

    await expect(client.recordStart({ ...context, startEpochMs: 123 })).rejects.toMatchObject({
      code: 'insufficient_credits',
      remainingMicrodollars: 5_000_000,
      minimumRequiredMicrodollars: 10_000_000,
    });
    expect(recordStart).toHaveBeenCalledOnce();
  });

  it('raises a contract error once when a heartbeat verdict violates the budget contract', async () => {
    const recordHeartbeat = vi.fn<ContainerUsageRpcMethods['recordHeartbeat']>().mockResolvedValue({
      intervalId: 'instance-1:123',
      durable: 'pg',
      dedup: false,
      budget: { verdict: 'stop', remainingMicrodollars: -1 },
    });
    const client = new ContainerUsageClient(binding({ recordHeartbeat }), {
      service: 'cloud-agent-next',
      retry: { attempts: 3, initialDelayMs: 0 },
    });

    await expect(
      client.recordHeartbeat({ instanceId: 'instance-1', startEpochMs: 123, seq: 1, context })
    ).rejects.toBeInstanceOf(ContainerUsageContractError);
    expect(recordHeartbeat).toHaveBeenCalledOnce();
  });

  it('raises a contract error when a start response violates the contract', async () => {
    // Missing durable: a contract-invalid start response the schema must reject.
    const invalidStartResult = { success: true, ack: { intervalId: 'instance-1:123' } };
    const recordStart = vi
      .fn<ContainerUsageRpcMethods['recordStart']>()
      .mockResolvedValue(
        invalidStartResult as unknown as Awaited<
          ReturnType<ContainerUsageRpcMethods['recordStart']>
        >
      );
    const client = new ContainerUsageClient(binding({ recordStart }), {
      service: 'cloud-agent-next',
      retry: { attempts: 3, initialDelayMs: 0 },
    });

    await expect(client.recordStart({ ...context, startEpochMs: 123 })).rejects.toMatchObject({
      name: 'ContainerUsageContractError',
      method: 'recordStart',
    });
    expect(recordStart).toHaveBeenCalledOnce();
  });

  it('raises a contract error when a stop response violates the contract', async () => {
    // Missing dedup: a contract-invalid stop response the schema must reject.
    const invalidStopAck = { intervalId: 'instance-1:123', durable: 'pg' };
    const recordStop = vi
      .fn<ContainerUsageRpcMethods['recordStop']>()
      .mockResolvedValue(
        invalidStopAck as unknown as Awaited<ReturnType<ContainerUsageRpcMethods['recordStop']>>
      );
    const client = new ContainerUsageClient(binding({ recordStop }), {
      service: 'cloud-agent-next',
      retry: { attempts: 3, initialDelayMs: 0 },
    });

    await expect(
      client.recordStop({
        instanceId: 'instance-1',
        startEpochMs: 123,
        seq: 2,
        usageSinceLast: 5,
        reason: 'runtime_signal',
        context,
      })
    ).rejects.toMatchObject({
      name: 'ContainerUsageContractError',
      method: 'recordStop',
    });
    expect(recordStop).toHaveBeenCalledOnce();
  });

  it('sends the capacity marker and surfaces a container limit without retrying', async () => {
    const message =
      'container_limit_reached: The user has reached its limit of 3 concurrent containers.';
    const recordStart = vi.fn<ContainerUsageRpcMethods['recordStart']>().mockResolvedValue({
      success: false,
      error: { code: 'container_limit_reached', message },
    });
    const client = new ContainerUsageClient(binding({ recordStart }), {
      service: 'cloud-agent-next',
    });

    await expect(
      client.recordStart({ ...context, startEpochMs: 123, enforceCapacity: true })
    ).rejects.toMatchObject({ code: 'container_limit_reached', message });
    expect(recordStart).toHaveBeenCalledOnce();
    expect(recordStart.mock.calls[0]?.[0]).toMatchObject({ enforceCapacity: true });
  });
});

describe('isNonRetryableSkuAdmissionError', () => {
  const skuCodes = ['sku_not_found', 'sku_unit_mismatch', 'sku_not_accepting_new_usage'] as const;

  it.each(skuCodes)('returns true and narrows the code for %s', code => {
    const error = new ContainerUsageAdmissionError(code, 'Billing SKU rejected');

    expect(isNonRetryableSkuAdmissionError(error)).toBe(true);
    if (!isNonRetryableSkuAdmissionError(error)) {
      throw new Error('Expected a non-retryable SKU admission error');
    }
    const narrowed: (typeof skuCodes)[number] = error.code;
    expect(narrowed).toBe(code);
    // @ts-expect-error insufficient_credits is excluded from the narrowed code type
    const budgetCode: 'insufficient_credits' = error.code;
    void budgetCode;
  });

  it('returns false for insufficient_credits', () => {
    const error = new ContainerUsageAdmissionError('insufficient_credits', 'Low balance');
    expect(isNonRetryableSkuAdmissionError(error)).toBe(false);
  });

  it('returns false for a plain error and a non-error', () => {
    expect(isNonRetryableSkuAdmissionError(new Error('meter unavailable'))).toBe(false);
    expect(isNonRetryableSkuAdmissionError('meter unavailable')).toBe(false);
  });
});
