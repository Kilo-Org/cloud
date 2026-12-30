import { createElement, useCallback, useSyncExternalStore } from 'react';
import { afterEach, expect, it, vi } from 'vitest';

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

const counters = vi.hoisted(() => ({
  sessionRenders: new Map<string, number>(),
  actionRenders: new Map<string, number>(),
}));

vi.mock('react-native', () => ({ Pressable: 'Pressable', View: 'View' }));
vi.mock('react-native-reanimated', () => ({
  default: { View: 'AnimatedView' },
  useAnimatedStyle: (factory: () => object) => factory(),
  useSharedValue: (value: number) => ({ value }),
}));
vi.mock('react-i18next', () => {
  const translation = {
    t: (key: string, options?: { name?: string }) =>
      options?.name === undefined ? key : `${key}:${options.name}`,
    i18n: { language: 'en' },
  };
  return { useTranslation: () => translation };
});
vi.mock('@/components/ui/icons', () => ({
  ArrowUp: () => null,
  CheckCircle2: () => null,
  Download: () => null,
  RotateCcw: () => null,
  Share2: () => null,
  X: () => null,
}));
vi.mock('@/components/ui/eyebrow', () => ({ Eyebrow: 'Eyebrow' }));
vi.mock('@/components/ui/icon-button', () => ({
  IconButton: (props: { accessibilityLabel?: string }) => {
    if (props.accessibilityLabel !== undefined) {
      const label = props.accessibilityLabel;
      counters.actionRenders.set(label, (counters.actionRenders.get(label) ?? 0) + 1);
    }
    return createElement('IconButton', props);
  },
}));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('@/lib/format', () => ({ formatFileSize: (bytes: number) => `${bytes} B` }));
vi.mock('@/lib/hooks/use-theme-colors', () => ({
  useThemeColors: () => ({ mutedForeground: '#000' }),
}));
vi.mock('@/lib/ssh/files/error-copy', () => ({
  transferErrorMessage: (_t: unknown, code: string | null) => `failed:${code ?? 'local'}`,
}));

function putTransfer({
  id,
  sessionId,
  status,
  bytes,
}: Readonly<{
  id: string;
  sessionId: string;
  status: 'active' | 'done' | 'failed' | 'cancelled';
  bytes: number;
}>): void {
  transfers.set(id, {
    transfer: {
      id,
      sessionId,
      kind: 'download',
      name: `${id}.bin`,
      remotePath: `/home/user/${id}.bin`,
      bytes,
      total: 100,
      status,
      code: status === 'failed' ? 'Protocol' : null,
    },
    target: { sftpId: 'channel', localUri: `file:///${id}` },
    controller: null,
  });
}

function sessionRenderCount(sessionId: string): number {
  return counters.sessionRenders.get(sessionId) ?? 0;
}

function actionRenderCount(name: string): number {
  let total = 0;
  for (const [label, count] of counters.actionRenders) {
    if (label.includes(name)) {
      total += count;
    }
  }
  return total;
}

function SessionTray({
  sessionId,
  onCancel,
  onRetry,
  onShare,
  onClear,
}: Readonly<{
  sessionId: string;
  onCancel: (id: string) => void;
  onRetry: (id: string) => void;
  onShare: (transfer: SshTransfer) => void;
  onClear: () => void;
}>) {
  const subscribe = useCallback(
    (listener: () => void) => subscribeSessionTransfers(sessionId, listener),
    [sessionId]
  );
  const getSnapshot = useCallback(() => sessionTransfersSnapshot(sessionId), [sessionId]);
  const rows = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  counters.sessionRenders.set(sessionId, sessionRenderCount(sessionId) + 1);
  return createElement(TransfersTray, {
    transfers: rows,
    onCancel,
    onRetry,
    onShare,
    onClear,
  });
}

afterEach(() => {
  clearAllTransfers();
  counters.sessionRenders.clear();
  counters.actionRenders.clear();
  vi.clearAllMocks();
});

it('re-renders only the row whose transfer changes during an active progress tick', () => {
  putTransfer({ id: 'active-download', sessionId: 'session', status: 'active', bytes: 10 });
  putTransfer({ id: 'done-download', sessionId: 'session', status: 'done', bytes: 100 });
  publishTransfers();

  const onCancel = vi.fn<(id: string) => void>();
  const onRetry = vi.fn<(id: string) => void>();
  const onShare = vi.fn<(transfer: SshTransfer) => void>();
  const onClear = vi.fn<() => void>();
  const holder: { mounted?: ReturnType<typeof TestRenderer.create> } = {};
  act(() => {
    holder.mounted = TestRenderer.create(
      <SessionTray
        sessionId="session"
        onCancel={onCancel}
        onRetry={onRetry}
        onShare={onShare}
        onClear={onClear}
      />
    );
  });
  const mounted = holder.mounted;
  if (mounted === undefined) {
    throw new Error('transfers tray did not mount');
  }

  const activeActions = actionRenderCount('active-download.bin');
  const doneActions = actionRenderCount('done-download.bin');
  const trayRenders = sessionRenderCount('session');
  expect(activeActions).toBe(1);
  expect(doneActions).toBe(1);
  const labels = mounted.root
    .findAllByType('Text')
    .map(node => node.children.filter(child => typeof child === 'string').join(''));
  expect(labels).toContain('ssh.files.transfers.active');
  expect(labels).toContain('ssh.files.transfers.done');
  const progressBefore = mounted.root.findByProps({ accessibilityRole: 'progressbar' });
  expect(progressBefore.props.accessibilityValue).toEqual({ min: 0, max: 100, now: 10 });

  const activeRecord = transfers.get('active-download');
  if (activeRecord === undefined) {
    throw new Error('expected active transfer');
  }
  act(() => {
    transfers.set('active-download', {
      ...activeRecord,
      transfer: { ...activeRecord.transfer, bytes: 55 },
    });
    publishTransfers('session');
  });

  expect(sessionRenderCount('session')).toBe(trayRenders + 1);
  expect(actionRenderCount('active-download.bin')).toBe(activeActions + 1);
  expect(actionRenderCount('done-download.bin')).toBe(doneActions);
  const progressAfter = mounted.root.findByProps({ accessibilityRole: 'progressbar' });
  expect(progressAfter.props.accessibilityValue).toEqual({ min: 0, max: 100, now: 55 });

  act(() => {
    mounted.unmount();
  });
});

it('keeps an unrelated session tray from rendering when another session publishes', () => {
  putTransfer({ id: 'a-active', sessionId: 'session-a', status: 'active', bytes: 10 });
  putTransfer({ id: 'b-done', sessionId: 'session-b', status: 'done', bytes: 100 });
  publishTransfers();

  const onCancel = vi.fn<(id: string) => void>();
  const onRetry = vi.fn<(id: string) => void>();
  const onShare = vi.fn<(transfer: SshTransfer) => void>();
  const onClear = vi.fn<() => void>();
  const holder: { mounted?: ReturnType<typeof TestRenderer.create> } = {};
  act(() => {
    holder.mounted = TestRenderer.create(
      <>
        <SessionTray
          sessionId="session-a"
          onCancel={onCancel}
          onRetry={onRetry}
          onShare={onShare}
          onClear={onClear}
        />
        <SessionTray
          sessionId="session-b"
          onCancel={onCancel}
          onRetry={onRetry}
          onShare={onShare}
          onClear={onClear}
        />
      </>
    );
  });
  const mounted = holder.mounted;
  if (mounted === undefined) {
    throw new Error('transfers trays did not mount');
  }

  const rendersA = sessionRenderCount('session-a');
  const rendersB = sessionRenderCount('session-b');
  const recordA = transfers.get('a-active');
  if (recordA === undefined) {
    throw new Error('expected session-a transfer');
  }

  act(() => {
    transfers.set('a-active', {
      ...recordA,
      transfer: { ...recordA.transfer, bytes: 60 },
    });
    publishTransfers();
  });

  expect(sessionRenderCount('session-a')).toBe(rendersA + 1);
  expect(sessionRenderCount('session-b')).toBe(rendersB);

  act(() => {
    mounted.unmount();
  });
});

it('renders terminal status text and retry actions for failed transfers', () => {
  putTransfer({ id: 'failed-upload', sessionId: 'session', status: 'failed', bytes: 0 });
  publishTransfers();
  const onRetry = vi.fn<(id: string) => void>();
  const holder: { mounted?: ReturnType<typeof TestRenderer.create> } = {};
  act(() => {
    holder.mounted = TestRenderer.create(
      <TransfersTray
        transfers={sessionTransfersSnapshot('session')}
        onCancel={vi.fn<(id: string) => void>()}
        onRetry={onRetry}
        onShare={vi.fn<(transfer: SshTransfer) => void>()}
        onClear={vi.fn<() => void>()}
      />
    );
  });
  const mounted = holder.mounted;
  if (mounted === undefined) {
    throw new Error('transfers tray did not mount');
  }
  const labels = mounted.root
    .findAllByType('Text')
    .map(node => node.children.filter(child => typeof child === 'string').join(''));
  expect(labels).toContain('failed:Protocol');
  const retry = mounted.root.findByProps({
    accessibilityLabel: 'ssh.files.transfers.retry:failed-upload.bin',
  });
  expect(typeof retry.props.onPress).toBe('function');
  act(() => {
    mounted.unmount();
  });
});
