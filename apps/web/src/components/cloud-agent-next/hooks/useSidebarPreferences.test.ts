import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  jest,
} from '@jest/globals';
import { createRequire } from 'node:module';
import React, { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import {
  SIDEBAR_PREFERENCES_COOKIE,
  parseSidebarPreferences,
  type SidebarPreferences,
} from '../sidebar-preferences';
import {
  getCollapsedWorkspaceFoldersStorageKey,
  getInitializedSmartDoneFoldersStorageKey,
} from '../workspace-folders';
import type * as CloudAgentCookieModule from '../cloud-agent-cookie';
import type { useSidebarPreferences as UseSidebarPreferences } from './useSidebarPreferences';

const mockWriteCloudAgentCookie =
  jest.fn<(name: string, encodedValue: string, organizationId: string | null) => void>();

jest.mock('../cloud-agent-cookie', () => {
  const actual = jest.requireActual<typeof CloudAgentCookieModule>('../cloud-agent-cookie');
  return {
    ...actual,
    writeCloudAgentCookie: (...args: [string, string, string | null]) =>
      mockWriteCloudAgentCookie(...args),
  };
});

type LinkedomParseHtml = (html: string) => {
  document: Document;
  window: typeof globalThis;
};

function installDom() {
  const requireFromHere = createRequire(__filename);
  const requireFromNext = createRequire(requireFromHere.resolve('next/package.json'));
  const { parseHTML } = requireFromNext('linkedom') as { parseHTML: LinkedomParseHtml };
  const { window, document } = parseHTML('<html><body><div id="root"></div></body></html>');
  const storage = new Map<string, string>();
  const localStorage = {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => {
      storage.set(key, String(value));
    },
    removeItem: (key: string) => {
      storage.delete(key);
    },
  };
  Object.assign(window, { localStorage });

  const globals = globalThis as typeof globalThis & Record<string, unknown>;
  const previous = new Map<string, PropertyDescriptor | undefined>();
  for (const name of [
    'window',
    'document',
    'HTMLElement',
    'Element',
    'Node',
    'React',
    'localStorage',
    'IS_REACT_ACT_ENVIRONMENT',
  ]) {
    previous.set(name, Object.getOwnPropertyDescriptor(globals, name));
  }
  const replacements = {
    React,
    window,
    document,
    HTMLElement: window.HTMLElement,
    Element: window.Element,
    Node: window.Node,
    localStorage,
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  for (const [name, value] of Object.entries(replacements)) {
    Object.defineProperty(globals, name, { value, configurable: true, writable: true });
  }

  const container = document.getElementById('root');
  if (!container) throw new Error('linkedom root missing');
  return {
    container,
    storage,
    cleanup: () => {
      for (const [name, descriptor] of previous) {
        if (descriptor) Object.defineProperty(globals, name, descriptor);
        else Reflect.deleteProperty(globals, name);
      }
    },
  };
}

const userA = 'user-a';
const orgA = 'org-a';
const userB = 'user-b';
const orgB = 'org-b';
const folderA = '00000000-0000-4000-8000-000000000001';
const folderB = '00000000-0000-4000-8000-000000000002';

function legacyKeys(scope: { userId: string; organizationId: string | null }) {
  return {
    platformFilter: 'cloud-sessions:platform-filter',
    projectFilter: `cloud-sessions:project-filter:${scope.organizationId ?? 'personal'}`,
    collapsedFolderIds: getCollapsedWorkspaceFoldersStorageKey(
      scope.userId,
      scope.organizationId ?? undefined
    ),
    initializedSmartDoneFolderIds: getInitializedSmartDoneFoldersStorageKey(
      scope.userId,
      scope.organizationId ?? undefined
    ),
  };
}

describe('useSidebarPreferences', () => {
  let useSidebarPreferencesHook: typeof UseSidebarPreferences;
  let dom: ReturnType<typeof installDom>;
  let root: Root;
  let probe: ReturnType<typeof UseSidebarPreferences> | null = null;

  beforeAll(async () => {
    dom = installDom();
    ({ useSidebarPreferences: useSidebarPreferencesHook } =
      await import('./useSidebarPreferences'));
  });

  afterAll(() => {
    dom.cleanup();
  });

  beforeEach(() => {
    jest.clearAllMocks();
    probe = null;
    dom.storage.clear();
    root = createRoot(dom.container);
  });

  afterEach(() => {
    act(() => root.unmount());
    jest.restoreAllMocks();
  });

  function render(
    initial: SidebarPreferences | null,
    scope: { userId: string; organizationId: string | null }
  ) {
    function Harness() {
      probe = useSidebarPreferencesHook(initial, scope);
      return null;
    }
    act(() => root.render(createElement(Harness)));
  }

  function remount(
    initial: SidebarPreferences | null,
    scope: { userId: string; organizationId: string | null }
  ) {
    act(() => root.unmount());
    root = createRoot(dom.container);
    render(initial, scope);
  }

  function writtenPreferences(userId: string): SidebarPreferences | null {
    const call = mockWriteCloudAgentCookie.mock.calls.at(-1);
    expect(call?.[0]).toBe(SIDEBAR_PREFERENCES_COOKIE);
    return parseSidebarPreferences(decodeURIComponent(call?.[1] ?? ''), userId);
  }

  it('migrates legacy choices into a new cookie and removes every legacy key', () => {
    const scope = { userId: userA, organizationId: orgA };
    const keys = legacyKeys(scope);
    dom.storage.set(keys.platformFilter, JSON.stringify(['vscode']));
    dom.storage.set(keys.projectFilter, JSON.stringify(['https://github.com/acme/repo']));
    dom.storage.set(keys.collapsedFolderIds, JSON.stringify([folderA]));
    dom.storage.set(keys.initializedSmartDoneFolderIds, JSON.stringify([folderB]));

    render(null, scope);

    expect(probe).toMatchObject({
      platformFilter: ['vscode'],
      projectFilter: ['https://github.com/acme/repo'],
      collapsedFolderIds: [folderA],
      initializedSmartDoneFolderIds: [folderB],
    });
    expect(mockWriteCloudAgentCookie).toHaveBeenCalledTimes(1);
    expect(writtenPreferences(userA)).toEqual({
      platformFilter: ['vscode'],
      projectFilter: ['https://github.com/acme/repo'],
      collapsedFolderIds: [folderA],
      initializedSmartDoneFolderIds: [folderB],
    });
    for (const key of Object.values(keys)) {
      expect(dom.storage.has(key)).toBe(false);
    }
  });

  it('adds legacy smart-Done markers to an existing cookie without replacing its choices', () => {
    const scope = { userId: userA, organizationId: orgA };
    const keys = legacyKeys(scope);
    const initial: SidebarPreferences = {
      platformFilter: ['cloud-agent'],
      projectFilter: ['https://github.com/acme/current'],
      collapsedFolderIds: [folderA],
      initializedSmartDoneFolderIds: [],
    };
    dom.storage.set(keys.platformFilter, JSON.stringify(['vscode']));
    dom.storage.set(keys.projectFilter, JSON.stringify(['https://github.com/acme/stale']));
    dom.storage.set(keys.collapsedFolderIds, JSON.stringify([folderB]));
    dom.storage.set(keys.initializedSmartDoneFolderIds, JSON.stringify([folderA, folderB]));

    render(initial, scope);

    const expected: SidebarPreferences = {
      ...initial,
      initializedSmartDoneFolderIds: [folderA, folderB],
    };
    expect(probe).toMatchObject(expected);
    expect(writtenPreferences(userA)).toEqual(expected);
    for (const key of Object.values(keys)) {
      expect(dom.storage.has(key)).toBe(false);
    }
  });

  it('does not revive a migrated account legacy choices for another scope', () => {
    const scopeA = { userId: userA, organizationId: orgA };
    const scopeB = { userId: userB, organizationId: orgB };
    const keysA = legacyKeys(scopeA);
    const keysB = legacyKeys(scopeB);
    dom.storage.set(keysA.platformFilter, JSON.stringify(['vscode']));
    dom.storage.set(keysA.projectFilter, JSON.stringify(['https://github.com/acme/a']));
    dom.storage.set(keysA.collapsedFolderIds, JSON.stringify([folderA]));
    dom.storage.set(keysA.initializedSmartDoneFolderIds, JSON.stringify([folderA]));
    dom.storage.set(keysB.collapsedFolderIds, JSON.stringify([folderB]));
    dom.storage.set(keysB.initializedSmartDoneFolderIds, JSON.stringify([folderB]));

    render(null, scopeA);
    expect(probe?.platformFilter).toEqual(['vscode']);
    expect(probe?.collapsedFolderIds).toEqual([folderA]);

    remount(null, scopeB);

    expect(probe?.platformFilter).toEqual(['cloud-agent']);
    expect(probe?.projectFilter).toEqual([]);
    expect(probe?.collapsedFolderIds).toEqual([folderB]);
    expect(probe?.initializedSmartDoneFolderIds).toEqual([folderB]);
    for (const key of [...Object.values(keysA), ...Object.values(keysB)]) {
      expect(dom.storage.has(key)).toBe(false);
    }
  });

  it('does not write defaults on mount when another tab already migrated the cookie', () => {
    const scope = { userId: userA, organizationId: orgA };

    render(null, scope);

    expect(probe).toMatchObject({
      platformFilter: ['cloud-agent'],
      projectFilter: [],
      collapsedFolderIds: [],
      initializedSmartDoneFolderIds: [],
    });
    expect(mockWriteCloudAgentCookie).not.toHaveBeenCalled();
  });

  it('marks unseen smart-Done folders initialized and collapsed in one atomic update', () => {
    const scope = { userId: userA, organizationId: null };
    const initial: SidebarPreferences = {
      platformFilter: ['cloud-agent'],
      projectFilter: [],
      collapsedFolderIds: [],
      initializedSmartDoneFolderIds: [folderA],
    };

    render(initial, scope);
    mockWriteCloudAgentCookie.mockClear();

    act(() => probe?.collapseSmartDoneFolders([folderA, folderB, folderB]));

    expect(probe?.collapsedFolderIds).toEqual([folderB]);
    expect(probe?.initializedSmartDoneFolderIds).toEqual([folderA, folderB]);
    expect(writtenPreferences(userA)).toEqual({
      ...initial,
      collapsedFolderIds: [folderB],
      initializedSmartDoneFolderIds: [folderA, folderB],
    });
    expect(dom.storage.size).toBe(0);
    expect(mockWriteCloudAgentCookie).toHaveBeenCalledTimes(1);

    act(() => probe?.collapseSmartDoneFolders([folderB]));

    expect(mockWriteCloudAgentCookie).toHaveBeenCalledTimes(1);
  });
});
