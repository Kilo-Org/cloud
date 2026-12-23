import { createElement } from 'react';
import { act, TestRenderer } from '@/test/renderer';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { type ToolPart } from '@kilocode/cloud-agent-sdk';

import { type RemoteMcpToolView } from '@/lib/chat/remote-mcp-state';

import { McpAppToolCard } from './mcp-app-card';

type AlertButton = { text: string; style?: string; onPress?: () => void };
type AlertCall = [string, string, AlertButton[], { cancelable?: boolean; onDismiss?: () => void }];

const mocks = vi.hoisted(() => {
  const app = {
    onSizeChanged: vi.fn(),
    onInitialized: vi.fn(),
    connect: vi.fn(() => Promise.resolve()),
    close: vi.fn(() => Promise.resolve()),
    input: vi.fn(),
    result: vi.fn(),
    receive: vi.fn(),
  };
  const openLink = { current: undefined as ((uri: string) => void) | undefined };
  return {
    alert: vi.fn(),
    openExternalUrl: vi.fn(),
    readRemoteMcpView: vi.fn(() =>
      Promise.resolve({ kind: 'ready' as const, html: '<p>view</p>' })
    ),
    openRemoteMcpApp: vi.fn(
      (_view: unknown, options: { readonly openLink?: (uri: string) => void }) => {
        openLink.current = options.openLink;
        return app;
      }
    ),
    app,
    openLink,
  };
});

vi.mock('react-native', () => ({
  Alert: { alert: mocks.alert },
  useColorScheme: () => 'light',
  View: 'View',
}));
vi.mock('react-native-webview', () => ({ WebView: 'WebView' }));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: { host?: string }) =>
      options?.host === undefined ? key : `${key}:${options.host}`,
    i18n: { language: 'en' },
  }),
}));
vi.mock('@/components/ui/activity-indicator', () => ({ ActivityIndicator: 'ActivityIndicator' }));
vi.mock('@/components/ui/button', () => ({ Button: 'Button' }));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('@/lib/a11y/tap-target', () => ({ STATE_ACTION_CLASS: '' }));
vi.mock('@/lib/chat/remote-mcp-call-results', () => ({ mcpCallResultOf: () => undefined }));
vi.mock('@/lib/chat/remote-mcp', () => ({
  openRemoteMcpApp: mocks.openRemoteMcpApp,
  readRemoteMcpView: mocks.readRemoteMcpView,
}));
vi.mock('@/lib/chat/tool-set', () => ({ deviceZone: () => 'UTC' }));
vi.mock('@/lib/external-link', () => ({ openExternalUrl: mocks.openExternalUrl }));
vi.mock('@/lib/format', () => ({ formatNumber: () => '1 MB' }));
vi.mock('./generic-tool-card', () => ({ GenericToolCard: 'GenericToolCard' }));

const PART: ToolPart = {
  id: 'part-1',
  sessionID: 'session-1',
  messageID: 'message-1',
  type: 'tool',
  callID: 'call-1',
  tool: 'mcp_docs_show',
  state: {
    status: 'completed',
    input: {},
    output: '',
    title: '',
    metadata: {},
    time: { start: 0, end: 1 },
  },
};

const VIEW: RemoteMcpToolView = {
  serverId: 'server-1',
  serverToolName: 'show',
  resourceUri: 'ui://docs/show',
};

async function flush(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
  });
}

async function mountCard(): Promise<{
  renderer: TestRenderer.ReactTestRenderer;
  openLink: (uri: string) => void;
}> {
  const holder: { current?: TestRenderer.ReactTestRenderer } = {};
  await act(async () => {
    holder.current = TestRenderer.create(createElement(McpAppToolCard, { part: PART, view: VIEW }));
    await Promise.resolve();
  });
  await flush();
  const renderer = holder.current;
  if (renderer === undefined) {
    throw new Error('card was not rendered');
  }
  const webView = renderer.root.findByType('WebView');
  await act(async () => {
    (webView.props.onLoadEnd as (() => void) | undefined)?.();
    await Promise.resolve();
    await Promise.resolve();
  });
  await flush();
  const openLink = mocks.openLink.current;
  if (openLink === undefined) {
    throw new Error('the view bridge was not opened');
  }
  return { renderer, openLink };
}

const httpsUrl = (host: string): string => `https://${host}/`;

function lastAlert(): AlertCall {
  const call = mocks.alert.mock.calls.at(-1);
  if (call === undefined) {
    throw new Error('no alert was shown');
  }
  return call as AlertCall;
}

beforeEach(() => {
  mocks.alert.mockReset();
  mocks.openExternalUrl.mockReset();
  mocks.readRemoteMcpView.mockClear();
  mocks.openRemoteMcpApp.mockClear();
  mocks.openLink.current = undefined;
});

describe('McpAppToolCard external links', () => {
  it('asks for confirmation with the destination host before opening', async () => {
    const { openLink } = await mountCard();

    openLink('https://Example.COM/docs?q=1');

    expect(mocks.openExternalUrl).not.toHaveBeenCalled();
    expect(mocks.alert).toHaveBeenCalledTimes(1);
    const [title, message, buttons] = lastAlert();
    expect(title).toBe('modelChat.markdownLink.hostConfirmTitle');
    expect(message).toBe('modelChat.markdownLink.hostConfirmMessage:example.com');
    expect(buttons[0]).toMatchObject({ text: 'common.cancel', style: 'cancel' });
    expect(buttons[1]?.text).toBe('modelChat.markdownLink.open');

    buttons[1]?.onPress?.();

    expect(mocks.openExternalUrl).toHaveBeenCalledWith('https://example.com/docs?q=1');
  });

  it('rejects non-HTTPS and non-public destinations without prompting or opening', async () => {
    const { openLink } = await mountCard();

    openLink('tel:+15551234567');
    openLink('http://example.com/');
    openLink(httpsUrl('127.0.0.1'));
    openLink('https://user:secret@example.com/');

    expect(mocks.alert).not.toHaveBeenCalled();
    expect(mocks.openExternalUrl).not.toHaveBeenCalled();
  });

  it('allows one confirmation at a time and releases it on every dismissal path', async () => {
    const { openLink } = await mountCard();

    openLink('https://a.example.com/');
    openLink('https://b.example.com/');
    expect(mocks.alert).toHaveBeenCalledTimes(1);

    lastAlert()[2][0]?.onPress?.();
    openLink('https://c.example.com/');
    expect(mocks.alert).toHaveBeenCalledTimes(2);

    lastAlert()[2][1]?.onPress?.();
    expect(mocks.openExternalUrl).toHaveBeenCalledTimes(1);
    expect(mocks.openExternalUrl).toHaveBeenCalledWith('https://c.example.com/');
    openLink('https://d.example.com/');
    expect(mocks.alert).toHaveBeenCalledTimes(3);

    lastAlert()[3].onDismiss?.();
    openLink('https://e.example.com/');
    expect(mocks.alert).toHaveBeenCalledTimes(4);
  });

  it('ignores open requests and pending confirmations after unmount', async () => {
    const { renderer, openLink } = await mountCard();

    openLink('https://example.com/');
    const open = lastAlert()[2][1]?.onPress;
    await act(() => {
      renderer.unmount();
    });
    open?.();
    openLink('https://other.example.com/');

    expect(mocks.openExternalUrl).not.toHaveBeenCalled();
    expect(mocks.alert).toHaveBeenCalledTimes(1);
  });
});
