import { describe, expect, it, vi } from 'vitest';

vi.mock('cloudflare:workers', () => ({
  DurableObject: class DurableObject {
    constructor(_ctx: unknown, _env: unknown) {}
  },
}));

import { logger } from '../../logger.js';
import { createPartTextBuffer, type PartTextBuffer } from './part-text-buffer.js';
import type { SessionMessage } from './messages.js';
import { SandboxSessionV2 } from './session-do.js';

const SESSION_ID = 'workspace_11111111-1111-4111-8111-111111111111';
const MESSAGE_ID = 'msg_2140000000000000';
const ASSISTANT_MESSAGE_ID = 'msg_2240000000000000';

type LogEntry = {
  event?: string;
  reason?: string;
  sessionId?: string;
  messageId?: string;
  tags?: Record<string, unknown>;
  [key: string]: unknown;
};

type EventQueries = {
  getAssistantAnswerByMessageId: (
    sessionId: string,
    messageId: string
  ) => { text: string } | undefined;
  findLatestAttemptSnapshotForMessage: (prefix: string, messageId: string) => unknown;
};

type ResultUnit = {
  initialized: Promise<void>;
  sessionId: string;
  registration: unknown;
  messages: SessionMessage[];
  partText: PartTextBuffer;
  preparationOutput: { flush: () => void };
  eventQueries: EventQueries;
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

function throwingReads(): EventQueries {
  const fail = () => {
    throw new Error('projection read failed');
  };
  return {
    getAssistantAnswerByMessageId: fail,
    findLatestAttemptSnapshotForMessage: fail,
  };
}

function readableQueries(): EventQueries {
  return {
    getAssistantAnswerByMessageId: () => ({ text: 'the answer' }),
    findLatestAttemptSnapshotForMessage: () => null,
  };
}

/**
 * The Session DO read seam. The buffer is the real one; its constructor error
 * handler mirrors the DO, so a failed SQL write exercises the production path.
 */
function unit(
  options: {
    upsert?: () => number;
    eventQueries?: EventQueries;
  } = {}
): ResultUnit {
  const session = Object.create(SandboxSessionV2.prototype) as ResultUnit;
  session.initialized = Promise.resolve();
  session.sessionId = SESSION_ID;
  session.registration = { sandboxId: 'sandbox-1' };
  session.messages = [completedMessage()];
  session.partText = createPartTextBuffer({
    queries: { upsert: options.upsert ?? (() => 0) },
    onFlushError: error =>
      logger
        .withFields({
          sessionId: SESSION_ID,
          error: error instanceof Error ? error.message : String(error),
        })
        .error('Streamed part text flush failed'),
  });
  session.preparationOutput = { flush: () => {} };
  session.eventQueries = options.eventQueries ?? throwingReads();
  return session;
}

function bufferText(session: ResultUnit): void {
  session.partText.set('part-1', {
    rowId: 1,
    sessionId: SESSION_ID,
    timestamp: 1,
    kind: 'part',
    part: { type: 'text', text: 'streamed' },
    text: 'streamed',
  });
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

  it('uses the per-call handler for a hosted flush error and omits the session ID', async () => {
    const session = unit({
      upsert: () => {
        throw new Error('sql write failed');
      },
      eventQueries: readableQueries(),
    });
    bufferText(session);
    const logs = await capture(() => session.getTurnResult());
    const failures = logs.filter(
      entry => entry.event === 'cloud_agent_next_hosted_turn_result_projection_failed'
    );
    expect(failures).toHaveLength(1);
    expect(failures[0]).toMatchObject({ reason: 'assistant_unavailable' });
    expect(JSON.stringify(failures)).not.toContain(SESSION_ID);
    expect(logs.some(entry => entry.message === 'Streamed part text flush failed')).toBe(false);
  });

  it('keeps the constructor error handler for a legacy flush error', async () => {
    const session = unit({
      upsert: () => {
        throw new Error('sql write failed');
      },
      eventQueries: readableQueries(),
    });
    bufferText(session);
    const logs = await capture(() => session.getMessageResult(MESSAGE_ID));
    const flushErrors = logs.filter(entry => entry.message === 'Streamed part text flush failed');
    expect(flushErrors).toHaveLength(1);
    expect(flushErrors[0]).toMatchObject({ sessionId: SESSION_ID, error: 'sql write failed' });
    expect(
      logs.some(entry => entry.event === 'cloud_agent_next_hosted_turn_result_projection_failed')
    ).toBe(false);
  });
});
