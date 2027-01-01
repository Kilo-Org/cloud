import { createElement } from 'react';
import { type NativeSessionState } from '@kilocode/cloud-agent-sdk';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, TestRenderer } from '@/test/renderer';
import { type NativeRemoteSession } from '@/lib/native-remote/use-native-session';
import { readySession } from './native-remote.test-helpers';
import { NativeRemoteTranscript } from './native-remote-transcript';

const accessibilityMock = vi.hoisted(() => ({
  announceForAccessibility: vi.fn(),
}));

const platformMock = vi.hoisted((): { OS: 'android' | 'ios' } => ({ OS: 'android' }));

vi.mock('react-native', () => ({
  AccessibilityInfo: accessibilityMock,
  Platform: platformMock,
  Pressable: 'Pressable',
  View: 'View',
  Keyboard: { dismiss: vi.fn() },
}));
vi.mock('@/i18n', () => ({ i18n: { t: (key: string) => key } }));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, values?: Record<string, string>) =>
      values ? `${key}:${JSON.stringify(values)}` : key,
    i18n: { language: 'en' },
  }),
  initReactI18next: { type: '3rdParty', init: () => undefined },
}));
vi.mock('@/components/ui/button', () => ({ Button: 'Button' }));
vi.mock('@/components/ui/input', () => ({ Input: 'Input' }));
vi.mock('@/components/ui/switch', () => ({ Switch: 'Switch' }));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('@/components/ui/skeleton', () => ({ Skeleton: 'Skeleton' }));
vi.mock('@/components/agents/message-bubble', () => ({ MessageBubble: 'MessageBubble' }));
vi.mock('@/components/agents/part-detail-sheet', () => ({ PartDetailSheet: 'PartDetailSheet' }));
vi.mock('@shopify/flash-list', () => ({ FlashList: 'FlashList' }));

function stateWith(overrides: Partial<NativeSessionState> = {}): NativeSessionState {
  return { ...readySession, ...overrides };
}

function remoteFor(state: NativeSessionState, commandID: string): NativeRemoteSession {
  return {
    state,
    conversation: undefined,
    busy: false,
    error: '',
    commandID,
    pending: state.pending,
    canControl: true,
    run: () => Promise.resolve(false),
    send: () => Promise.resolve(false),
    clear: () => undefined,
    recover: () => Promise.resolve(),
  };
}

function textNodesIn(renderer: TestRenderer.ReactTestRenderer) {
  return renderer.root.findAll(
    node => typeof node.type === 'string' && (node.type as string) === 'Text'
  );
}

function statusTextNodesIn(renderer: TestRenderer.ReactTestRenderer, key: string) {
  return textNodesIn(renderer).filter(node => String(node.props.children).startsWith(`${key}:`));
}

function statusMessage(renderer: TestRenderer.ReactTestRenderer, key: string): string {
  const nodes = statusTextNodesIn(renderer, key);
  expect(nodes).toHaveLength(1);
  return String(nodes[0]?.props.children);
}

function render(remote: NativeRemoteSession): PromiseLike<TestRenderer.ReactTestRenderer> {
  return act(() =>
    TestRenderer.create(createElement(NativeRemoteTranscript, { sessionID: 'ses-first', remote }))
  );
}

function update(
  renderer: TestRenderer.ReactTestRenderer,
  remote: NativeRemoteSession
): PromiseLike<void> {
  return act(() => {
    renderer.update(createElement(NativeRemoteTranscript, { sessionID: 'ses-first', remote }));
  });
}

let renderer: TestRenderer.ReactTestRenderer | null = null;

beforeEach(() => {
  const environment = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean };
  environment.IS_REACT_ACT_ENVIRONMENT = true;
  accessibilityMock.announceForAccessibility.mockClear();
});

afterEach(() => {
  if (renderer) {
    act(() => {
      renderer?.unmount();
    });
    renderer = null;
  }
});

it('keeps polite live regions on Android for both status lines without imperative announcements', async () => {
  platformMock.OS = 'android';
  const commandID = 'cmd-1';
  renderer = await render(
    remoteFor(
      stateWith({ connection: 'connecting', runnerConnected: false, commands: {} }),
      commandID
    )
  );

  const connectionNode = statusTextNodesIn(renderer, 'nativeRemote.status')[0];
  expect(connectionNode?.props.accessibilityLiveRegion).toBe('polite');
  expect(connectionNode?.props.className).toContain('text-muted-foreground');
  expect(connectionNode?.props.className).toContain('text-sm');

  await update(
    renderer,
    remoteFor(
      stateWith({
        connection: 'connected',
        runnerConnected: true,
        commands: { [commandID]: 'delivered' },
      }),
      commandID
    )
  );

  const commandNode = statusTextNodesIn(renderer, 'nativeRemote.commandStatus')[0];
  expect(commandNode?.props.accessibilityLiveRegion).toBe('polite');
  expect(commandNode?.props.className).toContain('text-foreground');
  expect(accessibilityMock.announceForAccessibility).not.toHaveBeenCalled();
});

it('announces connection and command status changes once on iOS, dedupes repeats, and stays silent when cleared', async () => {
  platformMock.OS = 'ios';
  const commandID = 'cmd-1';
  renderer = await render(
    remoteFor(
      stateWith({ connection: 'connecting', runnerConnected: false, commands: {} }),
      commandID
    )
  );

  expect(
    statusTextNodesIn(renderer, 'nativeRemote.status')[0]?.props.accessibilityLiveRegion
  ).toBeUndefined();
  expect(statusTextNodesIn(renderer, 'nativeRemote.commandStatus')).toHaveLength(0);
  expect(accessibilityMock.announceForAccessibility).toHaveBeenCalledTimes(1);
  expect(accessibilityMock.announceForAccessibility).toHaveBeenLastCalledWith(
    statusMessage(renderer, 'nativeRemote.status')
  );

  await update(
    renderer,
    remoteFor(
      stateWith({ connection: 'connected', runnerConnected: true, commands: {} }),
      commandID
    )
  );
  expect(accessibilityMock.announceForAccessibility).toHaveBeenCalledTimes(2);
  expect(accessibilityMock.announceForAccessibility).toHaveBeenLastCalledWith(
    statusMessage(renderer, 'nativeRemote.status')
  );

  await update(
    renderer,
    remoteFor(
      stateWith({ connection: 'connected', runnerConnected: true, commands: {} }),
      commandID
    )
  );
  expect(accessibilityMock.announceForAccessibility).toHaveBeenCalledTimes(2);

  await update(
    renderer,
    remoteFor(
      stateWith({
        connection: 'connected',
        runnerConnected: true,
        commands: { [commandID]: 'queued' },
      }),
      commandID
    )
  );
  expect(accessibilityMock.announceForAccessibility).toHaveBeenCalledTimes(3);
  expect(accessibilityMock.announceForAccessibility).toHaveBeenLastCalledWith(
    statusMessage(renderer, 'nativeRemote.commandStatus')
  );

  await update(
    renderer,
    remoteFor(
      stateWith({
        connection: 'connected',
        runnerConnected: true,
        commands: { [commandID]: 'queued' },
      }),
      commandID
    )
  );
  expect(accessibilityMock.announceForAccessibility).toHaveBeenCalledTimes(3);

  await update(
    renderer,
    remoteFor(
      stateWith({
        connection: 'connected',
        runnerConnected: true,
        commands: { [commandID]: 'delivered' },
      }),
      commandID
    )
  );
  expect(accessibilityMock.announceForAccessibility).toHaveBeenCalledTimes(4);
  expect(accessibilityMock.announceForAccessibility).toHaveBeenLastCalledWith(
    statusMessage(renderer, 'nativeRemote.commandStatus')
  );

  await update(
    renderer,
    remoteFor(
      stateWith({ connection: 'connected', runnerConnected: true, commands: {} }),
      commandID
    )
  );
  expect(accessibilityMock.announceForAccessibility).toHaveBeenCalledTimes(4);
  expect(statusTextNodesIn(renderer, 'nativeRemote.commandStatus')).toHaveLength(0);
  expect(renderer.root.findAll(node => node.props.accessibilityLiveRegion !== undefined)).toEqual(
    []
  );
});
