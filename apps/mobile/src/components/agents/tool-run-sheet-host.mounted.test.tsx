import { type Part, type StoredMessage, type ToolPart } from '@kilocode/cloud-agent-sdk';
import { TestRenderer } from '@/test/renderer';
import { describe, expect, it, vi } from 'vitest';

import { useOpenToolRun } from './open-tool-run-context';
import { ToolRunSheetHost } from './tool-run-sheet-host';

// The host mounts the run sheet, whose react-native imports cannot load in this
// DOM-free node project. The host's own resolution logic never touches it.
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

/** A tool call still streaming: the open sheet must track this part as it resolves. */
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

// Target lookup reads `message.parts` only on messages that own an opened
// target, so a getter counts those reads per message.
function makeCountingMessage(messageId: string, parts: Part[]) {
  let reads = 0;
  const message = {
    info: {
      id: messageId,
      sessionID: 's1',
      role: 'assistant',
      time: { created: 1 },
      agent: 'test',
      model: { providerID: 'kilo', modelID: 'claude-sonnet-4' },
    },
    get parts() {
      reads += 1;
      return parts;
    },
  } as unknown as StoredMessage;
  return { message, partReads: () => reads };
}

type Opener = { current: ((parts: readonly ToolPart[]) => void) | null };

function hostElement(opener: Opener, messages: readonly StoredMessage[]) {
  function OpenerComponent() {
    opener.current = useOpenToolRun();
    return null;
  }
  return (
    <ToolRunSheetHost messages={messages}>
      <OpenerComponent />
    </ToolRunSheetHost>
  );
}

function mountHost(opener: Opener, messages: readonly StoredMessage[]) {
  const ref: { current: TestRenderer.ReactTestRenderer | undefined } = { current: undefined };
  TestRenderer.act(() => {
    ref.current = TestRenderer.create(hostElement(opener, messages));
  });
  if (!ref.current) {
    throw new Error('host did not mount');
  }
  return ref.current;
}

describe('ToolRunSheetHost part resolution', () => {
  it('does not read parts while the run sheet is closed', () => {
    const opener: Opener = { current: null };
    const first = makeCountingMessage('msg-t1', [makeRunningToolPart('t1')]);
    const renderer = mountHost(opener, [first.message]);

    expect(first.partReads()).toBe(0);
    expect(renderer.root.findByType('ToolRunSheet').props).toMatchObject({
      visible: false,
      parts: [],
    });

    // A streaming publish hands the host a rebuilt messages array; a closed host
    // must not pay for part work no open sheet will read.
    const second = makeCountingMessage('msg-t1', [makeRunningToolPart('t1')]);
    TestRenderer.act(() => {
      renderer.update(hostElement(opener, [second.message]));
    });
    expect(second.partReads()).toBe(0);

    renderer.unmount();
  });

  it('reads only target messages while open and tracks a streamed rebuild', () => {
    const opener: Opener = { current: null };
    const running = makeRunningToolPart('t1', 'm2');
    const older = makeCountingMessage('m1', [makeCompletedToolPart('t0', 'm1')]);
    const target = makeCountingMessage('m2', [running]);
    const newer = makeCountingMessage('m3', [makeCompletedToolPart('t3', 'm3')]);
    const renderer = mountHost(opener, [older.message, target.message, newer.message]);

    const firstOpener = opener.current;
    TestRenderer.act(() => {
      opener.current?.([running]);
    });

    expect(renderer.root.findByType('ToolRunSheet').props).toMatchObject({
      visible: true,
      parts: [running],
    });
    expect(target.partReads()).toBe(1);
    expect(older.partReads()).toBe(0);
    expect(newer.partReads()).toBe(0);

    // The next publish resolves the completed part from only its own message.
    const resolved = makeCompletedToolPart('t1', 'm2');
    const olderRebuild = makeCountingMessage('m1', [makeCompletedToolPart('t0', 'm1')]);
    const targetRebuild = makeCountingMessage('m2', [resolved]);
    const newerRebuild = makeCountingMessage('m3', [makeCompletedToolPart('t3', 'm3')]);
    TestRenderer.act(() => {
      renderer.update(
        hostElement(opener, [olderRebuild.message, targetRebuild.message, newerRebuild.message])
      );
    });
    expect(renderer.root.findByType('ToolRunSheet').props).toMatchObject({
      visible: true,
      parts: [resolved],
    });
    expect(opener.current).toBe(firstOpener);
    expect(targetRebuild.partReads()).toBe(1);
    expect(olderRebuild.partReads()).toBe(0);
    expect(newerRebuild.partReads()).toBe(0);

    renderer.unmount();
  });

  it('preserves run order for a run spanning several messages', () => {
    const opener: Opener = { current: null };
    const first = makeCompletedToolPart('t1', 'm1');
    const second = makeCompletedToolPart('t2', 'm2', 'read');
    const messages = [makeCountingMessage('m2', [second]), makeCountingMessage('m1', [first])];
    const renderer = mountHost(
      opener,
      messages.map(item => item.message)
    );

    TestRenderer.act(() => {
      opener.current?.([first, second]);
    });

    expect(renderer.root.findByType('ToolRunSheet').props).toMatchObject({
      visible: true,
      parts: [first, second],
    });
    expect(messages[0]?.partReads()).toBe(1);
    expect(messages[1]?.partReads()).toBe(1);

    renderer.unmount();
  });
});
