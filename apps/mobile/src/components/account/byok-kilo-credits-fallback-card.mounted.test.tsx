/* eslint-disable max-lines -- one suite covers the card view states and connected read/write behavior. */
import { type ComponentProps, createElement, type ElementType } from 'react';
import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from 'vitest';

import type * as ReactQuery from '@tanstack/react-query';

import '@/i18n';
import { bumpAuthEpoch } from '@/lib/auth/auth-epoch';
import { act, type ReactTestRenderer } from '@/test/renderer';
import { renderWithProviders } from '@/test/render-with-providers';

import {
  ByokKiloCreditsFallbackCard,
  ByokKiloCreditsFallbackCardView,
} from './byok-kilo-credits-fallback-card';

type Fallback = { enabled: boolean };
type MutationInput = { organizationId: string; enabled: boolean };
type MutationContext = {
  previous: Fallback | undefined;
  generation: number;
  generationKey: string;
  authEpoch: number;
};
type MutationOptions = {
  kind?: string;
  mutationFn?: (input: MutationInput, context?: unknown) => Promise<unknown>;
  onMutate?: (
    input: MutationInput
  ) => Promise<MutationContext | undefined> | MutationContext | undefined;
  onError?: (error: Error, input: MutationInput, context?: MutationContext) => void;
  onSettled?: (...args: unknown[]) => void;
};
type QueryResult = {
  data: Fallback | undefined;
  isPending: boolean;
  isError: boolean;
  error: unknown;
  isFetching: boolean;
  refetch: Mock;
};

const state = vi.hoisted(() => {
  const query: QueryResult = {
    data: { enabled: true },
    isPending: false,
    isError: false,
    error: null,
    isFetching: false,
    refetch: vi.fn(),
  };
  return {
    query,
    mutations: [] as MutationOptions[],
    mutate: vi.fn(),
    dispatch: vi.fn(),
    pending: false,
    pendingVariables: undefined as MutationInput | undefined,
    toastError: vi.fn(),
    client: {
      cancelQueries: vi.fn(),
      getQueryData: vi.fn(),
      setQueryData: vi.fn(),
      invalidateQueries: vi.fn(),
    },
  };
});

vi.mock('react-native', () => ({ View: 'View', useColorScheme: () => 'light' }));
vi.mock('@tanstack/react-query', async importOriginal => {
  const actual = await importOriginal<typeof ReactQuery>();
  return {
    ...actual,
    useQuery: () => state.query,
    useMutation: (options: MutationOptions) => {
      state.mutations.push(options);
      return {
        mutate: state.mutate,
        isPending: state.pending,
        variables: state.pendingVariables,
      };
    },
    useQueryClient: () => state.client,
  };
});
vi.mock('sonner-native', () => ({ toast: { error: state.toastError } }));
vi.mock('@/lib/trpc', () => ({
  useTRPC: () => ({
    byok: {
      getKiloCreditsFallback: {
        queryOptions: () => ({}),
        queryKey: (input: { organizationId?: string }) => ['byok', 'getKiloCreditsFallback', input],
      },
      setKiloCreditsFallback: {
        mutationOptions: (options: MutationOptions) => ({
          kind: 'setKiloCreditsFallback',
          mutationFn: state.dispatch,
          ...options,
        }),
      },
    },
  }),
}));
vi.mock('@/components/empty-state', () => ({ StateAction: 'StateAction' }));
vi.mock('@/components/ui/card', () => ({ Card: 'Card' }));
vi.mock('@/components/ui/icons', () => ({ RotateCcw: 'RotateCcw' }));
vi.mock('@/components/ui/skeleton', () => ({ Skeleton: 'Skeleton' }));
vi.mock('@/components/ui/switch', () => ({ Switch: 'Switch' }));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('@/lib/haptics', () => ({ selectionHaptic: vi.fn() }));

const SKELETON = 'Skeleton' as ElementType;
const STATE_ACTION = 'StateAction' as ElementType;
const SWITCH = 'Switch' as ElementType;

let renderer: ReactTestRenderer | undefined = undefined;

async function mountView(props: ComponentProps<typeof ByokKiloCreditsFallbackCardView>) {
  const view = await renderWithProviders(createElement(ByokKiloCreditsFallbackCardView, props));
  renderer = view.renderer;
  return view.renderer.root;
}

async function mountCard() {
  const view = await renderWithProviders(
    createElement(ByokKiloCreditsFallbackCard, { organizationId: 'org_1', canEdit: true })
  );
  renderer = view.renderer;
  return view.renderer.root;
}

function latestMutation() {
  const options = state.mutations.at(-1);
  if (!options) {
    throw new Error('the fallback mutation was never created');
  }
  return options;
}

function switchOf(root: ReactTestRenderer['root']) {
  return root.find(node => Object.is(node.type, SWITCH));
}

function texts(root: ReactTestRenderer['root']) {
  return root.findAll(node => Object.is(node.type, 'Text')).map(node => node.props.children);
}

const QUERY_KEY = ['byok', 'getKiloCreditsFallback', { organizationId: 'org_1' }];

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  state.query = {
    data: { enabled: true },
    isPending: false,
    isError: false,
    error: null,
    isFetching: false,
    refetch: vi.fn(),
  };
  state.mutations = [];
  state.mutate.mockClear();
  state.dispatch.mockReset();
  state.pending = false;
  state.pendingVariables = undefined;
  state.toastError.mockClear();
  state.client.cancelQueries.mockReset();
  state.client.cancelQueries.mockResolvedValue(undefined);
  state.client.getQueryData.mockReset();
  state.client.getQueryData.mockReturnValue({ enabled: true });
  state.client.setQueryData.mockReset();
  state.client.setQueryData.mockImplementation((_key: unknown, value: unknown) => value);
  state.client.invalidateQueries.mockReset();
  state.client.invalidateQueries.mockResolvedValue(undefined);
});

afterEach(() => {
  act(() => renderer?.unmount());
  renderer = undefined;
});

describe('ByokKiloCreditsFallbackCardView', () => {
  it('shows skeleton stand-ins while the setting loads', async () => {
    const root = await mountView({
      enabled: undefined,
      canEdit: true,
      onChange: vi.fn<(value: boolean) => void>(),
    });

    const skeletons = root.findAll(node => Object.is(node.type, SKELETON));
    expect(skeletons.length).toBeGreaterThanOrEqual(3);
    // `bg-muted-soft` keeps the stand-ins visible on the card's `bg-secondary`
    // surface in the light palette, where `bg-skeleton-fill` paints nothing.
    for (const skeleton of skeletons) {
      expect(String(skeleton.props.className)).toContain('bg-muted-soft');
    }
    expect(root.findAll(node => Object.is(node.type, SWITCH))).toHaveLength(0);
    expect(texts(root)).toContain('Fall back to Kilo credits');
  });

  it('retries a failed load that can change', async () => {
    const onRetry = vi.fn<() => void>();
    const root = await mountView({
      enabled: undefined,
      canEdit: true,
      loadFailed: true,
      onRetry,
    });

    expect(texts(root)).toContain('This setting could not be loaded.');
    const retry = root.find(node => Object.is(node.type, STATE_ACTION));
    expect(retry.props.label).toBe('Retry');
    act(() => {
      (retry.props.onPress as () => void)();
    });
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it('leaves a terminal load failure without a retry', async () => {
    const root = await mountView({ enabled: undefined, canEdit: true, loadFailed: true });

    expect(texts(root)).toContain('This setting could not be loaded.');
    expect(root.findAll(node => Object.is(node.type, STATE_ACTION))).toHaveLength(0);
  });

  it('reports the enabled fallback and passes a toggle to the caller', async () => {
    const onChange = vi.fn<(value: boolean) => void>();
    const root = await mountView({ enabled: true, canEdit: true, onChange });

    const fallback = switchOf(root);
    expect(fallback.props.value).toBe(true);
    expect(fallback.props.disabled).toBe(false);
    expect(
      texts(root).some(
        text => typeof text === 'string' && text.includes('charged to the organization')
      )
    ).toBe(true);
    act(() => {
      (fallback.props.onValueChange as (value: boolean) => void)(false);
    });
    expect(onChange).toHaveBeenCalledWith(false);
  });

  it('closes the switch and explains why for a read-only member', async () => {
    const root = await mountView({
      enabled: false,
      canEdit: false,
      onChange: vi.fn<(value: boolean) => void>(),
    });

    const fallback = switchOf(root);
    expect(fallback.props.value).toBe(false);
    expect(fallback.props.disabled).toBe(true);
    expect(texts(root)).toContain('Only organization owners and admins can change this setting.');
    expect(
      texts(root).some(text => typeof text === 'string' && text.includes('never used for them'))
    ).toBe(true);
  });
});

describe('ByokKiloCreditsFallbackCard', () => {
  it('dispatches the organization toggle from the loaded setting', async () => {
    const root = await mountCard();

    act(() => {
      (switchOf(root).props.onValueChange as (value: boolean) => void)(false);
    });

    expect(state.mutate).toHaveBeenCalledWith({ organizationId: 'org_1', enabled: false });
  });

  it('shows the pending toggle value while its write is in flight', async () => {
    state.pending = true;
    state.pendingVariables = { organizationId: 'org_1', enabled: false };
    const root = await mountCard();

    expect(switchOf(root).props.value).toBe(false);
    expect(switchOf(root).props.disabled).toBe(true);
  });

  it('retries a retryable read failure from the card', async () => {
    state.query = {
      data: undefined,
      isPending: false,
      isError: true,
      error: new Error('network dropped'),
      isFetching: false,
      refetch: vi.fn(),
    };
    const root = await mountCard();

    const retry = root.find(node => Object.is(node.type, STATE_ACTION));
    act(() => {
      (retry.props.onPress as () => void)();
    });
    expect(state.query.refetch).toHaveBeenCalledTimes(1);
  });

  it('offers no retry for a terminal read failure', async () => {
    state.query = {
      data: undefined,
      isPending: false,
      isError: true,
      error: { data: { code: 'FORBIDDEN', message: 'Not a member' } },
      isFetching: false,
      refetch: vi.fn(),
    };
    const root = await mountCard();

    expect(root.findAll(node => Object.is(node.type, STATE_ACTION))).toHaveLength(0);
    expect(texts(root)).toContain('This setting could not be loaded.');
  });

  it('optimistically writes, rolls back on failure, and invalidates on settle', async () => {
    await mountCard();
    const options = latestMutation();
    const input = { organizationId: 'org_1', enabled: false };

    const context = await options.onMutate?.(input);
    expect(context).toMatchObject({ previous: { enabled: true }, authEpoch: expect.any(Number) });
    expect(state.client.cancelQueries).toHaveBeenCalledWith({ queryKey: QUERY_KEY });
    expect(state.client.setQueryData).toHaveBeenCalledWith(QUERY_KEY, { enabled: false });

    state.client.setQueryData.mockClear();
    act(() => {
      options.onError?.(new Error('refused'), input, context);
    });
    expect(state.client.setQueryData).toHaveBeenCalledWith(QUERY_KEY, { enabled: true });
    expect(state.toastError).toHaveBeenCalledWith('Could not update the setting.');

    act(() => {
      options.onSettled?.(undefined, new Error('refused'), input, context);
    });
    expect(state.client.invalidateQueries).toHaveBeenCalledWith({ queryKey: QUERY_KEY });
  });

  it('keeps a newer optimistic value when an older write fails', async () => {
    await mountCard();
    const options = latestMutation();
    const firstInput = { organizationId: 'org_1', enabled: false };
    const secondInput = { organizationId: 'org_1', enabled: true };
    const first = await options.onMutate?.(firstInput);
    await options.onMutate?.(secondInput);

    state.client.setQueryData.mockClear();
    act(() => {
      options.onError?.(new Error('stale failure'), firstInput, first);
    });

    expect(state.client.setQueryData).not.toHaveBeenCalled();
  });

  it('drops rollback, toast, and invalidation after an auth epoch change', async () => {
    await mountCard();
    const options = latestMutation();
    const input = { organizationId: 'org_1', enabled: false };
    const context = await options.onMutate?.(input);
    bumpAuthEpoch();

    state.client.setQueryData.mockClear();
    state.toastError.mockClear();
    state.client.invalidateQueries.mockClear();
    act(() => {
      options.onError?.(new Error('stale failure'), input, context);
      options.onSettled?.(undefined, new Error('stale failure'), input, context);
    });

    expect(state.client.setQueryData).not.toHaveBeenCalled();
    expect(state.toastError).not.toHaveBeenCalled();
    expect(state.client.invalidateQueries).not.toHaveBeenCalled();
  });
});
