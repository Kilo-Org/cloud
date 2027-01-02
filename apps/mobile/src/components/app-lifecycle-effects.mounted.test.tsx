import { createElement, Fragment } from 'react';
import { act, TestRenderer } from '@/test/renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { AppLifecycleEffects } from '@/components/app-lifecycle-effects';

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

const maintenance = vi.hoisted(() => ({
  scheduled: vi.fn<(run: () => void) => void>(),
  reap: vi.fn<() => void>(),
  flush: vi.fn<() => void>(),
}));

vi.mock('react-native', () => ({
  AppState: { addEventListener: appState.addEventListener },
}));
vi.mock('@/lib/query/schedule-cache-maintenance', () => ({
  scheduleCacheMaintenance: (run: () => void) => {
    maintenance.scheduled(run);
    run();
  },
}));
vi.mock('@/lib/temp-file-registry', () => ({
  reapTempFiles: () => {
    maintenance.reap();
  },
  flushTempFileRegistry: () => {
    maintenance.flush();
  },
}));
vi.mock('@/lib/last-route', () => ({
  flushLastRouteMirror: () => {
    maintenance.flush();
  },
}));

const renders = { parent: 0, probe: 0 };

function Probe() {
  renders.probe += 1;
  return null;
}

function Parent() {
  renders.parent += 1;
  return createElement(Fragment, null, createElement(AppLifecycleEffects), createElement(Probe));
}

let renderer: TestRenderer.ReactTestRenderer | undefined = undefined;

beforeEach(() => {
  renders.parent = 0;
  renders.probe = 0;
  maintenance.scheduled.mockClear();
  maintenance.reap.mockClear();
  maintenance.flush.mockClear();
});

afterEach(() => {
  if (renderer !== undefined) {
    act(() => {
      renderer?.unmount();
    });
    renderer = undefined;
  }
  appState.listeners.clear();
});

describe('AppLifecycleEffects mounted', () => {
  it('reaps at cold start and on foreground returns without re-rendering the root tree', () => {
    act(() => {
      renderer = TestRenderer.create(createElement(Parent));
    });
    expect(maintenance.reap).toHaveBeenCalledTimes(1);
    expect(renders).toEqual({ parent: 1, probe: 1 });

    act(() => {
      appState.emit('background');
    });
    expect(maintenance.flush).toHaveBeenCalledTimes(2);
    expect(maintenance.reap).toHaveBeenCalledTimes(1);
    expect(renders).toEqual({ parent: 1, probe: 1 });

    act(() => {
      appState.emit('active');
    });
    expect(maintenance.reap).toHaveBeenCalledTimes(2);
    expect(maintenance.flush).toHaveBeenCalledTimes(2);
    expect(renders).toEqual({ parent: 1, probe: 1 });
  });

  it('removes the lifecycle listener when the effects unmount', () => {
    act(() => {
      renderer = TestRenderer.create(createElement(AppLifecycleEffects));
    });
    expect(appState.listeners.size).toBe(1);
    act(() => {
      renderer?.unmount();
      renderer = undefined;
    });
    expect(appState.listeners.size).toBe(0);
  });
});
