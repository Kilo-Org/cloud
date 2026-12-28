import { afterEach, beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { createRequire } from 'node:module';
import React, { act, createElement } from 'react';
import type { Root } from 'react-dom/client';
import type { EventServiceProvider as EventServiceProviderComponent } from './EventServiceContext';

type ViewerState = {
  status: 'authenticated' | 'unauthenticated' | 'loading';
  id?: string;
  kiloUserId?: string;
};

type UtsStatusState = {
  viewerSession: string | null;
  identityReset: number;
};

let mockViewer: ViewerState;
let mockUtsStatus: UtsStatusState | null;
const mockConnect = jest.fn();
const mockDisconnect = jest.fn();
const mockClearKiloChatToken = jest.fn();

jest.mock('@kilocode/event-service', () => ({
  EventServiceClient: class {
    connect = mockConnect;
    disconnect = mockDisconnect;
  },
}));

jest.mock('@kilocode/kilo-chat', () => ({
  KiloChatClient: class {},
}));

jest.mock('@kilocode/kilo-chat-hooks', () => ({
  KiloChatHooksProvider: ({ children }: { children: React.ReactNode }) => children,
}));

jest.mock('@/components/auth/UtsSessionProvider', () => ({
  useBrowserViewer: () => mockViewer,
  useUtsBrowserStatus: () => mockUtsStatus,
}));

jest.mock('@/lib/auth/browser-sign-out', () => ({
  isPeerSignOutNotice: (key: string | null, newValue: string | null) => {
    if (key !== 'nextauth.message' || newValue === null) return false;
    try {
      const parsed = JSON.parse(newValue) as {
        event?: unknown;
        data?: { trigger?: unknown };
      };
      return parsed.event === 'session' && parsed.data?.trigger === 'signout';
    } catch {
      return false;
    }
  },
}));

jest.mock('@/app/(app)/claw/kilo-chat/token', () => ({
  clearKiloChatToken: () => mockClearKiloChatToken(),
  getKiloChatEventServiceToken: jest.fn(async () => 'event-token'),
  getKiloChatToken: jest.fn(async () => 'chat-token'),
  invalidateKiloChatEventServiceToken: jest.fn(),
  invalidateKiloChatToken: jest.fn(),
}));

jest.mock('@/lib/service-urls', () => ({
  EVENT_SERVICE_URL: 'wss://example.test/events',
  KILO_CHAT_URL: 'https://example.test/chat',
}));

const PEER_SIGN_OUT = JSON.stringify({
  event: 'session',
  data: { trigger: 'signout' },
  timestamp: 1764331200,
});

let mod: { EventServiceProvider: typeof EventServiceProviderComponent };
let container: HTMLElement;
let root: Root | null;
let restoreGlobals: () => void;

beforeAll(async () => {
  mod = await import('./EventServiceContext');
});

beforeEach(async () => {
  mockViewer = { status: 'authenticated', id: 'user-a', kiloUserId: 'user-a' };
  mockUtsStatus = { viewerSession: 'session-a', identityReset: 0 };
  mockConnect.mockReset();
  mockDisconnect.mockReset();
  mockClearKiloChatToken.mockReset();

  const { parseHTML } = createRequire(__filename)('linkedom') as {
    parseHTML: (html: string) => { window: typeof globalThis; document: Document };
  };
  const { window, document } = parseHTML('<html><body><div id="root"></div></body></html>');
  const globals = {
    React,
    window,
    document,
    HTMLElement: window.HTMLElement,
    Element: window.Element,
    Node: window.Node,
    Event: window.Event,
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  const previous = new Map(
    Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)])
  );
  Object.assign(globalThis, globals);
  restoreGlobals = () => {
    for (const [key, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  };

  const element = document.getElementById('root');
  if (!element) throw new Error('Test root missing');
  container = element;
  const { createRoot } = await import('react-dom/client');
  root = createRoot(container);
});

afterEach(() => {
  if (root) act(() => root?.unmount());
  root = null;
  restoreGlobals?.();
});

function renderProvider() {
  act(() =>
    root?.render(
      createElement(mod.EventServiceProvider, null, createElement('span', null, 'child'))
    )
  );
}

function updateViewer(viewer: ViewerState, utsStatus: UtsStatusState | null = mockUtsStatus) {
  mockViewer = viewer;
  mockUtsStatus = utsStatus;
  renderProvider();
}

function dispatchStorage(key: string | null, newValue: string | null, storageArea: unknown) {
  const event = new window.Event('storage');
  Object.assign(event, { key, newValue, storageArea });
  act(() => {
    window.dispatchEvent(event);
  });
}

describe('EventServiceProvider', () => {
  it('does not connect while the viewer is loading, unauthenticated, or unresolved', () => {
    mockViewer = { status: 'loading' };
    renderProvider();
    updateViewer({ status: 'unauthenticated' });
    updateViewer({ status: 'authenticated' });

    expect(mockConnect).not.toHaveBeenCalled();
    expect(mockDisconnect).toHaveBeenCalled();
    expect(mockClearKiloChatToken).toHaveBeenCalled();
  });

  it('connects once for an authenticated viewer and keeps the connection for the same session', () => {
    renderProvider();
    updateViewer({ status: 'authenticated', id: 'user-a', kiloUserId: 'user-a' });

    expect(mockConnect).toHaveBeenCalledTimes(1);
    expect(mockDisconnect).not.toHaveBeenCalled();
    expect(mockClearKiloChatToken).not.toHaveBeenCalled();
  });

  it('disconnects and clears kilo-chat tokens when the viewer signs out', () => {
    renderProvider();
    expect(mockConnect).toHaveBeenCalledTimes(1);

    updateViewer({ status: 'unauthenticated' });

    expect(mockDisconnect).toHaveBeenCalled();
    expect(mockClearKiloChatToken).toHaveBeenCalled();
  });

  it('disconnects and clears kilo-chat tokens immediately on a peer sign-out storage notice', () => {
    Object.defineProperty(window, 'localStorage', { value: {}, configurable: true });
    renderProvider();
    expect(mockConnect).toHaveBeenCalledTimes(1);

    dispatchStorage('nextauth.message', PEER_SIGN_OUT, window.localStorage);

    expect(mockDisconnect).toHaveBeenCalled();
    expect(mockClearKiloChatToken).toHaveBeenCalled();
  });

  it('ignores storage notices that are not peer sign-outs or come from another storage area', () => {
    const localStorage = {};
    const otherStorage = {};
    Object.defineProperty(window, 'localStorage', { value: localStorage, configurable: true });
    renderProvider();

    dispatchStorage('nextauth.message', PEER_SIGN_OUT, otherStorage);
    dispatchStorage('kilo.other', PEER_SIGN_OUT, localStorage);
    dispatchStorage(
      'nextauth.message',
      JSON.stringify({ event: 'session', data: {} }),
      localStorage
    );

    expect(mockDisconnect).not.toHaveBeenCalled();
    expect(mockClearKiloChatToken).not.toHaveBeenCalled();
  });

  it('disconnects, clears tokens, and reconnects when the authenticated viewer changes', () => {
    renderProvider();
    expect(mockConnect).toHaveBeenCalledTimes(1);

    updateViewer(
      { status: 'authenticated', id: 'user-b', kiloUserId: 'user-b' },
      { viewerSession: 'session-b', identityReset: 0 }
    );

    expect(mockDisconnect).toHaveBeenCalledTimes(1);
    expect(mockClearKiloChatToken).toHaveBeenCalledTimes(1);
    expect(mockConnect).toHaveBeenCalledTimes(2);
  });

  it('reconnects when the UTS identity is reset for the same viewer', () => {
    renderProvider();
    expect(mockConnect).toHaveBeenCalledTimes(1);

    updateViewer(mockViewer, { viewerSession: 'session-a', identityReset: 1 });

    expect(mockDisconnect).toHaveBeenCalledTimes(1);
    expect(mockClearKiloChatToken).toHaveBeenCalledTimes(1);
    expect(mockConnect).toHaveBeenCalledTimes(2);
  });

  it('disconnects and clears kilo-chat tokens when the provider unmounts', () => {
    renderProvider();
    expect(mockConnect).toHaveBeenCalledTimes(1);

    act(() => root?.unmount());
    root = null;

    expect(mockDisconnect).toHaveBeenCalledTimes(1);
    expect(mockClearKiloChatToken).toHaveBeenCalledTimes(1);
  });
});
