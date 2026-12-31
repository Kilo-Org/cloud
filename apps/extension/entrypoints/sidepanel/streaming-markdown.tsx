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

type BlockType = 'none' | 'paragraph' | 'list' | 'indented-code' | 'blockquote';

interface FenceState {
  readonly char: '`' | '~';
  readonly indent: number;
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

const stripContainerPrefixes = (content: string): string => {
  let { rest } = stripQuotePrefixes(content);

  for (;;) {
    const listMarker = /^ {0,3}(?:[-*+]|\d{1,9}[.)])[ \t]+/u.exec(rest);

    if (listMarker === null) {
      return rest;
    }

    rest = rest.slice(listMarker[0].length);
  }
};

const isDefinitionLine = (content: string): boolean =>
  /^[ \t]*\[[^\n]+\]:/u.test(stripContainerPrefixes(content));

const isHtmlBlockStart = (content: string): boolean =>
  /^ {0,3}<(?:!--|\?|![A-Z]|!\[CDATA\[|\/?[A-Za-z][A-Za-z0-9-]*(?:[\s/>]|$))/u.test(
    stripContainerPrefixes(content)
  );

const isListMarker = (content: string): boolean =>
  /^ {0,3}(?:[-*+]|\d{1,9}[.)])(?:[ \t]+|$)/u.test(content);

const leadingWhitespaceWidth = (content: string): number => {
  let width = 0;

  for (const character of content) {
    if (character === ' ') {
      width += 1;
    } else if (character === '\t') {
      width += 4;
    } else {
      break;
    }
  }

  return width;
};

const matchFenceOpen = (content: string, blockType: BlockType): FenceState | null => {
  let { rest } = stripQuotePrefixes(content);

  if (blockType === 'list') {
    const listMarker = /^[ \t]*(?:[-*+]|\d{1,9}[.)])[ \t]+/u.exec(rest);

    if (listMarker !== null) {
      rest = rest.slice(listMarker[0].length);
    }
  }

  const match = /^( *)(`{3,}|~{3,})(.*)$/u.exec(rest);

  if (match === null) {
    return null;
  }

  const indent = match[1]?.length ?? 0;

  if (blockType !== 'list' && indent > 3) {
    return null;
  }

  const run = match[2] ?? '';
  const info = match[3] ?? '';
  const char = run.startsWith('`') ? '`' : '~';

  if (char === '`' && info.includes('`')) {
    return null;
  }

  return { char, indent, length: run.length };
};

const isClosingFence = (content: string, fence: FenceState): boolean => {
  const { rest } = stripQuotePrefixes(content);
  const match = /^( *)(`+|~+)[ \t]*$/u.exec(rest);

  if (match === null) {
    return false;
  }

  const run = match[2] ?? '';
  const indent = match[1]?.length ?? 0;

  return run.startsWith(fence.char) && run.length >= fence.length && indent <= fence.indent + 3;
};

const continuesBlockAfterBlank = (blockType: BlockType, content: string): boolean => {
  if (blockType === 'list') {
    return /^[ \t]/u.test(content) || isListMarker(content);
  }

  if (blockType === 'indented-code') {
    return /^(?: {4}|\t)/u.test(content);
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
  private eventId: string | undefined;
  private fence: FenceState | null = null;
  private fullRender = false;
  private generation: number;
  private lastNonBlankLineEnd = 0;
  private lastText = '';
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

    if (!isBlankContent(content) && (isDefinitionLine(content) || isHtmlBlockStart(content))) {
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

        if (this.segmentBytes > STREAMING_MARKDOWN_CACHE_MAX_BYTES) {
          this.enableFullRender();
          return;
        }
      }
    }

    this.segmentStart = end;
    this.pending = null;
    this.blockType = 'none';
  }

  private enableFullRender(): void {
    this.fullRender = true;
    this.segments = [];
    this.segmentBytes = 0;
    this.pending = null;
  }

  private processLine(line: string, lineEnd: number, text: string): void {
    const content = lineContent(line);

    if (this.fence !== null) {
      if (isClosingFence(content, this.fence)) {
        this.fence = null;

        if (this.blockType === 'none') {
          this.blockType = 'paragraph';
        }

        this.lastNonBlankLineEnd = lineEnd;
      }

      return;
    }

    if (isBlankContent(content)) {
      if (this.blockType !== 'none' && this.pending === null) {
        this.pending = { blockType: this.blockType, end: this.lastNonBlankLineEnd };
      }

      return;
    }

    if (isDefinitionLine(content) || isHtmlBlockStart(content)) {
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

    const fence = matchFenceOpen(content, this.blockType);

    if (fence !== null) {
      this.fence = fence;

      if (
        this.blockType === 'none' ||
        this.blockType === 'indented-code' ||
        this.blockType === 'paragraph'
      ) {
        this.blockType = 'paragraph';
      }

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
    this.fence = null;
    this.fullRender = false;
    this.lastNonBlankLineEnd = 0;
    this.lastText = '';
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
    if (this.blockType === 'list') {
      // Unindented lines without a blank separator are lazy list continuations.
      return;
    }

    const leading = leadingWhitespaceWidth(content);

    if (this.blockType === 'indented-code') {
      if (leading >= 4 || content.startsWith('\t')) {
        return;
      }

      this.blockType = 'none';
    }

    const { depth, rest } = stripQuotePrefixes(content);

    if (isListMarker(rest)) {
      this.blockType = 'list';
      return;
    }

    if (depth > 0) {
      this.blockType = 'blockquote';
      return;
    }

    if (leading >= 4) {
      this.blockType = this.blockType === 'none' ? 'indented-code' : 'paragraph';
      return;
    }

    this.blockType = 'paragraph';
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

  if (isStreaming) {
    controllerRef.current ??= new StreamingMarkdownController(() => {
      generationRef.current += 1;
      return generationRef.current;
    });
  } else {
    controllerRef.current = undefined;
  }

  useEffect(() => {
    if (!isStreaming) {
      return;
    }

    const timeout = setTimeout(() => {
      controllerRef.current = undefined;
    }, STREAMING_MARKDOWN_CACHE_TTL_MS);

    return () => {
      clearTimeout(timeout);
    };
  }, [isStreaming, text]);

  useEffect(
    () => () => {
      controllerRef.current = undefined;
    },
    []
  );

  if (!isStreaming || controllerRef.current === undefined) {
    return { mode: 'full' };
  }

  return controllerRef.current.update(eventId, text);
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
