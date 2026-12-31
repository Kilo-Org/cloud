/* eslint-disable max-lines -- Shared tool panel and per-state mappers for both conversation renderers */
/* eslint-disable import/max-dependencies -- Streaming row components read the per-conversation streaming atoms alongside the shared event renderers */
import { atom, useAtomValue } from 'jotai';
import type { Atom } from 'jotai';
import { Loader2 } from 'lucide-react';
import type { JSX, ReactNode } from 'react';
import { isValidElement, memo } from 'react';
import type { Components } from 'react-markdown';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { StreamingMarkdown } from './streaming-markdown';
import type {
  AgentConversationEvent,
  ConversationErrorEvent,
  GroupedConversationItem,
} from '@/src/shared/agent-conversation';
import { BROWSER_TOOL_CONTRACT, toKiloBrowserToolName } from '@/src/shared/browser-tool-contract';
import { SUMMARY_PREFIX } from '@/src/shared/agent-context-compaction';
import { getViewportScreenshotDataUrl } from '@/src/shared/agent-tool-output';
import { CollapsibleCodeBlock } from './collapsible-code-block';
import { ErrorNotice } from './error-notice';
import type { StreamingTextState } from './agent-chat-atoms';
import {
  streamingAssistantTextAtomFamily,
  streamingThinkingTextAtomFamily,
} from './agent-chat-atoms';

// Hoisted so the array reference is stable (react-perf) across renders.
const remarkPlugins = [remarkGfm];

// Finalized rows subscribe here so every message keeps the same component tree.
// The streaming-to-finalized transition only swaps its source.
const emptyStreamingTextAtom = atom<StreamingTextState | undefined>();

interface RenderedStreamingText {
  readonly isStreaming: boolean;
  readonly text: string;
}

const useRenderedStreamingText = ({
  eventId,
  fallbackIsStreaming,
  fallbackText,
  streamingAtom,
}: {
  eventId: string;
  fallbackIsStreaming: boolean;
  fallbackText: string;
  streamingAtom: Atom<StreamingTextState | undefined> | undefined;
}): RenderedStreamingText => {
  const streaming = useAtomValue(streamingAtom ?? emptyStreamingTextAtom);
  const atomIsStreaming = streaming !== undefined && streaming.eventId === eventId;
  const isStreaming = streamingAtom === undefined ? fallbackIsStreaming : atomIsStreaming;

  return { isStreaming, text: atomIsStreaming ? streaming.text : fallbackText };
};

/*
 * A `kilo_browser_*` call renders under its Playwright MCP title, so the panel
 * reads like a Playwright MCP client; every other tool keeps its own name.
 */
const browserToolTitleByKiloName = new Map(
  BROWSER_TOOL_CONTRACT.map(entry => [toKiloBrowserToolName(entry.name), entry.title])
);
const getToolTitle = (name: string): string => browserToolTitleByKiloName.get(name) ?? name;

const extractCodeText = (codeChildren: unknown): string | undefined => {
  // oxlint-disable-next-line anti-slop/no-runtime-typeof -- Walks react-markdown's ReactNode children tree, not a parseable data contract.
  if (typeof codeChildren === 'string') {
    return codeChildren;
  }

  if (
    Array.isArray(codeChildren) &&
    // oxlint-disable-next-line anti-slop/no-runtime-typeof -- Walks react-markdown's ReactNode children tree, not a parseable data contract.
    codeChildren.every(part => typeof part === 'string')
  ) {
    return codeChildren.join('');
  }

  return undefined;
};

const asNodeList = (children: ReactNode): readonly unknown[] => {
  if (Array.isArray(children)) {
    return children;
  }

  return [children];
};

const extractCodeChild = (
  children: ReactNode
): { readonly className: string | undefined; readonly code: string } | undefined => {
  for (const child of asNodeList(children)) {
    // oxlint-disable-next-line anti-slop/no-runtime-typeof -- Walks a ReactNode children tree, not a parseable data contract.
    if (child === null || typeof child !== 'object') {
      // Skip non-element children (text nodes, null).
    } else if (
      isValidElement<{ children?: unknown; className?: string }>(child) &&
      child.type === 'code'
    ) {
      const code = extractCodeText(child.props.children);

      if (code === undefined) {
        return undefined;
      }

      return { className: child.props.className, code };
    }
  }

  return undefined;
};

// The side panel is a document: an in-place navigation would replace the conversation, so only web and mail links render as links and they always open elsewhere.
const allowedLinkHrefPattern = /^(?:https?:|mailto:)/iu;

const MarkdownLink: Components['a'] = ({ children, href }) =>
  href !== undefined && allowedLinkHrefPattern.test(href) ? (
    <a href={href} rel="noopener noreferrer" target="_blank">
      {children}
    </a>
  ) : (
    <span>{children}</span>
  );

// Markdown images would trigger zero-click cross-origin GET requests, so never emit an <img> for them.
const MarkdownImage: Components['img'] = () => null;

// Hoisted so the object reference is stable (react-perf) across renders.
const linkMarkdownComponents: Components = {
  // eslint-disable-next-line id-length -- react-markdown keys its component map by HTML element name.
  a: MarkdownLink,
  img: MarkdownImage,
};

const createAssistantMarkdownComponents = (forceExpanded: boolean): Components => ({
  // eslint-disable-next-line id-length -- react-markdown keys its component map by HTML element name.
  a: MarkdownLink,
  img: MarkdownImage,
  pre: ({ children }) => {
    const extracted = extractCodeChild(children);

    if (extracted === undefined) {
      return <pre>{children}</pre>;
    }

    return (
      <CollapsibleCodeBlock
        code={extracted.code}
        forceExpanded={forceExpanded}
        languageClassName={extracted.className}
      />
    );
  },
});

// Hoisted so the object reference is stable (react-perf) across renders.
const assistantMarkdownComponentsStreaming = createAssistantMarkdownComponents(true);
const assistantMarkdownComponentsFinalized = createAssistantMarkdownComponents(false);

const formatToolValue = (value: unknown): string => {
  // oxlint-disable-next-line anti-slop/no-runtime-typeof -- Formats an arbitrary tool-result value by its JS runtime type; no fixed data contract to parse against.
  if (typeof value === 'string') {
    return value;
  }

  if (
    // oxlint-disable-next-line anti-slop/no-runtime-typeof -- Formats an arbitrary tool-result value by its JS runtime type; no fixed data contract to parse against.
    typeof value === 'number' ||
    // oxlint-disable-next-line anti-slop/no-runtime-typeof -- Formats an arbitrary tool-result value by its JS runtime type; no fixed data contract to parse against.
    typeof value === 'boolean' ||
    // oxlint-disable-next-line anti-slop/no-runtime-typeof -- Formats an arbitrary tool-result value by its JS runtime type; no fixed data contract to parse against.
    typeof value === 'bigint' ||
    value === null
  ) {
    return String(value);
  }

  if (value === undefined) {
    return 'undefined';
  }

  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return 'Unserializable result';
  }
};

const formatToolArguments = (toolArguments: Record<string, unknown>): string | undefined =>
  Object.keys(toolArguments).length === 0 ? undefined : formatToolValue(toolArguments);

const MessageFrame = ({
  children,
  isUser,
}: {
  children: ReactNode;
  isUser: boolean;
}): JSX.Element => (
  <div className={isUser ? 'flex justify-end' : 'flex justify-start'}>
    <div
      className={
        isUser
          ? 'max-w-[88%] rounded-lg border border-border bg-surface-raised px-3 py-2 text-sm leading-5 text-foreground'
          : 'max-w-[88%] rounded-lg px-3 py-2 text-sm leading-5 text-foreground'
      }
    >
      {children}
    </div>
  </div>
);

const MessageMarkdown = ({
  components,
  eventId,
  isStreaming,
  streamingAtom,
  text,
}: {
  components: Components;
  eventId: string;
  isStreaming: boolean;
  streamingAtom?: Atom<StreamingTextState | undefined> | undefined;
  text: string;
}): JSX.Element => {
  const rendered = useRenderedStreamingText({
    eventId,
    fallbackIsStreaming: isStreaming,
    fallbackText: text,
    streamingAtom,
  });

  return (
    <div className="agent-message-markdown">
      <StreamingMarkdown
        components={components}
        eventId={eventId}
        isStreaming={rendered.isStreaming}
        text={rendered.text}
      />
    </div>
  );
};

const MessageEvent = ({
  conversationId,
  event,
  streamingMessageId,
}: {
  conversationId?: string | undefined;
  event: Extract<AgentConversationEvent, { readonly type: 'message' }>;
  streamingMessageId?: string | undefined;
}): JSX.Element => {
  const isStreaming = event.id === streamingMessageId;
  const isUser = event.role === 'user';
  const isStreamingAssistant = !isUser && isStreaming && conversationId !== undefined;
  const assistantComponents = isStreaming
    ? assistantMarkdownComponentsStreaming
    : assistantMarkdownComponentsFinalized;
  const components = isUser ? linkMarkdownComponents : assistantComponents;

  return (
    <MessageFrame isUser={isUser}>
      <MessageMarkdown
        components={components}
        eventId={event.id}
        isStreaming={!isUser && isStreaming}
        streamingAtom={
          isStreamingAssistant ? streamingAssistantTextAtomFamily(conversationId) : undefined
        }
        text={event.text}
      />
    </MessageFrame>
  );
};

const CompactionSummaryEvent = ({
  event,
}: {
  event: Extract<AgentConversationEvent, { readonly type: 'compaction-summary' }>;
}): JSX.Element => (
  <div className="flex justify-start">
    <div className="max-w-[88%] rounded-lg px-3 py-2 text-sm leading-5 text-foreground">
      <div className="agent-message-markdown">
        <ReactMarkdown
          components={assistantMarkdownComponentsFinalized}
          remarkPlugins={remarkPlugins}
        >
          {event.text.startsWith(SUMMARY_PREFIX) ? event.text : `${SUMMARY_PREFIX}${event.text}`}
        </ReactMarkdown>
      </div>
    </div>
  </div>
);

const ThinkingDetails = ({ children }: { children: ReactNode }): JSX.Element => (
  <details className="group rounded-lg border border-border bg-surface-inset px-3 py-2">
    <summary className="cursor-pointer list-none text-xs font-semibold text-foreground-muted outline-none transition hover:text-foreground focus-visible:ring-2 focus-visible:ring-brand-primary-ring focus-visible:ring-offset-2 focus-visible:ring-offset-surface-background">
      thinking
    </summary>
    <div className="agent-message-markdown mt-2 text-xs leading-5 text-foreground-muted">
      {children}
    </div>
  </details>
);

const ThinkingMarkdown = ({
  eventId,
  isStreaming,
  streamingAtom,
  text,
}: {
  eventId: string;
  isStreaming: boolean;
  streamingAtom?: Atom<StreamingTextState | undefined> | undefined;
  text: string;
}): JSX.Element => {
  const rendered = useRenderedStreamingText({
    eventId,
    fallbackIsStreaming: isStreaming,
    fallbackText: text,
    streamingAtom,
  });

  return (
    <StreamingMarkdown
      components={linkMarkdownComponents}
      eventId={eventId}
      isStreaming={rendered.isStreaming}
      text={rendered.text}
    />
  );
};

const ThinkingEvent = ({
  conversationId,
  event,
  streamingThinkingMessageId,
}: {
  conversationId?: string | undefined;
  event: Extract<AgentConversationEvent, { readonly type: 'thinking' }>;
  streamingThinkingMessageId?: string | undefined;
}): JSX.Element => {
  const isStreamingThinking =
    conversationId !== undefined && event.id === streamingThinkingMessageId;

  return (
    <ThinkingDetails>
      <ThinkingMarkdown
        eventId={event.id}
        isStreaming={isStreamingThinking}
        streamingAtom={
          isStreamingThinking ? streamingThinkingTextAtomFamily(conversationId) : undefined
        }
        text={event.text}
      />
    </ThinkingDetails>
  );
};

const ToolExchangePanel = ({
  argumentsText,
  imageDataUrl,
  imageAlt,
  resultText,
  status,
  subtitle,
  title,
}: {
  /** Rendered under "Arguments". Omit to hide the block. */
  argumentsText?: string | undefined;
  imageDataUrl?: string | undefined;
  imageAlt: string;
  /** Rendered under "Result" or "Error". Omit while the tool still runs. */
  resultText?: string | undefined;
  status: 'completed' | 'failed' | 'running';
  /** The tab or server the call acted on. Omit when it says nothing the user needs. */
  subtitle?: string | undefined;
  title: string;
}): JSX.Element => {
  const isSuccessful = status !== 'failed';

  const panelClassName = isSuccessful
    ? 'group min-w-0 rounded-lg border border-border bg-surface-inset px-3 py-2'
    : 'group min-w-0 rounded-lg border border-status-red-500 bg-diff-delete-surface px-3 py-2';
  const titleClassName = isSuccessful
    ? 'text-xs font-semibold text-foreground'
    : 'text-xs font-semibold text-status-red-300';
  const tabClassName = isSuccessful
    ? 'text-xs text-foreground-subtle'
    : 'text-xs text-status-red-400';
  const codeLabelClassName = isSuccessful
    ? 'text-xs font-medium text-foreground-muted'
    : 'text-xs font-medium text-status-red-400';
  const codeBlockClassName = isSuccessful
    ? 'mt-1 max-h-28 min-w-0 overflow-x-hidden overflow-y-auto whitespace-pre-wrap break-words font-mono text-xs leading-4 text-foreground-muted'
    : 'mt-1 max-h-28 min-w-0 overflow-x-hidden overflow-y-auto whitespace-pre-wrap break-words font-mono text-xs leading-4 text-status-red-300/80';
  const resultLabelClassName = isSuccessful
    ? 'text-xs font-medium text-foreground-muted'
    : 'text-xs font-medium text-status-red-300';
  const resultBlockClassName = isSuccessful
    ? 'mt-1 max-h-28 min-w-0 overflow-x-hidden overflow-y-auto whitespace-pre-wrap break-words font-mono text-xs leading-4 text-foreground-muted'
    : 'mt-1 max-h-28 min-w-0 overflow-x-hidden overflow-y-auto whitespace-pre-wrap break-words font-mono text-xs leading-4 text-status-red-300/80';

  return (
    <details className={panelClassName}>
      <summary className="flex cursor-pointer list-none items-center justify-between gap-2 outline-none transition focus-visible:ring-2 focus-visible:ring-brand-primary-ring focus-visible:ring-offset-2 focus-visible:ring-offset-surface-background">
        <span className={titleClassName}>
          {status === 'running' ? (
            <Loader2 aria-hidden="true" className="mr-1 inline size-3 animate-spin align-[-2px]" />
          ) : null}
          {title} {status}
        </span>
        {subtitle === undefined || subtitle === '' ? null : (
          <span className={tabClassName}>{subtitle}</span>
        )}
      </summary>
      <div className="mt-2 grid min-w-0 gap-2">
        {argumentsText === undefined ? null : (
          <div className="min-w-0">
            <p className={codeLabelClassName}>Arguments</p>
            <pre className={codeBlockClassName}>{argumentsText}</pre>
          </div>
        )}
        {resultText === undefined && imageDataUrl === undefined ? null : (
          <div className="min-w-0">
            <p className={resultLabelClassName}>{status === 'failed' ? 'Error' : 'Result'}</p>
            {imageDataUrl === undefined ? (
              <pre className={resultBlockClassName}>{resultText}</pre>
            ) : (
              <img
                alt={imageAlt}
                className="mt-1 max-h-40 max-w-full rounded-md border border-border object-contain"
                src={imageDataUrl}
              />
            )}
          </div>
        )}
      </div>
    </details>
  );
};

type ToolResultEvent = Extract<AgentConversationEvent, { readonly type: 'tool-result' }>;

const getToolExchangeStatus = (
  result: ToolResultEvent | undefined
): 'completed' | 'failed' | 'running' => {
  if (result === undefined) {
    return 'running';
  }

  return result.ok ? 'completed' : 'failed';
};

const getToolExchangeResultText = (
  result: ToolResultEvent | undefined,
  hasResultImage: boolean
): string | undefined => {
  if (result === undefined || hasResultImage) {
    return undefined;
  }

  return result.ok ? formatToolValue(result.value) : (result.error ?? '');
};

const ToolExchangeEvent = ({
  item,
  tabLabel,
}: {
  item: Extract<GroupedConversationItem, { readonly type: 'tool-exchange' }>;
  tabLabel?: string | undefined;
}): JSX.Element => {
  const { result, toolCall } = item;

  if ('source' in toolCall) {
    return (
      <ToolExchangePanel
        argumentsText={formatToolArguments(toolCall.arguments)}
        imageAlt={`Image produced by ${toolCall.name}`}
        imageDataUrl={result?.imageDataUrl}
        resultText={getToolExchangeResultText(result, result?.imageDataUrl !== undefined)}
        status={getToolExchangeStatus(result)}
        subtitle={toolCall.title}
        title={toolCall.name}
      />
    );
  }

  if ('webMcpOrigin' in toolCall) {
    return (
      <ToolExchangePanel
        argumentsText={formatToolArguments(toolCall.arguments)}
        imageAlt={`Image produced by ${toolCall.name}`}
        resultText={getToolExchangeResultText(result, false)}
        status={getToolExchangeStatus(result)}
        subtitle={toolCall.webMcpOrigin}
        title={toolCall.name}
      />
    );
  }

  const screenshotDataUrl =
    result?.ok === true ? getViewportScreenshotDataUrl(toolCall.name, result.value) : undefined;

  return (
    <ToolExchangePanel
      argumentsText={'arguments' in toolCall ? formatToolArguments(toolCall.arguments) : undefined}
      imageAlt={`Image produced by ${toolCall.name}`}
      imageDataUrl={screenshotDataUrl}
      resultText={getToolExchangeResultText(result, screenshotDataUrl !== undefined)}
      status={getToolExchangeStatus(result)}
      subtitle={'serverName' in toolCall ? toolCall.serverName : tabLabel}
      title={getToolTitle(toolCall.name)}
    />
  );
};

const StandaloneToolEvent = ({
  event,
}: {
  event: Extract<AgentConversationEvent, { readonly type: 'tool-call' | 'tool-result' }>;
}): JSX.Element => {
  let title = 'tool error';
  let body = event.type === 'tool-call' ? event.name : event.error;

  if (event.type === 'tool-call') {
    title = getToolTitle(event.name);
  } else if (event.ok) {
    title = 'tool result';
    body = formatToolValue(event.value);
  }

  const isFailure = event.type === 'tool-result' && !event.ok;
  const rootClassName = isFailure
    ? 'rounded-lg border border-status-red-500 bg-diff-delete-surface px-3 py-2'
    : 'rounded-lg border border-border bg-surface-inset px-3 py-2';
  const titleClassName = isFailure
    ? 'text-xs font-semibold text-status-red-300'
    : 'text-xs font-semibold text-foreground';
  const bodyClassName = isFailure
    ? 'mt-2 max-h-28 overflow-x-hidden overflow-y-auto whitespace-pre-wrap break-words font-mono text-xs leading-4 text-status-red-300/80'
    : 'mt-2 max-h-28 overflow-x-hidden overflow-y-auto whitespace-pre-wrap break-words font-mono text-xs leading-4 text-foreground-muted';

  return (
    <div className={rootClassName}>
      <p className={titleClassName}>{title}</p>
      <pre className={bodyClassName}>{body}</pre>
    </div>
  );
};

/**
 * The events a retry re-sends: everything up to the last user message before
 * the error. Returns undefined when the error is gone or a later user message
 * started a newer turn, so a retry can never drop that turn.
 */
export const retryStartEvents = (
  events: readonly AgentConversationEvent[],
  errorEventId: string
): AgentConversationEvent[] | undefined => {
  const errorIndex = events.findIndex(event => event.type === 'error' && event.id === errorEventId);

  if (
    errorIndex === -1 ||
    events.slice(errorIndex + 1).some(event => event.type === 'message' && event.role === 'user')
  ) {
    return undefined;
  }

  const userIndex = events
    .slice(0, errorIndex)
    .findLastIndex(event => event.type === 'message' && event.role === 'user');

  return userIndex === -1 ? events.slice(0, errorIndex) : events.slice(0, userIndex + 1);
};

/*
 * Events are immutable, so a superseded copy can be cached per original event
 * and stays stable across streaming renders. The WeakMap releases entries once
 * the original event is discarded.
 */
const supersededErrorCache = new WeakMap<ConversationErrorEvent, ConversationErrorEvent>();

const stripErrorRetry = (event: ConversationErrorEvent): ConversationErrorEvent => {
  const cached = supersededErrorCache.get(event);

  if (cached !== undefined) {
    return cached;
  }

  const { retry: _retry, ...superseded } = event;
  supersededErrorCache.set(event, superseded);
  return superseded;
};

/** Drops the retry affordance from every error a later user message moved past. */
export const withRetryOnlyOnLatestError = (
  events: readonly AgentConversationEvent[]
): AgentConversationEvent[] => {
  const lastUserIndex = events.findLastIndex(
    event => event.type === 'message' && event.role === 'user'
  );

  return events.map((event, index) => {
    if (event.type !== 'error' || index > lastUserIndex || event.retry === undefined) {
      return event;
    }

    return stripErrorRetry(event);
  });
};

/**
 * O(1) structural identity for grouped items. `groupConversationEvents`
 * allocates fresh wrapper objects on every chunk around unchanged events, so
 * referential wrapper equality would defeat row memoization.
 */
export const isSameConversationItem = (
  previous: GroupedConversationItem,
  next: GroupedConversationItem
): boolean => {
  if (previous === next) {
    return true;
  }

  if (previous.type === 'tool-exchange') {
    return (
      next.type === 'tool-exchange' &&
      previous.toolCall === next.toolCall &&
      previous.result === next.result
    );
  }

  return next.type === 'event' && previous.event === next.event;
};

/** The single tab title a tool exchange displays, if any. */
export const getConversationItemTabLabel = (
  item: GroupedConversationItem,
  tabLabels?: ReadonlyMap<number, string>
): string | undefined => {
  if (item.type !== 'tool-exchange') {
    return undefined;
  }

  const { toolCall } = item;

  if ('source' in toolCall || 'webMcpOrigin' in toolCall || !('tabId' in toolCall)) {
    return undefined;
  }

  return browserToolTitleByKiloName.has(toolCall.name) || toolCall.name === 'run_workflow'
    ? tabLabels?.get(toolCall.tabId)
    : undefined;
};

const ErrorEvent = ({
  event,
  onRetry,
}: {
  event: ConversationErrorEvent;
  onRetry?: (() => void) | undefined;
}): JSX.Element => (
  <ErrorNotice
    action={event.action}
    detail={event.detail}
    onRetry={onRetry}
    retryable={event.retry !== undefined}
    title={event.title}
  />
);

const AgentConversationItemViewImpl = ({
  conversationId,
  item,
  onRetryError,
  streamingMessageId,
  streamingThinkingMessageId,
  tabLabel,
  tabLabels,
}: {
  conversationId?: string | undefined;
  item: GroupedConversationItem;
  /** Retries the failed turn or compaction the error event describes. */
  onRetryError?: ((event: ConversationErrorEvent) => void) | undefined;
  streamingMessageId?: string | undefined;
  streamingThinkingMessageId?: string | undefined;
  /** Resolved display label for the single tab this row acted on. */
  tabLabel?: string | undefined;
  /** Display label per tab id, for the tab a tool call acted on. */
  tabLabels?: ReadonlyMap<number, string> | undefined;
}): JSX.Element => {
  if (item.type === 'tool-exchange') {
    return (
      <ToolExchangeEvent
        item={item}
        tabLabel={tabLabel ?? getConversationItemTabLabel(item, tabLabels)}
      />
    );
  }

  const { event } = item;

  if (event.type === 'message') {
    return (
      <MessageEvent
        conversationId={conversationId}
        event={event}
        streamingMessageId={streamingMessageId}
      />
    );
  }

  if (event.type === 'compaction-summary') {
    return <CompactionSummaryEvent event={event} />;
  }

  if (event.type === 'thinking') {
    return (
      <ThinkingEvent
        conversationId={conversationId}
        event={event}
        streamingThinkingMessageId={streamingThinkingMessageId}
      />
    );
  }

  if (event.type === 'error') {
    return (
      <ErrorEvent
        event={event}
        onRetry={
          onRetryError === undefined || event.retry === undefined
            ? undefined
            : () => {
                onRetryError(event);
              }
        }
      />
    );
  }

  return <StandaloneToolEvent event={event} />;
};

export const AgentConversationItemView = memo(
  AgentConversationItemViewImpl,
  (previous, next) =>
    previous.conversationId === next.conversationId &&
    previous.onRetryError === next.onRetryError &&
    previous.streamingMessageId === next.streamingMessageId &&
    previous.streamingThinkingMessageId === next.streamingThinkingMessageId &&
    previous.tabLabel === next.tabLabel &&
    previous.tabLabels === next.tabLabels &&
    isSameConversationItem(previous.item, next.item)
);
