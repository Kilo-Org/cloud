// @vitest-environment jsdom
/* eslint-disable import/first, vitest/prefer-import-in-mock -- hoisted module counter must be defined before the mock factory */

import type { AssistantMessage, StoredMessage } from '@kilocode/cloud-agent-sdk';
import { render } from '@testing-library/react';
import { createElement } from 'react';
import type { JSX } from 'react';
import { describe, expect, it, vi } from 'vitest';

const conversationList = vi.hoisted(() => ({ renders: 0 }));

vi.mock('./conversation-list', () => ({
  ConversationList: (): JSX.Element | null => {
    conversationList.renders += 1;
    return null;
  },
}));

import { AgentsMessageList } from './agents-message-list';

const assistantInfo = (id: string): AssistantMessage => ({
  agent: '',
  cost: 0,
  id,
  mode: 'code',
  modelID: 'test',
  parentID: 'msg-parent',
  path: { cwd: '/', root: '/' },
  providerID: 'kilo',
  role: 'assistant',
  sessionID: 'ses-1',
  time: { completed: 3000, created: 2000 },
  tokens: { cache: { read: 0, write: 0 }, input: 0, output: 0, reasoning: 0 },
});

const makeMessages = (): StoredMessage[] => [
  {
    info: assistantInfo('msg-1'),
    parts: [
      {
        id: 'part-1',
        messageID: 'msg-1',
        sessionID: 'ses-1',
        text: 'Hello',
        type: 'text',
      },
    ],
  },
];

const Parent = ({
  isStreaming,
  messages,
  tick,
}: {
  isStreaming?: boolean;
  messages: StoredMessage[];
  tick: number;
}): JSX.Element =>
  createElement(
    'div',
    { 'data-tick': tick },
    createElement(
      AgentsMessageList,
      isStreaming === undefined ? { messages } : { isStreaming, messages }
    )
  );

describe('agents message list memoization', () => {
  it('skips re-rendering ConversationList when parent re-renders with identical props', () => {
    conversationList.renders = 0;
    const messages = makeMessages();
    const { container, rerender } = render(createElement(Parent, { messages, tick: 0 }));
    expect(conversationList.renders).toBe(1);

    rerender(createElement(Parent, { messages, tick: 1 }));
    expect(conversationList.renders).toBe(1);
    expect(container.querySelector('[data-tick="1"]')).not.toBeNull();
  });

  it('re-renders when the messages array reference changes', () => {
    conversationList.renders = 0;
    const messages = makeMessages();
    const { rerender } = render(createElement(Parent, { messages, tick: 0 }));
    expect(conversationList.renders).toBe(1);

    rerender(createElement(Parent, { messages: makeMessages(), tick: 1 }));
    expect(conversationList.renders).toBe(2);
  });

  it('re-renders when isStreaming changes and toggles the working indicator', () => {
    conversationList.renders = 0;
    const messages = makeMessages();
    const { container, rerender } = render(
      createElement(Parent, { isStreaming: false, messages, tick: 0 })
    );
    expect(container.textContent).not.toContain('Working…');

    rerender(createElement(Parent, { isStreaming: true, messages, tick: 1 }));
    expect(container.textContent).toContain('Working…');
    expect(conversationList.renders).toBe(2);
  });

  it('switches between the empty state and working indicator for empty messages', () => {
    conversationList.renders = 0;
    const messages: StoredMessage[] = [];
    const { container, rerender } = render(
      createElement(Parent, { isStreaming: false, messages, tick: 0 })
    );
    expect(container.textContent).toContain('No messages yet');
    expect(conversationList.renders).toBe(0);

    rerender(createElement(Parent, { isStreaming: true, messages, tick: 1 }));
    expect(container.textContent).toContain('Working…');
    expect(container.textContent).not.toContain('No messages yet');
  });
});
