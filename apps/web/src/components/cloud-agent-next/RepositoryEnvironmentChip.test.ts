/* eslint-disable @typescript-eslint/no-require-imports, @typescript-eslint/no-var-requires -- @swc/jest does not hoist `jest.mock` above imports, so mocked modules are required after the mocks register. */
import { act } from 'react';
import * as React from 'react';
import type { ReactElement, ReactNode } from 'react';
import type { Root } from 'react-dom/client';
import type { createRoot as createReactRoot } from 'react-dom/client';
import type { EnvironmentResponse, EnvironmentSummary } from '@kilocode/cloud-agent-profile';
import type * as EnvironmentHooks from '@/hooks/useCloudAgentEnvironments';
import type * as EnvironmentDialogComponents from './EnvironmentDialog';
import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals';
import { click, clickButton, findButton, installLinkedomDom } from './linkedom-test-utils';

Object.assign(globalThis, { React });

async function flushLazy(): Promise<void> {
  for (let tick = 0; tick < 4; tick += 1) {
    await act(async () => {
      await new Promise(resolve => setTimeout(resolve, 0));
    });
  }
}

jest.mock('@/hooks/useEnvironmentSetupRuns', () => ({
  useEnvironmentSetupEnabled: () => ({ data: { enabled: false, canStart: false } }),
  useOpenEnvironmentSetupRuns: () => ({ data: [] }),
  openSetupRunEnvironmentIds: () => new Set<string>(),
  useEnvironmentSetupRunsForEnvironment: () => ({ data: [] }),
  useEnvironmentSetupRunMutations: () => ({
    resolveSecretRequests: { isPending: false, mutateAsync: jest.fn() },
  }),
}));

let mockCanManage = false;
let mockEnvironment: EnvironmentResponse;
let mockEnvironments: EnvironmentSummary[];

jest.mock('@/components/ui/dialog', () => {
  const react = jest.requireActual<typeof React>('react');
  type DialogContextValue = { open: boolean; onOpenChange?: (open: boolean) => void };
  const DialogContext = react.createContext<DialogContextValue>({ open: false });

  const block =
    (tag: string) =>
    ({ children, className }: { children?: ReactNode; className?: string }) =>
      react.createElement(tag, { className }, children);

  const Dialog = ({
    open,
    onOpenChange,
    children,
  }: {
    open: boolean;
    onOpenChange?: (open: boolean) => void;
    children?: ReactNode;
  }) => react.createElement(DialogContext.Provider, { value: { open, onOpenChange } }, children);

  const DialogContent = ({
    children,
    onCloseAutoFocus,
  }: {
    children?: ReactNode;
    onCloseAutoFocus?: (event: { defaultPrevented: boolean; preventDefault: () => void }) => void;
  }) => {
    const context = react.useContext(DialogContext);
    const contentRef = react.useRef<HTMLDivElement>(null);
    const callbackRef = react.useRef(onCloseAutoFocus);
    callbackRef.current = onCloseAutoFocus;
    const wasOpenRef = react.useRef(false);
    react.useEffect(() => {
      const wasOpen = wasOpenRef.current;
      wasOpenRef.current = context.open;
      if (!wasOpen && context.open) {
        contentRef.current?.focus();
      } else if (wasOpen && !context.open) {
        const event = {
          defaultPrevented: false,
          preventDefault() {
            this.defaultPrevented = true;
          },
        };
        callbackRef.current?.(event);
      }
    });
    if (!context.open) return null;
    return react.createElement(
      'div',
      { 'data-testid': 'dialog-content', tabIndex: -1, ref: contentRef },
      children
    );
  };

  const DialogClose = ({ children }: { children: ReactElement<{ onClick?: () => void }> }) => {
    const context = react.useContext(DialogContext);
    return react.cloneElement(children, { onClick: () => context.onOpenChange?.(false) });
  };

  return {
    Dialog,
    DialogClose,
    DialogContent,
    DialogDescription: block('p'),
    DialogFooter: block('div'),
    DialogHeader: block('div'),
    DialogTitle: block('h2'),
  };
});

jest.mock('sonner', () => ({
  toast: { success: jest.fn(), error: jest.fn() },
}));

jest.mock('@/hooks/useCloudAgentEnvironments', () => ({
  ...jest.requireActual<typeof EnvironmentHooks>('@/hooks/useCloudAgentEnvironments'),
  useCloudAgentEnvironment: () => ({ data: mockEnvironment, isLoading: false, isError: false }),
  useCloudAgentEnvironmentMutations: () => ({
    createEnvironment: { isPending: false, mutateAsync: async () => undefined },
    updateEnvironment: { isPending: false, mutateAsync: async () => undefined },
    deleteEnvironment: { isPending: false, mutateAsync: async () => undefined },
  }),
  useCloudAgentEnvironmentsForOwner: () => ({
    data: mockEnvironments,
    isLoading: false,
    isError: false,
  }),
  useEnvironmentBuildStatus: () => ({ data: undefined }),
}));

jest.mock('@/hooks/useEnvironmentRepositoryChoices', () => ({
  useEnvironmentRepositoryChoices: () => [],
  useEnvironmentRepositoryChoicesState: () => ({
    choices: [],
    isLoading: false,
    isError: false,
  }),
}));

jest.mock('@/components/ui/popover', () => {
  const react = jest.requireActual<typeof React>('react');
  type PopoverContextValue = { open: boolean; onOpenChange?: (open: boolean) => void };
  const PopoverContext = react.createContext<PopoverContextValue>({ open: false });

  const Popover = ({
    open: controlledOpen,
    onOpenChange,
    children,
  }: {
    open?: boolean;
    onOpenChange?: (open: boolean) => void;
    children?: ReactNode;
  }) => {
    const [uncontrolledOpen, setUncontrolledOpen] = react.useState(false);
    const open = controlledOpen ?? uncontrolledOpen;
    return react.createElement(
      PopoverContext.Provider,
      {
        value: {
          open,
          onOpenChange: next => {
            if (controlledOpen === undefined) setUncontrolledOpen(next);
            onOpenChange?.(next);
          },
        },
      },
      children
    );
  };

  const PopoverTrigger = ({ children }: { children: ReactElement<{ onClick?: () => void }> }) => {
    const context = react.useContext(PopoverContext);
    return react.cloneElement(children, {
      onClick: () => context.onOpenChange?.(!context.open),
    });
  };

  const PopoverContent = ({
    children,
    onCloseAutoFocus,
  }: {
    children?: ReactNode;
    onCloseAutoFocus?: (event: { defaultPrevented: boolean; preventDefault: () => void }) => void;
  }) => {
    const context = react.useContext(PopoverContext);
    const callbackRef = react.useRef(onCloseAutoFocus);
    callbackRef.current = onCloseAutoFocus;
    const wasOpenRef = react.useRef(false);
    react.useEffect(() => {
      const wasOpen = wasOpenRef.current;
      wasOpenRef.current = context.open;
      if (wasOpen && !context.open) {
        const event = {
          defaultPrevented: false,
          preventDefault() {
            this.defaultPrevented = true;
          },
        };
        callbackRef.current?.(event);
        popoverCloseEvents().push({ defaultPrevented: event.defaultPrevented });
        if (!event.defaultPrevented) {
          const trigger = document.querySelector<HTMLElement>('[aria-label="Choose environment"]');
          trigger?.focus();
        }
      }
    });
    return context.open ? react.createElement('div', null, children) : null;
  };

  return { Popover, PopoverTrigger, PopoverContent };
});

jest.mock('@/components/ui/command', () => {
  const react = jest.requireActual<typeof React>('react');
  const content = ({ children }: { children?: ReactNode }) =>
    react.createElement('div', null, children);
  return {
    Command: content,
    CommandEmpty: content,
    CommandList: content,
    CommandItem: content,
    CommandInput: () => react.createElement('input'),
  };
});

jest.mock('@/hooks/useEnvironmentProfiles', () => ({
  useEnvironmentProfiles: () => ({
    profiles: [],
    isLoading: false,
    isError: false,
    retry: async () => undefined,
  }),
}));

jest.mock('@/hooks/useCloudAgentSettings', () => ({
  useCloudAgentSettingsCanManage: () => ({ data: { canManage: mockCanManage } }),
}));

jest.mock('@/lib/trpc/utils', () => {
  const queryOptions = () => ({ queryKey: ['mock'], queryFn: async () => undefined });
  const repositories = {
    listGitHubRepositories: { queryOptions },
    listGitLabRepositories: { queryOptions },
  };
  return {
    useTRPC: () => ({
      cloudAgentNext: repositories,
      organizations: {
        cloudAgentNext: {
          ...repositories,
          listBitbucketRepositories: { queryOptions },
        },
      },
    }),
  };
});

jest.mock('@tanstack/react-query', () => ({
  useQuery: () => ({ data: undefined, isPending: false, isError: false }),
}));

jest.mock('./EnvironmentSandboxField', () => {
  const react = jest.requireActual<typeof React>('react');
  return {
    EnvironmentSandboxField: ({ disabled }: { disabled: boolean }) =>
      react.createElement('div', {
        'data-testid': 'sandbox-field',
        'data-disabled': String(disabled),
      }),
  };
});

jest.mock('./EnvironmentBuildPanel', () => {
  const react = jest.requireActual<typeof React>('react');
  return {
    EnvironmentBuildPanel: ({ active }: { active?: boolean }) =>
      react.createElement('div', { 'data-testid': 'build-panel', 'data-active': String(active) }),
    useEnvironmentBuildControl: () => ({
      isPending: false,
      start: () => undefined,
      cancel: () => undefined,
    }),
  };
});

jest.mock('./EnvironmentDeleteDialog', () => {
  const react = jest.requireActual<typeof React>('react');
  return {
    EnvironmentDeleteDialog: () =>
      react.createElement('div', { 'data-testid': 'delete-environment' }),
  };
});

type PopoverCloseEvent = { defaultPrevented: boolean };

function popoverCloseEvents(): PopoverCloseEvent[] {
  return (globalThis as { __popoverCloseEvents?: PopoverCloseEvent[] }).__popoverCloseEvents ?? [];
}

const { RepositoryEnvironmentChip } = require('./RepositoryEnvironmentChip') as {
  RepositoryEnvironmentChip: React.ComponentType<{
    repository: { platform: 'github'; fullName: string };
    repositoryLabel: string;
    environment: EnvironmentSummary | null;
    environments: EnvironmentSummary[];
    onChooseEnvironment: (environmentId: string) => void;
  }>;
};
const { EnvironmentDialog } = require('./EnvironmentDialog') as typeof EnvironmentDialogComponents;

const environment = {
  id: 'env-1',
  name: 'Kilo Environment',
  platform: 'github',
  repoFullName: 'Kilo-Org/kilocode',
  gitlabCloneUrl: null,
  bitbucketWorkspaceUuid: null,
  bitbucketRepositoryUuid: null,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
  plainVarCount: 1,
  secretCount: 1,
  commandCount: 1,
  configurationRevision: 1,
  sandboxAllocation: null,
} satisfies EnvironmentSummary;

const environmentDetail: EnvironmentResponse = {
  id: environment.id,
  name: environment.name,
  platform: environment.platform,
  repoFullName: environment.repoFullName,
  gitlabCloneUrl: environment.gitlabCloneUrl,
  bitbucketWorkspaceUuid: environment.bitbucketWorkspaceUuid,
  bitbucketRepositoryUuid: environment.bitbucketRepositoryUuid,
  createdAt: environment.createdAt,
  updatedAt: environment.updatedAt,
  plainVars: [],
  commands: [],
  startCommands: [],
  configurationRevision: environment.configurationRevision,
  sandboxAllocation: environment.sandboxAllocation,
  egressMode: null,
  egressAllowlist: null,
  egressRequiredHosts: [],
  isDraft: false,
  secretKeys: [],
};

beforeEach(() => {
  mockCanManage = true;
  mockEnvironment = environmentDetail;
  mockEnvironments = [environment];
  (globalThis as { __popoverCloseEvents?: PopoverCloseEvent[] }).__popoverCloseEvents = [];
});

afterEach(() => {
  jest.clearAllMocks();
});

function focusableFocus() {
  const focused: Element[] = [];
  Object.defineProperty(document, 'activeElement', {
    configurable: true,
    get: () => focused.at(-1) ?? document.body,
  });
  Object.defineProperty(window.HTMLElement.prototype, 'focus', {
    configurable: true,
    value(this: Element) {
      focused.push(this);
    },
  });
  return focused;
}

function installTestDom() {
  return installLinkedomDom({
    location: new URL('https://example.test/'),
    setTimeout,
    clearTimeout,
  });
}

function mountDom(element: ReactElement) {
  const dom = installTestDom();
  focusableFocus();
  const container = dom.container;
  const { createRoot } = require('react-dom/client') as { createRoot: typeof createReactRoot };
  let root!: Root;
  act(() => {
    root = createRoot(container);
    root.render(element);
  });
  return {
    container,
    rerender: (next: ReactElement) => act(() => root.render(next)),
    cleanup: () => {
      act(() => root.unmount());
      dom.cleanup();
    },
  };
}

function chipElement() {
  return React.createElement(RepositoryEnvironmentChip, {
    repository: { platform: 'github', fullName: environment.repoFullName },
    repositoryLabel: environment.repoFullName,
    environment,
    environments: [environment],
    onChooseEnvironment: () => {},
  });
}

describe('RepositoryEnvironmentChip focus return', () => {
  test('restores focus to the chip after closing the dialog opened from the popover', async () => {
    const mounted = mountDom(chipElement());
    try {
      const trigger = mounted.container.querySelector<HTMLButtonElement>(
        '[aria-label="Choose environment"]'
      );
      if (!trigger) throw new Error('chip trigger missing');
      act(() => trigger.focus());
      click(trigger);

      const edit = findButton(mounted.container, 'Edit environment');
      expect(edit).toBeDefined();
      click(edit);

      await flushLazy();
      const content = mounted.container.querySelector('[data-testid="dialog-content"]');
      expect(content).not.toBeNull();

      clickButton(content!, 'Cancel');
      await flushLazy();

      expect(mounted.container.querySelector('[data-testid="dialog-content"]')).toBeNull();
      expect(document.activeElement).toBe(trigger);

      expect(popoverCloseEvents().at(-1)?.defaultPrevented).toBe(true);
    } finally {
      mounted.cleanup();
    }
  });

  test('keeps popover focus return enabled when the popover closes normally', async () => {
    const mounted = mountDom(chipElement());
    try {
      const trigger = mounted.container.querySelector<HTMLButtonElement>(
        '[aria-label="Choose environment"]'
      );
      if (!trigger) throw new Error('chip trigger missing');
      act(() => trigger.focus());
      click(trigger);
      click(trigger);

      expect(popoverCloseEvents().at(-1)?.defaultPrevented).toBe(false);
      expect(document.activeElement).toBe(trigger);
    } finally {
      mounted.cleanup();
    }
  });

  test('restores focus to the Set up environment chip after closing its dialog', async () => {
    mockEnvironments = [];
    const mounted = mountDom(
      React.createElement(RepositoryEnvironmentChip, {
        repository: { platform: 'github', fullName: environment.repoFullName },
        repositoryLabel: environment.repoFullName,
        environment: null,
        environments: [],
        onChooseEnvironment: () => {},
      })
    );
    try {
      const trigger = mounted.container.querySelector<HTMLButtonElement>(
        '[aria-label="Set up environment"]'
      );
      if (!trigger) throw new Error('set up trigger missing');
      act(() => trigger.focus());
      click(trigger);

      await flushLazy();
      const content = mounted.container.querySelector('[data-testid="dialog-content"]');
      expect(content).not.toBeNull();
      clickButton(content!, 'Cancel');
      await flushLazy();

      expect(mounted.container.querySelector('[data-testid="dialog-content"]')).toBeNull();
      expect(document.activeElement).toBe(trigger);
    } finally {
      mounted.cleanup();
    }
  });

  test('EnvironmentDialog forwards onCloseAutoFocus to its dialog content', () => {
    const dom = installTestDom();
    const focused: Element[] = [];
    Object.defineProperty(document, 'activeElement', {
      configurable: true,
      get: () => focused.at(-1) ?? document.body,
    });
    Object.defineProperty(window.HTMLElement.prototype, 'focus', {
      configurable: true,
      value(this: Element) {
        focused.push(this);
      },
    });
    const { createRoot } = require('react-dom/client') as { createRoot: typeof createReactRoot };
    let root!: Root;
    const onCloseAutoFocus = jest.fn();
    const element = (open: boolean) =>
      React.createElement(EnvironmentDialog, {
        open,
        onOpenChange: () => {},
        repository: { platform: 'github', fullName: environment.repoFullName },
        environmentId: environment.id,
        canManage: true,
        onSaved: () => {},
        onDeleted: () => {},
        onCloseAutoFocus,
      });
    try {
      act(() => {
        root = createRoot(dom.container);
        root.render(element(true));
      });
      act(() => root.render(element(false)));
      expect(onCloseAutoFocus).toHaveBeenCalledTimes(1);
    } finally {
      act(() => root.unmount());
      dom.cleanup();
    }
  });
});
