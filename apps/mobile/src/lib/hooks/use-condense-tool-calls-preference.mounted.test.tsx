import { createElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { act, TestRenderer } from '@/test/renderer';
import { isPendingClearStorageKey, pendingClearStorageValue } from '@/test/pending-clear-storage';

import { type useCondenseToolCallsPreference } from './use-condense-tool-calls-preference';

const { getItemAsync, setItemAsync, deleteItemAsync } = vi.hoisted(() => ({
  getItemAsync: vi.fn(),
  setItemAsync: vi.fn(),
  deleteItemAsync: vi.fn(),
}));
vi.mock('expo-secure-store', () => ({ getItemAsync, setItemAsync, deleteItemAsync }));

vi.mock('@sentry/react-native', () => ({ captureException: vi.fn() }));

const { toastError } = vi.hoisted(() => ({ toastError: vi.fn() }));
vi.mock('@/lib/a11y/announcing-toast', () => ({ announcingToast: { error: toastError } }));

const KEY = 'condense-tool-calls';

function mockStoredValue(value: string | null): void {
  getItemAsync.mockImplementation(
    // eslint-disable-next-line typescript-eslint/promise-function-async -- the test double resolves immediately
    (key: string) =>
      Promise.resolve(isPendingClearStorageKey(key) ? pendingClearStorageValue(key, [KEY]) : value)
  );
}

type PreferenceHook = typeof useCondenseToolCallsPreference;

const renderers: TestRenderer.ReactTestRenderer[] = [];

/**
 * Importing the module constructs the store, and construction starts its disk
 * read. The probe prints the value and the load flag, so a case can wait for
 * the read to land.
 */
function Probe({ usePreference }: { usePreference: PreferenceHook }) {
  const { condenseToolCalls, hasLoaded } = usePreference();
  return createElement('ProbeText', null, `${String(condenseToolCalls)}:${String(hasLoaded)}`);
}

async function renderProbe(usePreference: PreferenceHook): Promise<TestRenderer.ReactTestRenderer> {
  const rendererRef: { current: TestRenderer.ReactTestRenderer | undefined } = {
    current: undefined,
  };
  await act(async () => {
    await Promise.resolve();
    rendererRef.current = TestRenderer.create(createElement(Probe, { usePreference }));
  });
  const renderer = rendererRef.current;
  if (!renderer) {
    throw new Error('renderer was not created');
  }
  renderers.push(renderer);
  return renderer;
}

/** The probe's `value:hasLoaded` text, for example `'false:true'`. */
function probeText(renderer: TestRenderer.ReactTestRenderer): string {
  const json = renderer.toJSON();
  if (!json || Array.isArray(json)) {
    throw new Error('probe rendered no text');
  }
  return json.children.filter((child): child is string => typeof child === 'string').join('');
}

describe('parseCondenseToolCalls', () => {
  it('defaults to on for a missing value (fresh install and unreadable read)', async () => {
    const { parseCondenseToolCalls } = await import('./use-condense-tool-calls-preference');
    expect(parseCondenseToolCalls(null)).toBe(true);
  });

  it("reads 'true' as on", async () => {
    const { parseCondenseToolCalls } = await import('./use-condense-tool-calls-preference');
    expect(parseCondenseToolCalls('true')).toBe(true);
  });

  it("reads 'false' as off", async () => {
    const { parseCondenseToolCalls } = await import('./use-condense-tool-calls-preference');
    expect(parseCondenseToolCalls('false')).toBe(false);
  });

  it('treats any other stored string as off', async () => {
    const { parseCondenseToolCalls } = await import('./use-condense-tool-calls-preference');
    expect(parseCondenseToolCalls('')).toBe(false);
    expect(parseCondenseToolCalls('nonsense')).toBe(false);
  });
});

describe('condense-tool-calls store', () => {
  beforeEach(() => {
    vi.resetModules();
    getItemAsync.mockReset();
    setItemAsync.mockReset();
    deleteItemAsync.mockReset();
    toastError.mockReset();
  });

  afterEach(() => {
    act(() => {
      for (const renderer of renderers.splice(0)) {
        renderer.unmount();
      }
    });
  });

  it('defaults to on when SecureStore returns null (the shipped default)', async () => {
    // eslint-disable-next-line typescript-eslint/promise-function-async -- conflicting require-await rule
    getItemAsync.mockImplementation((key: string) =>
      Promise.resolve(pendingClearStorageValue(key, [KEY]))
    );
    const { getCondenseToolCalls, useCondenseToolCallsPreference } =
      await import('./use-condense-tool-calls-preference');
    const renderer = await renderProbe(useCondenseToolCallsPreference);

    await vi.waitFor(() => {
      expect(probeText(renderer)).toBe('true:true');
    });
    expect(getCondenseToolCalls()).toBe(true);
  });

  it("reads the stored string 'true' as on", async () => {
    mockStoredValue('true');
    const { getCondenseToolCalls, useCondenseToolCallsPreference } =
      await import('./use-condense-tool-calls-preference');
    const renderer = await renderProbe(useCondenseToolCallsPreference);

    await vi.waitFor(() => {
      expect(probeText(renderer)).toBe('true:true');
    });
    expect(getCondenseToolCalls()).toBe(true);
  });

  it("reads the stored string 'false' as off", async () => {
    mockStoredValue('false');
    const { getCondenseToolCalls, useCondenseToolCallsPreference } =
      await import('./use-condense-tool-calls-preference');
    const renderer = await renderProbe(useCondenseToolCallsPreference);

    await vi.waitFor(() => {
      expect(probeText(renderer)).toBe('false:true');
    });
    expect(getCondenseToolCalls()).toBe(false);
  });

  it('setCondenseToolCalls persists true and false under condense-tool-calls', async () => {
    // eslint-disable-next-line typescript-eslint/promise-function-async -- conflicting require-await rule
    getItemAsync.mockImplementation((key: string) =>
      Promise.resolve(pendingClearStorageValue(key, [KEY]))
    );
    const { setCondenseToolCalls } = await import('./use-condense-tool-calls-preference');

    setCondenseToolCalls(true);
    await vi.waitFor(() => {
      expect(setItemAsync).toHaveBeenCalledWith(KEY, 'true');
    });

    setCondenseToolCalls(false);
    await vi.waitFor(() => {
      expect(setItemAsync).toHaveBeenCalledWith(KEY, 'false');
    });
  });

  it('clearCondenseToolCallsPreference deletes the key', async () => {
    // eslint-disable-next-line typescript-eslint/promise-function-async -- conflicting require-await rule
    getItemAsync.mockImplementation((key: string) =>
      Promise.resolve(pendingClearStorageValue(key, [KEY]))
    );
    const { clearCondenseToolCallsPreference } =
      await import('./use-condense-tool-calls-preference');

    clearCondenseToolCallsPreference();
    await vi.waitFor(() => {
      expect(deleteItemAsync).toHaveBeenCalledWith(KEY);
    });
  });

  it('clearCondenseToolCallsPreference resets the value to the default and deletes the key', async () => {
    // Seed off, the opposite of the shipped default: the loaded value proves
    // the read ran, and only a clear that assigns the default can turn it on.
    mockStoredValue('false');
    const {
      clearCondenseToolCallsPreference,
      getCondenseToolCalls,
      useCondenseToolCallsPreference,
    } = await import('./use-condense-tool-calls-preference');
    const renderer = await renderProbe(useCondenseToolCallsPreference);

    await vi.waitFor(() => {
      expect(probeText(renderer)).toBe('false:true');
    });
    expect(getCondenseToolCalls()).toBe(false);

    await act(() => {
      clearCondenseToolCallsPreference();
    });

    await vi.waitFor(() => {
      expect(deleteItemAsync).toHaveBeenCalledWith(KEY);
    });
    // The stored choice is gone, so the shipped default shows again: a clear
    // that deletes the key but forgets to reset the value stays off.
    expect(probeText(renderer)).toBe('true:true');
    expect(getCondenseToolCalls()).toBe(true);
  });

  it('toasts common.couldNotSaveSetting and keeps the loaded off value when the write fails', async () => {
    // Seed off so the loaded value differs from both the shipped default and
    // the rejected choice: only a choice dropped on failure keeps it off.
    mockStoredValue('false');
    setItemAsync.mockRejectedValue(new Error('disk full'));
    const { getCondenseToolCalls, setCondenseToolCalls, useCondenseToolCallsPreference } =
      await import('./use-condense-tool-calls-preference');
    const renderer = await renderProbe(useCondenseToolCallsPreference);

    await vi.waitFor(() => {
      expect(probeText(renderer)).toBe('false:true');
    });
    expect(getCondenseToolCalls()).toBe(false);

    await act(() => {
      setCondenseToolCalls(true);
    });

    await vi.waitFor(() => {
      expect(toastError).toHaveBeenCalledWith('Could not save setting');
    });
    // The failed choice was dropped, so the loaded off value stands: a choice
    // applied despite the failed write would read on.
    expect(probeText(renderer)).toBe('false:true');
    expect(getCondenseToolCalls()).toBe(false);
  });
});
