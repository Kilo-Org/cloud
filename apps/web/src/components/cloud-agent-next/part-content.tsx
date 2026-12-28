'use client';

import ReactMarkdown from 'react-markdown';
import type { Components, Options } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { createContext, memo, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { Brain, Loader2 } from 'lucide-react';
import { CopyMessageButton } from '@/components/shared/CopyMessageButton';
import { ToolCardShell } from './ToolCardShell';
import { BackgroundResultCard } from './BackgroundResultCard';
import { readBackgroundResult } from '@kilocode/cloud-agent-sdk/background-result';
import { ToolPartDetailBoundary } from './ToolPartDetail';
import { ReadToolCard } from './ReadToolCard';
import { EditToolCard } from './EditToolCard';
import { WriteToolCard } from './WriteToolCard';
import { BashToolCard } from './BashToolCard';
import { BackgroundProcessToolCard } from './BackgroundProcessToolCard';
import { ScheduledTaskToolCard } from './ScheduledTaskToolCard';
import { ApplyPatchToolCard } from './ApplyPatchToolCard';
import { WebFetchToolCard } from './WebFetchToolCard';
import { ToolErrorCard } from './ToolErrorCard';
import { getToolArguments, getToolInputPath } from './toolCardUtils';
import { readApplyPatchInputPaths } from './toolDiffUtils';
import { cloudAgentFileLabel } from '@kilocode/app-shared/cloud-agent';
import { ToolMarkdown } from './ToolOutput';
import { shouldRenderToolPart } from './message-presentation';
import {
  getReasoningHeader,
  getReasoningPresentation,
  getReasoningSummary,
} from './reasoning-presentation';
import { GlobToolCard } from './GlobToolCard';
import { GrepToolCard } from './GrepToolCard';
import { WebSearchToolCard } from './WebSearchToolCard';
import { ListToolCard } from './ListToolCard';
import { GenericToolCard } from './GenericToolCard';
import { TodoWriteToolCard } from './TodoWriteToolCard';
import { QuestionToolStatus } from './QuestionToolStatus';
import { SuggestToolCard } from './SuggestToolCard';
import { SkillToolCard } from './SkillToolCard';
import type { ComponentProps, ReactNode } from 'react';
import { createMarkdownParseCachePlugin, useMarkdownParseCache } from './markdown-parse-cache';
import { toSafeHttpUrl, toSafeImageSrc } from '@/lib/safe-http-url';
import { parsePreviewLinkTarget, previewLinkUrl } from '@/lib/cloud-agent/preview-link';
import { usePreviewLinks } from './use-preview';
import type { Part } from './types';
import { shouldRenderReasoningPart, isPartStreaming } from './types';

/** True when the link text is the address itself, as in a bare autolinked URL. */
function isAddressText(children: ReactNode, href: string): boolean {
  const text = Array.isArray(children) && children.length === 1 ? children[0] : children;
  return text === href;
}

/** True inside a markdown link, so a nested image stays plain text. */
const InsideLinkContext = createContext(false);

function LinkRenderer({ href, children }: { href?: string; children?: ReactNode }) {
  const previewLinks = usePreviewLinks();
  const previewTarget = previewLinks ? parsePreviewLinkTarget(href) : null;
  if (previewLinks && previewTarget && href) {
    // A localhost address in a cloud chat means the sandbox, so link to its preview.
    const previewUrl = previewLinkUrl(previewLinks.urlTemplate, previewTarget);
    return (
      <InsideLinkContext value={true}>
        <a
          href={previewUrl}
          target="_blank"
          rel="noopener noreferrer"
          title="Open a preview of this sandbox server"
          onClick={event => {
            event.preventDefault();
            previewLinks.open(previewTarget.port, previewTarget.path);
          }}
          // A middle click must also mint a ticket; the bare preview host needs the cookie.
          onAuxClick={event => {
            if (event.button !== 1) return;
            event.preventDefault();
            previewLinks.open(previewTarget.port, previewTarget.path);
          }}
        >
          {isAddressText(children, href) ? previewUrl : children}
        </a>
      </InsideLinkContext>
    );
  }

  const safeHref = toSafeHttpUrl(href);
  if (!safeHref) {
    return <>{children}</>;
  }
  return (
    <InsideLinkContext value={true}>
      <a href={safeHref} target="_blank" rel="noopener noreferrer">
        {children}
      </a>
    </InsideLinkContext>
  );
}

/** An image source renders as a link, or as its label when a surrounding link already wraps it. */
function MarkdownImageRenderer({ src, alt }: ComponentProps<'img'>) {
  const insideLink = useContext(InsideLinkContext);
  const label = alt || 'Image';
  if (insideLink) {
    return <>{label}</>;
  }
  return <LinkRenderer href={typeof src === 'string' ? src : undefined}>{label}</LinkRenderer>;
}

const markdownComponents: Components = {
  a: LinkRenderer,
  img: MarkdownImageRenderer,
  pre: ({ node, children }) => {
    const code = node?.children[0];
    if (code?.type !== 'element' || code.tagName !== 'code') return <pre>{children}</pre>;
    const content = code.children.map(child => (child.type === 'text' ? child.value : '')).join('');
    return (
      <div className="group/code relative my-2 [&>pre]:my-0">
        <pre
          role="region"
          tabIndex={0}
          aria-label="Code block"
          className="focus-visible:ring-ring min-h-12 pr-12 focus-visible:ring-2 focus-visible:outline-none pointer-coarse:min-h-16 pointer-coarse:pr-16"
        >
          {children}
        </pre>
        <CopyMessageButton
          getText={() => content.replace(/\n$/, '')}
          label="Copy code"
          className="bg-background absolute top-2 right-2 opacity-0 transition-opacity group-focus-within/code:opacity-100 group-hover/code:opacity-100 pointer-coarse:opacity-100"
        />
      </div>
    );
  },
};
const remarkPlugins = [remarkGfm];
const STREAMING_COALESCE_MS = 64;

const MarkdownContent = memo(function MarkdownContent({
  text,
  plugins,
}: {
  text: string;
  plugins: Options['remarkPlugins'];
}) {
  return (
    <ReactMarkdown
      remarkPlugins={plugins}
      components={markdownComponents}
      urlTransform={toSafeHttpUrl}
    >
      {text}
    </ReactMarkdown>
  );
});

export const TextPartRenderer = memo(function TextPartRenderer({
  text,
  isStreaming,
}: {
  text: string;
  isStreaming?: boolean;
}) {
  const parseCache = useMarkdownParseCache();
  const streaming = Boolean(isStreaming);
  const [displayedText, setDisplayedText] = useState(text);
  const latestTextRef = useRef(text);
  const streamingRef = useRef(streaming);
  const lastFlushRef = useRef(Date.now());
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const cachePlugins = useMemo(
    () => (parseCache ? [remarkGfm, createMarkdownParseCachePlugin(parseCache)] : remarkPlugins),
    [parseCache]
  );
  const plugins = streaming ? remarkPlugins : cachePlugins;
  const renderedText = streaming ? displayedText : text;

  useEffect(() => {
    latestTextRef.current = text;
    streamingRef.current = streaming;

    const clearTimer = () => {
      if (timerRef.current !== null) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
    };

    if (!streaming) {
      clearTimer();
      lastFlushRef.current = Date.now();
      if (displayedText !== text) setDisplayedText(text);
      return;
    }

    if (displayedText === text) {
      clearTimer();
      return;
    }

    const now = Date.now();
    const elapsed = now - lastFlushRef.current;
    if (elapsed >= STREAMING_COALESCE_MS) {
      clearTimer();
      lastFlushRef.current = now;
      setDisplayedText(text);
      return;
    }

    if (timerRef.current === null) {
      timerRef.current = setTimeout(() => {
        timerRef.current = null;
        if (!streamingRef.current) return;
        lastFlushRef.current = Date.now();
        setDisplayedText(latestTextRef.current);
      }, STREAMING_COALESCE_MS - elapsed);
    }
  }, [displayedText, streaming, text]);

  useEffect(
    () => () => {
      if (timerRef.current !== null) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
    },
    []
  );

  return (
    <div className="prose prose-sm prose-invert prose-p:my-2 prose-headings:mt-4 prose-headings:mb-2 prose-headings:text-sm prose-headings:font-semibold prose-ul:my-2 prose-ol:my-2 prose-li:my-0.5 prose-pre:my-2 prose-pre:text-xs max-w-none overflow-hidden px-2 leading-relaxed">
      {renderedText ? <MarkdownContent text={renderedText} plugins={plugins} /> : null}
    </div>
  );
});

/**
 * Check if a tool part has enough input data to render.
 * During streaming, parts may arrive with incomplete input.
 * Returns true if the tool can be rendered, false if we should show a loading state.
 */
function hasRequiredInput(part: Extract<Part, { type: 'tool' }>): boolean {
  const input = part.state.input;
  if (!input || typeof input !== 'object') return false;

  switch (part.tool) {
    case 'read':
    case 'edit':
    case 'write':
      return typeof input.filePath === 'string' && input.filePath.length > 0;
    case 'bash':
      return typeof input.command === 'string' && input.command.length > 0;
    case 'glob':
    case 'grep':
      return typeof input.pattern === 'string' && input.pattern.length > 0;
    case 'websearch':
    case 'codesearch':
      return typeof input.query === 'string' && input.query.length > 0;
    case 'webfetch':
      return typeof input.url === 'string' && input.url.length > 0;
    case 'list':
      return typeof input.path === 'string' && input.path.length > 0;
    case 'mcp':
      return (
        typeof input.server_name === 'string' &&
        input.server_name.length > 0 &&
        typeof input.tool_name === 'string' &&
        input.tool_name.length > 0
      );
    case 'task':
    case 'todowrite':
    case 'question':
    case 'suggest':
    case 'skill':
    case 'cancel_wakeup':
    case 'cron_list':
      // These tools can render without specific input or handle empty arrays gracefully
      return true;
    case 'schedule_wakeup':
    case 'cron_create':
      return typeof input.prompt === 'string' && input.prompt.length > 0;
    case 'cron_delete':
      return typeof input.id === 'string' && input.id.length > 0;
    default:
      // For unknown tools, assume they can render if they have any input
      return Object.keys(input).length > 0;
  }
}

function StreamingToolPlaceholder({ toolName }: { toolName: string }) {
  return (
    <div className="text-muted-foreground flex min-h-6 items-center gap-2 px-2 py-1 text-xs">
      <Loader2 className="size-3.5 shrink-0 animate-spin motion-reduce:animate-none" />
      <span>
        {toolName}
        <span className="animate-pulse">...</span>
      </span>
    </div>
  );
}

export const ToolPartRenderer = memo(function ToolPartRenderer({
  part,
}: {
  part: Extract<Part, { type: 'tool' }>;
}) {
  if (!shouldRenderToolPart(part)) return null;
  return <ToolPartDetailBoundary part={part}>{renderToolPart}</ToolPartDetailBoundary>;
});

function renderToolPart(part: Extract<Part, { type: 'tool' }>) {
  return <ToolPartCard part={part} />;
}

function ToolPartCard({ part }: { part: Extract<Part, { type: 'tool' }> }) {
  const backgroundResult = readBackgroundResult(part);
  if (backgroundResult) return <BackgroundResultCard part={part} result={backgroundResult} />;
  if (
    part.state.status === 'error' &&
    !['question', 'suggest', 'chart', 'permission'].includes(part.tool)
  ) {
    return (
      <ToolErrorCard
        toolName={part.tool}
        error={part.state.error}
        context={
          part.tool === 'apply_patch'
            ? readApplyPatchInputPaths(part.state.input?.patchText)
                .map(cloudAgentFileLabel)
                .join(', ')
            : getToolInputPath(getToolArguments(part))
        }
      />
    );
  }

  if (
    (part.state.status === 'pending' || part.state.status === 'running') &&
    !hasRequiredInput(part)
  ) {
    return <StreamingToolPlaceholder toolName={part.tool} />;
  }

  switch (part.tool) {
    case 'read':
      return <ReadToolCard toolPart={part} />;
    case 'edit':
      return <EditToolCard toolPart={part} />;
    case 'write':
      return <WriteToolCard toolPart={part} />;
    case 'apply_patch':
      return <ApplyPatchToolCard toolPart={part} />;
    case 'bash':
      return <BashToolCard toolPart={part} />;
    case 'background_process':
      return <BackgroundProcessToolCard toolPart={part} />;
    case 'schedule_wakeup':
    case 'cancel_wakeup':
    case 'cron_create':
    case 'cron_list':
    case 'cron_delete':
      return <ScheduledTaskToolCard toolPart={part} />;
    case 'glob':
      return <GlobToolCard toolPart={part} />;
    case 'grep':
      return <GrepToolCard toolPart={part} />;
    case 'webfetch':
      return <WebFetchToolCard toolPart={part} />;
    case 'websearch':
    case 'codesearch':
      return <WebSearchToolCard toolPart={part} />;
    case 'list':
      return <ListToolCard toolPart={part} />;
    case 'todowrite':
      return <TodoWriteToolCard toolPart={part} />;
    case 'question':
      return <QuestionToolStatus toolPart={part} />;
    case 'suggest':
      return <SuggestToolCard toolPart={part} />;
    case 'skill':
      return <SkillToolCard toolPart={part} />;
    default:
      return <GenericToolCard toolPart={part} />;
  }
}

const SAFE_PDF_DATA_URL =
  /^data:application\/pdf;base64,(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

/**
 * Renders a FilePart
 * For images, renders an img tag
 * For other files, renders a download link
 * Handles stripped file parts (where url is empty) gracefully
 */
export function FilePartRenderer({ part }: { part: Extract<Part, { type: 'file' }> }) {
  const isImage = part.mime.startsWith('image/');
  const imageSrc = isImage ? toSafeImageSrc(part.url) : undefined;
  const inlinePdf = part.mime === 'application/pdf' && SAFE_PDF_DATA_URL.test(part.url);
  const fileHref = isImage
    ? undefined
    : (toSafeHttpUrl(part.url) ?? (inlinePdf ? part.url : undefined));
  const hasUrl = Boolean(imageSrc ?? fileHref);

  // Handle stripped file parts (content not stored in memory/IndexedDB)
  if (!hasUrl) {
    const label = isImage ? 'Image' : 'File';
    const displayName = part.filename || `${label} attachment`;
    return (
      <div className="bg-muted/30 border-muted my-2 flex items-center gap-2 rounded-md border px-3 py-2">
        <span className="text-muted-foreground text-sm">{displayName}</span>
      </div>
    );
  }

  if (isImage && imageSrc) {
    return (
      <div className="my-2">
        <img
          src={imageSrc}
          alt={part.filename || 'Image attachment'}
          className="max-h-96 max-w-full rounded-md object-contain"
        />
        {part.filename && <div className="text-muted-foreground mt-1 text-xs">{part.filename}</div>}
      </div>
    );
  }

  return (
    <div className="bg-muted/30 border-muted my-2 flex items-center gap-2 rounded-md border px-3 py-2">
      <span className="text-sm">{part.filename || 'File attachment'}</span>
      {fileHref && (
        <a
          href={fileHref}
          download={inlinePdf ? part.filename || 'attachment.pdf' : undefined}
          target={inlinePdf ? undefined : '_blank'}
          rel="noopener noreferrer"
          className="text-primary text-xs hover:underline"
        >
          Download
        </a>
      )}
      <span className="text-muted-foreground text-xs">({part.mime})</span>
    </div>
  );
}

const REASONING_BODY_CLASS = 'text-muted-foreground max-h-64';

function ReasoningBody({ text, streaming }: { text: string; streaming: boolean }) {
  const { body } = getReasoningPresentation(text);
  if (!body) return null;
  return <ToolMarkdown content={body} className={REASONING_BODY_CLASS} streaming={streaming} />;
}

/**
 * Renders a ReasoningPart as a collapsible card matching tool card visual language
 */
export const ReasoningPartRenderer = memo(function ReasoningPartRenderer({
  part,
  isStreaming,
}: {
  part: Extract<Part, { type: 'reasoning' }>;
  isStreaming?: boolean;
}) {
  const streaming = (isStreaming ?? true) && isPartStreaming(part);

  if (!shouldRenderReasoningPart(part)) {
    return null;
  }

  const { title, hasBody } = getReasoningSummary(part.text);
  if (!title && !hasBody) return null;
  const header = getReasoningHeader(title, part.time, streaming);

  if (!hasBody) {
    return (
      <div className="text-muted-foreground flex min-h-6 items-center gap-2 px-2 py-1 text-xs">
        {streaming ? (
          <Loader2 className="size-3.5 shrink-0 animate-spin motion-reduce:animate-none" />
        ) : (
          <Brain className="size-3.5 shrink-0" />
        )}
        <span className="min-w-0 truncate" title={header}>
          {header}
        </span>
      </div>
    );
  }

  return (
    <ToolCardShell icon={Brain} title={header} status={streaming ? 'running' : 'completed'}>
      <ReasoningBody text={part.text} streaming={streaming} />
    </ToolCardShell>
  );
});

export function SubtaskPartRenderer({ part }: { part: Extract<Part, { type: 'subtask' }> }) {
  return (
    <div className="bg-muted/30 border-muted my-2 rounded-md border px-3 py-2">
      <div className="flex items-center gap-2">
        <div className="bg-primary/20 text-primary rounded px-2 py-0.5 text-xs font-medium">
          Subtask
        </div>
        <span className="text-sm font-medium">{part.agent}</span>
      </div>
      {part.description && <p className="text-muted-foreground mt-1 text-sm">{part.description}</p>}
      {part.prompt && (
        <div className="text-muted-foreground border-muted/50 mt-2 border-t pt-2 text-xs">
          <span className="font-medium">Prompt: </span>
          {part.prompt.length > 100 ? `${part.prompt.slice(0, 100)}...` : part.prompt}
        </div>
      )}
    </div>
  );
}

/**
 * Renders unknown part types with a graceful fallback
 */
export function UnknownPartRenderer({ part }: { part: Part }) {
  return (
    <div className="bg-muted/20 border-muted/50 my-2 rounded-md border px-3 py-2">
      <div className="text-muted-foreground text-xs">
        Unknown part type: {(part as { type: string }).type}
      </div>
    </div>
  );
}
