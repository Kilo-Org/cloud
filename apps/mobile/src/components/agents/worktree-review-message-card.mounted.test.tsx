import { createElement } from 'react';
import { type ParsedWorktreeReview } from '@kilocode/app-shared/worktree-review';
import { act, TestRenderer } from '@/test/renderer';
import { describe, expect, it, vi } from 'vitest';

import { i18n } from '@/i18n';
import { LTR_TEXT_DIRECTION } from '@/lib/rtl-text';

import { WorktreeReviewMessageCard } from './worktree-review-message-card';

const i18nManager = vi.hoisted(() => ({ isRTL: false }));
vi.mock('react-native', () => ({
  I18nManager: i18nManager,
  Platform: { OS: 'android' },
  Pressable: 'Pressable',
  ScrollView: 'ScrollView',
  StyleSheet: { flatten: (style: unknown) => style },
  View: 'View',
}));
vi.mock('@/components/sheet-header', () => ({ SheetHeader: 'SheetHeader' }));
vi.mock('@/components/ui/card', () => ({ Card: 'Card' }));
vi.mock('@/components/ui/icons', () => ({ MessageSquareText: 'MessageSquareText' }));
vi.mock('@/components/ui/row-chevron', () => ({ RowChevron: 'RowChevron' }));
vi.mock('@/components/ui/sheet', () => ({ Sheet: 'Sheet' }));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('@/lib/hooks/use-theme-colors', () => ({
  useThemeColors: () => ({ mutedForeground: '#6f6a61' }),
}));

const CAPTURE = {
  userId: 'user-one',
  organizationId: undefined,
  workspaceScope: 'worktree:one',
  sourceCloudAgentSessionId: 'workspace_fixture',
  revision: 1,
  capturedAt: '2026-11-12T10:00:00.000Z',
  comparison: { baseRef: 'main', mergeBase: 'a'.repeat(40), head: 'b'.repeat(40) },
};

function review(): ParsedWorktreeReview {
  return {
    overall: 'Please tighten this change.',
    comments: [
      {
        id: 'one',
        text: 'Keep this branch guarded.',
        anchor: {
          capture: CAPTURE,
          path: 'src/app.ts',
          range: { side: 'additions', startLine: 2, endLine: 3 },
          quote: {
            source: 'saved-patch',
            lines: [
              { lineNumber: 2, kind: 'addition', text: 'const b = 3;\n' },
              { lineNumber: 3, kind: 'addition', text: 'const c = 4;\n' },
            ],
          },
        },
      },
      {
        id: 'two',
        text: 'Use the shared helper.',
        anchor: {
          capture: CAPTURE,
          path: 'src/app.ts',
          range: { side: 'additions', startLine: 5, endLine: 5 },
          quote: {
            source: 'saved-patch',
            lines: [{ lineNumber: 5, kind: 'context', text: 'const d = 5;\n' }],
          },
        },
      },
      {
        id: 'three',
        text: 'Export through the barrel.',
        anchor: {
          capture: CAPTURE,
          path: 'src/util.ts',
          range: { side: 'additions', startLine: 2, endLine: 2 },
          quote: {
            source: 'saved-patch',
            lines: [{ lineNumber: 2, kind: 'addition', text: 'export const two = 2;\n' }],
          },
        },
      },
    ],
  };
}

async function mountCard(value: ParsedWorktreeReview): Promise<TestRenderer.ReactTestRenderer> {
  const holder: { current?: TestRenderer.ReactTestRenderer } = {};
  await act(async () => {
    await Promise.resolve();
    holder.current = TestRenderer.create(
      createElement(WorktreeReviewMessageCard, { review: value })
    );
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

describe('WorktreeReviewMessageCard mounted', () => {
  it('keeps file paths and line ranges on the reading-leading edge in a right-to-left interface', async () => {
    i18nManager.isRTL = true;
    try {
      const renderer = await mountCard(review());
      act(() => {
        (renderer.root.findByType('Pressable' as never).props.onPress as () => void)();
      });
      const pathText = renderer.root.find(
        node =>
          String(node.type) === 'Text' &&
          node.children.some(child => typeof child === 'string' && child.includes('src/app.ts'))
      );
      expect(pathText.props.style).toEqual({
        direction: 'ltr',
        writingDirection: 'ltr',
        textAlign: 'right',
      });
      const rangeText = renderer.root.find(
        node =>
          String(node.type) === 'Text' &&
          node.children.some(
            child =>
              typeof child === 'string' &&
              child === i18n.t('agentChat.worktreeReviewMessage.lineRange', { start: 2, end: 3 })
          )
      );
      expect(rangeText.props.style).toEqual({
        direction: 'ltr',
        writingDirection: 'ltr',
        textAlign: 'right',
      });
      act(() => {
        renderer.unmount();
      });
    } finally {
      i18nManager.isRTL = false;
    }
  });

  it('summarizes a review card and opens read-only grouped details', async () => {
    const value = review();
    const renderer = await mountCard(value);
    const summary = `${i18n.t('agentChat.worktreeReviewMessage.fileCount', { count: 2 })} · ${i18n.t(
      'agentChat.worktreeReviewMessage.commentCount',
      { count: 3 }
    )}`;

    const sheet = () => renderer.root.findByType('Sheet' as never);
    expect(sheet().props.visible).toBe(false);
    expect(sheet().props.snapPoints).toBeUndefined();
    expect(renderer.root.findByType('Pressable' as never).props.accessibilityLabel).toBe(
      i18n.t('agentChat.worktreeReviewMessage.accessibilityLabel', { summary })
    );

    const collapsedTexts = textValues(renderer.root);
    expect(collapsedTexts).toContain(i18n.t('agentChat.worktreeReviewMessage.title'));
    expect(collapsedTexts).toContain(summary);

    act(() => {
      (renderer.root.findByType('Pressable' as never).props.onPress as () => void)();
    });

    expect(sheet().props.visible).toBe(true);
    const header = renderer.root.findByType('SheetHeader' as never);
    expect(header.props.variant).toBe('close');
    expect(header.props.title).toBe(
      i18n.t('agentChat.worktreeReviewMessage.detailsTitle', { total: 3 })
    );

    const texts = textValues(renderer.root);
    expect(texts).toContain(i18n.t('agentChat.worktreeReviewMessage.readOnlyDescription'));
    expect(texts).toContain(i18n.t('agentChat.worktreeReviewMessage.overallComment'));
    expect(texts).toContain('Please tighten this change.');
    expect(texts).toContain(
      i18n.t('agentChat.worktreeReviewMessage.lineRange', { start: 2, end: 3 })
    );
    expect(texts).toContain(i18n.t('agentChat.worktreeReviewMessage.singleLine', { line: 5 }));
    expect(texts.some(text => text.includes('src/app.ts'))).toBe(true);
    expect(texts.some(text => text.includes('src/util.ts'))).toBe(true);
    expect(texts).toContain('const b = 3;\nconst c = 4;');
    expect(texts).toContain('Keep this branch guarded.');
    expect(texts).toContain('Use the shared helper.');
    expect(texts).toContain('Export through the barrel.');

    const pathText = renderer.root.find(
      node =>
        String(node.type) === 'Text' &&
        node.children.some(child => typeof child === 'string' && child.includes('src/app.ts'))
    );
    expect(pathText.props.style).toEqual(LTR_TEXT_DIRECTION);
    const rangeText = renderer.root.find(
      node =>
        String(node.type) === 'Text' &&
        node.children.some(
          child =>
            typeof child === 'string' &&
            child === i18n.t('agentChat.worktreeReviewMessage.lineRange', { start: 2, end: 3 })
        )
    );
    expect(rangeText.props.style).toEqual(LTR_TEXT_DIRECTION);
  });
});
