import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';
import React, { act, createElement } from 'react';
import { preload } from 'react-dom';
import type * as ReactDOM from 'react-dom';
import { createRoot, type Root } from 'react-dom/client';
import { StytchClient } from './StytchClient';
import { installLinkedom } from '@/tests/setup/installLinkedom';

(globalThis as typeof globalThis & { React: typeof React }).React = React;

const mockScript = jest.fn();
jest.mock('next/script', () => ({
  __esModule: true,
  default: (props: unknown) => {
    mockScript(props);
    return null;
  },
}));

jest.mock('react-dom', () => ({
  ...jest.requireActual<typeof ReactDOM>('react-dom'),
  preload: jest.fn(),
}));

const mockPreload = preload as unknown as jest.Mock;

type Mounted = { root: Root; cleanup: () => void; replace: jest.Mock; getHref: () => string };

let mounted: Mounted | undefined;
const mockFetch = jest.fn();

function installDom(href: string) {
  const { window, container, cleanup } = installLinkedom();
  const replace = jest.fn();
  const location = { href, origin: 'https://app.kilo.ai', replace };
  Object.defineProperty(window, 'location', {
    value: location,
    configurable: true,
    writable: true,
  });
  window.GetTelemetryID = jest.fn().mockResolvedValue('telemetry-123');
  return { container, location, replace, cleanup };
}

async function flushPromises() {
  for (let i = 0; i < 8; i += 1) {
    await Promise.resolve();
  }
}

function mountClient(href = 'https://app.kilo.ai/account-verification') {
  const dom = installDom(href);
  const entry: Mounted = {
    root: undefined as unknown as Root,
    cleanup: () => {
      act(() => entry.root.unmount());
      dom.cleanup();
    },
    replace: dom.replace,
    getHref: () => dom.location.href,
  };
  mounted = entry;
  act(() => {
    entry.root = createRoot(dom.container);
    entry.root.render(createElement(StytchClient, null, createElement('div', null, 'child')));
  });
  return entry;
}

async function triggerTelemetryLoad() {
  const scriptProps = mockScript.mock.calls[0]?.[0] as { onLoad: () => Promise<void> };
  await act(async () => {
    await scriptProps.onLoad();
    await flushPromises();
  });
}

function makeFetchResponse(status: number, body: unknown) {
  return {
    status,
    ok: status >= 200 && status < 300,
    json: async () => body,
  };
}

beforeEach(() => {
  jest.clearAllMocks();
  global.fetch = mockFetch as unknown as typeof fetch;
  mockFetch.mockResolvedValue(makeFetchResponse(200, { redirectUrl: '/get-started' }));
});

afterEach(() => {
  mounted?.cleanup();
  mounted = undefined;
});

describe('StytchClient', () => {
  it('preloads the telemetry script during initial render with matching options', () => {
    mountClient();

    const scriptProps = mockScript.mock.calls[0]?.[0] as { src: string };
    expect(mockPreload).toHaveBeenCalledTimes(1);
    expect(mockPreload).toHaveBeenCalledWith(scriptProps.src, { as: 'script' });
    expect(mockPreload.mock.calls[0]?.[1]).not.toHaveProperty('crossOrigin');
  });

  it('does not preload the telemetry script again once the telemetry id is collected', async () => {
    mountClient();
    expect(mockPreload).toHaveBeenCalledTimes(1);

    mockPreload.mockClear();
    await triggerTelemetryLoad();

    expect(mockPreload).not.toHaveBeenCalled();
  });

  it('submits the telemetry id via POST and replaces directly to the returned redirectUrl', async () => {
    const entry = mountClient(
      'https://app.kilo.ai/account-verification?callbackPath=%2Fget-started'
    );

    await triggerTelemetryLoad();

    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(mockFetch).toHaveBeenCalledWith('/api/auth/account-verification', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ telemetryId: 'telemetry-123', callbackPath: '/get-started' }),
    });
    expect(entry.replace).toHaveBeenCalledWith('/get-started');
    // Must not force a full reload of /account-verification?telemetry_id=...
    expect(entry.getHref()).not.toContain('telemetry_id');
  });

  it('omits an invalid callbackPath from the request body', async () => {
    const entry = mountClient(
      'https://app.kilo.ai/account-verification?callbackPath=https%3A%2F%2Fevil.example'
    );

    await triggerTelemetryLoad();

    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(JSON.parse(mockFetch.mock.calls[0]?.[1]?.body as string)).toEqual({
      telemetryId: 'telemetry-123',
    });
    expect(entry.replace).toHaveBeenCalledWith('/get-started');
  });

  it.each([
    '//evil.example',
    'https://evil.example',
    '/\\evil.example',
    '/get-started\t',
    '/get-started/\u00e9',
  ])('rejects unsafe redirectUrl %s', async redirectUrl => {
    mockFetch.mockResolvedValue(makeFetchResponse(200, { redirectUrl }));
    const entry = mountClient();

    await triggerTelemetryLoad();

    expect(entry.replace).not.toHaveBeenCalled();
  });

  it('does nothing when Stytch returns a null telemetry id (no reload loop)', async () => {
    const entry = mountClient();
    (globalThis.window.GetTelemetryID as jest.Mock).mockResolvedValue(null);

    await triggerTelemetryLoad();

    expect(mockFetch).not.toHaveBeenCalled();
    expect(entry.replace).not.toHaveBeenCalled();
    expect(entry.getHref()).toBe('https://app.kilo.ai/account-verification');
  });

  it('stops after a server error without reloading or retrying', async () => {
    mockFetch.mockResolvedValue(makeFetchResponse(500, { error: 'boom' }));
    const entry = mountClient();

    await triggerTelemetryLoad();
    await act(async () => {
      await flushPromises();
    });

    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(entry.replace).not.toHaveBeenCalled();
    expect(entry.getHref()).toBe('https://app.kilo.ai/account-verification');
  });

  it('redirects to /users/sign_in on 401', async () => {
    mockFetch.mockResolvedValue(makeFetchResponse(401, { error: 'Unauthorized' }));
    const entry = mountClient();

    await triggerTelemetryLoad();

    expect(entry.replace).toHaveBeenCalledWith('/users/sign_in');
  });
});
