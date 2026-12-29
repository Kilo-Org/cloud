import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { AssistantMessage } from '@/types/opencode';
import type { Part, TextPart } from '../types';
import { CloudMessagePresentationContext } from './cloud-presentation-context';
import { CloudMessageParts } from './CloudMessageParts';
import type { CloudMessagePresentation } from './presentation-types';

const mockCapturedGroups: Array<{
  summary: string;
  working?: boolean;
  activity?: string;
  scrollAnchorIds?: readonly string[];
}> = [];

jest.mock('../chat-part-content', () => ({
  TextPartRenderer: () => null,
  FilePartRenderer: () => null,
}));
jest.mock('../part-content', () => ({
  ReasoningPartRenderer: () => null,
  SubtaskPartRenderer: () => null,
  UnknownPartRenderer: () => null,
}));
jest.mock('../MessageErrorBoundary', () => ({
  MessageErrorBoundary: ({ children }: { children?: React.ReactNode }) => children,
}));
jest.mock('./CloudToolRenderer', () => ({
  CloudToolRenderer: () => null,
}));
jest.mock('../message-presentation', () => ({
  getVisibleAssistantParts: () => {
    throw new Error('collapsed rendering must use projected part indices');
  },
}));
jest.mock('../shared-transcript-presentation', () => ({
  summarizeAgentWork: () => {
    throw new Error('collapsed rendering must use projected summaries');
  },
}));
jest.mock('@assistant-ui/react', () => ({
  MessagePrimitive: {
    Parts: () => null,
    PartByIndex: ({ index }: { index: number }) =>
      React.createElement('span', { 'data-part-index': index }),
  },
}));
jest.mock('./AgentWorkGroup', () => ({
  AgentWorkGroup: (props: {
    summary: string;
    working?: boolean;
    activity?: string;
    scrollAnchorIds?: readonly string[];
    children?: React.ReactNode;
  }) => {
    mockCapturedGroups.push({
      summary: props.summary,
      working: props.working,
      activity: props.activity,
      scrollAnchorIds: props.scrollAnchorIds,
    });
    return React.createElement('section', null, props.children);
  },
}));

function textPart(id: string): TextPart {
  return { type: 'text', id, sessionID: 'ses-fixture', messageID: 'assistant-1', text: id };
}

function presentationFor(parts: Part[]): CloudMessagePresentation {
  const info: AssistantMessage = {
    id: 'assistant-1',
    role: 'assistant',
    sessionID: 'ses-fixture',
    parentID: 'user-1',
    time: { created: 1, completed: 2 },
    modelID: 'fixture',
    providerID: 'fixture',
    mode: 'code',
    agent: 'code',
    path: { cwd: '/', root: '/' },
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
  };
  return {
    id: info.id,
    messageIds: [info.id],
    sources: [{ info, parts }],
    parts: parts.map(part => ({ id: part.id, messageId: info.id, source: part })),
    visibleParts: parts,
    segments: [
      {
        type: 'chat',
        id: 'chat-segment',
        parts: [parts[2]!],
        partIndices: [1],
      },
      {
        type: 'agent-work',
        id: 'work-segment',
        parts: [parts[1]!, parts[4]!],
        partIndices: [0, 3],
        scrollAnchorIds: ['part-1', 'part-4'],
        summary: 'Working · 2 tool calls',
        working: true,
        activity: 'bash: ls -la',
      },
    ],
    displayTimestamp: 2,
    isStreaming: true,
    isSending: false,
    preparations: [],
    commits: [],
  };
}

describe('CloudMessageParts collapsed presentation', () => {
  beforeEach(() => {
    mockCapturedGroups.length = 0;
  });

  it('renders projected part indices and agent-work metadata without recomputing them', () => {
    const parts = ['part-0', 'part-1', 'part-2', 'part-3', 'part-4'].map(textPart);
    const presentation = presentationFor(parts);
    const html = renderToStaticMarkup(
      React.createElement(
        CloudMessagePresentationContext.Provider,
        { value: presentation },
        React.createElement(CloudMessageParts, { collapseTools: true })
      )
    );

    expect(html.match(/data-part-index="(\d+)"/g)).toEqual([
      'data-part-index="1"',
      'data-part-index="0"',
      'data-part-index="3"',
    ]);
    expect(mockCapturedGroups).toEqual([
      {
        summary: 'Working · 2 tool calls',
        working: true,
        activity: 'bash: ls -la',
        scrollAnchorIds: ['part-1', 'part-4'],
      },
    ]);
  });
});
