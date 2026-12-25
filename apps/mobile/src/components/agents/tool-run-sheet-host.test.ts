import { type Part, type StoredMessage, type ToolPart } from '@kilocode/cloud-agent-sdk';
import { describe, expect, it, vi } from 'vitest';

import { resolveOpenToolRunParts, type ToolRunTarget } from './tool-run-sheet-host';

// The host module mounts the run sheet, whose react-native imports cannot load
// in this node project. The resolver under test never touches the sheet.
vi.mock('./tool-run-sheet', () => ({ ToolRunSheet: 'ToolRunSheet' }));

function makeCompletedToolPart(id: string, messageId = `msg-${id}`, tool = 'bash'): ToolPart {
  return {
    id,
    sessionID: 's1',
    messageID: messageId,
    type: 'tool',
    callID: `call-${id}`,
    tool,
    state: {
      status: 'completed',
      input: { command: 'echo hi' },
      output: '',
      title: tool,
      metadata: {},
      time: { start: 1, end: 2 },
    },
  };
}

/** A tool call still streaming: the sheet must track this part as it resolves. */
function makeRunningToolPart(id: string, messageId = `msg-${id}`): ToolPart {
  return {
    id,
    sessionID: 's1',
    messageID: messageId,
    type: 'tool',
    callID: `call-${id}`,
    tool: 'bash',
    state: {
      status: 'running',
      input: { command: 'echo hi' },
      time: { start: 1 },
    },
  };
}

function makeTextPart(id: string, messageId = `msg-${id}`): Part {
  return {
    id,
    sessionID: 's1',
    messageID: messageId,
    type: 'text',
    text: 'hello',
  };
}

function makeMessage(messageId: string, parts: Part[]): StoredMessage {
  return {
    info: {
      id: messageId,
      sessionID: 's1',
      role: 'user',
      time: { created: 1 },
      agent: 'test',
      model: { providerID: 'kilo', modelID: 'claude-sonnet-4' },
    },
    parts,
  };
}

function makeCountingMessage(messageId: string, parts: Part[]) {
  let idReads = 0;
  let partReads = 0;
  const message = {
    get info() {
      idReads += 1;
      return {
        id: messageId,
        sessionID: 's1',
        role: 'assistant',
        time: { created: 1 },
        agent: 'test',
        model: { providerID: 'kilo', modelID: 'claude-sonnet-4' },
      };
    },
    get parts() {
      partReads += 1;
      return parts;
    },
  } as unknown as StoredMessage;
  return {
    message,
    idReads: () => idReads,
    partReads: () => partReads,
  };
}

function targetsFor(parts: readonly ToolPart[]): ToolRunTarget[] {
  return parts.map(part => ({ id: part.id, messageId: part.messageID }));
}

describe('resolveOpenToolRunParts', () => {
  it('preserves run order across messages regardless of transcript order', () => {
    const first = makeCompletedToolPart('t1', 'm1');
    const second = makeCompletedToolPart('t2', 'm2', 'read');
    const messages = [makeMessage('m2', [second]), makeMessage('m1', [first])];

    const resolved = resolveOpenToolRunParts(messages, targetsFor([first, second]));

    expect(resolved).toEqual([first, second]);
  });

  it('yields the new part object for a streaming target when messages is rebuilt', () => {
    const streaming = makeRunningToolPart('t1');
    const streamingResolved = resolveOpenToolRunParts(
      [makeMessage('msg-t1', [streaming])],
      targetsFor([streaming])
    );

    const completed = makeCompletedToolPart('t1');
    const rebuiltResolved = resolveOpenToolRunParts(
      [makeMessage('msg-t1', [completed])],
      targetsFor([completed])
    );

    expect(streamingResolved).toEqual([streaming]);
    expect(rebuiltResolved).toEqual([completed]);
    expect(rebuiltResolved[0]).not.toBe(streaming);
  });

  it('filters out non-tool parts', () => {
    const text = makeTextPart('x1');
    const resolved = resolveOpenToolRunParts(
      [makeMessage('msg-x1', [text])],
      [{ id: 'x1', messageId: 'msg-x1' }]
    );

    expect(resolved).toEqual([]);
  });

  it('omits vanished parts and vanished messages', () => {
    const live = makeCompletedToolPart('t1', 'm1');
    const messages = [makeMessage('m1', [live])];

    const resolved = resolveOpenToolRunParts(messages, [
      { id: 'missing-part', messageId: 'm1' },
      { id: 't1', messageId: 'm1' },
      { id: 't2', messageId: 'missing-message' },
    ]);

    expect(resolved).toEqual([live]);
  });

  it('reads parts only from target messages and stops before older messages', () => {
    const target = makeCompletedToolPart('t1', 'm2');
    const older = makeCountingMessage('m1', [makeCompletedToolPart('t0', 'm1')]);
    const targetMessage = makeCountingMessage('m2', [target]);
    const newer = makeCountingMessage('m3', [makeCompletedToolPart('t3', 'm3')]);
    const messages = [older.message, targetMessage.message, newer.message];

    const resolved = resolveOpenToolRunParts(messages, targetsFor([target]));

    expect(resolved).toEqual([target]);
    expect(older.partReads()).toBe(0);
    expect(newer.partReads()).toBe(0);
    expect(older.idReads()).toBe(0);
    expect(newer.idReads()).toBe(1);
    expect(targetMessage.partReads()).toBe(1);
  });

  it('stops scanning a matched message once its target part ids are found', () => {
    const target = makeCompletedToolPart('t1', 'm1');
    const trailingParts = Array.from({ length: 50 }, (_, index) =>
      makeCompletedToolPart(`other-${index}`, 'm1')
    );
    let indexReads = 0;
    const parts = new Proxy([target, ...trailingParts], {
      get(value, property, receiver) {
        if (typeof property === 'string' && /^\d+$/.test(property)) {
          indexReads += 1;
        }
        return Reflect.get(value, property, receiver);
      },
    });
    const message = {
      info: {
        id: 'm1',
        sessionID: 's1',
        role: 'assistant',
        time: { created: 1 },
        agent: 'test',
        model: { providerID: 'kilo', modelID: 'claude-sonnet-4' },
      },
      parts,
    } as unknown as StoredMessage;

    const resolved = resolveOpenToolRunParts([message], targetsFor([target]));

    expect(resolved).toEqual([target]);
    expect(indexReads).toBe(1);
  });
});
