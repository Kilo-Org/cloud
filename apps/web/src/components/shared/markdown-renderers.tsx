'use client';

import { createContext, useContext } from 'react';
import type { ComponentProps, ReactNode } from 'react';
import { toSafeHttpUrl } from '@/lib/safe-http-url';

/** True when the link text is the address itself, as in a bare autolinked URL. */
export function isAddressText(children: ReactNode, href: string): boolean {
  const text = Array.isArray(children) && children.length === 1 ? children[0] : children;
  return text === href;
}

/** True inside a markdown link, so a nested image stays plain text. */
export const InsideLinkContext = createContext(false);

export function MarkdownLink({ href, children }: { href?: string; children?: ReactNode }) {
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

type MarkdownLinkComponent = (props: { href?: string; children?: ReactNode }) => ReactNode;

/** An image source renders as a link, or as its label when a surrounding link already wraps it. */
export function createMarkdownImageRenderer(
  LinkComponent: MarkdownLinkComponent = MarkdownLink
): (props: ComponentProps<'img'>) => ReactNode {
  return function MarkdownImage({ src, alt }) {
    const insideLink = useContext(InsideLinkContext);
    const label = alt || 'Image';
    if (insideLink) {
      return <>{label}</>;
    }
    return <LinkComponent href={typeof src === 'string' ? src : undefined}>{label}</LinkComponent>;
  };
}

export const MarkdownImage = createMarkdownImageRenderer();

type MarkdownCodeNode = {
  type: string;
  tagName?: string;
  value?: string;
  children?: readonly MarkdownCodeNode[];
};

/** Extracts the text of a fenced code block from a markdown `pre` node. */
export function getMarkdownCodeBlockContent(node: MarkdownCodeNode | undefined): string | null {
  const code = node?.children?.[0];
  if (code?.type !== 'element' || code.tagName !== 'code') return null;
  const content = (code.children ?? [])
    .map(child => (child.type === 'text' ? child.value : ''))
    .join('');
  return content.replace(/\n$/, '');
}
