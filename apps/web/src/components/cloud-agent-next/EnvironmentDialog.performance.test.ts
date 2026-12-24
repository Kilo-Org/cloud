/* eslint-disable @typescript-eslint/no-require-imports, @typescript-eslint/no-var-requires -- @swc/jest does not hoist `jest.mock` above imports, so mocked modules are required after the mocks register. */
import { act } from 'react';
import * as React from 'react';
import type { ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { createRequire } from 'node:module';
import type { EnvironmentResponse } from '@kilocode/cloud-agent-profile';
import type { SetupRunResponse } from '@/lib/cloud-agent/environment-setup/response';
import type * as EnvironmentVariablesModule from './environment-variables';
import type * as EnvironmentSetupSecretsModule from './environment-setup-secrets';
import type * as NetworkSecretsFormModule from './network-secrets-form';
import type * as EnvironmentProfileImpactModule from './environment-profile-impact';
import type * as EnvironmentDialogModule from './EnvironmentDialog';
import type * as UseEnvironmentProfilesModule from '@/hooks/useEnvironmentProfiles';
import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals';

Object.assign(globalThis, { React });

let mockEnvironment: EnvironmentResponse;
let mockProfiles: Array<{ id: string; isDefault?: boolean }>;
let mockBindings: Array<{ platform: string; repoFullName: string; profileId: string }>;
let mockBaseProfile: { id: string; name: string; vars: Array<{ key: string; value?: string }> };
let mockTopProfile: { id: string; name: string; vars: Array<{ key: string; value?: string }> };

jest.mock('@/hooks/useEnvironmentSetupRuns', () => ({
  useEnvironmentSetupEnabled: () => ({ data: { enabled: false, canStart: false } }),
  useEnvironmentSetupRunsForEnvironment: () => ({ data: [] }),
  useEnvironmentSetupRunMutations: () => ({
    resolveSecretRequests: { isPending: false, mutateAsync: jest.fn() },
  }),
}));

jest.mock('@/hooks/useCloudAgentEnvironments', () => ({
  useCloudAgentEnvironment: () => ({
    data: mockEnvironment,
    isLoading: false,
    isError: false,
    refetch: async () => undefined,
  }),
  useCloudAgentEnvironmentMutations: () => ({
    createEnvironment: { isPending: false, mutateAsync: async () => undefined },
    updateEnvironment: { isPending: false, mutateAsync: async () => undefined },
    deleteEnvironment: { isPending: false, mutateAsync: async () => undefined },
  }),
}));

jest.mock('@/hooks/useCloudAgentProfiles', () => ({
  useProfileMetadata: () => ({
    data: mockProfiles,
    isPending: false,
    isError: false,
    refetch: async () => undefined,
  }),
  useCombinedProfileMetadata: () => ({
    data: undefined,
    isPending: false,
    isError: false,
    refetch: async () => undefined,
  }),
  useProfiles: () => ({
    data: mockProfiles,
    isPending: false,
    isError: false,
    refetch: async () => undefined,
  }),
  useCombinedProfiles: () => ({
    data: undefined,
    isPending: false,
    isError: false,
    refetch: async () => undefined,
  }),
  useRepoBindings: () => ({
    data: mockBindings,
    isPending: false,
    isError: false,
    refetch: async () => undefined,
  }),
  useProfile: (profileId: string) => ({
    data: profileId === 'base' ? mockBaseProfile : profileId === 'top' ? mockTopProfile : undefined,
    isPending: false,
    isError: false,
    refetch: async () => undefined,
  }),
}));

jest.mock('./environment-variables', () => {
  const actual = jest.requireActual<typeof EnvironmentVariablesModule>('./environment-variables');
  return {
    ...actual,
    buildEnvironmentVariableChanges: jest.fn(actual.buildEnvironmentVariableChanges),
  };
});

jest.mock('./environment-setup-secrets', () => {
  const actual = jest.requireActual<typeof EnvironmentSetupSecretsModule>(
    './environment-setup-secrets'
  );
  return {
    ...actual,
    omitUnresolvedSeededSecrets: jest.fn(actual.omitUnresolvedSeededSecrets),
  };
});

jest.mock('./network-secrets-form', () => {
  const actual = jest.requireActual<typeof NetworkSecretsFormModule>('./network-secrets-form');
  return {
    ...actual,
    buildNetworkSecretChanges: jest.fn(actual.buildNetworkSecretChanges),
  };
});

jest.mock('./environment-profile-impact', () => {
  const actual = jest.requireActual<typeof EnvironmentProfileImpactModule>(
    './environment-profile-impact'
  );
  return {
    ...actual,
    describeEnvironmentProfileImpact: jest.fn(actual.describeEnvironmentProfileImpact),
  };
});

jest.mock('@/components/ui/dialog', () => {
  const react = jest.requireActual<typeof React>('react');
  const block =
    (tag: string) =>
    ({ children, className }: { children?: ReactNode; className?: string }) =>
      react.createElement(tag, { className }, children);
  return {
    Dialog: ({ children }: { children?: ReactNode }) =>
      react.createElement(react.Fragment, null, children),
    DialogClose: ({ children }: { children?: ReactNode }) =>
      react.createElement(react.Fragment, null, children),
    DialogContent: ({ children }: { children?: ReactNode }) =>
      react.createElement('div', { 'data-testid': 'dialog-content' }, children),
    DialogDescription: block('p'),
    DialogFooter: block('div'),
    DialogHeader: block('div'),
    DialogTitle: block('h2'),
  };
});

jest.mock('sonner', () => ({
  toast: { success: jest.fn(), error: jest.fn() },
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
  const content = ({ children }: { children?: ReactNode }) =>
    react.createElement(react.Fragment, null, children);
  return { Popover: content, PopoverTrigger: content, PopoverContent: content };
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

jest.mock('./EnvironmentSandboxField', () => {
  const react = jest.requireActual<typeof React>('react');
  return {
    EnvironmentSandboxField: () => react.createElement('div', { 'data-testid': 'sandbox-field' }),
  };
});

jest.mock('./EnvironmentBuildPanel', () => {
  const react = jest.requireActual<typeof React>('react');
  return {
    EnvironmentBuildPanel: () => react.createElement('div', { 'data-testid': 'build-panel' }),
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
    EnvironmentDeleteDialog: () => react.createElement('div', { 'data-testid': 'delete' }),
  };
});

jest.mock('./EnvironmentAgentUpdateButton', () => {
  const react = jest.requireActual<typeof React>('react');
  return { EnvironmentAgentUpdateButton: () => react.createElement(react.Fragment, null) };
});

jest.mock('./EnvironmentSecretRequestList', () => {
  const react = jest.requireActual<typeof React>('react');
  return {
    EnvironmentSecretRequestList: ({
      run,
      skipped,
      onSkippedChange,
    }: {
      run: SetupRunResponse;
      skipped: string[];
      onSkippedChange: (keys: string[]) => void;
    }) => {
      const key = run.secretRequests[0]?.key ?? '';
      return react.createElement(
        'button',
        {
          type: 'button',
          'data-testid': 'toggle-skip',
          onClick: () => onSkippedChange(skipped.includes(key) ? [] : [key]),
        },
        'toggle skip'
      );
    },
  };
});

jest.mock('./EnvironmentScriptsEditor', () => {
  const react = jest.requireActual<typeof React>('react');
  return {
    EnvironmentScriptsEditor: ({
      script,
      onChange,
    }: {
      script: string;
      onChange: (script: string) => void;
    }) =>
      react.createElement(
        'button',
        {
          type: 'button',
          'data-testid': 'edit-script',
          onClick: () => onChange(`${script}\necho changed`),
        },
        'edit script'
      ),
  };
});

jest.mock('./EnvironmentVariablesEditor', () => {
  const react = jest.requireActual<typeof React>('react');
  return {
    EnvironmentVariablesEditor: ({
      text,
      onChange,
      error,
    }: {
      text: string;
      onChange: (text: string) => void;
      error: string | null;
    }) =>
      react.createElement(
        'div',
        null,
        react.createElement('pre', { 'data-testid': 'variables-text' }, text),
        error &&
          react.createElement('p', { 'data-testid': 'variables-error', role: 'alert' }, error),
        react.createElement(
          'button',
          {
            type: 'button',
            'data-testid': 'append-variable',
            onClick: () => onChange(`${text}\nNEW_VAR=entered-value`),
          },
          'append variable'
        ),
        react.createElement(
          'button',
          {
            type: 'button',
            'data-testid': 'break-variables',
            onClick: () => onChange('BROKEN LINE'),
          },
          'break variables'
        )
      ),
  };
});

jest.mock('./NetworkSecretsEditor', () => {
  const react = jest.requireActual<typeof React>('react');
  return {
    NetworkSecretsEditor: ({
      value,
      onChange,
      form,
      onFormChange,
    }: {
      value: Array<{ key: string; allowedHosts: string[]; locations: string[]; value?: string }>;
      onChange: (value: unknown[]) => void;
      form: { key: string };
      onFormChange: (form: unknown) => void;
    }) =>
      react.createElement(
        'div',
        null,
        react.createElement(
          'button',
          {
            type: 'button',
            'data-testid': 'edit-network-form',
            onClick: () =>
              onFormChange({
                key: form.key ? `${form.key}x` : 'PENDING_TOKEN',
                secret: '',
                domains: '',
                replacing: false,
              }),
          },
          'edit network form'
        ),
        react.createElement(
          'button',
          {
            type: 'button',
            'data-testid': 'add-network-secret',
            onClick: () =>
              onChange([
                ...value,
                {
                  key: 'NET_TOKEN',
                  allowedHosts: ['example.com'],
                  locations: ['header'],
                  value: 'synthetic-network-secret',
                },
              ]),
          },
          'add network secret'
        )
      ),
  };
});

type LinkedomModule = {
  parseHTML: (html: string) => {
    window: typeof globalThis & {
      HTMLElement: typeof HTMLElement;
      Element: typeof Element;
      Node: typeof Node;
      Text: typeof Text;
      Comment: typeof Comment;
      DocumentFragment: typeof DocumentFragment;
      Document: typeof Document;
      SVGElement: typeof SVGElement;
      Event: typeof Event;
      CustomEvent: typeof CustomEvent;
      navigator: Navigator;
    };
    document: Document;
  };
};

const requireFromHere = createRequire(__filename);

function loadLinkedom(): LinkedomModule {
  const requireFromNext = createRequire(requireFromHere.resolve('next/package.json'));
  return requireFromNext('linkedom') as LinkedomModule;
}

function installLinkedomDom(): { cleanup: () => void; container: HTMLElement } {
  const { parseHTML } = loadLinkedom();
  const { window, document } = parseHTML(
    '<!doctype html><html><body><div id="root"></div></body></html>'
  );
  const previous = {
    window: globalThis.window,
    document: globalThis.document,
    HTMLElement: globalThis.HTMLElement,
    Element: globalThis.Element,
    Node: globalThis.Node,
    Text: globalThis.Text,
    Comment: globalThis.Comment,
    DocumentFragment: globalThis.DocumentFragment,
    Document: globalThis.Document,
    SVGElement: globalThis.SVGElement,
    Event: globalThis.Event,
    CustomEvent: globalThis.CustomEvent,
    navigator: globalThis.navigator,
    requestAnimationFrame: globalThis.requestAnimationFrame,
    cancelAnimationFrame: globalThis.cancelAnimationFrame,
    getComputedStyle: globalThis.getComputedStyle,
    IS_REACT_ACT_ENVIRONMENT: (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean })
      .IS_REACT_ACT_ENVIRONMENT,
  };
  Object.assign(globalThis, {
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
    getComputedStyle: (() => ({ animationName: 'none' })) as unknown as typeof getComputedStyle,
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  const container = document.getElementById('root');
  if (!container) throw new Error('linkedom root missing');
  return {
    container: container as unknown as HTMLElement,
    cleanup: () => {
      Object.assign(globalThis, previous);
    },
  };
}

function mount(element: React.ReactElement): {
  container: HTMLElement;
  rerender: (element: React.ReactElement) => void;
  cleanup: () => void;
} {
  const dom = installLinkedomDom();
  let root!: Root;
  act(() => {
    root = createRoot(dom.container);
    root.render(element);
  });
  return {
    container: dom.container,
    rerender: element => act(() => root.render(element)),
    cleanup: () => {
      act(() => {
        root.unmount();
      });
      dom.cleanup();
    },
  };
}

function dialogContent(container: HTMLElement): HTMLElement {
  const content = container.querySelector<HTMLElement>('[data-testid="dialog-content"]');
  if (!content) throw new Error('dialog content not found');
  return content;
}

function findButton(container: ParentNode, text: string): HTMLButtonElement | undefined {
  return Array.from(container.querySelectorAll('button')).find(button =>
    button.textContent?.includes(text)
  ) as HTMLButtonElement | undefined;
}

function click(element: Element | null | undefined): void {
  if (!element) throw new Error('element not found');
  act(() => {
    (element as HTMLElement).click();
  });
}

function clickButton(container: ParentNode, text: string): void {
  const button = findButton(container, text);
  if (!button) throw new Error(`button not found: ${text}`);
  click(button);
}

function clickTestId(container: ParentNode, testId: string): void {
  const element = container.querySelector(`[data-testid="${testId}"]`);
  if (!element) throw new Error(`test id not found: ${testId}`);
  click(element);
}

const createdAt = '2026-01-01T00:00:00.000Z';
const environmentDetail: EnvironmentResponse = {
  id: 'env-1',
  name: 'Kilo Environment',
  platform: 'github',
  repoFullName: 'Kilo-Org/kilocode',
  gitlabCloneUrl: null,
  bitbucketWorkspaceUuid: null,
  bitbucketRepositoryUuid: null,
  createdAt,
  updatedAt: createdAt,
  plainVars: [
    {
      key: 'NODE_ENV',
      value: 'production',
      createdAt,
      updatedAt: createdAt,
    },
  ],
  commands: ['pnpm install'],
  startCommands: [],
  configurationRevision: 1,
  sandboxAllocation: null,
  egressMode: null,
  egressAllowlist: null,
  egressRequiredHosts: [],
  isDraft: false,
  secretKeys: ['API_KEY'],
};

const baseProfile = {
  id: 'base',
  name: 'Repo profile',
  vars: [{ key: 'NEW_VAR', value: 'profile-value' }],
};
const topProfile = {
  id: 'top',
  name: 'Personal profile',
  vars: [{ key: 'NET_TOKEN', value: 'top-profile-value' }],
};

beforeEach(() => {
  jest.clearAllMocks();
  mockEnvironment = environmentDetail;
  mockProfiles = [{ id: 'top', isDefault: true }];
  mockBindings = [{ platform: 'github', repoFullName: 'Kilo-Org/kilocode', profileId: 'base' }];
  mockBaseProfile = baseProfile;
  mockTopProfile = topProfile;
});

afterEach(() => {
  jest.clearAllMocks();
});

const { EnvironmentDialog } = require('./EnvironmentDialog') as typeof EnvironmentDialogModule;
const { useEnvironmentProfiles } =
  require('@/hooks/useEnvironmentProfiles') as typeof UseEnvironmentProfilesModule;
const environmentVariables =
  require('./environment-variables') as typeof EnvironmentVariablesModule;
const environmentSetupSecrets =
  require('./environment-setup-secrets') as typeof EnvironmentSetupSecretsModule;
const networkSecretsForm = require('./network-secrets-form') as typeof NetworkSecretsFormModule;
const environmentProfileImpact =
  require('./environment-profile-impact') as typeof EnvironmentProfileImpactModule;

const buildEnvironmentVariableChanges = jest.mocked(
  environmentVariables.buildEnvironmentVariableChanges
);
const omitUnresolvedSeededSecrets = jest.mocked(
  environmentSetupSecrets.omitUnresolvedSeededSecrets
);
const buildNetworkSecretChanges = jest.mocked(networkSecretsForm.buildNetworkSecretChanges);
const describeEnvironmentProfileImpact = jest.mocked(
  environmentProfileImpact.describeEnvironmentProfileImpact
);

function dialogElement(setupRun?: SetupRunResponse, initialPage?: 'variables') {
  return React.createElement(EnvironmentDialog, {
    open: true,
    onOpenChange: () => {},
    environmentId: environmentDetail.id,
    repository: undefined,
    canManage: true,
    initialPage,
    setupRun,
    onSaved: () => {},
    onDeleted: () => {},
  });
}

describe('environment editor parsing and profile impact work', () => {
  test('unrelated edits do not recompute variables, network secrets, or profile impact', () => {
    const mounted = mount(dialogElement());
    try {
      const content = () => dialogContent(mounted.container);
      expect(buildEnvironmentVariableChanges).toHaveBeenCalledTimes(1);
      expect(omitUnresolvedSeededSecrets).not.toHaveBeenCalled();
      expect(buildNetworkSecretChanges).toHaveBeenCalledTimes(1);
      expect(describeEnvironmentProfileImpact).toHaveBeenCalledTimes(1);

      buildEnvironmentVariableChanges.mockClear();
      omitUnresolvedSeededSecrets.mockClear();
      buildNetworkSecretChanges.mockClear();
      describeEnvironmentProfileImpact.mockClear();

      clickButton(content(), 'Snapshot build script');
      clickTestId(content(), 'edit-script');
      click(content().querySelector('[aria-label="Back to environment"]'));
      clickButton(content(), 'Workspace start script');
      clickTestId(content(), 'edit-script');
      click(content().querySelector('[aria-label="Back to environment"]'));
      clickButton(content(), 'Network secrets');
      clickTestId(content(), 'edit-network-form');
      click(content().querySelector('[aria-label="Back to environment"]'));

      expect(buildEnvironmentVariableChanges).not.toHaveBeenCalled();
      expect(omitUnresolvedSeededSecrets).not.toHaveBeenCalled();
      expect(buildNetworkSecretChanges).not.toHaveBeenCalled();
      expect(describeEnvironmentProfileImpact).not.toHaveBeenCalled();
      expect(content().textContent).not.toContain('Repo profile');
      expect(content().textContent).not.toContain('Personal profile');

      clickButton(content(), 'Environment variables');
      expect(buildEnvironmentVariableChanges).not.toHaveBeenCalled();
      expect(buildNetworkSecretChanges).not.toHaveBeenCalled();
      expect(describeEnvironmentProfileImpact).not.toHaveBeenCalled();

      clickTestId(content(), 'append-variable');
      expect(buildEnvironmentVariableChanges).toHaveBeenCalledTimes(1);
      expect(omitUnresolvedSeededSecrets).not.toHaveBeenCalled();
      expect(buildNetworkSecretChanges).not.toHaveBeenCalled();
      expect(describeEnvironmentProfileImpact).toHaveBeenCalledTimes(1);
      expect(content().textContent).toContain('Repo profile');

      buildEnvironmentVariableChanges.mockClear();
      describeEnvironmentProfileImpact.mockClear();

      clickTestId(content(), 'break-variables');
      expect(buildEnvironmentVariableChanges).toHaveBeenCalledTimes(1);
      expect(buildNetworkSecretChanges).not.toHaveBeenCalled();
      expect(describeEnvironmentProfileImpact).toHaveBeenCalledTimes(1);
      expect(content().querySelector('[data-testid="variables-error"]')?.textContent).toBe(
        'Line 1: use KEY=value.'
      );

      buildEnvironmentVariableChanges.mockClear();
      buildNetworkSecretChanges.mockClear();
      describeEnvironmentProfileImpact.mockClear();

      click(content().querySelector('[aria-label="Back to environment"]'));
      clickButton(content(), 'Network secrets');
      expect(buildNetworkSecretChanges).not.toHaveBeenCalled();
      expect(buildEnvironmentVariableChanges).not.toHaveBeenCalled();
      expect(describeEnvironmentProfileImpact).not.toHaveBeenCalled();

      clickTestId(content(), 'add-network-secret');
      expect(buildNetworkSecretChanges).toHaveBeenCalledTimes(1);
      expect(buildEnvironmentVariableChanges).not.toHaveBeenCalled();
      expect(omitUnresolvedSeededSecrets).not.toHaveBeenCalled();
      expect(describeEnvironmentProfileImpact).toHaveBeenCalledTimes(1);
      expect(content().textContent).toContain('Personal profile');
    } finally {
      mounted.cleanup();
    }
  });

  test('seeded setup secrets are omitted only when seeded keys exist', () => {
    const setupRun = {
      id: 'run-1',
      environmentName: 'Kilo Environment',
      secretRequests: [
        {
          key: 'FIRST',
          state: 'pending',
          reason: 'Required for setup',
          references: [],
          highPrivilege: false,
          requestedAt: createdAt,
        },
      ],
    } as unknown as SetupRunResponse;
    const mounted = mount(dialogElement(setupRun, 'variables'));
    try {
      const content = () => dialogContent(mounted.container);
      expect(omitUnresolvedSeededSecrets).toHaveBeenCalledTimes(1);
      expect(buildEnvironmentVariableChanges).toHaveBeenCalledTimes(1);
      expect(buildNetworkSecretChanges).toHaveBeenCalledTimes(1);
      expect(describeEnvironmentProfileImpact).toHaveBeenCalledTimes(1);
      expect(content().querySelector('[data-testid="variables-text"]')?.textContent).toContain(
        'FIRST='
      );

      omitUnresolvedSeededSecrets.mockClear();
      buildEnvironmentVariableChanges.mockClear();
      buildNetworkSecretChanges.mockClear();
      describeEnvironmentProfileImpact.mockClear();

      clickTestId(content(), 'toggle-skip');
      expect(omitUnresolvedSeededSecrets).toHaveBeenCalledTimes(1);
      expect(omitUnresolvedSeededSecrets).toHaveBeenLastCalledWith(
        expect.any(String),
        ['FIRST'],
        ['FIRST']
      );
      expect(buildEnvironmentVariableChanges).toHaveBeenCalledTimes(1);
      expect(buildEnvironmentVariableChanges.mock.calls[0]?.[0]).not.toContain('FIRST=');
      expect(buildNetworkSecretChanges).not.toHaveBeenCalled();
      expect(describeEnvironmentProfileImpact).toHaveBeenCalledTimes(1);
    } finally {
      mounted.cleanup();
    }
  });

  test('useEnvironmentProfiles keeps profile identity until a profile query changes', () => {
    const snapshots: unknown[] = [];
    function Probe({ tick }: { tick: number }) {
      const { profiles } = useEnvironmentProfiles({
        repository: { platform: 'github', fullName: 'Kilo-Org/kilocode' },
      });
      snapshots.push(profiles);
      return React.createElement('div', null, tick);
    }
    const mounted = mount(React.createElement(Probe, { tick: 0 }));
    try {
      const first = snapshots[snapshots.length - 1];
      expect(first).toEqual([baseProfile, topProfile]);

      mounted.rerender(React.createElement(Probe, { tick: 1 }));
      expect(snapshots[snapshots.length - 1]).toBe(first);

      mockTopProfile = {
        ...topProfile,
        name: 'Updated profile',
        vars: [{ key: 'NET_TOKEN', value: 'updated' }],
      };
      mounted.rerender(React.createElement(Probe, { tick: 2 }));
      const afterTopChange = snapshots[snapshots.length - 1];
      expect(afterTopChange).not.toBe(first);
      expect(afterTopChange).toEqual([baseProfile, mockTopProfile]);

      mockBaseProfile = {
        ...baseProfile,
        vars: [{ key: 'ANOTHER_VAR', value: 'updated' }],
      };
      mounted.rerender(React.createElement(Probe, { tick: 3 }));
      const afterBaseChange = snapshots[snapshots.length - 1];
      expect(afterBaseChange).not.toBe(afterTopChange);
      expect(afterBaseChange).toEqual([mockBaseProfile, mockTopProfile]);
    } finally {
      mounted.cleanup();
    }
  });
});
