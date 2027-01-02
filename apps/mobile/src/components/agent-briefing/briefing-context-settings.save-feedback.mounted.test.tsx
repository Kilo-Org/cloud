import { createElement } from 'react';
import { toast } from 'sonner-native';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { act, TestRenderer } from '@/test/renderer';

import { BriefingContextSettings } from './briefing-context-settings';

const COPY: Readonly<Record<string, string>> = {
  'agentBriefing.scheduledContextEnabled': 'Scheduled briefs',
  'agentBriefing.scheduledContextHint': 'Scheduled for this context.',
  'agentBriefing.scheduledContextSettings': 'Scheduled briefs · {{context}}',
  'common.personal': 'Personal',
  'common.couldNotLoadModels': 'Could not load models',
  'agentBriefing.defaultModel': 'Use the default model',
  'agentBriefing.duration': 'Time limit (minutes)',
  'agentBriefing.spendLimit': 'Spend limit (USD)',
  'agentBriefing.snapshotSafeguards': 'Per-summary limits.',
  'agentBriefing.invalidSafeguards': 'Invalid limits',
  'agentBriefing.estimateLoadError': "Couldn't load the estimate.",
  'agentBriefing.enablePaid': 'Enable paid summaries',
  'agentBriefing.estimateUnavailable': 'agentBriefing.estimateUnavailable',
  'common.retry': 'Retry',
  'common.couldNotSaveSetting': 'Could not save setting.',
};

type MutationOptions = {
  onError?: (error: Error, input: unknown, context: unknown) => void;
};

const paid = vi.hoisted(() => ({
  mutate: vi.fn(),
  refetch: vi.fn(),
  fetchQuery: vi.fn(),
  alert: vi.fn(),
  announceForAccessibility: vi.fn(),
  estimate: { value: undefined as unknown },
  answerKey: undefined as string | undefined,
  mutationOptions: undefined as MutationOptions | undefined,
}));

beforeEach(() => {
  vi.clearAllMocks();
  paid.estimate.value = undefined;
  paid.answerKey = undefined;
  paid.mutationOptions = undefined;
  paid.fetchQuery.mockReset();
  paid.refetch.mockResolvedValue({ data: undefined });
});

afterEach(() => {
  vi.restoreAllMocks();
});

vi.mock('react-native', () => ({
  Alert: { alert: paid.alert },
  AccessibilityInfo: { announceForAccessibility: paid.announceForAccessibility },
  AppState: { currentState: 'active' },
  Platform: { OS: 'android' },
  useColorScheme: () => 'light',
  Switch: 'Switch',
  View: 'View',
}));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, params?: { context?: string }) => {
      const copy = COPY[key] ?? key;
      return params?.context ? copy.replace('{{context}}', params.context) : copy;
    },
    i18n: { language: 'en-US', resolvedLanguage: 'en' },
  }),
}));
vi.mock('sonner-native', () => ({
  toast: { error: vi.fn(), success: vi.fn(), warning: vi.fn() },
}));
vi.mock('@tanstack/react-query', () => ({
  keepPreviousData: Symbol.for('keepPreviousData'),
  useMutation: () => ({ mutate: paid.mutate, isPending: false }),
  useQuery: (options: { queryKey: readonly unknown[] }) => {
    const key = JSON.stringify(options.queryKey);
    paid.answerKey ??= key;
    const settled = paid.answerKey === key ? paid.estimate.value : undefined;
    return {
      data: settled,
      isError: false,
      isFetching: false,
      refetch: paid.refetch,
    };
  },
  useQueryClient: () => ({ fetchQuery: paid.fetchQuery }),
}));
vi.mock('@/lib/trpc', () => ({
  useTRPC: () => ({
    agentBriefing: {
      updateContextPreferences: {
        mutationOptions: (options: MutationOptions) => {
          paid.mutationOptions = options;
          return {};
        },
      },
      estimateSummary: {
        queryOptions: (input: unknown) => ({
          queryKey: ['agentBriefing', 'estimate', JSON.stringify(input)],
        }),
      },
    },
  }),
}));
vi.mock('@/components/ui/button', () => ({ Button: 'Button' }));
vi.mock('@/components/ui/skeleton', () => ({ Skeleton: 'Skeleton' }));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('@/components/ui/card', () => ({ Card: 'Card' }));
vi.mock('@/lib/utils', () => ({
  cn: (...classes: unknown[]) => classes.filter(Boolean).join(' '),
}));
vi.mock('@/components/ui/form-field', () => ({ FormField: 'FormField' }));
vi.mock('@/components/ui/accessible-status', () => ({ AccessibleStatus: 'AccessibleStatus' }));
vi.mock('@/components/agents/model-selector', () => ({ ModelSelector: 'ModelSelector' }));
vi.mock('@/lib/hooks/use-available-models', () => ({
  useAvailableModels: () => ({
    models: [],
    isLoading: false,
    isError: false,
    refetch: vi.fn(),
  }),
}));
vi.mock('@/lib/hooks/use-offline-banner-state', () => ({
  useOfflineBannerState: () => false,
}));

const preference = {
  context: { id: 'personal', organizationId: null, name: 'Personal' },
  enabled: true,
  model: 'model-a',
  maxDurationSeconds: 600,
  maxSpendMicrodollars: 2_000_000,
} as const;

function mount(enabled: boolean) {
  const holder: { renderer?: TestRenderer.ReactTestRenderer } = {};
  act(() => {
    holder.renderer = TestRenderer.create(
      createElement(BriefingContextSettings, {
        preference: { ...preference, enabled },
        defaultModel: 'model-a',
        timezone: 'Europe/Berlin',
      })
    );
  });
  const mounted = holder.renderer;
  if (!mounted) {
    throw new Error('Settings block is not mounted');
  }
  return mounted;
}

function changeDuration(mounted: TestRenderer.ReactTestRenderer, value: string): void {
  const [durationField] = mounted.root.findAll(node => (node.type as string) === 'FormField');
  if (!durationField) {
    throw new Error('missing duration field');
  }
  act(() => {
    (durationField.props.onChangeText as (value: string) => void)(value);
  });
}

describe('briefing context settings save feedback', () => {
  it('announces a failed save to screen readers while keeping the error toast', () => {
    const mounted = mount(true);
    const onError = paid.mutationOptions?.onError;
    if (!onError) {
      throw new Error('missing mutation error handler');
    }
    act(() => {
      onError(new Error('save failed'), {}, undefined);
    });
    expect(toast.error).toHaveBeenCalledTimes(1);
    expect(toast.error).toHaveBeenCalledWith('Could not save setting.', undefined);
    expect(paid.announceForAccessibility).toHaveBeenCalledTimes(1);
    expect(paid.announceForAccessibility).toHaveBeenCalledWith('Could not save setting.');
    act(() => {
      mounted.unmount();
    });
  });

  it('announces the invalid-safeguards refusal to screen readers while keeping the error toast', () => {
    const mounted = mount(true);
    changeDuration(mounted, 'not a duration');
    const switchNode = mounted.root.find(node => (node.type as string) === 'Switch');
    const { onValueChange } = switchNode.props as { onValueChange: (next: boolean) => void };
    act(() => {
      onValueChange(true);
    });

    expect(toast.error).toHaveBeenCalledWith('Invalid limits', undefined);
    expect(paid.announceForAccessibility).toHaveBeenCalledWith('Invalid limits');
    act(() => {
      mounted.unmount();
    });
  });

  it('announces an unavailable estimate to screen readers while keeping the error toast', async () => {
    paid.estimate.value = {
      canGenerate: true,
      estimatedCostMicrodollars: 1000,
      maximumCostMicrodollars: 2_000_000,
      maxDurationSeconds: 600,
      estimateToken: 'settled-quote',
    };
    paid.fetchQuery.mockRejectedValue(new Error('estimate unavailable'));
    const mounted = mount(false);
    changeDuration(mounted, '5');
    const [primary] = mounted.root.findAll(node => (node.type as string) === 'Button');
    if (!primary) {
      throw new Error('missing primary action');
    }
    act(() => {
      (primary.props.onPress as () => void)();
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(paid.alert).not.toHaveBeenCalled();
    expect(paid.mutate).not.toHaveBeenCalled();
    expect(toast.error).toHaveBeenCalledWith('agentBriefing.estimateUnavailable', undefined);
    expect(paid.announceForAccessibility).toHaveBeenCalledWith('agentBriefing.estimateUnavailable');
    act(() => {
      mounted.unmount();
    });
  });
});
