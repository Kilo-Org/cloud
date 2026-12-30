'use client';

import { memo, useCallback, useMemo, type ReactNode, type RefObject } from 'react';
import ReactMarkdown from 'react-markdown';
import type { Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { CopyMessageButton } from '@/components/shared/CopyMessageButton';
import { toSafeHttpUrl } from '@/lib/safe-http-url';
import { cn } from '@/lib/utils';
import { createMarkdownParseCachePlugin, useMarkdownParseCache } from './markdown-parse-cache';
import { useToolDetail } from './ToolPartDetail';
import { useStreamingCoalescedText } from './use-streaming-coalesced-text';
import { useStickToBottom } from './hooks/useStickToBottom';

type ToolCodeBlockProps = {
  content: string;
  label: string;
  isStreaming?: boolean;
  compact?: boolean;
  icon?: ReactNode;
  className?: string;
  maxHeightClassName?: string;
  scrollRef?: RefObject<HTMLPreElement | null>;
  onScroll?: () => void;
  stickToBottom?: boolean;
};

export function ToolCodeBlock({
  content,
  label,
  isStreaming = false,
  compact = false,
  icon,
  className,
  maxHeightClassName = 'max-h-80',
  scrollRef,
  onScroll,
  stickToBottom = false,
}: ToolCodeBlockProps) {
  const detail = useToolDetail();
  const displayedContent = useStreamingCoalescedText(content, isStreaming);
  const stickToBottomState = useStickToBottom<HTMLPreElement>(displayedContent, stickToBottom);
  const setPreRef = useCallback(
    (node: HTMLPreElement | null) => {
      stickToBottomState.ref.current = node;
      if (scrollRef) scrollRef.current = node;
    },
    [scrollRef, stickToBottomState.ref]
  );
  const handleScroll = () => {
    if (stickToBottom) stickToBottomState.onScroll();
    onScroll?.();
  };
  // Until the complete call loads, copying takes only the visible preview.
  const copiesPreview = detail !== null && detail.state.status !== 'complete';
  const copyButton = (
    <CopyMessageButton
      getText={() => content}
      label={`Copy ${label.toLowerCase()}${copiesPreview ? ' preview' : ''}`}
      className={compact ? 'mt-1 shrink-0' : undefined}
    />
  );

  return (
    <div
      className={cn(
        'not-prose text-foreground min-w-0',
        compact ? 'flex items-start gap-2' : 'space-y-1',
        className
      )}
    >
      {compact ? (
        icon && (
          <span
            className="text-muted-foreground mt-2 flex h-[1lh] shrink-0 items-center text-xs leading-relaxed"
            aria-hidden="true"
          >
            {icon}
          </span>
        )
      ) : (
        <div className="text-muted-foreground flex items-center justify-between gap-2 text-xs">
          <span>{label}</span>
          {copyButton}
        </div>
      )}
      <pre
        ref={setPreRef}
        onScroll={handleScroll}
        role="region"
        tabIndex={0}
        aria-label={label}
        aria-busy={isStreaming || undefined}
        className={cn(
          'bg-background focus-visible:ring-ring max-w-full overflow-auto rounded-md p-2 font-mono text-xs leading-relaxed focus-visible:ring-2 focus-visible:outline-none',
          maxHeightClassName,
          compact && 'min-w-0 flex-1'
        )}
      >
        <code>{displayedContent}</code>
      </pre>
      {compact && copyButton}
    </div>
  );
}

function ToolLink({ href, children }: { href?: string; children?: ReactNode }) {
  const safeHref = toSafeHttpUrl(href);
  if (!safeHref) return <>{children}</>;
  return (
    <a
      href={safeHref}
      target="_blank"
      rel="noopener noreferrer"
      className="text-link focus-visible:ring-ring rounded-sm underline underline-offset-2 focus-visible:ring-2 focus-visible:outline-none"
    >
      {children}
    </a>
  );
}

const markdownComponents: Components = {
  a: ToolLink,
  img: ({ src, alt }) => (
    <ToolLink href={typeof src === 'string' ? src : undefined}>{alt || 'Image'}</ToolLink>
  ),
  pre: ({ node, children }) => {
    const code = node?.children[0];
    if (code?.type !== 'element' || code.tagName !== 'code') return <pre>{children}</pre>;
    const content = code.children.map(child => (child.type === 'text' ? child.value : '')).join('');
    return <ToolCodeBlock content={content.replace(/\n$/, '')} label="Code" />;
  },
};

const baseRemarkPlugins = [remarkGfm];

export const ToolMarkdown = memo(function ToolMarkdown({
  content,
  className,
  streaming = false,
}: {
  content: string;
  className?: string;
  streaming?: boolean;
}) {
  const parseCache = useMarkdownParseCache();
  const displayedContent = useStreamingCoalescedText(content, streaming);
  const plugins = useMemo(
    () =>
      parseCache ? [remarkGfm, createMarkdownParseCachePlugin(parseCache)] : baseRemarkPlugins,
    [parseCache]
  );

  return (
    <div
      role="region"
      tabIndex={0}
      aria-label="Tool output"
      aria-busy={streaming || undefined}
      className={cn(
        'prose prose-sm prose-invert prose-headings:text-foreground prose-strong:text-foreground prose-code:text-foreground prose-th:text-foreground prose-headings:my-2 prose-headings:text-xs prose-headings:font-semibold prose-p:my-1 prose-p:whitespace-pre-wrap prose-ul:my-1 prose-ol:my-1 prose-li:my-0 prose-li:whitespace-pre-wrap prose-pre:my-2 text-foreground focus-visible:ring-ring max-h-80 min-w-0 max-w-none overflow-auto text-xs leading-relaxed focus-visible:ring-2 focus-visible:outline-none [overflow-wrap:anywhere]',
        className
      )}
    >
      {streaming ? (
        <div className="whitespace-pre-wrap">{displayedContent}</div>
      ) : (
        <ReactMarkdown
          remarkPlugins={plugins}
          components={markdownComponents}
          urlTransform={toSafeHttpUrl}
        >
          {content}
        </ReactMarkdown>
      )}
    </div>
  );
});
