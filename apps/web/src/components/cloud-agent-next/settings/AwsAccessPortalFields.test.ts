import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';
import { createRequire } from 'node:module';
import React, { act, createElement, type Dispatch, type SetStateAction } from 'react';
import type { createRoot as createReactRoot, Root } from 'react-dom/client';
import type {
  AwsAccessPortal,
  getAwsAccessPortalStorageKey as getAwsAccessPortalStorageKeyFunction,
  useAwsAccessPortal as useAwsAccessPortalHook,
} from './AwsAccessPortalFields';

type LinkedomParseHtml = (html: string) => { window: typeof globalThis; document: Document };

const requireFromHere = createRequire(__filename);
const { parseHTML } = requireFromHere('linkedom') as { parseHTML: LinkedomParseHtml };
const { window: domWindow, document: domDocument } = parseHTML(
  '<!doctype html><html><body><div id="root"></div></body></html>'
);
domDocument.oninput = null;

class StorageEventStub extends domWindow.Event {
  key: string | null;

  constructor(type: string, init?: { key?: string }) {
    super(type);
    this.key = init?.key ?? null;
  }
}

const storage = new Map<string, string>();
const localStorageStub = {
  getItem: (key: string): string | null => storage.get(key) ?? null,
  setItem: (key: string, value: string): void => {
    storage.set(key, String(value));
  },
  removeItem: (key: string): void => {
    storage.delete(key);
  },
  clear: (): void => {
    storage.clear();
  },
};

Object.assign(domWindow, { localStorage: localStorageStub });
Object.assign(globalThis, {
  React,
  window: domWindow,
  document: domDocument,
  HTMLElement: domWindow.HTMLElement,
  Element: domWindow.Element,
  Node: domWindow.Node,
  Event: domWindow.Event,
  StorageEvent: StorageEventStub,
  localStorage: localStorageStub,
  IS_REACT_ACT_ENVIRONMENT: true,
});

// eslint-disable-next-line @typescript-eslint/no-require-imports, @typescript-eslint/no-var-requires
const { createRoot } = require('react-dom/client') as { createRoot: typeof createReactRoot };
// eslint-disable-next-line @typescript-eslint/no-require-imports, @typescript-eslint/no-var-requires
const { getAwsAccessPortalStorageKey, useAwsAccessPortal } = require('./AwsAccessPortalFields') as {
  getAwsAccessPortalStorageKey: typeof getAwsAccessPortalStorageKeyFunction;
  useAwsAccessPortal: typeof useAwsAccessPortalHook;
};

const LEGACY_STORAGE_KEY = 'cloud-agent:aws-access-portal';
const EMPTY: AwsAccessPortal = { portalUrl: '', roleName: '' };

let latestPortal: AwsAccessPortal = EMPTY;
let latestSetPortal: Dispatch<SetStateAction<AwsAccessPortal>> | null = null;

function Probe({ userId, organizationId }: { userId?: string; organizationId?: string }) {
  const [portal, setPortal] = useAwsAccessPortal({ currentUserId: userId, organizationId });
  latestPortal = portal;
  latestSetPortal = setPortal;
  return createElement('div', null, `${portal.portalUrl}|${portal.roleName}`);
}

let root: Root;

const renderProbe = (userId?: string, organizationId?: string): void => {
  act(() => {
    root.render(createElement(Probe, { userId, organizationId }));
  });
};

describe('getAwsAccessPortalStorageKey', () => {
  it('returns no storage key without an authenticated user', () => {
    expect(getAwsAccessPortalStorageKey()).toBeNull();
    expect(getAwsAccessPortalStorageKey('')).toBeNull();
    expect(getAwsAccessPortalStorageKey('   ')).toBeNull();
  });

  it('isolates personal and organization scopes per user and encodes separators', () => {
    const personalA = getAwsAccessPortalStorageKey('user-a');
    const orgA1 = getAwsAccessPortalStorageKey('user-a', 'org-1');
    const orgA2 = getAwsAccessPortalStorageKey('user-a', 'org-2');
    const personalB = getAwsAccessPortalStorageKey('user-b');
    expect(personalA).not.toBeNull();
    expect(new Set([personalA, orgA1, orgA2, personalB]).size).toBe(4);

    const encoded = getAwsAccessPortalStorageKey('user:with:separators', 'org:with:separators');
    expect(encoded).toContain(encodeURIComponent('user:with:separators'));
    expect(encoded).toContain(encodeURIComponent('org:with:separators'));
    expect(encoded).not.toContain('user:with:separators');
    expect(getAwsAccessPortalStorageKey('a:b', 'c')).not.toBe(
      getAwsAccessPortalStorageKey('a', 'b:c')
    );
  });
});

describe('useAwsAccessPortal', () => {
  beforeEach(() => {
    storage.clear();
    latestPortal = EMPTY;
    latestSetPortal = null;
    const container = domDocument.getElementById('root');
    if (!container) throw new Error('Missing test root');
    act(() => {
      root = createRoot(container);
    });
  });

  afterEach(() => {
    act(() => root.unmount());
  });

  it('ignores and clears the legacy unscoped entry', () => {
    storage.set(
      LEGACY_STORAGE_KEY,
      JSON.stringify({ portalUrl: 'https://legacy.example/start', roleName: 'LegacyRole' })
    );
    renderProbe('user-a', 'org-1');
    expect(latestPortal).toEqual(EMPTY);
    expect(storage.has(LEGACY_STORAGE_KEY)).toBe(false);
    expect(storage.size).toBe(0);
  });

  it('round-trips values within one user and workspace and isolates other scopes', () => {
    renderProbe('user-a');
    const personalA = { portalUrl: 'https://personal-a.example/start', roleName: 'RoleA' };
    const orgA1 = { portalUrl: 'https://org-a1.example/start', roleName: 'OrgRole' };
    act(() => latestSetPortal?.(personalA));
    expect(storage.get(getAwsAccessPortalStorageKey('user-a')!)).toBe(JSON.stringify(personalA));

    renderProbe('user-a', 'org-1');
    expect(latestPortal).toEqual(EMPTY);
    act(() => latestSetPortal?.(orgA1));

    renderProbe('user-b');
    expect(latestPortal).toEqual(EMPTY);
    expect(storage.get(getAwsAccessPortalStorageKey('user-b')!)).toBeUndefined();

    renderProbe('user-a');
    expect(latestPortal).toEqual(personalA);
    renderProbe('user-a', 'org-1');
    expect(latestPortal).toEqual(orgA1);
  });

  it('clears the form on user or workspace switches and restores only the same scope', () => {
    renderProbe('user-a', 'org-1');
    const first = { portalUrl: 'https://first.example/start', roleName: 'FirstRole' };
    act(() => latestSetPortal?.(first));

    renderProbe('user-b', 'org-1');
    expect(latestPortal).toEqual(EMPTY);
    const second = { portalUrl: 'https://second.example/start', roleName: 'SecondRole' };
    act(() => latestSetPortal?.(second));

    renderProbe('user-a', 'org-1');
    expect(latestPortal).toEqual(first);
    renderProbe('user-a');
    expect(latestPortal).toEqual(EMPTY);
    renderProbe('user-b', 'org-1');
    expect(latestPortal).toEqual(second);
  });

  it('keeps values in memory only when no user id is available', () => {
    renderProbe(undefined, 'org-1');
    const value = { portalUrl: 'https://memory.example/start', roleName: 'MemoryRole' };
    act(() => latestSetPortal?.(value));
    expect(latestPortal).toEqual(value);
    expect(storage.size).toBe(0);

    renderProbe(undefined, 'org-2');
    expect(latestPortal).toEqual(EMPTY);
    expect(storage.size).toBe(0);
  });

  it('returns empty for malformed or over-limit stored values', () => {
    const key = getAwsAccessPortalStorageKey('user-a', 'org-1')!;
    storage.set(key, 'not-json');
    renderProbe('user-a', 'org-1');
    expect(latestPortal).toEqual(EMPTY);

    const otherKey = getAwsAccessPortalStorageKey('user-b', 'org-1')!;
    storage.set(
      otherKey,
      JSON.stringify({ portalUrl: `https://example.com/${'a'.repeat(2048)}`, roleName: 'Role' })
    );
    renderProbe('user-b', 'org-1');
    expect(latestPortal).toEqual(EMPTY);
  });
});
