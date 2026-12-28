import { type SessionCommit } from '@kilocode/cloud-agent-sdk';
import { createElement, type ReactNode } from 'react';
import { act, TestRenderer } from '@/test/renderer';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { i18n } from '@/i18n';
import { ROW_TARGET_CLASS } from '@/lib/a11y/tap-target';

import { CommitCard } from './commit-card';

const { performCopyMock } = vi.hoisted(() => ({ performCopyMock: vi.fn() }));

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
vi.mock('@/components/sheet-header', () => ({ SheetHeader: 'SheetHeader' }));
vi.mock('@/components/ui/button', () => ({ Button: 'Button' }));
vi.mock('@/components/ui/card', () => ({ Card: 'Card' }));
vi.mock('@/components/ui/icons', () => ({ GitCommit: 'GitCommit' }));
vi.mock('@/components/ui/row-chevron', () => ({ RowChevron: 'RowChevron' }));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('./use-message-copy', () => ({ performCopy: performCopyMock }));
vi.mock('./session-page-sheet', async () => {
  const React = await import('react');
  return {
    SessionPageSheet: ({ visible, children }: { visible?: boolean; children?: ReactNode }) =>
      visible ? React.createElement('SessionPageSheet', null, children) : null,
  };
});

const HASH = '0123456789abcdef0123456789abcdef01234567';
const SHORT_HASH = HASH.slice(0, 7);

const COMMIT: SessionCommit = {
  repository: 'fixture/repo',
  commitHash: HASH,
  commitMessage: 'Fix the edge case\r\n\r\nKeep the body\r\nacross lines.',
  userMessageId: '00000000-0000-4000-8000-000000000010',
  messageId: '00000000-0000-4000-8000-000000000011',
  committedAt: '2026-12-01T10:05:00.000Z',
  pushStatus: 'failed',
  commitMessageTruncated: true,
};

beforeEach(() => {
  performCopyMock.mockReset();
});

async function mountCard(commit: SessionCommit) {
  const holder: { current?: TestRenderer.ReactTestRenderer } = {};
  await act(async () => {
    await Promise.resolve();
    holder.current = TestRenderer.create(createElement(CommitCard, { commit }));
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

function openSheet(renderer: TestRenderer.ReactTestRenderer): void {
  const pressable = renderer.root.findByType('Pressable');
  act(() => {
    (pressable.props.onPress as () => void)();
  });
}

function buttonByLabel(
  renderer: TestRenderer.ReactTestRenderer,
  label: string
): TestRenderer.ReactTestInstance {
  return renderer.root.find(
    node => String(node.type) === 'Button' && node.props.accessibilityLabel === label
  );
}

describe('CommitCard mounted', () => {
  it('renders a compact commit row with repository, short hash, and subject', async () => {
    const renderer = await mountCard(COMMIT);
    const texts = textValues(renderer.root);

    expect(texts).toContain('fixture/repo');
    expect(texts).toContain(SHORT_HASH);
    expect(texts).toContain('Fix the edge case');
    expect(texts).not.toContain(HASH);
    const pressable = renderer.root.findByType('Pressable');
    expect(pressable.props.accessibilityRole).toBe('button');
    expect(pressable.props.accessibilityLabel).toBe(
      i18n.t('agentChat.transcriptCards.commit.cardAccessibility', { hash: SHORT_HASH })
    );
    expect(String(pressable.props.className).split(' ')).toContain(ROW_TARGET_CLASS);
    expect(renderer.root.findAllByType('SessionPageSheet')).toHaveLength(0);
  });

  it('opens the details sheet with the full commit details and copy actions', async () => {
    const renderer = await mountCard(COMMIT);
    openSheet(renderer);

    expect(renderer.root.findAllByType('SessionPageSheet')).toHaveLength(1);
    const header = renderer.root.findByType('SheetHeader');
    expect(header.props.title).toBe(
      i18n.t('agentChat.transcriptCards.commit.sheetTitle', { hash: SHORT_HASH })
    );
    const texts = textValues(renderer.root);
    expect(texts).toContain('fixture/repo');
    expect(texts).toContain(HASH);
    expect(texts).toContain('Fix the edge case');
    expect(texts).toContain('Keep the body across lines.');
    expect(texts).toContain(i18n.t('agentChat.transcriptCards.commit.messageTruncated'));
    expect(texts).toContain(i18n.t('agentChat.transcriptCards.commit.pushNotPushed'));

    const copyHashLabel = i18n.t('agentChat.transcriptCards.commit.copyHash');
    const copyMessageLabel = i18n.t('agentChat.messageDetails.copyMessage');
    act(() => {
      (buttonByLabel(renderer, copyHashLabel).props.onPress as () => void)();
    });
    expect(performCopyMock).toHaveBeenNthCalledWith(1, HASH);
    act(() => {
      (buttonByLabel(renderer, copyMessageLabel).props.onPress as () => void)();
    });
    expect(performCopyMock).toHaveBeenNthCalledWith(2, COMMIT.commitMessage);
  });

  it.each([
    ['pushed', 'pushPushed'],
    ['failed', 'pushNotPushed'],
    ['not_attempted', 'pushNotPushed'],
    ['unknown', 'pushUnknown'],
  ] as const)('shows the %s push status', async (pushStatus, key) => {
    const renderer = await mountCard({ ...COMMIT, pushStatus, commitMessageTruncated: undefined });
    openSheet(renderer);

    expect(textValues(renderer.root)).toContain(i18n.t(`agentChat.transcriptCards.commit.${key}`));
  });

  it('falls back to an empty subject, disables message copy, and omits empty fields', async () => {
    const renderer = await mountCard({
      ...COMMIT,
      repository: undefined,
      commitMessage: '',
      commitMessageTruncated: undefined,
      pushStatus: 'not_attempted',
    });
    expect(textValues(renderer.root)).toContain(
      i18n.t('agentChat.transcriptCards.commit.emptySubject')
    );
    openSheet(renderer);

    const texts = textValues(renderer.root);
    expect(texts).toContain(i18n.t('agentChat.transcriptCards.commit.emptyMessage'));
    expect(texts).not.toContain(i18n.t('common.repository'));
    expect(texts).not.toContain(i18n.t('common.message'));
    expect(texts).not.toContain(i18n.t('agentChat.transcriptCards.commit.messageTruncated'));
    const copyMessageLabel = i18n.t('agentChat.messageDetails.copyMessage');
    const copyMessage = buttonByLabel(renderer, copyMessageLabel);
    expect(copyMessage.props.disabled).toBe(true);
    act(() => {
      (copyMessage.props.onPress as () => void)();
    });
    expect(performCopyMock).not.toHaveBeenCalled();
  });
});
