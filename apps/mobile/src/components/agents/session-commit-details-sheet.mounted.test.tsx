import { type SessionCommit } from '@kilocode/cloud-agent-sdk';
import { createElement, type ReactElement } from 'react';
import { act, TestRenderer } from '@/test/renderer';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { i18n } from '@/i18n';

import { SessionCommitDetailsSheet } from './session-commit-details-sheet';

function findByType(root: TestRenderer.ReactTestInstance, type: string) {
  return root.findAll(node => node.type === type);
}

const native = vi.hoisted(() => ({
  clipboard: '',
  copyFails: false,
}));

vi.mock('react-native', () => ({
  I18nManager: { isRTL: false },
  Pressable: 'Pressable',
  ScrollView: 'ScrollView',
  StyleSheet: { flatten: (style: unknown) => style },
  View: 'View',
  Platform: { OS: 'ios' },
}));
vi.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ bottom: 0 }),
}));
vi.mock('@/components/ui/icons', () => ({
  Copy: 'Copy',
}));
vi.mock('@/components/ui/text', async () => {
  const React = await import('react');
  return {
    Text: 'Text',
    TextClassContext: React.createContext<string | undefined>(undefined),
    EYEBROW_LATIN_DISPLAY: '',
  };
});
vi.mock('@/components/ui/selectable-text', () => ({ SelectableText: 'SelectableText' }));
vi.mock('@/components/sheet-header', () => ({ SheetHeader: 'SheetHeader' }));
vi.mock('@/components/agents/session-page-sheet', () => ({ SessionPageSheet: 'SessionPageSheet' }));
vi.mock('@/lib/hooks/use-theme-colors', () => ({
  useThemeColors: () => ({
    background: '#000',
    destructive: '#f00',
    foreground: '#fff',
    mutedForeground: '#999',
  }),
}));
vi.mock('@/lib/intl-cache', () => ({
  dateTimeFormat: () => ({
    format: (date: Date) => `TIME:${date.toISOString()}`,
  }),
  relativeTimeFormat: () => ({ format: () => '' }),
}));
vi.mock('expo-clipboard', () => ({
  setStringAsync: async (text: string) => {
    if (native.copyFails) {
      throw new Error('clipboard unavailable');
    }
    native.clipboard = text;
    await Promise.resolve();
    return true;
  },
}));
vi.mock('expo-haptics', () => ({
  notificationAsync: vi.fn(),
  NotificationFeedbackType: { Success: 'success' },
}));

beforeEach(() => {
  native.clipboard = '';
  native.copyFails = false;
});

const HASH = 'a'.repeat(40);

function commit(overrides: Partial<SessionCommit> = {}): SessionCommit {
  return {
    repository: 'Kilo-Org/kilocode',
    commitHash: HASH,
    commitMessage: 'Add commit details\r\n\r\nFirst paragraph\r\ncontinues\r\n\r\nSecond paragraph',
    userMessageId: 'msg-user',
    messageId: 'msg-assistant',
    committedAt: '2026-09-01T10:00:00.000Z',
    pushStatus: 'pushed',
    ...overrides,
  };
}

function sheetElement(
  value: SessionCommit | null,
  overrides: Partial<{ visible: boolean; onClose: () => void }> = {}
): ReactElement {
  return createElement(SessionCommitDetailsSheet, {
    visible: true,
    commit: value,
    onClose: vi.fn<() => void>(),
    ...overrides,
  });
}

async function mountSheet(
  value: SessionCommit | null,
  overrides: Partial<{ visible: boolean; onClose: () => void }> = {}
): Promise<TestRenderer.ReactTestRenderer> {
  const holder: { current?: TestRenderer.ReactTestRenderer } = {};
  await act(async () => {
    await Promise.resolve();
    holder.current = TestRenderer.create(sheetElement(value, overrides));
  });
  if (!holder.current) {
    throw new Error('renderer was not created');
  }
  return holder.current;
}

function findByTestID(
  root: TestRenderer.ReactTestInstance,
  testID: string
): TestRenderer.ReactTestInstance[] {
  return root.findAll(node => node.props.testID === testID);
}

function textChildren(node: TestRenderer.ReactTestInstance): string {
  return node.children.map(child => (typeof child === 'string' ? child : '')).join('');
}

function findTextNodesByContent(
  root: TestRenderer.ReactTestInstance,
  content: string
): TestRenderer.ReactTestInstance[] {
  return root.findAll(node => {
    const type: unknown = node.type;
    return type === 'Text' && textChildren(node) === content;
  });
}

function allTexts(root: TestRenderer.ReactTestInstance): string[] {
  return root
    .findAll(node => {
      const type: unknown = node.type;
      return type === 'Text' || type === 'SelectableText';
    })
    .map(child => textChildren(child));
}

function press(instance: TestRenderer.ReactTestInstance | undefined): void {
  if (!instance) {
    throw new Error('target not found');
  }
  const onPress = instance.props.onPress as (() => void) | undefined;
  if (typeof onPress !== 'function') {
    throw new TypeError('target has no onPress');
  }
  onPress();
}

describe('SessionCommitDetailsSheet mounted', () => {
  it('renders a dismissible sheet with repository, subject, normalized body, hash, timestamp, and push status', async () => {
    const renderer = await mountSheet(commit());

    const sheet = findByType(renderer.root, 'SessionPageSheet')[0];
    expect(sheet?.props).toMatchObject({ visible: true, dismissible: true });

    const header = findByType(renderer.root, 'SheetHeader')[0];
    expect(header?.props).toMatchObject({
      title: i18n.t('agentChat.commit.detailsHeading'),
      doneLabel: i18n.t('common.done'),
      topInset: 'ios-page-sheet',
    });

    const texts = allTexts(renderer.root);
    expect(texts).toContain('Kilo-Org/kilocode');
    expect(texts).toContain('Add commit details');
    expect(texts).toContain('First paragraph continues\n\nSecond paragraph');
    expect(texts).toContain(HASH);
    expect(texts).toContain('TIME:2026-09-01T10:00:00.000Z');
    expect(texts).toContain(i18n.t('agentChat.commit.remotePush.pushed'));
    expect(texts).not.toContain(i18n.t('agentChat.commit.messageTruncated'));
  });

  it('renders every push status and the truncation notice', async () => {
    const renderer = await mountSheet(commit());

    for (const status of ['pushed', 'failed', 'not_attempted', 'unknown'] as const) {
      act(() => {
        renderer.update(sheetElement(commit({ pushStatus: status, commitMessageTruncated: true })));
      });
      const texts = allTexts(renderer.root);
      expect(texts).toContain(i18n.t(`agentChat.commit.remotePush.${status}`));
      expect(texts).toContain(i18n.t('agentChat.commit.messageTruncated'));
    }
  });

  it('shows the empty-message fallback and omits the body for an empty commit message', async () => {
    const renderer = await mountSheet(commit({ commitMessage: '' }));

    const texts = allTexts(renderer.root);
    expect(texts).toContain(i18n.t('agentChat.commit.emptyCommitMessage'));
    expect(texts.filter(text => text.length > 0 && text !== HASH)).not.toContain(
      'Add commit details'
    );
  });

  it('emphasizes a failed push status with destructive ink', async () => {
    const renderer = await mountSheet(commit({ pushStatus: 'failed' }));
    const failed = findTextNodesByContent(
      renderer.root,
      i18n.t('agentChat.commit.remotePush.failed')
    );
    expect(String(failed[0]?.props.className)).toContain('text-destructive');

    act(() => {
      renderer.update(sheetElement(commit({ pushStatus: 'pushed' })));
    });
    const pushed = findTextNodesByContent(
      renderer.root,
      i18n.t('agentChat.commit.remotePush.pushed')
    );
    expect(String(pushed[0]?.props.className)).not.toContain('text-destructive');
  });

  it('copies the full hash with inline success and failure feedback', async () => {
    const renderer = await mountSheet(commit());
    const feedback = () => findByTestID(renderer.root, 'commit-details-copy-feedback')[0];

    expect(feedback()).toBeUndefined();

    await act(async () => {
      press(findByTestID(renderer.root, 'commit-details-copy-hash')[0]);
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(native.clipboard).toBe(HASH);
    expect(feedback()?.props.children).toBe(i18n.t('common.copiedToClipboard'));

    native.copyFails = true;
    await act(async () => {
      press(findByTestID(renderer.root, 'commit-details-copy-hash')[0]);
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(feedback()?.props.children).toBe(i18n.t('common.couldNotCopyToClipboard'));
  });

  it('renders no body when the sheet is closed or has no selected commit', async () => {
    const renderer = await mountSheet(null, { visible: false });
    expect(findByType(renderer.root, 'SessionPageSheet')).toHaveLength(0);
    expect(findByType(renderer.root, 'Text')).toHaveLength(0);
  });
});
