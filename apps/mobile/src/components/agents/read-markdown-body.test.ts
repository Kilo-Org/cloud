import * as React from 'react';
import { describe, expect, it, vi } from 'vitest';

import { ReadMarkdownBody } from './read-markdown-body';

import '@/i18n';
import type * as ReactI18next from 'react-i18next';

vi.mock('react', async importOriginal => {
  const actual = await importOriginal<typeof React>();
  return {
    ...actual,
    useMemo: <T>(fn: () => T): T => fn(),
  };
});
vi.mock('react-i18next', async importOriginal => {
  const actual = await importOriginal<typeof ReactI18next>();
  return {
    ...actual,
    useTranslation: () => {
      const i18n = actual.getI18n();
      return { t: i18n.t.bind(i18n), i18n };
    },
  };
});

vi.mock('react-native', () => ({ View: 'View', Pressable: 'Pressable' }));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('./bubble-text-selection-context', () => ({
  useTranscriptTextSelectable: () => true,
}));
vi.mock('./chat-markdown-text', () => ({ ChatMarkdownText: 'ChatMarkdownText' }));

/** A markdown body over 2000 chars — the removed inline cap. */
const longText = `${'# Heading\n'.repeat(50)}\n`.repeat(20);

function findAll(
  node: unknown,
  predicate: (el: React.ReactElement) => boolean
): React.ReactElement[] {
  const matches: React.ReactElement[] = [];
  function walk(value: unknown): void {
    if (value == null || typeof value === 'string' || typeof value === 'number') {
      return;
    }
    if (Array.isArray(value)) {
      for (const child of value) {
        walk(child);
      }
      return;
    }
    if (React.isValidElement(value)) {
      if (predicate(value)) {
        matches.push(value);
      }
      const props = value.props as Record<string, unknown>;
      // Walk the rendered output of function components so their
      // children are visible to predicate matching.
      if (typeof value.type === 'function') {
        walk((value.type as React.FunctionComponent<unknown>)(props));
      }
      walk(props.children);
    }
  }
  walk(node);
  return matches;
}

function findByType(root: React.ReactElement, type: string): React.ReactElement[] {
  return findAll(root, el => el.type === type);
}

describe('ReadMarkdownBody', () => {
  it('renders the full markdown with no nested tap action', () => {
    // eslint-disable-next-line new-cap, react-compiler-runtime/react-compiler-runtime -- direct function call
    const root = ReadMarkdownBody({
      body: { text: longText, footer: undefined },
    }) as unknown as React.ReactElement;
    const markdown = findByType(root, 'ChatMarkdownText');
    expect(markdown).toHaveLength(1);
    const markdownElement = markdown[0];
    if (!markdownElement) {
      throw new Error('markdown not found');
    }
    expect((markdownElement.props as { value?: unknown }).value).toBe(longText);
    expect((markdownElement.props as { selectable?: unknown }).selectable).toBe(true);
    expect(findByType(root, 'Pressable')).toHaveLength(0);
  });

  it('bounds an oversized document, closes its open fence and says it was cut', () => {
    // eslint-disable-next-line new-cap, react-compiler-runtime/react-compiler-runtime -- direct function call
    const root = ReadMarkdownBody({
      body: { text: `\`\`\`\n${'x\n'.repeat(500_000)}`, footer: undefined },
    }) as unknown as React.ReactElement;
    const first = findByType(root, 'ChatMarkdownText')[0];
    expect(first).toBeDefined();
    const value = (first?.props as { value?: string } | undefined)?.value ?? '';
    expect(value.length).toBeLessThan(51_000);
    expect(value.endsWith('\n```')).toBe(true);
    const texts = findByType(root, 'Text');
    expect(texts.some(el => (el.props as { children?: unknown }).children === 'Truncated')).toBe(
      true
    );
  });

  it('balances fences on the capped visible text for a read body even when untruncated', () => {
    // eslint-disable-next-line new-cap, react-compiler-runtime/react-compiler-runtime -- direct function call
    const root = ReadMarkdownBody({
      body: { text: '```ts\nconst x = 1;', footer: undefined, balanceFences: true },
    }) as unknown as React.ReactElement;
    const markdown = findByType(root, 'ChatMarkdownText')[0];
    expect((markdown?.props as { value?: string } | undefined)?.value).toBe(
      '```ts\nconst x = 1;\n```'
    );
  });

  it('keeps an unflagged write body balanced only when truncated', () => {
    // eslint-disable-next-line new-cap, react-compiler-runtime/react-compiler-runtime -- direct function call
    const root = ReadMarkdownBody({
      body: { text: '```ts\nconst x = 1;', footer: undefined },
    }) as unknown as React.ReactElement;
    const markdown = findByType(root, 'ChatMarkdownText')[0];
    expect((markdown?.props as { value?: string } | undefined)?.value).toBe('```ts\nconst x = 1;');
  });

  it('renders the footer text when present', () => {
    const footer = 'lines 201–400 of 1,450';
    // eslint-disable-next-line new-cap, react-compiler-runtime/react-compiler-runtime -- direct function call
    const root = ReadMarkdownBody({
      body: { text: '# Title', footer },
    }) as unknown as React.ReactElement;
    const texts = findByType(root, 'Text');
    expect(texts.some(el => (el.props as { children?: unknown }).children === footer)).toBe(true);
  });

  it('shows the empty-file line and no markdown for an empty body', () => {
    // eslint-disable-next-line new-cap, react-compiler-runtime/react-compiler-runtime -- direct function call
    const root = ReadMarkdownBody({
      body: { text: '', footer: undefined },
    }) as unknown as React.ReactElement;
    const texts = findByType(root, 'Text');
    expect(
      texts.some(el => (el.props as { children?: unknown }).children === 'This file is empty.')
    ).toBe(true);
    expect(findByType(root, 'ChatMarkdownText')).toHaveLength(0);
  });
});
