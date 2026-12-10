import {
  publishSandboxStatusDisconnected,
  publishSandboxStatusPush,
  subscribeSandboxStatus,
} from './sandbox-status-push';
import type { SandboxStatusSnapshot } from '@/routers/cloud-agent-next-schemas';

const SESSION = 'workspace_11111111-1111-4111-8111-111111111111';
const WORKTREE = 'worktree_11111111-1111-4111-8111-111111111111';

const active: SandboxStatusSnapshot = {
  status: 'active',
  provider: 'Cloudflare',
  observedAt: 1,
  detailCode: 'sandbox_ready',
  inactivityTimeoutMs: 300_000,
  estimatedSleepAt: 300_001,
};

const sleeping: SandboxStatusSnapshot = {
  ...active,
  status: 'sleeping',
  detailCode: 'sandbox_stopped',
  estimatedSleepAt: null,
};

describe('sandbox status push fan-out', () => {
  it('delivers a frame to the worktree and to the publishing chat', () => {
    const worktree = jest.fn();
    const chat = jest.fn();
    const offWorktree = subscribeSandboxStatus({
      scopeId: WORKTREE,
      onSnapshot: worktree,
      onDisconnected: jest.fn(),
    });
    const offChat = subscribeSandboxStatus({
      scopeId: SESSION,
      onSnapshot: chat,
      onDisconnected: jest.fn(),
    });

    publishSandboxStatusPush({ scopeId: WORKTREE, sessionId: SESSION, snapshot: active });

    expect(worktree).toHaveBeenCalledWith(active, expect.objectContaining({ replayed: false }));
    expect(chat).toHaveBeenCalledWith(active, expect.objectContaining({ replayed: false }));
    offWorktree();
    offChat();
  });

  it('keeps a sibling chat on the same worktree fed by the worktree key', () => {
    // The page shows another chat of the worktree; it subscribes by worktree.
    const sibling = jest.fn();
    const off = subscribeSandboxStatus({
      scopeId: WORKTREE,
      onSnapshot: sibling,
      onDisconnected: jest.fn(),
    });

    publishSandboxStatusPush({
      scopeId: WORKTREE,
      sessionId: 'workspace_22222222-2222-4222-8222-222222222222',
      snapshot: sleeping,
    });

    expect(sibling).toHaveBeenCalledWith(sleeping, expect.objectContaining({ replayed: false }));
    off();
  });

  it('gives a late subscriber the latest value for its key', () => {
    publishSandboxStatusPush({ scopeId: WORKTREE, sessionId: SESSION, snapshot: sleeping });
    const late = jest.fn();
    const off = subscribeSandboxStatus({
      scopeId: WORKTREE,
      onSnapshot: late,
      onDisconnected: jest.fn(),
    });

    expect(late).toHaveBeenCalledWith(sleeping, expect.objectContaining({ replayed: true }));
    off();
  });

  it('ignores a delayed observation older than the current one', () => {
    const newer = { ...active, observedAt: 2_000 };
    const delayed = {
      ...active,
      observedAt: 1_000,
      status: 'sleeping' as const,
      detailCode: 'sandbox_stopped' as const,
      estimatedSleepAt: null,
    };
    publishSandboxStatusPush({ scopeId: WORKTREE, sessionId: SESSION, snapshot: newer });
    publishSandboxStatusPush({ scopeId: WORKTREE, sessionId: SESSION, snapshot: delayed });

    const late = jest.fn();
    const off = subscribeSandboxStatus({
      scopeId: WORKTREE,
      onSnapshot: late,
      onDisconnected: jest.fn(),
    });

    expect(late).toHaveBeenCalledWith(newer, expect.objectContaining({ replayed: true }));
    off();
  });

  it('reports a dropped user socket to every subscriber', () => {
    const disconnected = jest.fn();
    const off = subscribeSandboxStatus({
      scopeId: WORKTREE,
      onSnapshot: jest.fn(),
      onDisconnected: disconnected,
    });

    publishSandboxStatusDisconnected();
    off();

    expect(disconnected).toHaveBeenCalledTimes(1);
  });

  it('stops delivering after unsubscribe', () => {
    const onSnapshot = jest.fn();
    const off = subscribeSandboxStatus({
      scopeId: WORKTREE,
      onSnapshot,
      onDisconnected: jest.fn(),
    });
    onSnapshot.mockClear();
    off();

    publishSandboxStatusPush({ scopeId: WORKTREE, sessionId: SESSION, snapshot: active });

    expect(onSnapshot).not.toHaveBeenCalled();
  });
});
