import { createElement, useState } from 'react';
import { act, TestRenderer } from '@/test/renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  _hydrateLastRouteForTests,
  _resetLastRouteForTests,
  _setLastRouteForTests,
  _setSecureStoreForTests,
  clearLastRoute,
  consumeLastRouteForRepair,
  flushLastRouteMirror,
  getLastRoute,
  getLastRouteSnapshot,
  type LastRouteRecord,
} from './last-route';
import { useRecordLastRoute } from './hooks/use-record-last-route';

const routerState = vi.hoisted(() => ({
  pathname: '/agent-chat/ses_gone',
  segments: ['(app)', 'agent-chat', 'ses_gone'] as readonly string[],
  globalHref: '/agent-chat/ses_gone',
}));

vi.mock('expo-router', () => ({
  usePathname: () => routerState.pathname,
  useSegments: () => routerState.segments,
  useUnstableGlobalHref: () => routerState.globalHref,
}));

const KEY = 'last-route';
const store = new Map<string, string>();

function mirroredRecord(): LastRouteRecord {
  return JSON.parse(store.get(KEY) ?? '{}') as LastRouteRecord;
}
const secureStoreMock = {
  setItemAsync: vi.fn(async (key: string, value: string) => {
    store.set(key, value);
    await Promise.resolve();
  }),
  getItemAsync: vi.fn(async (key: string) => {
    await Promise.resolve();
    return store.get(key) ?? null;
  }),
  deleteItemAsync: vi.fn(async (key: string) => {
    store.delete(key);
    await Promise.resolve();
  }),
};

const probeRerender = vi.hoisted(() => ({ trigger: null as null | (() => void) }));

function Probe({ userId }: { userId: string | undefined }): null {
  const [, force] = useState(0);
  probeRerender.trigger = () => {
    force(value => value + 1);
  };
  useRecordLastRoute({ userId });
  return null;
}

function rerenderProbe(): void {
  probeRerender.trigger?.();
}

// The layout's repair consumes (and latches) before recording opens; the probe
// models that ordering.
async function mountProbe(userId: string | undefined): Promise<void> {
  consumeLastRouteForRepair(userId ?? null);
  await act(async () => {
    TestRenderer.create(createElement(Probe, { userId }));
    await Promise.resolve();
  });
}

beforeEach(() => {
  store.clear();
  secureStoreMock.setItemAsync.mockClear();
  secureStoreMock.getItemAsync.mockClear();
  secureStoreMock.deleteItemAsync.mockClear();
  routerState.pathname = '/agent-chat/ses_gone';
  routerState.segments = ['(app)', 'agent-chat', 'ses_gone'];
  routerState.globalHref = '/agent-chat/ses_gone';
  _resetLastRouteForTests();
  _setSecureStoreForTests(secureStoreMock);
});

afterEach(() => {
  _resetLastRouteForTests();
  vi.useRealTimers();
  _setSecureStoreForTests(null);
});

describe('useRecordLastRoute (mounted)', () => {
  it('records the focused in-app route for the account', async () => {
    await mountProbe('u1');

    expect(getLastRouteSnapshot()?.href).toBe('/(app)/agent-chat/ses_gone');
    expect(getLastRoute('u1')).toBe('/(app)/agent-chat/ses_gone');
  });

  it('records nothing while the account is unknown', async () => {
    await mountProbe(undefined);

    expect(getLastRouteSnapshot()).toBeNull();
  });

  it('does not record gate routes', async () => {
    routerState.pathname = '/consent';
    routerState.segments = ['(app)', 'consent'];
    await mountProbe('u1');

    expect(getLastRouteSnapshot()).toBeNull();
  });

  it('a navigation commit replaces the record with the new path', async () => {
    await mountProbe('u1');
    expect(getLastRouteSnapshot()?.href).toBe('/(app)/agent-chat/ses_gone');

    routerState.pathname = '/profiles/p1/variables';
    routerState.segments = [
      '(app)',
      '(tabs)',
      '(3_profile)',
      'profiles',
      '[profileId]',
      'variables',
    ];
    routerState.globalHref = '/profiles/p1/variables?organizationId=o1&initial=false';
    rerenderProbe();
    await act(async () => {
      await Promise.resolve();
    });

    // The concrete values come from the router's global href: the segment
    // list still carries the `[profileId]` pattern, and the launch flag is not
    // screen state.
    expect(getLastRouteSnapshot()?.href).toBe('/profiles/p1/variables?organizationId=o1');
  });

  it('records nothing for a route that never resolved past its pattern', async () => {
    routerState.pathname = '/profiles/[profileId]/variables';
    routerState.segments = [
      '(app)',
      '(tabs)',
      '(3_profile)',
      'profiles',
      '[profileId]',
      'variables',
    ];
    routerState.globalHref = '/profiles/[profileId]/variables?initial=false';
    await mountProbe('u1');

    expect(getLastRouteSnapshot()).toBeNull();
  });

  it('the record reaches the SecureStore mirror', async () => {
    await mountProbe('u1');
    flushLastRouteMirror();
    await act(async () => {
      await new Promise<undefined>(resolve => {
        setTimeout(resolve, 0);
      });
    });

    // Simulate a restart: clear the in-memory record and rehydrate from the
    // durable mirror, rather than re-reading the state written during mount.
    expect(mirroredRecord().href).toBe('/(app)/agent-chat/ses_gone');
    _setLastRouteForTests(null);
    expect(getLastRouteSnapshot()).toBeNull();
    // The in-memory reset must not touch the durable mirror.
    expect(mirroredRecord().href).toBe('/(app)/agent-chat/ses_gone');
    await _hydrateLastRouteForTests();

    expect(getLastRoute('u1')).toBe('/(app)/agent-chat/ses_gone');
  });

  it('coalesces a navigation burst into a single mirror write', async () => {
    vi.useFakeTimers();
    await mountProbe('u1');

    routerState.pathname = '/profiles/p1/variables';
    routerState.segments = [
      '(app)',
      '(tabs)',
      '(3_profile)',
      'profiles',
      '[profileId]',
      'variables',
    ];
    routerState.globalHref = '/profiles/p1/variables';
    rerenderProbe();
    await act(async () => {
      await Promise.resolve();
    });

    routerState.pathname = '/profiles/p2/variables';
    routerState.globalHref = '/profiles/p2/variables';
    rerenderProbe();
    await act(async () => {
      await Promise.resolve();
    });

    expect(secureStoreMock.setItemAsync).not.toHaveBeenCalled();
    flushLastRouteMirror();
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(secureStoreMock.setItemAsync).toHaveBeenCalledTimes(1);
    expect(mirroredRecord().href).toBe('/profiles/p2/variables');
    expect(getLastRouteSnapshot()?.href).toBe('/profiles/p2/variables');

    // The cancelled trailing window must not duplicate the write.
    await vi.advanceTimersByTimeAsync(1000);
    expect(secureStoreMock.setItemAsync).toHaveBeenCalledTimes(1);
  });
});

describe('useRecordLastRoute with an explicit clear (mounted)', () => {
  it('a clear between commits keeps the record dropped until the next commit', async () => {
    await mountProbe('u1');
    expect(getLastRouteSnapshot()?.href).toBe('/(app)/agent-chat/ses_gone');

    clearLastRoute();
    expect(getLastRouteSnapshot()).toBeNull();

    routerState.pathname = '/';
    routerState.segments = ['(app)', '(tabs)', '(0_home)'];
    routerState.globalHref = '/';
    rerenderProbe();
    await act(async () => {
      await Promise.resolve();
    });
    expect(getLastRouteSnapshot()?.href).toBe('/(app)/(tabs)/(0_home)');
  });

  it('records the same route again after a clear when the layout commits again', async () => {
    await mountProbe('u1');
    expect(getLastRouteSnapshot()?.href).toBe('/(app)/agent-chat/ses_gone');

    clearLastRoute();
    expect(getLastRouteSnapshot()).toBeNull();

    // A fresh commit on the same route (the router hands out a new segment
    // array) must record the route again after the clear.
    routerState.segments = [...routerState.segments];
    rerenderProbe();
    await act(async () => {
      await Promise.resolve();
    });

    expect(getLastRouteSnapshot()?.href).toBe('/(app)/agent-chat/ses_gone');
    expect(getLastRoute('u1')).toBe('/(app)/agent-chat/ses_gone');
  });
});
