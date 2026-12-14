import { describe, expect, it } from 'vitest';
import type { RouteRecord } from './routes.js';
import {
  DEFAULT_RETAINED_WORKSPACE_RELEASE_MS,
  retainedRestorePending,
  retainedWorkspaceReleaseBlocker,
  retainedWorkspaceReleaseMs,
  type RetainedWorkspaceReleaseInput,
} from './retained-workspace-release.js';

function route(
  createdOnPlatform: string | undefined,
  state: Pick<RouteRecord, 'state'>['state'] = 'ready'
): Pick<RouteRecord, 'state' | 'credentialSource'> {
  return {
    state,
    credentialSource:
      createdOnPlatform === undefined
        ? null
        : ({ createdOnPlatform } as RouteRecord['credentialSource']),
  };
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
      retainedWorkspaceReleaseBlocker(
        input({ routes: [route('webhook'), route('code-review', 'failed'), route('scheduled')] })
      )
    ).toBeUndefined();
  });

  it('keeps the disk while an interactive route exists', () => {
    for (const origin of ['cloud-agent-web', 'desktop', 'agent-manager']) {
      expect(
        retainedWorkspaceReleaseBlocker(input({ routes: [route('webhook'), route(origin)] }))
      ).toBe('interactive_route');
    }
  });

  it('keeps the disk while a route or the workspace is preparing', () => {
    expect(
      retainedWorkspaceReleaseBlocker(input({ routes: [route('webhook', 'preparing')] }))
    ).toBe('preparing_route');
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

  it('reads the grace period from the environment and keeps the default otherwise', () => {
    expect(retainedWorkspaceReleaseMs({})).toBe(DEFAULT_RETAINED_WORKSPACE_RELEASE_MS);
    expect(retainedWorkspaceReleaseMs({ BYOC_RETAINED_DISK_IDLE_MS: '0' })).toBe(0);
    expect(retainedWorkspaceReleaseMs({ BYOC_RETAINED_DISK_IDLE_MS: ' 3600000 ' })).toBe(3_600_000);
    for (const invalid of ['', '-1', '1h', '1.5', 'abc']) {
      expect(retainedWorkspaceReleaseMs({ BYOC_RETAINED_DISK_IDLE_MS: invalid })).toBe(
        DEFAULT_RETAINED_WORKSPACE_RELEASE_MS
      );
    }
  });
});
