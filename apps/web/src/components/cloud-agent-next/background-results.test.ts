import { readKilo2Messages } from '@kilocode/cloud-agent-sdk/kilo2-source-messages';
import { groupAssistantParts } from './shared-transcript-presentation';
import { getVisibleAssistantParts } from './message-presentation';
import type { ToolPart } from './types';

const session = {
  id: 'ses_root',
  location: { directory: '/workspace/app' },
  time: { created: 1, updated: 2 },
};

function instructionNotice() {
  return {
    id: 'msg_notice',
    type: 'synthetic',
    description: 'Loaded services/AGENTS.md',
    time: { created: 6 },
    text: 'Instructions from: /workspace/app/services/AGENTS.md',
    metadata: { instruction: { paths: ['/workspace/app/services/AGENTS.md'] } },
  };
}

test('background result rows remain visible when tools are collapsed', () => {
  const messages = readKilo2Messages(session, [
    {
      id: 'msg_result',
      type: 'synthetic',
      description: 'Run tests',
      time: { created: 3 },
      text: '<shell id="sh_test" state="completed" command="pnpm test">\nTests failed\n</shell>',
      metadata: { source: 'shell', shellID: 'sh_test', state: 'completed', exit: 7 },
    },
  ]);
  const parts = getVisibleAssistantParts(messages[0]?.parts ?? []);
  expect(parts).toHaveLength(1);
  expect(groupAssistantParts(parts, 'live')).toEqual([{ type: 'chat', parts }]);
});

test('agent notices stay inside the collapsed work group', () => {
  const messages = readKilo2Messages(session, [instructionNotice()]);
  const parts = getVisibleAssistantParts(messages[0]?.parts ?? []);
  expect(parts).toHaveLength(1);
  expect(groupAssistantParts(parts, 'live')).toEqual([
    { type: 'agent-work', parts, summary: 'Agent work' },
  ]);
});

test('shared-mode grouping reads a background result once for its work summary', () => {
  let metadataReads = 0;
  const backgroundResult = {
    kind: 'notice' as const,
    state: 'completed',
    outcome: 'unknown' as const,
    description: 'Loaded services/AGENTS.md',
    output: 'ok',
  };
  const state = {
    status: 'completed' as const,
    input: {},
    output: 'ok',
    title: 'Agent notice',
    metadata: { backgroundResult },
    time: { start: 1, end: 2 },
  };
  Object.defineProperty(state, 'metadata', {
    enumerable: true,
    get() {
      metadataReads++;
      return { backgroundResult };
    },
  });
  const notice: ToolPart = {
    id: 'msg_notice',
    sessionID: 'ses_root',
    messageID: 'msg_notice',
    type: 'tool',
    callID: 'call_notice',
    tool: 'agent_notice',
    state,
  };

  const segments = groupAssistantParts([notice], 'shared');
  expect(metadataReads).toBe(1);
  expect(segments).toHaveLength(1);
  expect(segments[0]).toMatchObject({ type: 'agent-work', summary: 'Worked for 1s' });
  expect(segments[0]?.parts).toHaveLength(1);
  expect(segments[0]?.parts[0]).toBe(notice);
});

test('a notice after tool work joins the same group without counting as a tool call', () => {
  const messages = readKilo2Messages(session, [
    {
      id: 'msg_work',
      type: 'assistant',
      time: { created: 2, completed: 5 },
      content: [
        {
          type: 'tool',
          id: 'call_1',
          name: 'shell',
          time: { created: 2, ran: 1000, completed: 4000 },
          state: {
            status: 'completed',
            input: { command: 'pnpm test' },
            content: [{ type: 'text', text: 'Tests passed' }],
          },
        },
      ],
    },
    instructionNotice(),
  ]);
  const parts = getVisibleAssistantParts(messages.flatMap(message => message.parts));
  expect(parts).toHaveLength(2);
  expect(groupAssistantParts(parts, 'live')).toEqual([
    { type: 'agent-work', parts, summary: 'Worked for 3s · 1 tool call' },
  ]);
});
