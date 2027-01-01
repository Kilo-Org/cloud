/* eslint-disable @typescript-eslint/no-require-imports, @typescript-eslint/no-var-requires -- @swc/jest does not hoist `jest.mock` above imports, so mocked modules are required after the mocks register. */
import * as React from 'react';
import { act } from 'react';
import type { ReactNode } from 'react';
import type { EnvironmentResponse } from '@kilocode/cloud-agent-profile';
import type { SetupRunResponse } from '@/lib/cloud-agent/environment-setup/response';
import type * as EnvironmentVariablesModule from './environment-variables';
import type * as EnvironmentSetupSecretsModule from './environment-setup-secrets';
import type * as NetworkSecretsFormModule from './network-secrets-form';
import type * as EnvironmentProfileImpactModule from './environment-profile-impact';
import type * as EnvironmentDialogModule from './EnvironmentDialog';
import type * as UseEnvironmentProfilesModule from '@/hooks/useEnvironmentProfiles';
import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals';
import { click, clickButton, mount } from './linkedom-test-utils';

Object.assign(globalThis, { React });

let mockEnvironment: EnvironmentResponse;
let mockProfiles: Array<{ id: string; name: string; isDefault?: boolean }>;
let mockBindings: Array<{ platform: string; repoFullName: string; profileId: string }>;
let mockBaseProfile: { id: string; name: string; vars: Array<{ key: string; value?: string }> };
let mockTopProfile: { id: string; name: string; vars: Array<{ key: string; value?: string }> };
let mockUpdatePayload: Record<string, unknown> | undefined;
let mockBrowserViewer: { status: string; kiloUserId?: string } = { status: 'loading' };
let mockUtsStatus: {
  viewerAttempt: string | null;
  viewerSession: string | null;
} | null = null;
const mockUpdateEnvironment = jest.fn(async (input: Record<string, unknown>) => {
  mockUpdatePayload = input;
  return { configurationRevision: 2 };
});

jest.mock('@/components/auth/UtsSessionProvider', () => ({
  useBrowserViewer: () => mockBrowserViewer,
  useUtsBrowserStatus: () => mockUtsStatus,
}));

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
    updateEnvironment: { isPending: false, mutateAsync: mockUpdateEnvironment },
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
  useProfileVars: (profileId: string) => ({
    data:
      profileId === 'base'
        ? mockBaseProfile.vars
        : profileId === 'top'
          ? mockTopProfile.vars
          : undefined,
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
    EnvironmentDeleteDialog: ({ disabled }: { disabled: boolean }) =>
      react.createElement('div', {
        'data-testid': 'delete',
        'data-disabled': String(disabled),
      }),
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
      readOnly,
    }: {
      script: string;
      onChange: (script: string) => void;
      readOnly: boolean;
    }) =>
      react.createElement(
        'button',
        {
          type: 'button',
          'data-testid': 'edit-script',
          'data-readonly': String(readOnly),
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
      readOnly,
    }: {
      text: string;
      onChange: (text: string) => void;
      error: string | null;
      readOnly: boolean;
    }) =>
      react.createElement(
        'div',
        null,
        react.createElement(
          'pre',
          { 'data-testid': 'variables-text', 'data-readonly': String(readOnly) },
          text
        ),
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
        ),
        react.createElement(
          'button',
          {
            type: 'button',
            'data-testid': 'change-variable',
            onClick: () => onChange('NODE_ENV="changed"'),
          },
          'change variable'
        ),
        react.createElement(
          'button',
          {
            type: 'button',
            'data-testid': 'clear-variables',
            onClick: () => onChange(''),
          },
          'clear variables'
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
      readOnly,
    }: {
      value: Array<{ key: string; allowedHosts: string[]; locations: string[]; value?: string }>;
      onChange: (value: unknown[]) => void;
      form: { key: string };
      onFormChange: (form: unknown) => void;
      readOnly: boolean;
    }) =>
      react.createElement(
        'div',
        null,
        react.createElement(
          'pre',
          { 'data-testid': 'network-editor-state', 'data-readonly': String(readOnly) },
          JSON.stringify({ value, form })
        ),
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

function dialogContent(container: HTMLElement): HTMLElement {
  const content = container.querySelector<HTMLElement>('[data-testid="dialog-content"]');
  if (!content) throw new Error('dialog content not found');
  return content;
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
  mockUpdateEnvironment.mockClear();
  mockUpdatePayload = undefined;
  mockBrowserViewer = { status: 'loading' };
  mockUtsStatus = null;
  mockEnvironment = environmentDetail;
  mockProfiles = [
    { id: 'base', name: baseProfile.name, isDefault: false },
    { id: 'top', name: topProfile.name, isDefault: true },
  ];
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

  test('saving unchanged plaintext variables omits plainVars from the update', async () => {
    const mounted = mount(dialogElement());
    try {
      await act(async () => {
        clickButton(dialogContent(mounted.container), 'Save environment');
      });

      expect(mockUpdateEnvironment).toHaveBeenCalledTimes(1);
      expect(mockUpdatePayload).toBeDefined();
      expect(mockUpdatePayload).not.toHaveProperty('plainVars');
    } finally {
      mounted.cleanup();
    }
  });

  test('saving when a plaintext value changes into a secret sends the updated plainVars map', async () => {
    const mounted = mount(dialogElement());
    try {
      clickButton(dialogContent(mounted.container), 'Environment variables');
      clickTestId(dialogContent(mounted.container), 'change-variable');
      await act(async () => {
        clickButton(dialogContent(mounted.container), 'Save environment');
      });

      expect(mockUpdateEnvironment).toHaveBeenCalledTimes(1);
      expect(mockUpdatePayload).toMatchObject({
        plainVars: {},
        secrets: expect.arrayContaining([{ key: 'NODE_ENV', value: 'changed' }]),
      });
    } finally {
      mounted.cleanup();
    }
  });

  test('saving when a saved plaintext variable is removed sends the retained plaintext map', async () => {
    const mounted = mount(dialogElement());
    try {
      clickButton(dialogContent(mounted.container), 'Environment variables');
      clickTestId(dialogContent(mounted.container), 'clear-variables');
      await act(async () => {
        clickButton(dialogContent(mounted.container), 'Save environment');
      });

      expect(mockUpdateEnvironment).toHaveBeenCalledTimes(1);
      expect(mockUpdatePayload).toMatchObject({
        plainVars: {},
      });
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

  test('newly polled pending setup secrets are seeded without overwriting edits', () => {
    const secretRequest = (key: string) => ({
      key,
      state: 'pending' as const,
      reason: 'Required for setup',
      references: [],
      highPrivilege: false,
      requestedAt: createdAt,
    });
    const setupRun = (keys: string[]) =>
      ({
        id: 'run-1',
        environmentName: 'Kilo Environment',
        secretRequests: keys.map(secretRequest),
      }) as unknown as SetupRunResponse;
    const mounted = mount(dialogElement(setupRun(['FIRST']), 'variables'));
    try {
      const content = () => dialogContent(mounted.container);
      expect(content().querySelector('[data-testid="variables-text"]')?.textContent).toContain(
        'FIRST='
      );

      clickTestId(content(), 'append-variable');
      expect(content().querySelector('[data-testid="variables-text"]')?.textContent).toContain(
        'NEW_VAR=entered-value'
      );

      omitUnresolvedSeededSecrets.mockClear();
      mounted.rerender(dialogElement(setupRun(['FIRST', 'SECOND']), 'variables'));

      const text = content().querySelector('[data-testid="variables-text"]')?.textContent ?? '';
      expect(text).toContain('FIRST=');
      expect(text).toContain('SECOND=');
      expect(text).toContain('NEW_VAR=entered-value');
      expect(omitUnresolvedSeededSecrets).toHaveBeenLastCalledWith(
        expect.stringContaining('SECOND='),
        ['FIRST', 'SECOND'],
        []
      );
    } finally {
      mounted.cleanup();
    }
  });

  test('defers seeding newly polled pending setup secrets while variables text is invalid', () => {
    const secretRequest = (key: string) => ({
      key,
      state: 'pending' as const,
      reason: 'Required for setup',
      references: [],
      highPrivilege: false,
      requestedAt: createdAt,
    });
    const setupRun = (keys: string[]) =>
      ({
        id: 'run-1',
        environmentName: 'Kilo Environment',
        secretRequests: keys.map(secretRequest),
      }) as unknown as SetupRunResponse;
    const mounted = mount(dialogElement(setupRun(['FIRST']), 'variables'));
    try {
      const content = () => dialogContent(mounted.container);
      clickTestId(content(), 'break-variables');
      expect(content().querySelector('[data-testid="variables-text"]')?.textContent).toBe(
        'BROKEN LINE'
      );
      expect(content().querySelector('[data-testid="variables-error"]')?.textContent).toBe(
        'Line 1: use KEY=value.'
      );

      expect(() =>
        mounted.rerender(dialogElement(setupRun(['FIRST', 'SECOND']), 'variables'))
      ).not.toThrow();
      expect(content().querySelector('[data-testid="variables-text"]')?.textContent).toBe(
        'BROKEN LINE'
      );

      clickTestId(content(), 'change-variable');
      const text = content().querySelector('[data-testid="variables-text"]')?.textContent ?? '';
      expect(text).toContain('NODE_ENV="changed"');
      expect(text).toContain('SECOND=');
      expect(content().querySelector('[data-testid="variables-error"]')).toBeNull();
    } finally {
      mounted.cleanup();
    }
  });

  test('clears environment variable and network secret drafts on a peer sign-out notice', () => {
    const mounted = mount(dialogElement(undefined, 'variables'));
    try {
      const content = () => dialogContent(mounted.container);
      const editorState = () =>
        content().querySelector('[data-testid="network-editor-state"]')?.textContent ?? '';
      const dispatchStorage = (
        key: string | null,
        newValue: string | null,
        storageArea: unknown = null
      ) => {
        act(() => {
          const event = new window.Event('storage');
          Object.assign(event, { key, newValue, storageArea });
          window.dispatchEvent(event);
        });
      };

      clickTestId(content(), 'append-variable');
      expect(content().querySelector('[data-testid="variables-text"]')?.textContent).toContain(
        'NEW_VAR=entered-value'
      );
      click(content().querySelector('[aria-label="Back to environment"]'));
      clickButton(content(), 'Network secrets');
      clickTestId(content(), 'edit-network-form');
      clickTestId(content(), 'add-network-secret');
      expect(editorState()).toContain('synthetic-network-secret');

      dispatchStorage('unrelated-key', 'changed');
      dispatchStorage(
        'nextauth.message',
        JSON.stringify({ event: 'session', data: { trigger: 'signin' } })
      );
      dispatchStorage(
        'nextauth.message',
        JSON.stringify({ event: 'session', data: { trigger: 'signout' } }),
        {}
      );
      expect(editorState()).toContain('synthetic-network-secret');
      expect(editorState()).toContain('PENDING_TOKEN');

      dispatchStorage(
        'nextauth.message',
        JSON.stringify({ event: 'session', data: { trigger: 'signout' } })
      );

      expect(editorState()).not.toContain('synthetic-network-secret');
      expect(editorState()).not.toContain('PENDING_TOKEN');
      expect(editorState()).toContain('"value":[]');
      expect(
        content()
          .querySelector('[data-testid="network-editor-state"]')
          ?.getAttribute('data-readonly')
      ).toBe('true');
      expect(content().querySelector('fieldset')?.hasAttribute('disabled')).toBe(true);

      const save = Array.from(content().querySelectorAll('button')).find(
        button => button.textContent === 'Save environment'
      );
      expect(save?.disabled).toBe(true);
      click(save);
      expect(mockUpdateEnvironment).not.toHaveBeenCalled();

      click(content().querySelector('[aria-label="Back to environment"]'));
      expect(content().querySelector('[data-testid="delete"]')?.getAttribute('data-disabled')).toBe(
        'true'
      );
      clickButton(content(), 'Environment variables');
      expect(content().querySelector('[data-testid="variables-text"]')?.textContent).toBe('');
      expect(
        content().querySelector('[data-testid="variables-text"]')?.getAttribute('data-readonly')
      ).toBe('true');
    } finally {
      mounted.cleanup();
    }
  });

  test('retires drafts when the viewer identity changes without a storage notice', () => {
    const mounted = mount(dialogElement(undefined, 'variables'));
    try {
      const content = () => dialogContent(mounted.container);
      clickTestId(content(), 'append-variable');
      expect(content().querySelector('[data-testid="variables-text"]')?.textContent).toContain(
        'NEW_VAR=entered-value'
      );

      mockBrowserViewer = { status: 'authenticated', kiloUserId: 'first' };
      mockUtsStatus = { viewerAttempt: 'attempt-1', viewerSession: 'uts:first' };
      mounted.rerender(dialogElement(undefined, 'variables'));
      expect(content().querySelector('[data-testid="variables-text"]')?.textContent).toContain(
        'NEW_VAR=entered-value'
      );
      expect(content().querySelector('fieldset')?.hasAttribute('disabled')).not.toBe(true);

      mockBrowserViewer = { status: 'authenticated', kiloUserId: 'second' };
      mockUtsStatus = { viewerAttempt: 'attempt-2', viewerSession: 'uts:second' };
      mounted.rerender(dialogElement(undefined, 'variables'));

      expect(content().querySelector('[data-testid="variables-text"]')?.textContent).toBe('');
      expect(content().querySelector('fieldset')?.hasAttribute('disabled')).toBe(true);
      expect(
        content().querySelector('[data-testid="variables-text"]')?.getAttribute('data-readonly')
      ).toBe('true');
      const save = Array.from(content().querySelectorAll('button')).find(
        button => button.textContent === 'Save environment'
      );
      expect(save?.disabled).toBe(true);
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
      expect(first).toEqual([
        { id: 'base', name: 'Repo profile', vars: [{ key: 'NEW_VAR' }] },
        { id: 'top', name: 'Personal profile', vars: [{ key: 'NET_TOKEN' }] },
      ]);

      mounted.rerender(React.createElement(Probe, { tick: 1 }));
      expect(snapshots[snapshots.length - 1]).toBe(first);

      mockTopProfile = {
        ...topProfile,
        name: 'Updated profile',
        vars: [{ key: 'NET_TOKEN', value: 'updated' }],
      };
      mockProfiles = [
        { id: 'base', name: baseProfile.name, isDefault: false },
        { id: 'top', name: mockTopProfile.name, isDefault: true },
      ];
      mounted.rerender(React.createElement(Probe, { tick: 2 }));
      const afterTopChange = snapshots[snapshots.length - 1];
      expect(afterTopChange).not.toBe(first);
      expect(afterTopChange).toEqual([
        { id: 'base', name: 'Repo profile', vars: [{ key: 'NEW_VAR' }] },
        { id: 'top', name: 'Updated profile', vars: [{ key: 'NET_TOKEN' }] },
      ]);

      mockBaseProfile = {
        ...baseProfile,
        vars: [{ key: 'ANOTHER_VAR', value: 'updated' }],
      };
      mounted.rerender(React.createElement(Probe, { tick: 3 }));
      const afterBaseChange = snapshots[snapshots.length - 1];
      expect(afterBaseChange).not.toBe(afterTopChange);
      expect(afterBaseChange).toEqual([
        { id: 'base', name: 'Repo profile', vars: [{ key: 'ANOTHER_VAR' }] },
        { id: 'top', name: 'Updated profile', vars: [{ key: 'NET_TOKEN' }] },
      ]);
    } finally {
      mounted.cleanup();
    }
  });
});
