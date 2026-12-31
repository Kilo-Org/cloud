/* eslint-disable max-lines -- Shared tool panel and per-state mappers for both conversation renderers */
/* eslint-disable import/max-dependencies -- Streaming row components read the per-conversation streaming atoms alongside the shared event renderers */
import { atom, useAtomValue } from 'jotai';
import type { Atom } from 'jotai';
import { Loader2 } from 'lucide-react';
import type { JSX, ReactNode } from 'react';
import { createElement, isValidElement, memo, useEffect, useRef } from 'react';
import type { Components } from 'react-markdown';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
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

const useRenderedStreamingText = (
  eventId: string,
  fallbackText: string,
  streamingAtom: Atom<StreamingTextState | undefined> | undefined
): string => {
  const streaming = useAtomValue(streamingAtom ?? emptyStreamingTextAtom);

  return streaming !== undefined && streaming.eventId === eventId ? streaming.text : fallbackText;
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

const STREAMING_MARKDOWN_CACHE_TTL_MS = 60_000;
const STREAMING_MARKDOWN_MAX_BLOCKS = 512;
const STREAMING_MARKDOWN_MAX_BLOCK_CHARS = 256 * 1024;
const CRITICAL_HTML_PATTERN =
  /<!--|<!\[CDATA\[|<![A-Za-z]|<\?|<(?:pre|script|style|textarea)(?=[\s>/]|$)/iu;
const DEFINITION_LINE_PATTERN = /(?:^|[\s>])\[(?:\\.|[^\\\]])+\]:/u;
const PARTIAL_DEFINITION_LINE_PATTERN = /^\[(?:\\.|[^\\\]])*\]:/u;
const UNSAFE_PLAIN_MARKDOWN_PATTERN = /[\t\r\\`*_[\]<>#~|&{}/@=]/u;

type FenceCharacter = '`' | '~';

interface OpenFence {
  readonly char: FenceCharacter;
  readonly indent: number;
  readonly info: string;
  readonly language: string | undefined;
  readonly length: number;
  readonly simple: boolean;
  readonly start: number;
}

interface CommittedMarkdownBlockData {
  readonly key: string;
  readonly source: string;
}

interface LastMarkdownRender {
  readonly components: Components;
  readonly eventId: string;
  readonly streaming: boolean;
  readonly text: string;
}

interface IncrementalMarkdownState {
  activeSimpleParagraph: boolean;
  activeStart: number;
  blocks: CommittedMarkdownBlockData[];
  committedChars: number;
  readonly components: Components;
  containsCarriageReturn: boolean;
  readonly eventId: string;
  expiresAt: number;
  fallback: boolean;
  readonly generation: number;
  inFence: OpenFence | null;
  lastContentEnd: number;
  lineStart: number;
  nextBlockKey: number;
  pendingBlank: boolean;
  text: string;
}

let incrementalMarkdownGeneration = 0;

const createIncrementalMarkdownState = (
  eventId: string,
  components: Components,
  now: number
): IncrementalMarkdownState => {
  incrementalMarkdownGeneration += 1;

  return {
    activeSimpleParagraph: false,
    activeStart: 0,
    blocks: [],
    committedChars: 0,
    components,
    containsCarriageReturn: false,
    eventId,
    expiresAt: now + STREAMING_MARKDOWN_CACHE_TTL_MS,
    fallback: false,
    generation: incrementalMarkdownGeneration,
    inFence: null,
    lastContentEnd: 0,
    lineStart: 0,
    nextBlockKey: 0,
    pendingBlank: false,
    text: '',
  };
};

const isBlankMarkdownLine = (line: string): boolean => /^[ \t]*$/u.test(line);

const isListMarkerLine = (line: string): boolean =>
  /^ {0,3}(?:[-+*](?:[ \t]|$)|\d{1,9}[.)](?:[ \t]|$))/u.test(line);

// CommonMark thematic breaks allow spaces and tabs between the marker characters.
const isThematicBreakLine = (line: string): boolean =>
  /^ {0,3}(?:(?:-[ \t]*){3,}|(?:\*[ \t]*){3,}|(?:_[ \t]*){3,})$/u.test(line);

const isTopLevelMarkdownStart = (line: string): boolean => {
  if (line.length === 0 || line.startsWith(' ') || line.startsWith('\t')) {
    return false;
  }

  if (line.startsWith('>') || line.startsWith('<')) {
    return false;
  }

  return !isListMarkerLine(line);
};

const parseOpeningFence = (line: string, start: number): OpenFence | null => {
  const match = /^( {0,3})(`{3,}|~{3,})(.*)$/u.exec(line);

  if (match === null) {
    return null;
  }

  const leadingIndent = match[1] ?? '';
  const marker = match[2] ?? '';
  const char: FenceCharacter = marker.startsWith('`') ? '`' : '~';
  const info = match[3] ?? '';
  const indent = leadingIndent.length;

  if (char === '`' && info.includes('`')) {
    return null;
  }

  const trimmedInfo = info.trim();
  const simple = indent === 0 && /^[A-Za-z0-9_+.#-]*$/u.test(trimmedInfo);

  return {
    char,
    indent,
    info: trimmedInfo,
    language: simple && trimmedInfo.length > 0 ? trimmedInfo : undefined,
    length: marker.length,
    simple,
    start,
  };
};

const isClosingFenceLine = (line: string, fence: OpenFence): boolean => {
  const match = /^( {0,3})(`{3,}|~{3,})[ \t]*$/u.exec(line);

  if (match === null) {
    return false;
  }

  const marker = match[2] ?? '';

  return marker.startsWith(fence.char) && marker.length >= fence.length;
};

const isParagraphBlockLine = (line: string, lineStart: number): boolean => {
  if (line.length === 0 || /^[ \t]/u.test(line)) {
    return false;
  }

  if (/^ {0,3}(?:>|<|\||#{1,6}(?:[ \t]|$))/u.test(line) || /^ {0,3}(?:=+|-+)[ \t]*$/u.test(line)) {
    return false;
  }

  if (isListMarkerLine(line) || isThematicBreakLine(line)) {
    return false;
  }

  return parseOpeningFence(line, lineStart) === null;
};

const enterMarkdownFallback = (state: IncrementalMarkdownState): void => {
  state.blocks = [];
  state.committedChars = 0;
  state.fallback = true;
  state.inFence = null;
};

const commitActiveMarkdownBlock = (state: IncrementalMarkdownState, text: string): void => {
  if (state.lastContentEnd <= state.activeStart) {
    return;
  }

  const source = text.slice(state.activeStart, state.lastContentEnd);

  if (source.trim().length === 0) {
    return;
  }

  if (
    state.blocks.length >= STREAMING_MARKDOWN_MAX_BLOCKS ||
    state.committedChars + source.length > STREAMING_MARKDOWN_MAX_BLOCK_CHARS
  ) {
    enterMarkdownFallback(state);
    return;
  }

  state.blocks.push({
    key: `${state.generation}:${state.nextBlockKey}`,
    source,
  });
  state.nextBlockKey += 1;
  state.committedChars += source.length;
};

// eslint-disable-next-line max-params -- The scanner passes precomputed line bounds to avoid rescanning each line.
const processMarkdownLine = (
  state: IncrementalMarkdownState,
  text: string,
  line: string,
  lineStart: number,
  lineEnd: number,
  nextStart: number
): void => {
  if (state.inFence !== null) {
    if (isClosingFenceLine(line, state.inFence)) {
      const closedFence = state.inFence;
      state.inFence = null;
      state.lastContentEnd = lineEnd;
      state.pendingBlank = false;

      if (closedFence.start === state.activeStart) {
        commitActiveMarkdownBlock(state, text);
        state.activeStart = nextStart;
        state.lastContentEnd = nextStart;
      }
    } else {
      state.lastContentEnd = lineEnd;
      state.pendingBlank = false;
    }

    return;
  }

  const openingFence = parseOpeningFence(line, lineStart);

  if (
    openingFence === null &&
    (DEFINITION_LINE_PATTERN.test(line) || CRITICAL_HTML_PATTERN.test(line))
  ) {
    enterMarkdownFallback(state);
    return;
  }

  if (isBlankMarkdownLine(line)) {
    if (state.lastContentEnd > state.activeStart) {
      if (state.activeSimpleParagraph) {
        commitActiveMarkdownBlock(state, text);
        state.activeStart = nextStart;
        state.lastContentEnd = nextStart;
        state.activeSimpleParagraph = false;
        state.pendingBlank = false;
      } else {
        state.pendingBlank = true;
      }
    } else {
      state.activeStart = nextStart;
      state.lastContentEnd = nextStart;
    }

    return;
  }

  if (
    state.pendingBlank &&
    state.lastContentEnd > state.activeStart &&
    isTopLevelMarkdownStart(line)
  ) {
    commitActiveMarkdownBlock(state, text);
    state.activeStart = lineStart;
    state.lastContentEnd = lineStart;
    state.activeSimpleParagraph = false;
  }

  if (state.lastContentEnd <= state.activeStart) {
    state.activeSimpleParagraph = isParagraphBlockLine(line, lineStart);
  } else if (state.activeSimpleParagraph && !isParagraphBlockLine(line, lineStart)) {
    state.activeSimpleParagraph = false;
  }

  state.pendingBlank = false;
  state.lastContentEnd = lineEnd;

  if (openingFence !== null) {
    state.inFence = openingFence;
    state.activeSimpleParagraph = false;
  }
};

const checkPartialMarkdownLine = (
  state: IncrementalMarkdownState,
  text: string,
  previousText: string
): void => {
  if (state.inFence !== null) {
    return;
  }

  const partialLine = text.slice(state.lineStart);

  if (partialLine.length === 0) {
    return;
  }

  const trimmedPartial = partialLine.replace(/^ {0,3}/u, '');

  if (trimmedPartial.startsWith('[') && PARTIAL_DEFINITION_LINE_PATTERN.test(trimmedPartial)) {
    enterMarkdownFallback(state);
    return;
  }

  if (parseOpeningFence(partialLine, state.lineStart) !== null) {
    return;
  }

  const checkStart = Math.max(state.lineStart, previousText.length - 32);

  if (CRITICAL_HTML_PATTERN.test(text.slice(checkStart))) {
    enterMarkdownFallback(state);
  }
};

const scanIncrementalMarkdownLines = (state: IncrementalMarkdownState, text: string): void => {
  const lastNewline = text.lastIndexOf('\n');

  while (state.lineStart <= lastNewline) {
    const newlineIndex = text.indexOf('\n', state.lineStart);

    if (newlineIndex === -1) {
      return;
    }

    const rawLine = text.slice(state.lineStart, newlineIndex);
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    const { lineStart } = state;
    const nextStart = newlineIndex + 1;

    processMarkdownLine(state, text, line, lineStart, newlineIndex, nextStart);
    state.lineStart = nextStart;

    if (state.fallback) {
      return;
    }
  }
};

const getSafePlainParagraphText = (text: string): string | undefined => {
  if (text.length === 0 || UNSAFE_PLAIN_MARKDOWN_PATTERN.test(text) || /www\./iu.test(text)) {
    return undefined;
  }

  const lines = text.split('\n');

  for (const [index, line] of lines.entries()) {
    if (line.length === 0 || /^[ \t]/u.test(line)) {
      return undefined;
    }

    if (
      /^([-+])(?:[ \t]|$)|^\d{1,9}[.)](?:[ \t]|$)/u.test(line) ||
      /^[-=]+[ \t]*$/u.test(line) ||
      isThematicBreakLine(line)
    ) {
      return undefined;
    }

    if (index < lines.length - 1 && /[ \t]$/u.test(line)) {
      return undefined;
    }
  }

  return text.replace(/[ \t]+$/u, '');
};

const renderOpenFence = (components: Components, fence: OpenFence, text: string): JSX.Element => {
  const openerLineEnd = text.indexOf('\n', fence.start);
  const rawCode = text.slice(openerLineEnd + 1);
  const code = rawCode.length > 0 && !rawCode.endsWith('\n') ? `${rawCode}\n` : rawCode;
  const languageClassName = fence.language === undefined ? undefined : `language-${fence.language}`;
  const codeElement = <code className={languageClassName}>{code}</code>;

  if (code.length === 0) {
    return (
      <pre>
        <code className={languageClassName} />
      </pre>
    );
  }

  const PreComponent = components.pre;

  if (PreComponent !== undefined) {
    return createElement(PreComponent, null, codeElement);
  }

  return <pre>{codeElement}</pre>;
};

const CommittedMarkdownBlock = memo(
  ({
    components,
    source,
  }: {
    readonly components: Components;
    readonly source: string;
  }): JSX.Element => (
    <ReactMarkdown components={components} remarkPlugins={remarkPlugins}>
      {source}
    </ReactMarkdown>
  )
);
CommittedMarkdownBlock.displayName = 'CommittedMarkdownBlock';

const currentMarkdownTime = (): number => Date.now();

const advanceIncrementalMarkdownState = (
  state: IncrementalMarkdownState,
  text: string,
  now: number
): void => {
  if (state.text === text) {
    return;
  }

  const previousText = state.text;
  state.text = text;
  state.expiresAt = now + STREAMING_MARKDOWN_CACHE_TTL_MS;

  if (!state.containsCarriageReturn && text.includes('\r', previousText.length)) {
    state.containsCarriageReturn = true;
  }

  if (state.fallback) {
    return;
  }

  scanIncrementalMarkdownLines(state, text);

  if (state.fallback) {
    return;
  }

  checkPartialMarkdownLine(state, text, previousText);

  if (state.fallback) {
    return;
  }

  const activeText = text.slice(state.activeStart);
  const openFence = state.inFence;
  const activeRendersDirectly =
    openFence === null
      ? state.activeSimpleParagraph && getSafePlainParagraphText(activeText) !== undefined
      : openFence.simple && openFence.start === state.activeStart && !state.containsCarriageReturn;

  if (!activeRendersDirectly && activeText.length > STREAMING_MARKDOWN_MAX_BLOCK_CHARS) {
    enterMarkdownFallback(state);
  }
};

const IncrementalMarkdown = ({
  components,
  conversationId,
  eventId,
  streaming,
  text,
}: {
  components: Components;
  conversationId?: string | undefined;
  eventId: string;
  streaming: boolean;
  text: string;
}): ReactNode => {
  const stateRef = useRef<IncrementalMarkdownState | null>(null);
  const lastRenderRef = useRef<LastMarkdownRender | null>(null);

  const identity = `${conversationId ?? ''}\u0000${eventId}`;
  const previousRender = lastRenderRef.current;

  // Commit the render record after React commits so StrictMode's double render
  // Sees the same previous render on both passes and keeps the DOM mounted.
  useEffect(() => {
    lastRenderRef.current = { components, eventId: identity, streaming, text };
  });

  const continuesNonStreamingAppend =
    !streaming &&
    previousRender !== null &&
    !previousRender.streaming &&
    previousRender.eventId === identity &&
    previousRender.components === components &&
    text.length > previousRender.text.length &&
    text.startsWith(previousRender.text);
  const finalizesPlainParagraph =
    !streaming &&
    previousRender !== null &&
    previousRender.streaming &&
    previousRender.eventId === identity &&
    getSafePlainParagraphText(text) !== undefined;

  if (!streaming && !continuesNonStreamingAppend && !finalizesPlainParagraph) {
    stateRef.current = null;

    return (
      <ReactMarkdown components={components} remarkPlugins={remarkPlugins}>
        {text}
      </ReactMarkdown>
    );
  }

  const now = currentMarkdownTime();
  let state = stateRef.current;

  if (
    state === null ||
    state.eventId !== identity ||
    state.components !== components ||
    now >= state.expiresAt ||
    !text.startsWith(state.text)
  ) {
    state = createIncrementalMarkdownState(identity, components, now);
    stateRef.current = state;
  }

  advanceIncrementalMarkdownState(state, text, now);

  if (state.fallback) {
    return (
      <ReactMarkdown components={components} remarkPlugins={remarkPlugins}>
        {text}
      </ReactMarkdown>
    );
  }

  const partialLine = text.slice(state.lineStart);
  const partialLineIsContent = partialLine.length > 0 && !isBlankMarkdownLine(partialLine);
  const fenceCanRenderDirectly =
    state.inFence !== null &&
    state.inFence.simple &&
    state.inFence.start === state.activeStart &&
    !isClosingFenceLine(partialLine, state.inFence) &&
    !state.containsCarriageReturn;

  let activeContent: ReactNode = null;

  if (fenceCanRenderDirectly && state.inFence !== null) {
    activeContent = renderOpenFence(components, state.inFence, text);
  } else {
    const activeEnd =
      state.inFence !== null || partialLineIsContent ? text.length : state.lastContentEnd;
    const activeText = text.slice(state.activeStart, activeEnd);
    const safePlainText =
      state.inFence === null && activeText.length > 0
        ? getSafePlainParagraphText(activeText)
        : undefined;

    if (safePlainText !== undefined) {
      activeContent = <p>{safePlainText}</p>;
    } else if (activeText.length > 0) {
      activeContent = (
        <ReactMarkdown components={components} remarkPlugins={remarkPlugins}>
          {activeText}
        </ReactMarkdown>
      );
    }
  }

  const renderedBlocks = state.blocks.map(block => (
    <CommittedMarkdownBlock components={components} key={block.key} source={block.source} />
  ));

  if (activeContent === null) {
    return <>{renderedBlocks.flatMap((block, index) => (index === 0 ? [block] : ['\n', block]))}</>;
  }

  if (renderedBlocks.length === 0) {
    return activeContent;
  }

  return (
    <>
      {renderedBlocks.flatMap((block, index) => (index === 0 ? [block] : ['\n', block]))}
      {'\n'}
      {activeContent}
    </>
  );
};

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
  conversationId,
  eventId,
  streaming,
  streamingAtom,
  text,
}: {
  components: Components;
  conversationId?: string | undefined;
  eventId: string;
  streaming: boolean;
  streamingAtom?: Atom<StreamingTextState | undefined> | undefined;
  text: string;
}): JSX.Element => {
  const renderedText = useRenderedStreamingText(eventId, text, streamingAtom);

  return (
    <div className="agent-message-markdown">
      <IncrementalMarkdown
        components={components}
        conversationId={conversationId}
        eventId={eventId}
        streaming={streaming}
        text={renderedText}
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
        conversationId={conversationId}
        eventId={event.id}
        streaming={isStreaming}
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
  conversationId,
  eventId,
  streaming,
  streamingAtom,
  text,
}: {
  conversationId?: string | undefined;
  eventId: string;
  streaming: boolean;
  streamingAtom?: Atom<StreamingTextState | undefined> | undefined;
  text: string;
}): JSX.Element => {
  const renderedText = useRenderedStreamingText(eventId, text, streamingAtom);

  return (
    <IncrementalMarkdown
      components={linkMarkdownComponents}
      conversationId={conversationId}
      eventId={eventId}
      streaming={streaming}
      text={renderedText}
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
        conversationId={conversationId}
        eventId={event.id}
        streaming={isStreamingThinking}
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
