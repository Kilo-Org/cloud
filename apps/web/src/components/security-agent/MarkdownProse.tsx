'use client';

import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { memo, type ReactNode } from 'react';
import { toSafeHttpUrl } from '@/lib/safe-http-url';
import { cn } from '@/lib/utils';

function LinkRenderer({ href, children }: { href?: string; children?: ReactNode }) {
  const safeHref = href ? toSafeHttpUrl(href) : undefined;
  if (!safeHref) return <>{children}</>;
  return (
    <a
      href={safeHref}
      target="_blank"
      rel="noopener noreferrer"
      className="focus-visible:ring-ring rounded-sm text-blue-400 underline decoration-blue-400/40 underline-offset-4 hover:text-blue-300 focus-visible:ring-2 focus-visible:outline-none"
    >
      {children}
    </a>
  );
}

function ImageRenderer({ alt }: { alt?: string }) {
  return <>{alt || 'Image'}</>;
}

const remarkPlugins = [remarkGfm];
const components = { a: LinkRenderer, img: ImageRenderer };

const MarkdownContent = memo(function MarkdownContent({ markdown }: { markdown: string }) {
  return (
    <ReactMarkdown
      remarkPlugins={remarkPlugins}
      components={components}
      urlTransform={toSafeHttpUrl}
    >
      {markdown}
    </ReactMarkdown>
  );
});

export const MarkdownProse = memo(function MarkdownProse({
  markdown,
  className,
}: {
  markdown: string;
  className?: string;
}) {
  return (
    <div
      className={cn(
        'prose prose-sm prose-invert text-muted-foreground max-w-none wrap-break-word [&_code]:break-all [&_pre]:overflow-x-auto',
        className
      )}
    >
      <MarkdownContent markdown={markdown} />
    </div>
  );
});
