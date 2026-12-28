import { type SessionCommit } from '@kilocode/cloud-agent-sdk';
import { type ComponentProps, createElement } from 'react';
import { act, TestRenderer } from '@/test/renderer';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { CommitDetailsSheet } from './commit-details-sheet';

const native = vi.hoisted(() => ({
  clipboard: '',
  copyFails: false,
  writes: 0,
}));

vi.mock('react-native', () => ({
  ActivityIndicator: 'ActivityIndicator',
  Platform: { OS: 'ios' },
  Pressable: 'Pressable',
  ScrollView: 'ScrollView',
  View: 'View',
  useWindowDimensions: () => ({ width: 390, height: 844 }),
}));
vi.mock('@/lib/hooks/use-theme-colors', () => ({
  useThemeColors: () => ({ background: '#000', mutedForeground: '#999' }),
}));
vi.mock('@/components/ui/icons', () => ({
  ArrowLeft: 'ArrowLeft',
  ArrowRight: 'ArrowRight',
  Check: 'Check',
  ChevronLeft: 'ChevronLeft',
  ChevronRight: 'ChevronRight',
  LogOut: 'LogOut',
  Share: 'Share',
  X: 'X',
}));
vi.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}));
vi.mock('@/components/centered-state-surface', () => ({ StateSurface: 'View' }));
vi.mock('@/components/sheet-header', () => ({
  SheetHeader: 'SheetHeader',
}));
vi.mock('@/components/ui/text', async () => {
  const React = await import('react');
  return {
    Text: 'Text',
    TextClassContext: React.createContext<string | undefined>(undefined),
  };
});
vi.mock('@/lib/format', () => ({
  formatDate: () => 'Sep 1',
  formatDeviceClock: () => '10:00 AM',
}));
vi.mock('expo-clipboard', () => ({
  setStringAsync: async (text: string) => {
    native.writes += 1;
    if (native.copyFails) {
      throw new Error('clipboard unavailable');
    }
    native.clipboard = text;
    await Promise.resolve();
    return true;
  },
}));
vi.mock('expo-haptics', () => ({
  notificationAsync: vi.fn(() => Promise.resolve(undefined)),
  notificationFeedback: vi.fn(),
  NotificationFeedbackType: { Success: 'success' },
}));

const COMMIT: SessionCommit = {
  repository: 'acme/widgets',
  commitHash: '0123456789abcdef0123456789abcdef01234567',
  commitMessage:
    'Render inline session commits\n\nAnchor commits to their message turns.\n\nKeep details readable.',
  userMessageId: 'user-1',
  messageId: 'assistant-1',
  committedAt: '2026-12-18T10:02:00.000Z',
  pushStatus: 'pushed',
};

type SheetProps = ComponentProps<typeof CommitDetailsSheet>;

function sheetElement(commit: SessionCommit | null, overrides: Partial<SheetProps> = {}) {
  return createElement(CommitDetailsSheet, {
    visible: true,
    commit,
    onClose: vi.fn<() => void>(),
    ...overrides,
  });
}

function collectText(node: unknown): string[] {
  if (node === null || node === undefined || typeof node === 'boolean') {
    return [];
  }
  if (typeof node === 'string' || typeof node === 'number') {
    return [String(node)];
  }
  if (Array.isArray(node)) {
    return node.flatMap(item => collectText(item));
  }
  if (typeof node === 'object' && 'children' in node) {
    return collectText((node as { children?: unknown }).children);
  }
  return [];
}

function renderedText(renderer: TestRenderer.ReactTestRenderer): string[] {
  return collectText(renderer.toJSON());
}

function findByTestID(
  renderer: TestRenderer.ReactTestRenderer,
  testID: string
): TestRenderer.ReactTestInstance[] {
  return renderer.root.findAll(node => node.props.testID === testID);
}

async function unmount(renderer: TestRenderer.ReactTestRenderer): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    renderer.unmount();
  });
}

async function mountSheet(
  commit: SessionCommit | null,
  overrides: Partial<SheetProps> = {}
): Promise<TestRenderer.ReactTestRenderer> {
  const ref: { current: TestRenderer.ReactTestRenderer | undefined } = { current: undefined };
  await act(async () => {
    await Promise.resolve();
    ref.current = TestRenderer.create(sheetElement(commit, overrides));
  });
  const renderer = ref.current;
  if (renderer === undefined) {
    throw new Error('the commit details sheet did not render');
  }
  return renderer;
}

async function expectNotPushedState(
  pushStatus: SessionCommit['pushStatus'],
  expected: boolean
): Promise<void> {
  const renderer = await mountSheet({ ...COMMIT, pushStatus });
  if (expected) {
    expect(renderedText(renderer)).toContain('Not pushed');
  } else {
    expect(renderedText(renderer)).not.toContain('Not pushed');
  }
  await unmount(renderer);
}

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  native.clipboard = '';
  native.copyFails = false;
  native.writes = 0;
});

describe('CommitDetailsSheet', () => {
  it('renders the subject, body paragraphs, repository, hash, and timestamp', async () => {
    const renderer = await mountSheet(COMMIT);

    const header = renderer.root.findByType('SheetHeader' as never);
    expect(header.props.title).toBe('Commit details');
    const text = renderedText(renderer);
    expect(text).toContain('Render inline session commits');
    expect(text).toContain('Anchor commits to their message turns.');
    expect(text).toContain('Keep details readable.');
    expect(text).toContain('acme/widgets');
    expect(text).toContain(COMMIT.commitHash);
    expect(text).toContain('Sep 1, 10:00 AM');
    expect(text).not.toContain('Not pushed');
    expect(text).not.toContain('Message truncated.');
  });

  it('shows Not pushed for failed and not_attempted commits only', async () => {
    await expectNotPushedState('failed', true);
    await expectNotPushedState('not_attempted', true);
    await expectNotPushedState('pushed', false);
    await expectNotPushedState('unknown', false);
  });

  it('shows the truncation note only when the message was truncated', async () => {
    const truncated = await mountSheet({ ...COMMIT, commitMessageTruncated: true });
    expect(renderedText(truncated)).toContain('Message truncated.');
    await unmount(truncated);

    const complete = await mountSheet(COMMIT);
    expect(renderedText(complete)).not.toContain('Message truncated.');
    await unmount(complete);
  });

  it('falls back to the empty commit message copy', async () => {
    const renderer = await mountSheet({ ...COMMIT, commitMessage: '' });
    expect(renderedText(renderer)).toContain('Empty commit message');
    await unmount(renderer);
  });

  it('copies the full hash and shows inline success and failure feedback', async () => {
    const renderer = await mountSheet(COMMIT);
    const copy = findByTestID(renderer, 'commit-details-copy-hash')[0];
    if (copy === undefined) {
      throw new Error('copy hash control missing');
    }

    await act(async () => {
      (copy.props.onPress as () => void)();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(native.clipboard).toBe(COMMIT.commitHash);
    expect(findByTestID(renderer, 'commit-details-copy-feedback')).toHaveLength(1);
    expect(renderedText(renderer)).toContain('Copied to clipboard');

    native.copyFails = true;
    await unmount(renderer);
    const failing = await mountSheet(COMMIT);
    const failingCopy = findByTestID(failing, 'commit-details-copy-hash')[0];
    if (failingCopy === undefined) {
      throw new Error('copy hash control missing');
    }
    await act(async () => {
      (failingCopy.props.onPress as () => void)();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(renderedText(failing)).toContain('Could not copy to clipboard');
    await unmount(failing);
  });
});
