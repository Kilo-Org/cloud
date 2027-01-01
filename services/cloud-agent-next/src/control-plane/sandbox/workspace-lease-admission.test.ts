import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  COMPUTE_ADMISSION_TIMEOUT_MS,
  FACTORY_DELIVERY_ADMISSION_TIMEOUT_MS,
} from '../../shared/control-plane-timers.js';
import type * as WorkspaceSpecModule from './workspace-spec.js';
import {
  computeAdmissionTimeoutMs,
  previewWorkspaceComputeAdmission,
  workspaceComputeAdmission,
} from './workspace-lease.js';

const spec = vi.hoisted(() => {
  const payload = {
    owner: { userId: 'user-1', orgId: null },
    providerBinding: { kind: 'cloudflare-containers' },
    allocation: 'cloudflare-containers-standard-3',
  };
  return {
    ordinary: { contract: 'sandbox_v1', spec: payload },
    factory: {
      contract: 'sandbox_v1',
      spec: { ...payload, factoryGrantId: '00000000-0000-4000-8000-000000000002' },
    },
    legacy: { contract: 'legacy_chat_workspace', spec: payload },
    current: null as unknown,
    reads: 0,
  };
});

vi.mock('./workspace-spec.js', async importOriginal => ({
  ...(await importOriginal<typeof WorkspaceSpecModule>()),
  readWorkspaceSpec: () => {
    spec.reads += 1;
    return spec.current;
  },
  isSandboxV1Workspace: (record: unknown) =>
    (record as { contract?: string } | null)?.contract === 'sandbox_v1',
}));

beforeEach(() => {
  spec.current = spec.ordinary;
  spec.reads = 0;
});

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

describe('workspaceComputeAdmission spec reads', () => {
  it.each([
    ['an ordinary authoritative admission', false, 'authoritative'],
    ['a factory authoritative admission', true, 'authoritative'],
    ['an ordinary preview admission', false, 'preview'],
    ['a factory preview admission', true, 'preview'],
  ] as const)(
    'reads and validates the workspace spec once for %s',
    async (_case, factory, mode) => {
      spec.current = factory ? spec.factory : spec.ordinary;
      const h = harness();
      h.lease.admit.mockResolvedValue({ ok: true });

      await expect(
        mode === 'authoritative'
          ? workspaceComputeAdmission(
              h.platform as never,
              {} as never,
              h.owners as never,
              'alloc-1'
            )
          : previewWorkspaceComputeAdmission(
              h.platform as never,
              {} as never,
              h.owners as never,
              'alloc-1'
            )
      ).resolves.toEqual({ ok: true });
      expect(spec.reads).toBe(1);
      expect(h.lease.admit).toHaveBeenCalledTimes(1);
      if (factory) {
        expect(h.lease.admit).toHaveBeenCalledWith(
          expect.objectContaining({
            factoryWorkspace: expect.objectContaining({
              factoryGrantId: expect.anything(),
            }),
          })
        );
      } else {
        expect(h.lease.admit).toHaveBeenCalledWith(
          expect.not.objectContaining({ factoryWorkspace: expect.anything() })
        );
      }
    }
  );

  it('admits a non sandbox v1 workspace without calling billing admission', async () => {
    spec.current = spec.legacy;
    const h = harness();

    await expect(
      workspaceComputeAdmission(h.platform as never, {} as never, h.owners as never, 'alloc-1')
    ).resolves.toEqual({ ok: true });
    expect(h.lease.admit).not.toHaveBeenCalled();
    expect(spec.reads).toBe(1);
  });
});

describe('workspaceComputeAdmission timeouts', () => {
  it.each([
    ['an ordinary workspace', () => spec.ordinary, COMPUTE_ADMISSION_TIMEOUT_MS],
    ['a factory workspace', () => spec.factory, FACTORY_DELIVERY_ADMISSION_TIMEOUT_MS],
  ] as const)('uses the %s timeout', (_case, workspace, expected) => {
    spec.current = workspace();
    expect(computeAdmissionTimeoutMs({} as never)).toBe(expected);
  });

  it('returns retryable when the caller deadline has already passed', async () => {
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(1_000_000);
    try {
      const h = harness();
      h.lease.admit.mockResolvedValue({ ok: true });

      await expect(
        workspaceComputeAdmission(
          h.platform as never,
          {} as never,
          h.owners as never,
          'alloc-1',
          999_999
        )
      ).resolves.toEqual({
        ok: false,
        reason: 'entitlement_check_unavailable',
        retryable: true,
      });
    } finally {
      nowSpy.mockRestore();
    }
  });

  it.each([
    ['ordinary', () => spec.ordinary, COMPUTE_ADMISSION_TIMEOUT_MS],
    ['factory', () => spec.factory, FACTORY_DELIVERY_ADMISSION_TIMEOUT_MS],
  ] as const)(
    'bounds a %s admission by its workspace timeout even with a later caller deadline',
    async (_case, workspace, timeoutMs) => {
      vi.useFakeTimers();
      try {
        vi.setSystemTime(1_000_000);
        spec.current = workspace();
        const h = harness();
        h.lease.admit.mockReturnValue(new Promise(() => {}));

        const pending = workspaceComputeAdmission(
          h.platform as never,
          {} as never,
          h.owners as never,
          'alloc-1',
          2_000_000
        );
        let settled = false;
        void pending.then(() => {
          settled = true;
        });

        await vi.advanceTimersByTimeAsync(timeoutMs - 1);
        expect(settled).toBe(false);
        await vi.advanceTimersByTimeAsync(1);
        expect(settled).toBe(true);
        await expect(pending).resolves.toEqual({
          ok: false,
          reason: 'entitlement_check_unavailable',
          retryable: true,
        });
      } finally {
        vi.useRealTimers();
      }
    }
  );
});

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

  it('forwards the attempt account read to fresh admission', async () => {
    const h = harness({ currentGeneration: 'gen-1' });
    h.lease.admit.mockResolvedValue({
      ok: true,
      freshAdmission: { policy: 'charged', admitted: true },
    });
    const accountAdmission = { read: vi.fn() };
    await expect(
      workspaceComputeAdmission(
        h.platform as never,
        {} as never,
        h.owners as never,
        'alloc-1',
        undefined,
        accountAdmission
      )
    ).resolves.toMatchObject({ ok: true });
    expect(h.lease.admit).toHaveBeenCalledWith(expect.objectContaining({ accountAdmission }));
  });

  it('reads the workspace spec once per compute admission evaluation', async () => {
    const h = harness({ currentGeneration: 'gen-1' });
    h.lease.admit.mockResolvedValue({
      ok: true,
      freshAdmission: { policy: 'charged', admitted: true },
    });

    await expect(
      workspaceComputeAdmission(h.platform as never, {} as never, h.owners as never, 'alloc-1')
    ).resolves.toMatchObject({ ok: true });
    expect(spec.reads).toBe(1);
  });

  it('reads the workspace spec once per preview evaluation', async () => {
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
    ).resolves.toMatchObject({ ok: true });
    expect(spec.reads).toBe(1);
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
});
