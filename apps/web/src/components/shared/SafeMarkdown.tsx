'use client';

import type { Components } from 'react-markdown';
import { createContext, useContext } from 'react';
import type { ComponentProps, ComponentType, ReactNode } from 'react';
import { toSafeHttpUrl } from '@/lib/safe-http-url';

/** True inside a markdown link, so a nested image stays plain text. */
export const InsideLinkContext = createContext(false);

export type MarkdownLinkProps = { href?: string; children?: ReactNode };

export function SafeMarkdownLink({ href, children }: MarkdownLinkProps) {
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
export function createMarkdownComponents(
  LinkRenderer: ComponentType<MarkdownLinkProps> = SafeMarkdownLink
): Components {
  function MarkdownImageRenderer({ src, alt }: ComponentProps<'img'>) {
    const insideLink = useContext(InsideLinkContext);
    const label = alt || 'Image';
    if (insideLink) {
      return <>{label}</>;
    }
    return <LinkRenderer href={typeof src === 'string' ? src : undefined}>{label}</LinkRenderer>;
  }

  return { a: LinkRenderer, img: MarkdownImageRenderer };
}

export const markdownComponents: Components = createMarkdownComponents();

export const safeMarkdownUrlTransform = toSafeHttpUrl;
