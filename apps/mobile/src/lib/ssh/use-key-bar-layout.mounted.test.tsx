import { createElement, Fragment, type ReactElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { act, TestRenderer } from '@/test/renderer';

import {
  DEFAULT_KEY_BAR_LAYOUT,
  type KeyBarLayout,
  moveKeyBarKey,
  moveKeyBarKeyTo,
  serializeKeyBarLayout,
  setKeyBarKeyHidden,
} from './key-bar';
import {
  _resetKeyBarLayoutStoreForTests,
  type KeyBarLayoutState,
  useKeyBarLayout,
} from './use-key-bar-layout';

const kv = vi.hoisted(() => ({
  items: new Map<string, string>(),
  getItem: vi.fn<(scope: string, key: string) => Promise<string | null>>(),
  setItem: vi.fn<(scope: string, key: string, value: string) => Promise<void>>(),
  removeItem: vi.fn<(scope: string, key: string) => Promise<void>>(),
}));

vi.mock('@/lib/persist/encrypted-kv', () => ({
  getItem: kv.getItem,
  setItem: kv.setItem,
  removeItem: kv.removeItem,
}));

const toastError = vi.hoisted(() => vi.fn<(message: string) => void>());

vi.mock('sonner-native', () => ({ toast: { error: toastError } }));

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));

function deferred<T>() {
  let resolve: (value: T) => void = () => undefined;
  let reject: (reason: unknown) => void = () => undefined;
  const promise = new Promise<T>((_resolve, _reject) => {
    resolve = _resolve;
    reject = _reject;
  });
  return { promise, resolve, reject };
}

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

async function flush(): Promise<void> {
  await act(async () => {
    await vi.dynamicImportSettled();
    await flushMicrotasks();
  });
}

async function settle(action: () => void): Promise<void> {
  await act(async () => {
    action();
    await vi.dynamicImportSettled();
    await flushMicrotasks();
  });
}

const states: KeyBarLayoutState[] = [];
const mounted: TestRenderer.ReactTestRenderer[] = [];

function Probe({ index }: Readonly<{ index: number }>): null {
  states[index] = useKeyBarLayout();
  return null;
}

const single = createElement(Probe, { index: 0 });
const pair = createElement(Fragment, null, single, createElement(Probe, { index: 1 }));

async function mount(element: ReactElement): Promise<TestRenderer.ReactTestRenderer> {
  const held: { renderer?: TestRenderer.ReactTestRenderer } = {};
  await act(async () => {
    held.renderer = TestRenderer.create(element);
    await vi.dynamicImportSettled();
  });
  const renderer = held.renderer;
  if (!renderer) {
    throw new Error('renderer was not created');
  }
  mounted.push(renderer);
  return renderer;
}

async function mountPair(): Promise<void> {
  states.length = 0;
  await mount(pair);
}

function expectMountedBars(layout: KeyBarLayout): void {
  expect(states[0]?.layout).toEqual(layout);
  expect(states[1]?.layout).toEqual(layout);
  expect(states[0]?.status).toBe('ready');
  expect(states[1]?.status).toBe('ready');
}

beforeEach(() => {
  _resetKeyBarLayoutStoreForTests();
  kv.items.clear();
  kv.getItem.mockReset();
  kv.setItem.mockReset();
  kv.removeItem.mockReset();
  kv.getItem.mockImplementation((scope, key) =>
    Promise.resolve(kv.items.get(`${scope}/${key}`) ?? null)
  );
  kv.setItem.mockImplementation((scope, key, value) => {
    kv.items.set(`${scope}/${key}`, value);
    return Promise.resolve();
  });
  kv.removeItem.mockImplementation((scope, key) => {
    kv.items.delete(`${scope}/${key}`);
    return Promise.resolve();
  });
  toastError.mockReset();
});

afterEach(async () => {
  await act(async () => {
    for (const renderer of mounted.splice(0)) {
      renderer.unmount();
    }
    await vi.dynamicImportSettled();
  });
  _resetKeyBarLayoutStoreForTests();
});

describe('useKeyBarLayout across mounted terminals', () => {
  it('shares one load and keeps edits in sync across mounted bars', async () => {
    const load = deferred<string | null>();
    kv.getItem.mockImplementationOnce(() => load.promise);

    await mountPair();
    expect(kv.getItem).toHaveBeenCalledTimes(1);
    expect(states[0]?.status).toBe('loading');
    expect(states[1]?.status).toBe('loading');

    const stored = setKeyBarKeyHidden(moveKeyBarKeyTo(DEFAULT_KEY_BAR_LAYOUT, 0, 2), 'tilde', true);
    await settle(() => {
      load.resolve(serializeKeyBarLayout(stored));
    });
    expectMountedBars(stored);
    expect(kv.getItem).toHaveBeenCalledTimes(1);

    await settle(() => {
      states[0]?.move('esc', 1);
    });
    const edited = moveKeyBarKey(stored, 'esc', 1);
    expect(states[0]?.layout).toEqual(edited);
    expect(states[1]?.layout).toEqual(edited);
    await flush();
    expect(kv.setItem).toHaveBeenCalledWith('ssh-key-bar', 'layout', serializeKeyBarLayout(edited));
  });

  it('serializes edits from separate mounted bars against the latest layout', async () => {
    kv.items.set('ssh-key-bar/layout', serializeKeyBarLayout(DEFAULT_KEY_BAR_LAYOUT));
    const firstSave = deferred<undefined>();
    kv.setItem.mockImplementationOnce(() => firstSave.promise);

    await mountPair();
    await flush();
    expect(states[1]?.status).toBe('ready');

    const first = moveKeyBarKey(DEFAULT_KEY_BAR_LAYOUT, 'esc', 1);
    await settle(() => {
      states[0]?.move('esc', 1);
    });
    expect(states[0]?.layout).toEqual(first);
    expect(states[1]?.layout).toEqual(first);

    const second = moveKeyBarKey(first, 'esc', 1);
    await settle(() => {
      states[1]?.move('esc', 1);
    });
    expect(states[0]?.layout).toEqual(second);
    expect(states[1]?.layout).toEqual(second);
    expect(kv.setItem).toHaveBeenCalledTimes(1);
    expect(kv.setItem).toHaveBeenNthCalledWith(
      1,
      'ssh-key-bar',
      'layout',
      serializeKeyBarLayout(first)
    );

    await settle(() => {
      firstSave.resolve(undefined);
    });
    expect(kv.setItem).toHaveBeenCalledTimes(2);
    expect(kv.setItem).toHaveBeenNthCalledWith(
      2,
      'ssh-key-bar',
      'layout',
      serializeKeyBarLayout(second)
    );
  });

  it('rolls every mounted bar back and raises one toast when a write fails', async () => {
    const confirmed = setKeyBarKeyHidden(DEFAULT_KEY_BAR_LAYOUT, 'tab', true);
    kv.items.set('ssh-key-bar/layout', serializeKeyBarLayout(confirmed));

    await mountPair();
    await flush();
    expect(states[1]?.layout).toEqual(confirmed);
    const failedSave = deferred<undefined>();
    kv.setItem.mockImplementationOnce(() => failedSave.promise);

    await settle(() => {
      states[0]?.move('esc', 1);
    });
    expect(states[0]?.layout).toEqual(moveKeyBarKey(confirmed, 'esc', 1));
    expect(states[1]?.layout).toEqual(moveKeyBarKey(confirmed, 'esc', 1));

    await settle(() => {
      failedSave.reject(new Error('storage offline'));
    });
    expect(states[0]?.layout).toEqual(confirmed);
    expect(states[1]?.layout).toEqual(confirmed);
    expect(toastError).toHaveBeenCalledOnce();
    expect(toastError).toHaveBeenCalledWith('storage offline');
  });

  it('ignores a load result once a newer edit owns the state', async () => {
    const load = deferred<string | null>();
    kv.getItem.mockImplementationOnce(() => load.promise);
    await mountPair();

    await settle(() => {
      states[0]?.move('esc', 1);
    });
    const edited = moveKeyBarKey(DEFAULT_KEY_BAR_LAYOUT, 'esc', 1);
    expect(states[1]?.layout).toEqual(edited);
    expect(states[1]?.status).toBe('ready');

    await settle(() => {
      load.resolve(serializeKeyBarLayout(setKeyBarKeyHidden(DEFAULT_KEY_BAR_LAYOUT, 'tab', true)));
    });
    expectMountedBars(edited);
  });

  it('ignores a load failure once a newer edit owns the state', async () => {
    const load = deferred<string | null>();
    kv.getItem.mockImplementationOnce(() => load.promise);
    await mountPair();

    await settle(() => {
      states[0]?.move('esc', 1);
    });
    const edited = moveKeyBarKey(DEFAULT_KEY_BAR_LAYOUT, 'esc', 1);

    await settle(() => {
      load.reject(new Error('locked'));
    });
    expectMountedBars(edited);
  });

  it('reloads the shared layout for every mounted bar on retry and restores defaults', async () => {
    const firstLoad = deferred<string | null>();
    kv.getItem.mockImplementationOnce(() => firstLoad.promise);
    await mountPair();

    await settle(() => {
      firstLoad.reject(new Error('locked'));
    });
    expect(states[0]?.status).toBe('error');
    expect(states[1]?.status).toBe('error');
    expect(kv.getItem).toHaveBeenCalledTimes(1);

    const retryLoad = deferred<string | null>();
    kv.getItem.mockImplementationOnce(() => retryLoad.promise);
    const stored = moveKeyBarKey(DEFAULT_KEY_BAR_LAYOUT, 'esc', 1);
    await settle(() => {
      states[1]?.retry();
    });
    expect(states[0]?.status).toBe('loading');
    expect(states[1]?.status).toBe('loading');
    expect(kv.getItem).toHaveBeenCalledTimes(2);

    await settle(() => {
      retryLoad.resolve(serializeKeyBarLayout(stored));
    });
    expectMountedBars(stored);

    await settle(() => {
      states[0]?.restoreDefault();
    });
    expect(states[0]?.layout).toEqual(DEFAULT_KEY_BAR_LAYOUT);
    expect(states[1]?.layout).toEqual(DEFAULT_KEY_BAR_LAYOUT);
    await flush();
    expect(kv.removeItem).toHaveBeenCalledWith('ssh-key-bar', 'layout');
  });

  it('retries a failed initial load when another terminal mounts later', async () => {
    kv.getItem.mockRejectedValueOnce(new Error('locked'));
    const first = await mount(createElement(Fragment, null, single));
    await flush();
    expect(states[0]?.status).toBe('error');
    expect(kv.getItem).toHaveBeenCalledTimes(1);

    const stored = moveKeyBarKey(DEFAULT_KEY_BAR_LAYOUT, 'esc', 1);
    kv.getItem.mockResolvedValueOnce(serializeKeyBarLayout(stored));
    await settle(() => {
      first.update(pair);
    });
    await flush();

    expect(kv.getItem).toHaveBeenCalledTimes(2);
    expectMountedBars(stored);
  });

  it('retries a failed initial load when terminals remount from scratch', async () => {
    kv.getItem.mockRejectedValueOnce(new Error('locked'));
    const first = await mount(single);
    await flush();
    expect(states[0]?.status).toBe('error');

    await settle(() => {
      first.unmount();
    });

    const stored = moveKeyBarKey(DEFAULT_KEY_BAR_LAYOUT, 'esc', 1);
    kv.getItem.mockResolvedValueOnce(serializeKeyBarLayout(stored));
    states.length = 0;
    await mount(single);
    await flush();

    expect(kv.getItem).toHaveBeenCalledTimes(2);
    expect(states[0]?.status).toBe('ready');
    expect(states[0]?.layout).toEqual(stored);
  });
});
