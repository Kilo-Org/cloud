import type { ChatEvent } from './normalizer';
import {
  replaySnapshotPage,
  replayStoredMessages,
  SESSION_HISTORY_UNAVAILABLE_MESSAGE,
  sessionSnapshotFailureMessage,
  sessionSnapshotPageOutcomeFromMessagesPage,
  type SessionMessagesPageResult,
} from './snapshot-page';
import type {
  KiloSessionId,
  MessageInfo,
  Part,
  SessionSnapshot,
  SessionSnapshotPage,
  ToolPart,
} from './types';

function storedMessage(id: string): SessionSnapshot['messages'][number] {
  return {
    info: { id, sessionID: 'ses-1', role: 'assistant', time: { created: 1 } } as MessageInfo,
    parts: [],
  };
}

function textPart(id: string, messageID: string): Part {
  return { id, sessionID: 'ses-1', messageID, type: 'text', text: 'hello' } as Part;
}

function settledToolPart(id: string, messageID: string, end: number): ToolPart {
  return {
    id,
    sessionID: 'ses-1',
    messageID,
    type: 'tool',
    tool: 'bash',
    state: { status: 'completed', input: {}, output: 'done', time: { start: 1, end } },
  } as ToolPart;
}

describe('replayStoredMessages', () => {
  it('emits each message row before its parts, in page order', () => {
    const first = storedMessage('msg-1');
    first.parts = [textPart('part-1a', 'msg-1'), textPart('part-1b', 'msg-1')];
    const second = storedMessage('msg-2');
    second.parts = [textPart('part-2a', 'msg-2')];

    const events: ChatEvent[] = [];
    replayStoredMessages([first, second], event => events.push(event));

    expect(events.map(event => event.type)).toEqual([
      'message.updated',
      'message.part.updated',
      'message.part.updated',
      'message.updated',
      'message.part.updated',
    ]);
    expect(events[0]).toEqual({ type: 'message.updated', info: first.info });
    expect(events[1]).toEqual({ type: 'message.part.updated', part: first.parts[0]! });
    expect(events[4]).toEqual({ type: 'message.part.updated', part: second.parts[0]! });
  });

  it('carries the settle time of a completed tool part and omits it otherwise', () => {
    const message = storedMessage('msg-1');
    const toolPart = settledToolPart('part-tool', 'msg-1', 7);
    message.parts = [textPart('part-text', 'msg-1'), toolPart];

    const events: ChatEvent[] = [];
    replayStoredMessages([message], event => events.push(event));

    expect(events[1]).toEqual({
      type: 'message.part.updated',
      part: textPart('part-text', 'msg-1'),
    });
    expect(events[1]).not.toHaveProperty('time');
    expect(events[2]).toEqual({ type: 'message.part.updated', part: toolPart, time: 7 });
  });

  it('skips a row the transcript cannot describe, and its parts, without dropping the page', () => {
    const good = storedMessage('msg-1');
    good.parts = [textPart('part-1a', 'msg-1')];
    const unreadable = storedMessage('msg-2');
    unreadable.info = { id: 'msg-2', sessionID: 'ses-1', role: 'assistant' } as MessageInfo;
    unreadable.parts = [textPart('part-2a', 'msg-2')];
    const after = storedMessage('msg-3');
    after.parts = [textPart('part-3a', 'msg-3')];

    const events: ChatEvent[] = [];
    replayStoredMessages([good, unreadable, after], event => events.push(event));

    expect(events.map(event => event.type)).toEqual([
      'message.updated',
      'message.part.updated',
      'message.updated',
      'message.part.updated',
    ]);
    expect(events[0]).toEqual({ type: 'message.updated', info: good.info });
    expect(events[2]).toEqual({ type: 'message.updated', info: after.info });
    expect(events).not.toContainEqual({ type: 'message.updated', info: unreadable.info });
    expect(events).not.toContainEqual({ type: 'message.part.updated', part: unreadable.parts[0] });
  });

  it('skips a row whose time carries no numeric creation stamp', () => {
    const row = storedMessage('msg-1');
    row.info = {
      ...row.info,
      time: { created: null },
    } as unknown as MessageInfo;

    const events: ChatEvent[] = [];
    replayStoredMessages([row], event => events.push(event));

    expect(events).toEqual([]);
  });

  it('emits nothing for an empty page', () => {
    const events: ChatEvent[] = [];
    replayStoredMessages([], event => events.push(event));
    expect(events).toEqual([]);
  });
});

describe('replaySnapshotPage', () => {
  it('announces the session before the messages it carries', () => {
    const page: SessionSnapshotPage = {
      info: { id: 'ses-1' } as SessionSnapshotPage['info'],
      messages: [storedMessage('msg-1')],
      nextCursor: null,
      omittedItemCount: 0,
    };
    const order: string[] = [];

    replaySnapshotPage(
      {
        onChatEvent: event => order.push(event.type),
        onServiceEvent: event => order.push(event.type),
      },
      page
    );

    expect(order).toEqual(['session.created', 'message.updated']);
  });
});

type PreparationAttempt = NonNullable<SessionSnapshotPage['preparationAttempts']>[number];

function historyPage(
  messages: SessionSnapshot['messages'],
  overrides: { nextCursor?: string | null; omittedItemCount?: number } = {}
): SessionMessagesPageResult['history'] {
  return {
    messages,
    nextCursor: overrides.nextCursor ?? null,
    omittedItemCount: overrides.omittedItemCount ?? 0,
  } as unknown as SessionMessagesPageResult['history'];
}

function preparationAttempt(): PreparationAttempt {
  return {
    id: 'attempt-1',
    triggerMessageId: 'msg-1',
    status: 'failed',
    startedAt: 0,
    completedAt: 1,
    safeError: 'invalid_configuration',
    revision: 2,
    steps: [],
  };
}

describe('sessionSnapshotPageOutcomeFromMessagesPage', () => {
  it('projects the goal, watermark, and preparation rows on every success page', () => {
    const attempt = preparationAttempt();
    const goal = { text: 'Finish the page', status: 'paused' as const };
    const message = storedMessage('msg-1');
    const outcome = sessionSnapshotPageOutcomeFromMessagesPage({
      kiloSessionId: 'ses-1',
      history: historyPage([message], { nextCursor: 'older', omittedItemCount: 3 }),
      sessionGoal: goal,
      watermarkEventId: 0,
      preparationAttempts: [attempt],
    });

    expect(outcome).toEqual({
      kind: 'success',
      info: { id: 'ses-1', goal },
      messages: [message],
      nextCursor: 'older',
      omittedItemCount: 3,
      watermarkEventId: 0,
      preparationAttempts: [attempt],
    });
  });

  it('maps a null history to an empty page that still carries the page extras', () => {
    const attempt = preparationAttempt();
    expect(
      sessionSnapshotPageOutcomeFromMessagesPage({
        kiloSessionId: 'ses-1',
        history: null,
        sessionGoal: { text: 'Goal', status: 'active' },
        watermarkEventId: 4,
        preparationAttempts: [attempt],
      })
    ).toEqual({
      kind: 'success',
      info: { id: 'ses-1', goal: { text: 'Goal', status: 'active' } },
      messages: [],
      nextCursor: null,
      omittedItemCount: 0,
      watermarkEventId: 4,
      preparationAttempts: [attempt],
    });
  });

  it('pins the page and replay rows to the requested session without dropping extras', () => {
    const message = storedMessage('msg-1');
    message.parts = [textPart('part-1', 'msg-1')];
    const goal = { text: 'Goal', status: 'complete' as const };
    const pinned = 'ses-pinned' as KiloSessionId;
    const outcome = sessionSnapshotPageOutcomeFromMessagesPage(
      {
        kiloSessionId: 'ses-server',
        history: historyPage([message]),
        sessionGoal: goal,
        preparationAttempts: [preparationAttempt()],
      },
      { pinSessionId: pinned }
    );

    expect(outcome).toMatchObject({
      kind: 'success',
      info: { id: pinned, goal },
      preparationAttempts: [preparationAttempt()],
    });
    if (outcome.kind !== 'success') throw new Error('Expected a success page');
    expect(outcome.messages[0]?.info.sessionID).toBe(pinned);
    expect(outcome.messages[0]?.parts[0]?.sessionID).toBe(pinned);
  });

  it('passes typed history failures through verbatim', () => {
    const failure = {
      kind: 'too_large' as const,
      maximumBytes: 1024,
      phase: 'message_scan' as const,
    };
    expect(
      sessionSnapshotPageOutcomeFromMessagesPage({
        kiloSessionId: 'ses-1',
        history: failure,
        sessionGoal: { text: 'Goal', status: 'active' },
        preparationAttempts: [preparationAttempt()],
      })
    ).toBe(failure);
  });

  it('omits absent optional fields', () => {
    const outcome = sessionSnapshotPageOutcomeFromMessagesPage({
      kiloSessionId: 'ses-1',
      history: null,
    });
    expect(outcome).toEqual({
      kind: 'success',
      info: { id: 'ses-1' },
      messages: [],
      nextCursor: null,
      omittedItemCount: 0,
    });
  });

  it('propagates a non-empty parentSessionId without folding it into info', () => {
    const outcome = sessionSnapshotPageOutcomeFromMessagesPage({
      kiloSessionId: 'ses-child',
      history: null,
      parentSessionId: 'ses-parent',
    });
    expect(outcome).toEqual({
      kind: 'success',
      info: { id: 'ses-child' },
      parentSessionId: 'ses-parent',
      messages: [],
      nextCursor: null,
      omittedItemCount: 0,
    });
    if (outcome.kind !== 'success') throw new Error('Expected a success page');
    expect('parentID' in outcome.info).toBe(false);
  });

  it.each([null, ''])('omits a %p parentSessionId', parentSessionId => {
    const outcome = sessionSnapshotPageOutcomeFromMessagesPage({
      kiloSessionId: 'ses-root',
      history: null,
      parentSessionId,
    });
    expect(outcome).toEqual({
      kind: 'success',
      info: { id: 'ses-root' },
      messages: [],
      nextCursor: null,
      omittedItemCount: 0,
    });
  });
});

describe('sessionSnapshotFailureMessage', () => {
  it('returns kind and message for every typed page failure', () => {
    expect(sessionSnapshotFailureMessage('retryable_failure')).toEqual({
      kind: 'retryable_failure',
      message: SESSION_HISTORY_UNAVAILABLE_MESSAGE,
    });
    expect(sessionSnapshotFailureMessage('too_large')).toEqual({
      kind: 'too_large',
      message: 'Session history too large to load',
    });
    expect(sessionSnapshotFailureMessage('invalid_data')).toEqual({
      kind: 'invalid_data',
      message: 'Session history is unavailable',
    });
  });
});
