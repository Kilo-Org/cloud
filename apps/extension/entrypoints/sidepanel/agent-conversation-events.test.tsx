/* eslint-disable max-expects, jsx-no-new-object-as-prop, max-lines -- test rendering helpers and fixture assertions */
// @vitest-environment jsdom

import { describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render } from '@testing-library/react';
import type { ReactElement } from 'react';
import type { Options as ReactMarkdownOptions } from 'react-markdown';
import { getDefaultStore } from 'jotai';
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
import {
  STREAMING_MARKDOWN_CACHE_MAX_SEGMENTS,
  STREAMING_MARKDOWN_CACHE_TTL_MS,
} from './streaming-markdown';

const markdownProbe = vi.hoisted(() => ({ inputs: [] as string[] }));

// eslint-disable-next-line vitest/prefer-import-in-mock, jest/no-untyped-mock-factory
vi.mock('react-markdown', async importOriginal => {
  const actual = await importOriginal<{
    readonly default: (props: Readonly<ReactMarkdownOptions>) => ReactElement;
  }>();
  const { createElement } = await import('react');
  const ActualMarkdown = actual.default;

  return {
    ...actual,
    default: (props: Readonly<ReactMarkdownOptions>) => {
      const { children } = props;
      markdownProbe.inputs.push(children ?? '');
      return createElement(ActualMarkdown, props);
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

describe('streaming markdown rendering', () => {
  const containerText = (container: HTMLElement): string => container.textContent ?? '';

  const getThinkingHtml = (container: HTMLElement): string =>
    container.querySelector('details .agent-message-markdown')?.innerHTML ?? '';

  const renderStreamingAssistant = (initialText: string) => {
    const event = createAssistantMessage(initialText);
    const conversationId = `conversation-stream-${event.id}`;
    const store = getDefaultStore();
    const setText = (text: string) => {
      act(() => {
        store.set(streamingAssistantTextAtomFamily(conversationId), {
          eventId: event.id,
          text,
        });
      });
    };

    store.set(streamingAssistantTextAtomFamily(conversationId), {
      eventId: event.id,
      text: initialText,
    });

    const view = render(
      <AgentConversationItemView
        conversationId={conversationId}
        item={{ event, type: 'event' }}
        streamingMessageId={event.id}
      />
    );

    return { ...view, conversationId, event, setText, store };
  };

  const renderBaseline = (text: string): string => {
    const baseline = render(
      <AgentConversationItemView item={{ event: createAssistantMessage(text), type: 'event' }} />
    );
    const html = baseline.container.querySelector('.agent-message-markdown')?.innerHTML ?? '';
    baseline.unmount();
    return html;
  };

  const getStreamingHtml = (container: HTMLElement): string =>
    container.querySelector('.agent-message-markdown')?.innerHTML ?? '';

  it('matches full rendering at every streamed prefix across GFM and block boundaries', () => {
    const cases = [
      '# Heading\n\n- [x] Done\n- [ ] Todo\n\n| A | B |\n| - | - |\n| 1 | 2 |\n\n~~old~~ **new**\n',
      'Intro paragraph.\n\n```ts\nconst a = 1;\n\nconst b = 2;\n```\n\nAfter code.\n',
      '- first\n\n  continued paragraph\n\n- second\n\nParagraph after list.\n',
      'Visit [Example](https://example.test/path) and ![Image](https://example.test/pixel.png).\n\nNext paragraph.\n',
      'See [the docs][docs].\n\nOther paragraph.\n\n[docs]: https://example.test/docs\n',
      'Claim[^1].\n\nMore text.\n\n[^1]: Footnote detail.\n',
      '- ```ts\n  const value = 1;\n  ```\n\nAfter list code.\n',
      '- > ```\n  > code\n\n- next\n',
      '- outer\n  - inner\n  ```\n  code\n  ```\n\n- next\n',
      '10. ```ts\n    const value = 1;\n    ```\n\nAfter longer marker.\n',
      '```\n> ```\nstill code\n```\n\nAfter quoted-looking line.\n',
      '> ```\n> code\n> ```\n\nAfter blockquote code.\n',
      '- item\n\n      ```\n      code\n      ```\n\nAfter indented list content.\n',
      '    first\n\n \tsecond\n\nAfter tab continuation.\n',
      '# Heading\n    code\n\n    more\n\nAfter heading code.\n',
      'Paragraph.\n```\ncode\n```\n    indented\n\n    more\n\nAfter fence code.\n',
      '- > [nested]: https://example.test/nested\n\nSee [nested].\n',
      'See [multi].\n\n[multi\nline]: https://example.test/multi\n',
      '<https://example.test/autolink>\n\nAfter autolink.\n',
    ];

    for (const text of cases) {
      const view = renderStreamingAssistant('');

      for (let end = 4; end < text.length; end += 4) {
        const prefix = text.slice(0, end);
        view.setText(prefix);
        expect(getStreamingHtml(view.container)).toBe(renderBaseline(prefix));
      }

      view.setText(text);
      expect(getStreamingHtml(view.container)).toBe(renderBaseline(text));
      view.unmount();
    }
  });

  it('matches full rendering for streamed thinking text', () => {
    const event = createThinkingBlock('');
    const conversationId = `conversation-thinking-${event.id}`;
    const store = getDefaultStore();
    const fullText = 'First thought.\n\n- point one\n- point two\n\n```\ncode\n```\n';

    const view = render(
      <AgentConversationItemView
        conversationId={conversationId}
        item={{ event, type: 'event' }}
        streamingThinkingMessageId={event.id}
      />
    );

    for (let end = 5; end <= fullText.length; end += 5) {
      const prefix = fullText.slice(0, end);
      act(() => {
        store.set(streamingThinkingTextAtomFamily(conversationId), {
          eventId: event.id,
          text: prefix,
        });
      });
      const streamingHtml = getThinkingHtml(view.container);
      const baseline = render(
        <AgentConversationItemView item={{ event: createThinkingBlock(prefix), type: 'event' }} />
      );
      const baselineHtml = getThinkingHtml(baseline.container);
      baseline.unmount();
      expect(streamingHtml).toBe(baselineHtml);
    }

    expect(view.container.querySelector('summary')?.textContent).toBe('thinking');
    view.unmount();
  });

  it('resets incremental state for replacement and finalization', () => {
    const firstText = 'First paragraph.\n\nSecond paragraph.\n';
    const view = renderStreamingAssistant(firstText);

    view.setText('A replacement that is not an append.\n\nWith another block.\n');
    expect(getStreamingHtml(view.container)).toBe(
      renderBaseline('A replacement that is not an append.\n\nWith another block.\n')
    );

    view.setText('A replacement that is not an append.\n\nWith another block.\n\nFinal block.\n');
    expect(getStreamingHtml(view.container)).toBe(
      renderBaseline(
        'A replacement that is not an append.\n\nWith another block.\n\nFinal block.\n'
      )
    );

    const finalText = 'A replacement that is not an append.\n\nWith another block.\n\nFinal block.';
    view.rerender(
      <AgentConversationItemView
        conversationId={view.conversationId}
        item={{ event: { ...view.event, text: finalText }, type: 'event' }}
      />
    );
    expect(getStreamingHtml(view.container)).toBe(renderBaseline(finalText));
    view.unmount();
  });

  it('expands code while streaming and collapses long code after finalization', () => {
    const codeLines = Array.from(
      { length: 20 },
      (_unused, index) => `const value${index} = ${index};`
    );
    const text = `\`\`\`ts\n${codeLines.join('\n')}\n\`\`\`\n`;
    const view = renderStreamingAssistant(text);

    expect(view.container.querySelector('button')).toBeNull();
    expect(view.container.textContent).toContain('const value19 = 19;');

    view.rerender(
      <AgentConversationItemView
        conversationId={view.conversationId}
        item={{ event: { ...view.event, text }, type: 'event' }}
      />
    );

    expect(view.container.querySelector('button')?.textContent).toContain('Show more');
    expect(view.container.textContent).not.toContain('const value19 = 19;');
    view.unmount();
  });

  it('expires cached incremental state after inactivity without truncating output', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));

    try {
      const firstText = 'Completed preface.\n\nActive paragraph.\n';
      const view = renderStreamingAssistant(firstText);

      vi.advanceTimersByTime(STREAMING_MARKDOWN_CACHE_TTL_MS + 1);
      markdownProbe.inputs.length = 0;

      const updatedText = `${firstText}More content after inactivity.\n`;
      view.setText(updatedText);
      expect(markdownProbe.inputs.some(input => input.includes('Completed preface.'))).toBe(true);
      expect(getStreamingHtml(view.container)).toBe(renderBaseline(updatedText));
      view.unmount();
    } finally {
      vi.useRealTimers();
    }
  });

  it('renders the complete text after the incremental cache overflows its byte budget', () => {
    const largePrefix = `${'A'.repeat(270_000)}\n\nSecond block.\n`;
    const view = renderStreamingAssistant(largePrefix);

    expect(view.container.textContent?.length).toBeGreaterThan(270_000);
    expect(view.container.textContent).toContain('Second block.');

    const updatedText = `${largePrefix}Final tail marker.\n`;
    view.setText(updatedText);
    expect(view.container.textContent).toContain('Final tail marker.');
    expect(view.container.textContent?.length).toBeGreaterThan(270_000);
    view.unmount();
  });

  it('bounds the number of committed segments while preserving complete output', () => {
    const text = Array.from(
      { length: STREAMING_MARKDOWN_CACHE_MAX_SEGMENTS + 5 },
      (_unused, index) => `Block ${index}.\n\n`
    ).join('');
    const view = renderStreamingAssistant('');
    markdownProbe.inputs.length = 0;

    view.setText(text);

    expect(view.container.textContent).toContain(
      `Block ${STREAMING_MARKDOWN_CACHE_MAX_SEGMENTS + 4}.`
    );
    expect(markdownProbe.inputs.some(input => input === text)).toBe(true);
    view.unmount();
  });

  it('uses incremental rendering when event text streams without a conversation atom', () => {
    const firstBlock = 'Completed cloud preface.';
    const event = createAssistantMessage(`${firstBlock}\n`);
    const view = render(
      <AgentConversationItemView item={{ event, type: 'event' }} streamingMessageId={event.id} />
    );
    const secondText = `${firstBlock}\n\nSecond cloud block.\n`;

    view.rerender(
      <AgentConversationItemView
        item={{ event: { ...event, text: secondText }, type: 'event' }}
        streamingMessageId={event.id}
      />
    );
    markdownProbe.inputs.length = 0;
    view.rerender(
      <AgentConversationItemView
        item={{
          event: { ...event, text: `${secondText}Second cloud block continues.\n` },
          type: 'event',
        }}
        streamingMessageId={event.id}
      />
    );

    expect(markdownProbe.inputs.every(input => !input.includes(firstBlock))).toBe(true);
    expect(containerText(view.container)).toContain('Second cloud block continues.');
    view.unmount();
  });

  it('keeps incremental rendering after partial autolinks and inline HTML', () => {
    const firstBlock = 'Completed prefix.';
    const autolink = '<https://example.test/autolink>';
    const inlineHtml = '<a href="https://example.test">inline</a>';
    const view = renderStreamingAssistant('');
    view.setText(`${firstBlock}\n\n<https`);
    view.setText(`${firstBlock}\n\n${autolink}\n\n<a`);
    const completed = `${firstBlock}\n\n${autolink}\n\n${inlineHtml}\n\nSecond block.\n`;
    view.setText(completed);
    markdownProbe.inputs.length = 0;

    view.setText(`${completed}Second block continues.\n`);

    expect(markdownProbe.inputs.length).toBeGreaterThan(0);
    expect(markdownProbe.inputs.every(input => !input.includes(firstBlock))).toBe(true);
    expect(markdownProbe.inputs.every(input => !input.includes(autolink))).toBe(true);
    expect(containerText(view.container)).toContain('Second block continues.');
    view.unmount();
  });

  it('does not reparse completed blocks while later blocks and a long fence grow', () => {
    const firstBlock = 'Completed first block.';
    const view = renderStreamingAssistant('');
    view.setText(`${firstBlock}\n`);
    view.setText(`${firstBlock}\n\n`);
    view.setText(`${firstBlock}\n\nSecond block.\n`);

    expect(markdownProbe.inputs.some(input => input.includes(firstBlock))).toBe(true);
    markdownProbe.inputs.length = 0;

    let text = `${firstBlock}\n\nSecond block.\n`;
    const secondUpdates = [
      'Second block continues.\n',
      'Second block continues with more words.\n',
      'Third line.\n',
    ];
    for (const line of secondUpdates) {
      text += line;
      view.setText(text);
    }

    expect(containerText(view.container)).toContain('Third line.');
    expect(markdownProbe.inputs.every(input => !input.includes(firstBlock))).toBe(true);

    markdownProbe.inputs.length = 0;
    text += '\n```ts\n';
    view.setText(text);
    for (let index = 0; index <= 10; index += 1) {
      text += `const value${index} = ${index};\n`;
      view.setText(text);
    }
    text += '\n';
    view.setText(text);
    for (let index = 11; index < 30; index += 1) {
      text += `const value${index} = ${index};\n`;
      view.setText(text);
    }
    text += '```\n\nAfter fence paragraph.\n';
    view.setText(text);

    expect(containerText(view.container)).toContain('After fence paragraph.');
    expect(markdownProbe.inputs.every(input => !input.includes(firstBlock))).toBe(true);
    expect(markdownProbe.inputs.some(input => input.includes('const value29 = 29;'))).toBe(true);

    markdownProbe.inputs.length = 0;
    view.setText(`${text}After fence paragraph continues.\n`);
    expect(markdownProbe.inputs.every(input => !input.includes('const value0 = 0;'))).toBe(true);
    expect(containerText(view.container)).toContain('After fence paragraph continues.');
    view.unmount();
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
