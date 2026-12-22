import { describe, expect, it, onTestFinished, vi } from 'vitest';
import type * as WorkspaceSpecModule from './workspace-spec.js';
import { previewWorkspaceComputeAdmission, workspaceComputeAdmission } from './workspace-lease.js';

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

const spec = vi.hoisted(() => ({
  contract: 'sandbox_v1',
  spec: {
    owner: { userId: 'user-1', orgId: null },
    providerBinding: { kind: 'cloudflare-containers' },
    allocation: 'cloudflare-containers-standard-3',
  },
}));

vi.mock('./workspace-spec.js', async importOriginal => ({
  ...(await importOriginal<typeof WorkspaceSpecModule>()),
  readWorkspaceSpec: () => spec,
  isSandboxV1Workspace: () => true,
}));

function harness(options?: {
  recorded?: {
    allocationId: string;
    admitted: true;
    policy?: 'charged' | 'exempt' | 'shadow';
    billingGeneration?: string;
  };
  currentGeneration?: string;
  projectionUnavailable?: boolean;
  currentAllocationId?: string | null;
}) {
  const lease = {
    readBillingAdmission: vi.fn((allocationId: string | null) =>
      options?.recorded?.allocationId === allocationId ? options.recorded : undefined
    ),
    recordBillingAdmission: vi.fn(),
    admit: vi.fn(),
  };
  const getBillingProjection = vi.fn(async () => {
    if (options?.projectionUnavailable === true) throw new Error('projection unavailable');
    return options?.currentGeneration === undefined
      ? undefined
      : {
          sandboxClassName: 'SandboxContainersStandard3' as const,
          blocked: false,
          admittedGeneration: options.currentGeneration,
        };
  });
  const owners = {
    lease,
    allocation: {
      read: vi.fn(async () => ({
        kind: 'connected' as const,
        allocationId: options?.currentAllocationId ?? 'alloc-1',
      })),
    },
    provider: { adapter: () => ({ getBillingProjection }) },
  };
  const platform = {
    env: () => ({}),
    sandboxId: 'sbx-000000000000000000000000000000000000000000000000',
  };
  return { lease, owners, platform, getBillingProjection };
}

describe('workspaceComputeAdmission recorded admission', () => {
  it('reuses a recorded admission while the admitted billing generation is current', async () => {
    const h = harness({
      recorded: {
        allocationId: 'alloc-1',
        admitted: true,
        policy: 'charged',
        billingGeneration: 'gen-1',
      },
      currentGeneration: 'gen-1',
    });
    h.lease.admit.mockResolvedValue({ ok: true });

    await expect(
      workspaceComputeAdmission(h.platform as never, {} as never, h.owners as never, 'alloc-1')
    ).resolves.toEqual({ ok: true });
    expect(h.lease.admit).toHaveBeenCalledWith(
      expect.objectContaining({
        recordedAdmission: {
          admitted: true,
          policy: 'charged',
          billingGeneration: 'gen-1',
        },
      })
    );
    expect(h.lease.recordBillingAdmission).not.toHaveBeenCalled();
  });

  it('treats a projection failure as retryable and countable during renewal', async () => {
    const h = harness({
      recorded: {
        allocationId: 'alloc-1',
        admitted: true,
        policy: 'charged',
        billingGeneration: 'gen-1',
      },
      projectionUnavailable: true,
    });

    await expect(
      workspaceComputeAdmission(h.platform as never, {} as never, h.owners as never, 'alloc-1')
    ).resolves.toEqual({
      ok: false,
      reason: 'billing_generation_unavailable',
      retryable: true,
    });
    expect(h.lease.admit).not.toHaveBeenCalled();
  });

  it('returns retryable when the projection fails while recording fresh admission', async () => {
    const h = harness({ projectionUnavailable: true });
    h.lease.admit.mockResolvedValue({
      ok: true,
      freshAdmission: { policy: 'charged', admitted: true },
    });

    await expect(
      workspaceComputeAdmission(h.platform as never, {} as never, h.owners as never, 'alloc-1')
    ).resolves.toEqual({
      ok: false,
      reason: 'billing_generation_unavailable',
      retryable: true,
    });
    expect(h.lease.recordBillingAdmission).not.toHaveBeenCalled();
  });

  it('requires fresh admission and a new record after a replacement generation', async () => {
    const h = harness({
      recorded: {
        allocationId: 'alloc-1',
        admitted: true,
        policy: 'charged',
        billingGeneration: 'gen-1',
      },
      currentGeneration: 'gen-2',
    });
    h.lease.admit.mockResolvedValue({
      ok: true,
      freshAdmission: { policy: 'charged', admitted: true },
    });

    await expect(
      workspaceComputeAdmission(h.platform as never, {} as never, h.owners as never, 'alloc-1')
    ).resolves.toMatchObject({ ok: true });
    expect(h.lease.admit).toHaveBeenCalledWith(
      expect.not.objectContaining({ recordedAdmission: expect.anything() })
    );
    expect(h.lease.recordBillingAdmission).toHaveBeenCalledWith({
      allocationId: 'alloc-1',
      admitted: true,
      policy: 'charged',
      billingGeneration: 'gen-2',
    });
  });

  it('does not reuse a record without a confirmed generation', async () => {
    const h = harness({
      recorded: {
        allocationId: 'alloc-1',
        admitted: true,
        policy: 'charged',
      },
      currentGeneration: 'gen-1',
    });
    h.lease.admit.mockResolvedValue({
      ok: true,
      freshAdmission: { policy: 'exempt', admitted: true },
    });

    await expect(
      workspaceComputeAdmission(h.platform as never, {} as never, h.owners as never, 'alloc-1')
    ).resolves.toMatchObject({ ok: true });
    expect(h.lease.admit).toHaveBeenCalledWith(
      expect.not.objectContaining({ recordedAdmission: expect.anything() })
    );
    expect(h.lease.recordBillingAdmission).toHaveBeenCalledWith({
      allocationId: 'alloc-1',
      admitted: true,
      policy: 'exempt',
      billingGeneration: 'gen-1',
    });
  });

  it('records a fresh admission only while the allocation is still current', async () => {
    const h = harness({
      currentGeneration: 'gen-1',
      currentAllocationId: 'alloc-2',
    });
    h.lease.admit.mockResolvedValue({
      ok: true,
      freshAdmission: { policy: 'charged', admitted: true },
    });

    await expect(
      workspaceComputeAdmission(h.platform as never, {} as never, h.owners as never, 'alloc-1')
    ).resolves.toMatchObject({ ok: true });
    expect(h.lease.recordBillingAdmission).not.toHaveBeenCalled();
  });

  it('previews fresh admission without recording or reading the projection', async () => {
    const h = harness({ currentGeneration: 'gen-1' });
    h.lease.admit.mockResolvedValue({
      ok: true,
      freshAdmission: { policy: 'exempt', admitted: true },
    });

    await expect(
      previewWorkspaceComputeAdmission(
        h.platform as never,
        {} as never,
        h.owners as never,
        'alloc-1'
      )
    ).resolves.toMatchObject({
      ok: true,
      freshAdmission: { policy: 'exempt', admitted: true },
    });
    expect(h.lease.recordBillingAdmission).not.toHaveBeenCalled();
    expect(h.getBillingProjection).not.toHaveBeenCalled();
  });

  it('does not reuse an admission recorded for another allocation and records only a confirmed generation', async () => {
    const h = harness({
      recorded: {
        allocationId: 'alloc-old',
        admitted: true,
        policy: 'charged',
        billingGeneration: 'gen-1',
      },
    });
    h.lease.admit.mockResolvedValue({
      ok: true,
      freshAdmission: { policy: 'exempt', admitted: true },
    });

    await expect(
      workspaceComputeAdmission(h.platform as never, {} as never, h.owners as never, 'alloc-new')
    ).resolves.toMatchObject({ ok: true });
    expect(h.lease.admit).toHaveBeenCalledWith(
      expect.not.objectContaining({ recordedAdmission: expect.anything() })
    );
    expect(h.lease.recordBillingAdmission).not.toHaveBeenCalled();
  });

  it('bounds a stalled admission and returns retryable unavailable', async () => {
    vi.useFakeTimers();
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const h = harness();
    h.lease.admit.mockImplementation(() => new Promise(() => {}));

    const admission = workspaceComputeAdmission(
      h.platform as never,
      {} as never,
      h.owners as never,
      'alloc-1'
    );
    await expect(settleWithin(admission, 5_000)).resolves.toEqual({
      ok: false,
      reason: 'entitlement_check_unavailable',
      retryable: true,
    });
  });

  it('caps a stalled admission by the create deadline', async () => {
    vi.useFakeTimers();
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const h = harness();
    h.lease.admit.mockImplementation(() => new Promise(() => {}));

    const admission = workspaceComputeAdmission(
      h.platform as never,
      {} as never,
      h.owners as never,
      'alloc-1',
      { deadlineAt: Date.now() + 500 }
    );
    await expect(settleWithin(admission, 600)).resolves.toEqual({
      ok: false,
      reason: 'entitlement_check_unavailable',
      retryable: true,
    });
  });

  it('bounds a stalled billing projection during renewal and returns retryable unavailable', async () => {
    vi.useFakeTimers();
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const h = harness({
      recorded: {
        allocationId: 'alloc-1',
        admitted: true,
        policy: 'charged',
        billingGeneration: 'gen-1',
      },
    });
    h.getBillingProjection.mockImplementation(() => new Promise(() => {}));

    const admission = workspaceComputeAdmission(
      h.platform as never,
      {} as never,
      h.owners as never,
      'alloc-1'
    );
    await expect(settleWithin(admission, 5_000)).resolves.toEqual({
      ok: false,
      reason: 'billing_generation_unavailable',
      retryable: true,
    });
    expect(h.lease.admit).not.toHaveBeenCalled();
  });

  it('bounds a stalled billing projection while recording fresh admission', async () => {
    vi.useFakeTimers();
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const h = harness();
    h.lease.admit.mockResolvedValue({
      ok: true,
      freshAdmission: { policy: 'charged', admitted: true },
    });
    h.getBillingProjection.mockImplementation(() => new Promise(() => {}));

    const admission = workspaceComputeAdmission(
      h.platform as never,
      {} as never,
      h.owners as never,
      'alloc-1'
    );
    await expect(settleWithin(admission, 5_000)).resolves.toEqual({
      ok: false,
      reason: 'billing_generation_unavailable',
      retryable: true,
    });
    expect(h.lease.recordBillingAdmission).not.toHaveBeenCalled();
  });

  it('bounds a stalled preview admission and returns retryable unavailable', async () => {
    vi.useFakeTimers();
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const h = harness();
    h.lease.admit.mockImplementation(() => new Promise(() => {}));

    const admission = previewWorkspaceComputeAdmission(
      h.platform as never,
      {} as never,
      h.owners as never,
      'alloc-1'
    );
    await expect(settleWithin(admission, 5_000)).resolves.toEqual({
      ok: false,
      reason: 'entitlement_check_unavailable',
      retryable: true,
    });
  });

  it('bounds a stalled preview billing projection and returns retryable unavailable', async () => {
    vi.useFakeTimers();
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const h = harness({
      recorded: {
        allocationId: 'alloc-1',
        admitted: true,
        policy: 'charged',
        billingGeneration: 'gen-1',
      },
    });
    h.getBillingProjection.mockImplementation(() => new Promise(() => {}));

    const admission = previewWorkspaceComputeAdmission(
      h.platform as never,
      {} as never,
      h.owners as never,
      'alloc-1'
    );
    await expect(settleWithin(admission, 5_000)).resolves.toEqual({
      ok: false,
      reason: 'billing_generation_unavailable',
      retryable: true,
    });
    expect(h.lease.admit).not.toHaveBeenCalled();
  });
});
