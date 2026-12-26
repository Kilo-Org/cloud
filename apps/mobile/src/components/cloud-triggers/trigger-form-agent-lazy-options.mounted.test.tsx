/**
 * The agent block's option-list reads: each list is only fetched when its
 * picker is open or its saved selection needs a name, and the repository guard
 * still keeps environments idle when no repository is chosen.
 */

import type * as TanstackReactQuery from '@tanstack/react-query';
import { createElement } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { createTriggerDraft, withRunAsCreator } from '@/lib/cloud-triggers/trigger-draft';
import { act } from '@/test/renderer';
import { renderWithProviders } from '@/test/render-with-providers';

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
vi.mock('./trigger-choice-sheet', () => ({ TriggerChoiceSheet: 'TriggerChoiceSheet' }));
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

// Record each real option query's resolved `enabled` flag, tagged by which
// procedure it reads so the test can tell the two lists apart.
const reads = vi.hoisted(() => {
  const latest: Partial<Record<'environment' | 'profile', boolean>> = {};
  return { latest };
});
vi.mock('@/lib/trpc', () => ({
  useTRPC: () => ({
    cloudEnvironments: {
      list: {
        queryOptions: (_input: unknown, options?: { enabled?: boolean }) => ({
          kind: 'environment' as const,
          enabled: options?.enabled === true,
        }),
      },
    },
    agentProfiles: {
      list: {
        queryOptions: (_input: unknown, options?: { enabled?: boolean }) => ({
          kind: 'profile' as const,
          enabled: options?.enabled === true,
        }),
      },
    },
  }),
}));
vi.mock('@tanstack/react-query', async importOriginal => {
  const actual = await importOriginal<typeof TanstackReactQuery>();
  return {
    ...actual,
    useQuery: (options: { kind: 'environment' | 'profile'; enabled: boolean }) => {
      reads.latest[options.kind] = options.enabled;
      return { data: [], isPending: false, isError: false, refetch: vi.fn() };
    },
  };
});

beforeEach(() => {
  reads.latest = {};
});

describe('trigger form lazy option lists', () => {
  const mountAgent = async (
    overrides: Partial<ReturnType<typeof createTriggerDraft>>,
    openSheet: TriggerAgentSheet = null
  ) => {
    const draft = { ...createTriggerDraft('UTC'), ...overrides };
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
    return view;
  };

  const expectReads = (environment: boolean, profile: boolean) => {
    expect(reads.latest.environment).toBe(environment);
    expect(reads.latest.profile).toBe(profile);
  };

  it('fetches neither list for a fresh create form with a repository', async () => {
    const view = await mountAgent({ repository: 'acme/repo' });
    act(() => {
      view.renderer.unmount();
    });
    expectReads(false, false);
  });

  it('fetches neither list for a fresh create form before a repository is chosen', async () => {
    const view = await mountAgent({});
    act(() => {
      view.renderer.unmount();
    });
    expectReads(false, false);
  });

  it('enables only environments while the environment sheet is open', async () => {
    const view = await mountAgent({ repository: 'acme/repo' }, 'environment');
    act(() => {
      view.renderer.unmount();
    });
    expectReads(true, false);
  });

  it('enables only profiles while the profile sheet is open', async () => {
    const view = await mountAgent({ repository: 'acme/repo' }, 'profile');
    act(() => {
      view.renderer.unmount();
    });
    expectReads(false, true);
  });

  it('enables environments for a saved selection with no sheet open', async () => {
    const view = await mountAgent({
      repository: 'acme/repo',
      environmentId: 'env-1',
    });
    act(() => {
      view.renderer.unmount();
    });
    expectReads(true, false);
  });

  it('enables profiles for a saved selection with no sheet open', async () => {
    const view = await mountAgent({
      repository: 'acme/repo',
      profileId: 'profile-1',
    });
    act(() => {
      view.renderer.unmount();
    });
    expectReads(false, true);
  });

  it('keeps environments disabled without a repository even when the sheet opens', async () => {
    const view = await mountAgent({ environmentId: 'env-1' }, 'environment');
    act(() => {
      view.renderer.unmount();
    });
    expectReads(false, false);
  });

  it('keeps the creator scope and avoids a profile fetch after switching to creator', async () => {
    const draft = withRunAsCreator(createTriggerDraft('UTC'), true);
    expect(draft.profileId).toBeNull();
    const view = await mountAgent({ ...draft, repository: 'acme/repo' });
    act(() => {
      view.renderer.unmount();
    });
    expectReads(false, false);
  });
});
