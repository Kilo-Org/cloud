/* eslint-disable max-lines -- one mock harness pins the quote line's phases and both enable-flow exits; a second file would duplicate the react-native and tRPC mocks */
import { createElement } from 'react';
import { toast } from 'sonner-native';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { announcingToast } from '@/lib/a11y/announcing-toast';
import { bumpAuthEpoch } from '@/lib/auth/auth-epoch';
import { act, TestRenderer } from '@/test/renderer';
import { waitFor } from '@/test/render-with-providers';

import { BriefingContextSettings } from './briefing-context-settings';
import type * as AgentBriefingFormat from '@/lib/agent-briefing-format';
import type * as Format from '@/lib/format';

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
  announceError: vi.fn(),
  estimate: { value: undefined as unknown },
  estimateCalls: [] as { key: string; enabled: boolean; staleTime: number | undefined }[],
  read: { offline: false, isError: false, isFetching: false },
  catalog: { isError: false, refetch: vi.fn() },
  appState: { currentState: 'active' },
  // The locale every formatter was handed, in call order. The card's copy is
  // written in the tag whose catalog loaded, so the numbers beside it must be
  // formatted in that tag and not in the requested regional one.
  formatting: {
    money: [] as { microdollars: number; locale: string }[],
    numbers: [] as { locale: string; options: Intl.NumberFormatOptions }[],
  },
  // The fake cache: `estimate.value` is the fake server's answer, and
  // `answerKey` is the key it settled on. Any other key has no answer of its
  // own, so only a placeholder may stand the settled answer in for it. Without
  // the card's `placeholderData`, a keystroke's new key therefore has no data.
  answerKey: undefined as string | undefined,
  mutationOptions: undefined as MutationOptions | undefined,
}));

beforeEach(() => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
  paid.estimate.value = undefined;
  paid.answerKey = undefined;
  paid.read = { offline: false, isError: false, isFetching: false };
  paid.catalog = { isError: false, refetch: vi.fn() };
  paid.appState.currentState = 'active';
  paid.fetchQuery.mockReset();
  paid.estimateCalls.length = 0;
  paid.formatting.money.length = 0;
  paid.formatting.numbers.length = 0;
  paid.mutationOptions = undefined;
  paid.refetch.mockResolvedValue({
    data: {
      canGenerate: true,
      estimatedCostMicrodollars: 1000,
      maximumCostMicrodollars: 2_000_000,
      maxDurationSeconds: 600,
      estimateToken: 'confirmed-estimate',
    },
  });
});

vi.mock('react-native', () => ({
  Alert: { alert: paid.alert },
  AccessibilityInfo: { announceForAccessibility: paid.announceForAccessibility },
  AppState: {
    get currentState() {
      return paid.appState.currentState;
    },
  },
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
vi.mock('sonner-native', () => ({ toast: { error: vi.fn() } }));
vi.mock('@/lib/a11y/announcing-toast', () => ({
  announcingToast: { success: vi.fn(), error: paid.announceError, warning: vi.fn() },
}));
vi.mock('@tanstack/react-query', () => ({
  // The component only hands this to the real hook, which the mock replaces. The
  // mock marks a placeholder as present so the query stub below can tell a call
  // that opted into keeping previous data from one that did not.
  keepPreviousData: Symbol.for('keepPreviousData'),
  useMutation: () => ({ mutate: paid.mutate, isPending: false }),
  useQuery: (options: {
    queryKey: readonly unknown[];
    placeholderData?: unknown;
    enabled?: boolean;
    staleTime?: number;
  }) => {
    const key = JSON.stringify(options.queryKey);
    const input = options.queryKey[2];
    paid.estimateCalls.push({
      key: typeof input === 'string' ? input : key,
      enabled: Boolean(options.enabled),
      staleTime: options.staleTime,
    });
    // The first key the card reads is the one the fake server answered.
    paid.answerKey ??= key;
    // `paid.estimate.value` is the fake server's answer for the key it settled
    // on; any other key has no answer of its own, and only a placeholder may
    // stand the settled one in for it.
    const settled = paid.answerKey === key ? paid.estimate.value : undefined;
    const kept = options.placeholderData === undefined ? undefined : paid.estimate.value;
    return {
      data: settled === undefined ? kept : settled,
      isError: paid.read.isError,
      isFetching: paid.read.isFetching,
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
      // The real options key the read on the model and both limits, so a
      // keystroke starts a new key here too.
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
// The card's copy is written in the tag whose catalog loaded, so the numbers
// beside it must be formatted in that same tag. Both formatters keep their real
// output and record the locale they were handed.
vi.mock('@/lib/agent-briefing-format', async importOriginal => {
  const actual = await importOriginal<typeof AgentBriefingFormat>();
  return {
    ...actual,
    briefingMoney: (microdollars: number, locale: string) => {
      paid.formatting.money.push({ microdollars, locale });
      return actual.briefingMoney(microdollars, locale);
    },
  };
});
vi.mock('@/lib/format', async importOriginal => {
  const actual = await importOriginal<typeof Format>();
  return {
    ...actual,
    formatNumber: (value: number, locale: string, options?: Intl.NumberFormatOptions) => {
      paid.formatting.numbers.push({ locale, options: options ?? {} });
      return actual.formatNumber(value, locale, options);
    },
  };
});

vi.mock('@/components/ui/form-field', () => ({ FormField: 'FormField' }));
// The status component's announcement bridge imports the native accessibility
// module this harness does not mock; the node's props carry what it renders.
vi.mock('@/components/ui/accessible-status', () => ({ AccessibleStatus: 'AccessibleStatus' }));
vi.mock('@/components/agents/model-selector', () => ({ ModelSelector: 'ModelSelector' }));
vi.mock('@/lib/hooks/use-available-models', () => ({
  useAvailableModels: () => ({
    models: [],
    isLoading: false,
    isError: paid.catalog.isError,
    refetch: paid.catalog.refetch,
  }),
}));
vi.mock('@/lib/hooks/use-offline-banner-state', () => ({
  useOfflineBannerState: () => paid.read.offline,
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

it('names the scheduled briefs switch after its row and reports that it is on', () => {
  const mounted = mount(true);
  const switchNode = mounted.root.find(node => (node.type as string) === 'Switch');
  const props: { accessibilityLabel?: string; accessibilityState?: { checked?: boolean } } =
    switchNode.props;

  expect(props.accessibilityLabel).toBe('Scheduled briefs');
  expect(props.accessibilityState?.checked).toBe(true);

  act(() => {
    mounted.unmount();
  });
});

it('reports the off state instead of leaving the switch unstated', () => {
  const mounted = mount(false);
  const switchNode = mounted.root.find(node => (node.type as string) === 'Switch');
  const props: { accessibilityState?: { checked?: boolean } } = switchNode.props;

  expect(props.accessibilityState?.checked).toBe(false);

  act(() => {
    mounted.unmount();
  });
});

it('hides the previous estimate when a field no longer parses', () => {
  paid.estimate.value = {
    canGenerate: true,
    estimatedCostMicrodollars: 1000,
    maximumCostMicrodollars: 2_000_000,
    maxDurationSeconds: 600,
    estimateToken: 'stale-quote',
  };
  const mounted = mount(true);
  expect(JSON.stringify(mounted.toJSON())).toContain('agentBriefing.estimate');

  const [durationField, spendField] = mounted.root.findAll(
    node => (node.type as string) === 'FormField'
  );
  if (!durationField || !spendField) {
    throw new Error('missing safeguard field');
  }
  act(() => {
    (durationField.props.onChangeText as (value: string) => void)('not a duration');
  });

  // The sentence now lives on the field at fault; the spend field, which still
  // parses, carries no error of its own.
  const durationProps = durationField.props as { error?: string; reserveErrorMessages?: string[] };
  const spendProps = spendField.props as { error?: string };
  expect(durationProps.error).toBe('Invalid limits');
  expect(durationProps.reserveErrorMessages).toEqual(['Invalid limits']);
  expect(spendProps.error).toBeUndefined();

  // The line adds no second announcement in this phase: the field's own status
  // is the one channel, so no status node is rendered by the line itself.
  expect(mounted.root.findAll(node => (node.type as string) === 'AccessibleStatus')).toHaveLength(
    0
  );

  const tree = JSON.stringify(mounted.toJSON());
  expect(tree).not.toContain('agentBriefing.estimate');
  expect(tree).not.toContain('stale-quote');

  act(() => {
    mounted.unmount();
  });
});

it('keeps the settled quote and the primary action while a keystroke re-reads', () => {
  paid.estimate.value = {
    canGenerate: true,
    estimatedCostMicrodollars: 1000,
    maximumCostMicrodollars: 2_000_000,
    maxDurationSeconds: 600,
    estimateToken: 'kept-quote',
  };
  const mounted = mount(true);
  // The fake server answered the key the card first read.
  expect(paid.answerKey).toBeDefined();
  // A new query key is in flight; the previous quote is what the card holds.
  paid.read = { offline: false, isError: false, isFetching: true };
  const [durationField] = mounted.root.findAll(node => (node.type as string) === 'FormField');
  if (!durationField) {
    throw new Error('missing duration field');
  }
  act(() => {
    (durationField.props.onChangeText as (value: string) => void)('5');
  });

  const tree = JSON.stringify(mounted.toJSON());
  expect(tree).toContain('agentBriefing.estimate');
  expect(tree).not.toContain('"Skeleton"');
  // The reserved error line is a prop, not a rendered error: neither field
  // reports a problem for a value that still parses.
  const fields = mounted.root.findAll(node => (node.type as string) === 'FormField');
  expect(fields.map(field => field.props.error)).toEqual([undefined, undefined]);

  // Nothing else offers an action here: no catalog failure, no default-model
  // link, no failed-estimate Retry.
  const buttons = mounted.root.findAll(node => (node.type as string) === 'Button');
  expect(buttons).toHaveLength(1);
  const primaryProps = buttons[0]?.props as { disabled?: boolean; loading?: boolean };
  expect(primaryProps.disabled).toBe(false);
  expect(primaryProps.loading).toBe(false);

  act(() => {
    mounted.unmount();
  });
});

it('does not call the switch busy for a refetch behind a settled quote', () => {
  paid.estimate.value = {
    canGenerate: true,
    estimatedCostMicrodollars: 1000,
    maximumCostMicrodollars: 2_000_000,
    maxDurationSeconds: 600,
    estimateToken: 'kept-quote',
  };
  paid.read = { offline: false, isError: false, isFetching: true };
  const mounted = mount(true);
  const settled = mounted.root.find(node => (node.type as string) === 'Switch').props as {
    accessibilityState?: { busy?: boolean };
  };
  expect(settled.accessibilityState?.busy).toBe(false);
  act(() => {
    mounted.unmount();
  });

  // The first load is the wait the card does own, so it still announces busy.
  paid.estimate.value = undefined;
  const firstLoad = mount(true);
  const waiting = firstLoad.root.find(node => (node.type as string) === 'Switch').props as {
    accessibilityState?: { busy?: boolean };
  };
  expect(waiting.accessibilityState?.busy).toBe(true);
  act(() => {
    firstLoad.unmount();
  });
});

it('names the model catalog failure and offers Retry as its own control', () => {
  paid.catalog = { isError: true, refetch: vi.fn() };
  const mounted = mount(true);
  const tree = JSON.stringify(mounted.toJSON());
  expect(tree).toContain('Could not load models');
  expect(tree).toContain('Retry');

  const retry = mounted.root
    .findAll(node => (node.type as string) === 'Button')
    .find(
      node =>
        node.findAll(child => (child.type as string) === 'Text')[0]?.props.children === 'Retry'
    );
  if (!retry) {
    throw new Error('missing catalog retry');
  }
  // The control's name is the action, not the sentence above it.
  expect(retry.findAll(node => (node.type as string) === 'Text')).toHaveLength(1);
  const retryProps = retry.props as { onPress: () => void };
  act(() => {
    retryProps.onPress();
  });
  expect(paid.catalog.refetch).toHaveBeenCalledTimes(1);

  act(() => {
    mounted.unmount();
  });
});

it('requires a fresh cost confirmation before explicitly enabling scheduled capture', async () => {
  // A cached quote would format its own money before the dialog opens; the
  // disclosure's arguments are the only ones this run records.
  paid.estimate.value = undefined;
  const mounted = mount(false);
  const switchNode = mounted.root.find(node => (node.type as string) === 'Switch');
  const { onValueChange } = switchNode.props as { onValueChange: (next: boolean) => void };
  act(() => {
    onValueChange(true);
  });
  await waitFor(() => paid.alert.mock.calls.length === 1);
  expect(paid.refetch).toHaveBeenCalledTimes(1);
  expect(paid.mutate).not.toHaveBeenCalled();
  // One sentence, one locale: the estimate, the maximum and the minute limit all
  // format in the tag whose catalog loaded ('en'), never the requested regional
  // tag ('en-US') the copy is not written in.
  expect(paid.formatting.money).toEqual([
    { microdollars: 1000, locale: 'en' },
    { microdollars: 2_000_000, locale: 'en' },
  ]);
  const disclosureMinutes = paid.formatting.numbers.filter(
    call => call.options.maximumFractionDigits === 2
  );
  expect(disclosureMinutes).toEqual([{ locale: 'en', options: { maximumFractionDigits: 2 } }]);
  const buttons = paid.alert.mock.calls[0]?.[2] as { onPress?: () => void }[];
  act(() => {
    buttons[1]?.onPress?.();
  });
  expect(paid.mutate).toHaveBeenCalledWith({
    organizationId: undefined,
    enabled: true,
    timezone: 'Europe/Berlin',
    language: 'en',
    model: 'model-a',
    maxDurationSeconds: 600,
    maxSpendMicrodollars: 2_000_000,
    estimateToken: 'confirmed-estimate',
  });
  act(() => {
    mounted.unmount();
  });
});

it('declines a confirm press whose attempt no longer owns the card', async () => {
  const mounted = mount(false);
  const switchNode = mounted.root.find(node => (node.type as string) === 'Switch');
  const { onValueChange } = switchNode.props as { onValueChange: (next: boolean) => void };
  act(() => {
    onValueChange(true);
  });
  await waitFor(() => paid.alert.mock.calls.length === 1);
  // The card unmounted: the surface store's invalidateAll killed the attempt,
  // so the dialog's Enable press must not fire the paid write.
  act(() => {
    mounted.unmount();
  });
  const buttons = paid.alert.mock.calls[0]?.[2] as { onPress?: () => void }[];
  act(() => {
    buttons[1]?.onPress?.();
  });
  expect(paid.mutate).not.toHaveBeenCalled();
});

it('names connectivity instead of a wait when the estimate read is disabled offline', () => {
  // No data, no error, nothing in flight: a disabled read never settles, so
  // the loading placeholder would claim a wait that never ends.
  paid.estimate.value = undefined;
  paid.read = { offline: true, isError: false, isFetching: false };
  const mounted = mount(true);

  const tree = JSON.stringify(mounted.toJSON());
  expect(tree).toContain('offline.noInternet');
  expect(tree).not.toContain('common.loading');
  expect(tree).not.toContain('agentBriefing.estimateUnavailable');

  act(() => {
    mounted.unmount();
  });
});

it('names the failed read instead of a wait when the quote errors with no cache', () => {
  paid.estimate.value = undefined;
  paid.read = { offline: false, isError: true, isFetching: false };
  const mounted = mount(true);

  const tree = JSON.stringify(mounted.toJSON());
  expect(tree).toContain("Couldn't load the estimate.");
  expect(tree).not.toContain('common.loading');

  act(() => {
    mounted.unmount();
  });
});

it('keeps a cached quote when connectivity drops', () => {
  // A disabled query keeps the data of its last successful read, so the card
  // still holds a quote the line must show instead of the offline note.
  paid.estimate.value = {
    canGenerate: true,
    estimatedCostMicrodollars: 1000,
    maximumCostMicrodollars: 2_000_000,
    maxDurationSeconds: 600,
    estimateToken: 'cached-quote',
  };
  paid.read = { offline: true, isError: false, isFetching: false };
  const mounted = mount(true);

  const tree = JSON.stringify(mounted.toJSON());
  expect(tree).toContain('agentBriefing.estimate');
  expect(tree).not.toContain('offline.noInternet');

  act(() => {
    mounted.unmount();
  });
});

it('names the estimate read failure, not the briefs copy, when nothing is cached', () => {
  paid.estimate.value = undefined;
  paid.read = { offline: false, isError: true, isFetching: false };
  const mounted = mount(true);

  const tree = JSON.stringify(mounted.toJSON());
  expect(tree).toContain("Couldn't load the estimate.");
  expect(tree).not.toContain('agentBriefing.loadError');

  act(() => {
    mounted.unmount();
  });
});

it('offers Retry only while the failed estimate is the line it shows', () => {
  paid.estimate.value = undefined;
  paid.read = { offline: false, isError: true, isFetching: false };
  const mounted = mount(true);
  expect(JSON.stringify(mounted.toJSON())).toContain('Retry');

  const [durationField] = mounted.root.findAll(node => (node.type as string) === 'FormField');
  if (!durationField) {
    throw new Error('missing duration field');
  }
  // An unparsable field disables the query, so the field at fault reads
  // `Invalid limits` and the Retry beside the line would refetch a query that
  // cannot run.
  act(() => {
    (durationField.props.onChangeText as (value: string) => void)('not a duration');
  });
  const invalidTree = JSON.stringify(mounted.toJSON());
  expect(invalidTree).toContain('Invalid limits');
  expect(invalidTree).not.toContain('Retry');
  act(() => {
    mounted.unmount();
  });

  paid.read = { offline: true, isError: true, isFetching: false };
  const offline = mount(true);
  const offlineTree = JSON.stringify(offline.toJSON());
  expect(offlineTree).toContain('offline.noInternet');
  expect(offlineTree).not.toContain('Retry');
  act(() => {
    offline.unmount();
  });
});

it('settles the confirm flow when the dialog is dismissed', async () => {
  const mounted = mount(false);
  const tap = (): void => {
    const node = mounted.root.find(item => (item.type as string) === 'Switch');
    (node.props.onValueChange as (next: boolean) => void)(true);
  };
  act(tap);
  await waitFor(() => paid.alert.mock.calls.length === 1);

  // Android back or an outside tap dismisses the dialog without running a
  // button handler, so the dismissal alone must return the card to idle.
  const options = paid.alert.mock.calls[0]?.[3] as { onDismiss?: () => void } | undefined;
  act(() => {
    options?.onDismiss?.();
  });
  const settled = mounted.root.find(item => (item.type as string) === 'Switch');
  const settledState = settled.props as { accessibilityState?: { busy?: boolean } };
  expect(settledState.accessibilityState?.busy).toBe(false);

  act(tap);
  await waitFor(() => paid.alert.mock.calls.length === 2);
  act(() => {
    mounted.unmount();
  });
});

it('routes a failed save through the announcing error toast', () => {
  const mounted = mount(true);
  vi.spyOn(announcingToast, 'error').mockImplementation(message => {
    paid.announceError(message);
    return '';
  });
  const onError = paid.mutationOptions?.onError;
  if (!onError) {
    throw new Error('missing mutation error handler');
  }
  act(() => {
    onError(new Error('save failed'), {}, undefined);
  });
  expect(paid.announceError).toHaveBeenCalledWith('Could not save setting.');
  expect(toast.error).not.toHaveBeenCalled();
  act(() => {
    mounted.unmount();
  });
});

it('refuses to present the paid confirm while the app is not in front', async () => {
  paid.appState.currentState = 'background';
  const mounted = mount(false);
  const switchNode = mounted.root.find(node => (node.type as string) === 'Switch');
  const { onValueChange } = switchNode.props as { onValueChange: (next: boolean) => void };
  act(() => {
    onValueChange(true);
  });
  await waitFor(() => paid.refetch.mock.calls.length === 1);
  // Presenting the alert here would run no callback at all, so the attempt is
  // abandoned and the card returns to idle for the next tap.
  await act(async () => {
    await Promise.resolve();
  });
  expect(paid.alert).not.toHaveBeenCalled();
  const idle = mounted.root.find(node => (node.type as string) === 'Switch');
  const idleState = idle.props as { accessibilityState?: { busy?: boolean } };
  expect(idleState.accessibilityState?.busy).toBe(false);

  paid.appState.currentState = 'active';
  const active = mounted.root.find(node => (node.type as string) === 'Switch');
  const { onValueChange: onOpen } = active.props as { onValueChange: (next: boolean) => void };
  act(() => {
    onOpen(true);
  });
  await waitFor(() => paid.alert.mock.calls.length === 1);
  act(() => {
    mounted.unmount();
  });
});

it('declines a confirm press after the account changed', async () => {
  const mounted = mount(false);
  const switchNode = mounted.root.find(node => (node.type as string) === 'Switch');
  const { onValueChange } = switchNode.props as { onValueChange: (next: boolean) => void };
  act(() => {
    onValueChange(true);
  });
  await waitFor(() => paid.alert.mock.calls.length === 1);
  // The dialog outlived the account it was opened for, so its Enable press must
  // not fire the paid write for a different account's card.
  act(() => {
    bumpAuthEpoch();
  });
  const buttons = paid.alert.mock.calls[0]?.[2] as { onPress?: () => void }[];
  act(() => {
    buttons[1]?.onPress?.();
  });
  expect(paid.mutate).not.toHaveBeenCalled();
  act(() => {
    mounted.unmount();
  });
});

it('routes the invalid-safeguards refusal through the announcing toast', () => {
  const mounted = mount(true);
  const [durationField] = mounted.root.findAll(node => (node.type as string) === 'FormField');
  if (!durationField) {
    throw new Error('missing duration field');
  }
  act(() => {
    (durationField.props.onChangeText as (value: string) => void)('not a duration');
  });
  const switchNode = mounted.root.find(node => (node.type as string) === 'Switch');
  const { onValueChange } = switchNode.props as { onValueChange: (next: boolean) => void };
  act(() => {
    onValueChange(true);
  });

  expect(paid.announceError).toHaveBeenCalledWith('Invalid limits');
  expect(toast.error).not.toHaveBeenCalled();
  act(() => {
    mounted.unmount();
  });
});

it('renders the unavailable estimate reason through the status component', () => {
  paid.estimate.value = {
    canGenerate: false,
    unavailableReason: 'spend_limit_too_low',
    estimatedCostMicrodollars: 0,
    maximumCostMicrodollars: 0,
    maxDurationSeconds: 600,
    estimateToken: 'unavailable-estimate',
  };
  const mounted = mount(true);
  const statuses = mounted.root.findAll(node => (node.type as string) === 'AccessibleStatus');
  expect(statuses).toHaveLength(1);
  expect(statuses[0]?.props).toMatchObject({
    message: 'agentBriefing.estimateSpendLimitTooLow',
    tone: 'status',
    className: 'text-xs',
  });

  act(() => {
    mounted.unmount();
  });
});

const settledQuote = {
  canGenerate: true,
  estimatedCostMicrodollars: 1000,
  maximumCostMicrodollars: 2_000_000,
  maxDurationSeconds: 600,
  estimateToken: 'settled-quote',
};

it('caches the preview estimate for a short window', () => {
  paid.estimate.value = settledQuote;
  const mounted = mount(true);

  expect(paid.estimateCalls.length).toBeGreaterThan(0);
  expect(paid.estimateCalls.every(call => call.staleTime === 15_000)).toBe(true);

  act(() => {
    mounted.unmount();
  });
});

function changeDuration(mounted: TestRenderer.ReactTestRenderer, value: string): void {
  const [durationField] = mounted.root.findAll(node => (node.type as string) === 'FormField');
  if (!durationField) {
    throw new Error('missing duration field');
  }
  act(() => {
    (durationField.props.onChangeText as (value: string) => void)(value);
  });
}

describe('briefing estimate debounce', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('issues one enabled estimate request for a burst of valid keystrokes after the pause', async () => {
    paid.estimate.value = settledQuote;
    const mounted = mount(true);
    const initialCalls = paid.estimateCalls.length;
    expect(paid.estimateCalls[0]?.enabled).toBe(true);

    changeDuration(mounted, '2');
    changeDuration(mounted, '3');
    changeDuration(mounted, '5');
    expect(paid.estimateCalls.slice(initialCalls).filter(call => call.enabled)).toHaveLength(0);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(300);
    });

    const issued = paid.estimateCalls.slice(initialCalls).filter(call => call.enabled);
    expect(issued).toHaveLength(1);
    expect(issued[0]?.key).toContain('"maxDurationSeconds":300');
    expect(issued[0]?.key).toContain('"maxSpendMicrodollars":2000000');

    act(() => {
      mounted.unmount();
    });
  });

  it('keeps the limits reference and skips debouncing on a formatting-only edit', async () => {
    paid.estimate.value = settledQuote;
    const mounted = mount(true);
    const initialCalls = paid.estimateCalls.length;
    const initialKey = paid.estimateCalls[0]?.key;

    changeDuration(mounted, '10.0');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(300);
    });

    const issued = paid.estimateCalls.slice(initialCalls);
    expect(issued.every(call => call.enabled)).toBe(true);
    expect(issued.every(call => call.key === initialKey)).toBe(true);

    act(() => {
      mounted.unmount();
    });
  });

  it('does not enable the previous estimate key when an invalid field becomes valid again', async () => {
    paid.estimate.value = settledQuote;
    const mounted = mount(true);
    const initialCalls = paid.estimateCalls.length;

    changeDuration(mounted, 'not a duration');
    changeDuration(mounted, '5');
    expect(paid.estimateCalls.slice(initialCalls).some(call => call.enabled)).toBe(false);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(300);
    });

    const issued = paid.estimateCalls.slice(initialCalls).filter(call => call.enabled);
    expect(issued).toHaveLength(1);
    expect(issued[0]?.key).toContain('"maxDurationSeconds":300');

    act(() => {
      mounted.unmount();
    });
  });

  it('confirms with the current limits when Enable is pressed inside the debounce window', async () => {
    paid.estimate.value = settledQuote;
    paid.fetchQuery.mockResolvedValue({
      canGenerate: true,
      estimatedCostMicrodollars: 1000,
      maximumCostMicrodollars: 2_000_000,
      maxDurationSeconds: 300,
      estimateToken: 'current-estimate',
    });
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

    expect(paid.refetch).not.toHaveBeenCalled();
    expect(paid.fetchQuery).toHaveBeenCalledTimes(1);
    const options = paid.fetchQuery.mock.calls[0]?.[0] as {
      queryKey: unknown[];
      staleTime: number;
    };
    expect(options.staleTime).toBe(0);
    const estimateInput = options.queryKey[2] as string;
    expect(estimateInput).toContain('"model":"model-a"');
    expect(estimateInput).toContain('"maxDurationSeconds":300');
    expect(estimateInput).toContain('"maxSpendMicrodollars":2000000');
    expect(paid.alert).toHaveBeenCalledTimes(1);
    const buttons = paid.alert.mock.calls[0]?.[2] as { onPress?: () => void }[];
    act(() => {
      buttons[1]?.onPress?.();
    });
    expect(paid.mutate).toHaveBeenCalledWith({
      organizationId: undefined,
      enabled: true,
      timezone: 'Europe/Berlin',
      language: 'en',
      model: 'model-a',
      maxDurationSeconds: 300,
      maxSpendMicrodollars: 2_000_000,
      estimateToken: 'current-estimate',
    });

    act(() => {
      mounted.unmount();
    });
  });

  it('releases the pending card when the current-limits fetch is rejected inside the window', async () => {
    paid.estimate.value = settledQuote;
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
    expect(paid.announceError).toHaveBeenCalledWith('agentBriefing.estimateUnavailable');
    expect(toast.error).not.toHaveBeenCalled();
    const switchNode = mounted.root.find(node => (node.type as string) === 'Switch');
    const state = switchNode.props as { accessibilityState?: { busy?: boolean } };
    expect(state.accessibilityState?.busy).toBe(false);

    act(() => {
      mounted.unmount();
    });
  });
});

it('announces a failed save through the real toast adapter', () => {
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
