import { createElement, type ElementType } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { i18n } from '@/i18n';
import { act, type ReactTestRenderer } from '@/test/renderer';
import { renderWithProviders } from '@/test/render-with-providers';

import { ByokKiloCreditsFallbackCard } from './byok-kilo-credits-fallback-card';
import type * as ReactQuery from '@tanstack/react-query';

type Fallback = { enabled: boolean };
type SetFallbackInput = { organizationId: string; enabled: boolean };
type MutationContext = { generation: number; previous: Fallback | undefined };
type MutationOptions = {
  kind?: string;
  mutationFn?: (input: SetFallbackInput) => Promise<unknown>;
  onMutate?: (input: SetFallbackInput) => Promise<MutationContext | undefined>;
  onError?: (error: Error, input: SetFallbackInput, context: MutationContext | undefined) => void;
  onSettled?: (...args: unknown[]) => void;
};

const state = vi.hoisted(() => {
  let cached: Fallback | undefined = { enabled: true };
  const client = {
    cancelQueries: vi.fn(() => Promise.resolve()),
    invalidateQueries: vi.fn(() => Promise.resolve()),
    getQueryData: vi.fn(() => cached),
    setQueryData: vi.fn((_key: unknown, updater: unknown) => {
      cached =
        typeof updater === 'function'
          ? (updater as (current: Fallback | undefined) => Fallback | undefined)(cached)
          : (updater as Fallback | undefined);
      return cached;
    }),
  };
  return {
    get cache() {
      return cached;
    },
    set cache(next: Fallback | undefined) {
      cached = next;
    },
    isPending: false,
    isError: false,
    isFetching: false,
    refetch: vi.fn(),
    mutate: vi.fn(),
    toastError: vi.fn(),
    mutations: [] as MutationOptions[],
    dispatch: vi.fn(() => Promise.resolve({ enabled: false })),
    client,
  };
});

vi.mock('react-native', () => ({
  I18nManager: { isRTL: false },
  Platform: { OS: 'ios' },
  Pressable: 'Pressable',
  View: 'View',
  useColorScheme: () => 'light',
}));
vi.mock('@tanstack/react-query', async importOriginal => {
  const actual = await importOriginal<typeof ReactQuery>();
  return {
    ...actual,
    useQuery: () => ({
      data: state.cache,
      isPending: state.isPending,
      isError: state.isError,
      error: state.isError ? new Error('fallback read failed') : null,
      isFetching: state.isFetching,
      refetch: state.refetch,
    }),
    useMutation: (options: MutationOptions) => {
      state.mutations.push(options);
      return { mutate: state.mutate, isPending: state.isPending, variables: undefined };
    },
    useQueryClient: () => state.client,
  };
});
vi.mock('@/lib/trpc', () => ({
  useTRPC: () => ({
    byok: {
      getKiloCreditsFallback: {
        queryOptions: (input: { organizationId?: string }) => ({
          queryKey: ['byok', 'getKiloCreditsFallback', input],
        }),
        queryKey: (input: { organizationId?: string }) => ['byok', 'getKiloCreditsFallback', input],
        pathFilter: () => ({ queryKey: ['byok', 'getKiloCreditsFallback'] }),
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
vi.mock('sonner-native', () => ({ toast: { error: state.toastError, success: vi.fn() } }));
vi.mock('@/components/ui/icons', () => ({
  ArrowLeft: 'ArrowLeft',
  ArrowRight: 'ArrowRight',
  Check: 'Check',
  ChevronLeft: 'ChevronLeft',
  ChevronRight: 'ChevronRight',
  LogOut: 'LogOut',
  Logs: 'Logs',
  Square: 'Square',
  SquareCheck: 'SquareCheck',
}));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('@/components/ui/switch', () => ({ Switch: 'Switch' }));
vi.mock('@/components/ui/skeleton', () => ({ Skeleton: 'Skeleton' }));
vi.mock('@/components/query-error', () => ({ QueryError: 'QueryError' }));

const SWITCH = 'Switch' as ElementType;

let renderer: ReactTestRenderer | undefined = undefined;

async function mount(organizationId = 'org_1', canEdit = true) {
  const view = await renderWithProviders(
    createElement(ByokKiloCreditsFallbackCard, { organizationId, canEdit })
  );
  renderer = view.renderer;
  return view.renderer.root;
}

function rerender(organizationId = 'org_1', canEdit = true) {
  act(() => {
    renderer?.update(createElement(ByokKiloCreditsFallbackCard, { organizationId, canEdit }));
  });
  if (!renderer) {
    throw new Error('the card was not mounted');
  }
  return renderer.root;
}

function switchControl(root: ReactTestRenderer['root']) {
  const found = root.findAll(node => Object.is(node.type, SWITCH));
  const [only] = found;
  if (!only || found.length !== 1) {
    throw new Error(`expected one switch, found ${found.length}`);
  }
  return only;
}

function latestMutation() {
  const found = state.mutations.at(-1);
  if (!found) {
    throw new Error('the fallback mutation was never created');
  }
  return found;
}

function texts(root: ReactTestRenderer['root']) {
  return root
    .findAll(node => Object.is(node.type, 'Text'))
    .map(node => node.props.children)
    .filter((child): child is string => typeof child === 'string');
}

beforeEach(() => {
  state.cache = { enabled: true };
  state.isPending = false;
  state.isError = false;
  state.isFetching = false;
  state.mutations = [];
  state.refetch.mockClear();
  state.mutate.mockClear();
  state.toastError.mockClear();
  state.dispatch.mockClear();
  state.client.cancelQueries.mockClear();
  state.client.invalidateQueries.mockClear();
  state.client.getQueryData.mockClear();
  state.client.setQueryData.mockClear();
});

afterEach(() => {
  act(() => renderer?.unmount());
  renderer = undefined;
});

describe('ByokKiloCreditsFallbackCard', () => {
  it('shows a loading skeleton without a switch while the setting loads', async () => {
    state.cache = undefined;
    state.isPending = true;
    const root = await mount();

    expect(root.findAll(node => Object.is(node.type, SWITCH))).toHaveLength(0);
    expect(root.findAll(node => Object.is(node.type, 'Skeleton')).length).toBeGreaterThanOrEqual(3);
    expect(texts(root)).not.toContain(
      i18n.t('profile.providerKeys.kiloCreditsFallback.descriptionEnabled')
    );
  });

  it('shows a retryable error when the setting cannot be loaded', async () => {
    state.cache = undefined;
    state.isError = true;
    const root = await mount();

    const errors = root.findAll(node => Object.is(node.type, 'QueryError'));
    expect(errors).toHaveLength(1);
    const onRetry = errors[0]?.props.onRetry as (() => void) | undefined;
    expect(onRetry).toBeTypeOf('function');
    expect(errors[0]?.props.title).toBe(
      i18n.t('profile.providerKeys.kiloCreditsFallback.loadErrorTitle')
    );
    act(() => {
      onRetry?.();
    });
    expect(state.refetch).toHaveBeenCalledTimes(1);
  });

  it('renders the enabled and disabled descriptions as the switch changes', async () => {
    const root = await mount();
    expect(switchControl(root).props.value).toBe(true);
    expect(switchControl(root).props.disabled).toBe(false);
    expect(texts(root)).toEqual(
      expect.arrayContaining([
        'Fall back to Kilo credits',
        i18n.t('profile.providerKeys.kiloCreditsFallback.descriptionEnabled'),
        i18n.t('profile.providerKeys.kiloCreditsFallback.scopeNote'),
      ])
    );

    state.cache = { enabled: false };
    const disabledRoot = rerender();
    expect(switchControl(disabledRoot).props.value).toBe(false);
    expect(texts(disabledRoot)).toContain(
      i18n.t('profile.providerKeys.kiloCreditsFallback.descriptionDisabled')
    );
  });

  it('shows a disabled switch and owner/admin note for a read-only viewer', async () => {
    const root = await mount('org_1', false);

    expect(switchControl(root).props.disabled).toBe(true);
    expect(texts(root)).toContain(i18n.t('profile.providerKeys.kiloCreditsFallback.readOnly'));
  });

  it('disables the switch while a change is saving', async () => {
    state.isPending = true;
    const root = await mount();

    expect(switchControl(root).props.disabled).toBe(true);
  });

  it('sends the organization and new value when switched', async () => {
    const root = await mount('org_1');

    act(() => {
      (switchControl(root).props.onValueChange as (next: boolean) => void)(false);
    });

    expect(state.mutate).toHaveBeenCalledWith({ organizationId: 'org_1', enabled: false });
  });

  it('writes the new value optimistically and reconciles after the save settles', async () => {
    await mount('org_1');
    const mutation = latestMutation();
    const input = { organizationId: 'org_1', enabled: false };

    const context = await mutation.onMutate?.(input);
    expect(state.cache).toEqual({ enabled: false });

    act(() => {
      mutation.onSettled?.({ enabled: false }, null, input, context);
    });
    expect(state.client.invalidateQueries).toHaveBeenCalledWith({
      queryKey: ['byok', 'getKiloCreditsFallback'],
    });
  });

  it('rolls back to the previous cached value and reports the error when saving fails', async () => {
    state.cache = { enabled: true };
    await mount('org_1');
    const mutation = latestMutation();
    const input = { organizationId: 'org_1', enabled: false };

    const context = await mutation.onMutate?.(input);
    expect(state.cache).toEqual({ enabled: false });

    act(() => {
      mutation.onError?.(new Error('Only owners can change this'), input, context);
    });

    expect(state.cache).toEqual({ enabled: true });
    expect(state.toastError).toHaveBeenCalledWith(i18n.t('common.somethingWentWrong'));
    const restoredRoot = rerender();
    expect(switchControl(restoredRoot).props.value).toBe(true);
  });
});
