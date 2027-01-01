import {
  type ParsedWorktreeReview,
  type WorktreeReviewCapture,
  type WorktreeReviewComment,
} from '@kilocode/app-shared/worktree-review';
import { createContext, createElement } from 'react';
import { describe, expect, it, vi } from 'vitest';

import { i18n } from '@/i18n';
import { act, TestRenderer } from '@/test/renderer';
import { isolateLtrBidiText, LTR_ISOLATE_CLOSE, LTR_ISOLATE_OPEN } from '@/lib/bidi';
import { ROW_TARGET_CLASS } from '@/lib/a11y/tap-target';
import { LTR_TEXT_DIRECTION } from '@/lib/rtl-text';

import { WorktreeReviewMessageCard } from './worktree-review-message-card';

vi.mock('react-native', () => ({
  Pressable: 'Pressable',
  ScrollView: 'ScrollView',
  View: 'View',
}));
vi.mock('expo-linear-gradient', () => ({ LinearGradient: 'LinearGradient' }));
vi.mock('@/components/ui/sheet', () => ({ Sheet: 'Sheet' }));
vi.mock('@/components/sheet-header', () => ({ SheetHeader: 'SheetHeader' }));
vi.mock('@/components/ui/text', () => ({
  Text: 'Text',
  TextClassContext: createContext<string | undefined>(undefined),
}));
vi.mock('@/components/ui/icons', () => ({ MessageSquareText: 'MessageSquareText' }));
vi.mock('@/lib/hooks/use-theme-colors', () => ({
  useThemeColors: () => ({ accentSoftForeground: '#1a1a10', card: '#ffffff' }),
}));

const CAPTURE: WorktreeReviewCapture = {
  userId: 'fixture-user',
  organizationId: undefined,
  workspaceScope: 'worktree:fixture',
  sourceCloudAgentSessionId: '00000000-0000-4000-8000-000000000001',
  revision: 1,
  capturedAt: '2026-11-12T10:00:00.000Z',
  comparison: { baseRef: 'main', mergeBase: 'a'.repeat(40), head: 'b'.repeat(40) },
};

function comment(
  id: string,
  path: string,
  { startLine, endLine, text }: { startLine: number; endLine: number; text: string }
): WorktreeReviewComment {
  return {
    id,
    anchor: {
      capture: CAPTURE,
      path,
      range: { side: 'additions', startLine, endLine },
      quote: {
        source: 'saved-patch',
        lines: [{ lineNumber: startLine, kind: 'addition', text: 'const value = 1;' }],
      },
    },
    text,
  };
}

const REVIEW: ParsedWorktreeReview = {
  overall: 'Keep the boundary small.',
  comments: [
    comment('comment-a', 'src/a.ts', { startLine: 4, endLine: 4, text: 'Guard this branch.' }),
    comment('comment-b', 'src/b.ts', {
      startLine: 8,
      endLine: 10,
      text: 'Reuse the shared helper.',
    }),
    comment('comment-c', 'src/a.ts', {
      startLine: 12,
      endLine: 12,
      text: 'Name this value after its purpose.',
    }),
  ],
};

async function mountCard(
  review: ParsedWorktreeReview,
  initialOpen = false,
  onLongPress?: () => void
): Promise<TestRenderer.ReactTestRenderer> {
  const holder: { current?: TestRenderer.ReactTestRenderer } = {};
  await act(async () => {
    await Promise.resolve();
    holder.current = TestRenderer.create(
      createElement(WorktreeReviewMessageCard, { review, initialOpen, onLongPress })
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
  it('renders a tappable card with the pluralized summary and opens the read-only sheet', async () => {
    const renderer = await mountCard(REVIEW);
    const cardTitle = i18n.t('agentChat.worktreeReviewMessage.cardTitle');
    const summary = i18n.t('agentChat.worktreeReviewMessage.summary', {
      files: i18n.t('agentChat.worktreeReviewMessage.fileCount', { count: 2 }),
      comments: i18n.t('agentChat.worktreeReviewMessage.commentCount', { count: 3 }),
    });

    expect(textValues(renderer.root)).toEqual(expect.arrayContaining([cardTitle, summary]));
    const pressable = renderer.root.findByType('Pressable');
    expect(String(pressable.props.className).split(' ')).toContain(ROW_TARGET_CLASS);
    expect(pressable.props.accessibilityRole).toBe('button');
    expect(pressable.props.accessibilityLabel).toBe(
      i18n.t('agentChat.worktreeReviewMessage.accessibilityLabel', { summary })
    );
    expect(renderer.root.findByType('Sheet').props.visible).toBe(false);
    expect(renderer.root.findByType('Sheet').props.dismissGestures).toBe(false);

    act(() => {
      (pressable.props.onPress as () => void)();
    });

    const sheet = renderer.root.findByType('Sheet');
    expect(sheet.props.visible).toBe(true);
    const header = renderer.root.findByType('SheetHeader');
    expect(header.props.variant).toBe('close');
    expect(header.props.title).toBe(
      i18n.t('agentChat.worktreeReviewMessage.sheetTitle', { count: 3 })
    );
    expect(header.props.topInset).toBe('never');
    expect(header.props.underHandle).toBe(true);

    const texts = textValues(renderer.root);
    expect(texts).toEqual(
      expect.arrayContaining([
        i18n.t('agentChat.worktreeReviewMessage.description'),
        i18n.t('agentChat.worktreeReviewMessage.overallComment'),
        'Keep the boundary small.',
        isolateLtrBidiText('src/a.ts'),
        isolateLtrBidiText('src/b.ts'),
        i18n.t('agentChat.worktreeReviewMessage.rangeSingle', {
          line: isolateLtrBidiText('4'),
        }),
        i18n.t('agentChat.worktreeReviewMessage.rangeMultiple', {
          startLine: `${LTR_ISOLATE_OPEN}8`,
          endLine: `10${LTR_ISOLATE_CLOSE}`,
        }),
        'Guard this branch.',
        'Reuse the shared helper.',
        'Name this value after its purpose.',
      ])
    );
    expect(texts.filter(text => text === isolateLtrBidiText('src/a.ts'))).toHaveLength(1);
    expect(texts.indexOf(isolateLtrBidiText('src/a.ts'))).toBeLessThan(
      texts.indexOf(isolateLtrBidiText('src/b.ts'))
    );
    const pathText = renderer.root.findAll(
      node =>
        String(node.type) === 'Text' &&
        node.children.some(child => child === isolateLtrBidiText('src/a.ts'))
    )[0];
    expect(pathText?.props.style).toEqual(LTR_TEXT_DIRECTION);

    act(() => {
      (header.props.onDone as () => void)();
    });
    expect(renderer.root.findByType('Sheet').props.visible).toBe(false);
  });

  it('forwards long press to the row gesture', async () => {
    const onLongPress = vi.fn<() => void>();
    const renderer = await mountCard(REVIEW, false, onLongPress);
    const pressable = renderer.root.findByType('Pressable');
    expect(pressable.props.onLongPress).toBe(onLongPress);

    act(() => {
      (pressable.props.onLongPress as () => void)();
    });
    expect(onLongPress).toHaveBeenCalledTimes(1);
    expect(renderer.root.findByType('Sheet').props.visible).toBe(false);
  });

  it('omits the overall comment section when the review has no overall comment', async () => {
    const renderer = await mountCard({ ...REVIEW, overall: undefined }, true);
    expect(renderer.root.findByType('Sheet').props.visible).toBe(true);

    const texts = textValues(renderer.root);
    expect(texts).not.toContain(i18n.t('agentChat.worktreeReviewMessage.overallComment'));
    expect(texts).not.toContain('Keep the boundary small.');
    expect(texts).toContain(isolateLtrBidiText('src/a.ts'));
  });
});
