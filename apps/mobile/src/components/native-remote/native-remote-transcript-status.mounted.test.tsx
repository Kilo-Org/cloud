import { createElement, type Ref, useImperativeHandle } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { act, type ReactTestInstance, TestRenderer } from '@/test/renderer';
import { NativeRemoteTranscript } from './native-remote-transcript';
import { type NativeRemoteSession } from '@/lib/native-remote/use-native-session';

const accessibilityMock = vi.hoisted(() => ({
  announceForAccessibility: vi.fn(),
}));

const platformMock = vi.hoisted(() => ({ OS: 'ios' as 'ios' | 'android' }));

vi.mock('react-native', () => ({
  AccessibilityInfo: accessibilityMock,
  Platform: platformMock,
  View: 'View',
  Keyboard: { dismiss: vi.fn() },
}));
vi.mock('@/i18n', () => ({ i18n: { t: (key: string) => key } }));
vi.mock('sonner-native', () => ({ toast: { error: vi.fn() } }));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: Record<string, unknown>) =>
      options ? `${key} ${JSON.stringify(options)}` : key,
    i18n: { language: 'en' },
  }),
}));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('@/components/ui/button', () => ({ Button: 'Button' }));
vi.mock('@/components/ui/input', () => ({
  Input: function Input({ ref, ...props }: { ref?: Ref<{ clear: () => void }> }) {
    useImperativeHandle(ref, () => ({ clear: vi.fn() }));
    return createElement('Input', props);
  },
}));
vi.mock('@/components/ui/skeleton', () => ({ Skeleton: 'Skeleton' }));
vi.mock('@/components/ui/row-trailing', () => ({ renderRowTrailing: () => null }));
vi.mock('@/components/agents/unreadable-request-notices', () => ({
  UnreadableRequestNotices: () => null,
}));
vi.mock('./native-remote-question', () => ({ NativeRemoteQuestion: 'NativeRemoteQuestion' }));
vi.mock('./native-remote-lists', () => ({ NativeRemoteMessages: 'NativeRemoteMessages' }));

type Connection = 'connecting' | 'connected' | 'disconnected';
type CommandStatus = 'queued' | 'delivered' | 'expired';

const connectionKey: Record<Connection, string> = {
  connecting: 'common.starting',
  connected: 'common.connected',
  disconnected: 'common.notConnected',
};
const commandKey: Record<CommandStatus, string> = {
  queued: 'common.queued',
  delivered: 'nativeRemote.delivered',
  expired: 'nativeRemote.expired',
};

function statusText(connection: Connection, runnerConnected: boolean): string {
  return `nativeRemote.status ${JSON.stringify({
    connection: connectionKey[connection],
    runner: runnerConnected ? 'common.online' : 'chat.botStatus.offline',
  })}`;
}

function commandText(status: CommandStatus): string {
  return `nativeRemote.commandStatus ${JSON.stringify({ status: commandKey[status] })}`;
}

function remoteWith({
  connection = 'connecting',
  runnerConnected = false,
  commandStatus,
}: {
  connection?: Connection;
  runnerConnected?: boolean;
  commandStatus?: CommandStatus;
}): NativeRemoteSession {
  return {
    state: {
      connection,
      runnerConnected,
      session: {
        id: 'ses-first',
        origin: { directory: '/sample' },
        time: { created: 1, updated: 1 },
      },
      messages: [],
      pending: {
        permissions: [],
        questions: [],
        unreadableQuestions: [],
        unreadablePermissions: [],
      },
      events: [],
      commands: commandStatus ? { 'cmd-1': commandStatus } : {},
    },
    conversation: undefined,
    busy: false,
    error: '',
    commandID: 'cmd-1',
    pending: { permissions: [], questions: [], unreadableQuestions: [], unreadablePermissions: [] },
    canControl: true,
    run: vi.fn<NativeRemoteSession['run']>(() => Promise.resolve(true)),
    send: vi.fn<NativeRemoteSession['send']>(() => Promise.resolve(true)),
    clear: vi.fn<NativeRemoteSession['clear']>(),
    recover: vi.fn<NativeRemoteSession['recover']>(() => Promise.resolve()),
  };
}

async function mount(remote: NativeRemoteSession): Promise<TestRenderer.ReactTestRenderer> {
  const mounted: { renderer?: TestRenderer.ReactTestRenderer } = {};
  await act(async () => {
    await Promise.resolve();
    mounted.renderer = TestRenderer.create(
      createElement(NativeRemoteTranscript, { sessionID: 'ses-first', remote })
    );
  });
  if (!mounted.renderer) {
    throw new Error('renderer was not created');
  }
  return mounted.renderer;
}

async function update(
  renderer: TestRenderer.ReactTestRenderer,
  remote: NativeRemoteSession
): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    renderer.update(createElement(NativeRemoteTranscript, { sessionID: 'ses-first', remote }));
  });
}

function textNodes(root: ReactTestInstance): ReactTestInstance[] {
  return root.findAll(node => {
    const type: unknown = node.type;
    return type === 'Text';
  });
}

function statusNodes(root: ReactTestInstance): ReactTestInstance[] {
  return textNodes(root).filter(node => {
    const child = node.children[0];
    return (
      typeof child === 'string' &&
      (child.startsWith('nativeRemote.status ') || child.startsWith('nativeRemote.commandStatus '))
    );
  });
}

describe('NativeRemoteTranscript status announcements', () => {
  beforeEach(() => {
    accessibilityMock.announceForAccessibility.mockClear();
  });

  it('iOS: announces connection and command status changes once', async () => {
    platformMock.OS = 'ios';
    const renderer = await mount(remoteWith({}));

    expect(accessibilityMock.announceForAccessibility).toHaveBeenCalledTimes(1);
    expect(accessibilityMock.announceForAccessibility).toHaveBeenLastCalledWith(
      statusText('connecting', false)
    );
    expect(statusNodes(renderer.root).map(node => node.props.accessibilityLiveRegion)).toEqual([
      undefined,
    ]);

    await update(renderer, remoteWith({}));
    expect(accessibilityMock.announceForAccessibility).toHaveBeenCalledTimes(1);

    await update(renderer, remoteWith({ connection: 'connected', runnerConnected: true }));
    expect(accessibilityMock.announceForAccessibility).toHaveBeenCalledTimes(2);
    expect(accessibilityMock.announceForAccessibility).toHaveBeenLastCalledWith(
      statusText('connected', true)
    );

    await update(
      renderer,
      remoteWith({ connection: 'connected', runnerConnected: true, commandStatus: 'queued' })
    );
    expect(accessibilityMock.announceForAccessibility).toHaveBeenCalledTimes(3);
    expect(accessibilityMock.announceForAccessibility).toHaveBeenLastCalledWith(
      commandText('queued')
    );

    await update(
      renderer,
      remoteWith({ connection: 'connected', runnerConnected: true, commandStatus: 'queued' })
    );
    expect(accessibilityMock.announceForAccessibility).toHaveBeenCalledTimes(3);

    await update(
      renderer,
      remoteWith({ connection: 'connected', runnerConnected: true, commandStatus: 'delivered' })
    );
    expect(accessibilityMock.announceForAccessibility).toHaveBeenCalledTimes(4);
    expect(accessibilityMock.announceForAccessibility).toHaveBeenLastCalledWith(
      commandText('delivered')
    );

    const nodes = statusNodes(renderer.root);
    expect(nodes).toHaveLength(2);
    expect(nodes.map(node => node.props.accessibilityLiveRegion)).toEqual([undefined, undefined]);
    expect(nodes.map(node => node.children[0])).toEqual([
      statusText('connected', true),
      commandText('delivered'),
    ]);

    renderer.unmount();
  });

  it('Android: polite live regions without imperative announcements', async () => {
    platformMock.OS = 'android';
    const renderer = await mount(remoteWith({ commandStatus: 'queued' }));

    const nodes = statusNodes(renderer.root);
    expect(nodes).toHaveLength(2);
    expect(nodes.map(node => node.props.accessibilityLiveRegion)).toEqual(['polite', 'polite']);
    expect(nodes.map(node => node.children[0])).toEqual([
      statusText('connecting', false),
      commandText('queued'),
    ]);
    expect(nodes[0]?.props.className).toBe('text-muted-foreground text-sm');
    expect(nodes[1]?.props.className).toBe('text-foreground');
    expect(accessibilityMock.announceForAccessibility).not.toHaveBeenCalled();

    await update(
      renderer,
      remoteWith({
        connection: 'connected',
        runnerConnected: true,
        commandStatus: 'delivered',
      })
    );
    expect(accessibilityMock.announceForAccessibility).not.toHaveBeenCalled();
    expect(statusNodes(renderer.root).map(node => node.props.accessibilityLiveRegion)).toEqual([
      'polite',
      'polite',
    ]);

    renderer.unmount();
  });
});
