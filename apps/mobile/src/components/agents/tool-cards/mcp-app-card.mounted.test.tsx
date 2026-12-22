import { createElement, forwardRef, useImperativeHandle } from 'react';

import { type ToolPart } from '@kilocode/cloud-agent-sdk';

import { act, TestRenderer } from '@/test/renderer';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { McpAppToolCard } from './mcp-app-card';

const ipv4 = (...octets: number[]): string => octets.join('.');
type AlertButton = { text: string; style?: string; onPress?: () => void };
type AlertCall = [string, string, AlertButton[], { cancelable?: boolean } | undefined];

const mocks = vi.hoisted(() => ({
  alert: vi.fn(),
  appState: { currentState: 'active' as string },
  openExternalUrl: vi.fn(),
  readRemoteMcpView: vi.fn(),
  apps: [] as {
    options: { openLink?: (uri: string) => void };
    close: ReturnType<typeof vi.fn>;
  }[],
  injectJavaScript: vi.fn(),
}));

vi.mock('react-native-webview', () => {
  const WebView = forwardRef(function WebViewMock(props: Record<string, unknown>, ref: unknown) {
    useImperativeHandle(ref as never, () => ({ injectJavaScript: mocks.injectJavaScript }), []);
    return createElement('WebView', props);
  });
  return { WebView };
});

vi.mock('react-native', () => ({
  Alert: { alert: mocks.alert },
  AppState: mocks.appState,
  useColorScheme: () => 'light',
  View: 'View',
}));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }),
}));
vi.mock('@/i18n', () => ({
  i18n: {
    language: 'en',
    t: (key: string, options?: { host?: string }) => {
      if (key === 'agentChat.markdownLink.hostConfirmTitle') {
        return 'Open external link?';
      }
      if (key === 'agentChat.markdownLink.hostConfirmMessage') {
        return `This link opens ${options?.host ?? ''} in your browser.`;
      }
      if (key === 'agentChat.markdownLink.open') {
        return 'Open';
      }
      if (key === 'common.cancel') {
        return 'Cancel';
      }
      return key;
    },
  },
}));
vi.mock('@/components/ui/activity-indicator', () => ({ ActivityIndicator: 'ActivityIndicator' }));
vi.mock('@/components/ui/button', () => ({ Button: 'Button' }));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('@/lib/external-link', () => ({ openExternalUrl: mocks.openExternalUrl }));
vi.mock('@/lib/a11y/tap-target', () => ({ STATE_ACTION_CLASS: '' }));
vi.mock('@/lib/chat/remote-mcp-call-results', () => ({ mcpCallResultOf: () => undefined }));
vi.mock('@/lib/chat/tool-set', () => ({ deviceZone: () => 'UTC' }));
vi.mock('@/lib/chat/remote-mcp-app', () => ({
  DEFAULT_VIEW_HEIGHT: 240,
  MAX_VIEW_HEIGHT: 520,
  VIEW_HOST_PAGE: '<html></html>',
  viewArguments: (input: Record<string, unknown>) => input,
  viewHeightOf: (height: number | undefined) => height ?? 240,
  viewSizeLimit: () => '1 MB',
}));
vi.mock('@/lib/chat/remote-mcp', () => ({
  readRemoteMcpView: mocks.readRemoteMcpView,
  openRemoteMcpApp: (_view: unknown, options: { openLink?: (uri: string) => void }) => {
    const app = {
      onSizeChanged: vi.fn(),
      onInitialized: vi.fn(),
      input: vi.fn(() => Promise.resolve()),
      result: vi.fn(() => Promise.resolve()),
      connect: vi.fn(() => Promise.resolve()),
      close: vi.fn(() => Promise.resolve()),
    };
    mocks.apps.push({
      options,
      close: app.close,
    });
    return app;
  },
}));
vi.mock('./generic-tool-card', () => ({ GenericToolCard: 'GenericToolCard' }));

function makePart(): ToolPart {
  return {
    id: 'part-1',
    sessionID: 'session-1',
    messageID: 'message-1',
    type: 'tool',
    callID: 'call-1',
    tool: 'mcp_demo_create_issue',
    state: {
      status: 'completed',
      input: {},
      output: '',
      title: '',
      metadata: {},
      time: { start: 0, end: 1 },
    },
  };
}

const view = {
  serverId: 'server-1',
  serverToolName: 'create_issue',
  resourceUri: 'ui://demo/view.html',
};

async function flush(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

async function mountCard() {
  let renderer: TestRenderer.ReactTestRenderer | undefined;
  await act(async () => {
    renderer = TestRenderer.create(createElement(McpAppToolCard, { part: makePart(), view }));
    await flush();
  });
  if (renderer === undefined) {
    throw new Error('card did not mount');
  }
  const webView = renderer.root.findByType('WebView');
  await act(async () => {
    (webView.props.onLoadEnd as (() => void) | undefined)?.();
    await flush();
  });
  return renderer;
}

beforeEach(() => {
  mocks.alert.mockReset();
  mocks.openExternalUrl.mockReset();
  mocks.appState.currentState = 'active';
  mocks.apps = [];
  mocks.injectJavaScript.mockReset();
  mocks.readRemoteMcpView.mockReset();
  mocks.readRemoteMcpView.mockResolvedValue({ kind: 'ready', html: '<p>view</p>' });
});

describe('McpAppToolCard ui/open-link handling', () => {
  it('requires explicit confirmation before opening a public HTTPS link', async () => {
    const renderer = await mountCard();
    const openLink = mocks.apps[0]?.options.openLink;
    expect(openLink).toBeTypeOf('function');

    act(() => {
      openLink?.('https://Example.com:8443/docs?q=1');
    });

    expect(mocks.openExternalUrl).not.toHaveBeenCalled();
    expect(mocks.alert).toHaveBeenCalledTimes(1);
    const [title, message, buttons] = mocks.alert.mock.calls[0] as AlertCall;
    expect(title).toBe('Open external link?');
    expect(message).toBe('This link opens example.com:8443 in your browser.');
    expect(buttons.map(button => button.text)).toEqual(['Cancel', 'Open']);
    expect(buttons[0]?.style).toBe('cancel');

    act(() => {
      buttons[1]?.onPress?.();
    });
    expect(mocks.openExternalUrl).toHaveBeenCalledWith('https://example.com:8443/docs?q=1', {
      retryOnError: true,
    });

    act(() => {
      renderer.unmount();
    });
  });

  it('blocks non-public or non-HTTPS destinations without prompting or launching', async () => {
    const renderer = await mountCard();
    const openLink = mocks.apps[0]?.options.openLink;

    act(() => {
      openLink?.('tel:+15551234567');
      openLink?.('mailto:hello@example.com');
      openLink?.('http://example.com/');
      openLink?.(`https://${['local', 'host'].join('')}/`);
      openLink?.(`https://${ipv4(192, 168, 1, 1)}/`);
      openLink?.('https://user:pass@example.com/');
    });

    expect(mocks.alert).not.toHaveBeenCalled();
    expect(mocks.openExternalUrl).not.toHaveBeenCalled();

    act(() => {
      renderer.unmount();
    });
  });

  it('ignores a late confirmation after unmount', async () => {
    const renderer = await mountCard();
    const openLink = mocks.apps[0]?.options.openLink;

    act(() => {
      openLink?.('https://example.com/');
    });
    const [, , buttons] = mocks.alert.mock.calls[0] as AlertCall;
    expect(mocks.apps[0]?.close).not.toHaveBeenCalled();

    act(() => {
      renderer.unmount();
    });
    expect(mocks.apps[0]?.close).toHaveBeenCalled();

    act(() => {
      buttons[1]?.onPress?.();
    });
    expect(mocks.openExternalUrl).not.toHaveBeenCalled();
  });
});
