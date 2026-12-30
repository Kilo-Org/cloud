'use client';

import Link from 'next/link';
import type { ReactNode } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { slugifyMarkdownHeading } from '@/lib/kfactory/document-links';
import { toSafeHttpUrl, toSafeImageSrc } from '@/lib/safe-http-url';

export type ViewerMarkdownLink = {
  href: string;
  imageSrc?: string;
};

export type ViewerMarkdownLinks = Record<string, ViewerMarkdownLink>;

const markdownLinkClassName =
  'text-link hover:text-link-hover rounded-sm underline underline-offset-4 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none';

function isRelativeMarkdownUrl(url: string) {
  const trimmed = url.trim();
  if (!trimmed || trimmed.startsWith('//')) return false;
  return !/^[A-Za-z][A-Za-z0-9+.-]*:/.test(trimmed);
}

function transformMarkdownUrl(url: string, key: string) {
  const trimmed = url.trim();
  if (!trimmed) return undefined;
  if (key === 'src') {
    const safeImage = toSafeImageSrc(trimmed);
    if (safeImage) return safeImage;
  }
  const external = toSafeHttpUrl(trimmed);
  if (external) return external;
  if (trimmed.startsWith('#')) return trimmed;
  if (isRelativeMarkdownUrl(trimmed)) return trimmed;
  return undefined;
}

function headingText(children: ReactNode): string {
  if (typeof children === 'string' || typeof children === 'number') return String(children);
  if (Array.isArray(children)) return children.map(headingText).join('');
  if (children && typeof children === 'object' && 'props' in children) {
    const props = (children as { props?: { children?: ReactNode } }).props;
    return headingText(props?.children);
  }
  return '';
}

export function ViewerMarkdown({
  content,
  links = {},
}: {
  content: string;
  links?: ViewerMarkdownLinks;
}) {
  const slugCounts = new Map<string, number>();
  const headingId = (children: ReactNode) => {
    const base = slugifyMarkdownHeading(headingText(children)) || 'section';
    const count = slugCounts.get(base) ?? 0;
    slugCounts.set(base, count + 1);
    return count === 0 ? base : `${base}-${count}`;
  };

  const makeHeading = (tag: 'h1' | 'h2' | 'h3' | 'h4' | 'h5' | 'h6') => {
    const Heading = tag;
    return function HeadingRenderer({ children }: { children?: ReactNode }) {
      return <Heading id={headingId(children)}>{children}</Heading>;
    };
  };

  return (
    <div className="prose prose-sm prose-invert prose-headings:text-foreground prose-headings:font-semibold prose-p:text-foreground prose-li:text-foreground prose-strong:text-foreground prose-code:text-foreground prose-th:text-foreground prose-td:text-foreground prose-blockquote:text-muted-foreground prose-pre:bg-surface-raised prose-pre:text-foreground prose-hr:border-border max-w-none text-foreground wrap-break-word [&_code]:break-all [&_pre]:overflow-x-auto">
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        components={{
          a: ({ href, children }) => {
            if (!href) return <>{children}</>;
            const target = links[href];
            if (target) {
              return (
                <Link prefetch={false} href={target.href} className={markdownLinkClassName}>
                  {children}
                </Link>
              );
            }
            if (href.startsWith('#')) {
              return (
                <a href={href} className={markdownLinkClassName}>
                  {children}
                </a>
              );
            }
            const safeHref = toSafeHttpUrl(href);
            if (!safeHref) return <>{children}</>;
            return (
              <a
                href={safeHref}
                target="_blank"
                rel="noopener noreferrer"
                className={markdownLinkClassName}
              >
                {children}
              </a>
            );
          },
          img: ({ src, alt, title }) => {
            const srcString = typeof src === 'string' ? src : undefined;
            const resolved = srcString ? links[srcString] : undefined;
            const imageSrc =
              resolved?.imageSrc ?? (srcString ? toSafeImageSrc(srcString) : undefined);
            if (!imageSrc) return alt ? <span>{alt}</span> : null;
            const image = (
              <img
                src={imageSrc}
                alt={alt ?? ''}
                title={title}
                loading="lazy"
                decoding="async"
                className="my-3 max-w-full rounded-md border border-border bg-surface-raised transition-colors hover:border-foreground/40"
              />
            );
            if (!resolved?.href) return image;
            return (
              <Link prefetch={false} href={resolved.href} className="inline-block max-w-full">
                {image}
              </Link>
            );
          },
          h1: makeHeading('h1'),
          h2: makeHeading('h2'),
          h3: makeHeading('h3'),
          h4: makeHeading('h4'),
          h5: makeHeading('h5'),
          h6: makeHeading('h6'),
        }}
        urlTransform={transformMarkdownUrl}
      >
        {content}
      </ReactMarkdown>
    </div>
  );
}
