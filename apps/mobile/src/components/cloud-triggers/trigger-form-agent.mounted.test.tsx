/**
 * The agent block's option reads (environments and profiles).
 *
 * Both lists stay idle until the form needs them: a saved id resolves its
 * display name immediately, while a picker sheet loads its list when opened.
 * The tests drive the real option hooks against a recording tRPC context so the
 * query options and their enabled flags are exercised end to end.
 */

import { createElement } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { i18n } from '@/i18n';
import { createTriggerDraft, type TriggerDraft } from '@/lib/cloud-triggers/trigger-draft';
import { act, type ReactTestRenderer } from '@/test/renderer';
import { renderWithProviders, waitFor } from '@/test/render-with-providers';

import { type TriggerAgentSheet, TriggerFormAgent } from './trigger-form-agent';

vi.mock('react-native', () => ({
  Pressable: 'Pressable',
  Switch: 'Switch',
  TextInput: 'TextInput',
  View: 'View',
}));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('@/components/ui/form-field', async () => {
  const { createElement: h } = await import('react');
  return {
    FormField: (props: Record<string, unknown>) => h('FormField', props),
  };
});
vi.mock('@/components/ui/segmented-control', () => ({ SegmentedControl: 'SegmentedControl' }));
vi.mock('@/components/profiles/repo-picker-sheet', () => ({ RepoPickerSheet: 'RepoPickerSheet' }));
vi.mock('./trigger-form-rows', () => ({
  TriggerSelectRow: 'TriggerSelectRow',
  TriggerSwitchRow: 'TriggerSwitchRow',
}));
vi.mock('@/components/agents/model-selector', () => ({ ModelSelector: 'ModelSelector' }));
vi.mock('@/components/query-error', () => ({ QueryError: 'QueryError' }));
vi.mock('@/components/agents/mode-options', () => ({
  getBuiltinModeLabelKey: (mode: string) => (mode.length === 0 ? null : `mode:${mode}`),
  getBuiltinModeDescriptionKey: () => null,
}));
vi.mock('@/components/agents/mode-normalize', () => ({ BUILTIN_AGENT_MODES: ['code'] }));
vi.mock('@/lib/hooks/use-available-models', () => ({
  useAvailableModels: () => ({
    models: [],
    isLoading: false,
    isError: false,
    isFetching: false,
    isFetched: false,
    refetch: vi.fn(),
  }),
}));
vi.mock('./trigger-choice-sheet', () => ({ TriggerChoiceSheet: 'TriggerChoiceSheet' }));

const reads = vi.hoisted(() => ({
  cloudEnvironments: 0,
  agentProfiles: 0,
  environmentInputs: [] as unknown[],
  profileInputs: [] as unknown[],
  cloudEnvironmentsResponse: null as null | (() => Promise<unknown>),
  agentProfilesResponse: null as null | (() => Promise<unknown>),
}));

function listOptions(
  key: 'cloudEnvironments' | 'agentProfiles',
  input: unknown,
  options?: { enabled?: boolean }
) {
  const inputs = key === 'cloudEnvironments' ? reads.environmentInputs : reads.profileInputs;
  inputs.push(input);
  return {
    queryKey: [`${key}.list`, input],
    queryFn: () => {
      reads[key] += 1;
      const response =
        key === 'cloudEnvironments' ? reads.cloudEnvironmentsResponse : reads.agentProfilesResponse;
      return response === null ? Promise.resolve([]) : response();
    },
    enabled: options?.enabled,
  };
}

vi.mock('@/lib/trpc', () => ({
  useTRPC: () => ({
    cloudEnvironments: {
      list: {
        queryOptions: (input: unknown, options?: { enabled?: boolean }) =>
          listOptions('cloudEnvironments', input, options),
      },
    },
    agentProfiles: {
      list: {
        queryOptions: (input: unknown, options?: { enabled?: boolean }) =>
          listOptions('agentProfiles', input, options),
      },
    },
  }),
}));

function draftWith(overrides: Partial<TriggerDraft>): TriggerDraft {
  return { ...createTriggerDraft('UTC'), ...overrides };
}

async function mountAgent(draft: TriggerDraft, openSheet: TriggerAgentSheet = null) {
  const view = await renderWithProviders(
    createElement(TriggerFormAgent, {
      organizationId: 'org-1',
      problems: {},
      onDraftChange: () => undefined,
      openSheet,
      onOpenSheetChange: () => undefined,
      draft,
    })
  );
  // Flush any query the form might start on mount before asserting.
  await act(async () => {
    await new Promise(resolve => {
      setTimeout(resolve, 0);
    });
  });
  return view;
}

beforeEach(() => {
  reads.cloudEnvironments = 0;
  reads.agentProfiles = 0;
  reads.environmentInputs = [];
  reads.profileInputs = [];
  reads.cloudEnvironmentsResponse = null;
  reads.agentProfilesResponse = null;
});

function visibleChoiceSheet(root: ReactTestRenderer['root']) {
  const sheet = root
    .findAll(node => String(node.type) === 'TriggerChoiceSheet')
    .find(node => node.props.visible === true);
  if (!sheet) {
    throw new Error('expected one visible choice sheet');
  }
  return sheet;
}

describe('trigger form agent option reads', () => {
  it('runs no environment or profile query on open without saved ids or an open sheet', async () => {
    const view = await mountAgent(draftWith({ repository: 'acme/widgets' }));
    try {
      expect(reads.cloudEnvironments).toBe(0);
      expect(reads.agentProfiles).toBe(0);
    } finally {
      view.unmount();
    }
  });

  it('loads the environment list on demand when the environment sheet opens', async () => {
    const view = await mountAgent(draftWith({ repository: 'acme/widgets' }), 'environment');
    try {
      await waitFor(() => reads.cloudEnvironments === 1);
      expect(reads.agentProfiles).toBe(0);
    } finally {
      view.unmount();
    }
  });

  it('loads the profile list on demand when the profile sheet opens', async () => {
    const view = await mountAgent(draftWith({ repository: 'acme/widgets' }), 'profile');
    try {
      await waitFor(() => reads.agentProfiles === 1);
      expect(reads.cloudEnvironments).toBe(0);
    } finally {
      view.unmount();
    }
  });

  it('resolves a saved environment id immediately without loading profiles', async () => {
    const view = await mountAgent(
      draftWith({ repository: 'acme/widgets', environmentId: 'env-1' })
    );
    try {
      await waitFor(() => reads.cloudEnvironments === 1);
      expect(reads.agentProfiles).toBe(0);
    } finally {
      view.unmount();
    }
  });

  it('resolves a saved profile id immediately without loading environments', async () => {
    const view = await mountAgent(
      draftWith({ repository: 'acme/widgets', profileId: 'profile-1' })
    );
    try {
      await waitFor(() => reads.agentProfiles === 1);
      expect(reads.cloudEnvironments).toBe(0);
    } finally {
      view.unmount();
    }
  });

  it('keeps the environment list idle when no repository is selected', async () => {
    const view = await mountAgent(draftWith({ repository: '' }), 'environment');
    try {
      expect(reads.cloudEnvironments).toBe(0);
      expect(reads.agentProfiles).toBe(0);
    } finally {
      view.unmount();
    }
  });

  it('scopes the profile list to the caller when the trigger runs as its creator', async () => {
    const personal = await mountAgent(draftWith({ profileId: 'profile-1', runAsCreator: true }));
    try {
      await waitFor(() => reads.agentProfiles === 1);
      expect(reads.profileInputs.at(-1)).toEqual({});
    } finally {
      personal.unmount();
    }
    reads.agentProfiles = 0;
    reads.profileInputs = [];

    const organization = await mountAgent(
      draftWith({ profileId: 'profile-1', runAsCreator: false })
    );
    try {
      await waitFor(() => reads.agentProfiles === 1);
      expect(reads.profileInputs.at(-1)).toEqual({ organizationId: 'org-1' });
    } finally {
      organization.unmount();
    }
  });

  it('passes the pending state to the sheet while the deferred environment read runs', async () => {
    const pending = Promise.withResolvers<unknown[]>();
    reads.cloudEnvironmentsResponse = () => pending.promise;
    const view = await mountAgent(draftWith({ repository: 'acme/widgets' }), 'environment');
    try {
      const sheet = visibleChoiceSheet(view.renderer.root);
      expect(sheet.props.isLoading).toBe(true);
      expect(sheet.props.isError).toBe(false);
      expect(sheet.props.isRetrying).toBe(false);
    } finally {
      pending.resolve([]);
      view.unmount();
    }
  });

  it('keeps the failure row with a busy retry while the profile read retries', async () => {
    let calls = 0;
    const retry = Promise.withResolvers<unknown[]>();
    reads.agentProfilesResponse = () => {
      calls += 1;
      if (calls === 1) {
        return Promise.reject(new Error('profile read failed'));
      }
      return retry.promise;
    };
    const view = await mountAgent(draftWith({ repository: 'acme/widgets' }), 'profile');
    try {
      await waitFor(() => visibleChoiceSheet(view.renderer.root).props.isError === true);
      const failed = visibleChoiceSheet(view.renderer.root);
      expect(failed.props.isLoading).toBe(false);
      expect(failed.props.isRetrying).toBe(false);
      expect(typeof failed.props.onRetry).toBe('function');
      expect(failed.props.errorTitle).toBe(i18n.t('profiles.loadFailed'));

      act(() => {
        (failed.props.onRetry as () => void)();
      });
      await waitFor(() => {
        const sheet = visibleChoiceSheet(view.renderer.root);
        return sheet.props.isRetrying === true;
      });
      const retrying = visibleChoiceSheet(view.renderer.root);
      expect(retrying.props.isError).toBe(true);
      expect(retrying.props.isLoading).toBe(false);
    } finally {
      retry.resolve([]);
      view.unmount();
    }
  });
});
