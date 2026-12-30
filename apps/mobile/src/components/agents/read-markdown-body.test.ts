import * as React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { prepareReadMarkdownBody, ReadMarkdownBody } from './read-markdown-body';
import { type MarkdownBody } from './read-tool-markdown';

import '@/i18n';
import type * as ReactI18next from 'react-i18next';

const copy: Record<string, string> = {
  'agentChat.filePart.fileEmpty': 'This file is empty.',
  'common.contentTruncated': 'Content truncated',
  'common.truncated': 'Truncated',
};

vi.mock('react-i18next', async importOriginal => {
  const actual = await importOriginal<typeof ReactI18next>();
  return {
    ...actual,
    useTranslation: () => {
      const i18n = actual.getI18n();
      return { t: (key: string) => copy[key] ?? key, i18n };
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

type ReactInternals = {
  __CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE: {
    H: unknown;
  };
};

type MemoSlot = {
  deps: readonly unknown[] | undefined;
  value: unknown;
};

function sameDeps(previous: readonly unknown[] | undefined, next: readonly unknown[] | undefined) {
  if (previous === undefined || next === undefined || previous.length !== next.length) {
    return false;
  }
  return previous.every((dep, index) => Object.is(dep, next[index]));
}

/**
 * Runs ReadMarkdownBody through a persistent useMemo dispatcher so repeated
 * calls model re-renders of one mounted component instead of fresh mounts.
 */
function createReadMarkdownBodyRenderer() {
  const memoSlots: MemoSlot[] = [];

  return function render(body: MarkdownBody): React.ReactElement {
    let hookIndex = 0;
    const dispatcher = {
      useMemo: <T>(factory: () => T, deps?: readonly unknown[]): T => {
        const slotIndex = hookIndex;
        hookIndex += 1;
        const slot = memoSlots[slotIndex] ?? { deps: undefined, value: undefined };
        memoSlots[slotIndex] = slot;
        if (!sameDeps(slot.deps, deps)) {
          slot.deps = deps ? [...deps] : undefined;
          slot.value = factory();
        }
        return slot.value as T;
      },
    };
    const reactInternals = React as typeof React & ReactInternals;
    const internals =
      reactInternals.__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE;
    const previousDispatcher = internals.H;
    internals.H = dispatcher;
    try {
      // eslint-disable-next-line new-cap, react-compiler-runtime/react-compiler-runtime -- direct function call
      return ReadMarkdownBody({ body });
    } finally {
      internals.H = previousDispatcher;
    }
  };
}

function renderReadMarkdownBody(body: MarkdownBody): React.ReactElement {
  return createReadMarkdownBodyRenderer()(body);
}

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

function markdownValue(root: React.ReactElement): string | undefined {
  const element = findByType(root, 'ChatMarkdownText')[0];
  return (element?.props as { value?: string } | undefined)?.value;
}

describe('ReadMarkdownBody', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('renders the full markdown with no nested tap action', () => {
    const root = renderReadMarkdownBody({ text: longText, footer: undefined });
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
    const root = renderReadMarkdownBody({
      text: `\`\`\`\n${'x\n'.repeat(500_000)}`,
      footer: undefined,
    });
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

  it('balances an untruncated document before rendering', () => {
    const root = renderReadMarkdownBody({ text: '```ts\nconst value = 1;', footer: undefined });
    const first = findByType(root, 'ChatMarkdownText')[0];
    expect((first?.props as { value?: string } | undefined)?.value).toBe(
      '```ts\nconst value = 1;\n```'
    );
  });

  it('reuses capped-prefix preparation and fence balancing across re-renders', () => {
    const text = `\`\`\`\n${'x\n'.repeat(60_000)}`;
    const render = createReadMarkdownBodyRenderer();
    const sliceSpy = vi.spyOn(String.prototype, 'slice');
    const splitSpy = vi.spyOn(String.prototype, 'split');

    const firstRoot = render({ text, footer: undefined });
    const sliceCallsAfterFirst = sliceSpy.mock.calls.length;
    const splitCallsAfterFirst = splitSpy.mock.calls.length;

    const secondRoot = render({ text, footer: 'updated footer' });
    const sliceCallsAfterSecond = sliceSpy.mock.calls.length;
    const splitCallsAfterSecond = splitSpy.mock.calls.length;

    const firstValue = markdownValue(firstRoot);
    const secondValue = markdownValue(secondRoot);

    expect(sliceCallsAfterFirst).toBeGreaterThan(0);
    expect(splitCallsAfterFirst).toBeGreaterThan(0);
    expect(secondValue).toBe(firstValue);
    expect(secondValue?.endsWith('\n```')).toBe(true);
    expect(sliceCallsAfterSecond).toBe(sliceCallsAfterFirst);
    expect(splitCallsAfterSecond).toBe(splitCallsAfterFirst);
  });

  it('recomputes the capped prefix and fences when the body text changes', () => {
    const render = createReadMarkdownBodyRenderer();
    const firstRoot = render({ text: '```ts\nconst first = 1;', footer: undefined });
    const secondRoot = render({ text: '```ts\nconst second = 2;', footer: undefined });

    const firstValue = markdownValue(firstRoot);
    const secondValue = markdownValue(secondRoot);

    expect(firstValue).toBe('```ts\nconst first = 1;\n```');
    expect(secondValue).toBe('```ts\nconst second = 2;\n```');
  });

  it('prepares a capped prefix with balanced fences', () => {
    const text = `\`\`\`\n${'x\n'.repeat(60_000)}`;
    const prepared = prepareReadMarkdownBody(text);
    expect(prepared.isTruncated).toBe(true);
    expect(prepared.value.endsWith('\n```')).toBe(true);
    expect(prepared.value.length).toBeLessThan(50_010);
  });

  it('renders the footer text when present', () => {
    const footer = 'lines 201–400 of 1,450';
    const root = renderReadMarkdownBody({ text: '# Title', footer });
    const texts = findByType(root, 'Text');
    expect(texts.some(el => (el.props as { children?: unknown }).children === footer)).toBe(true);
  });

  it('shows the empty-file line and no markdown for an empty body', () => {
    const root = renderReadMarkdownBody({ text: '', footer: undefined });
    const texts = findByType(root, 'Text');
    expect(
      texts.some(el => (el.props as { children?: unknown }).children === 'This file is empty.')
    ).toBe(true);
    expect(findByType(root, 'ChatMarkdownText')).toHaveLength(0);
  });
});
