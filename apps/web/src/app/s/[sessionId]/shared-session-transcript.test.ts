import React, { act } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createRoot } from 'react-dom/client';
import { readFileSync, statSync } from 'node:fs';
import { dirname, relative, resolve } from 'node:path';
import type { StoredMessage } from '@/components/cloud-agent-next/types';
import { installLinkedom } from '@/tests/setup/installLinkedom';
import { SharedSessionTranscript } from './shared-session-transcript';

Object.assign(globalThis, { React });

const mockDetailsModuleLoads = jest.fn();
const mockDetailsRenders = jest.fn();
jest.mock('./shared-transcript-details', () => {
  mockDetailsModuleLoads();
  return {
    __esModule: true,
    default: ({ parts }: { parts: unknown[] }) => {
      mockDetailsRenders(parts.length);
      return React.createElement('div', null, `Loaded details (${parts.length})`);
    },
  };
});

function makeUserMessage(): StoredMessage {
  return {
    info: {
      id: 'user_1',
      sessionID: 'ses_1',
      role: 'user',
      time: { created: 1 },
      agent: 'build',
      model: { providerID: 'openrouter', modelID: 'anthropic/claude-sonnet-4' },
    },
    parts: [
      {
        id: 'user_text',
        sessionID: 'ses_1',
        messageID: 'user_1',
        type: 'text',
        text: 'Please inspect this.',
      },
    ],
  };
}

function makeAssistantInfo(
  id: string,
  created: number
): Extract<StoredMessage['info'], { role: 'assistant' }> {
  return {
    id,
    sessionID: 'ses_1',
    role: 'assistant',
    time: { created, completed: created + 1 },
    parentID: 'user_1',
    modelID: 'test-model',
    providerID: 'test-provider',
    mode: 'code',
    agent: 'test-agent',
    path: { cwd: '/', root: '/' },
    cost: 0,
    tokens: {
      input: 0,
      output: 0,
      reasoning: 0,
      cache: { read: 0, write: 0 },
    },
  };
}

function makeAssistantMessage(): StoredMessage {
  return {
    info: makeAssistantInfo('assistant_1', 2),
    parts: [
      {
        id: 'reason_1',
        sessionID: 'ses_1',
        messageID: 'assistant_1',
        type: 'reasoning',
        text: 'I should read the file first.',
        time: { start: 1, end: 2001 },
      },
      {
        id: 'tool_1',
        sessionID: 'ses_1',
        messageID: 'assistant_1',
        type: 'tool',
        callID: 'call_1',
        tool: 'read',
        state: {
          status: 'completed',
          input: { filePath: 'src/app.ts' },
          output: 'file contents',
          title: 'read',
          metadata: {},
          time: { start: 10, end: 2010 },
        },
      },
      {
        id: 'text_1',
        sessionID: 'ses_1',
        messageID: 'assistant_1',
        type: 'text',
        text: 'The file looks fine.',
      },
    ],
  };
}

function makeBackgroundTaskMessage(
  state: 'completed' | 'error',
  synthetic = true,
  background = true
): StoredMessage {
  const action = state === 'completed' ? 'completed' : 'failed';
  const tag = state === 'completed' ? 'task_result' : 'task_error';
  return {
    info: { ...makeUserMessage().info, id: 'user_task_result' },
    parts: [
      {
        id: 'task_result',
        sessionID: 'ses_1',
        messageID: 'user_task_result',
        type: 'text',
        synthetic,
        metadata: { background },
        text: [
          `<task id="ses_child" state="${state}">`,
          `<summary>Background task ${action}: Inspect the file</summary>`,
          `<${tag}>`,
          'Detail from the subagent.',
          `</${tag}>`,
          '</task>',
        ].join('\n'),
      },
    ],
  };
}

describe('SharedSessionTranscript', () => {
  beforeEach(() => {
    mockDetailsModuleLoads.mockClear();
    mockDetailsRenders.mockClear();
  });
  it('shows chat and keeps agent work collapsed by default', () => {
    const html = renderToStaticMarkup(
      React.createElement(SharedSessionTranscript, {
        messages: [makeUserMessage(), makeAssistantMessage()],
      })
    );

    expect(html).toContain('data-message-id="user_1"');
    expect(html).toContain('The file looks fine.');
    expect(html).toContain('Worked for 4s');
    expect(html).toContain('1 tool call');
    expect(html).not.toContain('data-part="reason_1"');
    expect(html).not.toContain('data-part="tool_1"');
    expect(mockDetailsModuleLoads).not.toHaveBeenCalled();
    expect(mockDetailsRenders).not.toHaveBeenCalled();
  });

  it.each([
    ['completed', 'Subagent finished'],
    ['error', 'Subagent failed'],
  ] as const)('shows a Kilo v1 %s background task as a collapsed result', (state, title) => {
    const html = renderToStaticMarkup(
      React.createElement(SharedSessionTranscript, {
        messages: [makeUserMessage(), makeBackgroundTaskMessage(state), makeAssistantMessage()],
      })
    );

    expect(html).toContain('Please inspect this.');
    expect(html).toContain('The file looks fine.');
    expect(html).toContain('data-message-id="user_task_result"');
    expect(html).toContain('aria-expanded="false"');
    expect(html).toContain(title);
    expect(html).toContain('Inspect the file');
    expect(html).not.toContain('&lt;task');
    expect(html).not.toContain('Detail from the subagent.');
  });

  it.each([
    makeBackgroundTaskMessage('completed', false),
    makeBackgroundTaskMessage('completed', true, false),
  ])('keeps task-like text without both background markers as chat', message => {
    const html = renderToStaticMarkup(
      React.createElement(SharedSessionTranscript, { messages: [message] })
    );

    expect(html).not.toContain('Subagent finished');
    expect(html).toContain('Detail from the subagent.');
  });

  it('groups consecutive assistant messages and renders their shared chat', () => {
    const first = makeAssistantMessage();
    const second: StoredMessage = {
      info: { ...makeAssistantInfo('assistant_2', 4), parentID: 'user_1' },
      parts: [
        {
          id: 'text_2',
          sessionID: 'ses_1',
          messageID: 'assistant_2',
          type: 'text',
          text: 'Second answer body.',
        },
      ],
    };
    const html = renderToStaticMarkup(
      React.createElement(SharedSessionTranscript, {
        messages: [makeUserMessage(), first, second],
      })
    );

    expect(html).toContain('The file looks fine.');
    expect(html).toContain('Second answer body.');
    expect(html.match(/data-message-id="assistant_1"/g)).toHaveLength(1);
    expect(html.match(/data-message-id="assistant_2"/g)).toHaveLength(1);
    expect(html).toContain('Worked for 4s');
    expect(mockDetailsModuleLoads).not.toHaveBeenCalled();
    expect(mockDetailsRenders).not.toHaveBeenCalled();
  });

  it('renders attachment parts in user messages', () => {
    const message = makeUserMessage();
    message.parts.push(
      {
        id: 'attachment_image',
        sessionID: 'ses_1',
        messageID: 'user_1',
        type: 'file',
        mime: 'image/png',
        filename: 'screenshot.png',
        url: 'https://files.example.com/screenshot.png',
      },
      {
        id: 'attachment_file',
        sessionID: 'ses_1',
        messageID: 'user_1',
        type: 'file',
        mime: 'application/pdf',
        filename: 'report.pdf',
        url: 'https://files.example.com/report.pdf',
      }
    );
    const html = renderToStaticMarkup(
      React.createElement(SharedSessionTranscript, { messages: [message] })
    );

    expect(html).toContain('1 image attached');
    expect(html).toContain('report.pdf');
    expect(html).toContain('PDF');
  });

  it('renders a compaction boundary without mounting agent details', () => {
    const message = makeAssistantMessage();
    message.parts = [
      {
        id: 'compaction_part',
        sessionID: 'ses_1',
        messageID: 'assistant_1',
        type: 'compaction',
        auto: true,
      },
      {
        id: 'summary_part',
        sessionID: 'ses_1',
        messageID: 'assistant_1',
        type: 'text',
        text: 'Summary body',
        metadata: { compactionSummary: true },
      },
    ];
    const html = renderToStaticMarkup(
      React.createElement(SharedSessionTranscript, { messages: [message] })
    );

    expect(html).toContain('Context compacted (auto)');
    expect(html).toContain('Context summary');
    expect(mockDetailsModuleLoads).not.toHaveBeenCalled();
    expect(mockDetailsRenders).not.toHaveBeenCalled();
  });

  it('renders compaction details in part order with server-safe fallback content', () => {
    const message = makeAssistantMessage();
    message.parts = [
      {
        id: 'compaction_part',
        sessionID: 'ses_1',
        messageID: 'assistant_1',
        type: 'compaction',
        auto: true,
      },
      {
        id: 'tool_part',
        sessionID: 'ses_1',
        messageID: 'assistant_1',
        type: 'tool',
        callID: 'call_1',
        tool: 'cancel_wakeup',
        state: {
          status: 'completed',
          input: { id: 'wku_1' },
          output: 'Cancelled wakeup wku_1 (due 2026-09-30T22:05:43.781Z).',
          title: 'cancel_wakeup',
          metadata: {},
          time: { start: 1, end: 2 },
        },
      },
      {
        id: 'middle_text',
        sessionID: 'ses_1',
        messageID: 'assistant_1',
        type: 'text',
        text: 'Middle text.',
      },
      {
        id: 'reasoning_part',
        sessionID: 'ses_1',
        messageID: 'assistant_1',
        type: 'reasoning',
        text: 'Reasoning after text.',
        time: { start: 3, end: 4 },
      },
      {
        id: 'final_text',
        sessionID: 'ses_1',
        messageID: 'assistant_1',
        type: 'text',
        text: 'Final text.',
      },
    ];
    const html = renderToStaticMarkup(
      React.createElement(SharedSessionTranscript, { messages: [message] })
    );

    expect(html).not.toContain('Loading details');
    expect(html).toContain('Cancel wakeup');
    expect(html).not.toContain('List wakeups');
    expect(html).toContain('Reasoning after text.');
    const toolIndex = html.indexOf('Cancel wakeup');
    const middleIndex = html.indexOf('Middle text.');
    const reasoningIndex = html.indexOf('Reasoning after text.');
    const finalIndex = html.indexOf('Final text.');
    expect(toolIndex).toBeGreaterThan(-1);
    expect(middleIndex).toBeGreaterThan(toolIndex);
    expect(reasoningIndex).toBeGreaterThan(middleIndex);
    expect(finalIndex).toBeGreaterThan(reasoningIndex);
    expect(mockDetailsModuleLoads).not.toHaveBeenCalled();
  });

  it('isolates a failing user message from the rest of the transcript', async () => {
    const dom = installLinkedom({
      globals: {
        requestAnimationFrame: (callback: FrameRequestCallback) => {
          callback(0);
          return 0;
        },
        cancelAnimationFrame: () => undefined,
      },
    });
    const root = createRoot(dom.container);
    const consoleError = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const failingUser = makeUserMessage();
      failingUser.parts = [
        {
          id: 'failing_text',
          sessionID: 'ses_1',
          messageID: 'user_1',
          type: 'text',
          text: 'throw review',
        },
      ];
      await act(async () => {
        root.render(
          React.createElement(SharedSessionTranscript, {
            messages: [failingUser, makeAssistantMessage()],
          })
        );
      });

      expect(dom.container.textContent).toContain('Failed to render message');
      expect(dom.container.textContent).toContain('The file looks fine.');
    } finally {
      consoleError.mockRestore();
      await act(async () => root.unmount());
      dom.cleanup();
    }
  });

  it('loads agent-work details only when a group opens', async () => {
    const dom = installLinkedom({
      globals: {
        requestAnimationFrame: (callback: FrameRequestCallback) => {
          callback(0);
          return 0;
        },
        cancelAnimationFrame: () => undefined,
      },
    });
    const root = createRoot(dom.container);
    try {
      await act(async () => {
        root.render(
          React.createElement(SharedSessionTranscript, {
            messages: [makeUserMessage(), makeAssistantMessage()],
          })
        );
      });

      expect(mockDetailsModuleLoads).not.toHaveBeenCalled();
      expect(mockDetailsRenders).not.toHaveBeenCalled();
      const trigger = dom.container.querySelector('button[aria-expanded="false"]');
      expect(trigger).not.toBeNull();

      await act(async () => {
        (trigger as HTMLButtonElement).click();
        await Promise.resolve();
      });
      for (let attempt = 0; attempt < 10 && mockDetailsRenders.mock.calls.length === 0; attempt++) {
        await act(async () => {
          await new Promise(resolve => setTimeout(resolve, 0));
        });
      }

      expect(mockDetailsModuleLoads).toHaveBeenCalledTimes(1);
      expect(mockDetailsRenders).toHaveBeenCalledTimes(1);
      expect(dom.container.textContent).toContain('Loaded details');
    } finally {
      await act(async () => root.unmount());
      dom.cleanup();
    }
  });

  it('keeps interactive runtime and tool-detail modules out of the initial static graph', () => {
    const srcRoot = resolve(__dirname, '../../..');
    const entry = resolve(__dirname, 'shared-session-transcript.tsx');
    const visited = new Set<string>();
    const queue = [entry];
    const staticImportPattern =
      /(?:^|\n)[ \t]*(import\s+(?!\()(?:[^'"]*?)\bfrom|import\s*|export\s+(?:\*(?:\s+as\s+\w+)?|\{[\s\S]*?\})\s*from)\s*(['"])([^'"]+)\2/g;

    while (queue.length > 0) {
      const file = queue.pop()!;
      if (visited.has(file)) continue;
      visited.add(file);
      const source = readFileSync(file, 'utf8');
      for (const match of source.matchAll(staticImportPattern)) {
        const statement = match[0].trim();
        if (/^import\s+type\b/.test(statement) || /^export\s+type\b/.test(statement)) continue;
        if (/^import\s+[^'"]*\bimport\s*\(/.test(statement)) continue;
        const specifier = match[3];
        let base: string | undefined;
        if (specifier.startsWith('.')) base = resolve(dirname(file), specifier);
        else if (specifier.startsWith('@/')) base = resolve(srcRoot, specifier.slice(2));
        else continue;
        const candidates = [
          base,
          `${base}.ts`,
          `${base}.tsx`,
          resolve(base, 'index.ts'),
          resolve(base, 'index.tsx'),
        ];
        const resolved = candidates.find(candidate => {
          try {
            return statSync(candidate).isFile();
          } catch {
            return false;
          }
        });
        if (resolved) queue.push(resolved);
      }
    }

    const paths = [...visited].map(file => relative(srcRoot, file).replaceAll('\\', '/'));
    expect(paths).toContain('app/s/[sessionId]/shared-session-transcript.tsx');
    expect(paths).not.toContain('components/cloud-agent-next/assistant-ui/CloudThread.tsx');
    expect(paths).not.toContain('components/cloud-agent-next/assistant-ui/CloudMessage.tsx');
    expect(paths).not.toContain('components/cloud-agent-next/assistant-ui/CloudMessageParts.tsx');
    expect(paths).not.toContain('components/cloud-agent-next/assistant-ui/CloudToolRenderer.tsx');
    expect(paths).not.toContain('components/cloud-agent-next/part-content.tsx');
    expect(paths).not.toContain('app/s/[sessionId]/shared-transcript-details.tsx');
  });

  it('renders an empty-state when there are no messages', () => {
    const html = renderToStaticMarkup(
      React.createElement(SharedSessionTranscript, { messages: [] })
    );
    expect(html).toContain('This session has no messages yet.');
  });

  it('renders a load-failure message when the snapshot is unavailable', () => {
    const html = renderToStaticMarkup(
      React.createElement(SharedSessionTranscript, { messages: [], unavailable: true })
    );
    expect(html).toContain('Couldn&#x27;t load this transcript. Refresh the page to try again.');
    expect(html).not.toContain('This session has no messages yet.');
  });
});

jest.mock('@/components/cloud-agent-next/worktree-review', () => ({
  parseWorktreeReviewMessage: (text: string) =>
    text === 'throw review' ? { marker: 'throw' } : null,
}));
jest.mock('@/components/cloud-agent-next/WorktreeReviewMessageCard', () => ({
  WorktreeReviewMessageCard: ({ review }: { review: { marker?: string } }) => {
    if (review.marker === 'throw') throw new Error('Card render failed');
    return null;
  },
}));
jest.mock('react-markdown', () => ({
  __esModule: true,
  default: ({ children }: { children: React.ReactNode }) =>
    React.createElement('p', null, children),
}));
jest.mock('remark-gfm', () => ({ __esModule: true, default: () => undefined }));
