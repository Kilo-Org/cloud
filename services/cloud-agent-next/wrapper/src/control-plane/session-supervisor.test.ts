import { describe, expect, it } from 'bun:test';
import { CONTROL_PLANE_TIMERS } from '../../../src/shared/control-plane-timers.js';
import type { ActivitySnapshotMessage } from './harness-activity.js';
import {
  createSessionSupervisor,
  type ExecutionFailure,
  type ExecutionIdentity,
  type ExecutionRetry,
  type SessionObservation,
} from './session-supervisor.js';

const MINUTE = 60_000;

function fixture() {
  let now = 1_000;
  const failures: Array<{
    identity: ExecutionIdentity;
    reason: ExecutionFailure;
    retry: ExecutionRetry | undefined;
  }> = [];
  const interruptions: Array<{
    identity: ExecutionIdentity;
    reason: ExecutionFailure;
    signal: AbortSignal;
    done: ReturnType<typeof Promise.withResolvers<void>>;
  }> = [];
  const recovery: string[] = [];
  const confirmations: Promise<boolean>[] = [];
  const supervisor = createSessionSupervisor({
    nativeRuntimeId: 'runtime-1',
    directory: '/workspace',
    timers: CONTROL_PLANE_TIMERS.wrapper,
    now: () => now,
    onDeadline: (identity, reason, retry, stopped) => {
      failures.push({ identity, reason, retry });
      confirmations.push(stopped);
    },
    interrupt: (identity, reason, signal) => {
      const done = Promise.withResolvers<void>();
      interruptions.push({ identity, reason, signal, done });
      return done.promise;
    },
    onObservationFailure: reason => recovery.push(reason),
  });
  function event(type: string, properties: Record<string, unknown>, runtime = 'runtime-1') {
    supervisor.observe({ type, properties, nativeRuntimeId: runtime, directory: '/workspace' });
  }
  function open(id = 'root', parentID?: string) {
    event('session.created', { info: { id, parentID, directory: '/workspace' } });
    event('session.turn.open', { sessionID: id });
    event('session.status', { sessionID: id, status: { type: 'busy' } });
    event('message.updated', { info: { id: `assistant-${id}`, sessionID: id, role: 'assistant' } });
  }
  function tool(
    id = 'root',
    partID = 'tool',
    status = 'running',
    name = 'bash',
    metadata: Record<string, unknown> = {}
  ) {
    event('message.part.updated', {
      part: {
        id: partID,
        sessionID: id,
        messageID: `assistant-${id}`,
        type: 'tool',
        tool: name,
        callID: partID,
        state: { status, metadata },
      },
    });
  }
  function text(id = 'root', content = 'output') {
    event('message.part.updated', {
      part: {
        id: 'text',
        sessionID: id,
        messageID: `assistant-${id}`,
        type: 'text',
        text: content,
      },
    });
  }
  function close(id = 'root') {
    event('session.status', { sessionID: id, status: { type: 'idle' } });
    event('session.turn.close', { sessionID: id, reason: 'completed' });
  }
  function assistantMessage(
    id: string,
    messageID: string,
    time: { created: number; completed?: number }
  ) {
    event('message.updated', {
      info: { id: messageID, sessionID: id, role: 'assistant', time },
    });
  }
  function assistantText(id: string, messageID: string, partID: string, content: string) {
    event('message.part.updated', {
      part: { id: partID, sessionID: id, messageID, type: 'text', text: content },
    });
  }
  function assistantTool(
    id: string,
    messageID: string,
    partID: string,
    status: string,
    name = 'bash',
    metadata: Record<string, unknown> = {}
  ) {
    event('message.part.updated', {
      part: {
        id: partID,
        sessionID: id,
        messageID,
        type: 'tool',
        tool: name,
        callID: partID,
        state: { status, metadata },
      },
    });
  }
  return {
    supervisor,
    event,
    open,
    tool,
    text,
    close,
    assistantMessage,
    assistantText,
    assistantTool,
    failures,
    interruptions,
    recovery,
    confirmations,
    advance(ms: number) {
      now += ms;
    },
    async confirmed() {
      interruptions.at(-1)?.done.resolve();
      await Promise.resolve();
    },
  };
}

function observation(
  id = 'root',
  status: SessionObservation['status'] = 'busy'
): SessionObservation {
  return { id, directory: '/workspace', status, messages: [], interactions: [] };
}

describe('native session supervision', () => {
  it('confirms cancellation only after the execution and descendants are retired', async () => {
    const f = fixture();
    f.open();
    f.open('child', 'root');
    f.advance(120 * MINUTE);
    f.supervisor.tick();
    let confirmed = false;
    const result = f.confirmations[0].then(stopped => {
      confirmed = true;
      expect(f.supervisor.state('root')).toBeUndefined();
      expect(f.supervisor.state('child')).toBeUndefined();
      return stopped;
    });
    await Promise.resolve();
    expect(confirmed).toBe(false);
    await f.confirmed();
    expect(await result).toBe(true);
  });

  it.each(['unconfirmed', 'disposed'] as const)(
    'does not confirm cancellation when %s',
    async reason => {
      const f = fixture();
      f.open();
      f.advance(120 * MINUTE);
      f.supervisor.tick();
      if (reason === 'disposed') f.supervisor.dispose();
      else f.interruptions[0].done.reject(new Error('abort failed'));
      expect(await f.confirmations[0]).toBe(false);
    }
  );

  for (const runningTool of [false, true]) {
    it(`interrupts at 20 minutes with runningTool=${runningTool}, never a tick early`, async () => {
      const f = fixture();
      f.open();
      if (runningTool) f.tool();
      f.advance(20 * MINUTE - 1);
      f.supervisor.tick();
      expect(f.interruptions).toHaveLength(0);
      f.advance(1);
      f.supervisor.tick();
      expect(f.failures.map(failure => failure.reason)).toEqual(['no_progress']);
      expect(f.interruptions[0].identity.sessionId).toBe('root');
      expect(f.supervisor.needsCompute()).toBe(true);
      expect(f.supervisor.state('root')?.activity).toBe('stopping');
      f.supervisor.tick();
      expect(f.interruptions).toHaveLength(1);
      await f.confirmed();
      expect(f.supervisor.needsCompute()).toBe(false);
      expect(f.supervisor.observedSessions()).toEqual([]);
    });
  }

  it('names the retry Kilo was in when no progress expires, through busy retry attempts', () => {
    const f = fixture();
    f.open();
    f.event('session.status', {
      sessionID: 'root',
      status: { type: 'retry', attempt: 1, message: 'Rate limit exceeded', next: 5_000 },
    });
    f.advance(10 * MINUTE);
    // Each retry attempt reports busy until the provider rejects it again.
    f.event('session.status', { sessionID: 'root', status: { type: 'busy' } });
    f.advance(10 * MINUTE - 1);
    f.supervisor.tick();
    expect(f.failures).toEqual([]);
    f.advance(1);
    f.supervisor.tick();
    expect(f.failures.map(({ reason, retry }) => ({ reason, retry }))).toEqual([
      { reason: 'no_progress', retry: { message: 'Rate limit exceeded' } },
    ]);
  });

  it('drops the retry after real progress', () => {
    const f = fixture();
    f.open();
    f.event('session.status', {
      sessionID: 'root',
      status: { type: 'retry', attempt: 1, message: 'Rate limit exceeded', next: 5_000 },
    });
    f.event('session.status', { sessionID: 'root', status: { type: 'busy' } });
    f.text('root', 'the retried request streamed');
    f.advance(20 * MINUTE);
    f.supervisor.tick();
    expect(f.failures.map(({ reason, retry }) => ({ reason, retry }))).toEqual([
      { reason: 'no_progress', retry: undefined },
    ]);
  });

  it('drops the retry when Kilo reports idle', () => {
    const f = fixture();
    f.open();
    f.event('session.status', {
      sessionID: 'root',
      status: { type: 'retry', attempt: 1, message: 'Rate limit exceeded', next: 5_000 },
    });
    f.event('session.status', { sessionID: 'root', status: { type: 'idle' } });
    f.advance(20 * MINUTE);
    f.supervisor.tick();
    expect(f.failures.map(({ reason, retry }) => ({ reason, retry }))).toEqual([
      { reason: 'no_progress', retry: undefined },
    ]);
  });

  it('names a stopped subagent retry when its parent expires first', () => {
    const f = fixture();
    f.open();
    f.tool('root', 'task', 'running', 'task', { sessionId: 'child' });
    f.open('child', 'root');
    f.event('session.status', {
      sessionID: 'child',
      status: { type: 'retry', attempt: 2, message: 'Too Many Requests', next: 5_000 },
    });
    f.advance(20 * MINUTE);
    f.supervisor.tick();
    expect(
      f.failures.map(({ identity, reason, retry }) => ({
        sessionId: identity.sessionId,
        reason,
        retry,
      }))
    ).toEqual([
      { sessionId: 'root', reason: 'no_progress', retry: { message: 'Too Many Requests' } },
    ]);
  });

  it('keeps a snapshot retry that is newer than the progress in the same snapshot', () => {
    const f = fixture();
    f.open();
    const token = f.supervisor.beginSnapshot();
    f.supervisor.reconcile(
      [
        {
          ...observation('root', 'retry'),
          retry: { message: 'Rate limit exceeded' },
          messages: [
            {
              sessionId: 'root',
              id: 'assistant-root',
              role: 'assistant',
              time: { created: 1_000 },
              parts: [
                {
                  sessionId: 'root',
                  messageId: 'assistant-root',
                  id: 'text',
                  kind: 'text',
                  text: 'partial output',
                },
              ],
            },
          ],
        },
      ],
      token
    );
    f.advance(20 * MINUTE);
    f.supervisor.tick();
    expect(f.failures.map(({ reason, retry }) => ({ reason, retry }))).toEqual([
      { reason: 'no_progress', retry: { message: 'Rate limit exceeded' } },
    ]);
  });

  it('does not name a retry for the wall-clock execution limit', () => {
    const f = fixture();
    f.open();
    for (let step = 0; step < 37; step++) {
      f.advance(19 * MINUTE);
      f.text('root', `output ${step}`);
      f.supervisor.tick();
    }
    f.event('session.status', {
      sessionID: 'root',
      status: { type: 'retry', attempt: 1, message: 'Rate limit exceeded', next: 5_000 },
    });
    f.advance(17 * MINUTE);
    f.supervisor.tick();
    expect(f.failures.map(({ reason, retry }) => ({ reason, retry }))).toEqual([
      { reason: 'execution_limit', retry: undefined },
    ]);
  });

  it('gives real tool output just before expiry a fresh window, but ignores unchanged tools and metadata', () => {
    const f = fixture();
    f.open();
    f.tool();
    f.advance(20 * MINUTE - 1);
    f.tool('root', 'tool', 'running', 'bash', { output: 'actual output' });
    f.advance(20 * MINUTE - 1);
    f.tool('root', 'tool', 'running', 'bash', {
      output: 'actual output',
      title: 'metadata changed',
    });
    f.supervisor.tick();
    expect(f.interruptions).toHaveLength(0);
    f.advance(1);
    f.supervisor.tick();
    expect(f.failures[0].reason).toBe('no_progress');
  });

  it('does not mistake user text, repeated busy/retry, or heartbeat for progress', () => {
    const f = fixture();
    f.open();
    f.advance(19 * MINUTE);
    f.event('message.updated', { info: { id: 'native-user', sessionID: 'root', role: 'user' } });
    f.event('message.part.updated', {
      part: {
        id: 'user-text',
        messageID: 'native-user',
        sessionID: 'root',
        type: 'text',
        text: 'native input',
      },
    });
    f.event('message.part.delta', {
      sessionID: 'root',
      messageID: 'native-user',
      delta: 'more input',
    });
    f.event('session.status', { sessionID: 'root', status: { type: 'retry' } });
    f.event('session.status', { sessionID: 'root', status: { type: 'busy' } });
    f.event('server.heartbeat', {});
    expect(f.supervisor.state('root')?.progressed).toBe(false);
    f.advance(MINUTE);
    f.supervisor.tick();
    expect(f.failures[0].reason).toBe('no_progress');
  });

  it('pauses only inactivity while all tools wait, retaining each request independently', () => {
    const f = fixture();
    f.open();
    f.advance(10 * MINUTE);
    f.event('question.asked', { sessionID: 'root', id: 'q1' });
    f.event('permission.asked', { sessionID: 'root', id: 'p2' });
    expect(f.supervisor.needsCompute()).toBe(false);
    f.advance(30 * MINUTE);
    f.supervisor.tick();
    expect(f.failures).toEqual([]);
    f.event('question.replied', { sessionID: 'root', requestID: 'q1' });
    expect(f.supervisor.needsCompute()).toBe(false);
    f.event('permission.replied', { sessionID: 'root', requestID: 'p2' });
    expect(f.supervisor.needsCompute()).toBe(true);
    f.advance(10 * MINUTE - 1);
    f.supervisor.tick();
    expect(f.failures).toEqual([]);
    f.advance(1);
    f.supervisor.tick();
    expect(f.failures[0].reason).toBe('no_progress');
  });

  it('pauses no-progress during a memory hold, counting an overlapping user wait once', () => {
    const f = fixture();
    f.open();
    f.advance(10 * MINUTE);
    f.supervisor.holdMemory(true);
    f.advance(2 * MINUTE);
    f.event('question.asked', { sessionID: 'root', id: 'q1' });
    f.advance(3 * MINUTE);
    f.supervisor.holdMemory(false);
    f.advance(MINUTE);
    f.event('question.replied', { sessionID: 'root', requestID: 'q1' });
    // 10 minutes ran before the hold; the hold and the wait overlap into one 6-minute pause.
    f.advance(10 * MINUTE - 1);
    f.supervisor.tick();
    expect(f.failures).toEqual([]);
    f.advance(1);
    f.supervisor.tick();
    expect(f.failures[0].reason).toBe('no_progress');
  });

  it('starts an execution paused when it opens during a memory hold', () => {
    const f = fixture();
    f.supervisor.holdMemory(true);
    f.open();
    f.advance(25 * MINUTE);
    f.supervisor.tick();
    expect(f.failures).toEqual([]);
    f.supervisor.holdMemory(false);
    f.advance(20 * MINUTE);
    f.supervisor.tick();
    expect(f.failures[0].reason).toBe('no_progress');
  });

  it('keeps independent tools runnable while blocking questions wait, but not nonblocking ones', () => {
    const f = fixture();
    f.open();
    f.tool('root', 'question', 'running', 'question');
    f.event('question.asked', { sessionID: 'root', id: 'q1', tool: { callID: 'question' } });
    expect(f.supervisor.needsCompute()).toBe(false);
    f.tool('root', 'bash');
    f.event('session.status', { sessionID: 'root', status: { type: 'idle' } });
    expect(f.supervisor.needsCompute()).toBe(true);
    f.tool('root', 'bash', 'completed');
    expect(f.supervisor.needsCompute()).toBe(false);

    const nonblocking = fixture();
    nonblocking.open();
    nonblocking.event('question.asked', { sessionID: 'root', id: 'async', blocking: false });
    expect(nonblocking.supervisor.needsCompute()).toBe(true);
    nonblocking.advance(20 * MINUTE);
    nonblocking.supervisor.tick();
    expect(nonblocking.failures[0].reason).toBe('no_progress');
  });

  it('a parent task waiting on a blocked child permits sleep until independent work resumes', () => {
    const f = fixture();
    f.open();
    f.open('child', 'root');
    f.tool('root', 'task', 'running', 'task', { sessionId: 'child' });
    f.tool('child', 'question', 'running', 'question');
    f.event('question.asked', { sessionID: 'child', id: 'q1', tool: { callID: 'question' } });
    expect(f.supervisor.state('root')?.activity).toBe('waiting');
    expect(f.supervisor.needsCompute()).toBe(false);
    f.tool('root', 'independent');
    expect(f.supervisor.state('root')?.activity).toBe('running');
    expect(f.supervisor.state('child')?.activity).toBe('waiting');
  });

  it('propagates descendant progress only to ancestors and retains children after their parent ends', () => {
    const f = fixture();
    f.open();
    f.open('child', 'root');
    f.open('unrelated');
    f.advance(19 * MINUTE);
    f.text('child');
    f.advance(MINUTE);
    f.supervisor.tick();
    expect(f.failures.map(x => x.identity.sessionId)).toEqual(['unrelated']);
    f.close('root');
    expect(f.supervisor.state('root')).toBeUndefined();
    expect(f.supervisor.state('child')?.activity).toBe('running');
    f.advance(19 * MINUTE);
    f.supervisor.tick();
    expect(f.failures.map(x => x.identity.sessionId)).toEqual(['unrelated', 'child']);
  });

  it('keeps the twelve-hour wall clock cap during progress and user waits', () => {
    const f = fixture();
    f.open();
    for (let step = 0; step < 71; step++) {
      f.advance(10 * MINUTE);
      f.text('root', String(step));
      f.supervisor.tick();
    }
    f.event('question.asked', { sessionID: 'root', id: 'q1' });
    f.advance(10 * MINUTE - 1);
    f.supervisor.tick();
    expect(f.failures).toEqual([]);
    f.advance(1);
    f.supervisor.tick();
    expect(f.failures[0].reason).toBe('execution_limit');
  });

  it('keeps the wall clock cap when Kilo hands off to a queued follow-up', () => {
    const f = fixture();
    f.open();
    const first = f.supervisor.state('root');
    f.advance(60 * MINUTE);
    f.text('root', 'before follow-up');
    // Pinned 7.8.1 sequence when a follow-up was queued during the run.
    f.event('session.status', { sessionID: 'root', status: { type: 'idle' } });
    f.event('session.idle', { sessionID: 'root' });
    f.event('session.turn.close', { sessionID: 'root', reason: 'superseded' });
    f.event('session.turn.open', { sessionID: 'root' });
    f.event('session.status', { sessionID: 'root', status: { type: 'busy' } });
    expect(f.supervisor.state('root')?.execution).toBe(first?.execution);
    for (let step = 0; step < 65; step++) {
      f.advance(10 * MINUTE);
      f.text('root', `after follow-up ${step}`);
      f.supervisor.tick();
    }
    f.advance(10 * MINUTE - 1);
    f.text('root', 'last');
    f.supervisor.tick();
    expect(f.failures).toEqual([]);
    f.advance(1);
    f.supervisor.tick();
    expect(f.failures.map(x => x.reason)).toEqual(['execution_limit']);
    expect(f.failures[0].identity.execution).toBe(first!.execution);
  });

  it('finishes a superseded execution at the next idle snapshot when no turn follows', () => {
    const f = fixture();
    f.open();
    f.event('session.status', { sessionID: 'root', status: { type: 'idle' } });
    f.event('session.turn.close', { sessionID: 'root', reason: 'superseded' });
    expect(f.supervisor.state('root')).toBeDefined();
    f.supervisor.reconcile([observation('root', 'idle')], f.supervisor.beginSnapshot());
    expect(f.supervisor.state('root')).toBeUndefined();
    expect(f.supervisor.needsCompute()).toBe(false);
  });

  it('one overlapping close does not reset clocks; a genuinely later execution receives new clocks', () => {
    const f = fixture();
    f.open();
    const first = f.supervisor.state('root');
    f.event('session.turn.open', { sessionID: 'root' });
    f.advance(19 * MINUTE);
    f.event('session.turn.close', { sessionID: 'root', reason: 'completed' });
    expect(f.supervisor.state('root')?.startedAt).toBe(first?.startedAt);
    f.close();
    expect(f.supervisor.state('root')).toBeUndefined();
    f.open();
    expect(f.supervisor.state('root')?.execution).not.toBe(first?.execution);
    f.advance(MINUTE);
    f.supervisor.tick();
    expect(f.failures).toEqual([]);
  });

  it('never resets clocks for repeated snapshots and rejects snapshots staled by native progress', () => {
    const repeated = fixture();
    repeated.open();
    for (let step = 0; step < 20; step++) {
      repeated.advance(MINUTE);
      repeated.supervisor.reconcile([observation()], repeated.supervisor.beginSnapshot());
    }
    repeated.supervisor.tick();
    expect(repeated.failures[0].reason).toBe('no_progress');

    const idle = fixture();
    idle.open();
    idle.supervisor.reconcile([observation('root', 'idle')], idle.supervisor.beginSnapshot());
    expect(idle.supervisor.needsCompute()).toBe(false);

    const stale = fixture();
    stale.open();
    const token = stale.supervisor.beginSnapshot();
    stale.text();
    stale.supervisor.reconcile([observation('root', 'idle')], token);
    expect(stale.supervisor.needsCompute()).toBe(true);
    const next = stale.supervisor.beginSnapshot();
    stale.close();
    stale.supervisor.reconcile([observation()], next);
    expect(stale.supervisor.needsCompute()).toBe(false);
  });

  it('descendant progress fences an older parent snapshot', () => {
    const f = fixture();
    f.open();
    f.open('child', 'root');
    const token = f.supervisor.beginSnapshot();
    f.text('child');
    f.supervisor.reconcile([observation('root', 'idle')], token);
    expect(f.supervisor.state('root')?.activity).toBe('running');
  });

  it('applies a snapshot-only session although another session emitted events during the read', () => {
    const f = fixture();
    f.open('other');
    const token = f.supervisor.beginSnapshot();
    f.text('other');
    f.supervisor.reconcile([observation('unrouted')], token);
    expect(f.supervisor.state('unrouted')?.activity).toBe('running');
  });

  it('a busy snapshot read before cancellation was confirmed cannot resurrect the execution', async () => {
    const f = fixture();
    f.open();
    f.advance(20 * MINUTE);
    f.supervisor.tick();
    const token = f.supervisor.beginSnapshot();
    await f.confirmed();
    f.supervisor.reconcile([observation()], token);
    expect(f.supervisor.state('root')).toBeUndefined();
    expect(f.supervisor.needsCompute()).toBe(false);
  });

  it('asks snapshots to re-read only live assistant messages and bounds live roles', () => {
    const f = fixture();
    f.open();
    f.event('message.updated', {
      info: {
        id: 'done',
        sessionID: 'root',
        role: 'assistant',
        time: { created: 1, completed: 2 },
      },
    });
    const completed = (id: string): ActivitySnapshotMessage => ({
      sessionId: 'root',
      id,
      role: 'assistant',
      time: { created: 1, completed: 2 },
      parts: [{ sessionId: 'root', messageId: id, id: `${id}-text`, kind: 'text', text: 'old' }],
    });
    f.supervisor.reconcile(
      [{ ...observation(), messages: [completed('history')] }],
      f.supervisor.beginSnapshot()
    );
    expect(f.supervisor.observedSessions()).toEqual([
      { id: 'root', directory: '/workspace', messageIds: ['assistant-root'] },
    ]);
    expect(f.recovery).toEqual([]);
    const live = (id: string): ActivitySnapshotMessage => ({
      sessionId: 'root',
      id,
      role: 'assistant',
      parts: [],
    });
    f.supervisor.reconcile(
      [
        {
          ...observation(),
          messages: Array.from({ length: 1_000 }, (_, index) => live(`m${index}`)),
        },
      ],
      f.supervisor.beginSnapshot()
    );
    expect(f.recovery).toEqual(['activity_capacity']);
  });

  it('retires terminal history without exhausting roles or parts across a long serial execution', () => {
    const f = fixture();
    f.open();
    const execution = f.supervisor.state('root')?.execution;
    const startedAt = f.supervisor.state('root')?.startedAt;
    for (let index = 0; index < 1_500; index++) {
      const messageID = `assistant-${index}`;
      f.event('message.updated', {
        info: { id: `user-${index}`, sessionID: 'root', role: 'user' },
      });
      f.assistantMessage('root', messageID, { created: 1_000 + index });
      f.assistantText('root', messageID, `${messageID}-one`, `output ${index}`);
      f.assistantText('root', messageID, `${messageID}-two`, `more ${index}`);
      f.assistantMessage('root', messageID, {
        created: 1_000 + index,
        completed: 1_000 + index,
      });
    }
    expect(f.recovery).toEqual([]);
    expect(f.supervisor.state('root')?.execution).toBe(execution);
    expect(f.supervisor.state('root')?.startedAt).toBe(startedAt);
    expect(f.supervisor.observedSessions()).toEqual([
      { id: 'root', directory: '/workspace', messageIds: ['assistant-root'] },
    ]);
    f.advance(20 * MINUTE);
    f.supervisor.tick();
    expect(f.failures.map(failure => failure.reason)).toEqual(['no_progress']);
  });

  it('terminal replay after retirement never resets no-progress', () => {
    const f = fixture();
    f.open();
    f.assistantMessage('root', 'assistant-done', { created: 1_000 });
    f.assistantText('root', 'assistant-done', 'done-text', 'finished');
    f.assistantMessage('root', 'assistant-done', { created: 1_000, completed: 1_000 });
    f.advance(20 * MINUTE - 1);
    // A snapshot and feed replay of the same terminal message are not progress.
    f.supervisor.reconcile(
      [
        {
          ...observation(),
          messages: [
            {
              sessionId: 'root',
              id: 'assistant-done',
              role: 'assistant',
              time: { created: 1_000, completed: 1_000 },
              parts: [
                {
                  sessionId: 'root',
                  messageId: 'assistant-done',
                  id: 'done-text',
                  kind: 'text',
                  text: 'x',
                },
              ],
            },
          ],
        },
      ],
      f.supervisor.beginSnapshot()
    );
    f.assistantText('root', 'assistant-done', 'done-text', 'replayed');
    f.supervisor.tick();
    expect(f.failures).toEqual([]);
    f.advance(1);
    f.supervisor.tick();
    expect(f.failures.map(failure => failure.reason)).toEqual(['no_progress']);
  });

  it('does not credit a completed history message without assistant evidence', () => {
    const f = fixture();
    f.open();
    f.advance(20 * MINUTE - 1);
    f.supervisor.reconcile(
      [
        {
          ...observation(),
          messages: [
            {
              sessionId: 'root',
              id: 'assistant-empty',
              role: 'assistant',
              time: { created: 1_000, completed: 1_100_000 },
              parts: [],
            },
          ],
        },
      ],
      f.supervisor.beginSnapshot()
    );
    f.supervisor.tick();
    expect(f.failures).toEqual([]);
    f.advance(1);
    f.supervisor.tick();
    expect(f.failures.map(failure => failure.reason)).toEqual(['no_progress']);
  });

  it('retired history replay does not reset a later execution', () => {
    const f = fixture();
    f.open();
    f.assistantMessage('root', 'assistant-first', { created: 1_000 });
    f.assistantText('root', 'assistant-first', 'first-text', 'first');
    f.assistantMessage('root', 'assistant-first', { created: 1_000, completed: 1_000 });
    f.close();
    f.advance(1_000);
    f.open();
    const startedAt = f.supervisor.state('root')?.startedAt;
    const snapshot: SessionObservation = {
      ...observation(),
      messages: [
        {
          sessionId: 'root',
          id: 'assistant-first',
          role: 'assistant',
          time: { created: 1_000, completed: 1_000 },
          parts: [
            {
              sessionId: 'root',
              messageId: 'assistant-first',
              id: 'first-text',
              kind: 'text',
              text: 'old',
            },
          ],
        },
      ],
    };
    f.advance(20 * MINUTE - 1);
    f.supervisor.reconcile([snapshot], f.supervisor.beginSnapshot());
    f.supervisor.tick();
    expect(f.supervisor.state('root')?.startedAt).toBe(startedAt);
    expect(f.failures).toEqual([]);
    f.advance(1);
    f.supervisor.tick();
    expect(f.failures.map(failure => failure.reason)).toEqual(['no_progress']);
  });

  it('credits a message completed between snapshot read and reconcile exactly once', () => {
    const f = fixture();
    f.open();
    f.assistantMessage('root', 'assistant-live', { created: 1_000 });
    f.assistantText('root', 'assistant-live', 'live-text', 'partial');
    f.advance(19 * MINUTE);
    const snapshot: SessionObservation = {
      ...observation(),
      messages: [
        {
          sessionId: 'root',
          id: 'assistant-live',
          role: 'assistant',
          time: { created: 1_000, completed: 1_140_000 },
          parts: [
            {
              sessionId: 'root',
              messageId: 'assistant-live',
              id: 'live-text',
              kind: 'text',
              text: 'partial',
            },
            {
              sessionId: 'root',
              messageId: 'assistant-live',
              id: 'live-more',
              kind: 'text',
              text: 'finished',
            },
          ],
        },
      ],
    };
    f.supervisor.reconcile([snapshot], f.supervisor.beginSnapshot());
    f.advance(20 * MINUTE - 1);
    f.supervisor.reconcile([snapshot], f.supervisor.beginSnapshot());
    f.supervisor.tick();
    expect(f.failures).toEqual([]);
    f.advance(1);
    f.supervisor.tick();
    expect(f.failures.map(failure => failure.reason)).toEqual(['no_progress']);
  });

  it('credits a completion that the feed missed exactly once', () => {
    const f = fixture();
    f.open();
    f.advance(19 * MINUTE);
    // Kilo completed this message during a feed gap; only the snapshot shows it.
    const snapshot: SessionObservation = {
      ...observation(),
      messages: [
        {
          sessionId: 'root',
          id: 'assistant-gap',
          role: 'assistant',
          time: { created: 2_000, completed: 1_000 + 19 * MINUTE },
          parts: [
            {
              sessionId: 'root',
              messageId: 'assistant-gap',
              id: 'gap-text',
              kind: 'text',
              text: 'done during the gap',
            },
          ],
        },
      ],
    };
    f.supervisor.reconcile([snapshot], f.supervisor.beginSnapshot());
    f.advance(20 * MINUTE - 1);
    f.supervisor.reconcile([snapshot], f.supervisor.beginSnapshot());
    f.supervisor.tick();
    expect(f.failures).toEqual([]);
    f.advance(1);
    f.supervisor.tick();
    expect(f.failures.map(failure => failure.reason)).toEqual(['no_progress']);
  });

  it('pins a live tool while later completed assistants are retired', () => {
    const f = fixture();
    f.open();
    f.tool();
    for (let index = 0; index < 50; index++) {
      const messageID = `assistant-later-${index}`;
      f.assistantMessage('root', messageID, { created: 1_001 + index });
      f.assistantText('root', messageID, `${messageID}-text`, 'step');
      f.assistantMessage('root', messageID, {
        created: 1_001 + index,
        completed: 1_001 + index,
      });
    }
    expect(f.supervisor.observedSessions()).toEqual([
      { id: 'root', directory: '/workspace', messageIds: ['assistant-root'] },
    ]);
    expect(f.supervisor.needsCompute()).toBe(true);
  });

  it('pins a running tool that is first seen inside completed history', () => {
    const f = fixture();
    f.open();
    const snapshot: SessionObservation = {
      ...observation('root', 'idle'),
      messages: [
        {
          sessionId: 'root',
          id: 'assistant-tool',
          role: 'assistant',
          time: { created: 1_000, completed: 1_100 },
          parts: [
            {
              sessionId: 'root',
              messageId: 'assistant-tool',
              id: 'pinned',
              kind: 'tool',
              tool: {
                callId: 'call',
                name: 'bash',
                status: 'running',
                interactive: false,
              },
            },
          ],
        },
      ],
    };
    f.supervisor.reconcile([snapshot], f.supervisor.beginSnapshot());
    expect(f.supervisor.observedSessions()).toEqual([
      { id: 'root', directory: '/workspace', messageIds: ['assistant-tool', 'assistant-root'] },
    ]);
    expect(f.supervisor.needsCompute()).toBe(true);
    f.advance(20 * MINUTE);
    f.supervisor.reconcile([snapshot], f.supervisor.beginSnapshot());
    f.supervisor.tick();
    expect(f.failures.map(failure => failure.reason)).toEqual(['no_progress']);
  });

  it('re-reading a completed message with a silent pinned tool is not progress', () => {
    const f = fixture();
    f.open();
    const snapshot: SessionObservation = {
      ...observation(),
      messages: [
        {
          sessionId: 'root',
          id: 'assistant-tool',
          role: 'assistant',
          time: { created: 1_000, completed: 1_100 },
          parts: [
            {
              sessionId: 'root',
              messageId: 'assistant-tool',
              id: 'tool-text',
              kind: 'text',
              text: 'running a long command',
            },
            {
              sessionId: 'root',
              messageId: 'assistant-tool',
              id: 'pinned',
              kind: 'tool',
              tool: { callId: 'call', name: 'bash', status: 'running', interactive: false },
            },
          ],
        },
      ],
    };
    f.supervisor.reconcile([snapshot], f.supervisor.beginSnapshot());
    for (let step = 0; step < 4; step++) {
      f.advance(5 * MINUTE);
      f.supervisor.reconcile([snapshot], f.supervisor.beginSnapshot());
    }
    f.supervisor.tick();
    expect(f.failures.map(failure => failure.reason)).toEqual(['no_progress']);
  });

  it('bounds the open interactions of one execution', () => {
    const h = fixture();
    h.open();
    for (let index = 0; index < 1_000; index += 1)
      h.event('question.asked', { sessionID: 'root', id: `question-${index}` });
    // A repeated request is already counted.
    h.event('question.asked', { sessionID: 'root', id: 'question-0' });
    expect(h.recovery).toEqual([]);

    h.event('question.asked', { sessionID: 'root', id: 'question-over' });
    expect(h.recovery).toEqual(['activity_capacity']);
  });

  it('bounds the open interactions a snapshot reports', () => {
    const h = fixture();
    h.open();
    const interactions = Array.from({ length: 1_001 }, (_, index) => ({ id: `question-${index}` }));
    const token = h.supervisor.beginSnapshot();
    h.supervisor.reconcile(
      [{ id: 'root', directory: '/workspace', status: 'busy', messages: [], interactions }],
      token
    );
    expect(h.recovery).toEqual(['activity_capacity']);
  });

  it('counts a repeated snapshot interaction once and starts nothing over the bound', () => {
    const h = fixture();
    const reconcile = (ids: string[]) =>
      h.supervisor.reconcile(
        [
          {
            id: 'root',
            directory: '/workspace',
            status: 'busy',
            messages: [],
            interactions: ids.map(id => ({ id })),
          },
        ],
        h.supervisor.beginSnapshot()
      );

    reconcile(Array.from({ length: 1_001 }, (_, index) => `question-${index}`));
    expect(h.recovery).toEqual(['activity_capacity']);
    expect(h.supervisor.state('root')).toBeUndefined();

    reconcile(Array.from({ length: 1_001 }, () => 'question-0'));
    expect(h.recovery).toEqual(['activity_capacity']);
    expect(h.supervisor.state('root')).toMatchObject({ activity: 'waiting' });
  });

  it('fails real concurrent capacity instead of discarding live work', () => {
    const f = fixture();
    f.open();
    f.event('message.updated', {
      info: { id: 'assistant-parts', sessionID: 'root', role: 'assistant' },
    });
    for (let index = 0; index < 2_001; index++) {
      f.assistantTool('root', 'assistant-parts', `part-${index}`, 'running');
    }
    expect(f.recovery).toEqual(['activity_capacity']);
  });

  it('new progress recovered after a feed gap counts once; old or empty text never resets the deadline', () => {
    const f = fixture();
    f.open();
    f.advance(19 * MINUTE);
    f.text('root', '');
    f.supervisor.observationLost();
    const snapshot = {
      ...observation(),
      messages: [
        {
          sessionId: 'root',
          id: 'recovered',
          role: 'assistant' as const,
          time: { created: 10_000 },
          parts: [
            {
              sessionId: 'root',
              messageId: 'recovered',
              id: 'recovered-text',
              kind: 'text' as const,
              text: 'new output',
            },
          ],
        },
      ],
    };
    f.supervisor.reconcile([snapshot], f.supervisor.beginSnapshot());
    f.advance(20 * MINUTE - 1);
    f.supervisor.reconcile([snapshot], f.supervisor.beginSnapshot());
    f.supervisor.tick();
    expect(f.failures).toEqual([]);
    f.advance(1);
    f.supervisor.tick();
    expect(f.failures[0].reason).toBe('no_progress');
  });

  it('one tree cancellation covers expiring descendants and leaves unrelated work intact', async () => {
    const f = fixture();
    f.open('child', 'root');
    f.open('root');
    f.open('sibling');
    f.advance(19 * MINUTE);
    f.text('sibling');
    f.advance(MINUTE);
    f.supervisor.tick();
    expect(f.interruptions.map(item => item.identity.sessionId)).toEqual(['root']);
    await f.confirmed();
    expect(f.supervisor.state('root')).toBeUndefined();
    expect(f.supervisor.state('child')).toBeUndefined();
    expect(f.supervisor.state('sibling')?.activity).toBe('running');
  });

  it('does not turn a feed gap with a failed reconnect snapshot into no_progress', () => {
    const f = fixture();
    f.open();
    f.advance(20 * MINUTE);
    f.supervisor.observationLost();
    f.supervisor.tick();
    const token = f.supervisor.beginSnapshot();
    f.supervisor.snapshotFailed(token);
    f.supervisor.tick();
    expect(f.failures).toEqual([]);
    expect(f.supervisor.needsCompute()).toBe(true);
    f.supervisor.reconcile([observation()], f.supervisor.beginSnapshot());
    f.supervisor.tick();
    expect(f.failures[0].reason).toBe('no_progress');
  });

  it('hydrates an idle session with a running tool and does not replay its output as progress', () => {
    const f = fixture();
    const snapshot: SessionObservation = {
      ...observation('root', 'idle'),
      messages: [
        {
          sessionId: 'root',
          id: 'assistant-root',
          role: 'assistant',
          parts: [
            {
              sessionId: 'root',
              messageId: 'assistant-root',
              id: 'tool',
              kind: 'tool',
              tool: {
                callId: 'call',
                name: 'bash',
                status: 'running',
                interactive: false,
                output: 'old',
              },
            },
          ],
        },
      ],
    };
    f.supervisor.reconcile([snapshot], f.supervisor.beginSnapshot());
    expect(f.supervisor.needsCompute()).toBe(true);
    f.advance(20 * MINUTE);
    f.supervisor.reconcile([snapshot], f.supervisor.beginSnapshot());
    f.supervisor.tick();
    expect(f.failures[0].reason).toBe('no_progress');
  });

  it('keeps an unconfirmed cancellation active and escalates through the runtime owner once', async () => {
    const f = fixture();
    f.open();
    f.advance(20 * MINUTE);
    f.supervisor.tick();
    f.close();
    expect(f.supervisor.state('root')?.activity).toBe('stopping');
    f.interruptions[0].done.reject(new Error('request deadline'));
    await Promise.resolve();
    expect(f.recovery).toEqual(['abort_unconfirmed']);
    f.supervisor.tick();
    expect(f.interruptions).toHaveLength(1);
    expect(f.supervisor.needsCompute()).toBe(true);
  });

  it('late abort results cannot settle an execution started after native cancellation', async () => {
    const f = fixture();
    f.open();
    f.advance(20 * MINUTE);
    f.supervisor.tick();
    const old = f.supervisor.state('root')?.execution;
    f.close();
    f.open();
    expect(f.supervisor.state('root')?.execution).not.toBe(old);
    await f.confirmed();
    expect(f.supervisor.needsCompute()).toBe(true);
  });

  it('ignores other process identities and releases all state and in-flight requests on disposal', () => {
    const f = fixture();
    f.event('session.turn.open', { sessionID: 'other' }, 'retired-process');
    expect(f.supervisor.needsCompute()).toBe(false);
    f.open();
    f.advance(20 * MINUTE);
    f.supervisor.tick();
    const token = f.supervisor.beginSnapshot();
    f.supervisor.dispose();
    expect(f.interruptions[0].signal.aborted).toBe(true);
    f.supervisor.reconcile([observation()], token);
    f.open();
    expect(f.supervisor.needsCompute()).toBe(false);
    expect(f.supervisor.observedSessions()).toEqual([]);
  });
});

describe('root execution tree presence', () => {
  it('counts waiting descendants, excludes unrelated roots, and preserves unknown observations', () => {
    const f = fixture();
    const tree = (root: string) => f.supervisor.liveTreeExecutions(root);
    const present = (root: string) => f.supervisor.hasLiveTreeExecutions(root);
    const execution = (id: string): number => {
      const value = f.supervisor.state(id)?.execution;
      if (value === undefined) throw new Error(`${id} has no live execution`);
      return value;
    };
    expect(tree('root')).toEqual([]);
    expect(present('root')).toBe(false);
    f.open('sibling');
    expect(tree('root')).toEqual([]);
    expect(present('root')).toBe(false);
    expect(present('sibling')).toBe(true);
    f.open('root');
    f.open('child', 'root');
    f.open('grandchild', 'child');
    const grandchild = execution('grandchild');
    expect(tree('root')).toEqual([execution('root'), execution('child'), grandchild]);
    expect(present('root')).toBe(true);
    expect(present('child')).toBe(true);
    expect(present('grandchild')).toBe(true);
    f.close('root');
    f.close('child');
    f.event('question.asked', { sessionID: 'grandchild', id: 'question' });
    expect(tree('root')).toEqual([grandchild]);
    expect(tree('child')).toEqual([grandchild]);
    expect(present('root')).toBe(true);
    expect(present('child')).toBe(true);
    f.close('grandchild');
    expect(tree('root')).toEqual([]);
    expect(present('root')).toBe(false);
    expect(present('child')).toBe(false);
    expect(tree('sibling')).toEqual([execution('sibling')]);
    expect(present('sibling')).toBe(true);
    // The feed still delivers events, so a failed periodic read does not hide the tree.
    f.supervisor.snapshotFailed(f.supervisor.beginSnapshot(), true);
    expect(tree('sibling')).toEqual([execution('sibling')]);
    expect(present('sibling')).toBe(true);
    f.supervisor.observationLost();
    expect(tree('root')).toBeUndefined();
    expect(present('root')).toBeUndefined();
    f.supervisor.snapshotFailed(f.supervisor.beginSnapshot());
    expect(tree('root')).toBeUndefined();
    expect(present('root')).toBeUndefined();
    f.supervisor.reconcile([], f.supervisor.beginSnapshot());
    expect(tree('root')).toEqual([]);
    expect(present('root')).toBe(false);
  });

  it('updates presence on missing parents, parent-link changes, pruning, and disposal', () => {
    const f = fixture();
    const present = (root: string) => f.supervisor.hasLiveTreeExecutions(root);
    f.open('orphan', 'missing');
    expect(present('orphan')).toBe(true);
    expect(present('missing')).toBe(true);
    f.open('root');
    f.open('child', 'root');
    f.open('leaf', 'child');
    f.close('root');
    f.close('child');
    expect(present('root')).toBe(true);
    expect(present('child')).toBe(true);
    f.event('session.updated', { info: { id: 'child', parentID: 'sibling' } });
    expect(present('root')).toBe(false);
    expect(present('sibling')).toBe(true);
    expect(present('child')).toBe(true);
    expect(present('leaf')).toBe(true);
    f.close('leaf');
    expect(present('sibling')).toBe(false);
    expect(present('root')).toBe(false);
    expect(f.supervisor.observedSessions()).toEqual([expect.objectContaining({ id: 'orphan' })]);
    f.close('orphan');
    expect(present('missing')).toBe(false);
    expect(f.supervisor.observedSessions()).toEqual([]);
    f.open('disposed');
    f.supervisor.dispose();
    expect(present('disposed')).toBeUndefined();
  });
});
