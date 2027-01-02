import { createElement, type ReactNode, useCallback, useSyncExternalStore } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { act, TestRenderer } from '@/test/renderer';

import {
  clearAllTransfers,
  publishTransfers,
  sessionTransfersSnapshot,
  type SshTransfer,
  subscribeSessionTransfers,
  transfers,
} from '@/lib/ssh/files/transfers-state';
import { TransfersTray } from './transfers-tray';

const probe = vi.hoisted(() => ({
  textRenders: new Map<string, number>(),
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: { name?: string }) =>
      options?.name === undefined ? key : `${key}:${options.name}`,
    i18n: { language: 'en' },
  }),
}));
vi.mock('react-native', () => ({ Pressable: 'Pressable', View: 'View' }));
vi.mock('react-native-reanimated', () => ({
  default: { View: 'Animated.View' },
  useSharedValue: (value: number) => ({ value }),
  useAnimatedStyle: (style: () => unknown) => style(),
}));
vi.mock('@/components/ui/eyebrow', () => ({ Eyebrow: 'Eyebrow' }));
vi.mock('@/components/ui/icon-button', () => ({ IconButton: 'IconButton' }));
vi.mock('@/components/ui/icons', () => ({
  ArrowUp: 'ArrowUp',
  CheckCircle2: 'CheckCircle2',
  Download: 'Download',
  RotateCcw: 'RotateCcw',
  Share2: 'Share2',
  X: 'X',
}));
vi.mock('@/components/ui/text', async () => {
  const { createElement: create } = await import('react');
  return {
    Text: (props: { children?: ReactNode; [key: string]: unknown }) => {
      if (typeof props.children === 'string') {
        probe.textRenders.set(props.children, (probe.textRenders.get(props.children) ?? 0) + 1);
      }
      return create('Text', props);
    },
  };
});
vi.mock('@/lib/format', () => ({ formatFileSize: (bytes: number) => `${bytes} B` }));
vi.mock('@/lib/hooks/use-theme-colors', () => ({
  useThemeColors: () => ({ mutedForeground: '#000' }),
}));
vi.mock('@/lib/ssh/files/error-copy', () => ({
  transferErrorMessage: (t: (key: string) => string) => t('ssh.files.transfers.failed'),
}));

function makeTransfer(
  id: string,
  status: SshTransfer['status'],
  overrides: Partial<SshTransfer> = {}
): SshTransfer {
  return {
    id,
    sessionId: 'session',
    kind: 'download',
    name: `${id}.bin`,
    remotePath: `/${id}.bin`,
    bytes: status === 'done' ? 100 : 25,
    total: 100,
    status,
    code: null,
    ...overrides,
  };
}

function makeCallbacks() {
  return {
    onCancel: vi.fn<(id: string) => void>(),
    onRetry: vi.fn<(id: string) => void>(),
    onShare: vi.fn<(transfer: SshTransfer) => void>(),
    onClear: vi.fn<() => void>(),
  };
}

type Callbacks = ReturnType<typeof makeCallbacks>;

function mountTray(rows: readonly SshTransfer[], callbacks: Callbacks) {
  const holder: { mounted?: ReturnType<typeof TestRenderer.create> } = {};
  act(() => {
    holder.mounted = TestRenderer.create(
      createElement(TransfersTray, {
        transfers: rows,
        onCancel: callbacks.onCancel,
        onRetry: callbacks.onRetry,
        onShare: callbacks.onShare,
        onClear: callbacks.onClear,
      })
    );
  });
  const mounted = holder.mounted;
  if (!mounted) {
    throw new Error('TransfersTray did not mount');
  }
  return mounted;
}

function SessionTray({
  sessionId,
  onRender,
  callbacks,
}: Readonly<{
  sessionId: string;
  onRender: () => void;
  callbacks: Callbacks;
}>) {
  onRender();
  const subscribe = useCallback(
    (listener: () => void) => subscribeSessionTransfers(sessionId, listener),
    [sessionId]
  );
  const getSnapshot = useCallback(() => sessionTransfersSnapshot(sessionId), [sessionId]);
  const rows = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  return createElement(TransfersTray, {
    transfers: rows,
    onCancel: callbacks.onCancel,
    onRetry: callbacks.onRetry,
    onShare: callbacks.onShare,
    onClear: callbacks.onClear,
  });
}

function textCount(value: string): number {
  return probe.textRenders.get(value) ?? 0;
}

beforeEach(() => {
  probe.textRenders.clear();
});

afterEach(() => {
  act(() => {
    clearAllTransfers();
  });
  vi.clearAllMocks();
});

describe('TransfersTray', () => {
  it('shows status progress, actions, and clear for the rows of a session', () => {
    const callbacks = makeCallbacks();
    const active = makeTransfer('active', 'active');
    const failed = makeTransfer('failed', 'failed');
    const cancelled = makeTransfer('cancelled', 'cancelled');
    const doneDownload = makeTransfer('done-download', 'done');
    const doneUpload = makeTransfer('done-upload', 'done', { kind: 'upload' });
    const mounted = mountTray([active, failed, cancelled, doneDownload, doneUpload], callbacks);

    const progress = mounted.root
      .findAllByType('View')
      .find(node => node.props.accessibilityRole === 'progressbar');
    expect(progress?.props.accessibilityValue).toEqual({ min: 0, max: 100, now: 25 });

    const buttons = mounted.root.findAllByType('IconButton');
    expect(buttons.map(button => button.props.accessibilityLabel)).toEqual([
      'ssh.files.transfers.cancel:active.bin',
      'ssh.files.transfers.retry:failed.bin',
      'ssh.files.transfers.retry:cancelled.bin',
      'ssh.files.transfers.share:done-download.bin',
    ]);
    expect(mounted.root.findAllByType('CheckCircle2')).toHaveLength(1);

    (buttons[0]?.props.onPress as (() => void) | undefined)?.();
    (buttons[1]?.props.onPress as (() => void) | undefined)?.();
    (buttons[3]?.props.onPress as (() => void) | undefined)?.();
    expect(callbacks.onCancel).toHaveBeenCalledWith('active');
    expect(callbacks.onRetry).toHaveBeenCalledWith('failed');
    expect(callbacks.onShare).toHaveBeenCalledWith(doneDownload);

    const clear = mounted.root.findAllByType('Pressable')[0];
    expect(clear?.props.accessibilityLabel).toBe('ssh.files.transfers.clear');
    (clear?.props.onPress as (() => void) | undefined)?.();
    expect(callbacks.onClear).toHaveBeenCalledTimes(1);

    act(() => {
      mounted.unmount();
    });
  });

  it('re-renders only the row whose transfer changed on a progress tick', () => {
    const callbacks = makeCallbacks();
    const active = makeTransfer('active', 'active');
    const done = makeTransfer('done', 'done');
    const failed = makeTransfer('failed', 'failed');
    const mounted = mountTray([active, done, failed], callbacks);
    expect(textCount('active.bin')).toBe(1);
    expect(textCount('done.bin')).toBe(1);
    expect(textCount('failed.bin')).toBe(1);

    const progressed = { ...active, bytes: 60 };
    act(() => {
      mounted.update(
        createElement(TransfersTray, {
          transfers: [progressed, done, failed],
          onCancel: callbacks.onCancel,
          onRetry: callbacks.onRetry,
          onShare: callbacks.onShare,
          onClear: callbacks.onClear,
        })
      );
    });

    expect(textCount('active.bin')).toBe(2);
    expect(textCount('done.bin')).toBe(1);
    expect(textCount('failed.bin')).toBe(1);
    const progress = mounted.root
      .findAllByType('View')
      .find(node => node.props.accessibilityRole === 'progressbar');
    expect(progress?.props.accessibilityValue).toEqual({ min: 0, max: 100, now: 60 });

    const finished = { ...progressed, status: 'done' as const, bytes: 100 };
    act(() => {
      mounted.update(
        createElement(TransfersTray, {
          transfers: [finished, done, failed],
          onCancel: callbacks.onCancel,
          onRetry: callbacks.onRetry,
          onShare: callbacks.onShare,
          onClear: callbacks.onClear,
        })
      );
    });

    expect(textCount('active.bin')).toBe(3);
    expect(textCount('done.bin')).toBe(1);
    expect(textCount('failed.bin')).toBe(1);
    expect(
      mounted.root
        .findAllByType('View')
        .some(node => node.props.accessibilityRole === 'progressbar')
    ).toBe(false);
    expect(
      mounted.root
        .findAllByType('IconButton')
        .some(button => button.props.accessibilityLabel === 'ssh.files.transfers.share:active.bin')
    ).toBe(true);

    act(() => {
      mounted.unmount();
    });
  });

  it('does not re-render another session tray when one session progresses', () => {
    transfers.set('a-1', {
      transfer: makeTransfer('a-1', 'active', { sessionId: 'session-a' }),
      target: { sftpId: 'channel', localUri: 'file:///a-1.bin' },
      controller: null,
    });
    transfers.set('b-1', {
      transfer: makeTransfer('b-1', 'active', { sessionId: 'session-b' }),
      target: { sftpId: 'channel', localUri: 'file:///b-1.bin' },
      controller: null,
    });
    publishTransfers();
    const renderCounts = { a: 0, b: 0 };
    const callbacks = makeCallbacks();
    const holder: { mounted?: ReturnType<typeof TestRenderer.create> } = {};
    act(() => {
      holder.mounted = TestRenderer.create(
        createElement(
          'Trays',
          null,
          createElement(SessionTray, {
            sessionId: 'session-a',
            callbacks,
            onRender: () => {
              renderCounts.a += 1;
            },
          }),
          createElement(SessionTray, {
            sessionId: 'session-b',
            callbacks,
            onRender: () => {
              renderCounts.b += 1;
            },
          })
        )
      );
    });
    const mounted = holder.mounted;
    if (!mounted) {
      throw new Error('session trays did not mount');
    }
    const aRenders = renderCounts.a;
    const bRenders = renderCounts.b;
    expect(textCount('a-1.bin')).toBe(1);
    expect(textCount('b-1.bin')).toBe(1);

    act(() => {
      const record = transfers.get('a-1');
      if (record === undefined) {
        throw new Error('missing transfer');
      }
      transfers.set('a-1', {
        ...record,
        transfer: { ...record.transfer, bytes: 40 },
      });
      publishTransfers();
    });

    expect(renderCounts.a).toBe(aRenders + 1);
    expect(renderCounts.b).toBe(bRenders);
    expect(textCount('a-1.bin')).toBe(2);
    expect(textCount('b-1.bin')).toBe(1);

    act(() => {
      mounted.unmount();
    });
  });
});
