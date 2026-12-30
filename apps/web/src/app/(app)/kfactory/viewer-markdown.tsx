'use client';

import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import type { ReactNode } from 'react';
import { toSafeHttpUrl } from '@/lib/safe-http-url';

function LinkRenderer({ href, children }: { href?: string; children?: ReactNode }) {
  const safeHref = href ? toSafeHttpUrl(href) : undefined;
  if (!safeHref) return <>{children}</>;
  return (
    <a
      href={safeHref}
      target="_blank"
      rel="noopener noreferrer"
      className="text-link hover:text-link-hover rounded-sm underline underline-offset-4 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
    >
      {children}
    </a>
  );
}

function ImageRenderer({ alt }: { alt?: string }) {
  return <>{alt || 'Image'}</>;
}

export function ViewerMarkdown({ content }: { content: string }) {
  return (
    <div className="prose prose-sm prose-invert prose-headings:text-foreground prose-headings:font-semibold prose-p:text-foreground prose-li:text-foreground prose-strong:text-foreground prose-code:text-foreground prose-th:text-foreground prose-td:text-foreground prose-blockquote:text-muted-foreground prose-pre:bg-surface-raised prose-pre:text-foreground prose-hr:border-border max-w-none text-foreground wrap-break-word [&_code]:break-all [&_pre]:overflow-x-auto">
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        components={{ a: LinkRenderer, img: ImageRenderer }}
        urlTransform={toSafeHttpUrl}
      >
        {content}
      </ReactMarkdown>
    </div>
  );
}
