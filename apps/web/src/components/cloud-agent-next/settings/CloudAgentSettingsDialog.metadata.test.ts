import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { createRequire } from 'node:module';
import React, { act, createElement } from 'react';
import type { createRoot as createReactRoot, Root } from 'react-dom/client';
import type { CloudAgentSettingsData } from '@/hooks/useCloudAgentSettings';
import type { CloudAgentSettingsDialog as CloudAgentSettingsDialogComponent } from './CloudAgentSettingsDialog';

type MetadataOptions = { organizationId?: string; enabled?: boolean };
type RepositoryProfile = { id: string; name: string };

const mockUseCloudAgentSettings = jest.fn();
const mockUseAwsComputeAccess = jest.fn();
const mockProfileMetadata = jest.fn<(options: MetadataOptions) => { data?: RepositoryProfile[] }>();
const mockCombinedProfileMetadata = jest.fn<
  (options: MetadataOptions) => {
    data?: { orgProfiles: RepositoryProfile[]; personalProfiles: RepositoryProfile[] };
  }
>();

jest.mock('@/hooks/useAwsComputeAccess', () => ({
  useAwsComputeAccess: (options: unknown) => mockUseAwsComputeAccess(options),
}));

jest.mock('@/hooks/useCloudAgentSettings', () => ({
  useCloudAgentSettings: () => mockUseCloudAgentSettings(),
  useSetRepositorySettingsMutation: () => ({ isPending: false, mutate: jest.fn() }),
  useRemoveRepositorySettingsMutation: () => ({ isPending: false, mutate: jest.fn() }),
}));

jest.mock('@/hooks/useCloudAgentProfiles', () => ({
  useProfileMetadata: (options: MetadataOptions) => mockProfileMetadata(options),
  useCombinedProfileMetadata: (options: MetadataOptions) => mockCombinedProfileMetadata(options),
}));

jest.mock('@/hooks/use-mobile', () => ({ useIsMobile: () => false }));

jest.mock('./DefaultSandboxSection', () => ({
  DefaultSandboxSection: () => createElement('div', null, 'Default sandbox'),
}));

jest.mock('./RepositoryPicker', () => ({
  RepositoryPicker: () => createElement('div', null, 'Repository picker'),
}));

jest.mock('./RepositoryRow', () => ({
  RepositoryRow: ({
    row,
    profiles,
  }: {
    row: { repositoryFullName: string };
    profiles: RepositoryProfile[];
  }) =>
    createElement('div', {
      'data-row': row.repositoryFullName,
      'data-profiles': profiles.map(profile => profile.id).join(','),
    }),
}));

jest.mock('./EnvironmentsSection', () => ({
  EnvironmentsSection: () => createElement('div', { 'data-section': 'environments' }),
}));

jest.mock('@/components/cloud-agent/profile-editor/ProfilesManager', () => ({
  ProfilesManager: () => createElement('div', { 'data-section': 'profiles' }),
}));

jest.mock('@/components/cloud-agent-next/settings/AwsComputeSettings', () => ({
  AwsComputeSettings: () => createElement('div', { 'data-section': 'aws-compute' }),
}));

jest.mock('sonner', () => ({
  toast: { success: jest.fn(), error: jest.fn() },
}));

jest.mock('@/components/ui/dialog', () => {
  const stub =
    (slot: string) =>
    ({ children }: { children?: React.ReactNode }) =>
      createElement('div', { 'data-slot': slot }, children);
  return {
    Dialog: stub('dialog'),
    DialogContent: stub('dialog-content'),
    DialogHeader: stub('dialog-header'),
    DialogTitle: stub('dialog-title'),
    DialogDescription: stub('dialog-description'),
  };
});

jest.mock('@/components/ui/badge', () => ({
  Badge: ({ children }: { children?: React.ReactNode }) =>
    createElement('span', { 'data-slot': 'badge' }, children),
}));

type LinkedomParseHtml = (html: string) => { window: typeof globalThis; document: Document };

const requireFromHere = createRequire(__filename);
const { parseHTML } = requireFromHere('linkedom') as { parseHTML: LinkedomParseHtml };
const { window: domWindow, document: domDocument } = parseHTML(
  '<!doctype html><html><body><div id="root"></div></body></html>'
);
domDocument.oninput = null;

Object.assign(domWindow, {
  localStorage: {
    getItem: () => null,
    setItem: () => undefined,
    removeItem: () => undefined,
    clear: () => undefined,
  },
});
Object.assign(globalThis, {
  React,
  window: domWindow,
  document: domDocument,
  HTMLElement: domWindow.HTMLElement,
  Element: domWindow.Element,
  Node: domWindow.Node,
  Event: domWindow.Event,
  StorageEvent: domWindow.Event,
  localStorage: domWindow.localStorage,
  getComputedStyle: () => ({ animationName: 'none', display: 'block' }),
  requestAnimationFrame: (callback: FrameRequestCallback) =>
    setTimeout(() => callback(Date.now()), 0),
  cancelAnimationFrame: (handle: ReturnType<typeof setTimeout>) => clearTimeout(handle),
  IS_REACT_ACT_ENVIRONMENT: true,
});

// eslint-disable-next-line @typescript-eslint/no-require-imports, @typescript-eslint/no-var-requires
const { createRoot } = require('react-dom/client') as { createRoot: typeof createReactRoot };

// eslint-disable-next-line @typescript-eslint/no-require-imports, @typescript-eslint/no-var-requires
const { CloudAgentSettingsDialog } = require('./CloudAgentSettingsDialog') as {
  CloudAgentSettingsDialog: typeof CloudAgentSettingsDialogComponent;
};

const personalProfiles: RepositoryProfile[] = [{ id: 'personal-1', name: 'Personal profile' }];
const orgProfiles: RepositoryProfile[] = [{ id: 'org-1-profile', name: 'Organization profile' }];

function settings(canManage = true): CloudAgentSettingsData {
  return {
    canManage,
    builtinAgents: {},
    modelContextLimits: {},
    autoGit: { autoCommit: true, autoBranch: true },
    repositories: [
      {
        repositoryFullName: 'acme/repo',
        repositoryPlatform: 'github',
        profileId: null,
        profileName: null,
        allocation: null,
      },
    ],
    capabilities: null,
    capabilitiesByPlatform: { github: null, gitlab: null },
  } as CloudAgentSettingsData;
}

function metadataResult(data: RepositoryProfile[] | undefined) {
  return { data };
}

function combinedMetadataResult(
  data: { orgProfiles: RepositoryProfile[]; personalProfiles: RepositoryProfile[] } | undefined
) {
  return { data };
}

function row(): Element {
  const element = domDocument.querySelector('[data-row="acme/repo"]');
  if (!element) throw new Error('Missing repository override row');
  return element;
}

function selectTab(label: string): void {
  const tab = Array.from(domDocument.querySelectorAll('[role="tab"]')).find(
    element => element.textContent?.trim() === label
  );
  if (!tab) throw new Error(`Missing ${label} tab`);
  act(() => {
    tab.dispatchEvent(
      Object.assign(new domWindow.Event('keydown', { bubbles: true }), { key: 'Enter' })
    );
  });
}

describe('CloudAgentSettingsDialog repository metadata loading', () => {
  let root: Root;

  beforeEach(() => {
    mockUseCloudAgentSettings.mockReset();
    mockUseAwsComputeAccess.mockReset().mockReturnValue(false);
    mockProfileMetadata.mockReset();
    mockCombinedProfileMetadata.mockReset();
    mockProfileMetadata.mockImplementation(options =>
      metadataResult(options.enabled ? personalProfiles : undefined)
    );
    mockCombinedProfileMetadata.mockImplementation(options =>
      combinedMetadataResult(options.enabled ? { orgProfiles, personalProfiles: [] } : undefined)
    );
    const container = domDocument.getElementById('root');
    if (!container) throw new Error('Missing settings dialog test root');
    act(() => {
      root = createRoot(container);
    });
  });

  afterEach(() => {
    act(() => root.unmount());
  });

  function renderDialog(options: {
    organizationId?: string;
    initialSection?: 'general' | 'profiles' | 'environments' | 'preferences';
  }): void {
    act(() => {
      root.render(
        createElement(CloudAgentSettingsDialog, {
          organizationId: options.organizationId,
          open: true,
          onOpenChange: () => undefined,
          initialSection: options.initialSection,
        })
      );
    });
  }

  it.each([
    {
      name: 'personal',
      organizationId: undefined,
      expectedPersonal: true,
      expectedCombined: false,
    },
    {
      name: 'organization',
      organizationId: 'org-1',
      expectedPersonal: false,
      expectedCombined: true,
    },
  ])(
    'starts the $name metadata query while workspace settings are still unresolved',
    ({ organizationId, expectedPersonal, expectedCombined }) => {
      mockUseCloudAgentSettings.mockReturnValue({
        data: undefined,
        isError: false,
        refetch: jest.fn(),
      });

      renderDialog({ organizationId });

      expect(mockProfileMetadata).toHaveBeenCalledWith({
        organizationId: undefined,
        enabled: expectedPersonal,
      });
      expect(mockCombinedProfileMetadata).toHaveBeenCalledWith({
        organizationId: organizationId ?? '',
        enabled: expectedCombined,
      });
      expect(domDocument.querySelector('[role="status"]')?.textContent).toContain(
        'Loading settings...'
      );
    }
  );

  it('shows metadata choices when metadata resolves before settings without duplicate requests', () => {
    mockUseCloudAgentSettings.mockReturnValue({
      data: undefined,
      isError: false,
      refetch: jest.fn(),
    });
    renderDialog({ organizationId: undefined });

    expect(mockProfileMetadata).toHaveBeenCalledTimes(1);
    expect(mockCombinedProfileMetadata).toHaveBeenCalledTimes(1);

    mockUseCloudAgentSettings.mockReturnValue({
      data: settings(true),
      isError: false,
      refetch: jest.fn(),
    });
    renderDialog({ organizationId: undefined });

    expect(row().getAttribute('data-profiles')).toBe('personal-1');
    expect(mockProfileMetadata).toHaveBeenCalledTimes(2);
    expect(mockCombinedProfileMetadata).toHaveBeenCalledTimes(2);
  });

  it('shows metadata choices when settings resolve before metadata', () => {
    mockProfileMetadata.mockImplementation(() => metadataResult(undefined));
    mockUseCloudAgentSettings.mockReturnValue({
      data: settings(true),
      isError: false,
      refetch: jest.fn(),
    });
    renderDialog({ organizationId: undefined });

    expect(row().getAttribute('data-profiles')).toBe('');

    mockProfileMetadata.mockImplementation(options =>
      metadataResult(options.enabled ? personalProfiles : undefined)
    );
    renderDialog({ organizationId: undefined });

    expect(row().getAttribute('data-profiles')).toBe('personal-1');
  });

  it('starts metadata despite a settings error and uses organization profiles only', () => {
    mockUseCloudAgentSettings.mockReturnValue({
      data: undefined,
      isError: true,
      refetch: jest.fn(),
    });
    renderDialog({ organizationId: 'org-1' });

    expect(mockCombinedProfileMetadata).toHaveBeenCalledWith({
      organizationId: 'org-1',
      enabled: true,
    });
    expect(mockProfileMetadata).toHaveBeenCalledWith({
      organizationId: undefined,
      enabled: false,
    });
    expect(domDocument.querySelector('[role="alert"]')?.textContent).toContain(
      'Could not load Cloud Agent settings.'
    );
    const callsBeforeSettingsResolved = mockCombinedProfileMetadata.mock.calls.length;

    mockUseCloudAgentSettings.mockReturnValue({
      data: settings(true),
      isError: false,
      refetch: jest.fn(),
    });
    renderDialog({ organizationId: 'org-1' });

    expect(row().getAttribute('data-profiles')).toBe('org-1-profile');
    expect(mockCombinedProfileMetadata).toHaveBeenCalledTimes(callsBeforeSettingsResolved + 1);
  });

  it('does not request metadata on an unrelated initial section until General opens', () => {
    mockUseCloudAgentSettings.mockReturnValue({
      data: settings(true),
      isError: false,
      refetch: jest.fn(),
    });
    renderDialog({ organizationId: undefined, initialSection: 'profiles' });

    expect(mockProfileMetadata).toHaveBeenLastCalledWith({
      organizationId: undefined,
      enabled: false,
    });
    expect(mockCombinedProfileMetadata).toHaveBeenLastCalledWith({
      organizationId: '',
      enabled: false,
    });

    selectTab('General');

    expect(mockProfileMetadata).toHaveBeenLastCalledWith({
      organizationId: undefined,
      enabled: true,
    });
    expect(row().getAttribute('data-profiles')).toBe('personal-1');
  });

  it('does not keep the metadata query active after leaving General', () => {
    mockUseCloudAgentSettings.mockReturnValue({
      data: settings(true),
      isError: false,
      refetch: jest.fn(),
    });
    renderDialog({ organizationId: undefined });
    expect(row().getAttribute('data-profiles')).toBe('personal-1');

    selectTab('Environments');

    expect(mockProfileMetadata).toHaveBeenLastCalledWith({
      organizationId: undefined,
      enabled: false,
    });
  });

  it('does not show the previous organization profiles after switching organizations', () => {
    mockUseCloudAgentSettings.mockReturnValue({
      data: settings(true),
      isError: false,
      refetch: jest.fn(),
    });
    renderDialog({ organizationId: 'org-1' });
    expect(row().getAttribute('data-profiles')).toBe('org-1-profile');

    mockCombinedProfileMetadata.mockImplementation(options =>
      combinedMetadataResult(
        options.organizationId === 'org-2' && options.enabled
          ? {
              orgProfiles: [{ id: 'org-2-profile', name: 'Second organization profile' }],
              personalProfiles: [],
            }
          : undefined
      )
    );
    renderDialog({ organizationId: 'org-2' });

    expect(mockCombinedProfileMetadata).toHaveBeenLastCalledWith({
      organizationId: 'org-2',
      enabled: true,
    });
    expect(row().getAttribute('data-profiles')).toBe('org-2-profile');
  });
});
