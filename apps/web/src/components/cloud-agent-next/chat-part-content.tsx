'use client';

import ReactMarkdown from 'react-markdown';
import type { Components, Options } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { createContext, memo, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { CopyMessageButton } from '@/components/shared/CopyMessageButton';
import type { ComponentProps, ReactNode } from 'react';
import { createMarkdownParseCachePlugin, useMarkdownParseCache } from './markdown-parse-cache';
import { toSafeHttpUrl, toSafeImageSrc } from '@/lib/safe-http-url';
import { parsePreviewLinkTarget, previewLinkUrl } from '@/lib/cloud-agent/preview-link';
import { usePreviewLinks } from './use-preview';
import type { Part } from './types';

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
