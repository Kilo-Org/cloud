import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  heartbeatIdempotencyKey,
  startIdempotencyKey,
  stopIdempotencyKey,
  type RecordHeartbeatInput,
  type RecordStartInput,
  type RecordStopInput,
} from '@kilocode/container-usage';

vi.mock('cloudflare:workers', () => ({
  WorkerEntrypoint: class WorkerEntrypoint {
    env: Cloudflare.Env;
    ctx: ExecutionContext;

    constructor(ctx: ExecutionContext, env: Cloudflare.Env) {
      this.ctx = ctx;
      this.env = env;
    }
  },
}));

vi.mock('./postgres', () => ({
  applyStart: vi.fn(),
  applyHeartbeat: vi.fn(),
  applyStop: vi.fn(),
  getContainerUsageDb: vi.fn(),
  resolveBillingPolicy: vi.fn(),
}));

import { applyHeartbeat, applyStart, applyStop, resolveBillingPolicy } from './postgres';
import { ContainerUsageMeter } from './meter';
import { type BillingConfigEnv } from './billing-config';

const context = {
  service: 'cloud-agent-next',
  instanceId: 'instance-1',
  sku: 'cloud-agent-standard',
  subject: { type: 'user' as const, id: 'user-1' },
  actor: { type: 'user' as const, id: 'user-1' },
};

function createMeter(env: BillingConfigEnv = {}, props: unknown = { caller: 'cloud-agent-next' }) {
  return new ContainerUsageMeter(
    { passThroughOnException() {}, props, waitUntil() {} } as unknown as ExecutionContext,
    {
      WORKER_ENV: 'development',
      ...env,
    } as unknown as Cloudflare.Env
  );
}

function validStart(): RecordStartInput {
  return {
    ...context,
    startEpochMs: 123,
    idempotencyKey: startIdempotencyKey(context.service, context.instanceId, 123),
  };
}

function validHeartbeat(): RecordHeartbeatInput {
  return {
    service: context.service,
    instanceId: context.instanceId,
    startEpochMs: 123,
    idempotencyKey: heartbeatIdempotencyKey(context.service, context.instanceId, 123, 1),
    seq: 1,
    usageSinceLast: 300,
    context,
  };
}

function validStop(): RecordStopInput {
  return {
    service: context.service,
    instanceId: context.instanceId,
    startEpochMs: 123,
    idempotencyKey: stopIdempotencyKey(context.service, context.instanceId, 123),
    seq: 2,
    usageSinceLast: 15,
    reason: 'exit',
    exitCode: 0,
    context,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(applyStart).mockResolvedValue({ kind: 'applied', dedup: false, billingMode: 'shadow' });
  vi.mocked(applyHeartbeat).mockResolvedValue({
    kind: 'applied',
    dedup: false,
    billingMode: 'shadow',
    budget: { verdict: 'continue' },
  });
  vi.mocked(applyStop).mockResolvedValue({
    kind: 'applied',
    dedup: false,
    billingMode: 'shadow',
    budget: { verdict: 'continue' },
  });
});

describe('ContainerUsageMeter callers', () => {
  const calls = {
    getBillingMode: (meter: ContainerUsageMeter) =>
      meter.getBillingMode({ service: context.service, subject: context.subject }),
    getBillingPolicy: (meter: ContainerUsageMeter) =>
      meter.getBillingPolicy({ service: context.service, subject: context.subject }),
    recordStart: (meter: ContainerUsageMeter) => meter.recordStart(validStart()),
    recordHeartbeat: (meter: ContainerUsageMeter) => meter.recordHeartbeat(validHeartbeat()),
    recordStop: (meter: ContainerUsageMeter) => meter.recordStop(validStop()),
  };

  it.each(Object.entries(calls))(
    'refuses %s from any other named Worker before PostgreSQL',
    async (_name, call) => {
      vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      for (const caller of ['session-ingest', '', null]) {
        await expect(call(createMeter({}, { caller }))).rejects.toThrow('caller is not allowed');
      }
      for (const query of [applyStart, applyHeartbeat, applyStop, resolveBillingPolicy]) {
        expect(query).not.toHaveBeenCalled();
      }
    }
  );

  it.each([{ caller: 'cloud-agent-next' }, {}, undefined])(
    'admits the metered Worker, named or not yet named: %j',
    async props => {
      vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      vi.spyOn(console, 'log').mockImplementation(() => undefined);
      await expect(createMeter({}, props).recordStart(validStart())).resolves.toMatchObject({
        success: true,
      });
    }
  );
});

describe('ContainerUsageMeter', () => {
  it.each([
    ['charged', 'paid'],
    ['exempt', 'shadow'],
    ['shadow', 'shadow'],
  ] as const)('returns %s and preserves the legacy %s mapping', async (policy, mode) => {
    vi.mocked(resolveBillingPolicy).mockResolvedValue({ policy, admitted: true });
    const input = { service: context.service, subject: context.subject };
    const meter = createMeter();
    await expect(meter.getBillingPolicy(input)).resolves.toEqual({ policy, admitted: true });
    await expect(meter.getBillingMode(input)).resolves.toBe(mode);
    expect(applyStart).not.toHaveBeenCalled();
  });

  it('logs invalid getBillingPolicy input without subjects or raw input and preserves the error', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const error = await createMeter()
      .getBillingPolicy({
        service: 'INVALID SERVICE',
        subject: { type: 'user', id: 'private-subject-id' },
      } as never)
      .catch(error => error);

    expect(error).toBeInstanceOf(Error);
    expect(JSON.parse(log.mock.calls[0][0])).toEqual({
      message: 'Container billing policy lookup failed',
      event: 'container_billing_policy_failure',
      operation: 'getBillingPolicy',
      outcome: 'failed',
      reasonCode: 'invalid_input',
      errorName: error.name,
    });
    expect(JSON.stringify(log.mock.calls)).not.toContain('private-subject-id');
    expect(JSON.stringify(log.mock.calls)).not.toContain('INVALID SERVICE');
  });

  it('logs getBillingPolicy lookup failures and preserves the error', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const original = new Error('postgres unavailable');
    vi.mocked(resolveBillingPolicy).mockRejectedValueOnce(original);
    const error = await createMeter()
      .getBillingPolicy({
        service: 'cloud-agent-next-sandbox',
        subject: { type: 'user', id: 'private-subject-id' },
      })
      .catch(error => error);

    expect(error).toBe(original);
    expect(JSON.parse(log.mock.calls[0][0])).toEqual({
      message: 'Container billing policy lookup failed',
      event: 'container_billing_policy_failure',
      operation: 'getBillingPolicy',
      outcome: 'failed',
      reasonCode: 'lookup_failed',
      errorName: 'Error',
    });
    expect(JSON.stringify(log.mock.calls)).not.toContain('private-subject-id');
  });

  it('returns terminal policy denial without an acknowledgement', async () => {
    vi.mocked(applyStart).mockResolvedValueOnce({
      kind: 'rejected',
      code: 'shadow_not_admitted',
      message: 'Unavailable',
    });
    await expect(createMeter().recordStart(validStart())).resolves.toMatchObject({
      success: false,
      error: { code: 'shadow_not_admitted' },
    });
  });
  it('writes an admitted start directly to PostgreSQL', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    await expect(createMeter().recordStart(validStart())).resolves.toEqual({
      success: true,
      ack: { intervalId: 'cloud-agent-next:instance-1:123', durable: 'pg', dedup: false },
    });
    expect(applyStart).toHaveBeenCalledWith(
      expect.anything(),
      validStart(),
      'cloud-agent-next:instance-1:123',
      expect.stringMatching(/^[a-f0-9]{64}$/),
      expect.any(Number),
      expect.objectContaining({ enabled: false })
    );
    expect(log).toHaveBeenCalledWith(
      JSON.stringify({
        message: 'Container usage meter RPC completed',
        event: 'container_usage_rpc',
        operation: 'start',
        service: 'cloud-agent-next',
        outcome: 'accepted',
        dedup: false,
      })
    );
  });

  it('returns permanent SKU admission failures', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    vi.mocked(applyStart).mockResolvedValue({
      kind: 'rejected',
      code: 'sku_not_accepting_new_usage',
      message: 'Billing SKU is not accepting new usage',
    });
    await expect(createMeter().recordStart(validStart())).resolves.toEqual({
      success: false,
      error: {
        code: 'sku_not_accepting_new_usage',
        message: 'Billing SKU is not accepting new usage',
      },
    });
    expect(log).toHaveBeenCalledWith(
      expect.stringContaining('"rejectionCode":"sku_not_accepting_new_usage"')
    );
  });

  it('returns detailed insufficient-credit rejections from recordStart', async () => {
    vi.mocked(applyStart).mockResolvedValue({
      kind: 'rejected',
      code: 'insufficient_credits',
      message: 'Container billing requires at least $5.00 in remaining credits',
      remainingMicrodollars: 5_000_000,
      minimumRequiredMicrodollars: 5_000_000,
    });

    await expect(createMeter().recordStart(validStart())).resolves.toEqual({
      success: false,
      error: {
        code: 'insufficient_credits',
        message: 'Container billing requires at least $5.00 in remaining credits',
        remainingMicrodollars: 5_000_000,
        minimumRequiredMicrodollars: 5_000_000,
      },
    });
  });

  it('writes heartbeats directly and returns the shadow budget verdict', async () => {
    await expect(createMeter().recordHeartbeat(validHeartbeat())).resolves.toEqual({
      intervalId: 'cloud-agent-next:instance-1:123',
      durable: 'pg',
      dedup: false,
      billingMode: 'shadow',
      budget: { verdict: 'continue' },
    });
    expect(applyHeartbeat).toHaveBeenCalledOnce();
  });

  it('writes stops directly to PostgreSQL', async () => {
    await expect(createMeter().recordStop(validStop())).resolves.toEqual({
      intervalId: 'cloud-agent-next:instance-1:123',
      durable: 'pg',
      dedup: false,
    });
    expect(applyStop).toHaveBeenCalledOnce();
  });

  it('propagates transient PostgreSQL failures for bounded client retry', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    vi.mocked(applyHeartbeat).mockRejectedValue(new Error('postgres unavailable'));
    await expect(createMeter().recordHeartbeat(validHeartbeat())).rejects.toThrow(
      'postgres unavailable'
    );
    expect(log).toHaveBeenCalledWith(
      JSON.stringify({
        message: 'Container usage meter RPC completed',
        event: 'container_usage_rpc',
        operation: 'heartbeat',
        service: 'cloud-agent-next',
        outcome: 'failed',
        errorName: 'Error',
      })
    );
  });

  it('does not expose internal start helpers on ContainerUsageMeter.prototype over Workers RPC', () => {
    expect('applyStart' in ContainerUsageMeter.prototype).toBe(false);
    expect(Object.getOwnPropertyNames(ContainerUsageMeter.prototype).sort()).toEqual([
      'constructor',
      'getBillingMode',
      'getBillingPolicy',
      'recordHeartbeat',
      'recordStart',
      'recordStop',
    ]);
  });
});
