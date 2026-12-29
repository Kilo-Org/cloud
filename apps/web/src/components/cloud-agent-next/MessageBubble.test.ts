import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { AssistantMessage } from '@/types/opencode';
import type { StoredMessage } from './types';
import { WORKTREE_REVIEW_PROMPT_INTRO, type WorktreeReviewComment } from './worktree-review';
import {
  CHILD_SESSION_CALLBACK_DATA_NOTICE,
  CHILD_SESSION_CALLBACK_INTRO,
  formatChildSessionCallbackPrompt,
} from '@kilocode/worker-utils/cloud-agent-child-callback';

jest.mock('@/components/shared/TimeAgo', () => ({ TimeAgo: () => null }));
jest.mock('@/components/shared/CopyMessageButton', () => ({ CopyMessageButton: () => null }));
jest.mock('../../../node_modules/@pierre/diffs/dist/utils/iterateOverDiff.js', () => ({
  iterateOverDiff: () => [],
}));

import { MessageBubble } from './assistant-ui/test-renderers';
import { CloudChatRuntimeProvider } from './assistant-ui/CloudChatRuntimeProvider';
import { CloudReadOnlyThread, CloudThread } from './assistant-ui/CloudThread';
import { SharedSessionTranscript } from '@/app/s/[sessionId]/shared-session-transcript';
import { useCloudPresentationActions } from './assistant-ui/cloud-presentation-context';
import { readKilo2Messages } from '@kilocode/cloud-agent-sdk/kilo2-source-messages';
import { RUNTIME_CONTINUATION_PROMPTS } from './runtime-continuation';

Object.assign(globalThis, { React });

const reviewComment: WorktreeReviewComment = {
  id: 'comment-1',
  anchor: {
    capture: {
      userId: 'user-1',
      organizationId: undefined,
      workspaceScope: 'workspace-1',
      sourceCloudAgentSessionId: 'source-session',
      revision: 3,
      capturedAt: '2026-09-09T09:00:00.000Z',
      comparison: {
        baseRef: 'main',
        mergeBase: 'a'.repeat(40),
        head: 'b'.repeat(40),
      },
    },
    path: 'src/example.ts',
    range: { side: 'additions', startLine: 4, endLine: 4 },
    quote: {
      source: 'saved-patch',
      lines: [{ lineNumber: 4, kind: 'addition', text: 'const value = 1;\n' }],
    },
  },
  text: 'Use the shared value helper.',
};

function reviewMessage(overall?: string): string {
  return `${WORKTREE_REVIEW_PROMPT_INTRO}\n\n${JSON.stringify({
    version: 1,
    overall: overall?.trim() || undefined,
    comments: [{ ...reviewComment, contextStatus: 'current-saved-capture' }],
  })}`;
}

function userMessage(text: string, synthetic?: true): StoredMessage {
  return {
    info: {
      id: 'msg-review',
      sessionID: 'ses-1',
      role: 'user',
      time: { created: 1 },
      agent: 'build',
      model: { providerID: 'openrouter', modelID: 'anthropic/claude-sonnet-4' },
      synthetic,
    },
    parts: [
      {
        id: 'part-review',
        sessionID: 'ses-1',
        messageID: 'msg-review',
        type: 'text',
        text,
        synthetic,
      },
    ],
  };
}

describe('MessageBubble', () => {
  it.each([
    ['pending', 'Compacting context…', undefined, true],
    ['running', 'Compacting context…', undefined, true],
    ['pending', 'Context compaction interrupted', undefined, false],
    ['running', 'Context compaction interrupted', undefined, false],
    ['completed', 'Context compacted', undefined, false],
    ['failed', 'Context compaction failed', { type: 'model', message: 'Model unavailable' }, false],
    ['failed', 'Context compaction failed', undefined, false],
    [
      'failed',
      'Context compaction interrupted',
      { type: 'aborted', message: 'Raw abort text' },
      false,
    ],
  ])(
    'renders a %s V2 compaction as %s with error %j (live: %s)',
    (status, label, error, isStreaming) => {
      const messages = readKilo2Messages(
        {
          id: 'ses-1',
          location: { directory: '/workspace' },
          time: { created: 1, updated: 5 },
        },
        [
          { id: 'msg_user', type: 'user', text: 'Hello', time: { created: 1 } },
          {
            id: 'msg_before',
            type: 'assistant',
            content: [{ type: 'text', text: 'Before compaction' }],
            time: { created: 2, completed: 3 },
          },
          {
            id: 'msg_compaction',
            type: 'compaction',
            status,
            reason: 'manual',
            summary: 'Internal context summary',
            content: [
              { type: 'reasoning', text: '' },
              { type: 'text', text: 'Compaction detail' },
            ],
            time: { created: 4 },
            ...(error ? { error } : {}),
          },
          ...(status === 'completed'
            ? [
                {
                  id: 'msg_after',
                  type: 'assistant',
                  content: [{ type: 'text', text: 'After compaction' }],
                  time: { created: 5, completed: 6 },
                },
              ]
            : []),
        ]
      );
      const render = () =>
        renderToStaticMarkup(
          React.createElement(CloudChatRuntimeProvider, {
            projection: { messages, isStreaming },
            state: {
              isLoading: false,
              isRunning: isStreaming,
              isReadOnly: false,
              isSendDisabled: false,
              canInterrupt: false,
            },
            onNew: async () => {},
            children: React.createElement(CloudThread),
          })
        );
      const html = render();
      expect(html).toContain(label);
      expect(html).toContain('Before compaction');
      expect(html).toContain('Compaction detail');
      if (status === 'completed') {
        expect(html).not.toContain('Internal context summary');
        expect(html).toContain('Context summary');
        expect(html).toContain('Compaction replaces older model context with a summary.');
        expect(html).toContain('aria-expanded="false"');
      } else {
        expect(html).not.toContain('Internal context summary');
        expect(html).not.toContain('No summary is available');
      }
      expect(html.split(label)).toHaveLength(2);
      expect(html).not.toContain('Raw abort text');
      expect(html.match(/data-message-id="msg_compaction"/g)).toHaveLength(1);
      if (status === 'completed') {
        expect(html).toContain('After compaction');
        expect(html.indexOf('Before compaction')).toBeLessThan(html.indexOf(label));
        expect(html.indexOf(label)).toBeLessThan(html.indexOf('After compaction'));
      }
      if (status === 'failed') {
        if (error?.type === 'model') expect(html).toContain('Model unavailable');
        if (error?.type === 'aborted') expect(html).not.toContain('Context compaction failed');
        expect(html).not.toContain('Context compacted');
      }
      expect(render()).toBe(html);
      const sharedHtml = renderToStaticMarkup(
        React.createElement(SharedSessionTranscript, { messages })
      );
      const historicalLabel = isStreaming ? 'Context compaction interrupted' : label;
      expect(sharedHtml).toContain(historicalLabel);
      expect(sharedHtml.split(historicalLabel)).toHaveLength(2);
      expect(sharedHtml).toContain('Compaction detail');
      expect(sharedHtml).not.toContain('Compacting context…');
      expect(sharedHtml).not.toContain('Raw abort text');
      expect(sharedHtml).not.toContain('Internal context summary');
      expect(sharedHtml.match(/data-message-id="msg_compaction"/g)).toHaveLength(1);
      const childHtml = renderToStaticMarkup(
        React.createElement(CloudReadOnlyThread, { messages, child: true, isStreaming })
      );
      expect(childHtml).toContain(label);
      expect(childHtml.split(label)).toHaveLength(2);
      expect(childHtml).toContain('Compaction detail');
      expect(childHtml).not.toContain('Unknown part type');
      expect(childHtml).not.toContain('Internal context summary');
      expect(childHtml).not.toContain('Raw abort text');
      if (error?.type === 'model') expect(childHtml).toContain('Model unavailable');
      function NestedTranscript() {
        return useCloudPresentationActions().renderChildTranscript(
          messages.filter(message => message.info.id === 'msg_compaction'),
          1
        );
      }
      const nestedHtml = renderToStaticMarkup(
        React.createElement(CloudReadOnlyThread, {
          messages: messages.slice(0, 1),
          isStreaming,
          messageComponent: NestedTranscript,
        })
      );
      expect(nestedHtml).toContain(label);
      expect(nestedHtml).not.toContain('Unknown part type');
    }
  );

  it('explains a completed V2 compaction that has no saved summary', () => {
    const messages = readKilo2Messages(
      { id: 'ses-1', location: { directory: '/workspace' }, time: { created: 1, updated: 2 } },
      [{ id: 'msg_compaction', type: 'compaction', status: 'completed', time: { created: 2 } }]
    );
    const html = renderToStaticMarkup(React.createElement(SharedSessionTranscript, { messages }));
    expect(html).toContain('No summary is available for this compaction.');
    expect(html).not.toContain('aria-label="Context summary"');
  });

  it('keeps a summary-only V2 compaction collapsed by default without requiring streamed content', () => {
    const messages = readKilo2Messages(
      { id: 'ses-1', location: { directory: '/workspace' }, time: { created: 1, updated: 2 } },
      [
        {
          id: 'msg_compaction',
          type: 'compaction',
          status: 'completed',
          reason: 'auto',
          summary: 'Keep the task and the next step.',
          time: { created: 2 },
        },
      ]
    );
    const html = renderToStaticMarkup(React.createElement(SharedSessionTranscript, { messages }));
    expect(html).toContain('Context compacted');
    expect(html).toContain('(auto)');
    expect(html).not.toContain('Keep the task and the next step.');
    expect(html).toContain('aria-label="Context summary"');
    expect(html).toContain('aria-expanded="false"');
    expect(html).not.toContain('No summary is available');
  });

  it('renders adversarial scheduled task output in a compaction message without SSR backtracking', () => {
    const info: AssistantMessage = {
      id: 'msg-compaction-tool',
      sessionID: 'ses-1',
      role: 'assistant',
      time: { created: 1, completed: 2 },
      parentID: 'msg-parent',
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
    const messages: StoredMessage[] = [
      {
        info,
        parts: [
          {
            id: 'compaction-part',
            sessionID: 'ses-1',
            messageID: info.id,
            type: 'compaction',
            auto: true,
          },
          {
            id: 'tool-part',
            sessionID: 'ses-1',
            messageID: info.id,
            type: 'tool',
            callID: 'call-1',
            tool: 'cron_list',
            state: {
              status: 'completed',
              input: {},
              output: `wku 0 3 * * * next t ${' (in  '.repeat(10000)}a)${' '.repeat(10000)}!`,
              title: 'cron_list',
              metadata: {},
              time: { start: 1, end: 2 },
            },
          },
          {
            id: 'tool-part-2',
            sessionID: 'ses-1',
            messageID: info.id,
            type: 'tool',
            callID: 'call-2',
            tool: 'schedule_wakeup',
            state: {
              status: 'completed',
              input: {},
              output: `Scheduled wakeup wku_1, due x${' (in '.repeat(10000)}a).${' '.repeat(10000)}!`,
              title: 'schedule_wakeup',
              metadata: {},
              time: { start: 1, end: 2 },
            },
          },
        ],
      },
    ];

    const started = performance.now();
    const html = renderToStaticMarkup(React.createElement(SharedSessionTranscript, { messages }));
    const elapsed = performance.now() - started;

    expect(elapsed).toBeLessThan(250);
    expect(html).toContain('Context compacted');
    expect(html).toContain('List cron tasks');
    expect(html).toContain('Schedule wakeup');
  });

  it('renders grouped shared transcript rows from projected historical segments', () => {
    const makeInfo = (id: string, created: number): AssistantMessage => ({
      id,
      sessionID: 'ses-1',
      role: 'assistant',
      time: { created, completed: created + 1 },
      parentID: 'user-1',
      modelID: 'test-model',
      providerID: 'test-provider',
      mode: 'code',
      agent: 'test-agent',
      path: { cwd: '/', root: '/' },
      cost: 0,
      tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    });
    const firstInfo = makeInfo('msg-shared-a', 1);
    const secondInfo = makeInfo('msg-shared-b', 3);
    const messages: StoredMessage[] = [
      {
        info: firstInfo,
        parts: [
          {
            id: 'progress',
            sessionID: 'ses-1',
            messageID: firstInfo.id,
            type: 'text',
            text: 'Initializing snapshot...',
            synthetic: true,
          },
          {
            id: 'work-tool',
            sessionID: 'ses-1',
            messageID: firstInfo.id,
            type: 'tool',
            callID: 'call-work',
            tool: 'bash',
            state: {
              status: 'completed',
              input: { command: 'ls -la' },
              output: 'ok',
              metadata: {},
              title: 'bash',
              time: { start: 1000, end: 4000 },
            },
          },
        ],
      },
      {
        info: secondInfo,
        parts: [
          {
            id: 'answer',
            sessionID: 'ses-1',
            messageID: secondInfo.id,
            type: 'text',
            text: 'Grouped answer',
          },
        ],
      },
    ];
    const html = renderToStaticMarkup(React.createElement(SharedSessionTranscript, { messages }));
    expect(html).not.toContain('Initializing snapshot');
    expect(html).toContain('1 tool call');
    expect(html).toContain('Grouped answer');
    expect(html.match(/data-message-id="msg-shared-a"/g)).toHaveLength(1);
    expect(html.match(/data-message-id="msg-shared-b"/g)).toHaveLength(1);
  });

  it('keeps one resume anchor for a compaction-only group', () => {
    const message = userMessage('');
    message.parts = [
      {
        id: 'compaction-part',
        sessionID: 'ses-1',
        messageID: message.info.id,
        type: 'compaction',
        auto: true,
      },
    ];
    const html = renderToStaticMarkup(React.createElement(MessageBubble, { message }));
    expect(html).toContain('Context compacted');
    expect(html.match(/data-message-id="msg-review"/g)).toHaveLength(1);
  });

  it('renders SDK rows while upstream adds its temporary running placeholder', () => {
    const html = renderToStaticMarkup(
      React.createElement(CloudChatRuntimeProvider, {
        projection: { messages: [userMessage('Waiting for the SDK response')], isStreaming: true },
        state: {
          isLoading: false,
          isRunning: true,
          isReadOnly: false,
          isSendDisabled: false,
          canInterrupt: true,
        },
        onNew: async () => {},
        children: React.createElement(CloudThread),
      })
    );
    expect(html).toContain('Waiting for the SDK response');
    expect(html.match(/data-message-role=/g)).toHaveLength(1);
  });

  it('renders a sanitized string assistant error', () => {
    const info: AssistantMessage = {
      id: 'msg-1',
      sessionID: 'ses-1',
      role: 'assistant',
      time: { created: 1, completed: 2 },
      parentID: 'msg-parent',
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
    Object.defineProperty(info, 'error', {
      value: 'Assistant request was rate limited',
      enumerable: true,
    });
    const message: StoredMessage = {
      info,
      parts: [],
    };

    const html = renderToStaticMarkup(React.createElement(MessageBubble, { message }));

    expect(html).toContain('Assistant request was rate limited');
    expect(html).toContain('Failed');
  });

  it('renders an aborted assistant message as Interrupted', () => {
    const info: AssistantMessage = {
      id: 'msg-2',
      sessionID: 'ses-1',
      role: 'assistant',
      time: { created: 1 },
      parentID: 'msg-parent',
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
    Object.defineProperty(info, 'error', {
      value: { name: 'MessageAbortedError', data: { message: 'aborted' } },
      enumerable: true,
    });
    const message: StoredMessage = {
      info,
      parts: [],
    };

    const html = renderToStaticMarkup(React.createElement(MessageBubble, { message }));

    expect(html).toContain('Interrupted');
    expect(html).not.toContain('Failed');
  });

  it('does not treat a null assistant error as Failed', () => {
    const info: AssistantMessage = {
      id: 'msg-3',
      sessionID: 'ses-1',
      role: 'assistant',
      time: { created: 1, completed: 2 },
      parentID: 'msg-parent',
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
    Object.defineProperty(info, 'error', {
      value: null,
      enumerable: true,
    });
    const message: StoredMessage = {
      info,
      parts: [],
    };

    const html = renderToStaticMarkup(React.createElement(MessageBubble, { message }));

    expect(html).not.toContain('Failed');
    expect(html).not.toContain('Interrupted');
  });

  it('does not emit javascript hrefs from user-message autolinks', () => {
    const message: StoredMessage = {
      info: {
        id: 'msg-user',
        sessionID: 'ses-1',
        role: 'user',
        time: { created: 1 },
        agent: 'build',
        model: { providerID: 'openrouter', modelID: 'anthropic/claude-sonnet-4' },
      },
      parts: [
        {
          id: 'p1',
          sessionID: 'ses-1',
          messageID: 'msg-user',
          type: 'text',
          text: 'see https://example.com and javascript:alert(1)',
        },
      ],
    };

    const html = renderToStaticMarkup(React.createElement(MessageBubble, { message }));

    expect(html).toContain('href="https://example.com"');
    expect(html).not.toContain('href="javascript:');
    expect(html).toContain('javascript:alert(1)');
  });

  it('renders a parsed review as a compact card without exposing the JSON payload', () => {
    const raw = reviewMessage('  Check the boundary first.  ');
    const html = renderToStaticMarkup(
      React.createElement(MessageBubble, { message: userMessage(raw) })
    );

    expect(html).toContain('Code review feedback');
    expect(html).toContain('1 file · 1 comment');
    expect(html).toContain('cursor-pointer');
    expect(html).not.toContain('Check the boundary first.');
    expect(html).not.toContain('Use the shared value helper.');
    expect(html).not.toContain('"version":1');
    expect(html).not.toContain('Please address the following worktree review feedback');
    expect(html).toContain('<button');
    expect(html).toContain('data-state="closed"');
  });

  it('keeps malformed review JSON and ordinary user prompts as ordinary bubbles', () => {
    const malformed = `${reviewMessage()} trailing text`;
    const malformedHtml = renderToStaticMarkup(
      React.createElement(MessageBubble, { message: userMessage(malformed) })
    );
    const ordinaryHtml = renderToStaticMarkup(
      React.createElement(MessageBubble, { message: userMessage('Please inspect this file.') })
    );

    expect(malformedHtml).not.toContain('Code review feedback');
    expect(malformedHtml).toContain('Please address the following worktree review feedback');
    expect(ordinaryHtml).not.toContain('Code review feedback');
    expect(ordinaryHtml).toContain('Please inspect this file.');
  });

  it('renders a child session callback as a card with the child result and session link', () => {
    const raw = formatChildSessionCallbackPrompt({
      version: 1,
      cloudAgentSessionId: 'workspace_2e43e20d-cd4a-4779-b715-d218cffa8f6b',
      kiloSessionId: 'ses_e5c884bceffff2tD0tPYMXMdbi',
      messageId: 'msg_1a37a0bcd000D1kD5ytWNBYC9D',
      status: 'completed',
      branch: 'fix/cloud-environment-selection',
      result: 'PR: https://github.com/Kilo-Org/cloud/pull/9723',
    });
    const html = renderToStaticMarkup(
      React.createElement(MessageBubble, { message: userMessage(raw) })
    );

    expect(html).toContain('Subagent');
    expect(html).toContain('Completed');
    expect(html).toContain('PR: ');
    expect(html).toContain(
      'href="/cloud/sessions/ses_e5c884bceffff2tD0tPYMXMdbi?at=msg_1a37a0bcd000D1kD5ytWNBYC9D"'
    );
    expect(html).toContain('>ses_e5c884bceffff2tD0tPYMXMdbi</a>');
    expect(html).not.toContain('Open child session');
    expect(html).not.toContain('"cloudAgentSessionId"');
    expect(html).not.toContain('"version":1');
    expect(html).not.toContain('A child Cloud Agent task finished');
  });

  it('renders a legacy child callback without a version field', () => {
    const raw = `${CHILD_SESSION_CALLBACK_INTRO}
${CHILD_SESSION_CALLBACK_DATA_NOTICE}
${JSON.stringify({
  cloudAgentSessionId: 'workspace_legacy',
  status: 'completed',
  result: 'Finished the legacy child task.',
})}`;
    const html = renderToStaticMarkup(
      React.createElement(MessageBubble, { message: userMessage(raw) })
    );

    expect(html).toContain('Subagent');
    expect(html).toContain('Finished the legacy child task.');
    expect(html).not.toContain('A child Cloud Agent task finished');
  });

  it('shows the failure reason for a failed child callback', () => {
    const raw = formatChildSessionCallbackPrompt({
      version: 1,
      cloudAgentSessionId: 'workspace_failed',
      status: 'failed',
      errorMessage: 'The setup command failed',
    });
    const html = renderToStaticMarkup(
      React.createElement(MessageBubble, { message: userMessage(raw) })
    );

    expect(html).toContain('Subagent');
    expect(html).toContain('Failed');
    expect(html).toContain('The setup command failed');
  });

  it('keeps malformed child callback JSON as an ordinary bubble', () => {
    const raw = `${formatChildSessionCallbackPrompt({
      version: 1,
      cloudAgentSessionId: 'workspace_malformed',
      status: 'completed',
      result: 'Finished.',
    })} trailing text`;
    const html = renderToStaticMarkup(
      React.createElement(MessageBubble, { message: userMessage(raw) })
    );

    expect(html).not.toContain('Subagent');
    expect(html).toContain('A child Cloud Agent task finished');
  });

  // Prompt text verified against the pinned kilo2 0.0.0-v2-104 artifact.
  it.each([
    [
      'interrupted',
      'The previous response was interrupted. Continue from where you left off without repeating completed content.',
      'The previous response was interrupted.',
    ],
    [
      'restarted',
      'The server restarted while you were working. Continue from where you left off without repeating completed work.',
      'The server restarted while the agent was working.',
    ],
    [
      'output-limit',
      'Your last response hit the output token limit (stop reason: length). Do not apologize, recap, or repeat yourself. Break the remaining work into smaller pieces.',
      'The response reached the output token limit.',
    ],
  ] as const)(
    'renders the synthetic %s continuation as a notice instead of a user bubble',
    (_reason, prompt, description) => {
      const messages = readKilo2Messages(
        { id: 'ses-1', location: { directory: '/workspace' }, time: { created: 1, updated: 2 } },
        [{ id: 'msg_continuation', type: 'synthetic', text: prompt, time: { created: 2 } }]
      );
      const html = renderToStaticMarkup(
        React.createElement(MessageBubble, { message: messages[0] })
      );
      const sharedHtml = renderToStaticMarkup(
        React.createElement(SharedSessionTranscript, { messages })
      );

      for (const rendered of [html, sharedHtml]) {
        expect(rendered).toContain('Continued automatically');
        expect(rendered).toContain(description);
        expect(rendered).not.toContain('Continue from where you left off');
        expect(rendered).not.toContain('Do not apologize, recap, or repeat yourself');
        expect(rendered).not.toContain('bg-primary text-primary-foreground');
      }
    }
  );

  it.each([
    ['confirmed', undefined],
    ['unconfirmed', true],
  ] as const)(
    'keeps a typed copy of a continuation prompt as an ordinary user bubble when %s',
    (_state, synthetic) => {
      const prompt = RUNTIME_CONTINUATION_PROMPTS.interrupted;
      const html = renderToStaticMarkup(
        React.createElement(MessageBubble, { message: userMessage(prompt, synthetic) })
      );

      expect(html).not.toContain('Continued automatically');
      expect(html).toContain('bg-primary text-primary-foreground');
      expect(html).toContain('Continue from where you left off');
    }
  );
});

jest.mock('react-markdown', () => ({
  __esModule: true,
  default: ({ children }: { children: React.ReactNode }) =>
    React.createElement('p', null, children),
}));
jest.mock('remark-gfm', () => ({ __esModule: true, default: () => undefined }));
