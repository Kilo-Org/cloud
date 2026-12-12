import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  interruptSession: vi.fn(
    async (_config: unknown, _sessionId: string, _signal?: AbortSignal): Promise<void> => {}
  ),
  deleteSession: vi.fn(
    async (_config: unknown, _sessionId: string, _signal?: AbortSignal): Promise<void> => {}
  ),
  getSessionSnapshot: vi.fn(
    async (
      _config: unknown,
      _sessionId: string,
      _signal?: AbortSignal
    ): Promise<{ worktreeId?: string | null; kiloSessionId?: string }> => ({})
  ),
  deleteWorktree: vi.fn(
    async (
      _config: unknown,
      _input: { worktreeId: string },
      _signal?: AbortSignal
    ): Promise<{ success: true; deletedSessionIds: string[] }> => ({
      success: true,
      deletedSessionIds: [],
    })
  ),
}));

// Everything about the client stays real except the two teardown calls, so the
// gate's ownership is exercised against the real `cleanupRemoteSession` and the
// real shared-scenario registry.
vi.mock('../../e2e/client.js', async importOriginal => {
  const actual = await importOriginal<typeof ClientModule>();
  return {
    ...actual,
    interruptSession: mocks.interruptSession,
    deleteSession: mocks.deleteSession,
    getSessionSnapshot: mocks.getSessionSnapshot,
    deleteWorktree: mocks.deleteWorktree,
  };
});

// `client.js` statically imports `auth.js`, which imports `@kilocode/db`; the
// real client only uses these two exporters, so stubbing them keeps that
// package out of this test's module graph.
vi.mock('../../e2e/auth.js', () => ({
  mintApiToken: vi.fn(() => 'minted-token'),
  mintStreamTicket: vi.fn(() => 'minted-ticket'),
}));

import type { DriverConfig } from '../../e2e/client.js';
import type * as ClientModule from '../../e2e/client.js';
import type { LifecycleArgs, LifecycleResult } from '../../e2e/lifecycle.js';
import { runSharedScenario } from '../../e2e/scenario-capabilities.js';
import type {
  RunnableSharedScenario,
  SandboxObservation,
  ScenarioEnvironment,
} from '../../e2e/scenario-capabilities.js';
import { cleanupRemoteSession } from '../../e2e/scenarios-shared.js';

const config: DriverConfig = {
  workerUrl: 'https://worker.example.test',
  user: { id: 'usr_deployed' },
  bearerToken: 'deployed-token',
  skipBalanceCheck: false,
  gitUrl: 'https://example.test/repo.git',
  model: 'kilo/fake-deterministic',
  fakeLlmUrl: 'https://fake.example.test',
};

function deployedEnv(): ScenarioEnvironment {
  return { profile: 'deployed', requireControlPlaneSession: true };
}

function localEnv(): ScenarioEnvironment {
  const sandbox: SandboxObservation = {
    snapshotContainerIds: vi.fn(async () => new Set<string>()),
    waitForOwnedContainer: vi.fn(async () => null),
    waitForNewContainer: vi.fn(async () => null),
  };
  return { profile: 'local', requireControlPlaneSession: false, sandbox };
}

function passingResult(name: string, conversation: string): LifecycleResult {
  return { name, conversation, ok: true, message: 'ran', events: [], durationMs: 0 };
}

beforeEach(() => {
  vi.clearAllMocks();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('gate session teardown', () => {
  it('releases every created session newest first through deleteSession', async () => {
    const definition: RunnableSharedScenario = {
      name: 'teardown-order',
      requires: [],
      run: async (args: LifecycleArgs) => {
        args.config.onSessionCreated?.('workspace_first', 'ses_first');
        args.config.onSessionCreated?.('workspace_second', 'ses_second');
        return passingResult('teardown-order', args.conversation);
      },
    };

    const result = await runSharedScenario(definition, {
      config,
      conversation: '_',
      env: deployedEnv(),
    });

    expect(result.ok).toBe(true);
    // Newest-first is the cleanup contract: the later session is released
    // before the session it was created from. This assertion fails if the gate
    // returns without owning teardown.
    expect(mocks.deleteSession.mock.calls.map(call => call[1])).toEqual([
      'workspace_second',
      'workspace_first',
    ]);
    expect(mocks.interruptSession.mock.calls.map(call => call[1])).toEqual([
      'workspace_second',
      'workspace_first',
    ]);
  });

  it('starts nothing and cleans nothing for an unsupported deployed scenario', async () => {
    const run = vi.fn(async (args: LifecycleArgs) =>
      passingResult('absent-capability', args.conversation)
    );
    const definition: RunnableSharedScenario = {
      name: 'absent-capability',
      requires: ['gates'],
      run,
    };

    const result = await runSharedScenario(definition, {
      config,
      conversation: '_',
      env: deployedEnv(),
    });

    expect(result.ok).toBe(false);
    expect(result.unsupported).toBe(true);
    expect(run).not.toHaveBeenCalled();
    expect(mocks.interruptSession).not.toHaveBeenCalled();
    expect(mocks.deleteSession).not.toHaveBeenCalled();
  });

  it('reclaims local sandboxes before deletion removes the native ownership proof', async () => {
    const reclaimSessions = vi.fn(async () => {
      expect(mocks.interruptSession).not.toHaveBeenCalled();
      expect(mocks.deleteSession).not.toHaveBeenCalled();
    });
    const definition: RunnableSharedScenario = {
      name: 'local-teardown',
      requires: ['sandbox'],
      run: async (args: LifecycleArgs) => {
        args.config.onSessionCreated?.('workspace_first', 'ses_first');
        args.config.onSessionCreated?.('workspace_second', 'ses_second');
        return passingResult('local-teardown', args.conversation);
      },
    };

    const result = await runSharedScenario(definition, {
      config,
      conversation: '_',
      env: { ...localEnv(), reclaimSessions },
    });

    expect(result.ok).toBe(true);
    expect(mocks.deleteSession.mock.calls.map(call => call[1])).toEqual([
      'workspace_second',
      'workspace_first',
    ]);
    expect(reclaimSessions).toHaveBeenCalledWith([
      { sessionId: 'workspace_second', kiloSessionId: 'ses_second' },
      { sessionId: 'workspace_first', kiloSessionId: 'ses_first' },
    ]);
    const firstDelete = Math.min(...mocks.deleteSession.mock.invocationCallOrder);
    expect(reclaimSessions.mock.invocationCallOrder[0]).toBeLessThan(firstDelete);
  });

  it('reclaims even when the scenario throws', async () => {
    const reclaimSessions = vi.fn(async () => {});
    const definition: RunnableSharedScenario = {
      name: 'local-throws',
      requires: ['sandbox'],
      run: async (args: LifecycleArgs) => {
        args.config.onSessionCreated?.('workspace_only', 'ses_only');
        throw new Error('boom');
      },
    };

    await expect(
      runSharedScenario(definition, {
        config,
        conversation: '_',
        env: { ...localEnv(), reclaimSessions },
      })
    ).rejects.toThrow('boom');

    expect(mocks.deleteSession.mock.calls.map(call => call[1])).toEqual(['workspace_only']);
    expect(reclaimSessions).toHaveBeenCalledWith([
      { sessionId: 'workspace_only', kiloSessionId: 'ses_only' },
    ]);
  });

  it('keeps the scenario result when the reclaim hook fails', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const definition: RunnableSharedScenario = {
      name: 'local-reclaim-fails',
      requires: ['sandbox'],
      run: async (args: LifecycleArgs) => {
        args.config.onSessionCreated?.('workspace_only', 'ses_only');
        return passingResult('local-reclaim-fails', args.conversation);
      },
    };

    const result = await runSharedScenario(definition, {
      config,
      conversation: '_',
      env: {
        ...localEnv(),
        reclaimSessions: vi.fn(async () => {
          throw new Error('docker unavailable');
        }),
      },
    });

    expect(result.ok).toBe(true);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('docker unavailable'));
    expect(mocks.deleteSession.mock.calls.map(call => call[1])).toEqual(['workspace_only']);
  });

  it('reclaims nothing for an unsupported scenario', async () => {
    const reclaimSessions = vi.fn(async () => {});
    const definition: RunnableSharedScenario = {
      name: 'unsupported-local',
      requires: ['gates'],
      run: vi.fn(),
    };

    const result = await runSharedScenario(definition, {
      config,
      conversation: '_',
      env: { ...localEnv(), reclaimSessions },
    });

    expect(result.unsupported).toBe(true);
    expect(reclaimSessions).not.toHaveBeenCalled();
    expect(mocks.deleteSession).not.toHaveBeenCalled();
  });
});

describe('cleanupRemoteSession delete budget', () => {
  it('bounds interruptSession at 15s and deleteSession at 45s', async () => {
    const timeoutSpy = vi.spyOn(AbortSignal, 'timeout');

    await cleanupRemoteSession(config, 'workspace_bounded', 'label');

    expect(timeoutSpy.mock.calls.map(call => call[0])).toEqual([15_000, 45_000]);
    // Each bound's own signal reaches the matching call, so the 45s budget is
    // not silently applied to the interrupt (or dropped).
    expect(mocks.interruptSession.mock.calls[0]?.[2]).toBe(timeoutSpy.mock.results[0]?.value);
    expect(mocks.deleteSession.mock.calls[0]?.[2]).toBe(timeoutSpy.mock.results[1]?.value);
  });
});

describe('cleanupRemoteSession deletion outcome', () => {
  it('returns true when the interrupt fails but the session is deleted', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    mocks.interruptSession.mockRejectedValueOnce(new Error('interrupt timed out'));

    await expect(cleanupRemoteSession(config, 'workspace_interrupt', 'label')).resolves.toBe(true);

    expect(mocks.deleteSession).toHaveBeenCalledTimes(1);
    expect(String(errorSpy.mock.calls[0]?.[0])).toContain('interrupt failed');
  });

  it('returns false when the session delete fails', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    mocks.deleteSession.mockRejectedValueOnce(new Error('tRPC deleteSession failed: 500'));

    await expect(cleanupRemoteSession(config, 'workspace_delete', 'label')).resolves.toBe(false);

    expect(String(errorSpy.mock.calls[0]?.[0])).toContain('cleanup failed (deleteSession:');
  });
});

describe('cleanupRemoteSession last workspace root', () => {
  it('deletes the owning workspace when the session is its last root', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    mocks.deleteSession.mockRejectedValueOnce(
      new Error(
        'tRPC deleteSession failed: 409 Conflict — CONFLICT: workspace_requires_root_session'
      )
    );
    mocks.getSessionSnapshot.mockResolvedValueOnce({
      worktreeId: 'worktree_owned',
      kiloSessionId: 'ses_owned',
    });

    await cleanupRemoteSession(config, 'workspace_last_root', 'label');

    expect(mocks.getSessionSnapshot.mock.calls[0]?.[1]).toBe('workspace_last_root');
    expect(mocks.deleteWorktree.mock.calls[0]?.[1]).toEqual({
      worktreeId: 'worktree_owned',
      onlyIfSoleSessionId: 'ses_owned',
    });
    expect(errorSpy).not.toHaveBeenCalled();
  });

  it('reports a last root whose workspace it cannot find', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    mocks.deleteSession.mockRejectedValueOnce(
      new Error('CONFLICT: workspace_requires_root_session')
    );

    await cleanupRemoteSession(config, 'workspace_unlisted', 'label');

    expect(mocks.deleteWorktree).not.toHaveBeenCalled();
    expect(String(errorSpy.mock.calls[0]?.[0])).toContain('deleteWorktree:');
  });

  it('does not delete a workspace for other delete failures', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    mocks.deleteSession.mockRejectedValueOnce(new Error('tRPC deleteSession failed: 500'));

    await cleanupRemoteSession(config, 'workspace_other', 'label');

    expect(mocks.getSessionSnapshot).not.toHaveBeenCalled();
    expect(String(errorSpy.mock.calls[0]?.[0])).toContain('deleteSession: tRPC deleteSession');
  });
});
