import { createElement } from 'react';
import { type SessionCommit } from '@kilocode/cloud-agent-sdk';
import { act, TestRenderer } from '@/test/renderer';
import { describe, expect, it, vi } from 'vitest';

import { i18n } from '@/i18n';
import { dateTimeFormat } from '@/lib/intl-cache';
import { parseTimestamp } from '@/lib/utils';

import { CommitCard } from './commit-card';
import { performCopy } from './use-message-copy';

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
vi.mock('@/components/ui/icons', () => ({ Copy: 'Copy', GitCommit: 'GitCommit' }));
vi.mock('@/components/ui/row-chevron', () => ({ RowChevron: 'RowChevron' }));
vi.mock('@/components/ui/sheet', () => ({ Sheet: 'Sheet' }));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('@/lib/hooks/use-theme-colors', () => ({
  useThemeColors: () => ({ mutedForeground: '#6f6a61' }),
}));
vi.mock('./use-message-copy', () => ({ performCopy: vi.fn() }));

const HASH = 'a'.repeat(40);

function commit(overrides: Partial<SessionCommit> = {}): SessionCommit {
  return {
    repository: 'acme/repo',
    commitHash: HASH,
    commitMessage: 'Fix transcript cards\n\nKeep the summary.\nWrapped line.\n\nSecond paragraph',
    userMessageId: 'msg-user',
    messageId: 'msg-assistant',
    committedAt: '2026-11-12T10:00:00.000Z',
    pushStatus: 'not_attempted',
    ...overrides,
  };
}

async function mountCard(value: SessionCommit): Promise<TestRenderer.ReactTestRenderer> {
  const holder: { current?: TestRenderer.ReactTestRenderer } = {};
  await act(async () => {
    await Promise.resolve();
    holder.current = TestRenderer.create(createElement(CommitCard, { commit: value }));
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

describe('CommitCard mounted', () => {
  it('keeps the repository label beside its icon in a right-to-left interface', async () => {
    i18nManager.isRTL = true;
    try {
      const renderer = await mountCard(commit());
      const repositoryTexts = renderer.root.findAll(
        node =>
          String(node.type) === 'Text' &&
          node.children.some(child => typeof child === 'string' && child.includes('acme/repo'))
      );
      expect(repositoryTexts.length).toBeGreaterThan(0);
      for (const repositoryText of repositoryTexts) {
        expect(repositoryText.props.style).toEqual({
          direction: 'ltr',
          writingDirection: 'ltr',
          textAlign: 'right',
        });
      }
      const subjectTexts = renderer.root.findAll(
        node =>
          String(node.type) === 'Text' &&
          node.children.some(child => typeof child === 'string' && child === 'Fix transcript cards')
      );
      expect(subjectTexts.length).toBeGreaterThan(0);
      for (const subjectText of subjectTexts) {
        expect(subjectText.props.direction).toBeUndefined();
        expect(subjectText.props.style).toEqual({
          direction: 'ltr',
          writingDirection: 'ltr',
          textAlign: 'right',
        });
      }
      const bodyTexts = renderer.root.findAll(
        node =>
          String(node.type) === 'Text' &&
          node.children.some(
            child =>
              typeof child === 'string' &&
              (child === 'Keep the summary. Wrapped line.' || child === 'Second paragraph')
          )
      );
      expect(bodyTexts).toHaveLength(2);
      for (const bodyText of bodyTexts) {
        expect(bodyText.props.direction).toBeUndefined();
        expect(bodyText.props.style).toEqual({
          direction: 'ltr',
          writingDirection: 'ltr',
          textAlign: 'right',
        });
      }
      act(() => {
        renderer.unmount();
      });
    } finally {
      i18nManager.isRTL = false;
    }
  });

  it('keeps Arabic commit subjects on the interface direction in RTL', async () => {
    i18nManager.isRTL = true;
    try {
      const renderer = await mountCard(
        commit({ commitMessage: 'إصلاح عرض البطاقة\n\nالحفاظ على الملخص.' })
      );
      const arabicTexts = renderer.root.findAll(
        node =>
          String(node.type) === 'Text' &&
          node.children.some(
            child =>
              typeof child === 'string' &&
              (child === 'إصلاح عرض البطاقة' || child === 'الحفاظ على الملخص.')
          )
      );
      expect(arabicTexts).toHaveLength(3);
      for (const textNode of arabicTexts) {
        expect(textNode.props.style).toBeUndefined();
      }
      act(() => {
        renderer.unmount();
      });
    } finally {
      i18nManager.isRTL = false;
    }
  });

  it('renders the compact row and opens a detail sheet with copy actions', async () => {
    const value = commit();
    const renderer = await mountCard(value);
    const sheet = () => renderer.root.findByType('Sheet' as never);
    expect(sheet().props.visible).toBe(false);
    expect(sheet().props.snapPoints).toBeUndefined();

    const openLabel = i18n.t('agentChat.commitCard.openAccessibility', { hash: HASH.slice(0, 7) });
    const openButton = renderer.root.find(
      node => String(node.type) === 'Pressable' && node.props.accessibilityLabel === openLabel
    );
    const collapsed = textValues(renderer.root);
    expect(collapsed.some(text => text.includes('acme/repo'))).toBe(true);
    expect(collapsed.some(text => text.includes(HASH.slice(0, 7)))).toBe(true);
    expect(collapsed).toContain('Fix transcript cards');

    act(() => {
      (openButton.props.onPress as () => void)();
    });

    expect(sheet().props.visible).toBe(true);
    const header = renderer.root.findByType('SheetHeader' as never);
    expect(header.props.variant).toBe('close');
    expect(header.props.title).toBe(
      i18n.t('agentChat.commitCard.detailsTitle', { hash: HASH.slice(0, 7) })
    );

    const texts = textValues(renderer.root);
    const expectedTime = dateTimeFormat(i18n.language, {
      month: 'short',
      day: 'numeric',
      hour: 'numeric',
      minute: '2-digit',
    }).format(parseTimestamp(value.committedAt));
    expect(texts.some(text => text.includes(HASH))).toBe(true);
    expect(texts).toContain('Fix transcript cards');
    expect(texts).toContain('Keep the summary. Wrapped line.');
    expect(texts).toContain('Second paragraph');
    expect(texts).toContain(expectedTime);
    expect(texts).toContain(i18n.t('agentChat.commitCard.notPushed'));

    const copyHashLabel = i18n.t('agentChat.commitCard.copyHash');
    const copyMessageLabel = i18n.t('agentChat.messageDetails.copyMessage');
    const copyHash = renderer.root.find(
      node => String(node.type) === 'Pressable' && node.props.accessibilityLabel === copyHashLabel
    );
    const copyMessage = renderer.root.find(
      node =>
        String(node.type) === 'Pressable' && node.props.accessibilityLabel === copyMessageLabel
    );
    act(() => {
      (copyHash.props.onPress as () => void)();
      (copyMessage.props.onPress as () => void)();
    });
    expect(performCopy).toHaveBeenCalledWith(HASH);
    expect(performCopy).toHaveBeenCalledWith(value.commitMessage);
  });

  it('shows empty-message copy, truncation, and unpushed state', async () => {
    const renderer = await mountCard(
      commit({
        repository: undefined,
        commitMessage: '',
        commitMessageTruncated: true,
        pushStatus: 'failed',
      })
    );
    const texts = textValues(renderer.root);
    expect(texts).toContain(i18n.t('agentChat.commitCard.emptySubject'));
    expect(texts).toContain(i18n.t('agentChat.commitCard.emptyMessage'));
    expect(texts).toContain(i18n.t('agentChat.commitCard.messageTruncated'));
    expect(texts).toContain(i18n.t('agentChat.commitCard.notPushed'));
  });
});
