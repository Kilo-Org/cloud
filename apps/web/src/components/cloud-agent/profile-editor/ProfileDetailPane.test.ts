/* eslint-disable @typescript-eslint/no-require-imports, @typescript-eslint/no-unsafe-function-type -- Register Jest mocks before loading the component. */
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { createRequire } from 'node:module';
import React, { act, createElement, type ComponentProps } from 'react';
import type * as ReactNamespace from 'react';
import type * as CloudAgentSettingsModule from '@/hooks/useCloudAgentSettings';
import type { Root } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createTRPCClient, TRPCClientError, type TRPCClient } from '@trpc/client';
import { observable } from '@trpc/server/observable';
import type { RootRouter } from '@/routers/root-router';
import { TRPCProvider } from '@/lib/trpc/utils';
import type { ProfileDetailPane as ProfileDetailPaneComponent } from './ProfileDetailPane';

jest.mock('@/hooks/useCloudAgentSettings', () => ({
  ...jest.requireActual<typeof CloudAgentSettingsModule>('@/hooks/useCloudAgentSettings'),
  useCloudAgentSettingsCanManage: () => ({ data: { canManage: true } }),
}));

jest.mock('@/components/ui/tabs', () => {
  const RuntimeReact = require('react') as typeof ReactNamespace;
  const TabsContext = RuntimeReact.createContext<{
    value: string;
    onValueChange?: (value: string) => void;
  }>({ value: '' });

  return {
    Tabs: (props: { value: string; onValueChange?: (value: string) => void; children?: unknown }) =>
      RuntimeReact.createElement(
        TabsContext.Provider,
        { value: { value: props.value, onValueChange: props.onValueChange } },
        props.children as never
      ),
    TabsList: (props: { children?: unknown }) =>
      RuntimeReact.createElement('div', null, props.children as never),
    TabsTrigger: (props: { value: string; children?: unknown }) => {
      const context = RuntimeReact.useContext(TabsContext);
      return RuntimeReact.createElement(
        'button',
        {
          type: 'button',
          'data-tab': props.value,
          onClick: () => context.onValueChange?.(props.value),
        },
        props.children as never
      );
    },
    TabsContent: (props: { value: string; children?: unknown }) => {
      const context = RuntimeReact.useContext(TabsContext);
      return context.value === props.value
        ? RuntimeReact.createElement(
            'div',
            { 'data-content': props.value },
            props.children as never
          )
        : null;
    },
  };
});

jest.mock('./OverviewTab', () => ({ OverviewTab: () => null }));
jest.mock('./VarsTab', () => ({ VarsTab: () => null }));
jest.mock('./CommandsTab', () => ({ CommandsTab: () => null }));
jest.mock('./McpServersTab', () => ({ McpServersTab: () => null }));
jest.mock('./SkillsTab', () => ({ SkillsTab: () => null }));
jest.mock('./ProfileAgentsTab', () => ({ ProfileAgentsTab: () => null }));
jest.mock('./KiloCommandsTab', () => ({ KiloCommandsTab: () => null }));
jest.mock('./InstructionsTab', () => ({ InstructionsTab: () => null }));
jest.mock('./ImportConfigTab', () => ({ ImportConfigTab: () => null }));

type LinkedomModule = {
  parseHTML: (html: string) => { window: Record<string, any>; document: Document };
};

const overview = {
  id: 'profile-1',
  name: 'My Profile',
  description: null,
  isDefault: false,
  createdAt: '2026-04-29T00:00:00.000Z',
  updatedAt: '2026-04-29T00:00:00.000Z',
  lastUsedAt: null,
  varCount: 7,
  commandCount: 2,
  mcpServerCount: 3,
  skillCount: 4,
  agentCount: 5,
  kiloCommandCount: 6,
  instructionCount: 8,
};

let queryClient: QueryClient;
let trpcClient: TRPCClient<RootRouter>;
let paths: string[];
let failingPath: string | null;
let root: Root | undefined;
let container: HTMLElement | undefined;
let cleanupDom: (() => void) | undefined;
let ProfileDetailPane: typeof ProfileDetailPaneComponent;

function installDom(): { container: HTMLElement; cleanup: () => void } {
  const linkedom = createRequire(__filename)('linkedom') as LinkedomModule;
  const { window, document } = linkedom.parseHTML(
    '<!doctype html><html><body><div id="root"></div></body></html>'
  );
  if (!window.location) {
    Object.defineProperty(window, 'location', {
      configurable: true,
      value: { protocol: 'https:', href: 'https://example.test/' },
    });
  }
  const installed = {
    React,
    window,
    document,
    HTMLElement: window.HTMLElement,
    Element: window.Element,
    Node: window.Node,
    Text: window.Text,
    Comment: window.Comment,
    DocumentFragment: window.DocumentFragment,
    Document: window.Document,
    SVGElement: window.SVGElement,
    Event: window.Event,
    CustomEvent: window.CustomEvent,
    navigator: window.navigator,
    requestAnimationFrame: (callback: FrameRequestCallback) =>
      setTimeout(() => callback(Date.now()), 0),
    cancelAnimationFrame: (id: number) => clearTimeout(id),
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  const saved = Object.keys(installed).map(
    name => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const
  );
  for (const [name, value] of Object.entries(installed)) {
    Object.defineProperty(globalThis, name, {
      configurable: true,
      writable: true,
      value,
    });
  }
  const element = document.getElementById('root');
  if (!element) throw new Error('Test root missing');
  return {
    container: element as HTMLElement,
    cleanup: () => {
      for (const [name, descriptor] of saved) {
        if (descriptor) Object.defineProperty(globalThis, name, descriptor);
        else Reflect.deleteProperty(globalThis, name);
      }
    },
  };
}

async function flush(): Promise<void> {
  await act(async () => {
    await new Promise<void>(resolve => setTimeout(resolve, 0));
  });
}

async function mount(): Promise<HTMLElement> {
  if (!container) throw new Error('Test root missing');
  await act(async () => {
    const mountedRoot = (await import('react-dom/client')).createRoot(container!);
    root = mountedRoot;
    mountedRoot.render(
      createElement(
        QueryClientProvider,
        { client: queryClient },
        createElement(TRPCProvider, {
          trpcClient,
          queryClient,
          children: createElement(ProfileDetailPane, {
            profileId: 'profile-1',
            ownerType: 'user',
            isEffectiveDefault: false,
            onDelete: jest.fn(),
            isDeleting: false,
            mutations: {} as ComponentProps<typeof ProfileDetailPane>['mutations'],
          }),
        })
      )
    );
  });
  await flush();
  return container;
}

async function clickTab(element: HTMLElement, value: string): Promise<void> {
  const trigger = element.querySelector(`[data-tab="${value}"]`);
  if (!trigger) throw new Error(`Tab ${value} missing`);
  await act(async () => {
    trigger.dispatchEvent(new Event('click', { bubbles: true }));
  });
  await flush();
}

beforeEach(async () => {
  paths = [];
  failingPath = null;
  queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: 60_000, gcTime: Infinity } },
  });
  trpcClient = createTRPCClient<RootRouter>({
    links: [
      () => opts => {
        paths.push(opts.op.path);
        return observable(observer => {
          if (opts.op.path === failingPath) {
            observer.error(new TRPCClientError<RootRouter>('collection request failed'));
            return;
          }
          const data = opts.op.path === 'agentProfiles.overview' ? overview : [];
          observer.next({ result: { data } });
          observer.complete();
        });
      },
    ],
  });

  const dom = installDom();
  container = dom.container;
  cleanupDom = dom.cleanup;
  ({ ProfileDetailPane } = await import('./ProfileDetailPane'));
});

afterEach(async () => {
  await act(async () => {
    root?.unmount();
  });
  root = undefined;
  container = undefined;
  cleanupDom?.();
  cleanupDom = undefined;
  queryClient.clear();
  jest.restoreAllMocks();
});

describe('ProfileDetailPane lazy profile loading', () => {
  it('fetches only the overview on selection and renders counts from it', async () => {
    const element = await mount();

    expect(paths).toEqual(['agentProfiles.overview']);
    expect(paths).not.toContain('agentProfiles.get');

    expect(element.querySelector('[data-tab="vars"]')?.textContent).toContain('7');
    expect(element.querySelector('[data-tab="commands"]')?.textContent).toContain('2');
    expect(element.querySelector('[data-tab="kilo-commands"]')?.textContent).toContain('6');
    expect(element.querySelector('[data-tab="mcps"]')?.textContent).toContain('3');
    expect(element.querySelector('[data-tab="skills"]')?.textContent).toContain('4');
    expect(element.querySelector('[data-tab="agents"]')?.textContent).toContain('5');
    expect(element.querySelector('[data-tab="instructions"]')?.textContent).toContain('8');
  });

  it('fetches only the collection for the activated tab', async () => {
    const element = await mount();
    paths.length = 0;

    await clickTab(element, 'vars');
    expect(paths).toEqual(['agentProfiles.vars']);
    expect(paths).not.toContain('agentProfiles.get');

    paths.length = 0;
    await clickTab(element, 'skills');
    expect(paths).toEqual(['agentProfiles.skills']);
  });

  it('isolates a collection error to its tab and leaves other tabs usable', async () => {
    failingPath = 'agentProfiles.vars';
    const element = await mount();

    await clickTab(element, 'vars');
    expect(element.textContent).toContain('Failed to load variables');
    expect(element.textContent).toContain('My Profile');

    paths.length = 0;
    await clickTab(element, 'commands');
    expect(paths).toEqual(['agentProfiles.commands']);
    expect(element.textContent).not.toContain('Failed to load setup commands');
  });
});
