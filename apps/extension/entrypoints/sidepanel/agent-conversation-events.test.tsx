/* eslint-disable max-expects, jsx-no-new-object-as-prop, max-lines, import/max-dependencies, id-length, no-loop-func, no-nested-ternary, vitest/no-conditional-in-test, vitest/no-conditional-expect -- test rendering helpers and fixture assertions */
// @vitest-environment jsdom

import { describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render } from '@testing-library/react';
import { getDefaultStore } from 'jotai';
import { isValidElement } from 'react';
import type { JSX, ReactNode } from 'react';
import type { Components, Options } from 'react-markdown';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import {
  AgentConversationItemView,
  getConversationItemTabLabel,
  isSameConversationItem,
  retryStartEvents,
  withRetryOnlyOnLatestError,
} from './agent-conversation-events';
import {
  evictConversationAtoms,
  streamingAssistantTextAtomFamily,
  streamingThinkingTextAtomFamily,
} from './agent-chat-atoms';
import { CollapsibleCodeBlock } from './collapsible-code-block';
import {
  BoundedMarkdownRenderCache,
  invalidateMarkdownRenderCache,
  getMarkdownWorkCount,
  markdownRenderCache,
  resetMarkdownWorkCount,
} from './streaming-markdown';
import {
  createAssistantMessage,
  createCompactionSummary,
  createConversationErrorEvent,
  createToolCall,
  createUserMessage,
} from '@/src/shared/agent-conversation';
import { SUMMARY_PREFIX } from '@/src/shared/agent-context-compaction';
import type {
  AgentConversationEvent,
  GroupedConversationItem,
} from '@/src/shared/agent-conversation';

const markdownRenderLog = vi.hoisted(() => ({ chars: 0 }));

// eslint-disable-next-line vitest/prefer-import-in-mock, jest/no-untyped-mock-factory
vi.mock('react-markdown', async importOriginal => {
  const actual = await importOriginal<{
    readonly default: (options: Readonly<Options>) => ReactNode;
  }>();
  const react = await import('react');
  const Actual = actual.default;
  const WrappedMarkdown = (props: Readonly<Options>) => {
    const { children } = props;
    if (children !== undefined && children !== null) {
      markdownRenderLog.chars += children.length;
    }
    return react.createElement(Actual, props);
  };
  return { ...actual, default: WrappedMarkdown };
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

const referenceRemarkPlugins = [remarkGfm];

const allowedReferenceHref = /^(?:https?:|mailto:)/iu;

const referenceLinkComponents: Components = {
  // eslint-disable-next-line id-length -- react-markdown keys its component map by HTML element name.
  a: ({ children, href }) =>
    href !== undefined && allowedReferenceHref.test(href) ? (
      <a href={href} rel="noopener noreferrer" target="_blank">
        {children}
      </a>
    ) : (
      <span>{children}</span>
    ),
  // eslint-disable-next-line id-length -- react-markdown keys its component map by HTML element name.
  img: () => null,
};

const extractReferenceCodeText = (children: ReactNode): string | undefined => {
  // oxlint-disable-next-line anti-slop/no-runtime-typeof -- Walks react-markdown's ReactNode children tree.
  if (typeof children === 'string') {
    return children;
  }
  if (
    Array.isArray(children) &&
    // oxlint-disable-next-line anti-slop/no-runtime-typeof -- Walks react-markdown's ReactNode children tree.
    children.every(part => typeof part === 'string')
  ) {
    return children.join('');
  }
  return undefined;
};

const createReferenceAssistantComponents = (forceExpanded: boolean): Components => ({
  ...referenceLinkComponents,
  // eslint-disable-next-line id-length -- react-markdown keys its component map by HTML element name.
  pre: ({ children }) => {
    const list: readonly ReactNode[] = Array.isArray(children) ? children : [children];
    for (const child of list) {
      if (
        isValidElement<{ children?: ReactNode; className?: string }>(child) &&
        child.type === 'code'
      ) {
        const code = extractReferenceCodeText(child.props.children);
        if (code !== undefined) {
          return (
            <CollapsibleCodeBlock
              code={code}
              forceExpanded={forceExpanded}
              languageClassName={child.props.className}
            />
          );
        }
      }
    }
    return <pre>{children}</pre>;
  },
});

const referenceAssistantStreamingComponents = createReferenceAssistantComponents(true);
const referenceAssistantFinalizedComponents = createReferenceAssistantComponents(false);

type ReferenceKind = 'assistant-streaming' | 'assistant-finalized' | 'thinking';

const ReferenceMarkdown = ({
  kind,
  text,
}: {
  readonly kind: ReferenceKind;
  readonly text: string;
}): JSX.Element => (
  <div className="agent-message-markdown">
    {kind === 'thinking' ? (
      <ReactMarkdown components={referenceLinkComponents} remarkPlugins={referenceRemarkPlugins}>
        {text}
      </ReactMarkdown>
    ) : (
      <ReactMarkdown
        components={
          kind === 'assistant-streaming'
            ? referenceAssistantStreamingComponents
            : referenceAssistantFinalizedComponents
        }
        remarkPlugins={referenceRemarkPlugins}
      >
        {text}
      </ReactMarkdown>
    )}
  </div>
);

const chunksOf = (text: string, size: number): string[] => {
  const chunks: string[] = [];
  for (let index = 0; index < text.length; index += size) {
    chunks.push(text.slice(index, index + size));
  }
  return chunks;
};

const markdownHtml = (container: HTMLElement): string | null | undefined =>
  container.querySelector('.agent-message-markdown')?.innerHTML;

const streamingStore = getDefaultStore();

const setAssistantStreamingText = (conversationId: string, eventId: string, text: string): void => {
  act(() => {
    streamingStore.set(streamingAssistantTextAtomFamily(conversationId), { eventId, text });
  });
};

const clearAssistantStreamingText = (conversationId: string): void => {
  act(() => {
    streamingStore.set(streamingAssistantTextAtomFamily(conversationId), undefined);
  });
};

const FULL_STREAM_CORPUS = [
  '# Heading',
  '',
  'Intro with **bold**, *em*, ~~strike~~, [link](https://example.com) and ![img](https://example.com/a.png).',
  '',
  '- first item',
  '- second item with `code`',
  '',
  '| Name | Value |',
  '| --- | --- |',
  '| alpha | 1 |',
  '',
  '```js',
  'const answer = 42;',
  'console.log(answer);',
  '```',
  '',
  'Closing paragraph with [mail](mailto:help@example.com) and <https://example.com>.',
].join('\n');

describe('incremental streaming markdown rendering', () => {
  it('matches the full markdown renderer for every streamed prefix and the finalized message', () => {
    const conversationId = 'stream-correctness';
    const event = createAssistantMessage(FULL_STREAM_CORPUS);
    const view = render(
      <AgentConversationItemView
        conversationId={conversationId}
        item={{ event, type: 'event' }}
        streamingMessageId={event.id}
      />
    );
    const reference = render(<ReferenceMarkdown kind="assistant-streaming" text="" />);

    let streamed = '';
    for (const chunk of chunksOf(FULL_STREAM_CORPUS, 7)) {
      streamed += chunk;
      setAssistantStreamingText(conversationId, event.id, streamed);
      reference.rerender(<ReferenceMarkdown kind="assistant-streaming" text={streamed} />);
      expect(markdownHtml(view.container)).toBe(markdownHtml(reference.container));
    }

    clearAssistantStreamingText(conversationId);
    view.rerender(
      <AgentConversationItemView
        conversationId={conversationId}
        item={{ event, type: 'event' }}
        streamingMessageId={undefined}
      />
    );
    reference.rerender(<ReferenceMarkdown kind="assistant-finalized" text={FULL_STREAM_CORPUS} />);
    expect(markdownHtml(view.container)).toBe(markdownHtml(reference.container));

    view.unmount();
    reference.unmount();
  });

  it('keeps marker-like inline tokens inside the streaming paragraph', () => {
    const conversationId = 'stream-inline-markers';
    const prefixes = [
      'Intro with **bold**, ',
      'Intro with **bold**, *',
      'Intro with **bold**, *em',
      'Intro with **bold**, *em*',
      'Sentence -',
      'Sentence - item',
    ];
    const event = createAssistantMessage(prefixes.at(-1)!);
    const view = render(
      <AgentConversationItemView
        conversationId={conversationId}
        item={{ event, type: 'event' }}
        streamingMessageId={event.id}
      />
    );
    const reference = render(<ReferenceMarkdown kind="assistant-streaming" text="" />);

    for (const text of prefixes) {
      setAssistantStreamingText(conversationId, event.id, text);
      reference.rerender(<ReferenceMarkdown kind="assistant-streaming" text={text} />);
      expect(markdownHtml(view.container)).toBe(markdownHtml(reference.container));
      expect(view.container.querySelector('p ul, p ol, p blockquote, p pre, p table')).toBeNull();
    }

    view.unmount();
    reference.unmount();
  });

  it('matches the full renderer across definitions that affect earlier references', () => {
    const conversationId = 'stream-definitions';
    const finalText = [
      'First [docs][manual] and shortcut [manual] plus [inline](https://example.com/a).',
      '',
      '[manual]: https://example.com/manual',
    ].join('\n');
    const event = createAssistantMessage(finalText);
    const view = render(
      <AgentConversationItemView
        conversationId={conversationId}
        item={{ event, type: 'event' }}
        streamingMessageId={event.id}
      />
    );
    const reference = render(<ReferenceMarkdown kind="assistant-streaming" text="" />);

    let streamed = '';
    for (const chunk of chunksOf(finalText, 5)) {
      streamed += chunk;
      setAssistantStreamingText(conversationId, event.id, streamed);
      reference.rerender(<ReferenceMarkdown kind="assistant-streaming" text={streamed} />);
      expect(markdownHtml(view.container)).toBe(markdownHtml(reference.container));
    }

    clearAssistantStreamingText(conversationId);
    view.rerender(
      <AgentConversationItemView
        conversationId={conversationId}
        item={{ event, type: 'event' }}
        streamingMessageId={undefined}
      />
    );
    reference.rerender(<ReferenceMarkdown kind="assistant-finalized" text={finalText} />);
    expect(markdownHtml(view.container)).toBe(markdownHtml(reference.container));

    view.unmount();
    reference.unmount();
  });

  it('matches the full renderer for block boundaries, indentation, definitions, and inline edge cases', () => {
    // Keep the trailing-whitespace-only list case last so other regressions fail before it can loop.
    const cases = [
      'Title\n=====\n- a\n\n- b',
      'Title\n---\n- a\n\n- b',
      '| A | B |\n| - | - |\n| 1 | 2 |\n```js\nconst a = 1;\n\nconst b = 2;\n```',
      '> q\n```js\na\n\nb\n```',
      '- item\n```js\na\n\nb\n```',
      ' \tfoo',
      '  \t# h',
      '[foo\\]]: https://example.com\n\n[foo\\]]',
      '[foo\nbar]: https://example.com\n\n[foo bar]',
      '***bold** italic*',
      '[link](https://example.com "a ) b") rest',
      '  ```js\n  const a = 1;\n  ```',
      '- a\n\n ',
    ];

    cases.forEach((finalText, index) => {
      const conversationId = `stream-edge-${index}`;
      const event = createAssistantMessage(finalText);
      setAssistantStreamingText(conversationId, event.id, '');
      const view = render(
        <AgentConversationItemView
          conversationId={conversationId}
          item={{ event, type: 'event' }}
          streamingMessageId={event.id}
        />
      );
      const reference = render(<ReferenceMarkdown kind="assistant-streaming" text="" />);

      let streamed = '';
      for (const chunk of chunksOf(finalText, 3)) {
        streamed += chunk;
        setAssistantStreamingText(conversationId, event.id, streamed);
        reference.rerender(<ReferenceMarkdown kind="assistant-streaming" text={streamed} />);
        expect(markdownHtml(view.container)).toBe(markdownHtml(reference.container));
      }

      clearAssistantStreamingText(conversationId);
      view.rerender(
        <AgentConversationItemView
          conversationId={conversationId}
          item={{ event, type: 'event' }}
          streamingMessageId={undefined}
        />
      );
      reference.rerender(<ReferenceMarkdown kind="assistant-finalized" text={finalText} />);
      expect(markdownHtml(view.container)).toBe(markdownHtml(reference.container));

      view.unmount();
      reference.unmount();
    });
  });

  it('matches the full renderer for lazy continuations and long inline constructs', () => {
    const cases = [
      '> > foo\nbar',
      '> - foo\nbar',
      '> foo\n<https://example.com>',
      '> foo\n<span>text</span>',
      '- item\n<https://example.com>',
      '- item\n<span>text</span>',
      `**${'bold '.repeat(30)}end**`,
      `**${'bold '.repeat(30)}[x end**`,
      `\`${'code '.repeat(30)}end\``,
      '> foo\n>     bar\nlazy',
      '> foo\n> -\nlazy',
      '> ```\n> - ```\n> foo\n> ```\n> para\nlazy',
      '> - ```\n>     code\n>     ```\n> para\nlazy',
      '> -\t```\n>     code\n>     ```\n> para\nlazy',
      '> -\t\t```\n>        code\n>        ```\n> para\nlazy',
      '> > ```\n> text\nlazy',
      '> > ```\n> ```\n> foo\nlazy',
      '> - ```\n>\n>   code\n>   ```\n> para\nlazy',
      '> - foo\n>   ```\n> code\n> para\nlazy',
    ];

    cases.forEach((finalText, index) => {
      const conversationId = `stream-lazy-inline-${index}`;
      const event = createAssistantMessage(finalText);
      setAssistantStreamingText(conversationId, event.id, '');
      const view = render(
        <AgentConversationItemView
          conversationId={conversationId}
          item={{ event, type: 'event' }}
          streamingMessageId={event.id}
        />
      );
      const reference = render(<ReferenceMarkdown kind="assistant-streaming" text="" />);

      let streamed = '';
      for (const chunk of chunksOf(finalText, 7)) {
        streamed += chunk;
        setAssistantStreamingText(conversationId, event.id, streamed);
        reference.rerender(<ReferenceMarkdown kind="assistant-streaming" text={streamed} />);
        expect(markdownHtml(view.container)).toBe(markdownHtml(reference.container));
      }

      clearAssistantStreamingText(conversationId);
      view.rerender(
        <AgentConversationItemView
          conversationId={conversationId}
          item={{ event, type: 'event' }}
          streamingMessageId={undefined}
        />
      );
      reference.rerender(<ReferenceMarkdown kind="assistant-finalized" text={finalText} />);
      expect(markdownHtml(view.container)).toBe(markdownHtml(reference.container));

      view.unmount();
      reference.unmount();
    });
  });

  it('keeps disallowed links and images safe through the streaming path', () => {
    const conversationId = 'stream-safety';
    const finalText =
      'Run [script](javascript:alert(1)) and ![Tracking](https://evil.example/pixel.png) now.';
    const event = createAssistantMessage(finalText);
    setAssistantStreamingText(conversationId, event.id, '');
    const view = render(
      <AgentConversationItemView
        conversationId={conversationId}
        item={{ event, type: 'event' }}
        streamingMessageId={event.id}
      />
    );

    let streamed = '';
    for (const chunk of chunksOf(finalText, 5)) {
      streamed += chunk;
      setAssistantStreamingText(conversationId, event.id, streamed);
      expect(view.container.querySelector('a[href^="javascript:"]')).toBeNull();
      expect(view.container.querySelector('img')).toBeNull();
      expect(view.container.textContent).toContain('Run');
    }

    expect(view.container.querySelector('a')).toBeNull();
    expect(view.container.textContent).toContain('Run script');
    expect(view.container.textContent).toContain('now.');
    expect(view.container.textContent).not.toContain('Tracking');
    expect(view.container.querySelector('span')?.textContent).toBe('script');

    clearAssistantStreamingText(conversationId);
    view.unmount();
  });

  it('keeps thinking markdown rendering and details mounted while streaming', () => {
    const conversationId = 'stream-thinking';
    const finalText = 'Thinking with **bold** and a [link](https://example.com).';
    const event = {
      id: 'thinking-stream-event',
      text: finalText,
      type: 'thinking' as const,
    };
    const view = render(
      <AgentConversationItemView
        conversationId={conversationId}
        item={{ event, type: 'event' }}
        streamingThinkingMessageId={event.id}
      />
    );
    const details = view.container.querySelector('details');
    const reference = render(<ReferenceMarkdown kind="thinking" text="" />);

    let streamed = '';
    for (const chunk of chunksOf(finalText, 6)) {
      streamed += chunk;
      act(() => {
        streamingStore.set(streamingThinkingTextAtomFamily(conversationId), {
          eventId: event.id,
          text: streamed,
        });
      });
      reference.rerender(<ReferenceMarkdown kind="thinking" text={streamed} />);
      expect(markdownHtml(view.container)).toBe(markdownHtml(reference.container));
    }

    details!.open = true;
    act(() => {
      streamingStore.set(streamingThinkingTextAtomFamily(conversationId), undefined);
    });
    view.rerender(
      <AgentConversationItemView
        conversationId={conversationId}
        item={{ event, type: 'event' }}
        streamingThinkingMessageId={undefined}
      />
    );
    reference.rerender(<ReferenceMarkdown kind="thinking" text={finalText} />);
    expect(markdownHtml(view.container)).toBe(markdownHtml(reference.container));
    expect(view.container.querySelector('details')).toBe(details);
    expect(details?.open).toBe(true);

    view.unmount();
    reference.unmount();
  });

  it('bounds markdown parsing work across multi-block, long paragraph, unclosed inline, and open fence streams', () => {
    const longParagraph = 'lorem ipsum dolor sit amet '.repeat(32).trim();
    const unclosedInline = `x<y ${'lorem ipsum dolor sit amet '.repeat(16).trim()} 2*3 tail`;
    const openFence = [
      '```ts',
      ...Array.from({ length: 48 }, (_, index) => `const value${index} = ${index};`),
    ].join('\n');
    const cases = [
      {
        finalText: FULL_STREAM_CORPUS,
        kind: 'multi-block' as const,
      },
      {
        finalText: longParagraph,
        kind: 'long-paragraph' as const,
      },
      {
        finalText: unclosedInline,
        kind: 'unclosed-inline' as const,
      },
      {
        finalText: openFence,
        kind: 'open-fence' as const,
      },
    ];

    for (const testCase of cases) {
      const conversationId = `stream-work-${testCase.kind}`;
      const event = createAssistantMessage('');
      setAssistantStreamingText(conversationId, event.id, '');
      resetMarkdownWorkCount();
      markdownRenderLog.chars = 0;
      const view = render(
        <AgentConversationItemView
          conversationId={conversationId}
          item={{ event, type: 'event' }}
          streamingMessageId={event.id}
        />
      );
      const reference = render(<ReferenceMarkdown kind="assistant-streaming" text="" />);

      let streamed = '';
      let prefixSum = 0;
      let observedWork = 0;
      const fullChunks = chunksOf(testCase.finalText, testCase.kind === 'multi-block' ? 11 : 13);
      fullChunks.forEach((chunk, index) => {
        streamed += chunk;
        prefixSum += streamed.length;
        markdownRenderLog.chars = 0;
        setAssistantStreamingText(conversationId, event.id, streamed);
        observedWork += markdownRenderLog.chars;
        if (index % 4 === 0 || index === fullChunks.length - 1) {
          reference.rerender(<ReferenceMarkdown kind="assistant-streaming" text={streamed} />);
          expect(markdownHtml(view.container)).toBe(markdownHtml(reference.container));
        }
      });

      const work = getMarkdownWorkCount();
      const totalLength = testCase.finalText.length;
      expect(prefixSum).toBeGreaterThan(totalLength * 15);
      if (testCase.kind === 'open-fence') {
        expect(observedWork).toBe(0);
        expect(work).toBeGreaterThan(0);
      }
      expect(Math.max(work, observedWork)).toBeLessThan(totalLength * 8);

      clearAssistantStreamingText(conversationId);
      view.unmount();
      reference.unmount();
    }
  });

  it('resets incremental state on replacements, truncation, row changes, completion, and unmount', () => {
    const conversationId = 'stream-lifecycle';
    const event = createAssistantMessage('Alpha paragraph.\n\nBeta paragraph.');
    const view = render(
      <AgentConversationItemView
        conversationId={conversationId}
        item={{ event, type: 'event' }}
        streamingMessageId={event.id}
      />
    );
    const reference = render(<ReferenceMarkdown kind="assistant-streaming" text="" />);

    const expectStreamingMatch = (text: string): void => {
      setAssistantStreamingText(conversationId, event.id, text);
      reference.rerender(<ReferenceMarkdown kind="assistant-streaming" text={text} />);
      expect(markdownHtml(view.container)).toBe(markdownHtml(reference.container));
    };

    expectStreamingMatch('Alpha paragraph.');
    expectStreamingMatch('Alpha paragraph.\n\nBeta');
    const firstParagraph = view.container.querySelector('p');
    expectStreamingMatch('Alpha paragraph.\n\nBeta paragraph.');
    expect(view.container.querySelector('p')).toBe(firstParagraph);

    // Non-append replacement and truncation.
    expectStreamingMatch('Replacement text');
    expectStreamingMatch('Rep');

    // Event change.
    const nextEvent = createAssistantMessage('Event two text');
    view.rerender(
      <AgentConversationItemView
        conversationId={conversationId}
        item={{ event: nextEvent, type: 'event' }}
        streamingMessageId={nextEvent.id}
      />
    );
    setAssistantStreamingText(conversationId, nextEvent.id, 'Event two');
    reference.rerender(<ReferenceMarkdown kind="assistant-streaming" text="Event two" />);
    expect(markdownHtml(view.container)).toBe(markdownHtml(reference.container));

    // Conversation change.
    const otherConversationId = 'stream-lifecycle-other';
    const otherEvent = createAssistantMessage('Other conversation');
    view.rerender(
      <AgentConversationItemView
        conversationId={otherConversationId}
        item={{ event: otherEvent, type: 'event' }}
        streamingMessageId={otherEvent.id}
      />
    );
    setAssistantStreamingText(otherConversationId, otherEvent.id, 'Other');
    reference.rerender(<ReferenceMarkdown kind="assistant-streaming" text="Other" />);
    expect(markdownHtml(view.container)).toBe(markdownHtml(reference.container));

    // Stream completion discards incremental state and keeps paragraph DOM.
    const paragraphBeforeFinish = view.container.querySelector('p');
    act(() => {
      streamingStore.set(streamingAssistantTextAtomFamily(otherConversationId), undefined);
    });
    view.rerender(
      <AgentConversationItemView
        conversationId={otherConversationId}
        item={{ event: otherEvent, type: 'event' }}
        streamingMessageId={undefined}
      />
    );
    reference.rerender(<ReferenceMarkdown kind="assistant-finalized" text="Other conversation" />);
    expect(markdownHtml(view.container)).toBe(markdownHtml(reference.container));
    expect(view.container.querySelector('p')).toBe(paragraphBeforeFinish);

    // Unmount and remount starts fresh.
    view.unmount();
    const remounted = render(
      <AgentConversationItemView
        conversationId={otherConversationId}
        item={{ event: otherEvent, type: 'event' }}
        streamingMessageId={otherEvent.id}
      />
    );
    setAssistantStreamingText(otherConversationId, otherEvent.id, 'Other conversation');
    reference.rerender(<ReferenceMarkdown kind="assistant-streaming" text="Other conversation" />);
    expect(markdownHtml(remounted.container)).toBe(markdownHtml(reference.container));
    remounted.unmount();
    reference.unmount();
    clearAssistantStreamingText(conversationId);
    clearAssistantStreamingText(otherConversationId);
  });

  it('keeps streaming code blocks expanded and finalizes into collapsible blocks', () => {
    const conversationId = 'stream-code';
    const codeText = [
      '```ts',
      ...Array.from({ length: 20 }, (_, index) => `const line${index} = ${index};`),
      '```',
    ].join('\n');
    const event = createAssistantMessage(codeText);
    const view = render(
      <AgentConversationItemView
        conversationId={conversationId}
        item={{ event, type: 'event' }}
        streamingMessageId={event.id}
      />
    );
    const reference = render(<ReferenceMarkdown kind="assistant-streaming" text="" />);

    let streamed = '';
    for (const chunk of chunksOf(codeText, 19)) {
      streamed += chunk;
      setAssistantStreamingText(conversationId, event.id, streamed);
      reference.rerender(<ReferenceMarkdown kind="assistant-streaming" text={streamed} />);
      expect(markdownHtml(view.container)).toBe(markdownHtml(reference.container));
    }
    expect(view.container.textContent).not.toContain('Show more');

    clearAssistantStreamingText(conversationId);
    view.rerender(
      <AgentConversationItemView
        conversationId={conversationId}
        item={{ event, type: 'event' }}
        streamingMessageId={undefined}
      />
    );
    reference.rerender(<ReferenceMarkdown kind="assistant-finalized" text={codeText} />);
    expect(markdownHtml(view.container)).toBe(markdownHtml(reference.container));
    expect(view.container.textContent).toContain('Show more (20 lines)');
    reference.unmount();
    fireEvent.click(view.getByRole('button', { name: /Show more/u }));
    expect(view.container.textContent).toContain('Show less');
    expect(view.container.textContent).toContain('const line19 = 19;');

    view.unmount();
  });

  it('bounds render cache entries, bytes, and TTL, and recomputes correctly after invalidation', () => {
    const cache = new BoundedMarkdownRenderCache<string>(2, 10, 100);
    cache.set('a', 'A', 4, 0);
    cache.set('b', 'B', 4, 0);
    expect(cache.get('a', 50)).toBe('A');
    cache.set('c', 'C', 4, 0);
    expect(cache.get('b', 0)).toBeUndefined();
    expect(cache.get('a', 50)).toBe('A');
    expect(cache.get('a', 150)).toBeUndefined();
    cache.set('too-large', 'X', 11, 0);
    expect(cache.get('too-large', 0)).toBeUndefined();
    cache.set('d', 'D', 7, 0);
    cache.set('e', 'E', 7, 0);
    expect(cache.bytes).toBeLessThanOrEqual(10);
    expect(cache.size).toBeLessThanOrEqual(2);
    cache.set('prefix:1', '1', 1, 0);
    cache.set('prefix:2', '2', 1, 0);
    expect(cache.size).toBe(2);
    cache.deletePrefix('prefix:');
    expect(cache.size).toBe(0);
    expect(cache.bytes).toBe(0);
    cache.clear();
    expect(cache.size).toBe(0);

    const conversationId = 'stream-cache';
    const event = createAssistantMessage('Cache paragraph words here');
    const view = render(
      <AgentConversationItemView
        conversationId={conversationId}
        item={{ event, type: 'event' }}
        streamingMessageId={event.id}
      />
    );
    const reference = render(<ReferenceMarkdown kind="assistant-streaming" text="" />);

    setAssistantStreamingText(conversationId, event.id, 'Cache paragraph');
    reference.rerender(<ReferenceMarkdown kind="assistant-streaming" text="Cache paragraph" />);
    expect(markdownHtml(view.container)).toBe(markdownHtml(reference.container));

    invalidateMarkdownRenderCache();
    expect(markdownRenderCache.size).toBe(0);

    invalidateMarkdownRenderCache();
    for (let index = 0; index < 1024; index += 1) {
      markdownRenderCache.set(`filler:${index}`, 'x', 1);
    }
    expect(markdownRenderCache.size).toBe(1024);

    setAssistantStreamingText(conversationId, event.id, 'Cache paragraph words here');
    reference.rerender(
      <ReferenceMarkdown kind="assistant-streaming" text="Cache paragraph words here" />
    );
    expect(markdownHtml(view.container)).toBe(markdownHtml(reference.container));
    expect(markdownRenderCache.size).toBeLessThanOrEqual(1024);
    expect(markdownRenderCache.bytes).toBeLessThanOrEqual(8_000_000);
    expect(markdownRenderCache.get('filler:0')).toBeUndefined();

    view.unmount();
    reference.unmount();
    clearAssistantStreamingText(conversationId);
    invalidateMarkdownRenderCache();
  });

  it('invalidates finalized row cache entries on unmount and conversation eviction', () => {
    invalidateMarkdownRenderCache();
    const conversationId = 'stream-finalized-cache';
    const event = createAssistantMessage('Paragraph one.\n\nParagraph two.');
    const view = render(
      <AgentConversationItemView conversationId={conversationId} item={{ event, type: 'event' }} />
    );
    expect(markdownRenderCache.size).toBeGreaterThan(0);
    view.unmount();
    expect(markdownRenderCache.size).toBe(0);

    const evictedView = render(
      <AgentConversationItemView conversationId={conversationId} item={{ event, type: 'event' }} />
    );
    expect(markdownRenderCache.size).toBeGreaterThan(0);
    act(() => {
      evictConversationAtoms(conversationId);
    });
    expect(markdownRenderCache.size).toBe(0);
    evictedView.unmount();
    invalidateMarkdownRenderCache();
  });

  it('stops writing row cache entries once a streaming row exceeds row bounds', () => {
    invalidateMarkdownRenderCache();
    const conversationId = 'stream-over-limit';
    const finalText = Array.from({ length: 900 }, (_, index) => `Paragraph ${index}.`).join('\n\n');
    const event = createAssistantMessage('');
    setAssistantStreamingText(conversationId, event.id, '');
    const view = render(
      <AgentConversationItemView
        conversationId={conversationId}
        item={{ event, type: 'event' }}
        streamingMessageId={event.id}
      />
    );

    const chunks = chunksOf(finalText, 5000);
    let streamed = chunks[0] ?? '';
    setAssistantStreamingText(conversationId, event.id, streamed);
    const sizeAfterFirstChunk = markdownRenderCache.size;
    expect(sizeAfterFirstChunk).toBeGreaterThan(0);

    streamed += chunks[1] ?? '';
    setAssistantStreamingText(conversationId, event.id, streamed);
    const sizeAfterLimit = markdownRenderCache.size;
    expect(sizeAfterLimit).toBe(sizeAfterFirstChunk);

    streamed += chunks[2] ?? '';
    setAssistantStreamingText(conversationId, event.id, streamed);
    expect(markdownRenderCache.size).toBe(sizeAfterLimit);
    expect(markdownRenderCache.bytes).toBeLessThanOrEqual(8_000_000);

    view.unmount();
    clearAssistantStreamingText(conversationId);
    invalidateMarkdownRenderCache();
  });
});
