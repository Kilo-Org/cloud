/* eslint-disable max-expects, jsx-no-new-object-as-prop, max-lines -- test rendering helpers and fixture assertions */
// @vitest-environment jsdom

import { getDefaultStore } from 'jotai';
import { StrictMode } from 'react';
import type { ComponentProps } from 'react';
import type ReactMarkdownType from 'react-markdown';
import { act, fireEvent, render } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import {
  AgentConversationItemView,
  getConversationItemTabLabel,
  isSameConversationItem,
  retryStartEvents,
  withRetryOnlyOnLatestError,
} from './agent-conversation-events';
import {
  streamingAssistantTextAtomFamily,
  streamingThinkingTextAtomFamily,
} from './agent-chat-atoms';
import {
  createAssistantMessage,
  createCompactionSummary,
  createConversationErrorEvent,
  createThinkingBlock,
  createToolCall,
  createUserMessage,
} from '@/src/shared/agent-conversation';
import { SUMMARY_PREFIX } from '@/src/shared/agent-context-compaction';
import type {
  AgentConversationEvent,
  GroupedConversationItem,
} from '@/src/shared/agent-conversation';

const markdownParseWork = vi.hoisted(() => ({ chars: 0, renders: 0 }));

// eslint-disable-next-line vitest/prefer-import-in-mock -- The wrapper counts rendered Markdown characters while delegating to the real renderer.
vi.mock('react-markdown', async importOriginal => {
  const actual = await importOriginal<{ default: typeof ReactMarkdownType }>();
  const { createElement: createReactElement } = await import('react');

  return {
    ...actual,
    default: (props: ComponentProps<typeof actual.default>) => {
      markdownParseWork.renders += 1;
      const { children } = props;

      if (typeof children === 'string') {
        markdownParseWork.chars += children.length;
      }

      return createReactElement(actual.default, props);
    },
  };
});

// eslint-disable-next-line vitest/prefer-import-in-mock, jest/no-untyped-mock-factory
vi.mock('#imports', () => ({
  browser: { runtime: { sendMessage: vi.fn() }, tabs: { query: vi.fn() } },
  storage: {
    getItem: vi.fn(),
    setItem: vi.fn(),
    watch: vi.fn(() => () => {
      /* No-op */
    }),
  },
}));

type ToolCallEvent = Extract<AgentConversationEvent, { type: 'tool-call' }>;
type ToolResultEvent = Extract<AgentConversationEvent, { type: 'tool-result' }>;

describe('conversation item memoization', () => {
  const createScreenshotExchange = (): Extract<
    GroupedConversationItem,
    { type: 'tool-exchange' }
  > => {
    const toolCall = createToolCall({
      arguments: { url: 'https://example.com' },
      name: 'kilo_browser_navigate',
      tabId: 7,
    });
    const result = {
      id: 'tr-1',
      ok: true,
      toolCallId: toolCall.id,
      type: 'tool-result' as const,
      value: 'Example Domain',
    };

    return { result, toolCall, type: 'tool-exchange' };
  };

  it('treats fresh grouped wrappers around unchanged references as equal', () => {
    const event = createAssistantMessage('hello');
    const { toolCall } = createScreenshotExchange();

    expect(isSameConversationItem({ event, type: 'event' }, { event, type: 'event' })).toBe(true);
    expect(
      isSameConversationItem({ event, type: 'event' }, { event: { ...event }, type: 'event' })
    ).toBe(false);
    expect(
      isSameConversationItem(
        { toolCall, type: 'tool-exchange' },
        { toolCall, type: 'tool-exchange' }
      )
    ).toBe(true);
  });

  it('does not re-run tool formatting when only the item wrapper changes', () => {
    const toolCall = createToolCall({
      arguments: { url: 'https://example.com' },
      name: 'kilo_browser_navigate',
      tabId: 7,
    });
    const result = {
      id: 'tr-1',
      ok: true,
      toolCallId: toolCall.id,
      type: 'tool-result' as const,
      value: 'Example Domain',
    };
    const tabLabels = new Map([[7, 'Example']]);
    const view = render(
      <AgentConversationItemView
        item={{ result, toolCall, type: 'tool-exchange' }}
        tabLabels={tabLabels}
      />
    );

    const jsonStringify = vi.spyOn(JSON, 'stringify');
    view.rerender(
      <AgentConversationItemView
        item={{ result, toolCall, type: 'tool-exchange' }}
        tabLabels={tabLabels}
      />
    );

    expect(jsonStringify).not.toHaveBeenCalled();
    jsonStringify.mockRestore();
  });

  it('resolves the tab label from tabLabels and accepts a pre-resolved tabLabel', () => {
    const toolCall = createToolCall({ arguments: {}, name: 'kilo_browser_snapshot', tabId: 7 });
    const item: GroupedConversationItem = { toolCall, type: 'tool-exchange' };

    expect(getConversationItemTabLabel(item, new Map([[7, 'Tab Seven']]))).toBe('Tab Seven');
    expect(
      getConversationItemTabLabel(
        { event: createAssistantMessage('hello'), type: 'event' },
        new Map([[7, 'Tab Seven']])
      )
    ).toBeUndefined();

    const view = render(<AgentConversationItemView item={item} tabLabel="Tab Seven" />);
    expect(view.container.textContent).toContain('Tab Seven');

    view.rerender(
      <AgentConversationItemView item={item} tabLabels={new Map([[7, 'Tab Seven']])} />
    );
    expect(view.container.textContent).toContain('Tab Seven');
  });
});

describe('workflow tool exchange rendering', () => {
  const renderToolExchange = (
    toolCall: ToolCallEvent,
    result: ToolResultEvent,
    tabLabels?: ReadonlyMap<number, string>
  ): ReturnType<typeof render> => {
    const item: GroupedConversationItem = {
      result,
      toolCall,
      type: 'tool-exchange',
    };

    return render(<AgentConversationItemView item={item} tabLabels={tabLabels} />);
  };

  it('renders a successful run_workflow with result and pages visited', () => {
    const toolCall = {
      arguments: { workflowId: 'wf-1' },
      id: 'tc-1',
      name: 'run_workflow' as const,
      tabId: 7,
      type: 'tool-call' as const,
    };
    const result = {
      id: 'tr-1',
      ok: true,
      toolCallId: 'tc-1',
      type: 'tool-result' as const,
      value: {
        pagesVisited: 2,
        result: { count: 42, done: true },
      },
    };

    const { container } = renderToolExchange(toolCall, result, new Map([[7, 'Kilo - Wikipedia']]));

    expect(container.textContent).toContain('run_workflow');
    expect(container.textContent).toContain('completed');
    expect(container.textContent).toContain('Kilo - Wikipedia');
    expect(container.textContent).not.toContain('tab 7');
    expect(container.textContent).toContain('workflowId');
    expect(container.textContent).toContain('42');
    expect(container.textContent).toContain('2');
  });

  it('renders a failed run_workflow with error', () => {
    const toolCall = {
      arguments: { workflowId: 'wf-1' },
      id: 'tc-1',
      name: 'run_workflow' as const,
      tabId: 7,
      type: 'tool-call' as const,
    };
    const result = {
      error: 'Workflow not found.',
      id: 'tr-1',
      ok: false,
      toolCallId: 'tc-1',
      type: 'tool-result' as const,
    };

    const { container } = renderToolExchange(toolCall, result);

    expect(container.textContent).toContain('run_workflow');
    expect(container.textContent).toContain('failed');
    expect(container.textContent).toContain('Workflow not found.');
  });

  it('renders search_workflows with empty results', () => {
    const toolCall = {
      arguments: { query: 'checkout' },
      id: 'tc-1',
      name: 'search_workflows' as const,
      tabId: 7,
      type: 'tool-call' as const,
    };
    const result = {
      id: 'tr-1',
      ok: true,
      toolCallId: 'tc-1',
      type: 'tool-result' as const,
      value: { message: 'No workflows for this site.', results: [] },
    };

    const { container } = renderToolExchange(toolCall, result);

    expect(container.textContent).toContain('search_workflows');
    expect(container.textContent).toContain('completed');
  });

  it('renders save_workflow with approval result', () => {
    const toolCall = {
      arguments: {
        description: 'Checkout flow',
        name: 'Checkout',
        scopeOrigin: 'https://shop.example.com',
        script: 'return { done: true };',
      },
      id: 'tc-1',
      name: 'save_workflow' as const,
      tabId: 7,
      type: 'tool-call' as const,
    };
    const result = {
      id: 'tr-1',
      ok: true,
      toolCallId: 'tc-1',
      type: 'tool-result' as const,
      value: { saved: true, workflowId: 'wf-new' },
    };

    const { container } = renderToolExchange(toolCall, result);

    expect(container.textContent).toContain('save_workflow');
    expect(container.textContent).toContain('completed');
    expect(container.textContent).toContain('"saved"');
    expect(container.textContent).toContain('"wf-new"');
  });

  it('renders delete_workflow successfully', () => {
    const toolCall = {
      arguments: { workflowId: 'wf-1' },
      id: 'tc-1',
      name: 'delete_workflow' as const,
      tabId: 7,
      type: 'tool-call' as const,
    };
    const result = {
      id: 'tr-1',
      ok: true,
      toolCallId: 'tc-1',
      type: 'tool-result' as const,
      value: { deleted: true },
    };

    const { container } = renderToolExchange(toolCall, result);

    expect(container.textContent).toContain('delete_workflow');
    expect(container.textContent).toContain('completed');
    expect(container.textContent).toContain('"deleted"');
  });

  it('renders save_memory with result', () => {
    const toolCall = {
      arguments: { note: 'price', text: 'Lowest: $12' },
      id: 'tc-1',
      name: 'save_memory' as const,
      tabId: 7,
      type: 'tool-call' as const,
    };
    const result = {
      id: 'tr-1',
      ok: true,
      toolCallId: 'tc-1',
      type: 'tool-result' as const,
      value: { memoryId: 'mem-1', saved: true },
    };

    const { container } = renderToolExchange(toolCall, result);

    expect(container.textContent).toContain('save_memory');
    expect(container.textContent).toContain('completed');
  });
});

describe('playwright browser tool exchange rendering', () => {
  it('renders the Playwright title for a kilo_browser_ call', () => {
    const toolCall = createToolCall({
      arguments: { url: 'https://example.com' },
      name: 'kilo_browser_navigate',
      tabId: 7,
    });
    const result = {
      id: 'tr-1',
      ok: true,
      toolCallId: toolCall.id,
      type: 'tool-result' as const,
      value: 'Example Domain',
    };
    const item: GroupedConversationItem = {
      result,
      toolCall,
      type: 'tool-exchange',
    };

    const { container } = render(
      <AgentConversationItemView item={item} tabLabels={new Map([[7, 'Example Domain']])} />
    );

    expect(container.textContent).toContain('Navigate to a URL');
    expect(container.textContent).toContain('completed');
    expect(container.textContent).toContain('Example Domain');
    expect(container.textContent).not.toContain('tab 7');
    expect(container.textContent).toContain('Arguments');
    expect(container.textContent).toContain('https://example.com');
    expect(container.textContent).toContain('Example Domain');
  });

  it('renders a browser screenshot image and no result pre', () => {
    const toolCall = createToolCall({
      arguments: { scale: 'css' },
      name: 'kilo_browser_take_screenshot',
      tabId: 7,
    });
    const result = {
      id: 'tr-1',
      ok: true,
      toolCallId: toolCall.id,
      type: 'tool-result' as const,
      value: {
        dataUrl: 'data:image/png;base64,iVBORw0KGgo=',
        mediaType: 'image/png',
      },
    };
    const item: GroupedConversationItem = {
      result,
      toolCall,
      type: 'tool-exchange',
    };

    const { container } = render(<AgentConversationItemView item={item} />);

    const image = container.querySelector('img');
    expect(image).not.toBeNull();
    expect(image?.getAttribute('src')).toContain('data:image/png;base64,');
    expect(image?.getAttribute('alt')).toBe('Image produced by kilo_browser_take_screenshot');
    expect(container.textContent).toContain('Take a screenshot');
    expect(container.textContent).not.toContain('iVBORw0KGgo=');
  });
});

describe('web MCP tool exchange rendering', () => {
  it('renders the tool name as the title and the origin as the subtitle', () => {
    const toolCall = {
      arguments: { query: 'kilo' },
      definitionSignature: '["search","Search","Find","https://example.com",{"type":"object"}]',
      documentId: 'doc-1',
      id: 'tc-webmcp-1',
      name: 'search',
      providerToolCallId: 'call_webmcp_1',
      tabId: 7,
      type: 'tool-call' as const,
      webMcpOrigin: 'https://example.com',
    };
    const result = {
      id: 'tr-webmcp-1',
      ok: true,
      toolCallId: 'tc-webmcp-1',
      type: 'tool-result' as const,
      value: { hits: 2 },
    };
    const item: GroupedConversationItem = {
      result,
      toolCall,
      type: 'tool-exchange',
    };

    const { container } = render(<AgentConversationItemView item={item} />);

    expect(container.textContent).toContain('search');
    expect(container.textContent).toContain('https://example.com');
    expect(container.textContent).toContain('completed');
    expect(container.textContent).toContain('Arguments');
    expect(container.textContent).toContain('query');
    expect(container.textContent).not.toContain('tab 7');
  });
});

describe('agent tool exchange rendering', () => {
  it('renders a completed agent tool with its title, arguments, and result', () => {
    const toolCall = {
      arguments: { filePath: 'src/auth.ts' },
      id: 'tc-agent-1',
      name: 'read',
      source: 'agent' as const,
      title: 'src/auth.ts',
      type: 'tool-call' as const,
    };
    const result = {
      id: 'tr-agent-1',
      ok: true,
      toolCallId: 'tc-agent-1',
      type: 'tool-result' as const,
      value: 'export const guard = () => true;',
    };
    const item: GroupedConversationItem = {
      result,
      toolCall,
      type: 'tool-exchange',
    };

    const { container } = render(<AgentConversationItemView item={item} />);

    expect(container.textContent).toContain('read');
    expect(container.textContent).toContain('completed');
    expect(container.textContent).toContain('src/auth.ts');
    expect(container.textContent).toContain('Arguments');
    expect(container.textContent).toContain('filePath');
    expect(container.textContent).toContain('Result');
    expect(container.textContent).toContain('export const guard = () => true;');
  });

  it('renders a failed agent tool with the error label and reason', () => {
    const toolCall = {
      arguments: { filePath: 'src/auth.ts' },
      id: 'tc-agent-2',
      name: 'read',
      source: 'agent' as const,
      title: 'src/auth.ts',
      type: 'tool-call' as const,
    };
    const result = {
      error: 'File not found.',
      id: 'tr-agent-2',
      ok: false,
      toolCallId: 'tc-agent-2',
      type: 'tool-result' as const,
    };
    const item: GroupedConversationItem = {
      result,
      toolCall,
      type: 'tool-exchange',
    };

    const { container } = render(<AgentConversationItemView item={item} />);

    expect(container.textContent).toContain('read');
    expect(container.textContent).toContain('failed');
    expect(container.textContent).toContain('Error');
    expect(container.textContent).toContain('File not found.');
  });

  it('renders a running agent tool without a result block', () => {
    const toolCall = {
      arguments: { filePath: 'src/auth.ts' },
      id: 'tc-agent-3',
      name: 'read',
      source: 'agent' as const,
      title: 'src/auth.ts',
      type: 'tool-call' as const,
    };
    const item: GroupedConversationItem = {
      toolCall,
      type: 'tool-exchange',
    };

    const { container } = render(<AgentConversationItemView item={item} />);

    expect(container.textContent).toContain('read');
    expect(container.textContent).toContain('running');
    expect(container.textContent).toContain('Arguments');
    expect(container.textContent).not.toContain('Result');
  });

  it('renders an agent tool image and no result pre', () => {
    const toolCall = {
      arguments: { fullPage: false },
      id: 'tc-agent-4',
      name: 'browser_screenshot',
      source: 'agent' as const,
      title: 'viewport',
      type: 'tool-call' as const,
    };
    const result = {
      id: 'tr-agent-4',
      imageDataUrl:
        'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
      ok: true,
      toolCallId: 'tc-agent-4',
      type: 'tool-result' as const,
      value: 'captured',
    };
    const item: GroupedConversationItem = {
      result,
      toolCall,
      type: 'tool-exchange',
    };

    const { container } = render(<AgentConversationItemView item={item} />);

    const image = container.querySelector('img');
    expect(image).not.toBeNull();
    expect(image?.getAttribute('src')).toContain('data:image/png;base64,');
    expect(image?.getAttribute('alt')).toBe('Image produced by browser_screenshot');
    expect(container.textContent).not.toContain('captured');
  });
});

describe('compaction summary rendering', () => {
  it('renders left-aligned with the visible summary prefix', () => {
    const summary = createCompactionSummary(`${SUMMARY_PREFIX}Earlier context`);
    const { container } = render(
      <AgentConversationItemView item={{ event: summary, type: 'event' }} />
    );

    expect(container.textContent).toContain('Compacted earlier context');
    expect(container.textContent).toContain('Earlier context');
    expect(container.firstElementChild?.className).toContain('justify-start');
  });
});

describe('markdown links', () => {
  const renderAssistantText = (text: string): ReturnType<typeof render> =>
    render(
      <AgentConversationItemView item={{ event: createAssistantMessage(text), type: 'event' }} />
    );

  const renderUserText = (text: string): ReturnType<typeof render> =>
    render(<AgentConversationItemView item={{ event: createUserMessage(text), type: 'event' }} />);

  it('opens a web link elsewhere instead of navigating the panel', () => {
    const assistant = renderAssistantText('[Example](https://example.com/path)');
    const assistantLink = assistant.container.querySelector('a');
    expect(assistantLink?.getAttribute('href')).toBe('https://example.com/path');
    expect(assistantLink?.getAttribute('target')).toBe('_blank');
    expect(assistantLink?.getAttribute('rel')).toBe('noopener noreferrer');

    const user = renderUserText('[Example](https://example.com/path)');
    const userLink = user.container.querySelector('a');
    expect(userLink?.getAttribute('href')).toBe('https://example.com/path');
    expect(userLink?.getAttribute('target')).toBe('_blank');
    expect(userLink?.getAttribute('rel')).toBe('noopener noreferrer');
  });

  it('keeps a mailto link and refuses any other scheme', () => {
    const mail = renderAssistantText('[Mail](mailto:help@kilo.ai)');
    expect(mail.container.querySelector('a')?.getAttribute('href')).toBe('mailto:help@kilo.ai');

    const userMail = renderUserText('[Mail](mailto:help@kilo.ai)');
    expect(userMail.container.querySelector('a')?.getAttribute('href')).toBe('mailto:help@kilo.ai');

    const script = renderAssistantText('[Run](javascript:alert(1))');
    expect(script.container.querySelector('a')).toBeNull();
    expect(script.container.textContent).toContain('Run');

    const userScript = renderUserText('[Run](javascript:alert(1))');
    expect(userScript.container.querySelector('a')).toBeNull();
    expect(userScript.container.textContent).toContain('Run');
  });

  it('does not emit images for markdown image syntax', () => {
    const assistant = renderAssistantText('![Tracking](https://evil.example/pixel.png)');
    expect(assistant.container.querySelector('img')).toBeNull();

    const user = renderUserText('![Tracking](https://evil.example/pixel.png)');
    expect(user.container.querySelector('img')).toBeNull();
  });
});

describe('running tool call rendering', () => {
  it('renders the tool row in a running state while the call is in flight', () => {
    const toolCall = createToolCall({ arguments: {}, name: 'kilo_browser_snapshot', tabId: 7 });

    const { container } = render(
      <AgentConversationItemView item={{ toolCall, type: 'tool-exchange' }} />
    );

    expect(container.querySelector('details')).not.toBeNull();
    expect(container.textContent).toContain('Page snapshot');
    expect(container.textContent).toContain('running');
    // Nothing to report yet, and no empty Arguments block for a call that takes none.
    expect(container.textContent).not.toContain('Arguments');
    expect(container.textContent).not.toContain('Result');
    expect(container.querySelector('svg')).not.toBeNull();
  });

  it('hides the Arguments block when the call takes no arguments', () => {
    const toolCall = createToolCall({ arguments: {}, name: 'kilo_browser_snapshot', tabId: 7 });
    const result = {
      id: 'tr-1',
      ok: true,
      toolCallId: toolCall.id,
      type: 'tool-result' as const,
      value: 'Snapshot text',
    };

    const { container } = render(
      <AgentConversationItemView item={{ result, toolCall, type: 'tool-exchange' }} />
    );

    expect(container.textContent).toContain('completed');
    expect(container.textContent).not.toContain('Arguments');
    expect(container.textContent).toContain('Snapshot text');
  });
});

describe('error notice rendering', () => {
  it('shows the failure as an alert and retries the turn on Retry', () => {
    const event = createConversationErrorEvent({ retry: 'turn', title: 'The server is busy.' });
    const onRetryError = vi.fn();

    const { container, getByRole } = render(
      <AgentConversationItemView item={{ event, type: 'event' }} onRetryError={onRetryError} />
    );

    expect(container.querySelector('[role="alert"]')).not.toBeNull();
    expect(container.textContent).toContain('The server is busy.');
    fireEvent.click(getByRole('button', { name: 'Retry' }));
    expect(onRetryError).toHaveBeenCalledWith(event);
  });

  it('offers the credits link instead of Retry when repeating cannot help', () => {
    const event = createConversationErrorEvent({
      action: { href: 'https://app.kilo.ai/credits', label: 'Add credits' },
      detail: 'Your balance is zero.',
      title: "You're out of credits.",
    });

    const { getByRole, queryByRole } = render(
      <AgentConversationItemView item={{ event, type: 'event' }} onRetryError={vi.fn()} />
    );

    expect(queryByRole('button', { name: 'Retry' })).toBeNull();
    expect(getByRole('link', { name: 'Add credits' }).getAttribute('target')).toBe('_blank');
  });
});

describe('error retry scope', () => {
  it('does not treat a compaction summary as a user turn when retrying', () => {
    const summary = createCompactionSummary(`${SUMMARY_PREFIX}Earlier context`);
    const user = createUserMessage('question');
    const error = createConversationErrorEvent({ retry: 'turn', title: 'The server is busy.' });
    const events = [summary, user, createAssistantMessage('partial'), error];

    expect(retryStartEvents(events, error.id)).toStrictEqual(events.slice(0, 2));
  });

  it('retries the user message the error answered, not the newest one', () => {
    const earlierUser = createUserMessage('first question');
    const earlierAnswer = createAssistantMessage('first answer');
    const user = createUserMessage('second question');
    const partial = createAssistantMessage('half an answer');
    const error = createConversationErrorEvent({ retry: 'turn', title: 'The server is busy.' });
    const events = [earlierUser, earlierAnswer, user, partial, error];

    expect(retryStartEvents(events, error.id)).toStrictEqual([earlierUser, earlierAnswer, user]);
  });

  it('refuses to retry an error a later user message superseded', () => {
    const error = createConversationErrorEvent({ retry: 'turn', title: 'The server is busy.' });
    const first = createUserMessage('first question');
    const second = createUserMessage('second question');
    const events = [first, error, second];

    expect(retryStartEvents(events, error.id)).toBeUndefined();
  });

  it('keeps the original reference for a historical error that already lacks retry', () => {
    const historical = createConversationErrorEvent({ title: 'Already superseded.' });
    const newer = createUserMessage('newer question');
    const kept = withRetryOnlyOnLatestError([historical, newer]);

    expect(kept[0]).toBe(historical);
  });

  it('keeps the same stripped reference for a superseded retryable error across calls', () => {
    const moved = createConversationErrorEvent({ retry: 'turn', title: 'Old failure.' });
    const events = [createUserMessage('first question'), moved, createUserMessage('second')];

    const first = withRetryOnlyOnLatestError(events);
    const second = withRetryOnlyOnLatestError(events);

    expect(first[1]).not.toBe(moved);
    expect(second[1]).toBe(first[1]);
    expect(
      isSameConversationItem(
        { event: first[1]!, type: 'event' },
        { event: second[1]!, type: 'event' }
      )
    ).toBe(true);
  });

  it('drops the retry affordance only from an error the transcript moved past', () => {
    const moved = createConversationErrorEvent({ retry: 'turn', title: 'Old failure.' });
    const latest = createConversationErrorEvent({ retry: 'turn', title: 'New failure.' });
    const kept = withRetryOnlyOnLatestError([
      createUserMessage('first question'),
      moved,
      createUserMessage('second question'),
      latest,
    ]);

    expect(kept[1]).toMatchObject({ title: 'Old failure.', type: 'error' });
    expect(kept[1]).not.toHaveProperty('retry');
    expect(kept[3]).toMatchObject({ retry: 'turn', type: 'error' });
  });
});

const splitIntoChunks = (text: string, sizes: readonly number[]): string[] => {
  const chunks: string[] = [];
  let offset = 0;
  let sizeIndex = 0;

  while (offset < text.length) {
    const size = sizes[sizeIndex % sizes.length]!;
    chunks.push(text.slice(offset, offset + size));
    offset += size;
    sizeIndex += 1;
  }

  return chunks;
};

const renderReferenceMarkdown = (event: AgentConversationEvent): string => {
  const reference = render(<AgentConversationItemView item={{ event, type: 'event' }} />);
  const html = reference.container.innerHTML;
  reference.unmount();
  return html;
};

describe('incremental streaming markdown', () => {
  const streamAssistantWithProps = (chunks: readonly string[]): void => {
    const assistant = createAssistantMessage('');
    let prefix = '';
    const view = render(
      <AgentConversationItemView
        item={{ event: assistant, type: 'event' }}
        streamingMessageId={assistant.id}
      />
    );

    for (const chunk of chunks) {
      prefix += chunk;
      const event = { ...assistant, text: prefix };
      view.rerender(
        <AgentConversationItemView
          item={{ event, type: 'event' }}
          streamingMessageId={assistant.id}
        />
      );
      expect(view.container.innerHTML).toBe(renderReferenceMarkdown(event));
    }

    view.unmount();
  };

  // eslint-disable-next-line vitest/expect-expect -- streamAssistantWithProps asserts the rendered HTML at every chunk prefix.
  it('matches the whole-document renderer for representative markdown at every chunk prefix', () => {
    const sample = [
      '# Heading',
      '',
      'Paragraph with **bold**, *italic*, `code`, ~~strike~~, and [link](https://example.com).',
      '',
      '- item one',
      '- item two with [mail](mailto:help@kilo.ai)',
      '',
      '> quoted *text*',
      '',
      '| a | b |',
      '| - | - |',
      '| 1 | 2 |',
      '',
      '```js',
      'const value = 1;',
      '```',
      '',
      'Tail ![img](https://evil.example/pixel.png)',
    ].join('\n');

    streamAssistantWithProps(splitIntoChunks(sample, [1, 2, 3, 5, 8, 13, 21]));
  });

  // eslint-disable-next-line vitest/expect-expect -- streamAssistantWithProps asserts the rendered HTML at every chunk prefix.
  it('matches the whole-document renderer for late references and footnotes', () => {
    const sample = [
      'Read [the guide][docs] now.',
      '',
      'Second paragraph with [shortcut] and a footnote[^note].',
      '',
      '[docs]: https://example.com/docs',
      '',
      '[shortcut]: https://example.com/short',
      '',
      '[^note]: Footnote body.',
    ].join('\n');

    streamAssistantWithProps(splitIntoChunks(sample, [1, 4, 2, 7, 3, 11]));
  });

  // eslint-disable-next-line vitest/expect-expect -- streamAssistantWithProps asserts the rendered HTML at every chunk prefix.
  it('matches the whole-document renderer for growing plain text and open fences', () => {
    const sample =
      'Plain words keep arriving until a fence starts\n\n```ts\nconst value = 1;\nprint(value);\n';

    streamAssistantWithProps(splitIntoChunks(sample, [1, 3, 2, 5, 4, 9]));
  });

  // eslint-disable-next-line vitest/expect-expect -- streamAssistantWithProps asserts the rendered HTML at every chunk prefix.
  it('matches the whole-document renderer for HTML declarations, escaped definitions, and loose lists', () => {
    const samples = [
      '<!DOCTYPE html\n\nx>',
      'Read [the guide][foo\\]].\n\n[foo\\]]: https://example.com',
      '# Title\n- one\n\n- two',
      '# Title\n    a\n\n    b',
      'Intro\n- one\n\n- two',
      'Intro\n\n-- -',
      'Intro\n\n--- -',
      'Title\n--',
      'Title\n==',
    ];

    for (const sample of samples) {
      streamAssistantWithProps(splitIntoChunks(sample, [1, 2, 3, 5]));
    }

    streamAssistantWithProps(['Read [the guide][docs].', '\n\n[docs]: https://example.com']);
  });

  it('does not fall back for critical HTML or definition syntax inside fences', () => {
    const assistant = createAssistantMessage('');
    const view = render(
      <AgentConversationItemView
        item={{ event: assistant, type: 'event' }}
        streamingMessageId={assistant.id}
      />
    );
    let prefix = '```html\n';
    view.rerender(
      <AgentConversationItemView
        item={{ event: { ...assistant, text: prefix }, type: 'event' }}
        streamingMessageId={assistant.id}
      />
    );
    markdownParseWork.chars = 0;
    markdownParseWork.renders = 0;

    for (const line of [
      '<script>',
      '<!-- comment -->',
      '[x]: https://example.com',
      'const x = 1;',
    ]) {
      prefix += `${line}\n`;
      view.rerender(
        <AgentConversationItemView
          item={{ event: { ...assistant, text: prefix }, type: 'event' }}
          streamingMessageId={assistant.id}
        />
      );
    }

    expect(markdownParseWork.chars).toBe(0);
    expect(markdownParseWork.renders).toBe(0);
    view.unmount();
  });

  it('keeps a streamed paragraph mounted when StrictMode replays its mount effects', () => {
    const assistant = createAssistantMessage('Streaming paragraph');
    const view = render(
      <StrictMode>
        <AgentConversationItemView
          conversationId="strictmode-conversation"
          item={{ event: assistant, type: 'event' }}
          streamingMessageId={assistant.id}
        />
      </StrictMode>
    );
    const paragraph = view.container.querySelector('.agent-message-markdown p');
    expect(paragraph?.textContent).toBe('Streaming paragraph');

    const finalized = { ...assistant, text: 'Streaming paragraph finalized' };
    view.rerender(
      <StrictMode>
        <AgentConversationItemView
          conversationId="strictmode-conversation"
          item={{ event: finalized, type: 'event' }}
        />
      </StrictMode>
    );

    expect(view.container.querySelector('.agent-message-markdown p')).toBe(paragraph);
    expect(paragraph?.textContent).toBe('Streaming paragraph finalized');
    view.unmount();
  });

  it('matches the whole-document renderer through atom updates and thinking rows', () => {
    const store = getDefaultStore();
    const assistant = createAssistantMessage('');
    const view = render(
      <AgentConversationItemView
        conversationId="incremental-conversation"
        item={{ event: assistant, type: 'event' }}
        streamingMessageId={assistant.id}
      />
    );
    let prefix = '';
    const sample = 'Streamed **answer**\n\n- one\n- two\n\n```js\nlet total = 1;\n```';
    const setAssistantText = (text: string): void => {
      act(() => {
        store.set(streamingAssistantTextAtomFamily('incremental-conversation'), {
          eventId: assistant.id,
          text,
        });
      });
    };

    for (const chunk of splitIntoChunks(sample, [1, 2, 4, 3, 6, 5])) {
      prefix += chunk;
      setAssistantText(prefix);
      expect(view.container.innerHTML).toBe(
        renderReferenceMarkdown({ ...assistant, text: prefix })
      );
    }

    view.unmount();

    const thinking = createThinkingBlock('');
    const thinkingView = render(
      <AgentConversationItemView
        conversationId="incremental-conversation"
        item={{ event: thinking, type: 'event' }}
        streamingThinkingMessageId={thinking.id}
      />
    );
    let thought = '';
    const thoughtSample = 'Thinking with `inline` code\n\n- point\n\n> quote';
    const setThinkingText = (text: string): void => {
      act(() => {
        store.set(streamingThinkingTextAtomFamily('incremental-conversation'), {
          eventId: thinking.id,
          text,
        });
      });
    };

    for (const chunk of splitIntoChunks(thoughtSample, [2, 1, 5, 3])) {
      thought += chunk;
      setThinkingText(thought);
      expect(thinkingView.container.innerHTML).toBe(
        renderReferenceMarkdown({ ...thinking, text: thought })
      );
    }

    thinkingView.unmount();
    store.set(streamingAssistantTextAtomFamily('incremental-conversation'), undefined);
    store.set(streamingThinkingTextAtomFamily('incremental-conversation'), undefined);
  });

  it('reconciles replacements, truncation, event changes and finalization', () => {
    const assistant = createAssistantMessage('');
    const view = render(
      <AgentConversationItemView
        conversationId="replacement-conversation"
        item={{ event: assistant, type: 'event' }}
        streamingMessageId={assistant.id}
      />
    );
    const store = getDefaultStore();

    const update = (text: string): void => {
      act(() => {
        store.set(streamingAssistantTextAtomFamily('replacement-conversation'), {
          eventId: assistant.id,
          text,
        });
      });
    };

    update('Opening paragraph.\n\n- one\n- two');
    expect(view.container.innerHTML).toBe(
      renderReferenceMarkdown({ ...assistant, text: 'Opening paragraph.\n\n- one\n- two' })
    );

    update('Completely replaced **text**\n\n```js\nconst x = 1;\n```');
    expect(view.container.innerHTML).toBe(
      renderReferenceMarkdown({
        ...assistant,
        text: 'Completely replaced **text**\n\n```js\nconst x = 1;\n```',
      })
    );

    update('Completely replaced');
    expect(view.container.innerHTML).toBe(
      renderReferenceMarkdown({ ...assistant, text: 'Completely replaced' })
    );

    const nextAssistant = createAssistantMessage('Next event text');
    view.rerender(
      <AgentConversationItemView
        conversationId="replacement-conversation"
        item={{ event: nextAssistant, type: 'event' }}
        streamingMessageId={nextAssistant.id}
      />
    );
    expect(view.container.innerHTML).toBe(renderReferenceMarkdown(nextAssistant));

    update('Aliased but stale atom text');
    expect(view.container.innerHTML).toBe(
      renderReferenceMarkdown({ ...nextAssistant, text: 'Next event text' })
    );

    const finalized = { ...nextAssistant, text: 'Final **answer**\n\n```js\nfinal();\n```' };
    view.rerender(
      <AgentConversationItemView
        conversationId="replacement-conversation"
        item={{ event: finalized, type: 'event' }}
      />
    );
    expect(view.container.innerHTML).toBe(renderReferenceMarkdown(finalized));

    view.unmount();
    store.set(streamingAssistantTextAtomFamily('replacement-conversation'), undefined);
  });

  it('caches completed markdown blocks instead of reparsing the full prefix', () => {
    const blocks = Array.from(
      { length: 32 },
      (_value, index) => `Paragraph ${index} contains enough ordinary words to measure parsing.`
    );
    const assistant = createAssistantMessage('');
    const view = render(<AgentConversationItemView item={{ event: assistant, type: 'event' }} />);
    markdownParseWork.chars = 0;
    markdownParseWork.renders = 0;

    for (let index = 0; index < blocks.length; index += 1) {
      const prefix = blocks.slice(0, index + 1).join('\n\n');
      view.rerender(
        <AgentConversationItemView
          item={{ event: { ...assistant, text: prefix }, type: 'event' }}
        />
      );
    }

    const totalLength = blocks.join('\n\n').length;
    expect(markdownParseWork.chars).toBeLessThanOrEqual(totalLength * 2);
    expect(markdownParseWork.renders).toBeLessThanOrEqual(blocks.length);
    view.unmount();
  });

  it('renders growing plain paragraphs without reparsing the accumulated paragraph', () => {
    const words = Array.from({ length: 60 }, (_value, index) => `word${index}`);
    const assistant = createAssistantMessage('');
    const view = render(
      <AgentConversationItemView
        item={{ event: assistant, type: 'event' }}
        streamingMessageId={assistant.id}
      />
    );
    markdownParseWork.chars = 0;
    markdownParseWork.renders = 0;

    let prefix = '';

    for (const [index] of words.entries()) {
      prefix = words.slice(0, index + 1).join(' ');
      view.rerender(
        <AgentConversationItemView
          item={{ event: { ...assistant, text: prefix }, type: 'event' }}
          streamingMessageId={assistant.id}
        />
      );
    }

    expect(prefix.length).toBeGreaterThan(300);
    expect(markdownParseWork.chars).toBeLessThanOrEqual(prefix.length);
    view.unmount();
  });

  it('renders growing fenced code bodies without reparsing the accumulated code', () => {
    const lines = Array.from({ length: 30 }, (_value, index) => `const value${index} = ${index};`);
    const assistant = createAssistantMessage('');
    const view = render(
      <AgentConversationItemView
        item={{ event: assistant, type: 'event' }}
        streamingMessageId={assistant.id}
      />
    );
    let prefix = '```js\n';
    view.rerender(
      <AgentConversationItemView
        item={{ event: { ...assistant, text: prefix }, type: 'event' }}
        streamingMessageId={assistant.id}
      />
    );
    markdownParseWork.chars = 0;
    markdownParseWork.renders = 0;

    for (const line of lines) {
      prefix += `${line}\n`;
      view.rerender(
        <AgentConversationItemView
          item={{ event: { ...assistant, text: prefix }, type: 'event' }}
          streamingMessageId={assistant.id}
        />
      );
    }

    expect(markdownParseWork.chars).toBeLessThanOrEqual(prefix.length);
    view.unmount();
  });

  it('bounds a growing active paragraph with inline markdown before reparsing it forever', () => {
    const assistant = createAssistantMessage('');
    const view = render(
      <AgentConversationItemView
        item={{ event: assistant, type: 'event' }}
        streamingMessageId={assistant.id}
      />
    );
    const committed = 'Intro paragraph.\n\n';
    const growing = `**bold**\n${'a'.repeat(256 * 1024)}`;
    view.rerender(
      <AgentConversationItemView
        item={{ event: { ...assistant, text: committed + growing }, type: 'event' }}
        streamingMessageId={assistant.id}
      />
    );
    markdownParseWork.chars = 0;
    markdownParseWork.renders = 0;

    const finalText = `${committed}${growing}a`;
    view.rerender(
      <AgentConversationItemView
        item={{ event: { ...assistant, text: finalText }, type: 'event' }}
        streamingMessageId={assistant.id}
      />
    );

    expect(markdownParseWork.chars).toBe(finalText.length);
    view.unmount();
  });
});
