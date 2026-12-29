import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { createRequire } from 'node:module';
import React, { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type * as JotaiVanilla from 'jotai/vanilla';

const mockDbState = {
  constructions: 0,
  scans: 0,
  deleted: [] as string[],
  failItemRead: false,
};

jest.mock('jotai-minidb', () => {
  const { atom } = jest.requireActual('jotai/vanilla') as typeof JotaiVanilla;
  class MiniDb {
    items: unknown;
    item: (key: string) => unknown;
    set: unknown;
    delete: unknown;
    clear: unknown;

    constructor() {
      mockDbState.constructions += 1;
      const valuesAtom = atom<Record<string, unknown>>({});
      this.items = atom(get => {
        mockDbState.scans += 1;
        return get(valuesAtom);
      });
      this.item = (key: string) =>
        atom(get => {
          if (mockDbState.failItemRead) throw new Error('operation failed');
          return get(valuesAtom)[key];
        });
      this.set = atom(null, (get, set, key: string, value: unknown) => {
        set(valuesAtom, { ...get(valuesAtom), [key]: value });
      });
      this.delete = atom(null, (get, set, key: string) => {
        mockDbState.deleted.push(key);
        const next = { ...get(valuesAtom) };
        delete next[key];
        set(valuesAtom, next);
      });
      this.clear = atom(null, () => {});
    }
  }
  return { MiniDb };
});

type LinkedomModule = {
  parseHTML: (html: string) => { window: Record<string, unknown>; document: Document };
};

function createMemoryStorage() {
  const entries = new Map<string, string>();
  return {
    entries,
    getItem(key: string) {
      return entries.has(key) ? entries.get(key)! : null;
    },
    setItem(key: string, value: string) {
      entries.set(key, value);
    },
    removeItem(key: string) {
      entries.delete(key);
    },
  };
}

function installDom() {
  const requireFromHere = createRequire(__filename);
  const requireFromNext = createRequire(requireFromHere.resolve('next/package.json'));
  const { window, document } = (requireFromNext('linkedom') as LinkedomModule).parseHTML(
    '<!doctype html><html><body><div id="root"></div></body></html>'
  );
  const localStorage = createMemoryStorage();
  Object.defineProperty(window, 'localStorage', { configurable: true, value: localStorage });
  const globals = globalThis as typeof globalThis & Record<string, unknown>;
  const previous = new Map<string, unknown>();
  for (const name of [
    'React',
    'window',
    'document',
    'HTMLElement',
    'HTMLAnchorElement',
    'Element',
    'Node',
    'Event',
    'IS_REACT_ACT_ENVIRONMENT',
  ]) {
    previous.set(name, globals[name]);
  }
  Object.assign(globals, {
    React,
    window,
    document,
    HTMLElement: (window as { HTMLElement: typeof HTMLElement }).HTMLElement,
    HTMLAnchorElement: (window as { HTMLAnchorElement: typeof HTMLAnchorElement })
      .HTMLAnchorElement,
    Element: (window as { Element: typeof Element }).Element,
    Node: (window as { Node: typeof Node }).Node,
    Event: (window as { Event: typeof Event }).Event,
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  const container = document.getElementById('root');
  if (!container) throw new Error('linkedom root missing');
  return {
    container: container as HTMLElement,
    localStorage,
    cleanup: () => previous.forEach((value, key) => (globals[key] = value)),
  };
}

async function flushAsyncWork() {
  await act(async () => {
    for (let index = 0; index < 8; index += 1) await Promise.resolve();
  });
}

describe('WorktreeReviewDraftPurge', () => {
  let cleanup: (() => void) | undefined;
  let roots: Root[] = [];
  const originalDateNow = Date.now;

  beforeEach(() => {
    mockDbState.constructions = 0;
    mockDbState.scans = 0;
    mockDbState.deleted = [];
    mockDbState.failItemRead = false;
  });

  afterEach(() => {
    for (const root of roots) {
      act(() => root.unmount());
    }
    roots = [];
    cleanup?.();
    cleanup = undefined;
    Date.now = originalDateNow;
  });

  it('shares one persistence instance between shell and review and bounds it to a 24-hour TTL', async () => {
    const dom = installDom();
    cleanup = dom.cleanup;
    const { WorktreeReviewDraftPurge } = await import('./WorktreeReviewDraftPurge');
    const persistenceModule = await import('./cloud-agent-next/worktree-review-persistence');

    const root = createRoot(dom.container);
    roots.push(root);
    act(() => {
      root.render(createElement(WorktreeReviewDraftPurge));
    });
    await flushAsyncWork();
    expect(mockDbState.constructions).toBe(1);
    expect(dom.localStorage.entries.size).toBe(1);

    const first = persistenceModule.getWorktreeReviewPersistence();
    const second = persistenceModule.getWorktreeReviewPersistence();
    expect(first).toBe(second);
    expect(mockDbState.constructions).toBe(1);
    expect(await first.load('unrelated-scope')).toBeNull();
    const scansAfterFirstLoad = mockDbState.scans;

    for (let load = 0; load < 3; load += 1) {
      const unmountCurrent = roots.pop();
      if (unmountCurrent) act(() => unmountCurrent.unmount());
      const nextRoot = createRoot(dom.container);
      roots.push(nextRoot);
      act(() => {
        nextRoot.render(createElement(WorktreeReviewDraftPurge));
      });
      await flushAsyncWork();
    }
    expect(mockDbState.constructions).toBe(1);
    expect(mockDbState.scans).toBe(scansAfterFirstLoad);

    const baseNow = originalDateNow();
    const markerKey = 'kilocode-worktree-review-draft-maintenance';
    dom.localStorage.setItem(markerKey, JSON.stringify({ version: 1, nextDueAt: baseNow + 1 }));
    Date.now = () => baseNow + 2;
    const dueRoot = createRoot(dom.container);
    roots.push(dueRoot);
    act(() => {
      dueRoot.render(createElement(WorktreeReviewDraftPurge));
    });
    await flushAsyncWork();
    expect(mockDbState.constructions).toBe(1);
    expect(JSON.parse(dom.localStorage.getItem(markerKey)!).nextDueAt).toBeGreaterThan(baseNow + 2);

    Date.now = () => baseNow + 24 * 60 * 60 * 1000 + 1;
    const expired = persistenceModule.getWorktreeReviewPersistence();
    expect(expired).not.toBe(first);
    expect(mockDbState.constructions).toBe(2);
    await flushAsyncWork();
    Date.now = originalDateNow;

    mockDbState.failItemRead = true;
    expect(await expired.load('unrelated-scope')).toBeNull();
    mockDbState.failItemRead = false;
    expect(dom.localStorage.entries.size).toBe(0);
    const recovered = persistenceModule.getWorktreeReviewPersistence();
    expect(recovered).not.toBe(expired);
    expect(mockDbState.constructions).toBe(3);
  });
});
