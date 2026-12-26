/* eslint-disable max-lines -- one suite covering shared reads, edits, retries, and write rollback */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { act, type ReactTestRenderer, TestRenderer } from '@/test/renderer';

import { DEFAULT_KEY_BAR_LAYOUT } from './key-bar';
import { TERMINAL_KEYS, type TerminalKeyId } from './terminal-keys';
import {
  __resetKeyBarLayoutForTests,
  type KeyBarLayoutState,
  useKeyBarLayout,
} from './use-key-bar-layout';

const kv = vi.hoisted(() => {
  const items = new Map<string, string>();
  return {
    items,
    getItem: vi.fn((scope: string, key: string) =>
      Promise.resolve(items.get(`${scope}/${key}`) ?? null)
    ),
    setItem: vi.fn((scope: string, key: string, value: string) => {
      items.set(`${scope}/${key}`, value);
      return Promise.resolve();
    }),
    removeItem: vi.fn((scope: string, key: string) => {
      items.delete(`${scope}/${key}`);
      return Promise.resolve();
    }),
  };
});
vi.mock('@/lib/persist/encrypted-kv', () => kv);

const toastError = vi.hoisted(() => vi.fn());
vi.mock('sonner-native', () => ({ toast: { error: toastError } }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));

const LAYOUT_PATH = 'ssh-key-bar/layout';

type Slot = 'first' | 'second';

const states = new Map<Slot, KeyBarLayoutState>();
let renderer: ReactTestRenderer | undefined = undefined;

function Consumer({ slot }: { slot: Slot }) {
  const state = useKeyBarLayout();
  states.set(slot, state);
  return null;
}

function Pair() {
  return (
    <>
      <Consumer slot="first" />
      <Consumer slot="second" />
    </>
  );
}

function stateOf(slot: Slot): KeyBarLayoutState {
  const state = states.get(slot);
  if (!state) {
    throw new Error(`consumer ${slot} has not rendered`);
  }
  return state;
}

const defaultOrder = DEFAULT_KEY_BAR_LAYOUT.order;

function keyAt(index: number): TerminalKeyId {
  const key = TERMINAL_KEYS[index];
  if (!key) {
    throw new Error(`missing terminal key at ${index}`);
  }
  return key.id;
}

function reorder(order: readonly TerminalKeyId[], from: number, to: number): TerminalKeyId[] {
  const next = [...order];
  const [moved] = next.splice(from, 1);
  if (moved !== undefined) {
    next.splice(to, 0, moved);
  }
  return next;
}

function serializedLayout(
  order: readonly TerminalKeyId[],
  hidden: readonly TerminalKeyId[] = []
): string {
  return JSON.stringify({ version: 1, order, hidden });
}

async function flush(): Promise<void> {
  await act(async () => {
    await new Promise<void>(resolve => {
      setTimeout(resolve, 0);
    });
  });
}

async function mountPair(): Promise<void> {
  await act(async () => {
    renderer = TestRenderer.create(<Pair />);
    await Promise.resolve();
  });
}

function unmountPair(): void {
  act(() => {
    renderer?.unmount();
    renderer = undefined;
  });
}

beforeEach(() => {
  __resetKeyBarLayoutForTests();
  states.clear();
  kv.items.clear();
  kv.getItem.mockClear();
  kv.setItem.mockClear();
  kv.removeItem.mockClear();
  toastError.mockClear();
});

afterEach(() => {
  unmountPair();
  __resetKeyBarLayoutForTests();
});

it('shares one stored-layout read and propagates an edit to every mounted consumer', async () => {
  const order = reorder(defaultOrder, 0, 1);
  const read = Promise.withResolvers<string | null>();
  kv.getItem.mockImplementationOnce(() => read.promise);

  await mountPair();
  await flush();

  expect(kv.getItem).toHaveBeenCalledTimes(1);
  expect(stateOf('first').status).toBe('loading');
  expect(stateOf('second').status).toBe('loading');
  expect(stateOf('first').layout).toBe(DEFAULT_KEY_BAR_LAYOUT);
  expect(stateOf('second').layout).toBe(DEFAULT_KEY_BAR_LAYOUT);

  await act(async () => {
    read.resolve(serializedLayout(order));
    await read.promise;
  });
  await flush();

  expect(stateOf('first').status).toBe('ready');
  expect(stateOf('second').status).toBe('ready');
  expect(stateOf('first').layout).toEqual({ order, hidden: [] });
  expect(stateOf('second').layout).toEqual({ order, hidden: [] });
  expect(stateOf('second').layout).toBe(stateOf('first').layout);
  expect(kv.getItem).toHaveBeenCalledTimes(1);

  await act(async () => {
    stateOf('first').setHidden('dash', true);
    await Promise.resolve();
  });
  await flush();

  expect(stateOf('first').status).toBe('ready');
  expect(stateOf('second').status).toBe('ready');
  expect(stateOf('first').layout).toEqual({ order, hidden: ['dash'] });
  expect(stateOf('second').layout).toEqual({ order, hidden: ['dash'] });
  expect(kv.setItem).toHaveBeenCalledTimes(1);
  expect(kv.setItem).toHaveBeenCalledWith(
    'ssh-key-bar',
    'layout',
    serializedLayout(order, ['dash'])
  );
});

it('composes edits from separate consumers and serializes their writes', async () => {
  await mountPair();
  await flush();
  expect(stateOf('first').status).toBe('ready');

  const firstKey = keyAt(0);
  const secondKey = keyAt(1);
  const thirdKey = keyAt(2);
  const firstWrite = Promise.withResolvers<undefined>();
  kv.setItem.mockImplementationOnce(async (scope, key, value) => {
    await firstWrite.promise;
    kv.items.set(`${scope}/${key}`, value);
  });

  const moveFromFirst = stateOf('first').move;
  const moveFromSecond = stateOf('second').move;
  await act(async () => {
    moveFromFirst(firstKey, 1);
    moveFromSecond(thirdKey, -1);
    await Promise.resolve();
  });

  const expectedOrder = [secondKey, thirdKey, firstKey, ...defaultOrder.slice(3)];
  expect(stateOf('first').layout.order).toEqual(expectedOrder);
  expect(stateOf('second').layout.order).toEqual(expectedOrder);

  await flush();
  expect(kv.setItem).toHaveBeenCalledTimes(1);

  await act(async () => {
    firstWrite.resolve(undefined);
    await firstWrite.promise;
  });
  await flush();

  expect(kv.setItem).toHaveBeenCalledTimes(2);
  expect(kv.setItem.mock.calls[0]?.[2]).toBe(
    serializedLayout([secondKey, firstKey, thirdKey, ...defaultOrder.slice(3)])
  );
  expect(kv.setItem.mock.calls[1]?.[2]).toBe(serializedLayout(expectedOrder));
  expect(stateOf('second').layout.order).toEqual(expectedOrder);
});

it('rolls every consumer back to the persisted layout when a write fails', async () => {
  const order = reorder(defaultOrder, 0, 1);
  kv.items.set(LAYOUT_PATH, serializedLayout(order));
  await mountPair();
  await flush();
  expect(stateOf('first').layout.order).toEqual(order);
  expect(stateOf('second').layout.order).toEqual(order);

  const write = Promise.withResolvers<undefined>();
  kv.setItem.mockImplementationOnce(async () => {
    await write.promise;
  });
  await act(async () => {
    stateOf('first').setHidden('dash', true);
    await Promise.resolve();
  });
  expect(stateOf('first').layout.hidden).toEqual(['dash']);
  expect(stateOf('second').layout.hidden).toEqual(['dash']);

  await act(async () => {
    write.reject(new Error('storage locked'));
    await Promise.resolve();
  });
  await flush();

  expect(stateOf('first').status).toBe('ready');
  expect(stateOf('second').status).toBe('ready');
  expect(stateOf('first').layout).toEqual({ order, hidden: [] });
  expect(stateOf('second').layout).toEqual({ order, hidden: [] });
  expect(toastError).toHaveBeenCalledTimes(1);
  expect(toastError).toHaveBeenCalledWith('storage locked');
});

it('keeps consumers aligned on a failed read and retries with a fresh read', async () => {
  const firstRead = Promise.withResolvers<string | null>();
  kv.getItem.mockImplementationOnce(() => firstRead.promise);
  await mountPair();
  await flush();
  expect(stateOf('first').status).toBe('loading');
  expect(stateOf('second').status).toBe('loading');
  expect(stateOf('first').layout).toBe(DEFAULT_KEY_BAR_LAYOUT);

  await act(async () => {
    firstRead.reject(new Error('locked'));
    await Promise.resolve();
  });
  await flush();

  expect(stateOf('first').status).toBe('error');
  expect(stateOf('second').status).toBe('error');
  expect(stateOf('first').layout).toBe(DEFAULT_KEY_BAR_LAYOUT);
  expect(stateOf('second').layout).toBe(DEFAULT_KEY_BAR_LAYOUT);
  expect(kv.getItem).toHaveBeenCalledTimes(1);

  const order = reorder(defaultOrder, 0, 1);
  const retryRead = Promise.withResolvers<string | null>();
  kv.getItem.mockImplementationOnce(() => retryRead.promise);
  await act(async () => {
    stateOf('first').retry();
    await Promise.resolve();
  });
  expect(stateOf('first').status).toBe('loading');
  expect(stateOf('second').status).toBe('loading');
  expect(kv.getItem).toHaveBeenCalledTimes(2);

  await act(async () => {
    retryRead.resolve(serializedLayout(order));
    await retryRead.promise;
  });
  await flush();

  expect(stateOf('first').status).toBe('ready');
  expect(stateOf('second').status).toBe('ready');
  expect(stateOf('first').layout).toEqual({ order, hidden: [] });
  expect(stateOf('second').layout).toEqual({ order, hidden: [] });
});

it('ignores a stored read that settles while its retry is still loading', async () => {
  const firstRead = Promise.withResolvers<string | null>();
  const retryRead = Promise.withResolvers<string | null>();
  kv.getItem
    .mockImplementationOnce(() => firstRead.promise)
    .mockImplementationOnce(() => retryRead.promise);
  await mountPair();
  await flush();

  const supersededOrder = reorder(defaultOrder, 0, 1);
  const currentOrder = reorder(defaultOrder, 0, 2);
  await act(async () => {
    stateOf('first').retry();
    await Promise.resolve();
  });
  expect(kv.getItem).toHaveBeenCalledTimes(2);
  expect(stateOf('first').status).toBe('loading');
  expect(stateOf('second').status).toBe('loading');

  await act(async () => {
    firstRead.resolve(serializedLayout(supersededOrder));
    await firstRead.promise;
  });
  await flush();

  expect(stateOf('first').status).toBe('loading');
  expect(stateOf('second').status).toBe('loading');
  expect(stateOf('first').layout).toBe(DEFAULT_KEY_BAR_LAYOUT);
  expect(stateOf('second').layout).toBe(DEFAULT_KEY_BAR_LAYOUT);

  await act(async () => {
    retryRead.resolve(serializedLayout(currentOrder));
    await retryRead.promise;
  });
  await flush();

  expect(stateOf('first').status).toBe('ready');
  expect(stateOf('second').status).toBe('ready');
  expect(stateOf('first').layout.order).toEqual(currentOrder);
  expect(stateOf('second').layout.order).toEqual(currentOrder);
});

it.each(['resolve', 'reject'] as const)(
  'ignores a stored read that %ss after an edit',
  async outcome => {
    const read = Promise.withResolvers<string | null>();
    kv.getItem.mockImplementationOnce(() => read.promise);
    await mountPair();
    await flush();

    await act(async () => {
      stateOf('first').move(keyAt(0), 1);
      await Promise.resolve();
    });
    await flush();

    const editedOrder = reorder(defaultOrder, 0, 1);
    expect(stateOf('first').status).toBe('ready');
    expect(stateOf('first').layout.order).toEqual(editedOrder);
    expect(stateOf('second').layout.order).toEqual(editedOrder);

    await act(async () => {
      if (outcome === 'resolve') {
        read.resolve(serializedLayout(reorder(defaultOrder, 0, 2)));
        await read.promise;
      } else {
        read.reject(new Error('late failure'));
        await Promise.resolve();
      }
    });
    await flush();

    expect(stateOf('first').status).toBe('ready');
    expect(stateOf('second').status).toBe('ready');
    expect(stateOf('first').layout.order).toEqual(editedOrder);
    expect(stateOf('second').layout.order).toEqual(editedOrder);
    expect(toastError).not.toHaveBeenCalled();
  }
);

it('drops a pending read when the last subscriber unmounts and starts fresh on remount', async () => {
  const firstRead = Promise.withResolvers<string | null>();
  kv.getItem.mockImplementationOnce(() => firstRead.promise);
  await mountPair();
  await flush();
  expect(kv.getItem).toHaveBeenCalledTimes(1);

  unmountPair();
  await act(async () => {
    firstRead.resolve(serializedLayout(reorder(defaultOrder, 0, 2)));
    await firstRead.promise;
  });
  await flush();

  const order = reorder(defaultOrder, 0, 1);
  const secondRead = Promise.withResolvers<string | null>();
  kv.getItem.mockImplementationOnce(() => secondRead.promise);
  await mountPair();
  await flush();

  expect(kv.getItem).toHaveBeenCalledTimes(2);
  expect(stateOf('first').status).toBe('loading');
  expect(stateOf('first').layout).toBe(DEFAULT_KEY_BAR_LAYOUT);

  await act(async () => {
    secondRead.resolve(serializedLayout(order));
    await secondRead.promise;
  });
  await flush();

  expect(stateOf('first').status).toBe('ready');
  expect(stateOf('second').status).toBe('ready');
  expect(stateOf('first').layout.order).toEqual(order);
  expect(stateOf('second').layout.order).toEqual(order);
});

it('retries a failed stored read on the next mount', async () => {
  kv.getItem.mockRejectedValueOnce(new Error('locked'));
  await mountPair();
  await flush();

  expect(stateOf('first').status).toBe('error');
  expect(stateOf('second').status).toBe('error');
  expect(kv.getItem).toHaveBeenCalledTimes(1);

  unmountPair();

  const order = reorder(defaultOrder, 0, 1);
  const nextRead = Promise.withResolvers<string | null>();
  kv.getItem.mockImplementationOnce(() => nextRead.promise);
  await mountPair();
  await flush();

  expect(kv.getItem).toHaveBeenCalledTimes(2);
  expect(stateOf('first').status).toBe('loading');
  expect(stateOf('second').status).toBe('loading');

  await act(async () => {
    nextRead.resolve(serializedLayout(order));
    await nextRead.promise;
  });
  await flush();

  expect(stateOf('first').status).toBe('ready');
  expect(stateOf('second').status).toBe('ready');
  expect(stateOf('first').layout.order).toEqual(order);
  expect(stateOf('second').layout.order).toEqual(order);
});

it('keeps a later restore when an earlier restore write fails', async () => {
  await mountPair();
  await flush();
  expect(stateOf('first').status).toBe('ready');

  await act(async () => {
    stateOf('first').setHidden('dash', true);
    await Promise.resolve();
  });
  await flush();
  expect(stateOf('first').layout.hidden).toEqual(['dash']);
  kv.setItem.mockClear();
  kv.removeItem.mockClear();

  const firstRestore = Promise.withResolvers<undefined>();
  const moveWrite = Promise.withResolvers<undefined>();
  const secondRestore = Promise.withResolvers<undefined>();
  kv.removeItem
    .mockImplementationOnce(async () => {
      await firstRestore.promise;
    })
    .mockImplementationOnce(async () => {
      await secondRestore.promise;
    });
  kv.setItem.mockImplementationOnce(async (scope, key, value) => {
    await moveWrite.promise;
    kv.items.set(`${scope}/${key}`, value);
  });

  await act(async () => {
    stateOf('first').restoreDefault();
    stateOf('first').move(keyAt(0), 1);
    stateOf('first').restoreDefault();
    await Promise.resolve();
  });
  expect(stateOf('first').layout).toBe(DEFAULT_KEY_BAR_LAYOUT);
  expect(stateOf('second').layout).toBe(DEFAULT_KEY_BAR_LAYOUT);
  expect(kv.removeItem).toHaveBeenCalledTimes(1);
  expect(kv.setItem).not.toHaveBeenCalled();

  await act(async () => {
    firstRestore.reject(new Error('restore failed'));
    await Promise.resolve();
  });
  await flush();

  expect(stateOf('first').layout).toBe(DEFAULT_KEY_BAR_LAYOUT);
  expect(stateOf('second').layout).toBe(DEFAULT_KEY_BAR_LAYOUT);
  expect(toastError).toHaveBeenCalledTimes(1);
  expect(toastError).toHaveBeenCalledWith('restore failed');

  await act(async () => {
    moveWrite.resolve(undefined);
    await moveWrite.promise;
  });
  await flush();
  expect(kv.setItem).toHaveBeenCalledTimes(1);
  expect(kv.removeItem).toHaveBeenCalledTimes(2);

  await act(async () => {
    secondRestore.resolve(undefined);
    await secondRestore.promise;
  });
  await flush();

  expect(stateOf('first').layout).toBe(DEFAULT_KEY_BAR_LAYOUT);
  expect(stateOf('second').layout).toBe(DEFAULT_KEY_BAR_LAYOUT);
});
