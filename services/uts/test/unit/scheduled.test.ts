import { UTS_ENDPOINTS } from '@kilocode/uts-contracts';
import { describe, expect, it, vi } from 'vitest';
import type * as DbClient from '../../src/db/client';
import { OPERATION_DEADLINE_MS, withIdentityStore } from '../../src/db/client';
import { KEY_SET_SHARD_COUNT } from '../../src/dos/stubs';
import type { Env, UtsConfig } from '../../src/env';
import { sweepNotices } from '../../src/notices/dispatch';
import { sweepBackchannelLogouts } from '../../src/oauth/backchannel-logout-outbox';
import {
  AUDIT_RELAY_START_DEADLINE_MS,
  LOGIN_ROTATION_DEADLINE_MS,
  MAINTENANCE_DEADLINE_MS,
  loginRotationStep,
  parkedKeySetShardForMinute,
  runScheduledMaintenance,
  scheduled,
  startRelays,
} from '../../src/scheduled';
import { KEY_SET_ACTIVE_SHARD_COUNT } from '../../src/signer-keys';

vi.mock('../../src/db/client', async importOriginal => {
  const actual = await importOriginal<typeof DbClient>();
  return {
    ...actual,
    withIdentityStore: vi.fn(async () => undefined as never),
  };
});

vi.mock('../../src/notices/dispatch', () => ({
  retainNotices: vi.fn(async () => undefined),
  sweepNotices: vi.fn(async () => undefined),
}));

vi.mock('../../src/oauth/backchannel-logout-outbox', () => ({
  backchannelLogoutOutboxAccess: vi.fn(() => async () => undefined),
  sweepBackchannelLogouts: vi.fn(async () => undefined),
}));

describe('runScheduledMaintenance', () => {
  it('gives the minute cron maintenance a deadline longer than the request default', async () => {
    const context = { waitUntil: () => undefined };
    await runScheduledMaintenance('postgres://unused', context);
    expect(withIdentityStore).toHaveBeenCalledWith(
      'postgres://unused',
      context,
      expect.any(Function),
      { operationDeadlineMillis: MAINTENANCE_DEADLINE_MS }
    );
    expect(MAINTENANCE_DEADLINE_MS).toBeGreaterThan(OPERATION_DEADLINE_MS);
  });
});

const NOW = Date.UTC(2026, 0, 1, 0, 1);

const config: UtsConfig = {
  environment: 'production',
  endpoints: UTS_ENDPOINTS.production,
  jurisdiction: 'eu',
  relyingParty: { rpId: 'example.test', origins: ['https://example.test'] },
  managerBaseUrl: null,
  loginRotation: { status: 'on', cloudflareBaseUrl: null, periodMs: 30_000 },
};

type FakeNamespace = {
  jurisdiction: () => FakeNamespace;
  getByName: (name: string, options?: DurableObjectNamespaceGetDurableObjectOptions) => unknown;
};

function namespaceOf(getByName: FakeNamespace['getByName']): FakeNamespace {
  const namespace: FakeNamespace = {
    jurisdiction: () => namespace,
    getByName,
  };
  return namespace;
}

function stalled(options: Array<DurableObjectNamespaceGetDurableObjectOptions | undefined>) {
  const entered = Promise.withResolvers<void>();
  const run = vi.fn(async () => {
    entered.resolve();
    return await new Promise<never>(() => undefined);
  });
  return {
    entered: entered.promise,
    run,
    namespace: namespaceOf((_name, getOptions) => {
      options.push(getOptions);
      return { run };
    }),
  };
}

describe('scheduled Durable Object deadlines', () => {
  it('times out a stalled audit relay shard without starving the remaining shards', async () => {
    vi.useFakeTimers({ now: NOW });
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const options: Array<DurableObjectNamespaceGetDurableObjectOptions | undefined> = [];
      const entered = Promise.withResolvers<void>();
      const armed = vi.fn(async () => true);
      const stalledShard = vi.fn(async () => {
        entered.resolve();
        return await new Promise<never>(() => undefined);
      });
      const target = {
        UTS_AUDIT_RELAY_DO: namespaceOf((name, getOptions) => {
          options.push(getOptions);
          return { ensureStarted: name === 'production:audit-relay:3' ? stalledShard : armed };
        }),
      } as unknown as Env;
      let settled = false;
      const pending = startRelays(target, config).then(() => {
        settled = true;
      });
      await entered.promise;
      await vi.advanceTimersByTimeAsync(AUDIT_RELAY_START_DEADLINE_MS - 1);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await pending;
      expect(settled).toBe(true);
      expect(armed).toHaveBeenCalledTimes(7);
      expect(options).toEqual(
        Array.from({ length: 8 }, () => ({
          locationHint: 'weur',
          retry: { timeoutMs: AUDIT_RELAY_START_DEADLINE_MS },
        }))
      );
      const notStarted = errors.mock.calls
        .map(([line]) => String(line))
        .filter(line => line.startsWith('{"event":"uts.audit_relay.not_started"'))
        .map(line => JSON.parse(line));
      expect(notStarted).toEqual([
        { event: 'uts.audit_relay.not_started', shard: 3, error: 'TimeoutError' },
      ]);
    } finally {
      errors.mockRestore();
      vi.useRealTimers();
    }
  });

  it('times out a stalled login rotation RPC with TimeoutError and bounded retry options', async () => {
    vi.useFakeTimers({ now: NOW });
    try {
      const options: Array<DurableObjectNamespaceGetDurableObjectOptions | undefined> = [];
      const rotation = stalled(options);
      const target = {
        UTS_LOGIN_ROTATION_DO: rotation.namespace,
      } as unknown as Env;
      let outcome: unknown;
      const pending = loginRotationStep(target, config).then(
        () => {
          outcome = { status: 'fulfilled' };
        },
        error => {
          outcome = { status: 'rejected', error };
        }
      );
      await rotation.entered;
      await vi.advanceTimersByTimeAsync(LOGIN_ROTATION_DEADLINE_MS - 1);
      expect(outcome).toBeUndefined();
      await vi.advanceTimersByTimeAsync(1);
      await pending;
      expect(outcome).toMatchObject({ status: 'rejected', error: { name: 'TimeoutError' } });
      expect(options).toEqual([
        { locationHint: 'weur', retry: { timeoutMs: LOGIN_ROTATION_DEADLINE_MS } },
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('settles scheduled() cleanly and runs downstream steps when relay and rotation objects stall', async () => {
    vi.useFakeTimers({ now: NOW });
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const logs = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const noticeSweep = vi.mocked(sweepNotices);
    const backchannelSweep = vi.mocked(sweepBackchannelLogouts);
    noticeSweep.mockClear();
    backchannelSweep.mockClear();
    try {
      const relayEntered = Promise.withResolvers<void>();
      const armed = vi.fn(async () => true);
      const relay = {
        UTS_AUDIT_RELAY_DO: namespaceOf(name => ({
          ensureStarted:
            name === 'production:audit-relay:0'
              ? async () => {
                  relayEntered.resolve();
                  return await new Promise<never>(() => undefined);
                }
              : armed,
        })),
      };
      const rotationOptions: Array<DurableObjectNamespaceGetDurableObjectOptions | undefined> = [];
      const rotation = stalled(rotationOptions);
      const target = {
        ...relay,
        UTS_LOGIN_ROTATION_DO: rotation.namespace,
        IDENTITY_STORE: { connectionString: 'postgres://unused' },
        UTS_ENVIRONMENT: 'production',
        DO_JURISDICTION: 'eu',
        PAT_LOOKUP_CONNECTIONS: '32',
        WEBAUTHN_RP_ID: 'example.test',
        WEBAUTHN_ORIGINS: 'https://example.test',
        LOGIN_ROTATION: 'on',
      } as unknown as Env;
      let settled = false;
      const pending = scheduled({ scheduledTime: NOW } as ScheduledController, target, {
        waitUntil: () => undefined,
      } as unknown as ExecutionContext).then(() => {
        settled = true;
      });
      await relayEntered.promise;
      await vi.advanceTimersByTimeAsync(AUDIT_RELAY_START_DEADLINE_MS);
      expect(armed).toHaveBeenCalledTimes(7);
      expect(noticeSweep).toHaveBeenCalledTimes(1);
      expect(backchannelSweep).toHaveBeenCalledTimes(1);
      await rotation.entered;
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(LOGIN_ROTATION_DEADLINE_MS);
      await pending;
      expect(settled).toBe(true);
      const maintenanceFailures = errors.mock.calls
        .map(([line]) => String(line))
        .filter(line => line.startsWith('{"event":"uts.maintenance.failed"'))
        .map(line => JSON.parse(line));
      expect(maintenanceFailures).toEqual([
        {
          event: 'uts.maintenance.failed',
          step: 'login_rotation',
          error: 'TimeoutError',
        },
      ]);
      expect(rotationOptions).toEqual([
        { locationHint: 'weur', retry: { timeoutMs: LOGIN_ROTATION_DEADLINE_MS } },
      ]);
    } finally {
      logs.mockRestore();
      errors.mockRestore();
      vi.useRealTimers();
    }
  });
});

describe('parkedKeySetShardForMinute', () => {
  // A top of hour aligned to a whole 6-hour epoch cycle, so shard 2 is due first.
  const cycleTop = Math.floor(Date.UTC(2026, 0, 1) / (6 * 3_600_000)) * 6 * 3_600_000;

  it('returns null outside the top of an hour', () => {
    const top = cycleTop;
    expect(parkedKeySetShardForMinute(top + 60_000)).toBeNull();
    expect(parkedKeySetShardForMinute(top + 59 * 60_000)).toBeNull();
    expect(parkedKeySetShardForMinute(top + 3_600_000 + 90_000)).toBeNull();
  });

  it('rotates one parked shard per hour over shards 2..7 in a 6-hour cycle', () => {
    const top = cycleTop;
    const parked = KEY_SET_SHARD_COUNT - KEY_SET_ACTIVE_SHARD_COUNT;
    expect(parked).toBe(6);
    const shards = Array.from({ length: parked }, (_, hour) =>
      parkedKeySetShardForMinute(top + hour * 3_600_000)
    );
    expect(shards).toEqual([2, 3, 4, 5, 6, 7]);
    // The cycle repeats: hour 6 lands on the first parked shard again.
    expect(parkedKeySetShardForMinute(top + 6 * 3_600_000)).toBe(2);
    expect(parkedKeySetShardForMinute(top + 7 * 3_600_000)).toBe(3);
    // Any second inside the top minute still counts as the top of the hour.
    expect(parkedKeySetShardForMinute(top + 45_000)).toBe(2);
  });
});
