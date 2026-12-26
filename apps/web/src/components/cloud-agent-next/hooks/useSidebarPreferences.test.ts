import { StrictMode, act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { createRequire } from 'node:module';
import { writeCloudAgentCookie } from '../cloud-agent-cookie';
import type * as CloudAgentCookieModule from '../cloud-agent-cookie';
import {
  DEFAULT_SIDEBAR_PREFERENCES,
  SIDEBAR_PREFERENCES_COOKIE,
  parseSidebarPreferences,
} from '../sidebar-preferences';
import type { SidebarPreferences } from '../sidebar-preferences';
import {
  getCollapsedWorkspaceFoldersStorageKey,
  getInitializedSmartDoneFoldersStorageKey,
} from '../workspace-folders';
import { useSidebarPreferences } from './useSidebarPreferences';

jest.mock('../cloud-agent-cookie', () => ({
  ...jest.requireActual<typeof CloudAgentCookieModule>('../cloud-agent-cookie'),
  writeCloudAgentCookie: jest.fn(),
}));

const mockWriteCookie = writeCloudAgentCookie as jest.MockedFunction<typeof writeCloudAgentCookie>;

const folderA = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const folderB = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const folderC = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const scope = { userId: 'user-1', organizationId: null };
const legacyKeys = {
  platform: 'cloud-sessions:platform-filter',
  project: 'cloud-sessions:project-filter:personal',
  collapsed: getCollapsedWorkspaceFoldersStorageKey(scope.userId, undefined),
  smartDone: getInitializedSmartDoneFoldersStorageKey(scope.userId, undefined),
};

type ProbeState = ReturnType<typeof useSidebarPreferences>;

function installDom() {
  const requireFromHere = createRequire(__filename);
  const loadLinkedom = (): { parseHTML: (html: string) => { window: typeof globalThis } } => {
    try {
      return requireFromHere('linkedom') as {
        parseHTML: (html: string) => { window: typeof globalThis };
      };
    } catch {
      return requireFromHere(
        '../../../../../../node_modules/.pnpm/linkedom@0.18.12/node_modules/linkedom'
      ) as { parseHTML: (html: string) => { window: typeof globalThis } };
    }
  };
  const { window } = loadLinkedom().parseHTML('<html><body><div id="root"></div></body></html>');
  const storage = new Map<string, string>();
  const localStorage = {
    getItem: (key: string) => (storage.has(key) ? (storage.get(key) as string) : null),
    setItem: (key: string, value: string) => {
      storage.set(key, String(value));
    },
    removeItem: (key: string) => {
      storage.delete(key);
    },
  };
  Object.assign(window, { localStorage });

  const previous = {
    window: globalThis.window,
    document: globalThis.document,
    HTMLElement: globalThis.HTMLElement,
    Element: globalThis.Element,
    Node: globalThis.Node,
    localStorage: (globalThis as { localStorage?: unknown }).localStorage,
    IS_REACT_ACT_ENVIRONMENT: (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean })
      .IS_REACT_ACT_ENVIRONMENT,
  };

  Object.assign(globalThis, {
    window,
    document: window.document,
    HTMLElement: window.HTMLElement,
    Element: window.Element,
    Node: window.Node,
    localStorage,
    IS_REACT_ACT_ENVIRONMENT: true,
  });

  return {
    container: window.document.getElementById('root') as HTMLElement,
    storage,
    cleanup: () => Object.assign(globalThis, previous),
  };
}

describe('useSidebarPreferences legacy migration', () => {
  let dom: ReturnType<typeof installDom>;
  let root: Root;
  let probe: ProbeState | null;

  beforeEach(() => {
    dom = installDom();
    probe = null;
    root = createRoot(dom.container);
    mockWriteCookie.mockClear();
  });

  afterEach(() => {
    act(() => root.unmount());
    dom.cleanup();
    jest.restoreAllMocks();
  });

  function Probe({ initial }: { initial: SidebarPreferences | null }) {
    probe = useSidebarPreferences(initial, scope);
    return null;
  }

  function render(initial: SidebarPreferences | null, strict = false) {
    const element = createElement(Probe, { initial });
    act(() => root.render(strict ? createElement(StrictMode, null, element) : element));
  }

  function seedLegacyPreferences() {
    dom.storage.set(legacyKeys.platform, JSON.stringify(['cli']));
    dom.storage.set(legacyKeys.project, JSON.stringify(['https://github.com/acme/legacy']));
    dom.storage.set(legacyKeys.collapsed, JSON.stringify([folderA]));
    dom.storage.set(legacyKeys.smartDone, JSON.stringify([folderB]));
  }

  function lastWrittenCookie(): SidebarPreferences | null {
    const call = mockWriteCookie.mock.calls.at(-1);
    if (!call) return null;
    return parseSidebarPreferences(decodeURIComponent(call[1]), scope.userId);
  }

  it('migrates legacy choices into the cookie and removes every legacy key', () => {
    seedLegacyPreferences();
    render(null);

    expect(probe).toMatchObject({
      platformFilter: ['cli'],
      projectFilter: ['https://github.com/acme/legacy'],
      collapsedFolderIds: [folderA],
      initializedSmartDoneFolderIds: [folderB],
    });
    for (const key of Object.values(legacyKeys)) {
      expect(dom.storage.has(key)).toBe(false);
    }
    expect(mockWriteCookie).toHaveBeenLastCalledWith(
      SIDEBAR_PREFERENCES_COOKIE,
      expect.any(String),
      null
    );
    expect(lastWrittenCookie()).toEqual({
      platformFilter: ['cli'],
      projectFilter: ['https://github.com/acme/legacy'],
      collapsedFolderIds: [folderA],
      initializedSmartDoneFolderIds: [folderB],
    });
  });

  it('keeps an existing cookie authoritative while merging legacy smart-done state', () => {
    seedLegacyPreferences();
    const existing: SidebarPreferences = {
      platformFilter: ['cloud-agent'],
      projectFilter: ['https://github.com/acme/cookie'],
      collapsedFolderIds: [folderC],
      initializedSmartDoneFolderIds: [],
    };
    render(existing);

    expect(probe).toMatchObject({
      platformFilter: ['cloud-agent'],
      projectFilter: ['https://github.com/acme/cookie'],
      collapsedFolderIds: [folderC],
      initializedSmartDoneFolderIds: [folderB],
    });
    for (const key of Object.values(legacyKeys)) {
      expect(dom.storage.has(key)).toBe(false);
    }
    expect(lastWrittenCookie()).toEqual({
      platformFilter: ['cloud-agent'],
      projectFilter: ['https://github.com/acme/cookie'],
      collapsedFolderIds: [folderC],
      initializedSmartDoneFolderIds: [folderB],
    });
  });

  it('renders server defaults before migrating legacy storage', () => {
    seedLegacyPreferences();
    let rendered: SidebarPreferences | null = null;
    function MarkupProbe() {
      const prefs = useSidebarPreferences(null, scope);
      rendered = {
        platformFilter: prefs.platformFilter,
        projectFilter: prefs.projectFilter,
        collapsedFolderIds: prefs.collapsedFolderIds,
        initializedSmartDoneFolderIds: prefs.initializedSmartDoneFolderIds,
      };
      return null;
    }

    renderToStaticMarkup(createElement(MarkupProbe));

    expect(rendered).toEqual(DEFAULT_SIDEBAR_PREFERENCES);
    for (const key of Object.values(legacyKeys)) {
      expect(dom.storage.has(key)).toBe(true);
    }
  });

  it('keeps migrated preferences when StrictMode re-invokes effects', () => {
    seedLegacyPreferences();
    render(null, true);

    expect(probe).toMatchObject({
      platformFilter: ['cli'],
      projectFilter: ['https://github.com/acme/legacy'],
      collapsedFolderIds: [folderA],
      initializedSmartDoneFolderIds: [folderB],
    });
    for (const key of Object.values(legacyKeys)) {
      expect(dom.storage.has(key)).toBe(false);
    }
  });
});
