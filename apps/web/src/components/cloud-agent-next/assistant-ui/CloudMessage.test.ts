import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { AssistantMessage } from '@/types/opencode';
import type { Part, TextPart } from '../types';
import {
  CloudMessagePresentationContext,
  CloudPresentationContext,
  type CloudPresentationActions,
} from './cloud-presentation-context';
import type { CloudMessagePresentation } from './presentation-types';

let mockCapturedGetText: (() => string) | undefined;

jest.mock('@assistant-ui/react', () => ({
  MessagePrimitive: {
    Root: ({ children, ...props }: React.ComponentProps<'div'>) =>
      React.createElement('div', props, children),
  },
}));
jest.mock('@/components/shared/TimeAgo', () => ({
  TimeAgo: () => React.createElement('time', null, 'Message timestamp'),
}));
jest.mock('@/components/shared/CopyMessageButton', () => ({
  CopyMessageButton: ({ getText }: { getText: () => string }) => {
    mockCapturedGetText = getText;
    return React.createElement('button', { type: 'button' }, 'Copy message');
  },
}));
jest.mock('./CloudMessageParts', () => ({
  CloudMessageParts: () => null,
  CloudMessagePartByIndex: () => null,
}));
jest.mock('../worktree-review', () => ({
  parseWorktreeReviewMessage: () => null,
}));
jest.mock('../WorktreeReviewMessageCard', () => ({
  WorktreeReviewMessageCard: () => null,
}));
jest.mock('../RuntimeContinuationCard', () => ({
  RuntimeContinuationCard: () => null,
}));
jest.mock('../ChildSessionCallbackCard', () => ({
  ChildSessionCallbackCard: () => null,
}));
jest.mock('../PreparationRow', () => ({
  PreparationRow: () => null,
}));
jest.mock('../CommitCard', () => ({
  CommitCard: () => null,
}));
jest.mock('../CompactionSummary', () => ({
  CompactionSummary: () => null,
}));

import { CloudMessage } from './CloudMessage';

function assistantMessage(id: string, parts: Part[]): CloudMessagePresentation['sources'][number] {
  const info: AssistantMessage = {
    id,
    sessionID: 'ses-1',
    role: 'assistant',
    time: { created: 1, completed: 2 },
    parentID: 'user-1',
    modelID: 'test-model',
    providerID: 'test-provider',
    mode: 'code',
    agent: 'test-agent',
    path: { cwd: '/', root: '/' },
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
  };
  return { info, parts };
}

function countingTextPart(id: string, value: string, onAccess: () => void): TextPart {
  return {
    id,
    sessionID: 'ses-1',
    messageID: 'assistant-1',
    type: 'text',
    get text() {
      onAccess();
      return value;
    },
  };
}

function presentationFor(
  source: CloudMessagePresentation['sources'][number]
): CloudMessagePresentation {
  return {
    id: source.info.id,
    messageIds: [source.info.id],
    sources: [source],
    parts: source.parts.map(part => ({
      id: part.id,
      messageId: source.info.id,
      source: part,
    })),
    visibleParts: source.parts,
    segments: [],
    displayTimestamp: 2,
    isStreaming: false,
    isSending: false,
    preparations: [],
    commits: [],
  };
}

const actions: CloudPresentationActions = {
  depth: 0,
  presentationMode: 'live',
  renderChildTranscript: () => null,
};

describe('CloudMessage assistant copy text', () => {
  beforeEach(() => {
    mockCapturedGetText = undefined;
  });

  it('defers joining assistant text until the copy getter is invoked', () => {
    let accesses = 0;
    const parts = [
      countingTextPart('part-1', '  First answer', () => {
        accesses++;
      }),
      countingTextPart('part-2', 'Second answer  ', () => {
        accesses++;
      }),
    ];
    const message = assistantMessage('assistant-1', parts);
    const presentation = presentationFor(message);

    renderToStaticMarkup(
      React.createElement(
        CloudPresentationContext.Provider,
        { value: actions },
        React.createElement(
          CloudMessagePresentationContext.Provider,
          { value: presentation },
          React.createElement(CloudMessage, {})
        )
      )
    );

    expect(mockCapturedGetText).toBeDefined();
    // Render reuses projected visibleParts and does not reread assistant text for visibility.
    expect(accesses).toBe(0);

    const copied = mockCapturedGetText!();
    expect(copied).toBe('First answer\n\nSecond answer');
    // Invoking the getter performs fresh text accesses rather than returning a precomputed string.
    expect(accesses).toBe(parts.length);
  });

  it('renders only the projected grouped error instead of reading the first source', () => {
    const first = assistantMessage('assistant-1', []);
    const last = assistantMessage('assistant-2', []);
    const groupedError: NonNullable<CloudMessagePresentation['error']> = {
      name: 'UnknownError',
      data: { message: 'Grouped failure' },
    };
    Object.assign(last.info, { error: groupedError });
    const failed = {
      ...presentationFor(first),
      messageIds: [first.info.id, last.info.id],
      sources: [first, last],
      error: groupedError,
    };
    const failedHtml = renderToStaticMarkup(
      React.createElement(
        CloudPresentationContext.Provider,
        { value: actions },
        React.createElement(
          CloudMessagePresentationContext.Provider,
          { value: failed },
          React.createElement(CloudMessage, {})
        )
      )
    );
    expect(failedHtml).toContain('Grouped failure');
    expect(failedHtml).toContain('Failed');

    const staleFirst = assistantMessage('assistant-3', []);
    Object.assign(staleFirst.info, {
      error: {
        name: 'UnknownError',
        data: { message: 'Stale first error' },
      } satisfies NonNullable<CloudMessagePresentation['error']>,
    });
    const cleanLast = assistantMessage('assistant-4', []);
    const clean = {
      ...presentationFor(cleanLast),
      messageIds: [staleFirst.info.id, cleanLast.info.id],
      sources: [staleFirst, cleanLast],
    };
    const cleanHtml = renderToStaticMarkup(
      React.createElement(
        CloudPresentationContext.Provider,
        { value: actions },
        React.createElement(
          CloudMessagePresentationContext.Provider,
          { value: clean },
          React.createElement(CloudMessage, {})
        )
      )
    );
    expect(cleanHtml).not.toContain('Stale first error');
    expect(cleanHtml).not.toContain('Failed');
  });
});
