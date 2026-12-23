const mockState: {
  user: { id: string } | null;
  identity: { email: string; name: string; emailHash: string } | null;
  removeQueries: jest.Mock;
} = {
  user: null,
  identity: null,
  removeQueries: jest.fn(),
};

jest.mock('@/hooks/useUser', () => ({
  useUser: () => ({ data: mockState.user }),
}));

jest.mock('@tanstack/react-query', () => ({
  useQuery: () => ({ data: mockState.identity }),
  useQueryClient: () => ({ removeQueries: mockState.removeQueries }),
}));

import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { createRequire } from 'node:module';
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import type { PylonWidget as PylonWidgetComponent } from './pylon-widget';

let PylonWidget!: typeof PylonWidgetComponent;
let mounted: { root: Root; container: HTMLElement } | undefined;

function installDom() {
  const requireFromHere = createRequire(__filename);
  const { parseHTML } = requireFromHere('linkedom') as {
    parseHTML: (html: string) => { window: Record<string, any>; document: Document };
  };
  const { window, document } = parseHTML(
    '<!doctype html><html><head></head><body><div id="root"></div></body></html>'
  );
  // linkedom reuses custom window properties across parseHTML() instances, so
  // clear any widget globals leaked from a previous test's window.
  delete window.pylon;
  delete window.Pylon;
  const globals = globalThis as Record<string, unknown>;
  globals.window = window;
  globals.document = document;
  globals.navigator = window.navigator;
  globals.HTMLElement = window.HTMLElement;
  globals.Node = window.Node;
  globals.Element = window.Element;
  return document.getElementById('root') as HTMLElement;
}

function render() {
  const container = mounted?.container ?? installDom();
  const root = mounted?.root ?? createRoot(container);
  act(() => {
    root.render(React.createElement(PylonWidget, null, React.createElement('span', null, 'child')));
  });
  mounted = { root, container };
  return container;
}

function capturePylonCommands() {
  const commands: [string, ...unknown[]][] = [];
  const original = (globalThis as any).window.Pylon;
  const spy = Object.assign(
    (command: string, ...args: unknown[]) => {
      commands.push([command, ...args]);
      original?.(command, ...args);
    },
    { q: original?.q }
  );
  (globalThis as any).window.Pylon = spy;
  return commands;
}

function setPylonIdentity(email: string) {
  mockState.identity = { email, name: email, emailHash: `hash-${email}` };
}

beforeAll(async () => {
  ({ PylonWidget } = await import('./pylon-widget'));
});

beforeEach(() => {
  process.env.NEXT_PUBLIC_PYLON_APP_ID = 'pylon-app';
  mockState.user = null;
  mockState.identity = null;
  mockState.removeQueries.mockClear();
});

afterEach(async () => {
  if (mounted) await act(async () => mounted!.root.unmount());
  mounted = undefined;
  delete process.env.NEXT_PUBLIC_PYLON_APP_ID;
});

describe('PylonWidget', () => {
  it('bootstraps the widget and shuts it down completely on sign-out', () => {
    mockState.user = { id: 'user-a' };
    setPylonIdentity('a@example.test');

    const container = render();
    const window = (globalThis as any).window;
    const document = (globalThis as any).document;

    expect(container.textContent).toBe('child');
    expect(window.pylon.chat_settings).toMatchObject({
      app_id: 'pylon-app',
      email: 'a@example.test',
      name: 'a@example.test',
      email_hash: 'hash-a@example.test',
    });
    expect(document.getElementById('kilo-pylon-widget-script')?.src).toBe(
      'https://widget.usepylon.com/widget/pylon-app'
    );
    const style = document.getElementById('kilo-pylon-bubble-hidden-style');
    expect(style?.textContent).toContain('#pylon-chat-bubble');
    expect(style?.parentElement).toBe(document.head);

    const commands = capturePylonCommands();
    mockState.user = null;
    mockState.identity = null;
    render();

    expect(commands).toEqual(
      expect.arrayContaining([
        ['onShow', null],
        ['onHide', null],
        ['onChangeUnreadMessagesCount', null],
        ['hide'],
        ['hideChatBubble'],
        ['shutdown'],
      ])
    );
    expect(window.pylon?.chat_settings).toBeUndefined();
    expect(document.getElementById('kilo-pylon-widget-script')).toBeNull();
    expect(window.Pylon).toBeUndefined();
    expect(document.getElementById('kilo-pylon-bubble-hidden-style')?.parentElement).toBe(
      document.head
    );
    expect(container.textContent).toBe('');
    expect(mockState.removeQueries).toHaveBeenCalledWith(
      expect.objectContaining({ queryKey: ['pylon-identity'] })
    );
  });

  it('tears down the previous user and bootstraps a fresh widget on account switch', () => {
    mockState.user = { id: 'user-a' };
    setPylonIdentity('a@example.test');

    render();
    const window = (globalThis as any).window;
    const document = (globalThis as any).document;
    const commands = capturePylonCommands();
    const previousQueue = window.Pylon;

    mockState.user = { id: 'user-b' };
    setPylonIdentity('b@example.test');
    render();

    expect(commands).toEqual(expect.arrayContaining([['hide'], ['hideChatBubble'], ['shutdown']]));
    expect(window.Pylon).toBeDefined();
    expect(window.Pylon).not.toBe(previousQueue);
    expect(window.pylon.chat_settings).toEqual({
      app_id: 'pylon-app',
      email: 'b@example.test',
      name: 'b@example.test',
      email_hash: 'hash-b@example.test',
    });
    expect(document.querySelectorAll('#kilo-pylon-bubble-hidden-style')).toHaveLength(1);
    expect(document.querySelectorAll('#kilo-pylon-widget-script')).toHaveLength(1);

    const purgeOptions = mockState.removeQueries.mock.calls.at(-1)?.[0] as {
      predicate: (query: { queryKey: unknown[] }) => boolean;
    };
    expect(purgeOptions.predicate({ queryKey: ['pylon-identity', 'user-a'] })).toBe(true);
    expect(purgeOptions.predicate({ queryKey: ['pylon-identity', 'user-b'] })).toBe(false);
  });

  it('cleans up on unmount even when Pylon throws during teardown', async () => {
    mockState.user = { id: 'user-a' };
    setPylonIdentity('a@example.test');

    render();
    const window = (globalThis as any).window;
    const document = (globalThis as any).document;
    window.Pylon = () => {
      throw new Error('Pylon teardown failed');
    };

    await act(async () => mounted!.root.unmount());
    mounted = undefined;

    expect(window.pylon?.chat_settings).toBeUndefined();
    expect(document.getElementById('kilo-pylon-widget-script')).toBeNull();
    expect(window.Pylon).toBeUndefined();
    expect(document.getElementById('kilo-pylon-bubble-hidden-style')).not.toBeNull();
  });

  it('does not bootstrap without an authenticated user id', () => {
    mockState.user = null;
    setPylonIdentity('stale@example.test');

    const container = render();
    const window = (globalThis as any).window;
    const document = (globalThis as any).document;

    expect(container.textContent).toBe('');
    expect(window.pylon).toBeUndefined();
    expect(window.Pylon).toBeUndefined();
    expect(document.getElementById('kilo-pylon-widget-script')).toBeNull();
  });
});
