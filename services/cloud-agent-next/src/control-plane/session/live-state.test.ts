import { describe, expect, it, vi } from 'vitest';
import type { CloudAgentLiveStateUpdate } from '@kilocode/session-ingest-contracts';
import {
  BACKGROUND_ACTIVITY_PUBLISH_WINDOW_MS,
  createSessionLiveStatePublisher,
  decideActivityWindow,
  dueActivityPublication,
  isBackgroundActivityEvent,
} from './live-state.js';

function memoryStorage() {
  const values = new Map<string, unknown>();
  return {
    kv: {
      get: <T>(key: string) => values.get(key) as T | undefined,
      put: (key: string, value: unknown) => {
        values.set(key, value);
      },
      delete: (key: string) => values.delete(key),
      list: <T>(_options?: unknown) => values.entries() as Iterable<[string, T]>,
    },
    values,
  };
}

function createPublisher() {
  const storage = memoryStorage();
  const publish = vi.fn<(update: CloudAgentLiveStateUpdate) => Promise<void>>(
    async () => undefined
  );
  const scheduled: Promise<void>[] = [];
  const publisher = createSessionLiveStatePublisher({
    storage,
    cloudAgentSessionId: 'workspace_11111111-1111-4111-8111-111111111111',
    publish,
    schedule: task => scheduled.push(task),
  });
  return { publisher, publish, storage, scheduled };
}

const sessionId = 'workspace_11111111-1111-4111-8111-111111111111';

describe('decideActivityWindow', () => {
  it('publishes at the leading edge and coalesces changes inside the window', () => {
    const leading = decideActivityWindow(null, 1_000);
    expect(leading.kind).toBe('leading');
    expect(leading.window.dueAt).toBe(1_000 + BACKGROUND_ACTIVITY_PUBLISH_WINDOW_MS);

    const inside = decideActivityWindow(leading.window, 1_200);
    expect(inside).toEqual({ kind: 'coalesced', window: { ...leading.window, dirty: true } });
  });

  it('starts a new leading edge when the window elapsed without an alarm pass', () => {
    const decision = decideActivityWindow({ dueAt: 1_000, dirty: true }, 2_000);
    expect(decision.kind).toBe('leading');
    expect(decision.window).toEqual({ dueAt: 3_000, dirty: false });
  });
});

describe('dueActivityPublication', () => {
  it('publishes a dirty window and clears a clean one once due', () => {
    expect(dueActivityPublication(null, 5_000)).toBeNull();
    expect(dueActivityPublication({ dueAt: 9_000, dirty: true }, 5_000)).toBeNull();
    expect(dueActivityPublication({ dueAt: 5_000, dirty: true }, 5_000)).toBe('publish');
    expect(dueActivityPublication({ dueAt: 5_000, dirty: false }, 5_000)).toBe('clear');
  });
});

describe('createSessionLiveStatePublisher', () => {
  it('publishes one wakeup read trigger per change', async () => {
    const { publisher, publish, scheduled } = createPublisher();
    publisher.publishWakeup();
    publisher.publishWakeup();
    await Promise.all(scheduled);

    expect(publish).toHaveBeenCalledTimes(2);
    expect(publish.mock.calls[0]?.[0]).toMatchObject({
      kind: 'wakeup',
      cloudAgentSessionId: sessionId,
    });
    expect(publish.mock.calls[1]?.[0]).toMatchObject({
      kind: 'wakeup',
      cloudAgentSessionId: sessionId,
    });
  });

  it('publishes a roster read trigger on the same path', async () => {
    const { publisher, publish, scheduled } = createPublisher();
    publisher.publishRoster();
    await Promise.all(scheduled);

    expect(publish).toHaveBeenCalledWith({ kind: 'roster', cloudAgentSessionId: sessionId });
  });

  it('publishes a sandbox snapshot on the same path', async () => {
    const { publisher, publish, scheduled } = createPublisher();
    const sandbox = { status: 'active', observedAt: 1 };
    publisher.publishSandboxStatus(sandbox, 'worktree_11111111-1111-4111-8111-111111111111');
    await Promise.all(scheduled);

    expect(publish).toHaveBeenCalledWith({
      kind: 'sandbox-status',
      cloudAgentSessionId: sessionId,
      worktreeId: 'worktree_11111111-1111-4111-8111-111111111111',
      sandbox,
    });
  });

  it('leads, coalesces, then publishes one trailing invalidation at the deadline', async () => {
    const { publisher, publish, scheduled } = createPublisher();
    expect(publisher.recordActivityChange(1_000)).toBe('leading');
    await Promise.all(scheduled);
    expect(publish).toHaveBeenCalledTimes(1);

    expect(publisher.recordActivityChange(1_100)).toBe('coalesced');
    expect(publisher.recordActivityChange(1_200)).toBe('coalesced');
    await Promise.all(scheduled);
    expect(publish).toHaveBeenCalledTimes(1);
    expect(publisher.activityPublishDueAt()).toBe(2_000);

    publisher.publishActivityIfDue(1_999);
    await Promise.all(scheduled);
    expect(publish).toHaveBeenCalledTimes(1);

    publisher.publishActivityIfDue(2_000);
    await Promise.all(scheduled);
    expect(publish).toHaveBeenCalledTimes(2);
    expect(publish.mock.calls[1]?.[0]).toEqual({
      kind: 'background-activity',
      cloudAgentSessionId: sessionId,
    });
    expect(publisher.activityPublishDueAt()).toBeNull();
  });

  it('clears a clean window without another publication', async () => {
    const { publisher, publish, scheduled } = createPublisher();
    publisher.recordActivityChange(1_000);
    await Promise.all(scheduled);
    expect(publish).toHaveBeenCalledTimes(1);

    publisher.publishActivityIfDue(2_000);
    await Promise.all(scheduled);

    expect(publish).toHaveBeenCalledTimes(1);
    expect(publisher.activityPublishDueAt()).toBeNull();
  });
});

describe('isBackgroundActivityEvent', () => {
  it.each([
    'session.shell.started',
    'session.shell.ended',
    'session.execution.started',
    'session.execution.ended',
    'session.synthetic',
    'question.asked',
    'question.replied',
    'permission.asked',
    'form.filled',
  ])('treats a top-level %s as an inventory change', type => {
    expect(isBackgroundActivityEvent({ type, properties: {} })).toBe(true);
  });

  it.each([
    'session.shell.started',
    'session.shell.ended',
    'session.execution.started',
    'session.execution.ended',
  ])('treats %s inside a conversation.event envelope as an inventory change', type => {
    expect(
      isBackgroundActivityEvent({
        type: 'conversation.event',
        properties: { sessionID: 'ses_root', event: { id: 'evt_1', type, data: {} } },
      })
    ).toBe(true);
  });

  it('treats a child session creation as an inventory change', () => {
    expect(
      isBackgroundActivityEvent({
        type: 'session.created',
        properties: { info: { id: 'ses_child', parentID: 'ses_root' } },
      })
    ).toBe(true);
  });

  it('ignores a root session creation, text and reasoning events', () => {
    expect(
      isBackgroundActivityEvent({
        type: 'session.created',
        properties: { info: { id: 'ses_root', parentID: undefined } },
      })
    ).toBe(false);
    expect(isBackgroundActivityEvent({ type: 'session.text.delta', properties: {} })).toBe(false);
    expect(isBackgroundActivityEvent({ type: 'session.status', properties: {} })).toBe(false);
    expect(
      isBackgroundActivityEvent({
        type: 'conversation.event',
        properties: { event: { type: 'session.text.delta', data: {} } },
      })
    ).toBe(false);
  });
});
