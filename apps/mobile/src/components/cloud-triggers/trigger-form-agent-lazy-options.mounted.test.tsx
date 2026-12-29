/* oxlint-disable max-lines -- one suite covers every lazy trigger option read and its sheet state */
/**
 * The agent block's option-list reads: each list is only fetched when its
 * picker is open or its saved selection needs a name, and the repository guard
 * still keeps environments idle when no repository is chosen.
 */

import type * as TanstackReactQuery from '@tanstack/react-query';
import { createElement } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { i18n } from '@/i18n';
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
// procedure it reads so the test can tell the two lists apart, plus the query
// state the sheet props should surface.
const reads = vi.hoisted(() => {
  const latest: Partial<Record<'environment' | 'profile' | 'capabilities', boolean>> = {};
  const state: Record<
    'environment' | 'profile' | 'capabilities',
    { isPending: boolean; isError: boolean; data: unknown }
  > = {
    environment: { isPending: false, isError: false, data: [] },
    profile: { isPending: false, isError: false, data: [] },
    capabilities: { isPending: false, isError: false, data: undefined },
  };
  const refetch = {
    environment: vi.fn<() => Promise<unknown>>(),
    profile: vi.fn<() => Promise<unknown>>(),
    capabilities: vi.fn<() => Promise<unknown>>(),
  };
  return { latest, state, refetch };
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
    webhookTriggers: {
      capabilities: {
        queryOptions: (_input: unknown, options?: { enabled?: boolean }) => ({
          kind: 'capabilities' as const,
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
    useQuery: (options: { kind: 'environment' | 'profile' | 'capabilities'; enabled: boolean }) => {
      reads.latest[options.kind] = options.enabled;
      return {
        data: reads.state[options.kind].data,
        isPending: reads.state[options.kind].isPending,
        isError: reads.state[options.kind].isError,
        refetch: reads.refetch[options.kind],
      };
    },
  };
});

beforeEach(() => {
  reads.latest = {};
  reads.state.environment = { isPending: false, isError: false, data: [] };
  reads.state.profile = { isPending: false, isError: false, data: [] };
  reads.state.capabilities = { isPending: false, isError: false, data: undefined };
  reads.refetch.environment.mockClear();
  reads.refetch.profile.mockClear();
  reads.refetch.capabilities.mockClear();
});

describe('trigger form lazy option lists', () => {
  const mountAgent = async (
    overrides: Partial<ReturnType<typeof createTriggerDraft>>,
    openSheet: TriggerAgentSheet = null,
    options: {
      organizationId?: string | null;
      initialSandboxAllocation?: ReturnType<typeof createTriggerDraft>['sandboxAllocation'];
    } = {}
  ) => {
    const organizationId = options.organizationId === undefined ? 'org-1' : options.organizationId;
    const draft = { ...createTriggerDraft('UTC'), ...overrides };
    const view = await renderWithProviders(
      createElement(TriggerFormAgent, {
        ...(organizationId === null ? {} : { organizationId }),
        problems: {},
        onDraftChange: () => undefined,
        openSheet,
        onOpenSheetChange: () => undefined,
        ...(options.initialSandboxAllocation === undefined
          ? {}
          : { initialSandboxAllocation: options.initialSandboxAllocation }),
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

  const visibleSheet = async (
    overrides: Partial<ReturnType<typeof createTriggerDraft>>,
    openSheet: TriggerAgentSheet,
    initialSandboxAllocation?: ReturnType<typeof createTriggerDraft>['sandboxAllocation']
  ) => {
    const view = await mountAgent(overrides, openSheet, { initialSandboxAllocation });
    const [sheet] = view.renderer.root.findAll(
      node => Object.is(node.type, 'TriggerChoiceSheet') && node.props.visible === true
    );
    if (!sheet) {
      throw new Error('expected the requested sheet to be visible');
    }
    return { view, sheet };
  };

  it('shows the environment sheet loading instead of an empty list', async () => {
    reads.state.environment = { isPending: true, isError: false, data: undefined };
    const { view, sheet } = await visibleSheet({ repository: 'acme/repo' }, 'environment');
    try {
      expect(sheet.props.isLoading).toBe(true);
      expect(sheet.props.isError).toBe(false);
    } finally {
      act(() => {
        view.renderer.unmount();
      });
    }
  });

  it.each([
    {
      kind: 'environment' as const,
      data: [{ id: 'env-1', name: 'Production' }],
      expectedValue: 'env-1',
    },
    {
      kind: 'profile' as const,
      data: [{ id: 'profile-1', name: 'Reviewer' }],
      expectedValue: 'profile-1',
    },
  ])(
    'keeps cached $kind options visible when a background refetch fails',
    async ({ kind, data, expectedValue }) => {
      reads.state[kind] = { isPending: false, isError: true, data };
      const { view, sheet } = await visibleSheet({ repository: 'acme/repo' }, kind);
      try {
        expect(sheet.props.isError).toBe(false);
        const values = (sheet.props.options as { value: string | null }[]).map(
          option => option.value
        );
        expect(values).toContain(expectedValue);
      } finally {
        act(() => {
          view.renderer.unmount();
        });
      }
    }
  );

  it('shows the profile sheet failure and lets retry run the query again', async () => {
    reads.state.profile = { isPending: false, isError: true, data: undefined };
    const { view, sheet } = await visibleSheet({ repository: 'acme/repo' }, 'profile');
    try {
      expect(sheet.props.isLoading).toBe(false);
      expect(sheet.props.isError).toBe(true);
      act(() => {
        (sheet.props.onRetry as () => void)();
      });
      expect(reads.refetch.profile).toHaveBeenCalledTimes(1);
    } finally {
      act(() => {
        view.renderer.unmount();
      });
    }
  });

  it('keeps capabilities idle until the sandbox picker opens or a saved allocation is present', async () => {
    const closed = await mountAgent({ repository: 'acme/repo' });
    act(() => {
      closed.renderer.unmount();
    });
    expect(reads.latest.capabilities).toBe(false);

    const open = await mountAgent({ repository: 'acme/repo' }, 'sandbox');
    act(() => {
      open.renderer.unmount();
    });
    expect(reads.latest.capabilities).toBe(true);

    reads.latest = {};
    const saved = await mountAgent({
      repository: 'acme/repo',
      sandboxAllocation: 'aws-ec2-8g',
    });
    act(() => {
      saved.renderer.unmount();
    });
    expect(reads.latest.capabilities).toBe(true);
  });

  it('never queries capabilities for a personal trigger', async () => {
    const view = await mountAgent({ repository: 'acme/repo' }, 'sandbox', {
      organizationId: null,
    });
    act(() => {
      view.renderer.unmount();
    });
    expect(reads.latest.capabilities).toBe(false);
  });

  it('shows sandbox loading, empty and retryable error states', async () => {
    reads.state.capabilities = { isPending: true, isError: false, data: undefined };
    const loading = await visibleSheet({ repository: 'acme/repo' }, 'sandbox');
    try {
      expect(loading.sheet.props.isLoading).toBe(true);
      expect(loading.sheet.props.isError).toBe(false);
    } finally {
      act(() => {
        loading.view.renderer.unmount();
      });
    }

    reads.state.capabilities = {
      isPending: false,
      isError: false,
      data: { canSetSandboxAllocation: true, sandboxSelection: { enabled: true, options: [] } },
    };
    const empty = await visibleSheet({ repository: 'acme/repo' }, 'sandbox');
    try {
      expect(empty.sheet.props.emptyMessage).toBe(i18n.t('cloudAgent.triggers.sandboxEmpty'));
    } finally {
      act(() => {
        empty.view.renderer.unmount();
      });
    }

    reads.state.capabilities = { isPending: false, isError: true, data: undefined };
    const failed = await visibleSheet({ repository: 'acme/repo' }, 'sandbox');
    try {
      expect(failed.sheet.props.isError).toBe(true);
      act(() => {
        (failed.sheet.props.onRetry as () => void)();
      });
      expect(reads.refetch.capabilities).toHaveBeenCalledTimes(1);
    } finally {
      act(() => {
        failed.view.renderer.unmount();
      });
    }
  });

  it('isolates left-to-right sandbox specs in right-to-left labels', async () => {
    await i18n.changeLanguage('ar');
    try {
      reads.state.capabilities = {
        isPending: false,
        isError: false,
        data: {
          canSetSandboxAllocation: true,
          sandboxSelection: {
            enabled: true,
            options: [
              {
                allocation: {
                  provider: { id: 'aws-ec2', account: 'byoc' },
                  instanceType: 'm7i.xlarge',
                },
              },
            ],
          },
        },
      };
      const { view, sheet } = await visibleSheet(
        { repository: 'acme/repo', sandboxAllocation: 'aws-ec2-8g' },
        'sandbox',
        'aws-ec2-8g'
      );
      try {
        const options = sheet.props.options as { value: string | null; label: string }[];
        const unavailable = options.find(option => option.value === 'aws-ec2-8g');
        expect(unavailable?.label).toContain('\u20668 GiB\u2069');
        const sections = sheet.props.sections as { options: { label: string }[] }[];
        expect(sections[0]?.options[0]?.label).toContain('\u206616 GiB\u2069');
        expect(sections[0]?.options[0]?.label).toContain('\u2066AWS EC2\u2069');
      } finally {
        act(() => {
          view.renderer.unmount();
        });
      }
    } finally {
      await i18n.changeLanguage('en');
    }
  });

  it('groups available sandboxes by provider and keeps an unavailable saved choice', async () => {
    reads.state.capabilities = {
      isPending: false,
      isError: false,
      data: {
        canSetSandboxAllocation: true,
        sandboxSelection: {
          enabled: true,
          options: [
            {
              allocation: {
                provider: { id: 'aws-ec2', account: 'byoc' },
                instanceType: 'm7i.large',
              },
            },
            {
              allocation: {
                provider: { id: 'cloudflare-containers', account: 'kilo' },
                instanceType: 'standard-3',
              },
            },
          ],
        },
      },
    };
    const { view, sheet } = await visibleSheet(
      { repository: 'acme/repo', sandboxAllocation: 'aws-ec2-16g' },
      'sandbox',
      'aws-ec2-16g'
    );
    try {
      const options = sheet.props.options as {
        value: string | null;
        label: string;
        description?: string;
      }[];
      expect(options.some(option => option.value === null)).toBe(true);
      const unavailable = options.find(option => option.value === 'aws-ec2-16g');
      expect(unavailable?.label).toContain(i18n.t('cloudAgent.triggers.sandboxUnavailable'));
      expect(unavailable?.description).toBe(
        i18n.t('cloudAgent.triggers.sandboxUnavailableSavedHelp')
      );
      const sections = sheet.props.sections as { title: string; options: { value: string }[] }[];
      expect(sections.map(section => section.title)).toEqual([
        i18n.t('cloudAgent.triggers.sandboxProviderAwsEc2'),
        i18n.t('cloudAgent.triggers.sandboxProviderCloudflareContainers'),
      ]);
      expect(sections[0]?.options.map(option => option.value)).toEqual(['aws-ec2-8g']);
    } finally {
      act(() => {
        view.renderer.unmount();
      });
    }
  });
});
