import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { CONTROL_PLANE_TIMERS } from '../../shared/control-plane-timers.js';
import type { ProviderAdapter } from '../../sandbox-control/provider.js';
import type * as WorkspaceSpecModule from './workspace-spec.js';
import type { StoredProviderPin } from './provider-adapters.js';
import { createProviderRuntime } from './provider-runtime.js';
import { createSessionPeers } from './session-peers.js';
import { createWorkspaceLeaseState, workspaceComputeAdmission } from './workspace-lease.js';

const workspaceSpec = vi.hoisted(() => ({ current: null as unknown }));

vi.mock('./workspace-spec.js', async importOriginal => ({
  ...(await importOriginal<typeof WorkspaceSpecModule>()),
  readWorkspaceSpec: () => workspaceSpec.current,
}));

const SANDBOX_V1_SPEC = {
  contract: 'sandbox_v1',
  desiredState: 'ready',
  workspaceId: 'ws-1',
  spec: {
    owner: { userId: 'user-1', orgId: null },
    providerBinding: { kind: 'cloudflare-containers' },
    allocation: 'cloudflare-containers-standard-3',
  },
};

function serialQueue() {
  let tail: Promise<unknown> = Promise.resolve();
  return {
    enqueue<T>(task: () => Promise<T> | T): Promise<T> {
      const run = tail.then(task, task);
      tail = run.then(
        () => undefined,
        () => undefined
      );
      return run;
    },
  };
}

async function settleWithin<T>(operation: Promise<T>, advanceMs: number): Promise<T> {
  let settled = false;
  const observed = operation.then(
    value => {
      settled = true;
      return { ok: true as const, value };
    },
    error => {
      settled = true;
      return { ok: false as const, error };
    }
  );
  for (let index = 0; index < 8; index++) await Promise.resolve();
  await vi.advanceTimersByTimeAsync(advanceMs);
  await Promise.resolve();
  expect(settled).toBe(true);
  const result = await observed;
  if (!result.ok) throw result.error;
  return result.value;
}

function memoryKv() {
  const entries = new Map<string, unknown>();
  return {
    get: <T>(key: string) => entries.get(key) as T | undefined,
    put: (key: string, value: unknown) => {
      entries.set(key, value);
    },
  } as unknown as DurableObjectStorage['kv'];
}

describe('Sandbox DO serial queue timeout resilience', () => {
  it('runs later queued operations after a stalled compute admission times out', async () => {
    vi.useFakeTimers();
    onTestFinished(() => {
      vi.useRealTimers();
    });
    workspaceSpec.current = SANDBOX_V1_SPEC;
    const stall = new Promise<never>(() => {});
    const lease = createWorkspaceLeaseState(memoryKv(), () => stall);
    const owners = {
      lease,
      allocation: {
        read: vi.fn(async () => ({ kind: 'connected' as const, allocationId: 'alloc-1' })),
      },
      provider: { adapter: () => ({}) },
    };
    const platform = { sandboxId: 'sbx-test', env: () => ({}) };
    const queue = serialQueue();
    let followingRan = false;

    const admission = queue.enqueue(() =>
      workspaceComputeAdmission(platform as never, {} as never, owners as never, 'alloc-1')
    );
    const following = queue.enqueue(() => {
      followingRan = true;
      return 'ok' as const;
    });

    await expect(settleWithin(admission, 5_000)).resolves.toEqual({
      ok: false,
      reason: 'entitlement_check_unavailable',
      retryable: true,
    });
    await expect(following).resolves.toBe('ok');
    expect(followingRan).toBe(true);
  });

  it('runs later queued operations after a stalled billing generation read times out', async () => {
    vi.useFakeTimers();
    onTestFinished(() => {
      vi.useRealTimers();
    });
    workspaceSpec.current = SANDBOX_V1_SPEC;
    const lease = createWorkspaceLeaseState(memoryKv(), () => {
      throw new Error('admission should not run while the recorded generation is unavailable');
    });
    lease.recordBillingAdmission({
      allocationId: 'alloc-1',
      admitted: true,
      policy: 'charged',
      billingGeneration: 'gen-1',
    });
    const owners = {
      lease,
      allocation: {
        read: vi.fn(async () => ({ kind: 'connected' as const, allocationId: 'alloc-1' })),
      },
      provider: {
        adapter: () => ({
          getBillingProjection: () => new Promise<never>(() => {}),
        }),
      },
    };
    const platform = { sandboxId: 'sbx-test', env: () => ({}) };
    const queue = serialQueue();
    let followingRan = false;

    const admission = queue.enqueue(() =>
      workspaceComputeAdmission(platform as never, {} as never, owners as never, 'alloc-1')
    );
    const following = queue.enqueue(() => {
      followingRan = true;
      return 'ok' as const;
    });

    await expect(settleWithin(admission, 5_000)).resolves.toEqual({
      ok: false,
      reason: 'billing_generation_unavailable',
      retryable: true,
    });
    await expect(following).resolves.toBe('ok');
    expect(followingRan).toBe(true);
  });

  it('runs later queued operations after a stalled provider billing projection times out', async () => {
    vi.useFakeTimers();
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const adapter = {
      id: 'containers',
      getBillingProjection: () => new Promise<never>(() => {}),
    } as unknown as ProviderAdapter;
    const runtime = createProviderRuntime({} as never, {} as DurableObjectStorage, 'sbx-test', {
      build: () => adapter,
      timers: () => CONTROL_PLANE_TIMERS.sandbox,
      idleTimeoutMs: () => 60_000,
    });
    runtime.use(
      {
        provider: 'cloudflare-containers',
        allocationName: 'sbx-test',
        configuration: null,
        billing: null,
        containment: null,
      } as StoredProviderPin,
      adapter
    );
    const queue = serialQueue();
    let followingRan = false;

    const projection = queue.enqueue(() => runtime.billingProjection());
    const following = queue.enqueue(() => {
      followingRan = true;
      return 'ok' as const;
    });

    await expect(settleWithin(projection, 5_000)).resolves.toMatchObject({
      payer: null,
      sku: null,
      blocked: false,
    });
    await expect(following).resolves.toBe('ok');
    expect(followingRan).toBe(true);
  });

  it('runs later queued operations after a stalled reset notice times out and keeps the marker', async () => {
    vi.useFakeTimers();
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const peer = {
      recordWorkspaceReset: vi.fn(() => new Promise<boolean>(() => {})),
    };
    const ctx = {
      storage: {
        get: vi.fn(async (key: string) => (key === 'control_plane_owner' ? 'owner-1' : undefined)),
      },
      waitUntil: vi.fn(),
    };
    const sessions = createSessionPeers(ctx as never, {} as never, 'sbx-test', {
      timers: () => CONTROL_PLANE_TIMERS.sandbox,
      allocation: vi.fn(async () => ({}) as never),
      peerFor: () => peer as never,
    });
    let resetMarker = true;
    const queue = serialQueue();
    let followingRan = false;

    const recorded = queue.enqueue(async () => {
      const accepted = await sessions.recordWorkspaceReset(
        'workspace_00000000-0000-0000-0000-000000000000',
        'attempt-1',
        'detail'
      );
      if (accepted) resetMarker = false;
      return accepted;
    });
    const following = queue.enqueue(() => {
      followingRan = true;
      return 'ok' as const;
    });

    await expect(settleWithin(recorded, 5_000)).resolves.toBe(false);
    await expect(following).resolves.toBe('ok');
    expect(followingRan).toBe(true);
    expect(resetMarker).toBe(true);
    expect(peer.recordWorkspaceReset).toHaveBeenCalledWith({
      attemptId: 'attempt-1',
      detail: 'detail',
    });
  });
});
