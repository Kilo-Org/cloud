/* eslint-disable max-lines -- one suite covers both the card view states and the mutation's optimistic cache lifecycle. */
import { createElement, type ReactElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import '@/i18n';
import { act, type ReactTestRenderer, TestRenderer } from '@/test/renderer';

import {
  ByokKiloCreditsFallbackCard,
  ByokKiloCreditsFallbackCardView,
} from './byok-kilo-credits-fallback-card';
import type * as ReactQuery from '@tanstack/react-query';

type FallbackValue = { enabled: boolean };
type QueryInput = { organizationId?: string };
type FallbackMutationInput = { organizationId: string; enabled: boolean };
type MutationContext = { previous?: FallbackValue; generation: number };
type MutationOptions = {
  onMutate?: (
    input: FallbackMutationInput
  ) => Promise<MutationContext | undefined> | MutationContext | undefined;
  onError?: (
    error: Error,
    input: FallbackMutationInput | undefined,
    context: MutationContext | undefined
  ) => void;
  onSettled?: () => void;
};

const state = vi.hoisted(() => ({
  query: {
    data: undefined as FallbackValue | undefined,
    isError: false,
    isFetching: false,
    refetch: vi.fn(),
  },
  pending: false,
  mutate: vi.fn(),
  mutation: undefined as MutationOptions | undefined,
  toastError: vi.fn(),
  client: {
    cancelQueries: vi.fn(),
    getQueryData: vi.fn(),
    setQueryData: vi.fn(),
    invalidateQueries: vi.fn(),
  },
}));

vi.mock('react-native', () => ({ View: 'View', useColorScheme: () => 'light' }));
vi.mock('sonner-native', () => ({ toast: { error: state.toastError } }));
vi.mock('@tanstack/react-query', async importOriginal => {
  const actual = await importOriginal<typeof ReactQuery>();
  return {
    ...actual,
    useQuery: () => ({
      data: state.query.data,
      isError: state.query.isError,
      isFetching: state.query.isFetching,
      isPending: state.query.data === undefined && !state.query.isError,
      refetch: state.query.refetch,
    }),
    useMutation: (options: MutationOptions) => {
      state.mutation = options;
      return { mutate: state.mutate, isPending: state.pending, variables: undefined };
    },
    useQueryClient: () => state.client,
  };
});
vi.mock('@/lib/trpc', () => ({
  useTRPC: () => ({
    byok: {
      getKiloCreditsFallback: {
        queryKey: (input: QueryInput) => ['byok', 'getKiloCreditsFallback', input],
        queryOptions: (input: QueryInput) => ({
          queryKey: ['byok', 'getKiloCreditsFallback', input],
        }),
      },
      setKiloCreditsFallback: {
        mutationOptions: (options: MutationOptions) => ({ ...options }),
      },
    },
  }),
}));
vi.mock('@/components/ui/button', () => ({ Button: 'Button' }));
vi.mock('@/components/ui/card', () => ({ Card: 'Card' }));
vi.mock('@/components/ui/skeleton', () => ({ Skeleton: 'Skeleton' }));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('@/components/ui/row-trailing', async () => {
  const { createElement: create } = await import('react');
  return {
    renderRowTrailing: (
      spec:
        | {
            kind?: string;
            value?: boolean;
            disabled?: boolean;
            accessibilityLabel?: string;
            accessibilityState?: unknown;
            thumbColor?: string;
            trackColor?: Readonly<{ false: string; true: string }>;
            onValueChange?: (next: boolean) => void;
          }
        | undefined
    ) =>
      spec?.kind === 'switch'
        ? create('Switch', {
            value: spec.value,
            disabled: spec.disabled,
            accessibilityLabel: spec.accessibilityLabel,
            accessibilityState: spec.accessibilityState,
            thumbColor: spec.thumbColor,
            trackColor: spec.trackColor,
            onValueChange: spec.onValueChange,
          })
        : null,
  };
});

const TITLE = 'Fall back to Kilo credits';
const DESCRIPTION_ENABLED =
  "Requests that the organization's BYOK keys, members' ChatGPT connections or Claude link cannot serve (rate limited, out of quota, or failing) continue on Kilo's own providers and are charged to the organization's Kilo credits.";
const DESCRIPTION_DISABLED =
  "Requests that the organization's BYOK keys, members' ChatGPT connections or Claude link cannot serve (rate limited, out of quota, or failing) fail with an error instead. The organization's Kilo credits are never used for them.";
const SCOPE_NOTE =
  'Requests for models with no BYOK route, or whose keys and connections are disconnected or all turned off, always use Kilo credits. Auto models always fall back to Kilo credits.';
const READ_ONLY = 'Only organization owners and admins can change this setting.';
const LOAD_FAILED = 'This setting could not be loaded.';

let renderer: ReactTestRenderer | undefined = undefined;

function mount(element: ReactElement) {
  const created: { mounted?: ReactTestRenderer } = {};
  act(() => {
    created.mounted = TestRenderer.create(element);
  });
  const mounted = created.mounted;
  if (!mounted) {
    throw new Error('fallback card did not mount');
  }
  renderer = mounted;
  return mounted.root;
}

const DEFAULT_CARD_PROPS = { organizationId: 'org_1', canEdit: true };

function mountCard(props: { organizationId: string; canEdit: boolean } = DEFAULT_CARD_PROPS) {
  return mount(createElement(ByokKiloCreditsFallbackCard, props));
}

function texts(root: ReactTestRenderer['root']) {
  return root.findAll(node => Object.is(node.type, 'Text')).map(node => node.props.children);
}

function fallbackSwitch(root: ReactTestRenderer['root']) {
  const found = root.findAll(node => Object.is(node.type, 'Switch'));
  const [only] = found;
  if (!only || found.length !== 1) {
    throw new Error(`expected one fallback switch, found ${found.length}`);
  }
  return only;
}

function button(root: ReactTestRenderer['root'], label: string) {
  const found = root.findAll(
    node =>
      Object.is(node.type, 'Button') &&
      node.findAll(child => child.props.children === label).length > 0
  );
  const [only] = found;
  if (!only || found.length !== 1) {
    throw new Error(`expected one ${label} button, found ${found.length}`);
  }
  return only;
}

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  state.query.data = undefined;
  state.query.isError = false;
  state.query.isFetching = false;
  state.query.refetch.mockReset();
  state.pending = false;
  state.mutate.mockReset();
  state.mutation = undefined;
  state.toastError.mockReset();
  state.client.cancelQueries.mockReset();
  state.client.cancelQueries.mockResolvedValue(undefined);
  state.client.getQueryData.mockReset();
  state.client.setQueryData.mockReset();
  state.client.invalidateQueries.mockReset();
  state.client.invalidateQueries.mockResolvedValue(undefined);
});

afterEach(() => {
  act(() => renderer?.unmount());
  renderer = undefined;
});

describe('ByokKiloCreditsFallbackCardView', () => {
  it('renders skeleton placeholders without a switch while loading', () => {
    const root = mount(
      createElement(ByokKiloCreditsFallbackCardView, {
        enabled: undefined,
        canEdit: true,
      })
    );

    expect(texts(root)).toContain(TITLE);
    expect(texts(root)).not.toContain(DESCRIPTION_ENABLED);
    expect(root.findAll(node => Object.is(node.type, 'Skeleton')).length).toBeGreaterThan(0);
    expect(root.findAll(node => Object.is(node.type, 'Switch'))).toHaveLength(0);
  });

  it('renders the load failure and a retry button', () => {
    const onRetry = vi.fn();
    const root = mount(
      createElement(ByokKiloCreditsFallbackCardView, {
        enabled: undefined,
        canEdit: true,
        loadFailed: true,
        onRetry: () => {
          onRetry();
        },
      })
    );

    expect(texts(root)).toContain(LOAD_FAILED);
    expect(root.findAll(node => Object.is(node.type, 'Switch'))).toHaveLength(0);
    act(() => {
      (button(root, 'Retry').props.onPress as () => void)();
    });
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it('renders the enabled description, scope note, and switch', () => {
    const onChange = vi.fn();
    const root = mount(
      createElement(ByokKiloCreditsFallbackCardView, {
        enabled: true,
        canEdit: true,
        onChange: next => {
          onChange(next);
        },
      })
    );

    expect(texts(root)).toEqual(expect.arrayContaining([TITLE, DESCRIPTION_ENABLED, SCOPE_NOTE]));
    const control = fallbackSwitch(root);
    expect(control.props.value).toBe(true);
    expect(control.props.disabled).toBe(false);
    expect(control.props.accessibilityLabel).toBe(TITLE);

    act(() => {
      (control.props.onValueChange as (next: boolean) => void)(false);
    });
    expect(onChange).toHaveBeenCalledWith(false);
  });

  it('renders the disabled description when the setting is off', () => {
    const root = mount(
      createElement(ByokKiloCreditsFallbackCardView, {
        enabled: false,
        canEdit: true,
      })
    );

    expect(texts(root)).toContain(DESCRIPTION_DISABLED);
    expect(fallbackSwitch(root).props.value).toBe(false);
  });

  it('disables the switch and shows the role limit for read-only viewers', () => {
    const onChange = vi.fn();
    const root = mount(
      createElement(ByokKiloCreditsFallbackCardView, {
        enabled: true,
        canEdit: false,
        onChange: next => {
          onChange(next);
        },
      })
    );

    const control = fallbackSwitch(root);
    expect(control.props.disabled).toBe(true);
    expect(control.props.trackColor).toEqual({ false: '#6F6A61', true: '#6F6A61' });
    expect(control.props.thumbColor).toBe('#FFFFFF');
    expect(texts(root)).toContain(READ_ONLY);
    act(() => {
      (control.props.onValueChange as (next: boolean) => void)(false);
    });
    expect(onChange).not.toHaveBeenCalled();
  });
});

describe('ByokKiloCreditsFallbackCard', () => {
  it('refetches the setting when the retry button is pressed', () => {
    state.query.isError = true;
    const root = mountCard();

    act(() => {
      (button(root, 'Retry').props.onPress as () => void)();
    });
    expect(state.query.refetch).toHaveBeenCalledTimes(1);
  });

  it('toggles the organization fallback through the mutation', () => {
    state.query.data = { enabled: true };
    const root = mountCard();

    const control = fallbackSwitch(root);
    expect(control.props.value).toBe(true);
    act(() => {
      (control.props.onValueChange as (next: boolean) => void)(false);
    });
    expect(state.mutate).toHaveBeenCalledWith({ organizationId: 'org_1', enabled: false });
  });

  it('does not mutate for a read-only viewer', () => {
    state.query.data = { enabled: true };
    const root = mountCard({ organizationId: 'org_1', canEdit: false });

    const control = fallbackSwitch(root);
    expect(control.props.disabled).toBe(true);
    act(() => {
      (control.props.onValueChange as (next: boolean) => void)(false);
    });
    expect(state.mutate).not.toHaveBeenCalled();
  });

  it('optimistically updates, rolls back on failure with a toast, and invalidates on settle', async () => {
    state.query.data = { enabled: true };
    mountCard();
    const options = state.mutation;
    if (!options?.onMutate || !options.onError || !options.onSettled) {
      throw new Error('fallback mutation callbacks were not registered');
    }
    const queryKey = ['byok', 'getKiloCreditsFallback', { organizationId: 'org_1' }];
    state.client.getQueryData.mockReturnValue({ enabled: true });
    const input = { organizationId: 'org_1', enabled: false };

    const context = await options.onMutate(input);
    expect(state.client.cancelQueries).toHaveBeenCalledWith({ queryKey });
    expect(state.client.getQueryData).toHaveBeenCalledWith(queryKey);
    expect(state.client.setQueryData).toHaveBeenCalledWith(queryKey, { enabled: false });
    expect(context).toMatchObject({ previous: { enabled: true } });

    state.client.setQueryData.mockClear();
    act(() => {
      options.onError?.(new Error('The server refused'), input, context);
    });
    expect(state.client.setQueryData).toHaveBeenCalledWith(queryKey, { enabled: true });
    expect(state.toastError).toHaveBeenCalledWith('Something went wrong');

    act(() => {
      options.onSettled?.();
    });
    expect(state.client.invalidateQueries).toHaveBeenCalledWith({ queryKey });
  });

  it('does not roll back a newer mutation when an older one fails', async () => {
    state.query.data = { enabled: true };
    mountCard();
    const options = state.mutation;
    if (!options?.onMutate || !options.onError) {
      throw new Error('fallback mutation callbacks were not registered');
    }
    state.client.getQueryData.mockReturnValue({ enabled: true });

    const olderInput = { organizationId: 'org_1', enabled: false };
    const olderContext = await options.onMutate(olderInput);
    await options.onMutate({ organizationId: 'org_1', enabled: true });
    state.client.setQueryData.mockClear();

    act(() => {
      options.onError?.(new Error('The server refused'), olderInput, olderContext);
    });
    expect(state.client.setQueryData).not.toHaveBeenCalled();
  });
});
