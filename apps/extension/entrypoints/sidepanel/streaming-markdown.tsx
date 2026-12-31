/* eslint-disable max-lines -- Incremental Markdown boundary scanner and React renderer share one module so cache state stays private */
import type { JSX } from 'react';
import { Fragment, memo, useEffect, useRef } from 'react';
import type { Components } from 'react-markdown';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';

// Hoisted so the array reference is stable (react-perf) across renders.
const remarkPlugins = [remarkGfm];

export const STREAMING_MARKDOWN_CACHE_MAX_BYTES = 256 * 1024;
export const STREAMING_MARKDOWN_CACHE_TTL_MS = 5 * 60 * 1000;
export const STREAMING_MARKDOWN_CACHE_MAX_SEGMENTS = 128;

type BlockType = 'none' | 'paragraph' | 'list' | 'indented-code' | 'blockquote';

type FenceContainer =
  | { readonly type: 'quote' }
  | { readonly indent: number; readonly type: 'list' };

interface FenceState {
  readonly char: '`' | '~';
  readonly containers: readonly FenceContainer[];
  readonly length: number;
}

interface PendingBoundary {
  readonly blockType: BlockType;
  readonly end: number;
}

interface QuoteStripped {
  readonly depth: number;
  readonly rest: string;
}

export interface StreamingMarkdownSegment {
  readonly key: string;
  readonly text: string;
}

export type StreamingMarkdownView =
  | { readonly mode: 'full' }
  | {
      readonly activeText: string;
      readonly mode: 'segments';
      readonly segments: readonly StreamingMarkdownSegment[];
    };

// Kept stable across streaming and finalization so the active block reuses its mounted DOM.
const ACTIVE_MARKDOWN_KEY = 'streaming-active';

const lineContent = (line: string): string => line.replace(/\r?\n$/u, '');

const isBlankContent = (content: string): boolean => /^[ \t]*$/u.test(content);

const stripQuotePrefixes = (content: string): QuoteStripped => {
  let depth = 0;
  let rest = content;

  for (;;) {
    const match = /^ {0,3}> ?/u.exec(rest);

    if (match === null) {
      return { depth, rest };
    }

    depth += 1;
    rest = rest.slice(match[0].length);
  }
};

interface ListMarkerInfo {
  readonly contentIndent: number;
  readonly length: number;
}

const textWidth = (text: string): number => {
  let width = 0;

  for (const character of text) {
    width += character === '\t' ? 4 - (width % 4) : 1;
  }

  return width;
};

const leadingWhitespaceWidth = (content: string): number => {
  let width = 0;

  for (const character of content) {
    if (character === ' ') {
      width += 1;
    } else if (character === '\t') {
      width += 4 - (width % 4);
    } else {
      break;
    }
  }

  return width;
};

const parseListMarker = (content: string): ListMarkerInfo | null => {
  const match = /^( {0,3})((?:[-*+]|\d{1,9}[.)]))(?:([ \t]+)|$)/u.exec(content);

  if (match === null) {
    return null;
  }

  const [fullMatch, indent, marker, spaces] = match;
  const prefix = `${indent ?? ''}${marker ?? ''}${spaces ?? ''}`;

  return {
    contentIndent: spaces === undefined ? textWidth(`${prefix} `) : textWidth(prefix),
    length: fullMatch.length,
  };
};

const isListMarker = (content: string): boolean => parseListMarker(content) !== null;

const stripContainerPrefixes = (content: string): string => {
  let rest = content;

  for (;;) {
    const quote = /^ {0,3}> ?/u.exec(rest);

    if (quote === null) {
      const listMarker = parseListMarker(rest);

      if (listMarker === null) {
        return rest;
      }

      rest = rest.slice(listMarker.length);
    } else {
      rest = rest.slice(quote[0].length);
    }
  }
};

const isDefinitionLabel = (text: string): boolean =>
  /^[ \t]*\[[^\]\n]+(?:\n[^\]\n]*)*\]:/u.test(text);

const isDefinitionLabelStart = (text: string): boolean => /^[ \t]*\[[^\]\n]*$/u.test(text);

const isAtxHeading = (content: string): boolean => /^ {0,3}#{1,6}(?:[ \t]|$)/u.test(content);

const htmlBlockTagNames = new Set([
  'address',
  'article',
  'aside',
  'base',
  'basefont',
  'blockquote',
  'body',
  'caption',
  'center',
  'col',
  'colgroup',
  'dd',
  'details',
  'dialog',
  'dir',
  'div',
  'dl',
  'dt',
  'fieldset',
  'figcaption',
  'figure',
  'footer',
  'form',
  'frame',
  'frameset',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'head',
  'header',
  'hr',
  'html',
  'iframe',
  'legend',
  'li',
  'link',
  'main',
  'menu',
  'menuitem',
  'nav',
  'noframes',
  'ol',
  'optgroup',
  'option',
  'p',
  'param',
  'search',
  'section',
  'summary',
  'table',
  'tbody',
  'td',
  'tfoot',
  'th',
  'thead',
  'title',
  'tr',
  'track',
  'ul',
]);

const isHtmlBlockConstructStart = (stripped: string): boolean =>
  /^ {0,3}<(?:!--|\?|![A-Z]|!\[CDATA\[)/u.test(stripped);

const type1HtmlBlockStartPattern = /^ {0,3}<(?:script|pre|style|textarea)(?:[\s>]|$)/iu;
const type1HtmlBlockPartialPattern = /^ {0,3}<(?:script|pre|style|textarea)[\s>]/iu;
const type6HtmlBlockStartPattern = /^ {0,3}<\/?([A-Za-z][A-Za-z0-9-]*)(?:[\s>]|\/>|$)/u;
const type6HtmlBlockPartialPattern = /^ {0,3}<\/?([A-Za-z][A-Za-z0-9-]*)(?:[\s>]|\/>)/u;
const completeHtmlTagLinePattern = /^ {0,3}<\/?[A-Za-z][A-Za-z0-9-]*(?:\s+[^<>]*)?\/?>\s*$/u;

const isType6HtmlBlockMatch = (match: RegExpExecArray | null): boolean =>
  match !== null && htmlBlockTagNames.has((match[1] ?? '').toLowerCase());

const isHtmlBlockStart = (content: string): boolean => {
  const stripped = stripContainerPrefixes(content);

  return (
    isHtmlBlockConstructStart(stripped) ||
    type1HtmlBlockStartPattern.test(stripped) ||
    isType6HtmlBlockMatch(type6HtmlBlockStartPattern.exec(stripped)) ||
    completeHtmlTagLinePattern.test(stripped)
  );
};

const isPartialHtmlBlockStart = (content: string): boolean => {
  const stripped = stripContainerPrefixes(content);

  return (
    isHtmlBlockConstructStart(stripped) ||
    type1HtmlBlockPartialPattern.test(stripped) ||
    isType6HtmlBlockMatch(type6HtmlBlockPartialPattern.exec(stripped))
  );
};

const consumeIndentColumns = (content: string, columns: number): string | null => {
  if (columns === 0) {
    return content;
  }

  let width = 0;
  let index = 0;

  while (index < content.length && width < columns) {
    const character = content[index];

    if (character === ' ') {
      width += 1;
      index += 1;
    } else if (character === '\t') {
      const nextStop = width + (4 - (width % 4));

      if (nextStop > columns) {
        return `${' '.repeat(nextStop - columns)}${content.slice(index + 1)}`;
      }

      width = nextStop;
      index += 1;
    } else {
      return null;
    }
  }

  return width >= columns ? content.slice(index) : null;
};

const parseFenceRun = (
  content: string
): { readonly char: '`' | '~'; readonly info: string; readonly length: number } | null => {
  let width = 0;
  let index = 0;

  while (index < content.length) {
    const character = content[index];

    if (character === ' ') {
      width += 1;
      index += 1;
    } else if (character === '\t') {
      width += 4 - (width % 4);
      index += 1;
    } else {
      break;
    }
  }

  if (width > 3) {
    return null;
  }

  const match = /^(`{3,}|~{3,})(.*)$/u.exec(content.slice(index));

  if (match === null) {
    return null;
  }

  const run = match[1] ?? '';

  return {
    char: run.startsWith('`') ? '`' : '~',
    info: match[2] ?? '',
    length: run.length,
  };
};

const parseFenceContainers = (content: string, existingListIndents: readonly number[]) => {
  const containers: FenceContainer[] = [];
  let rest = content;
  let consumedColumns = 0;

  for (const indent of existingListIndents) {
    const delta = indent - consumedColumns;
    const consumed = consumeIndentColumns(rest, delta);

    if (consumed === null) {
      break;
    }

    containers.push({ indent: delta, type: 'list' });
    rest = consumed;
    consumedColumns = indent;
  }

  for (;;) {
    const quote = /^ {0,3}> ?/u.exec(rest);

    if (quote === null) {
      const listMarker = parseListMarker(rest);

      if (listMarker === null) {
        return { containers, rest };
      }

      containers.push({ indent: listMarker.contentIndent, type: 'list' });
      rest = rest.slice(listMarker.length);
    } else {
      containers.push({ type: 'quote' });
      rest = rest.slice(quote[0].length);
    }
  }
};

const matchFenceOpen = (
  content: string,
  blockType: BlockType,
  listIndents: readonly number[]
): FenceState | null => {
  const { containers, rest } = parseFenceContainers(
    content,
    blockType === 'list' ? listIndents : []
  );
  const run = parseFenceRun(rest);

  if (run === null) {
    return null;
  }

  if (run.char === '`' && run.info.includes('`')) {
    return null;
  }

  return { char: run.char, containers, length: run.length };
};

type FenceLineResult =
  | { readonly type: 'closing' }
  | { readonly type: 'container-ended'; readonly containers: readonly FenceContainer[] }
  | { readonly type: 'content' };

const classifyFenceLine = (content: string, fence: FenceState): FenceLineResult => {
  const blank = isBlankContent(content);

  if (blank && fence.containers.every(container => container.type === 'list')) {
    return { type: 'content' };
  }

  let rest = content;
  const matched: FenceContainer[] = [];

  for (const container of fence.containers) {
    if (container.type === 'quote') {
      const quote = /^ {0,3}> ?/u.exec(rest);

      if (quote === null) {
        return { containers: matched, type: 'container-ended' };
      }

      rest = rest.slice(quote[0].length);
    } else if (!blank) {
      const consumed = consumeIndentColumns(rest, container.indent);

      if (consumed === null) {
        return { containers: matched, type: 'container-ended' };
      }

      rest = consumed;
    }

    matched.push(container);
  }

  const run = parseFenceRun(rest);

  if (
    run !== null &&
    run.char === fence.char &&
    run.length >= fence.length &&
    /^[ \t]*$/u.test(run.info)
  ) {
    return { type: 'closing' };
  }

  return { type: 'content' };
};

const listIndentsFromContainers = (containers: readonly FenceContainer[]): number[] => {
  const indents: number[] = [];
  let total = 0;

  for (const container of containers) {
    if (container.type === 'list') {
      total += container.indent;
      indents.push(total);
    }
  }

  return indents;
};

const continuesBlockAfterBlank = (blockType: BlockType, content: string): boolean => {
  if (blockType === 'list') {
    return /^[ \t]/u.test(content) || isListMarker(content);
  }

  if (blockType === 'indented-code') {
    return leadingWhitespaceWidth(content) >= 4;
  }

  return false;
};

const utf8ByteLength = (value: string): number => {
  let bytes = 0;

  for (let index = 0; index < value.length; index += 1) {
    const codePoint = value.codePointAt(index) ?? 0;

    if (codePoint > 65_535) {
      index += 1;
      bytes += 4;
    } else if (codePoint <= 127) {
      bytes += 1;
    } else if (codePoint <= 2047) {
      bytes += 2;
    } else {
      bytes += 3;
    }
  }

  return bytes;
};

const createMonotonicGeneration = (): (() => number) => {
  let next = 0;

  return () => {
    next += 1;
    return next;
  };
};

export class StreamingMarkdownController {
  private readonly allocateGeneration: () => number;
  private blockType: BlockType = 'none';
  private definitionLabel: string | null = null;
  private eventId: string | undefined;
  private fence: FenceState | null = null;
  private fullRender = false;
  private generation: number;
  private lastNonBlankLineEnd = 0;
  private lastText = '';
  private listIndents: number[] = [];
  private nextSegmentId = 0;
  private pending: PendingBoundary | null = null;
  private scannedEnd = 0;
  private segmentBytes = 0;
  private segmentStart = 0;
  private segments: StreamingMarkdownSegment[] = [];

  constructor(allocateGeneration: () => number = createMonotonicGeneration()) {
    this.allocateGeneration = allocateGeneration;
    this.generation = allocateGeneration();
  }

  invalidate(): void {
    this.resetStream(true);
    this.eventId = undefined;
  }

  update(eventId: string, text: string): StreamingMarkdownView {
    if (this.eventId !== eventId || !text.startsWith(this.lastText)) {
      const isFirstText = this.eventId === undefined && this.lastText === '';
      this.resetStream(!isFirstText);
      this.eventId = eventId;
    }

    if (this.fullRender) {
      this.lastText = text;
      return { mode: 'full' };
    }

    this.scanCompleteLines(text);

    if (!this.fullRender) {
      this.checkPartialLine(text);
    }

    this.lastText = text;

    if (this.fullRender) {
      return { mode: 'full' };
    }

    return {
      activeText: text.slice(this.segmentStart),
      mode: 'segments',
      segments: this.segments,
    };
  }

  private checkPartialLine(text: string): void {
    if (this.fence !== null || text.length <= this.scannedEnd) {
      return;
    }

    const content = lineContent(text.slice(this.scannedEnd));

    if (isBlankContent(content)) {
      return;
    }

    const stripped = stripContainerPrefixes(content);
    const completesDefinition =
      isDefinitionLabel(stripped) ||
      (this.definitionLabel !== null && isDefinitionLabel(`${this.definitionLabel}\n${stripped}`));

    if (completesDefinition || isPartialHtmlBlockStart(content)) {
      this.enableFullRender();
    }
  }

  private commitSegment(text: string, end: number): void {
    if (end > this.segmentStart) {
      const segmentText = text.slice(this.segmentStart, end);

      if (segmentText.length > 0) {
        this.segments.push({
          key: `${this.generation}:${this.nextSegmentId}`,
          text: segmentText,
        });
        this.nextSegmentId += 1;
        this.segmentBytes += utf8ByteLength(segmentText);

        if (
          this.segmentBytes > STREAMING_MARKDOWN_CACHE_MAX_BYTES ||
          this.segments.length > STREAMING_MARKDOWN_CACHE_MAX_SEGMENTS
        ) {
          this.enableFullRender();
          return;
        }
      }
    }

    this.segmentStart = end;
    this.pending = null;
    this.blockType = 'none';
    this.listIndents = [];
  }

  private enableFullRender(): void {
    this.fullRender = true;
    this.definitionLabel = null;
    this.segments = [];
    this.segmentBytes = 0;
    this.pending = null;
  }

  private trackDefinitionLine(content: string): boolean {
    const stripped = stripContainerPrefixes(content);

    if (isDefinitionLabel(stripped)) {
      this.definitionLabel = null;
      return true;
    }

    if (this.definitionLabel !== null) {
      const combined = `${this.definitionLabel}\n${stripped}`;

      if (isDefinitionLabel(combined)) {
        this.definitionLabel = null;
        return true;
      }

      if (!combined.includes(']') && combined.length <= 999) {
        this.definitionLabel = combined;
        return false;
      }

      this.definitionLabel = null;
    }

    if (isDefinitionLabelStart(stripped)) {
      this.definitionLabel = stripped;
    }

    return false;
  }

  private processLine(line: string, lineEnd: number, text: string): void {
    const content = lineContent(line);

    if (this.fence !== null) {
      const fenceResult = classifyFenceLine(content, this.fence);

      if (fenceResult.type === 'content') {
        if (!isBlankContent(content)) {
          this.lastNonBlankLineEnd = lineEnd;
        }

        return;
      }

      if (fenceResult.type === 'closing') {
        const listIndents = listIndentsFromContainers(this.fence.containers);

        this.fence = null;
        this.definitionLabel = null;

        if (listIndents.length > 0) {
          this.blockType = 'list';
          this.listIndents = listIndents;
        } else {
          this.blockType = 'none';
          this.listIndents = [];
        }

        this.lastNonBlankLineEnd = lineEnd;
        return;
      }

      const listIndents = listIndentsFromContainers(fenceResult.containers);

      this.fence = null;
      this.definitionLabel = null;

      if (listIndents.length > 0) {
        this.blockType = 'list';
        this.listIndents = listIndents;
      } else {
        this.blockType = 'none';
        this.listIndents = [];
      }
    }

    if (isBlankContent(content)) {
      this.definitionLabel = null;

      if (this.pending === null && this.lastNonBlankLineEnd > this.segmentStart) {
        this.pending = { blockType: this.blockType, end: this.lastNonBlankLineEnd };
      }

      return;
    }

    if (this.trackDefinitionLine(content) || isHtmlBlockStart(content)) {
      this.enableFullRender();
      return;
    }

    if (this.pending !== null) {
      const { pending } = this;

      if (continuesBlockAfterBlank(pending.blockType, content)) {
        this.pending = null;
        this.blockType = pending.blockType;
      } else {
        this.commitSegment(text, pending.end);

        if (this.fullRender) {
          return;
        }
      }
    }

    const fence = matchFenceOpen(content, this.blockType, this.listIndents);

    if (fence !== null) {
      this.definitionLabel = null;
      this.fence = fence;
      this.lastNonBlankLineEnd = lineEnd;
      return;
    }

    this.updateBlockType(content);
    this.lastNonBlankLineEnd = lineEnd;
  }

  private resetStream(bumpGeneration: boolean): void {
    if (bumpGeneration) {
      this.generation = this.allocateGeneration();
    }

    this.blockType = 'none';
    this.definitionLabel = null;
    this.fence = null;
    this.fullRender = false;
    this.lastNonBlankLineEnd = 0;
    this.lastText = '';
    this.listIndents = [];
    this.nextSegmentId = 0;
    this.pending = null;
    this.scannedEnd = 0;
    this.segmentBytes = 0;
    this.segmentStart = 0;
    this.segments = [];
  }

  private scanCompleteLines(text: string): void {
    const completeEnd = text.lastIndexOf('\n') + 1;

    while (this.scannedEnd < completeEnd && !this.fullRender) {
      const lineStart = this.scannedEnd;
      const newlineIndex = text.indexOf('\n', lineStart);
      const lineEnd = newlineIndex + 1;
      const line = text.slice(lineStart, lineEnd);

      this.processLine(line, lineEnd, text);
      this.scannedEnd = lineEnd;
    }
  }

  private updateBlockType(content: string): void {
    const leading = leadingWhitespaceWidth(content);

    if (this.blockType === 'indented-code') {
      if (leading >= 4) {
        return;
      }

      this.blockType = 'none';
    }

    if (this.blockType === 'list') {
      const { rest } = stripQuotePrefixes(content);
      const marker = parseListMarker(rest);

      if (marker !== null) {
        const markerIndent = leadingWhitespaceWidth(content);

        let currentIndent = this.listIndents.at(-1);

        while (currentIndent !== undefined && markerIndent < currentIndent) {
          this.listIndents.pop();
          currentIndent = this.listIndents.at(-1);
        }

        this.listIndents.push(marker.contentIndent + markerIndent - leadingWhitespaceWidth(rest));
      }

      // Unindented lines without a blank separator are lazy list continuations.
      return;
    }

    const { depth, rest } = stripQuotePrefixes(content);
    const marker = parseListMarker(rest);

    if (marker !== null) {
      this.blockType = 'list';
      this.listIndents = [marker.contentIndent];
      return;
    }

    if (isAtxHeading(rest)) {
      this.blockType = 'none';
      this.listIndents = [];
      return;
    }

    if (depth > 0) {
      this.blockType = 'blockquote';
      return;
    }

    if (leading >= 4) {
      this.blockType = this.blockType === 'none' ? 'indented-code' : 'paragraph';
      this.listIndents = [];
      return;
    }

    this.blockType = 'paragraph';
    this.listIndents = [];
  }
}

const MarkdownChunk = memo(
  ({ components, text }: { components: Components; text: string }): JSX.Element => (
    <ReactMarkdown components={components} remarkPlugins={remarkPlugins}>
      {text}
    </ReactMarkdown>
  )
);
MarkdownChunk.displayName = 'MarkdownChunk';

const useStreamingMarkdownView = (
  eventId: string,
  text: string,
  isStreaming: boolean
): StreamingMarkdownView => {
  const controllerRef = useRef<StreamingMarkdownController | undefined>(undefined);
  const generationRef = useRef(0);

  let controller = controllerRef.current;

  if (isStreaming) {
    if (controller === undefined) {
      controller = new StreamingMarkdownController(() => {
        generationRef.current += 1;
        return generationRef.current;
      });
      controllerRef.current = controller;
    }
  } else {
    controllerRef.current = undefined;
    controller = undefined;
  }

  useEffect(() => {
    if (!isStreaming || controller === undefined) {
      return;
    }

    const timeout = setTimeout(() => {
      if (controllerRef.current === controller) {
        controllerRef.current = undefined;
      }
    }, STREAMING_MARKDOWN_CACHE_TTL_MS);

    return () => {
      clearTimeout(timeout);
    };
  }, [controller, eventId, isStreaming, text]);

  useEffect(
    () => () => {
      controllerRef.current = undefined;
    },
    []
  );

  if (!isStreaming || controller === undefined) {
    return { mode: 'full' };
  }

  return controller.update(eventId, text);
};

export const StreamingMarkdown = ({
  components,
  eventId,
  isStreaming,
  text,
}: {
  components: Components;
  eventId: string;
  isStreaming: boolean;
  text: string;
}): JSX.Element => {
  const view = useStreamingMarkdownView(eventId, text, isStreaming);
  const isSegmented = view.mode === 'segments';
  const segments = isSegmented ? view.segments : [];
  const activeText = isSegmented ? view.activeText : text;

  return (
    <>
      {segments.map((segment, index) => (
        <Fragment key={segment.key}>
          {index > 0 ? '\n' : null}
          <MarkdownChunk components={components} text={segment.text} />
        </Fragment>
      ))}
      {segments.length > 0 ? '\n' : null}
      <MarkdownChunk components={components} key={ACTIVE_MARKDOWN_KEY} text={activeText} />
    </>
  );
};
