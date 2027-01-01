import { beforeEach, describe, expect, it, vi } from 'vitest';
import * as WorkspaceSpecModule from './workspace-spec.js';
import { previewWorkspaceComputeAdmission, workspaceComputeAdmission } from './workspace-lease.js';

const spec = vi.hoisted(() => ({
  contract: 'sandbox_v1',
  spec: {
    owner: { userId: 'user-1', orgId: null },
    providerBinding: { kind: 'cloudflare-containers' },
    allocation: 'cloudflare-containers-standard-3',
  },
}));

const readWorkspaceSpec = vi.hoisted(() => vi.fn());

vi.mock('./workspace-spec.js', async importOriginal => ({
  ...(await importOriginal<typeof WorkspaceSpecModule>()),
  readWorkspaceSpec,
  isSandboxV1Workspace: (record: unknown) =>
    (record as { contract?: string } | null)?.contract === 'sandbox_v1',
}));

beforeEach(() => {
  readWorkspaceSpec.mockReset();
  readWorkspaceSpec.mockReturnValue(spec);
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

describe('workspaceComputeAdmission recorded admission', () => {
  it('reads and validates the workspace spec once per admission evaluation', async () => {
    const h = harness();
    h.lease.admit.mockResolvedValue({ ok: true });

    await expect(
      workspaceComputeAdmission(h.platform as never, {} as never, h.owners as never, 'alloc-1')
    ).resolves.toEqual({ ok: true });
    expect(readWorkspaceSpec).toHaveBeenCalledTimes(1);

    readWorkspaceSpec.mockClear();
    await expect(
      previewWorkspaceComputeAdmission(
        h.platform as never,
        {} as never,
        h.owners as never,
        'alloc-1'
      )
    ).resolves.toEqual({ ok: true });
    expect(readWorkspaceSpec).toHaveBeenCalledTimes(1);
  });

  it('reads the workspace spec once for a factory admission evaluation', async () => {
    const factorySpec = {
      ...spec,
      spec: {
        ...spec.spec,
        factoryGrantId: '00000000-0000-4000-8000-000000000002',
      },
    };
    readWorkspaceSpec.mockReturnValue(factorySpec);
    const h = harness();
    h.lease.admit.mockResolvedValue({ ok: true });

    await expect(
      workspaceComputeAdmission(h.platform as never, {} as never, h.owners as never, 'alloc-1')
    ).resolves.toEqual({ ok: true });
    expect(readWorkspaceSpec).toHaveBeenCalledTimes(1);
  });

  it('preserves missing and legacy workspace admission with one spec read', async () => {
    const h = harness();

    for (const workspace of [
      null,
      {
        contract: 'legacy_chat_workspace',
        spec: spec.spec,
      },
    ]) {
      readWorkspaceSpec.mockReturnValue(workspace);
      readWorkspaceSpec.mockClear();
      await expect(
        workspaceComputeAdmission(h.platform as never, {} as never, h.owners as never, 'alloc-1')
      ).resolves.toEqual({ ok: true });
      expect(readWorkspaceSpec).toHaveBeenCalledTimes(1);
    }
    expect(h.lease.admit).not.toHaveBeenCalled();
    expect(h.getBillingProjection).not.toHaveBeenCalled();
  });

  it('propagates an unreadable workspace spec after one read', async () => {
    readWorkspaceSpec.mockImplementation(() => {
      throw new WorkspaceSpecModule.WorkspaceSpecUnreadableError();
    });
    const h = harness();

    await expect(
      workspaceComputeAdmission(h.platform as never, {} as never, h.owners as never, 'alloc-1')
    ).rejects.toBeInstanceOf(WorkspaceSpecModule.WorkspaceSpecUnreadableError);
    expect(readWorkspaceSpec).toHaveBeenCalledTimes(1);
    expect(h.lease.admit).not.toHaveBeenCalled();
  });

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
});
