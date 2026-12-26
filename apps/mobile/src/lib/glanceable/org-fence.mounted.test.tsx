import { createElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type * as CleanupModule from './cleanup';

import { act } from '@/test/renderer';
import { renderWithProviders, type RenderWithProvidersResult } from '@/test/render-with-providers';

import { useGlanceableOrgFence } from './org-fence';

type SelectionStatus =
  | 'signed-out'
  | 'reading'
  | 'awaiting-default'
  | 'restored'
  | 'restored-unverified'
  | 'organization'
  | 'personal-defaulted'
  | 'personal-chosen';

const fenceState = vi.hoisted(() => ({
  organizationId: 'missing-org' as string | null,
  selectionStatus: 'restored' as SelectionStatus,
  orgs: [{ organizationId: 'kept-org' }] as { organizationId: string }[] | undefined,
  isLoading: false,
  isError: false,
}));

const cleanupMock = vi.hoisted(() => ({
  writeLostOrgSnapshotAndEnd: vi.fn(),
  confirmGlanceableOrgMembership: vi.fn(),
  republishLastSnapshotStale: vi.fn(),
}));

function selectionForState() {
  if (
    fenceState.selectionStatus === 'organization' ||
    fenceState.selectionStatus === 'restored' ||
    fenceState.selectionStatus === 'restored-unverified'
  ) {
    return {
      status: fenceState.selectionStatus,
      organizationId: fenceState.organizationId,
    };
  }
  if (fenceState.selectionStatus === 'awaiting-default') {
    return { status: 'awaiting-default', fence: { operation: 1, epoch: 1 } };
  }
  return { status: fenceState.selectionStatus };
}

vi.mock('@/lib/organization-context', () => ({
  useOrganization: () => ({
    organizationId: fenceState.organizationId,
    selection: selectionForState(),
  }),
}));
vi.mock('@/lib/hooks/use-organizations-list', () => ({
  useOrganizationsList: () => ({
    data: fenceState.orgs,
    isLoading: fenceState.isLoading,
    isError: fenceState.isError,
  }),
}));
vi.mock('./persist', () => ({
  getGlanceableSnapshotForSignedInScope: () => ({ snapshot: true }),
}));
vi.mock('./cleanup', async importOriginal => {
  const actual = await importOriginal<typeof CleanupModule>();
  return {
    ...actual,
    writeLostOrgSnapshotAndEnd: cleanupMock.writeLostOrgSnapshotAndEnd,
    confirmGlanceableOrgMembership: cleanupMock.confirmGlanceableOrgMembership,
    republishLastSnapshotStale: cleanupMock.republishLastSnapshotStale,
  };
});

function FenceProbe() {
  useGlanceableOrgFence();
  return null;
}

const mounts: RenderWithProvidersResult[] = [];

async function mountAndUpdate(): Promise<RenderWithProvidersResult> {
  const result = await renderWithProviders(createElement(FenceProbe));
  mounts.push(result);
  return result;
}

async function updateFence(result: RenderWithProvidersResult): Promise<void> {
  await act(async () => {
    result.renderer.update(createElement(FenceProbe));
    await Promise.resolve();
  });
}

beforeEach(() => {
  fenceState.organizationId = 'missing-org';
  fenceState.selectionStatus = 'restored';
  fenceState.orgs = [{ organizationId: 'kept-org' }];
  fenceState.isLoading = false;
  fenceState.isError = false;
  cleanupMock.writeLostOrgSnapshotAndEnd.mockClear();
  cleanupMock.confirmGlanceableOrgMembership.mockClear();
  cleanupMock.republishLastSnapshotStale.mockClear();
});

afterEach(() => {
  for (const result of mounts) {
    result.unmount();
  }
  mounts.length = 0;
});

describe('useGlanceableOrgFence selection gating', () => {
  it('does not blank or latch from cached list data while the stored selection is restored', async () => {
    const result = await mountAndUpdate();

    expect(cleanupMock.writeLostOrgSnapshotAndEnd).not.toHaveBeenCalled();
    expect(cleanupMock.confirmGlanceableOrgMembership).not.toHaveBeenCalled();
    expect(cleanupMock.republishLastSnapshotStale).not.toHaveBeenCalled();

    fenceState.selectionStatus = 'organization';
    await updateFence(result);

    expect(cleanupMock.writeLostOrgSnapshotAndEnd).toHaveBeenCalledTimes(1);
    expect(cleanupMock.confirmGlanceableOrgMembership).not.toHaveBeenCalled();
  });

  it('does not confirm membership from a cached list before the selection is confirmed', async () => {
    fenceState.organizationId = 'kept-org';
    const result = await mountAndUpdate();

    expect(cleanupMock.confirmGlanceableOrgMembership).not.toHaveBeenCalled();

    fenceState.selectionStatus = 'organization';
    await updateFence(result);

    expect(cleanupMock.confirmGlanceableOrgMembership).toHaveBeenCalledTimes(1);
    expect(cleanupMock.writeLostOrgSnapshotAndEnd).not.toHaveBeenCalled();
  });

  it('treats restored-unverified or an errored list as stale only', async () => {
    fenceState.selectionStatus = 'restored-unverified';
    const result = await mountAndUpdate();

    expect(cleanupMock.republishLastSnapshotStale).toHaveBeenCalledTimes(1);
    expect(cleanupMock.writeLostOrgSnapshotAndEnd).not.toHaveBeenCalled();
    expect(cleanupMock.confirmGlanceableOrgMembership).not.toHaveBeenCalled();

    cleanupMock.republishLastSnapshotStale.mockClear();
    fenceState.selectionStatus = 'organization';
    fenceState.isError = true;
    await updateFence(result);

    expect(cleanupMock.republishLastSnapshotStale).toHaveBeenCalledTimes(1);
    expect(cleanupMock.writeLostOrgSnapshotAndEnd).not.toHaveBeenCalled();
  });

  it.each(['signed-out', 'reading', 'awaiting-default', 'restored'] as const)(
    'never acts on cached list data during %s',
    async status => {
      fenceState.selectionStatus = status;
      await mountAndUpdate();

      expect(cleanupMock.writeLostOrgSnapshotAndEnd).not.toHaveBeenCalled();
      expect(cleanupMock.confirmGlanceableOrgMembership).not.toHaveBeenCalled();
      expect(cleanupMock.republishLastSnapshotStale).not.toHaveBeenCalled();
    }
  );
});
