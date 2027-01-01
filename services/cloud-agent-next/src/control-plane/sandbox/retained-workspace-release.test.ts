import { describe, expect, it, vi } from 'vitest';
import type { RouteRecord } from './routes.js';
import {
  DEFAULT_RETAINED_WORKSPACE_INTERACTIVE_RELEASE_MS,
  DEFAULT_RETAINED_WORKSPACE_RELEASE_MS,
  retainedRestorePending,
  retainedWorkspaceGrace,
  retainedWorkspaceInteractiveReleaseMs,
  retainedWorkspaceReleaseBlocker,
  retainedWorkspaceReleaseMs,
  retainedWorkspaceReleasePostGuardBlocker,
  workspaceResetNotice,
  type RetainedWorkspaceReleaseInput,
} from './retained-workspace-release.js';

function route(state: Pick<RouteRecord, 'state'>['state'] = 'ready'): Pick<RouteRecord, 'state'> {
  return { state };
}

function input(
  overrides: Partial<RetainedWorkspaceReleaseInput> = {}
): RetainedWorkspaceReleaseInput {
  return {
    allocationKind: 'stopped',
    unconfirmedStop: false,
    workspace: { contract: 'legacy_chat_workspace', desiredState: 'ready', idleTimeoutMs: null },
    routes: [],
    disk: undefined,
    ...overrides,
  };
}

describe('retained workspace release policy', () => {
  it('releases a stopped workspace with no route', () => {
    expect(retainedWorkspaceReleaseBlocker(input())).toBeUndefined();
  });

  it('releases a stopped workspace whose routes are all unattended', () => {
    expect(
      retainedWorkspaceReleaseBlocker(input({ routes: [route(), route('failed'), route('ready')] }))
    ).toBeUndefined();
  });

  it('keeps the disk while a route or the workspace is preparing', () => {
    expect(retainedWorkspaceReleaseBlocker(input({ routes: [route('preparing')] }))).toBe(
      'preparing_route'
    );
    expect(
      retainedWorkspaceReleaseBlocker(
        input({
          workspace: {
            contract: 'legacy_chat_workspace',
            desiredState: 'preparing',
            idleTimeoutMs: null,
          },
        })
      )
    ).toBe('workspace_preparing');
  });

  it('keeps the disk while the allocation is not stopped', () => {
    for (const kind of ['creating', 'starting', 'connected', 'disconnected', 'stopping'] as const) {
      expect(retainedWorkspaceReleaseBlocker(input({ allocationKind: kind }))).toBe(
        'allocation_not_stopped'
      );
    }
  });

  it('keeps the disk after an unconfirmed stop or a deleted workspace', () => {
    expect(retainedWorkspaceReleaseBlocker(input({ unconfirmedStop: true }))).toBe(
      'unconfirmed_stop'
    );
    expect(
      retainedWorkspaceReleaseBlocker(
        input({
          workspace: {
            contract: 'legacy_chat_workspace',
            desiredState: 'deleted',
            idleTimeoutMs: null,
          },
        })
      )
    ).toBe('workspace_deleted');
  });

  it('never releases a sandbox_v1 workspace, which keeps its preserved disk', () => {
    expect(
      retainedWorkspaceReleaseBlocker(
        input({
          workspace: { contract: 'sandbox_v1', desiredState: 'ready', idleTimeoutMs: null },
        })
      )
    ).toBe('sandbox_v1_workspace');
    expect(
      retainedWorkspaceReleaseBlocker(
        input({
          workspace: { contract: 'sandbox_v1', desiredState: 'ready', idleTimeoutMs: 600_000 },
        })
      )
    ).toBe('sandbox_v1_workspace');
  });

  it('lets an explicit workspace lifetime win over the default', () => {
    expect(
      retainedWorkspaceReleaseBlocker(
        input({
          workspace: {
            contract: 'legacy_chat_workspace',
            desiredState: 'ready',
            idleTimeoutMs: 1_800_000,
          },
        })
      )
    ).toBe('explicit_lifetime');
  });

  it('shares post-guard precedence and evaluates disk input lazily', () => {
    const readDisk = vi.fn(() => undefined);
    expect(
      retainedWorkspaceReleasePostGuardBlocker({
        hasPreparingRoute: () => true,
        readDisk,
      })
    ).toBe('preparing_route');
    expect(readDisk).not.toHaveBeenCalled();

    const recovery = vi.fn(() => ({
      recovery: { allocationId: 'a', reason: 'r', failedAt: 1 },
    }));
    expect(
      retainedWorkspaceReleasePostGuardBlocker({
        hasPreparingRoute: () => false,
        readDisk: recovery,
      })
    ).toBe('pending_restore');
    expect(recovery).toHaveBeenCalledTimes(1);

    expect(
      retainedWorkspaceReleasePostGuardBlocker({
        hasPreparingRoute: () => false,
        readDisk: () => undefined,
      })
    ).toBeUndefined();
  });

  it('keeps the disk while a retained restore is pending or offers recovery', () => {
    const retained = {
      sourceAllocationId: 'allocation-source',
      confirmed: true as const,
      retained: true as const,
    };
    expect(retainedWorkspaceReleaseBlocker(input({ disk: { restore: retained } }))).toBe(
      'pending_restore'
    );
    expect(
      retainedWorkspaceReleaseBlocker(input({ disk: { restore: retained, prepared: true } }))
    ).toBeUndefined();
    expect(
      retainedWorkspaceReleaseBlocker(
        input({ disk: { recovery: { allocationId: 'a', reason: 'r', failedAt: 1 } } })
      )
    ).toBe('pending_restore');
  });

  it('does not treat a completed Cloudflare snapshot restore as a retained restore', () => {
    expect(
      retainedWorkspaceReleaseBlocker(
        input({ disk: { restore: { sourceAllocationId: 'a', confirmed: true } } })
      )
    ).toBeUndefined();
    expect(retainedRestorePending(undefined)).toBe(false);
  });

  it('keeps the unattended grace period at ten minutes by default', () => {
    expect(retainedWorkspaceReleaseMs({})).toBe(DEFAULT_RETAINED_WORKSPACE_RELEASE_MS);
    expect(DEFAULT_RETAINED_WORKSPACE_RELEASE_MS).toBe(10 * 60 * 1_000);
  });

  it('keeps the interactive grace period at fourteen days by default', () => {
    expect(retainedWorkspaceInteractiveReleaseMs({})).toBe(
      DEFAULT_RETAINED_WORKSPACE_INTERACTIVE_RELEASE_MS
    );
    expect(DEFAULT_RETAINED_WORKSPACE_INTERACTIVE_RELEASE_MS).toBe(14 * 24 * 60 * 60 * 1_000);
  });

  it('reads each grace period from the environment and keeps the default otherwise', () => {
    expect(retainedWorkspaceReleaseMs({ BYOC_RETAINED_DISK_IDLE_MS: '0' })).toBe(0);
    expect(retainedWorkspaceReleaseMs({ BYOC_RETAINED_DISK_IDLE_MS: ' 3600000 ' })).toBe(3_600_000);
    expect(
      retainedWorkspaceInteractiveReleaseMs({ BYOC_RETAINED_INTERACTIVE_DISK_IDLE_MS: '1200000' })
    ).toBe(1_200_000);
    for (const invalid of ['', '-1', '1h', '1.5', 'abc']) {
      expect(retainedWorkspaceReleaseMs({ BYOC_RETAINED_DISK_IDLE_MS: invalid })).toBe(
        DEFAULT_RETAINED_WORKSPACE_RELEASE_MS
      );
      expect(
        retainedWorkspaceInteractiveReleaseMs({
          BYOC_RETAINED_INTERACTIVE_DISK_IDLE_MS: invalid,
        })
      ).toBe(DEFAULT_RETAINED_WORKSPACE_INTERACTIVE_RELEASE_MS);
    }
  });

  it('names the recorded period in the reset notice', () => {
    expect(workspaceResetNotice(14 * 24 * 60 * 60 * 1_000)).toBe(
      'Your workspace files were reset because the workspace was not used for 14 days. This session started on a fresh VM.'
    );
    expect(workspaceResetNotice(24 * 60 * 60 * 1_000)).toBe(
      'Your workspace files were reset because the workspace was not used for 1 day. This session started on a fresh VM.'
    );
    expect(workspaceResetNotice(20 * 60 * 1_000)).toContain('not used for 20 minutes.');
    expect(workspaceResetNotice(3 * 60 * 60 * 1_000)).toContain('not used for 3 hours.');
    expect(workspaceResetNotice(0)).toContain('not used for less than a minute.');
  });

  it('selects the grace period from the persisted interactive mark', () => {
    const source = {
      BYOC_RETAINED_DISK_IDLE_MS: '600000',
      BYOC_RETAINED_INTERACTIVE_DISK_IDLE_MS: '1209600000',
    };
    expect(retainedWorkspaceGrace(source, false)).toEqual({
      kind: 'unattended',
      ms: 600_000,
    });
    expect(retainedWorkspaceGrace(source, true)).toEqual({
      kind: 'interactive',
      ms: 1_209_600_000,
    });
    expect(retainedWorkspaceGrace({}, true).ms).toBe(
      DEFAULT_RETAINED_WORKSPACE_INTERACTIVE_RELEASE_MS
    );
  });
});
