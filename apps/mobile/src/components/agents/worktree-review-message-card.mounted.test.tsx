import { type ParsedWorktreeReview } from '@kilocode/app-shared/worktree-review';
import { createElement, type ReactNode } from 'react';
import { act, TestRenderer } from '@/test/renderer';
import { describe, expect, it, vi } from 'vitest';

import { i18n } from '@/i18n';

import { WorktreeReviewMessageCard } from './worktree-review-message-card';

vi.mock('react-native', () => ({
  I18nManager: { isRTL: false },
  Platform: { OS: 'android' },
  Pressable: 'Pressable',
  ScrollView: 'ScrollView',
  useColorScheme: () => 'light',
  View: 'View',
}));
vi.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0 }),
}));
vi.mock('@/lib/hooks/use-theme-colors', () => ({
  useThemeColors: () => ({ mutedForeground: '#6f6a61' }),
}));
vi.mock('@/lib/format', () => ({ formatNumber: String }));
vi.mock('@/components/sheet-header', () => ({ SheetHeader: 'SheetHeader' }));
vi.mock('@/components/ui/card', () => ({ Card: 'Card' }));
vi.mock('@/components/ui/icons', () => ({ MessageSquareText: 'MessageSquareText' }));
vi.mock('@/components/ui/row-chevron', () => ({ RowChevron: 'RowChevron' }));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('./session-page-sheet', async () => {
  const React = await import('react');
  return {
    SessionPageSheet: ({ visible, children }: { visible?: boolean; children?: ReactNode }) =>
      visible ? React.createElement('SessionPageSheet', null, children) : null,
  };
});

const CAPTURE = {
  userId: '00000000-0000-4000-8000-000000000001',
  organizationId: undefined,
  workspaceScope: 'worktree:fixture',
  sourceCloudAgentSessionId: '00000000-0000-4000-8000-000000000002',
  revision: 1,
  capturedAt: '2026-12-01T10:00:00.000Z',
  comparison: { baseRef: 'main', mergeBase: 'a'.repeat(40), head: 'b'.repeat(40) },
};

function comment(
  id: string,
  anchor: Readonly<{ path: string; line: number; quote: string }>,
  text: string
) {
  return {
    id,
    text,
    anchor: {
      capture: CAPTURE,
      path: anchor.path,
      range: { side: 'additions' as const, startLine: anchor.line, endLine: anchor.line },
      quote: {
        source: 'saved-patch' as const,
        lines: [{ lineNumber: anchor.line, kind: 'addition' as const, text: anchor.quote }],
      },
    },
  };
}

function reviewWithCounts(fileCount: number, commentCount: number): ParsedWorktreeReview {
  const paths = Array.from({ length: fileCount }, (_, index) => `src/file-${index + 1}.ts`);
  const comments = Array.from({ length: commentCount }, (_, index) =>
    comment(
      `fixture-comment-${index + 1}`,
      {
        path: paths[index % paths.length] ?? 'src/file-1.ts',
        line: index + 1,
        quote: `const value${index + 1} = true;\n`,
      },
      `Comment ${index + 1}`
    )
  );
  return { overall: 'Tighten the edge handling.', comments };
}

async function mountCard(review: ParsedWorktreeReview) {
  const holder: { current?: TestRenderer.ReactTestRenderer } = {};
  await act(async () => {
    await Promise.resolve();
    holder.current = TestRenderer.create(createElement(WorktreeReviewMessageCard, { review }));
  });
  if (!holder.current) {
    throw new Error('renderer was not created');
  }
  return holder.current;
}

function textValues(root: TestRenderer.ReactTestInstance): string[] {
  return root
    .findAll(node => String(node.type) === 'Text')
    .map(node =>
      node.children.filter((child): child is string => typeof child === 'string').join('')
    );
}

function summaryFor(files: number, comments: number): string {
  return i18n.t('agentChat.transcriptCards.worktreeReview.summary', {
    files: String(files),
    comments: String(comments),
  });
}

describe('WorktreeReviewMessageCard mounted', () => {
  it('renders a compact feedback card with the file and comment summary', async () => {
    const review = reviewWithCounts(2, 2);
    const renderer = await mountCard(review);
    const texts = textValues(renderer.root);
    const summary = summaryFor(2, 2);

    expect(texts).toContain(i18n.t('agentChat.transcriptCards.worktreeReview.title'));
    expect(texts).toContain(summary);
    const pressable = renderer.root.findByType('Pressable');
    expect(pressable.props.accessibilityRole).toBe('button');
    expect(pressable.props.accessibilityLabel).toBe(
      i18n.t('agentChat.transcriptCards.worktreeReview.cardAccessibility', { summary })
    );
    expect(renderer.root.findAllByType('RowChevron')).toHaveLength(1);
    expect(renderer.root.findAllByType('SessionPageSheet')).toHaveLength(0);
  });

  it('renders the single-count summary for a one-file, one-comment review', async () => {
    const renderer = await mountCard(reviewWithCounts(1, 1));

    expect(textValues(renderer.root)).toContain(summaryFor(1, 1));
  });

  it('opens a read-only sheet with the overall comment and grouped file comments', async () => {
    const review = reviewWithCounts(2, 2);
    const renderer = await mountCard(review);
    const pressable = renderer.root.findByType('Pressable');

    act(() => {
      (pressable.props.onPress as () => void)();
    });

    expect(renderer.root.findAllByType('SessionPageSheet')).toHaveLength(1);
    expect(renderer.root.findAllByType('Pressable')).toHaveLength(1);
    const header = renderer.root.findByType('SheetHeader');
    expect(header.props.title).toBe(
      i18n.t('agentChat.transcriptCards.worktreeReview.sheetTitle', { commentCount: '2' })
    );
    const texts = textValues(renderer.root);
    expect(texts).toContain(i18n.t('agentChat.transcriptCards.worktreeReview.sheetDescription'));
    expect(texts).toContain(i18n.t('agentChat.transcriptCards.worktreeReview.overallComment'));
    expect(texts).toContain('Tighten the edge handling.');
    expect(texts).toContain('src/file-1.ts');
    expect(texts).toContain('src/file-2.ts');
    expect(texts).toContain(i18n.t('agentChat.transcriptCards.worktreeReview.line', { line: '1' }));
    expect(texts).toContain('Comment 1');
    expect(texts).toContain('Comment 2');
  });
});
