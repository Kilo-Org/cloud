/* eslint-disable max-lines -- the persistence, key-switch, and in-flight edit contracts share one mounted hook harness */
import { act, TestRenderer } from '@/test/renderer';
import { type ComponentType, createElement, useLayoutEffect, useRef } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { usePersistedAgentSessionFilters } from './use-persisted-agent-session-filters';

const store = vi.hoisted(() => ({
  read: vi.fn<(key: string) => Promise<string | null>>(),
  write: vi.fn<(key: string, value: string) => Promise<void>>(),
}));
const toasts = vi.hoisted(() => ({ error: vi.fn<(message: string) => void>() }));
const announced = vi.hoisted(() => ({ error: vi.fn<(message: string) => void>() }));

vi.mock('@/lib/auth/secure-store', () => ({ getItemAsync: store.read }));
vi.mock('@/lib/auth/secure-store-value', () => ({
  writeStoredValue: store.write,
  deleteStoredValue: vi.fn(),
  widgetStoreOptions: () => undefined,
  readStoredValue: vi.fn(),
}));
vi.mock('@/lib/telemetry/secure-store-events', () => ({
  reportSecureStoreFailure: () => undefined,
}));
vi.mock('sonner-native', () => ({ toast: toasts }));
vi.mock('@/lib/a11y/announcing-toast', () => ({
  announcingToast: { error: announced.error },
}));
vi.mock('@/i18n', () => ({ i18n: { t: (key: string) => key } }));

const STORAGE_KEY = 'agent-session-filters';

type HookApi = ReturnType<typeof usePersistedAgentSessionFilters>;

type MountOptions = {
  readonly isStrictMode?: boolean;
  readonly onKeyCommit?: (storageKey: string) => void;
};

type MountedHook = {
  readonly api: () => HookApi;
  readonly switchStorageKey: (storageKey: string) => void;
  readonly switchStorageKeyOutsideAct: (storageKey: string) => void;
};

const renderers: TestRenderer.ReactTestRenderer[] = [];

/** Mounts the hook and hands back a live read of what it returns. */
function mount(initialStorageKey = STORAGE_KEY, options: MountOptions = {}): MountedHook {
  const { isStrictMode = false, onKeyCommit } = options;
  const probe: { current: HookApi | null } = { current: null };
  function Probe({ storageKey }: { storageKey: string }) {
    probe.current = usePersistedAgentSessionFilters(storageKey);
    const committedKey = useRef(storageKey);
    useLayoutEffect(() => {
      if (committedKey.current === storageKey) {
        return;
      }
      committedKey.current = storageKey;
      onKeyCommit?.(storageKey);
    }, [storageKey]);
    return createElement('View', null);
  }
  const created: { current?: TestRenderer.ReactTestRenderer } = {};
  act(() => {
    created.current = TestRenderer.create(
      createElement(Probe as ComponentType<{ storageKey: string }>, {
        storageKey: initialStorageKey,
      }),
      { isStrictMode }
    );
  });
  const renderer = created.current;
  if (renderer === undefined) {
    throw new Error('renderer was not created');
  }
  renderers.push(renderer);
  return {
    api: () => {
      const api = probe.current;
      if (api === null) {
        throw new Error('the filters hook did not mount');
      }
      return api;
    },
    switchStorageKey: nextStorageKey => {
      act(() => {
        renderer.update(
          createElement(Probe as ComponentType<{ storageKey: string }>, {
            storageKey: nextStorageKey,
          })
        );
      });
    },
    // Updating without act leaves passive effects scheduled, so a settlement
    // from onKeyCommit lands between the key-switch commit and its passive
    // cleanup.
    switchStorageKeyOutsideAct: nextStorageKey => {
      renderer.update(
        createElement(Probe as ComponentType<{ storageKey: string }>, {
          storageKey: nextStorageKey,
        })
      );
    },
  };
}

/** One turn: letting the event loop run hands the pending microtasks another tick. */
async function flushOnce(): Promise<void> {
  const tick = Promise.withResolvers<undefined>();
  setImmediate(() => {
    tick.resolve(undefined);
  });
  await act(async () => {
    await tick.promise;
  });
}

/** Lets the load, the save, and the state they write land. */
async function flush(rounds = 8): Promise<void> {
  if (rounds === 0) {
    return;
  }
  await flushOnce();
  await flush(rounds - 1);
}

/** Drains promise continuations without yielding a macrotask. */
async function flushMicrotasks(rounds = 50): Promise<void> {
  if (rounds === 0) {
    return;
  }
  await Promise.resolve();
  await flushMicrotasks(rounds - 1);
}

/** One write the hook started and has not finished: resolving it settles that save. */
const pendingWrites: (() => void)[] = [];

/** Settles the writes the edits scheduled, one per turn, until none are left. */
async function settleWrites(rounds: number): Promise<void> {
  if (rounds === 0) {
    return;
  }
  pendingWrites.shift()?.();
  await flush();
  await settleWrites(rounds - 1);
}

beforeEach(() => {
  store.read.mockReset();
  store.write.mockReset();
  toasts.error.mockReset();
  announced.error.mockReset();
  pendingWrites.length = 0;
  store.write.mockImplementation(async () => {
    const gate = Promise.withResolvers<undefined>();
    pendingWrites.push(() => {
      gate.resolve(undefined);
    });
    await gate.promise;
  });
});

afterEach(() => {
  for (const renderer of renderers.splice(0)) {
    renderer.unmount();
  }
});

describe('usePersistedAgentSessionFilters persistence', () => {
  it('does not write the defaults back when the read fails, and reports the read', async () => {
    store.read.mockRejectedValue(new Error('the keychain is locked'));
    const { api } = mount();

    await flush();

    expect(store.write).not.toHaveBeenCalled();
    expect(announced.error).toHaveBeenCalledExactlyOnceWith('common.couldNotLoad');
    // The page still works: the defaults are on screen.
    expect(api().hasLoaded).toBe(true);
    expect(api().platformFilter).toEqual([]);
  });

  it('reports a read failure once under StrictMode effect replay', async () => {
    store.read.mockRejectedValue(new Error('the keychain is locked'));
    const { api } = mount(STORAGE_KEY, { isStrictMode: true });

    await flush();

    expect(store.read).toHaveBeenCalledTimes(2);
    expect(announced.error).toHaveBeenCalledExactlyOnceWith('common.couldNotLoad');
    expect(api().hasLoaded).toBe(true);
  });

  it('does not write anything when Apply repeats the defaults a failed read left on screen', async () => {
    // Regression: Apply marked the filters edited whatever it sent, so tapping
    // it without changing a selection wrote the defaults over the record the
    // failed read could not load.
    store.read.mockRejectedValue(new Error('the keychain is locked'));
    const { api } = mount();
    await flush();
    expect(announced.error).toHaveBeenCalledExactlyOnceWith('common.couldNotLoad');

    act(() => {
      api().setFilters({ platformFilter: [], projectFilter: [] });
    });
    await flush();

    expect(store.write).not.toHaveBeenCalled();
  });

  it('retries a failed write when Apply repeats the filters on screen', async () => {
    // Regression: the no-op Apply returned before the write, so a save that
    // failed could never be retried without changing a filter first.
    store.read.mockResolvedValue(null);
    const { api } = mount();
    await flush();
    store.write.mockRejectedValueOnce(new Error('the keychain is locked'));

    act(() => {
      api().setFilters({ platformFilter: ['cli'], projectFilter: [] });
    });
    await flush();
    expect(announced.error).toHaveBeenCalledExactlyOnceWith('common.couldNotSaveSetting');
    expect(store.write).toHaveBeenCalledTimes(1);

    act(() => {
      api().setFilters({ platformFilter: ['cli'], projectFilter: [] });
    });
    await flush();

    expect(store.write).toHaveBeenCalledTimes(2);

    // Let the retry settle, so the shared save chain holds nothing for the next
    // case.
    while (pendingWrites.length > 0) {
      pendingWrites.shift()?.();
    }
    await flush();
  });

  it('writes two rapid edits in order, behind one shared save chain', async () => {
    store.read.mockResolvedValue(null);
    const { api } = mount();
    await flush();
    // Loading the defaults is not a reason to write them back.
    expect(store.write).not.toHaveBeenCalled();

    act(() => {
      api().setFilters({ platformFilter: ['cli'], projectFilter: [] });
    });
    await flush();
    act(() => {
      api().setFilters({
        platformFilter: ['cli'],
        projectFilter: ['https://github.com/kilo/cloud'],
      });
    });
    await flush();

    // A re-entrant save chain would deadlock here and never reach the store.
    expect(store.write).toHaveBeenCalledTimes(1);
    expect(store.write.mock.calls[0]?.[1]).toBe(
      JSON.stringify({ platformFilter: ['cli'], projectFilter: [] })
    );

    // Settle every write the edits scheduled; nothing is left waiting.
    await settleWrites(4);

    expect(pendingWrites).toEqual([]);
    expect(store.write).toHaveBeenCalledTimes(2);
    expect(store.write.mock.lastCall?.[1]).toBe(
      JSON.stringify({
        platformFilter: ['cli'],
        projectFilter: ['https://github.com/kilo/cloud'],
      })
    );

    // The settled state matches the store, so repeating it is a no-op rather
    // than a write triggered by an older completion.
    act(() => {
      api().setFilters({
        platformFilter: ['cli'],
        projectFilter: ['https://github.com/kilo/cloud'],
      });
    });
    await flush();
    expect(store.write).toHaveBeenCalledTimes(2);
  });

  it('writes the latest desired filters when an edit returns to the stored value', async () => {
    store.read.mockResolvedValue(null);
    const { api } = mount();
    await flush();
    expect(store.write).not.toHaveBeenCalled();

    act(() => {
      api().setFilters({ platformFilter: ['cli'], projectFilter: [] });
    });
    await flush();
    expect(store.write).toHaveBeenCalledTimes(1);

    // Return to the value the store already held while the first edit is still
    // in flight: the earlier write must not remain the last word.
    act(() => {
      api().setFilters({ platformFilter: [], projectFilter: [] });
    });
    await flush();

    await settleWrites(4);

    expect(pendingWrites).toEqual([]);
    expect(store.write).toHaveBeenCalledTimes(2);
    expect(store.write.mock.lastCall?.[1]).toBe(
      JSON.stringify({ platformFilter: [], projectFilter: [] })
    );
  });

  it('starts the next storage key from loading defaults without writing the previous key into it', async () => {
    const keyA = 'agent-session-filters-live';
    const keyB = 'agent-session-filters-history';
    const readB = Promise.withResolvers<string | null>();
    store.read.mockImplementation(key => {
      if (key === keyA) {
        return Promise.resolve(JSON.stringify({ platformFilter: ['cli'], projectFilter: [] }));
      }
      if (key === keyB) {
        return readB.promise;
      }
      throw new Error(`unexpected storage key ${key}`);
    });

    const { api, switchStorageKey } = mount(keyA);
    await flush();
    expect(api().platformFilter).toEqual(['cli']);

    act(() => {
      api().setFilters({
        platformFilter: ['cli'],
        projectFilter: ['https://github.com/kilo/cloud'],
      });
    });
    await flush();
    expect(store.write).toHaveBeenCalledTimes(1);
    expect(store.write.mock.calls[0]?.[0]).toBe(keyA);

    switchStorageKey(keyB);

    // Switching keys presents the new key as loading with defaults right away;
    // the old key's filters must not be written under the new key.
    expect(api().hasLoaded).toBe(false);
    expect(api().platformFilter).toEqual([]);
    expect(api().projectFilter).toEqual([]);
    expect(api().activeFilterCount).toBe(0);
    expect(store.write).toHaveBeenCalledTimes(1);
    expect(store.write.mock.calls.some(call => call[0] === keyB)).toBe(false);

    readB.resolve(JSON.stringify({ platformFilter: ['web'], projectFilter: [] }));
    await flush();

    expect(api().hasLoaded).toBe(true);
    expect(api().platformFilter).toEqual(['web']);
    expect(store.write).toHaveBeenCalledTimes(1);
    expect(store.write.mock.calls.some(call => call[0] === keyB)).toBe(false);

    // The previous key's write settles after the new key loaded: ignore it
    // instead of publishing its filters into the new key.
    pendingWrites.shift()?.();
    await flush();

    expect(api().platformFilter).toEqual(['web']);
    expect(api().projectFilter).toEqual([]);
    expect(store.write).toHaveBeenCalledTimes(1);

    // The new key's loaded filters still match its saved snapshot, so Apply
    // stays a no-op rather than writing in response to the stale completion.
    act(() => {
      api().setFilters({ platformFilter: ['web'], projectFilter: [] });
    });
    await flush();
    expect(store.write).toHaveBeenCalledTimes(1);
  });

  it('reloads an earlier storage key from loading defaults instead of showing its old state', async () => {
    const keyA = 'agent-session-filters-live';
    const keyB = 'agent-session-filters-history';
    let aReads = 0;
    const readA2 = Promise.withResolvers<string | null>();
    store.read.mockImplementation(key => {
      if (key === keyA) {
        aReads += 1;
        if (aReads === 1) {
          return Promise.resolve(JSON.stringify({ platformFilter: ['cli'], projectFilter: [] }));
        }
        return readA2.promise;
      }
      if (key === keyB) {
        return Promise.resolve(JSON.stringify({ platformFilter: ['web'], projectFilter: [] }));
      }
      throw new Error(`unexpected storage key ${key}`);
    });

    const { api, switchStorageKey } = mount(keyA);
    await flush();
    expect(api().platformFilter).toEqual(['cli']);

    switchStorageKey(keyB);
    await flush();
    expect(api().platformFilter).toEqual(['web']);

    switchStorageKey(keyA);
    expect(api().hasLoaded).toBe(false);
    expect(api().platformFilter).toEqual([]);
    expect(store.write).not.toHaveBeenCalled();

    readA2.resolve(JSON.stringify({ platformFilter: ['app'], projectFilter: [] }));
    await flush();

    expect(api().hasLoaded).toBe(true);
    expect(api().platformFilter).toEqual(['app']);
    expect(store.write).not.toHaveBeenCalled();
  });

  it('ignores a stale previous-key Apply callback while the new key saves', async () => {
    const keyA = 'agent-session-filters-live';
    const keyB = 'agent-session-filters-history';
    store.read.mockImplementation(key => {
      if (key === keyA) {
        return Promise.resolve(JSON.stringify({ platformFilter: ['cli'], projectFilter: [] }));
      }
      if (key === keyB) {
        return Promise.resolve(JSON.stringify({ platformFilter: ['web'], projectFilter: [] }));
      }
      throw new Error(`unexpected storage key ${key}`);
    });

    const { api, switchStorageKey } = mount(keyA);
    await flush();
    const staleApply = api().setFilters;

    switchStorageKey(keyB);
    await flush();
    act(() => {
      api().setFilters({ platformFilter: ['app'], projectFilter: [] });
    });
    await flush();
    expect(store.write).toHaveBeenCalledTimes(1);
    expect(store.write.mock.calls[0]?.[0]).toBe(keyB);

    // The old key's Apply callback can still run after the switch; it must not
    // invalidate the new key's in-flight save completion.
    act(() => {
      staleApply({ platformFilter: ['cli'], projectFilter: ['https://github.com/kilo/cloud'] });
    });
    await flush();
    pendingWrites.shift()?.();
    await flush();

    expect(api().platformFilter).toEqual(['app']);
    act(() => {
      api().setFilters({ platformFilter: ['app'], projectFilter: [] });
    });
    await flush();
    expect(store.write).toHaveBeenCalledTimes(1);
  });

  it('records a superseded successful write so Apply retries after the newer write fails', async () => {
    const stored = { platformFilter: ['cli'], projectFilter: [] };
    const edited = { platformFilter: ['web'], projectFilter: [] };
    const firstWrite = Promise.withResolvers<undefined>();
    const secondWrite = Promise.withResolvers<undefined>();
    const thirdWrite = Promise.withResolvers<undefined>();
    const writeGates = [firstWrite, secondWrite, thirdWrite];
    let writeIndex = 0;
    store.write.mockImplementation(async () => {
      const gate = writeGates[writeIndex];
      writeIndex += 1;
      if (gate === undefined) {
        throw new Error('unexpected write');
      }
      await gate.promise;
    });
    store.read.mockResolvedValue(JSON.stringify(stored));
    const { api } = mount();
    await flush();

    act(() => {
      api().setFilters(edited);
    });
    await flush();
    act(() => {
      api().setFilters(stored);
    });
    await flush();
    expect(writeIndex).toBe(1);

    firstWrite.resolve(undefined);
    await flush();
    expect(writeIndex).toBe(2);

    secondWrite.reject(new Error('the keychain is locked'));
    await flush();
    expect(announced.error).toHaveBeenCalledExactlyOnceWith('common.couldNotSaveSetting');

    act(() => {
      api().setFilters(stored);
    });
    await flush();
    expect(writeIndex).toBe(3);
    expect(store.write.mock.lastCall?.[1]).toBe(JSON.stringify(stored));

    thirdWrite.resolve(undefined);
    await flush();
  });

  it('ignores a stale Apply callback after returning to the same storage key', async () => {
    const keyA = 'agent-session-filters-live';
    const keyB = 'agent-session-filters-history';
    let aReads = 0;
    store.read.mockImplementation(key => {
      if (key === keyA) {
        aReads += 1;
        return Promise.resolve(
          JSON.stringify({ platformFilter: [aReads === 1 ? 'cli' : 'app'], projectFilter: [] })
        );
      }
      if (key === keyB) {
        return Promise.resolve(JSON.stringify({ platformFilter: ['web'], projectFilter: [] }));
      }
      throw new Error(`unexpected storage key ${key}`);
    });

    const { api, switchStorageKey } = mount(keyA);
    await flush();
    expect(api().platformFilter).toEqual(['cli']);
    const staleClearFilters = api().clearFilters;

    switchStorageKey(keyB);
    await flush();
    expect(api().platformFilter).toEqual(['web']);

    switchStorageKey(keyA);
    await flush();
    expect(api().platformFilter).toEqual(['app']);

    act(() => {
      staleClearFilters();
    });
    await flush();

    expect(api().platformFilter).toEqual(['app']);
    expect(api().projectFilter).toEqual([]);
    expect(store.write).not.toHaveBeenCalled();
  });

  it('keeps an edit applied while the read is pending and saves it', async () => {
    const read = Promise.withResolvers<string | null>();
    store.read.mockReturnValue(read.promise);
    const { api } = mount();
    const selection = { platformFilter: ['cli'], projectFilter: [] };

    act(() => {
      api().setFilters(selection);
    });
    await flush();
    expect(store.write).not.toHaveBeenCalled();
    expect(api().platformFilter).toEqual(['cli']);

    read.resolve(JSON.stringify({ platformFilter: ['web'], projectFilter: [] }));
    await flush();

    expect(api().hasLoaded).toBe(true);
    expect(api().platformFilter).toEqual(['cli']);
    expect(store.write).toHaveBeenCalledTimes(1);
    expect(store.write.mock.calls[0]?.[1]).toBe(JSON.stringify(selection));
    pendingWrites.shift()?.();
    await flush();
  });

  it('keeps an edit applied while a failing read is pending and saves it', async () => {
    const read = Promise.withResolvers<string | null>();
    store.read.mockReturnValue(read.promise);
    const { api } = mount();
    const selection = { platformFilter: ['cli'], projectFilter: [] };

    act(() => {
      api().setFilters(selection);
    });
    await flush();
    expect(store.write).not.toHaveBeenCalled();

    read.reject(new Error('the keychain is locked'));
    await flush();

    expect(api().hasLoaded).toBe(true);
    expect(api().platformFilter).toEqual(['cli']);
    expect(announced.error).toHaveBeenCalledExactlyOnceWith('common.couldNotLoad');
    expect(store.write).toHaveBeenCalledTimes(1);
    expect(store.write.mock.calls[0]?.[1]).toBe(JSON.stringify(selection));
    pendingWrites.shift()?.();
    await flush();
  });

  it('does not treat Apply of the defaults shown while loading as an edit', async () => {
    const read = Promise.withResolvers<string | null>();
    store.read.mockReturnValue(read.promise);
    const { api } = mount();

    act(() => {
      api().setFilters({ platformFilter: [], projectFilter: [] });
    });
    await flush();
    read.resolve(JSON.stringify({ platformFilter: ['web'], projectFilter: [] }));
    await flush();

    expect(api().platformFilter).toEqual(['web']);
    expect(store.write).not.toHaveBeenCalled();
  });

  it('does not announce a read failure from a replaced storage key', async () => {
    const keyA = 'agent-session-filters-live';
    const keyB = 'agent-session-filters-history';
    const readA = Promise.withResolvers<string | null>();
    const readB = Promise.withResolvers<string | null>();
    store.read.mockImplementation(key => {
      if (key === keyA) {
        return readA.promise;
      }
      if (key === keyB) {
        return readB.promise;
      }
      throw new Error(`unexpected storage key ${key}`);
    });

    const { api, switchStorageKey } = mount(keyA);
    await flush();
    switchStorageKey(keyB);

    readA.reject(new Error('the keychain is locked'));
    await flush();
    expect(announced.error).not.toHaveBeenCalled();

    readB.resolve(null);
    await flush();
    expect(api().hasLoaded).toBe(true);
    expect(store.write).not.toHaveBeenCalled();
  });

  it('does not announce a failed write from a replaced storage key', async () => {
    const keyA = 'agent-session-filters-live';
    const keyB = 'agent-session-filters-history';
    const write = Promise.withResolvers<undefined>();
    store.read.mockImplementation(key => {
      if (key === keyA) {
        return Promise.resolve(JSON.stringify({ platformFilter: ['cli'], projectFilter: [] }));
      }
      if (key === keyB) {
        return Promise.resolve(JSON.stringify({ platformFilter: ['web'], projectFilter: [] }));
      }
      throw new Error(`unexpected storage key ${key}`);
    });
    store.write.mockImplementation(async () => {
      await write.promise;
    });

    const { api, switchStorageKey } = mount(keyA);
    await flush();
    act(() => {
      api().setFilters({ platformFilter: ['app'], projectFilter: [] });
    });
    await flush();
    expect(store.write).toHaveBeenCalledTimes(1);

    switchStorageKey(keyB);
    await flush();
    write.reject(new Error('the keychain is locked'));
    await flush();

    expect(announced.error).not.toHaveBeenCalled();
    expect(api().platformFilter).toEqual(['web']);
  });

  it('ignores a previous-key read failure that settles between the key-switch commit and passive effects', async () => {
    const keyA = 'agent-session-filters-live';
    const keyB = 'agent-session-filters-history';
    const readA = Promise.withResolvers<string | null>();
    const readB = Promise.withResolvers<string | null>();
    store.read.mockImplementation(key => {
      if (key === keyA) {
        return readA.promise;
      }
      if (key === keyB) {
        return readB.promise;
      }
      throw new Error(`unexpected storage key ${key}`);
    });

    const commit = Promise.withResolvers<undefined>();
    const { api, switchStorageKeyOutsideAct } = mount(keyA, {
      onKeyCommit: () => {
        readA.reject(new Error('the keychain is locked'));
        commit.resolve(undefined);
      },
    });
    await flush();

    switchStorageKeyOutsideAct(keyB);
    await commit.promise;
    await flushMicrotasks();

    expect(announced.error).not.toHaveBeenCalled();

    readB.resolve(null);
    await flush();
    expect(announced.error).not.toHaveBeenCalled();
    expect(api().hasLoaded).toBe(true);
  });

  it('ignores a previous-key write failure that settles between the key-switch commit and passive effects', async () => {
    const keyA = 'agent-session-filters-live';
    const keyB = 'agent-session-filters-history';
    const writeA = Promise.withResolvers<undefined>();
    const readB = Promise.withResolvers<string | null>();
    store.read.mockImplementation(key => {
      if (key === keyA) {
        return Promise.resolve(JSON.stringify({ platformFilter: ['cli'], projectFilter: [] }));
      }
      if (key === keyB) {
        return readB.promise;
      }
      throw new Error(`unexpected storage key ${key}`);
    });
    store.write.mockImplementation(async () => {
      await writeA.promise;
    });

    const commit = Promise.withResolvers<undefined>();
    const { api, switchStorageKeyOutsideAct } = mount(keyA, {
      onKeyCommit: () => {
        writeA.reject(new Error('the keychain is locked'));
        commit.resolve(undefined);
      },
    });
    await flush();
    act(() => {
      api().setFilters({ platformFilter: ['app'], projectFilter: [] });
    });
    await flush();
    expect(store.write).toHaveBeenCalledTimes(1);

    switchStorageKeyOutsideAct(keyB);
    await commit.promise;
    await flushMicrotasks();

    expect(announced.error).not.toHaveBeenCalled();

    readB.resolve(null);
    await flush();
    expect(api().platformFilter).toEqual([]);
  });
});
