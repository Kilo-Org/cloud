import { describe, expect, it, vi } from 'vitest';

vi.mock('cloudflare:workers', () => ({
  DurableObject: class DurableObject {
    constructor(_ctx: unknown, _env: unknown) {}
  },
}));

import { SandboxSessionV2 } from './session-do.js';
import type { SessionMessage } from './messages.js';

const SESSION_ID = 'workspace_11111111-1111-4111-8111-111111111111';
const MESSAGE_ID = 'msg_2140000000000000';
const ASSISTANT_MESSAGE_ID = 'msg_2240000000000000';

type LogEntry = {
  event?: string;
  reason?: string;
  sessionId?: string;
  messageId?: string;
  tags?: Record<string, unknown>;
};

type ResultUnit = {
  initialized: Promise<void>;
  sessionId: string;
  registration: unknown;
  messages: SessionMessage[];
  partText: { flush: () => void };
  eventQueries: {
    getAssistantAnswerByMessageId: (
      sessionId: string,
      messageId: string
    ) => { text: string } | undefined;
    findLatestAttemptSnapshotForMessage: (prefix: string, messageId: string) => unknown;
  };
  getMessageResult: (messageId: string) => Promise<unknown>;
  getTurnResult: (messageId?: string) => Promise<unknown>;
};

function completedMessage(): SessionMessage {
  return {
    messageId: MESSAGE_ID,
    intent: { type: 'prompt', prompt: 'check the build' },
    state: 'completed',
    createdAt: 1,
    acceptedAt: 2,
    settledAt: 3,
    reason: null,
    settlement: { assistantMessageId: ASSISTANT_MESSAGE_ID, facts: {} },
  } as unknown as SessionMessage;
}

/** The Session DO read seam: both projection reads fail after the store is read. */
function unit(): ResultUnit {
  const session = Object.create(SandboxSessionV2.prototype) as ResultUnit;
  session.initialized = Promise.resolve();
  session.sessionId = SESSION_ID;
  session.registration = { sandboxId: 'sandbox-1' };
  session.messages = [completedMessage()];
  const fail = () => {
    throw new Error('projection read failed');
  };
  session.partText = { flush: fail };
  session.eventQueries = {
    getAssistantAnswerByMessageId: fail,
    findLatestAttemptSnapshotForMessage: fail,
  };
  return session;
}

async function capture(run: () => Promise<unknown>): Promise<LogEntry[]> {
  const logs: LogEntry[] = [];
  const spy = vi.spyOn(console, 'log').mockImplementation((entry: unknown) => {
    logs.push(entry as LogEntry);
  });
  try {
    await run();
  } finally {
    spy.mockRestore();
  }
  return logs;
}

describe('Session DO result projection diagnostics', () => {
  it('keeps the session and message identifiers in the legacy warnings', async () => {
    const logs = await capture(() => unit().getMessageResult(MESSAGE_ID));
    const warnings = logs.filter(entry => entry.sessionId === SESSION_ID);
    expect(warnings.map(entry => entry.messageId)).toEqual([MESSAGE_ID, MESSAGE_ID]);
  });

  it('logs fixed identifier-free failures for the hosted turn result', async () => {
    const logs = await capture(() => unit().getTurnResult());
    const failures = logs.filter(
      entry => entry.event === 'cloud_agent_next_hosted_turn_result_projection_failed'
    );
    expect(failures.map(entry => entry.reason).sort()).toEqual([
      'assistant_unavailable',
      'preparation_unavailable',
    ]);
    const serialized = JSON.stringify(failures);
    expect(serialized).not.toContain(SESSION_ID);
    expect(serialized).not.toContain(MESSAGE_ID);
    expect(serialized).not.toContain(ASSISTANT_MESSAGE_ID);
  });
});
