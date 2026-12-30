import { createElement } from 'react';
import { act, TestRenderer } from '@/test/renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { reportTrpcError } from '@/lib/force-update-signal';
import { useForceUpdate } from '@/lib/hooks/use-force-update';

const fetchMock = vi.hoisted(() => vi.fn());

const application = vi.hoisted(() => ({
  nativeApplicationVersion: '1.0.4' as string | null,
}));

const appState = vi.hoisted(() => {
  const listeners = new Set<(state: string) => void>();
  return {
    listeners,
    addEventListener: (_event: string, listener: (state: string) => void) => {
      listeners.add(listener);
      return {
        remove: () => {
          listeners.delete(listener);
        },
      };
    },
    emit: (state: string): void => {
      for (const listener of listeners) {
        listener(state);
      }
    },
  };
});

const online = vi.hoisted(() => {
  const listeners = new Set<(online: boolean) => void>();
  return {
    listeners,
    subscribe: (listener: (online: boolean) => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    emit: (value: boolean): void => {
      for (const listener of listeners) {
        listener(value);
      }
    },
  };
});

vi.mock('@/lib/config', () => ({ API_BASE_URL: 'https://api.example.com' }));
vi.mock('expo-application', () => application);
vi.mock('react-native', () => ({
  Platform: { OS: 'android' },
  AppState: { addEventListener: appState.addEventListener },
}));
vi.mock('@tanstack/react-query', () => ({
  onlineManager: { subscribe: online.subscribe },
}));

function okResponse(body: unknown): Response {
  return Response.json(body);
}

function Probe() {
  const { updateRequired, isChecking } = useForceUpdate();
  return createElement('ProbeText', null, `${updateRequired}:${isChecking}`);
}

function textChildren(renderer: TestRenderer.ReactTestRenderer): string[] | null {
  const json = renderer.toJSON();
  if (!json || Array.isArray(json)) {
    return null;
  }
  return json.children.filter((child): child is string => typeof child === 'string');
}

const mountedRenderers: TestRenderer.ReactTestRenderer[] = [];

async function renderProbe(strict = false): Promise<TestRenderer.ReactTestRenderer> {
  const rendererRef: { current: TestRenderer.ReactTestRenderer | undefined } = {
    current: undefined,
  };
  await act(async () => {
    await Promise.resolve();
    // Root-level StrictMode is what makes test-renderer replay mount effects;
    // a <StrictMode> wrapper inside the renderer's host anchor does not.
    rendererRef.current = TestRenderer.create(createElement(Probe), { isStrictMode: strict });
  });
  const renderer = rendererRef.current;
  if (!renderer) {
    throw new Error('renderer was not created');
  }
  mountedRenderers.push(renderer);
  return renderer;
}

async function flush(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
}

const BASE_TIME = 100_000;
let currentTime = BASE_TIME;

describe('useForceUpdate mounted', () => {
  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    currentTime = BASE_TIME;
    vi.spyOn(Date, 'now').mockImplementation(() => currentTime);
    vi.stubGlobal('fetch', fetchMock);
    fetchMock.mockReset();
    application.nativeApplicationVersion = '1.0.4';
  });

  afterEach(() => {
    act(() => {
      for (const renderer of mountedRenderers) {
        renderer.unmount();
      }
    });
    mountedRenderers.length = 0;
    appState.listeners.clear();
    online.listeners.clear();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('runs the launch check under StrictMode effect replay', async () => {
    const signals: (AbortSignal | undefined)[] = [];
    fetchMock.mockImplementation((_url: unknown, init?: { signal?: AbortSignal }) => {
      signals.push(init?.signal);
      if (signals.length === 1) {
        // Keep the first, soon-aborted check pending so it cannot settle state.
        return new Promise<never>(() => undefined);
      }
      return Promise.resolve(okResponse({ ios: '1.0.5', android: '1.0.5' }));
    });

    const renderer = await renderProbe(true);
    await flush();

    expect(signals).toHaveLength(2);
    expect(signals[0]?.aborted).toBe(true);
    expect(textChildren(renderer)).toEqual(['true:false']);
  });

  it('sends the mobile client-dimension headers on the min-version check', async () => {
    fetchMock.mockResolvedValue(okResponse({ ios: '1.0.0', android: '1.0.0' }));
    await renderProbe();
    await flush();

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, { headers?: Record<string, string> }];
    expect(url).toBe('https://api.example.com/api/app/min-version');
    expect(init.headers).toMatchObject({
      Accept: 'application/json',
      'x-kilo-client': 'mobile',
      'x-kilo-app-platform': 'android',
      'x-kilo-app-version': '1.0.4',
    });
  });

  it('rechecks on foreground (AppState → active)', async () => {
    fetchMock.mockResolvedValue(okResponse({ ios: '1.0.0', android: '1.0.0' }));
    const renderer = await renderProbe();
    await flush();

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(textChildren(renderer)).toEqual(['false:false']);

    currentTime = BASE_TIME + 30_000;
    act(() => {
      appState.emit('active');
    });
    await flush();

    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('rechecks on the offline→online transition', async () => {
    fetchMock.mockResolvedValue(okResponse({ ios: '1.0.0', android: '1.0.0' }));
    await renderProbe();
    await flush();

    expect(fetchMock).toHaveBeenCalledTimes(1);

    currentTime = BASE_TIME + 30_000;
    act(() => {
      online.emit(true);
    });
    await flush();

    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('is bounded to one check per 30 s', async () => {
    fetchMock.mockResolvedValue(okResponse({ ios: '1.0.0', android: '1.0.0' }));
    await renderProbe();
    await flush();

    expect(fetchMock).toHaveBeenCalledTimes(1);

    currentTime = BASE_TIME + 10_000;
    act(() => {
      appState.emit('active');
    });
    await flush();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    currentTime = BASE_TIME + 30_000;
    act(() => {
      appState.emit('active');
    });
    await flush();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('is single-flight: a newer check aborts the in-flight one', async () => {
    const firstSignal = { signal: undefined as AbortSignal | undefined };
    fetchMock
      .mockImplementationOnce(async (_url: unknown, init?: { signal?: AbortSignal }) => {
        firstSignal.signal = init?.signal;
        // Never resolves, so the first check stays in flight.
        await new Promise<never>(() => undefined);
      })
      .mockResolvedValueOnce(okResponse({ ios: '1.0.0', android: '1.0.0' }));

    await renderProbe();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    currentTime = BASE_TIME + 30_000;
    act(() => {
      appState.emit('active');
    });
    await flush();

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(firstSignal.signal?.aborted).toBe(true);
  });

  it('aborts the in-flight check and clears its timer on unmount', async () => {
    const signalRef: { signal?: AbortSignal } = {};
    fetchMock.mockImplementation((_url: unknown, init?: { signal?: AbortSignal }) => {
      signalRef.signal = init?.signal;
      // Never resolves, so the check stays in flight until unmount.
      return new Promise<never>(() => undefined);
    });
    const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout');
    const clearTimeoutSpy = vi.spyOn(globalThis, 'clearTimeout');

    const renderer = await renderProbe();
    await flush();

    const timerHandle = setTimeoutSpy.mock.results[0]?.value;
    expect(timerHandle).toBeDefined();
    expect(signalRef.signal?.aborted).toBe(false);

    mountedRenderers.splice(mountedRenderers.indexOf(renderer), 1);
    act(() => {
      renderer.unmount();
    });

    expect(signalRef.signal?.aborted).toBe(true);
    expect(clearTimeoutSpy).toHaveBeenCalledWith(timerHandle);
  });

  it('clears the block when the server lowers the minimum', async () => {
    fetchMock.mockImplementation(() => okResponse({ ios: '1.0.5', android: '1.0.5' }));
    const renderer = await renderProbe();
    await flush();
    expect(textChildren(renderer)).toEqual(['true:false']);

    // A successful up-to-date check clears the block.
    fetchMock.mockImplementation(() => okResponse({ ios: '1.0.0', android: '1.0.0' }));
    currentTime = BASE_TIME + 30_000;
    act(() => {
      appState.emit('active');
    });
    await flush();
    expect(textChildren(renderer)).toEqual(['false:false']);
  });

  it('a refusal triggers a recheck that routes on update-required', async () => {
    fetchMock.mockResolvedValue(okResponse({ ios: '1.0.0', android: '1.0.0' }));
    const renderer = await renderProbe();
    await flush();
    expect(textChildren(renderer)).toEqual(['false:false']);

    // The server minimum was just raised; a fresh refusal must re-check and route.
    fetchMock.mockResolvedValue(okResponse({ ios: '1.0.5', android: '1.0.5' }));
    act(() => {
      reportTrpcError({ data: { upstreamCode: 'app_update_required' } });
    });
    await flush();

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(textChildren(renderer)).toEqual(['true:false']);
  });

  it('a refusal triggers a recheck that stays clear on up-to-date', async () => {
    fetchMock.mockImplementation(() => okResponse({ ios: '1.0.5', android: '1.0.5' }));
    const renderer = await renderProbe();
    await flush();
    expect(textChildren(renderer)).toEqual(['true:false']);

    // The minimum was lowered; an up-to-date check clears the block.
    fetchMock.mockImplementation(() => okResponse({ ios: '1.0.0', android: '1.0.0' }));
    currentTime = BASE_TIME + 30_000;
    act(() => {
      appState.emit('active');
    });
    await flush();
    expect(textChildren(renderer)).toEqual(['false:false']);

    // A stale refusal re-checks and confirms up-to-date, so it stays clear.
    act(() => {
      reportTrpcError({ data: { upstreamCode: 'app_update_required' } });
    });
    await flush();
    expect(textChildren(renderer)).toEqual(['false:false']);
  });

  it('coalesces a burst of refusals into one min-version request', async () => {
    fetchMock.mockImplementation(() => okResponse({ ios: '1.0.0', android: '1.0.0' }));
    const renderer = await renderProbe();
    await flush();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    act(() => {
      for (let i = 0; i < 20; i += 1) {
        reportTrpcError({ data: { upstreamCode: 'app_update_required' } });
      }
    });
    await flush();

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(textChildren(renderer)).toEqual(['false:false']);
  });

  it('coalesces refusal rechecks during an in-flight check into one trailing check', async () => {
    const signals: (AbortSignal | undefined)[] = [];
    let resolveFirstCheck: ((response: Response) => void) | undefined = undefined;
    const firstCheck = new Promise<Response>(resolve => {
      resolveFirstCheck = resolve;
    });
    fetchMock
      .mockImplementationOnce((_url: unknown, init?: { signal?: AbortSignal }) => {
        signals.push(init?.signal);
        return firstCheck;
      })
      .mockImplementation((_url: unknown, init?: { signal?: AbortSignal }) => {
        signals.push(init?.signal);
        return Promise.resolve(okResponse({ ios: '1.0.5', android: '1.0.5' }));
      });

    const renderer = await renderProbe();
    await flush();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(signals[0]?.aborted).toBe(false);

    // Report one per microtask turn so each notification arrives separately.
    const reportAcrossTurns = async (remaining: number): Promise<void> => {
      if (remaining === 0) {
        return;
      }
      reportTrpcError({ data: { upstreamCode: 'app_update_required' } });
      await Promise.resolve();
      await reportAcrossTurns(remaining - 1);
    };
    await act(async () => {
      await reportAcrossTurns(20);
    });
    await flush();

    // The burst neither aborts nor restarts the in-flight check.
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(signals[0]?.aborted).toBe(false);

    await act(async () => {
      resolveFirstCheck?.(okResponse({ ios: '1.0.0', android: '1.0.0' }));
      await Promise.resolve();
    });
    await flush();
    await flush();

    // One trailing forced check runs after the first settles and routes.
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(signals[0]?.aborted).toBe(false);
    expect(textChildren(renderer)).toEqual(['true:false']);
  });

  it('does not let a superseded in-flight check clear the block when the trailing check fails open', async () => {
    let resolveSecondCheck: ((response: Response) => void) | undefined = undefined;
    const secondCheck = new Promise<Response>(resolve => {
      resolveSecondCheck = resolve;
    });
    fetchMock
      .mockImplementationOnce(() => okResponse({ ios: '1.0.5', android: '1.0.5' }))
      .mockImplementationOnce(() => secondCheck)
      .mockImplementationOnce(() => Promise.reject(new Error('network down')));

    const renderer = await renderProbe();
    await flush();
    expect(textChildren(renderer)).toEqual(['true:false']);

    currentTime = BASE_TIME + 30_000;
    act(() => {
      appState.emit('active');
    });
    await flush();
    expect(fetchMock).toHaveBeenCalledTimes(2);

    await act(async () => {
      reportTrpcError({ data: { upstreamCode: 'app_update_required' } });
      await Promise.resolve();
    });
    await act(async () => {
      resolveSecondCheck?.(okResponse({ ios: '1.0.0', android: '1.0.0' }));
      await Promise.resolve();
    });
    await flush();
    await flush();

    expect(fetchMock).toHaveBeenCalledTimes(3);
    // The older up-to-date result must not clear the block before the trailing
    // check fails open.
    expect(textChildren(renderer)).toEqual(['true:false']);
  });

  it('keeps an update-required result from a superseded check when the trailing check fails open', async () => {
    let resolveSecondCheck: ((response: Response) => void) | undefined = undefined;
    const secondCheck = new Promise<Response>(resolve => {
      resolveSecondCheck = resolve;
    });
    fetchMock
      .mockImplementationOnce(() => okResponse({ ios: '1.0.0', android: '1.0.0' }))
      .mockImplementationOnce(() => secondCheck)
      .mockImplementationOnce(() => Promise.reject(new Error('network down')));

    const renderer = await renderProbe();
    await flush();
    expect(textChildren(renderer)).toEqual(['false:false']);

    currentTime = BASE_TIME + 30_000;
    act(() => {
      appState.emit('active');
    });
    await flush();
    expect(fetchMock).toHaveBeenCalledTimes(2);

    await act(async () => {
      reportTrpcError({ data: { upstreamCode: 'app_update_required' } });
      await Promise.resolve();
    });
    await act(async () => {
      resolveSecondCheck?.(okResponse({ ios: '1.0.5', android: '1.0.5' }));
      await Promise.resolve();
    });
    await flush();
    await flush();

    expect(fetchMock).toHaveBeenCalledTimes(3);
    // The older update-required result raises the block; the trailing check
    // failing open must leave it raised.
    expect(textChildren(renderer)).toEqual(['true:false']);
  });

  it('drops a pending refusal recheck on unmount', async () => {
    const signals: (AbortSignal | undefined)[] = [];
    fetchMock.mockImplementation((_url: unknown, init?: { signal?: AbortSignal }) => {
      signals.push(init?.signal);
      return new Promise<never>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          reject(new DOMException('Aborted', 'AbortError'));
        });
      });
    });

    const renderer = await renderProbe();
    await flush();
    act(() => {
      reportTrpcError({ data: { upstreamCode: 'app_update_required' } });
    });
    await flush();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    mountedRenderers.splice(mountedRenderers.indexOf(renderer), 1);
    act(() => {
      renderer.unmount();
    });
    await flush();
    await flush();

    expect(signals[0]?.aborted).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('keeps the block when a check fails (fail-open)', async () => {
    fetchMock.mockResolvedValue(okResponse({ ios: '1.0.5', android: '1.0.5' }));
    const renderer = await renderProbe();
    await flush();
    expect(textChildren(renderer)).toEqual(['true:false']);

    // A non-ok check must NOT clear the block (fail-open).
    fetchMock.mockResolvedValue(new Response('{}', { status: 500 }));
    currentTime = BASE_TIME + 30_000;
    act(() => {
      appState.emit('active');
    });
    await flush();
    expect(textChildren(renderer)).toEqual(['true:false']);

    // A subsequent up-to-date check after the 30 s bound clears the block.
    fetchMock.mockResolvedValue(okResponse({ ios: '1.0.0', android: '1.0.0' }));
    currentTime = BASE_TIME + 60_000;
    act(() => {
      appState.emit('active');
    });
    await flush();
    expect(textChildren(renderer)).toEqual(['false:false']);
  });
});
