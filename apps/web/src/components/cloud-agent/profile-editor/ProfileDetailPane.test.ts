/* eslint-disable @typescript-eslint/no-require-imports, @typescript-eslint/no-var-requires -- Register Jest mocks before loading the component. */
import { jest } from '@jest/globals';
import { createRequire } from 'node:module';
import React, { act, createElement, type ComponentProps, type ComponentType } from 'react';
import type { createRoot as createReactRoot, Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import type { ProfileDetails } from '@/hooks/useCloudAgentProfiles';
import type * as ProfileDetailPaneModule from './ProfileDetailPane';

const mockEvaluatedModules: string[] = [];
const mockRenderedTabProps: Record<string, Record<string, unknown>> = {};
const mockDynamicCalls: Array<{
  loader: () => Promise<ComponentType<Record<string, unknown>>>;
  options?: { loading?: ComponentType };
}> = [];

function mockRecordModule(name: string): void {
  mockEvaluatedModules.push(name);
}

function mockRecordDynamicCall(
  loader: () => Promise<ComponentType<Record<string, unknown>>>,
  options?: { loading?: ComponentType }
): void {
  mockDynamicCalls.push({ loader, options });
}

function mockMakeTabModule(exportName: string, marker: string) {
  function MockTab(props: Record<string, unknown>) {
    mockRenderedTabProps[marker] = props;
    return createElement('div', { 'data-tab': marker });
  }
  return { [exportName]: MockTab };
}

jest.mock('./OverviewTab', () => {
  mockRecordModule('OverviewTab');
  return mockMakeTabModule('OverviewTab', 'overview');
});
jest.mock('./VarsTab', () => {
  mockRecordModule('VarsTab');
  return mockMakeTabModule('VarsTab', 'vars');
});
jest.mock('./CommandsTab', () => {
  mockRecordModule('CommandsTab');
  return mockMakeTabModule('CommandsTab', 'commands');
});
jest.mock('./McpServersTab', () => {
  mockRecordModule('McpServersTab');
  return mockMakeTabModule('McpServersTab', 'mcps');
});
jest.mock('./SkillsTab', () => {
  mockRecordModule('SkillsTab');
  return mockMakeTabModule('SkillsTab', 'skills');
});
jest.mock('./ProfileAgentsTab', () => {
  mockRecordModule('ProfileAgentsTab');
  return mockMakeTabModule('ProfileAgentsTab', 'agents');
});
jest.mock('./KiloCommandsTab', () => {
  mockRecordModule('KiloCommandsTab');
  return mockMakeTabModule('KiloCommandsTab', 'kilo-commands');
});
jest.mock('./InstructionsTab', () => {
  mockRecordModule('InstructionsTab');
  return mockMakeTabModule('InstructionsTab', 'instructions');
});
jest.mock('./ImportConfigTab', () => {
  mockRecordModule('ImportConfigTab');
  return mockMakeTabModule('ImportConfigTab', 'import');
});
jest.mock('@kilocode/cloud-agent-profile/import', () => {
  mockRecordModule('@kilocode/cloud-agent-profile/import');
  return {};
});

const mockUseProfile =
  jest.fn<() => { data?: ProfileDetails; isLoading?: boolean; error?: Error }>();
const mockCanManage = jest.fn<() => { data?: { canManage: boolean } }>();

jest.mock('@/hooks/useCloudAgentProfiles', () => ({
  useProfile: () => mockUseProfile(),
}));
jest.mock('@/hooks/useCloudAgentSettings', () => ({
  useCloudAgentSettingsCanManage: () => mockCanManage(),
}));

jest.mock('next/dynamic', () => ({
  __esModule: true,
  default: (
    loader: () => Promise<ComponentType<Record<string, unknown>>>,
    options?: { loading?: ComponentType }
  ) => {
    mockRecordDynamicCall(loader, options);
    function DynamicTab(props: Record<string, unknown>) {
      const [Loaded, setLoaded] = React.useState<ComponentType<Record<string, unknown>> | null>(
        null
      );
      React.useEffect(() => {
        let active = true;
        void loader().then(Component => {
          if (active) setLoaded(() => Component);
        });
        return () => {
          active = false;
        };
      }, []);
      if (!Loaded) {
        const Loading = options?.loading;
        return Loading ? createElement(Loading) : null;
      }
      return createElement(Loaded, props);
    }
    return DynamicTab;
  },
}));

type LinkedomParseHtml = (html: string) => { window: typeof globalThis; document: Document };
const requireFromHere = createRequire(__filename);
const { parseHTML } = requireFromHere('linkedom') as { parseHTML: LinkedomParseHtml };
const { window: domWindow, document: domDocument } = parseHTML(
  '<!doctype html><html><body><div id="root"></div></body></html>'
);

Object.assign(globalThis, {
  React,
  window: domWindow,
  document: domDocument,
  HTMLElement: domWindow.HTMLElement,
  Element: domWindow.Element,
  Node: domWindow.Node,
  Event: domWindow.Event,
  getComputedStyle: () => ({ animationName: 'none', display: 'block' }),
  requestAnimationFrame: (callback: FrameRequestCallback) =>
    setTimeout(() => callback(Date.now()), 0),
  cancelAnimationFrame: (handle: ReturnType<typeof setTimeout>) => clearTimeout(handle),
  IS_REACT_ACT_ENVIRONMENT: true,
});

const { createRoot } = require('react-dom/client') as { createRoot: typeof createReactRoot };
const { ProfileDetailPane } = require('./ProfileDetailPane') as typeof ProfileDetailPaneModule;

const modulesLoadedAtImport = [...mockEvaluatedModules];
const dynamicCallsAtImport = [...mockDynamicCalls];

type PaneProps = ComponentProps<typeof ProfileDetailPane>;

const profile = {
  id: 'profile-1',
  name: 'My Profile',
  vars: [],
  commands: [],
  kiloCommands: [],
  mcpServers: [],
  skills: [],
  agents: [],
  instructions: [],
} as unknown as ProfileDetails;

const baseProps: PaneProps = {
  profileId: 'profile-1',
  ownerType: 'user',
  organizationId: 'org-1',
  isEffectiveDefault: true,
  onDelete: () => undefined,
  isDeleting: false,
  mutations: {} as PaneProps['mutations'],
};

describe('ProfileDetailPane lazy tabs', () => {
  let root: Root;
  let evaluatedAtStart = 0;

  beforeEach(() => {
    // Jest evaluates each mocked module at most once per test file, so keep the
    // accumulated list and assert against modules loaded since this test began.
    evaluatedAtStart = mockEvaluatedModules.length;
    for (const key of Object.keys(mockRenderedTabProps)) delete mockRenderedTabProps[key];
    mockUseProfile.mockReset().mockReturnValue({ data: profile });
    mockCanManage.mockReset().mockReturnValue({ data: { canManage: true } });
    const container = domDocument.getElementById('root');
    if (!container) throw new Error('Missing profile detail pane test root');
    container.innerHTML = '';
    act(() => {
      root = createRoot(container);
    });
  });

  afterEach(() => {
    act(() => root.unmount());
  });

  async function renderPane(overrides: Partial<PaneProps> = {}): Promise<void> {
    await act(async () => {
      root.render(createElement(ProfileDetailPane, { ...baseProps, ...overrides }));
    });
    await act(async () => {
      await new Promise(resolve => setTimeout(resolve, 0));
    });
  }

  async function selectTab(label: string): Promise<void> {
    const tab = Array.from(domDocument.querySelectorAll('[role="tab"]')).find(element =>
      (element.textContent ?? '').trim().startsWith(label)
    );
    if (!tab) throw new Error(`Missing ${label} tab`);
    await act(async () => {
      tab.dispatchEvent(
        Object.assign(new domWindow.Event('keydown', { bubbles: true }), { key: 'Enter' })
      );
    });
    await act(async () => {
      await new Promise(resolve => setTimeout(resolve, 0));
    });
  }

  it('does not evaluate tab modules or the import parser when imported', () => {
    expect(modulesLoadedAtImport).toEqual([]);
  });

  it('passes literal options with a loading fallback to every dynamic tab', () => {
    // Next.js rejects dynamic() options that are not an object literal at build time.
    expect(dynamicCallsAtImport).toHaveLength(9);
    expect(new Set(dynamicCallsAtImport.map(call => call.options)).size).toBe(9);
    for (const call of dynamicCallsAtImport) {
      expect(typeof call.options?.loading).toBe('function');
    }
  });

  it('renders the loading fallback while the active tab module loads', () => {
    const markup = renderToStaticMarkup(createElement(ProfileDetailPane, baseProps));

    expect(markup).toContain('role="status"');
    expect(markup).toContain('Loading');
    expect(markup).toContain('animate-spin');
  });

  it('evaluates no tab modules while loading or rendering an error', () => {
    mockUseProfile.mockReturnValue({ isLoading: true });
    expect(renderToStaticMarkup(createElement(ProfileDetailPane, baseProps))).toContain(
      'animate-spin'
    );
    expect(mockEvaluatedModules.slice(evaluatedAtStart)).toEqual([]);

    mockUseProfile.mockReturnValue({ error: new Error('boom') });
    expect(renderToStaticMarkup(createElement(ProfileDetailPane, baseProps))).toContain(
      'Failed to load profile'
    );
    expect(mockEvaluatedModules.slice(evaluatedAtStart)).toEqual([]);
  });

  it('loads only OverviewTab on initial render', async () => {
    await renderPane();

    expect(mockEvaluatedModules.slice(evaluatedAtStart)).toEqual(['OverviewTab']);
    expect(mockRenderedTabProps.overview).toMatchObject({
      profile,
      ownerType: 'user',
      organizationId: 'org-1',
      isEffectiveDefault: true,
      readOnly: false,
    });
    expect(domDocument.querySelector('[data-tab="overview"]')).not.toBeNull();
  });

  it('loads and renders a tab with its props when selected', async () => {
    await renderPane();

    await selectTab('Skills');
    expect(mockEvaluatedModules).toContain('OverviewTab');
    expect(mockEvaluatedModules).toContain('SkillsTab');
    expect(mockEvaluatedModules).not.toContain('ImportConfigTab');
    expect(mockRenderedTabProps.skills).toMatchObject({
      profileId: 'profile-1',
      organizationId: 'org-1',
      skills: profile.skills,
      readOnly: false,
    });

    await selectTab('Import');
    expect(mockEvaluatedModules).toContain('ImportConfigTab');
    expect(mockRenderedTabProps.import).toMatchObject({
      profileId: 'profile-1',
      organizationId: 'org-1',
      readOnly: false,
    });
    expect(mockRenderedTabProps.import).not.toHaveProperty('ownerType');
  });

  it('preserves readOnly enforcement for organization profiles across tabs', async () => {
    mockCanManage.mockReturnValue({ data: { canManage: false } });
    await renderPane({ ownerType: 'organization', isEffectiveDefault: false });

    const tabs = [
      ['Variables', 'vars', 'VarsTab'],
      ['Setup', 'commands', 'CommandsTab'],
      ['MCP', 'mcps', 'McpServersTab'],
      ['Skills', 'skills', 'SkillsTab'],
      ['Agents', 'agents', 'ProfileAgentsTab'],
      ['Slash Cmds', 'kilo-commands', 'KiloCommandsTab'],
      ['Import', 'import', 'ImportConfigTab'],
    ] as const;

    for (const [label, marker, moduleName] of tabs) {
      await selectTab(label);
      expect(mockEvaluatedModules).toContain(moduleName);
      expect(mockRenderedTabProps[marker]).toMatchObject({
        profileId: 'profile-1',
        organizationId: 'org-1',
        readOnly: true,
      });
    }

    await selectTab('Instructions');
    expect(mockRenderedTabProps.instructions).toMatchObject({ instructions: profile.instructions });
    expect(mockRenderedTabProps.instructions).not.toHaveProperty('readOnly');
    expect(domDocument.querySelector('[role="note"]')?.textContent).toContain(
      'Only organization owners and admins can edit this profile.'
    );
  });
});
