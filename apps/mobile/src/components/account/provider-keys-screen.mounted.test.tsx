/* eslint-disable max-lines -- one suite covers the personal and organization scopes, the row controls and every list state, against one mocked data layer. */
import { createElement, type ElementType, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import '@/i18n';
import { announcingToast } from '@/lib/a11y/announcing-toast';
import { bumpAuthEpoch } from '@/lib/auth/auth-epoch';
import { setSignOutActive } from '@/lib/auth/sign-out-state';
import { act, type ReactTestRenderer } from '@/test/renderer';
import { renderWithProviders } from '@/test/render-with-providers';

import { ProviderKeysScreen } from './provider-keys-screen';
import * as ReactQuery from '@tanstack/react-query';

type Key = {
  id: string;
  provider_id: string;
  provider_name: string;
  is_enabled: boolean;
  management_source: string;
  serve_catalog_models?: boolean;
  supports_catalog_mode?: boolean;
  can_change_catalog_mode?: boolean;
};

type KeyMutationInput = {
  id?: string;
  is_enabled?: boolean;
  serve_catalog_models?: boolean;
  keyIds?: string[];
};
type MutationContext = {
  previousRow?: Key;
  previousKeys?: Key[];
  generation?: number;
  authEpoch?: number;
  stale?: boolean;
};
type QueryCacheEvent = {
  type: 'updated' | 'removed';
  query: { queryKey: readonly unknown[]; queryHash: string };
  action?: { type: string };
};
type MutationOptions = {
  kind?: string;
  mutationFn?: (input: KeyMutationInput, context?: unknown) => Promise<unknown>;
  onMutate?: (
    input: KeyMutationInput
  ) => Promise<MutationContext | undefined> | MutationContext | undefined;
  onSuccess?: (
    result: unknown,
    input?: KeyMutationInput,
    context?: MutationContext
  ) => Promise<void> | void;
  onError?: (
    error: Error,
    input?: KeyMutationInput,
    context?: MutationContext
  ) => Promise<void> | void;
  onSettled?: (...args: unknown[]) => void;
};

const state = vi.hoisted(() => {
  const queryCacheListeners = new Set<(event: QueryCacheEvent) => void>();
  const createClient = () => {
    const queryCache = {
      subscribe: (listener: (event: QueryCacheEvent) => void) => {
        queryCacheListeners.add(listener);
        return () => {
          queryCacheListeners.delete(listener);
        };
      },
    };
    return {
      invalidateQueries: vi.fn(),
      cancelQueries: vi.fn(),
      setQueryData: vi.fn(),
      getQueryData: vi.fn(),
      getQueryState: vi.fn(),
      getQueryCache: () => queryCache,
    };
  };
  return {
    keys: [] as Key[],
    queryData: undefined as Key[] | undefined,
    pendingReads: [] as { snapshot: Key[]; canceled: boolean }[],
    error: false,
    errorCause: null as unknown,
    fetchStatus: 'idle' as 'fetching' | 'paused' | 'idle',
    role: 'owner' as string | undefined,
    confirm: vi.fn(),
    alert: vi.fn(),
    toastError: vi.fn(),
    announce: vi.fn(),
    mutations: [] as MutationOptions[],
    dispatch: {
      setEnabled: vi.fn(),
      setCatalogMode: vi.fn(),
      reorder: vi.fn(),
      test: vi.fn(),
      delete: vi.fn(),
    },
    mutate: vi.fn(),
    push: vi.fn(),
    queryCacheListeners,
    createClient,
    client: createClient(),
  };
});

vi.mock('react-native', () => ({
  View: 'View',
  useColorScheme: () => 'light',
  Alert: { alert: (...args: unknown[]) => state.alert(...args) },
  AccessibilityInfo: {
    announceForAccessibility: (...args: unknown[]) => state.announce(...args),
  },
}));
vi.mock('expo-router', () => ({ useRouter: () => ({ push: state.push }) }));
vi.mock('@tanstack/react-query', async importOriginal => {
  // The provider and client stay real so renderWithProviders works; only the
  // hooks the screen calls are replaced.
  const actual = await importOriginal<typeof ReactQuery>();
  return {
    ...actual,
    useQuery: () => ({
      data: state.queryData ?? state.keys,
      isPending: false,
      isError: state.error,
      error: state.errorCause,
      isFetching: false,
      fetchStatus: state.fetchStatus,
      refetch: vi.fn(),
    }),
    useMutation: (options: MutationOptions) => {
      state.mutations.push(options);
      return { mutate: state.mutate, isPending: false, variables: undefined };
    },
    useQueryClient: () => state.client,
  };
});
vi.mock('@/lib/hooks/use-organization-queries', () => ({
  useOrgBoundary: () => ({
    role: state.role,
    // The hook reads `org` from the same membership entry it reads the role
    // from, so a role is exactly what makes the organization resolve.
    org: state.role === undefined ? undefined : { organizationId: 'org_1', role: state.role },
    isResolving: false,
  }),
}));
vi.mock('sonner-native', () => ({
  toast: { error: (...args: unknown[]) => state.toastError(...args), success: vi.fn() },
}));
vi.mock('@/lib/a11y/announcing-toast', () => ({
  announcingToast: { success: vi.fn(), error: vi.fn() },
}));
vi.mock('@/components/ui/dialog', () => ({
  useConfirmDialog: () => ({ confirm: state.confirm, dialog: null }),
}));
vi.mock('@/lib/trpc', () => ({
  useTRPC: () => ({
    byok: {
      list: { queryOptions: () => ({}), queryKey: () => [] },
      setEnabled: {
        mutationOptions: (options: MutationOptions) => ({
          kind: 'setEnabled',
          mutationFn: state.dispatch.setEnabled,
          ...options,
        }),
      },
      setCatalogMode: {
        mutationOptions: (options: MutationOptions) => ({
          kind: 'setCatalogMode',
          mutationFn: state.dispatch.setCatalogMode,
          ...options,
        }),
      },
      reorder: {
        mutationOptions: (options: MutationOptions) => ({
          kind: 'reorder',
          mutationFn: state.dispatch.reorder,
          ...options,
        }),
      },
      testApiKey: {
        mutationOptions: (options: MutationOptions) => ({
          kind: 'test',
          mutationFn: state.dispatch.test,
          ...options,
        }),
      },
      delete: {
        mutationOptions: (options: MutationOptions) => ({
          kind: 'delete',
          mutationFn: state.dispatch.delete,
          ...options,
        }),
      },
    },
  }),
}));
vi.mock('@/components/account/byok-kilo-credits-fallback-card', () => ({
  ByokKiloCreditsFallbackCard: 'ByokKiloCreditsFallbackCard',
}));
vi.mock('@/components/ui/icons', () => ({
  ChevronDown: 'ChevronDown',
  ChevronUp: 'ChevronUp',
  KeyRound: 'KeyRound',
  Plus: 'Plus',
}));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('@/components/ui/button', () => ({ Button: 'Button' }));
vi.mock('@/components/ui/icon-button', () => ({
  IconButton: (props: {
    accessibilityLabel?: string;
    onPress?: () => void;
    children?: ReactNode;
  }) => createElement('IconButton', props, props.children),
}));
vi.mock('@/components/ui/switch', () => ({ Switch: 'Switch' }));
vi.mock('@/components/ui/skeleton', () => ({ Skeleton: 'Skeleton' }));
vi.mock('@/components/empty-state', () => ({
  EmptyState: (props: { action?: ReactNode }) => createElement('EmptyState', props, props.action),
  StateAction: 'StateAction',
}));
vi.mock('@/components/organization/organization-boundary', () => ({
  OrganizationBoundary: 'OrganizationBoundary',
}));
vi.mock('@/components/query-error', () => ({ QueryError: 'QueryError' }));
// The header renders its trailing slot, so the suite can read the screen's one
// create control the way the screen hands it over.
vi.mock('@/components/screen-header', () => ({
  ScreenHeader: (props: { headerRight?: ReactNode }) =>
    createElement('ScreenHeader', null, props.headerRight),
}));
vi.mock('@/components/tab-screen', () => ({ TabScreenScrollView: 'ScrollView' }));

const SWITCH = 'Switch' as ElementType;
const BUTTON = 'Button' as ElementType;
const ICON_BUTTON = 'IconButton' as ElementType;
const STATE_ACTION = 'StateAction' as ElementType;
const FALLBACK_CARD = 'ByokKiloCreditsFallbackCard' as ElementType;

let renderer: ReactTestRenderer | undefined = undefined;

async function mount(organizationId?: string) {
  const view = await renderWithProviders(
    createElement(ProviderKeysScreen, organizationId === undefined ? {} : { organizationId })
  );
  renderer = view.renderer;
  return view.renderer.root;
}

function switchFor(root: ReactTestRenderer['root'], provider: string) {
  const found = root.findAll(
    node => Object.is(node.type, SWITCH) && String(node.props.accessibilityLabel).includes(provider)
  );
  const [only] = found;
  if (!only || found.length !== 1) {
    throw new Error(`expected one switch for ${provider}, found ${found.length}`);
  }
  return only;
}

/** Every `Text` in the row that holds this provider's switch, in render order. */
function textsInRow(root: ReactTestRenderer['root'], provider: string) {
  const row = switchFor(root, provider).parent;
  if (!row) {
    throw new Error(`the ${provider} switch has no row`);
  }
  return row.findAll(node => Object.is(node.type, 'Text')).map(node => node.props.children);
}

function button(root: ReactTestRenderer['root'], label: string) {
  const found = root.findAll(
    node =>
      (Object.is(node.type, BUTTON) ||
        Object.is(node.type, STATE_ACTION) ||
        Object.is(node.type, ICON_BUTTON)) &&
      (node.props.label === label ||
        node.props.accessibilityLabel === label ||
        node.findAll(child => child.props.children === label).length > 0)
  );
  const [first] = found;
  if (!first) {
    throw new Error(`missing ${label} button`);
  }
  return first;
}

function lastConfirm() {
  const call = state.confirm.mock.calls.at(-1)?.[0] as
    | { title: string; message?: string; confirmLabel?: string; onConfirm: () => void }
    | undefined;
  if (!call) {
    throw new Error('confirm was never asked');
  }
  return call;
}

type AlertButton = { text: string; style?: string; onPress?: () => void };

function lastAlert() {
  const call = state.alert.mock.calls.at(-1) as [string, string, AlertButton[]] | undefined;
  if (!call) {
    throw new Error('Alert.alert was never called');
  }
  return { title: call[0], message: call[1], buttons: call[2] };
}

function confirmAlert() {
  const action = lastAlert().buttons.find(candidate => typeof candidate.onPress === 'function');
  if (!action?.onPress) {
    throw new Error('the alert had no confirm action');
  }
  action.onPress();
}

function catalogSwitch(root: ReactTestRenderer['root'], id: string) {
  const found = root.findAll(
    node => Object.is(node.type, SWITCH) && node.props.testID === `provider-key-catalog-mode-${id}`
  );
  const [only] = found;
  if (!only || found.length !== 1) {
    throw new Error(`expected one catalog mode switch for ${id}, found ${found.length}`);
  }
  return only;
}

function priorityButton(root: ReactTestRenderer['root'], id: string, direction: 'up' | 'down') {
  const found = root.findAll(
    node =>
      Object.is(node.type, BUTTON) &&
      node.props.testID === `provider-key-priority-${direction}-${id}`
  );
  const [only] = found;
  if (!only || found.length !== 1) {
    throw new Error(`expected one ${direction} priority button for ${id}, found ${found.length}`);
  }
  return only;
}

function catalogKey(overrides: Partial<Key> = {}): Key {
  return {
    id: 'key-1',
    provider_id: 'anthropic',
    provider_name: 'Anthropic',
    is_enabled: true,
    management_source: 'user',
    serve_catalog_models: false,
    supports_catalog_mode: true,
    can_change_catalog_mode: true,
    ...overrides,
  };
}

/** A mutation the screen registered, whichever order it landed in. */
function mutationFor(kind: string) {
  const found = state.mutations.find(mutation => mutation.kind === kind);
  if (!found) {
    throw new Error(`the ${kind} mutation was never created`);
  }
  return found;
}

/** The newest mutation of this kind the mounted screens registered. */
function latestMutationFor(kind: string) {
  for (let index = state.mutations.length - 1; index >= 0; index -= 1) {
    const found = state.mutations[index];
    if (found?.kind === kind) {
      return found;
    }
  }
  throw new Error(`the ${kind} mutation was never created`);
}

/** The key-test mutation the screen registered, whichever order it landed in. */
function testMutation() {
  return mutationFor('test');
}

/**
 * Simulates a list read that started while a mutation was in flight. The
 * returned delivery applies its old snapshot only if no cancellation reached
 * the query client first, matching an uncancelled refetch overwriting the
 * cache after the mutation's local update.
 */
function startDelayedListRead(snapshot: Key[]) {
  const read = { snapshot, canceled: false };
  state.pendingReads.push(read);
  return () => {
    if (!read.canceled) {
      state.queryData = read.snapshot;
    }
  };
}

/** Emits a query-cache action for the list query to the reconciliation listeners. */
function emitListQueryAction(actionType: 'success' | 'error' | 'invalidate' | 'fetch') {
  const queryKey: readonly unknown[] = [];
  const queryHash = ReactQuery.hashKey(queryKey);
  for (const listener of state.queryCacheListeners) {
    listener({
      type: 'updated',
      query: { queryKey, queryHash },
      action: { type: actionType },
    });
  }
}

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  state.keys = [
    {
      id: 'key-1',
      provider_id: 'anthropic',
      provider_name: 'Anthropic',
      is_enabled: true,
      management_source: 'user',
    },
    // A disabled key renders exactly like an enabled one: the switch carries the
    // state, so the row has no state line to go stale when the key is toggled.
    {
      id: 'key-2b',
      provider_id: 'groq',
      provider_name: 'Groq',
      is_enabled: false,
      management_source: 'user',
    },
  ];
  state.error = false;
  state.errorCause = null;
  state.fetchStatus = 'idle';
  state.role = 'owner';
  state.mutations = [];
  state.queryData = undefined;
  state.pendingReads = [];
  state.mutate.mockClear();
  state.confirm.mockClear();
  state.push.mockClear();
  state.queryCacheListeners.clear();
  state.client = state.createClient();
  state.client.invalidateQueries.mockReset();
  state.client.invalidateQueries.mockResolvedValue(undefined);
  state.client.cancelQueries.mockReset();
  state.client.cancelQueries.mockImplementation(() => {
    for (const read of state.pendingReads) {
      read.canceled = true;
    }
    state.pendingReads = [];
    // Cancelling a paused retryer returns it to idle, as the real query does.
    if (state.fetchStatus !== 'idle') {
      state.fetchStatus = 'idle';
    }
    return Promise.resolve();
  });
  state.client.setQueryData.mockReset();
  state.client.setQueryData.mockImplementation((_key: unknown, updater: unknown) => {
    // A cache write dispatches a success state and clears the previous error.
    state.error = false;
    state.errorCause = null;
    state.queryData =
      typeof updater === 'function'
        ? (updater as (rows: Key[] | undefined) => Key[] | undefined)(state.queryData)
        : (updater as Key[] | undefined);
    return state.queryData;
  });
  state.client.getQueryData.mockReset();
  state.client.getQueryData.mockImplementation(() => state.queryData);
  state.client.getQueryState.mockReset();
  state.client.getQueryState.mockImplementation(() => ({
    status: state.error ? 'error' : 'success',
    fetchStatus: state.fetchStatus,
  }));
  state.alert.mockClear();
  state.toastError.mockClear();
  state.announce.mockClear();
  state.dispatch.setEnabled.mockReset();
  state.dispatch.setCatalogMode.mockReset();
  state.dispatch.reorder.mockReset();
  state.dispatch.test.mockReset();
  state.dispatch.delete.mockReset();
  vi.mocked(announcingToast.success).mockClear();
  vi.mocked(announcingToast.error).mockClear();
});

afterEach(() => {
  act(() => renderer?.unmount());
  renderer = undefined;
});

describe('ProviderKeysScreen', () => {
  it('shows a user key as its provider name with the switch carrying the state', async () => {
    const root = await mount();

    // A user row is its provider name and nothing else: no state line, so the
    // switch is the only place the enabled/disabled state is read from.
    expect(textsInRow(root, 'Groq')).toEqual(['Groq']);
    expect(switchFor(root, 'Groq').props.value).toBe(false);
    expect(textsInRow(root, 'Anthropic')).toEqual(['Anthropic']);
    expect(switchFor(root, 'Anthropic').props.value).toBe(true);
  });

  it('sends the new value when a key is switched off', async () => {
    const root = await mount();

    act(() => {
      (switchFor(root, 'Anthropic').props.onValueChange as (value: boolean) => void)(false);
    });

    expect(state.mutate).toHaveBeenCalledWith({ id: 'key-1', is_enabled: false });
  });

  it('tests a key through the server', async () => {
    const root = await mount();

    act(() => {
      (button(root, 'Test key').props.onPress as () => void)();
    });

    expect(state.mutate).toHaveBeenCalledWith({ id: 'key-1' });
  });

  it('reports the key test verdict in its own words', async () => {
    await mount();

    await act(async () => {
      await testMutation().onSuccess?.({ outcome: 'rejected' });
    });

    expect(announcingToast.error).toHaveBeenCalledWith(
      'The provider rejected this key. Check that it is correct and has not been revoked.'
    );
    expect(announcingToast.success).not.toHaveBeenCalled();

    await act(async () => {
      await testMutation().onSuccess?.({
        outcome: 'ok',
        provider: 'Anthropic',
        model: 'claude-sonnet-4',
      });
    });

    expect(announcingToast.success).toHaveBeenCalledWith(
      'Key works. Provider: Anthropic. Model: claude-sonnet-4.'
    );
  });

  it('reports a failed test request in the same words', async () => {
    await mount();

    await act(async () => {
      await testMutation().onError?.(new Error('socket hang up'));
    });

    expect(announcingToast.error).toHaveBeenCalledWith('The key test failed. Try again.');
  });

  it('announces each provider-key mutation failure', async () => {
    state.keys = [
      catalogKey(),
      catalogKey({ id: 'key-2', provider_id: 'groq', provider_name: 'Groq' }),
    ];
    state.queryData = state.keys.map(row => ({ ...row }));
    await mount();

    const toggleInput = { id: 'key-1', is_enabled: false };
    const setEnabled = mutationFor('setEnabled');
    const toggleContext = await setEnabled.onMutate?.(toggleInput);
    await act(async () => {
      await setEnabled.onError?.(new Error('toggle failed'), toggleInput, toggleContext);
    });
    expect(announcingToast.error).toHaveBeenLastCalledWith('toggle failed');

    const catalogInput = { id: 'key-1', serve_catalog_models: true };
    const setCatalogMode = mutationFor('setCatalogMode');
    const catalogContext = await setCatalogMode.onMutate?.(catalogInput);
    await act(async () => {
      await setCatalogMode.onError?.(
        new Error('catalog mode failed'),
        catalogInput,
        catalogContext
      );
    });
    expect(announcingToast.error).toHaveBeenLastCalledWith('catalog mode failed');

    const reorderInput = { keyIds: ['key-2', 'key-1'] };
    const reorder = latestMutationFor('reorder');
    const reorderContext = await reorder.onMutate?.(reorderInput);
    await act(async () => {
      await reorder.onError?.(new Error('Priority save failed'), reorderInput, reorderContext);
    });
    expect(announcingToast.error).toHaveBeenLastCalledWith('Priority save failed');

    const deleteInput = { id: 'key-1' };
    const remove = mutationFor('delete');
    const deleteContext = await remove.onMutate?.(deleteInput);
    await act(async () => {
      await remove.onError?.(new Error('delete failed'), deleteInput, deleteContext);
    });
    expect(announcingToast.error).toHaveBeenLastCalledWith('delete failed');
  });

  it.each([
    ['incomplete', 'The provider ended the test before it finished. Try again.'],
    ['unsupported-provider', 'This provider is no longer supported. Remove the key.'],
    ['unreadable-key', 'The stored key could not be read. Try again later.'],
  ])('names the %s verdict in its own words', async (outcome, copy) => {
    await mount();

    await act(async () => {
      await testMutation().onSuccess?.({ outcome });
    });

    expect(announcingToast.error).toHaveBeenCalledWith(copy);
    expect(announcingToast.success).not.toHaveBeenCalled();
  });

  it('answers a tap whose outcome this build does not know', async () => {
    await mount();

    await act(async () => {
      await testMutation().onSuccess?.({ outcome: 'rate-limited' });
    });

    expect(announcingToast.error).toHaveBeenCalledWith('The key test failed. Try again.');
    expect(announcingToast.success).not.toHaveBeenCalled();
  });

  it('asks before removing a key and then deletes it', async () => {
    const root = await mount();

    act(() => {
      (button(root, 'Remove').props.onPress as () => void)();
    });

    expect(lastConfirm().title).toBe('Remove the Anthropic key?');
    expect(state.mutate).not.toHaveBeenCalled();

    act(() => {
      lastConfirm().onConfirm();
    });
    expect(state.mutate).toHaveBeenCalledWith({ id: 'key-1' });
  });

  it('closes every control on a key the coding plan manages', async () => {
    state.keys = [
      {
        id: 'key-2',
        provider_id: 'openai',
        provider_name: 'OpenAI',
        is_enabled: true,
        management_source: 'coding_plan',
      },
    ];
    const root = await mount();

    expect(switchFor(root, 'OpenAI').props.disabled).toBe(true);
    expect(button(root, 'Test key').props.disabled).toBe(true);
    const texts = root
      .findAll(node => Object.is(node.type, 'Text'))
      .map(node => node.props.children);
    expect(texts).toContain('Managed by your coding plan');
  });

  it('points an empty account at the add form', async () => {
    state.keys = [];
    const root = await mount();

    expect(
      root.findAll(node => Object.is(node.type, 'EmptyState')).map(node => node.props.title)
    ).toEqual(['No provider keys']);

    act(() => {
      (button(root, 'Add key').props.onPress as () => void)();
    });
    expect(state.push).toHaveBeenCalledWith('/(app)/(tabs)/(3_profile)/provider-key-add');
  });

  it('opens the form on the key it edits, ready to replace the value', async () => {
    const root = await mount();

    act(() => {
      (button(root, 'Edit key').props.onPress as () => void)();
    });

    expect(state.push).toHaveBeenCalledWith({
      pathname: '/(app)/(tabs)/(3_profile)/provider-key-new',
      params: { provider: 'anthropic', id: 'key-1' },
    });
  });

  it('sends the organization with every write when it shows an organization’s keys', async () => {
    const root = await mount('org_1');

    act(() => {
      (switchFor(root, 'Anthropic').props.onValueChange as (value: boolean) => void)(false);
    });
    act(() => {
      (button(root, 'Test key').props.onPress as () => void)();
    });
    act(() => {
      (button(root, 'Remove').props.onPress as () => void)();
    });
    act(() => {
      lastConfirm().onConfirm();
    });

    expect(state.mutate).toHaveBeenCalledWith({
      organizationId: 'org_1',
      id: 'key-1',
      is_enabled: false,
    });
    expect(state.mutate).toHaveBeenCalledWith({ organizationId: 'org_1', id: 'key-1' });
  });

  it('opens the organization’s add form with its scope', async () => {
    state.keys = [];
    const root = await mount('org_1');

    act(() => {
      (button(root, 'Add key').props.onPress as () => void)();
    });

    expect(state.push).toHaveBeenCalledWith({
      pathname: '/(app)/(tabs)/(3_profile)/provider-key-add',
      params: { org: 'org_1' },
    });
  });

  it('shows the fallback card below its keys for personal and organization scopes', async () => {
    const personal = await mount();
    const personalCards = personal.findAll(node => Object.is(node.type, FALLBACK_CARD));
    expect(personalCards).toHaveLength(1);
    expect(personalCards[0]?.props).toMatchObject({ canEdit: true });
    expect(personalCards[0]?.props).not.toHaveProperty('organizationId');

    act(() => {
      renderer?.unmount();
    });
    renderer = undefined;

    const organization = await mount('org_1');
    const cards = organization.findAll(node => Object.is(node.type, FALLBACK_CARD));
    expect(cards).toHaveLength(1);
    expect(cards[0]?.props).toMatchObject({ organizationId: 'org_1', canEdit: true });
  });

  it('keeps the personal fallback editable without an organization role', async () => {
    state.role = undefined;
    const root = await mount();

    const [card] = root.findAll(node => Object.is(node.type, FALLBACK_CARD));
    expect(card?.props).toMatchObject({ canEdit: true });
    expect(card?.props).not.toHaveProperty('organizationId');
  });

  it.each(['billing_manager', 'member'] as const)(
    'marks the organization fallback read-only for a %s',
    async role => {
      state.role = role;
      const root = await mount('org_1');

      expect(root.find(node => Object.is(node.type, FALLBACK_CARD)).props.canEdit).toBe(false);
    }
  );

  it('reads an organization’s keys without offering a member any write', async () => {
    state.role = 'member';
    const root = await mount('org_1');

    expect(switchFor(root, 'Anthropic').props.disabled).toBe(true);
    expect(button(root, 'Test key').props.disabled).toBe(true);
    expect(
      root.findAll(
        node =>
          (Object.is(node.type, BUTTON) || Object.is(node.type, ICON_BUTTON)) &&
          (node.props.accessibilityLabel === 'Add key' ||
            node.findAll(child => child.props.children === 'Add key').length > 0)
      )
    ).toHaveLength(0);
    expect(
      root.findAll(node => Object.is(node.type, 'Text')).map(node => node.props.children)
    ).toContain('Only an organization owner, admin, or billing manager can change its keys.');
  });

  it('leaves an organization it cannot resolve to the boundary', async () => {
    // A failed organization list leaves the role unknown, which is not a
    // membership refusal: the boundary reports the failure, retry included.
    state.role = undefined;
    const root = await mount('org_1');

    const [boundary] = root.findAll(node => Object.is(node.type, 'OrganizationBoundary'));
    expect(boundary?.props.organizationIdOverride).toBe('org_1');
    expect(boundary?.props.title).toBe('Provider keys');
    expect(root.findAll(node => Object.is(node.type, 'QueryError'))).toHaveLength(0);
  });

  it('offers a retry when the list failed for a reason that can change', async () => {
    state.error = true;
    state.errorCause = new Error('The network dropped the request');
    const root = await mount();

    const [queryError] = root.findAll(node => Object.is(node.type, 'QueryError'));
    if (!queryError) {
      throw new Error('missing the failure state');
    }
    expect(queryError.props.variant).toBe('server');
    expect(typeof queryError.props.onRetry).toBe('function');
  });

  it('offers no retry when the server refuses the list itself', async () => {
    state.error = true;
    state.errorCause = { data: { code: 'FORBIDDEN', message: 'Not a member' } };
    const root = await mount();

    const [queryError] = root.findAll(node => Object.is(node.type, 'QueryError'));
    if (!queryError) {
      throw new Error('missing the failure state');
    }
    expect(queryError.props.variant).toBe('permission');
    expect(queryError.props.onRetry).toBeUndefined();
  });

  it('updates the cached row from the setEnabled response without refetching', async () => {
    state.queryData = state.keys.map(row => ({ ...row }));
    await mount();
    const setEnabled = mutationFor('setEnabled');
    const input = { id: 'key-1', is_enabled: false };

    const context = await setEnabled.onMutate?.(input);
    expect(state.client.cancelQueries).toHaveBeenCalledWith({ queryKey: [] });
    expect(state.queryData.find(row => row.id === 'key-1')?.is_enabled).toBe(false);

    const authoritative: Key = {
      id: 'key-1',
      provider_id: 'anthropic',
      provider_name: 'Anthropic (server)',
      is_enabled: false,
      management_source: 'user',
    };
    await act(async () => {
      await setEnabled.onSuccess?.(authoritative, input, context);
      setEnabled.onSettled?.(authoritative, null, input, context);
    });

    expect(state.queryData).toEqual([
      authoritative,
      {
        id: 'key-2b',
        provider_id: 'groq',
        provider_name: 'Groq',
        is_enabled: false,
        management_source: 'user',
      },
    ]);
    expect(state.client.invalidateQueries).not.toHaveBeenCalled();
  });

  it('rolls back only the failed row and ignores a stale toggle failure', async () => {
    state.queryData = state.keys.map(row => ({ ...row }));
    await mount();
    const setEnabled = mutationFor('setEnabled');

    const firstInput = { id: 'key-1', is_enabled: false };
    const firstContext = await setEnabled.onMutate?.(firstInput);
    const secondInput = { id: 'key-2b', is_enabled: true };
    const secondContext = await setEnabled.onMutate?.(secondInput);
    await act(async () => {
      await setEnabled.onError?.(new Error('toggle failed'), firstInput, firstContext);
      setEnabled.onSettled?.(undefined, new Error('toggle failed'), firstInput, firstContext);
    });
    expect(state.queryData.map(row => [row.id, row.is_enabled])).toEqual([
      ['key-1', true],
      ['key-2b', true],
    ]);

    const newerInput = { id: 'key-1', is_enabled: false };
    const newerContext = await setEnabled.onMutate?.(newerInput);
    await act(async () => {
      await setEnabled.onError?.(new Error('stale failure'), firstInput, firstContext);
      setEnabled.onSettled?.(undefined, new Error('stale failure'), newerInput, firstContext);
    });
    expect(state.queryData.find(row => row.id === 'key-1')?.is_enabled).toBe(false);
    expect(state.client.invalidateQueries).not.toHaveBeenCalled();

    await act(async () => {
      await setEnabled.onError?.(new Error('other row failed'), secondInput, secondContext);
      await setEnabled.onError?.(new Error('toggle failed'), newerInput, newerContext);
    });
  });

  it('restores the confirmed row when overlapping toggles both fail', async () => {
    state.queryData = state.keys.map(row => ({ ...row }));
    await mount();
    const setEnabled = mutationFor('setEnabled');
    const firstInput = { id: 'key-1', is_enabled: false };
    const secondInput = { id: 'key-1', is_enabled: true };

    const firstContext = await setEnabled.onMutate?.(firstInput);
    const secondContext = await setEnabled.onMutate?.(secondInput);
    expect(state.queryData.find(row => row.id === 'key-1')?.is_enabled).toBe(true);

    await act(async () => {
      await setEnabled.onError?.(new Error('first toggle failed'), firstInput, firstContext);
    });
    expect(state.queryData.find(row => row.id === 'key-1')?.is_enabled).toBe(true);

    await act(async () => {
      await setEnabled.onError?.(new Error('second toggle failed'), secondInput, secondContext);
    });
    expect(state.queryData.find(row => row.id === 'key-1')?.is_enabled).toBe(true);
    expect(state.client.invalidateQueries).not.toHaveBeenCalled();
  });

  it('cancels a refresh started while a toggle is pending before committing the row', async () => {
    state.queryData = state.keys.map(row => ({ ...row }));
    await mount();
    const setEnabled = mutationFor('setEnabled');
    const input = { id: 'key-1', is_enabled: false };
    const context = await setEnabled.onMutate?.(input);
    const deliverStaleRead = startDelayedListRead(state.keys.map(row => ({ ...row })));
    const authoritative: Key = {
      id: 'key-1',
      provider_id: 'anthropic',
      provider_name: 'Anthropic (server)',
      is_enabled: false,
      management_source: 'user',
    };

    await act(async () => {
      await setEnabled.onSuccess?.(authoritative, input, context);
      setEnabled.onSettled?.(authoritative, null, input, context);
    });
    deliverStaleRead();

    expect(state.queryData[0]).toEqual(authoritative);
    expect(state.client.invalidateQueries).not.toHaveBeenCalled();
  });

  it('cancels a refresh before rolling back to the confirmed row after a mixed toggle outcome', async () => {
    state.queryData = state.keys.map(row => ({ ...row }));
    await mount();
    const setEnabled = mutationFor('setEnabled');
    const disableInput = { id: 'key-1', is_enabled: false };
    const enableInput = { id: 'key-1', is_enabled: true };
    const disableContext = await setEnabled.onMutate?.(disableInput);
    const enableContext = await setEnabled.onMutate?.(enableInput);
    const deliverStaleRead = startDelayedListRead(state.keys.map(row => ({ ...row })));
    const disabled: Key = {
      id: 'key-1',
      provider_id: 'anthropic',
      provider_name: 'Anthropic (server)',
      is_enabled: false,
      management_source: 'user',
    };

    await act(async () => {
      await setEnabled.onSuccess?.(disabled, disableInput, disableContext);
    });
    expect(state.queryData.find(row => row.id === 'key-1')?.is_enabled).toBe(true);

    await act(async () => {
      await setEnabled.onError?.(new Error('enable failed'), enableInput, enableContext);
    });
    deliverStaleRead();

    expect(state.queryData.find(row => row.id === 'key-1')).toEqual(disabled);
    expect(state.client.invalidateQueries).not.toHaveBeenCalled();
  });

  it('drops a toggle whose auth epoch changes while its cancellation is pending', async () => {
    state.queryData = state.keys.map(row => ({ ...row }));
    await mount();
    const setEnabled = mutationFor('setEnabled');
    let releaseCancel: () => void = () => undefined;
    state.client.cancelQueries.mockImplementationOnce(
      () =>
        new Promise<void>(resolve => {
          releaseCancel = resolve;
        })
    );

    const pending = setEnabled.onMutate?.({ id: 'key-1', is_enabled: false });
    expect(state.client.cancelQueries).toHaveBeenCalledWith({ queryKey: [] });
    bumpAuthEpoch();
    releaseCancel();
    const context = await pending;

    expect(context).toBeUndefined();
    expect(state.queryData).toEqual(state.keys);
    expect(state.client.setQueryData).not.toHaveBeenCalled();
    expect(state.client.invalidateQueries).not.toHaveBeenCalled();
  });

  it('drops a toggle whose sign-out starts while its cancellation is pending', async () => {
    state.queryData = state.keys.map(row => ({ ...row }));
    await mount();
    const setEnabled = mutationFor('setEnabled');
    let releaseCancel: () => void = () => undefined;
    state.client.cancelQueries.mockImplementationOnce(
      () =>
        new Promise<void>(resolve => {
          releaseCancel = resolve;
        })
    );

    const pending = setEnabled.onMutate?.({ id: 'key-1', is_enabled: false });
    setSignOutActive(true);
    try {
      releaseCancel();
      const context = await pending;

      expect(context).toBeUndefined();
      expect(state.queryData).toEqual(state.keys);
      expect(state.client.setQueryData).not.toHaveBeenCalled();
    } finally {
      setSignOutActive(false);
    }
  });

  it('keeps a newer mount’s toggle when an unmounted screen’s success arrives late', async () => {
    state.queryData = state.keys.map(row => ({ ...row }));
    await mount();
    const firstScreen = mutationFor('setEnabled');
    const disableInput = { id: 'key-1', is_enabled: false };
    const disableContext = await firstScreen.onMutate?.(disableInput);
    expect(state.queryData.find(row => row.id === 'key-1')?.is_enabled).toBe(false);

    act(() => {
      renderer?.unmount();
    });
    renderer = undefined;
    await mount();
    const secondScreen = latestMutationFor('setEnabled');
    const enableInput = { id: 'key-1', is_enabled: true };
    const enableContext = await secondScreen.onMutate?.(enableInput);
    const authoritativeEnabled: Key = {
      id: 'key-1',
      provider_id: 'anthropic',
      provider_name: 'Anthropic (enabled on the server)',
      is_enabled: true,
      management_source: 'user',
    };
    await act(async () => {
      await secondScreen.onSuccess?.(authoritativeEnabled, enableInput, enableContext);
    });
    expect(state.queryData.find(row => row.id === 'key-1')).toEqual(authoritativeEnabled);

    const lateDisabled: Key = {
      id: 'key-1',
      provider_id: 'anthropic',
      provider_name: 'Anthropic (stale response)',
      is_enabled: false,
      management_source: 'user',
    };
    await act(async () => {
      await firstScreen.onSuccess?.(lateDisabled, disableInput, disableContext);
    });

    expect(state.queryData.find(row => row.id === 'key-1')).toEqual(authoritativeEnabled);
    expect(state.client.invalidateQueries).toHaveBeenCalledTimes(1);
    expect(state.client.invalidateQueries).toHaveBeenCalledWith({ queryKey: [] });
  });

  it('reconciles overlapping toggles that both succeed', async () => {
    state.queryData = state.keys.map(row => ({ ...row }));
    await mount();
    const setEnabled = mutationFor('setEnabled');
    const disableInput = { id: 'key-1', is_enabled: false };
    const enableInput = { id: 'key-1', is_enabled: true };
    const disableContext = await setEnabled.onMutate?.(disableInput);
    const enableContext = await setEnabled.onMutate?.(enableInput);
    const disabled: Key = {
      id: 'key-1',
      provider_id: 'anthropic',
      provider_name: 'Anthropic (disabled)',
      is_enabled: false,
      management_source: 'user',
    };
    const enabled: Key = {
      id: 'key-1',
      provider_id: 'anthropic',
      provider_name: 'Anthropic (enabled)',
      is_enabled: true,
      management_source: 'user',
    };

    await act(async () => {
      await setEnabled.onSuccess?.(disabled, disableInput, disableContext);
    });
    expect(state.client.invalidateQueries).not.toHaveBeenCalled();

    await act(async () => {
      await setEnabled.onSuccess?.(enabled, enableInput, enableContext);
    });
    expect(state.client.invalidateQueries).toHaveBeenCalledTimes(1);
    expect(state.client.invalidateQueries).toHaveBeenCalledWith({ queryKey: [] });
  });

  it('dispatches a toggle for the current account', async () => {
    state.queryData = state.keys.map(row => ({ ...row }));
    await mount();
    const setEnabled = mutationFor('setEnabled');
    const input = { id: 'key-1', is_enabled: false };
    const context = await setEnabled.onMutate?.(input);
    expect(context).toBeDefined();
    const updated = { id: 'key-1', is_enabled: false };
    state.dispatch.setEnabled.mockResolvedValueOnce(updated);

    await expect(setEnabled.mutationFn?.(input)).resolves.toEqual(updated);
    expect(state.dispatch.setEnabled).toHaveBeenCalledTimes(1);
    await act(async () => {
      await setEnabled.onSuccess?.(updated, input, context);
    });
  });

  it('reconciles instead of patching the cache when the list was in error', async () => {
    state.queryData = state.keys.map(row => ({ ...row }));
    state.error = true;
    await mount();
    const setEnabled = mutationFor('setEnabled');
    const input = { id: 'key-1', is_enabled: false };
    const context = await setEnabled.onMutate?.(input);
    expect(context?.stale).toBe(true);
    expect(state.client.setQueryData).not.toHaveBeenCalled();
    expect(state.error).toBe(true);
    const authoritative: Key = {
      id: 'key-1',
      provider_id: 'anthropic',
      provider_name: 'Anthropic (server)',
      is_enabled: false,
      management_source: 'user',
    };

    await act(async () => {
      await setEnabled.onSuccess?.(authoritative, input, context);
    });

    expect(state.client.invalidateQueries).toHaveBeenCalledWith({ queryKey: [] });
    expect(state.client.setQueryData).not.toHaveBeenCalled();
    expect(state.error).toBe(true);
    expect(state.queryData.find(row => row.id === 'key-1')?.is_enabled).toBe(true);
  });

  it('reconciles instead of patching the cache when the list was paused', async () => {
    state.queryData = state.keys.map(row => ({ ...row }));
    state.fetchStatus = 'paused';
    await mount();
    const setEnabled = mutationFor('setEnabled');
    const input = { id: 'key-1', is_enabled: false };
    const context = await setEnabled.onMutate?.(input);
    expect(context?.stale).toBe(true);
    expect(state.client.cancelQueries).toHaveBeenCalledWith({ queryKey: [] });
    expect(state.fetchStatus).toBe('idle');
    expect(state.client.setQueryData).not.toHaveBeenCalled();
    expect(state.queryData.find(row => row.id === 'key-1')?.is_enabled).toBe(true);
    const authoritative: Key = {
      id: 'key-1',
      provider_id: 'anthropic',
      provider_name: 'Anthropic (server)',
      is_enabled: false,
      management_source: 'user',
    };

    await act(async () => {
      await setEnabled.onSuccess?.(authoritative, input, context);
    });

    expect(state.client.invalidateQueries).toHaveBeenCalledWith({ queryKey: [] });
    expect(state.client.setQueryData).not.toHaveBeenCalled();
    expect(state.queryData.find(row => row.id === 'key-1')?.is_enabled).toBe(true);
  });

  it('refuses to dispatch a toggle after its epoch changes during cancellation', async () => {
    state.queryData = state.keys.map(row => ({ ...row }));
    await mount();
    const setEnabled = mutationFor('setEnabled');
    let releaseCancel: () => void = () => undefined;
    state.client.cancelQueries.mockImplementationOnce(
      () =>
        new Promise<void>(resolve => {
          releaseCancel = resolve;
        })
    );

    const input = { id: 'key-1', is_enabled: false };
    const pending = setEnabled.onMutate?.(input);
    bumpAuthEpoch();
    releaseCancel();
    const context = await pending;

    expect(context).toBeUndefined();
    await expect(setEnabled.mutationFn?.(input)).rejects.toThrow();
    expect(state.dispatch.setEnabled).not.toHaveBeenCalled();
    expect(state.client.setQueryData).not.toHaveBeenCalled();
  });

  it('refuses to dispatch a delete after its epoch changes during cancellation', async () => {
    state.queryData = state.keys.map(row => ({ ...row }));
    await mount();
    const remove = mutationFor('delete');
    let releaseCancel: () => void = () => undefined;
    state.client.cancelQueries.mockImplementationOnce(
      () =>
        new Promise<void>(resolve => {
          releaseCancel = resolve;
        })
    );

    const input = { id: 'key-1' };
    const pending = remove.onMutate?.(input);
    bumpAuthEpoch();
    releaseCancel();
    const context = await pending;

    expect(context).toBeUndefined();
    await expect(remove.mutationFn?.(input)).rejects.toThrow();
    expect(state.dispatch.delete).not.toHaveBeenCalled();
    expect(state.client.setQueryData).not.toHaveBeenCalled();
  });

  it('removes a deleted key from the cache and reaches the empty state', async () => {
    state.queryData = state.keys.map(row => ({ ...row }));
    const root = await mount();
    const remove = mutationFor('delete');

    const firstInput = { id: 'key-1' };
    const firstContext = await remove.onMutate?.(firstInput);
    expect(state.client.cancelQueries).toHaveBeenCalledWith({ queryKey: [] });
    await act(async () => {
      await remove.onSuccess?.({ success: true }, firstInput, firstContext);
      remove.onSettled?.({ success: true }, null, firstInput, firstContext);
    });
    expect(state.queryData.map(row => row.id)).toEqual(['key-2b']);
    expect(state.client.invalidateQueries).not.toHaveBeenCalled();

    const secondInput = { id: 'key-2b' };
    const secondContext = await remove.onMutate?.(secondInput);
    await act(async () => {
      await remove.onSuccess?.({ success: true }, secondInput, secondContext);
      remove.onSettled?.({ success: true }, null, secondInput, secondContext);
    });
    expect(state.queryData).toEqual([]);
    expect(state.client.invalidateQueries).not.toHaveBeenCalled();

    act(() => {
      renderer?.update(createElement(ProviderKeysScreen, {}));
    });
    expect(
      (renderer?.root ?? root).findAll(node => Object.is(node.type, 'EmptyState'))
    ).toHaveLength(1);
  });

  it('leaves the cached keys untouched when sign-out starts before delete settles', async () => {
    state.queryData = state.keys.map(row => ({ ...row }));
    await mount();
    const remove = mutationFor('delete');
    const input = { id: 'key-1' };
    const context = await remove.onMutate?.(input);

    setSignOutActive(true);
    try {
      await act(async () => {
        await remove.onSuccess?.({ success: true }, input, context);
        remove.onSettled?.({ success: true }, null, input, context);
      });
      expect(state.queryData).toEqual(state.keys);
      expect(state.client.invalidateQueries).not.toHaveBeenCalled();
    } finally {
      setSignOutActive(false);
    }
  });

  it('leaves the cached keys untouched when delete fails', async () => {
    state.queryData = state.keys.map(row => ({ ...row }));
    await mount();
    const remove = mutationFor('delete');
    const input = { id: 'key-1' };
    const context = await remove.onMutate?.(input);

    await act(async () => {
      await remove.onError?.(new Error('delete failed'), input, context);
      remove.onSettled?.(undefined, new Error('delete failed'), input, context);
    });

    expect(state.queryData).toEqual(state.keys);
    expect(state.client.invalidateQueries).not.toHaveBeenCalled();
  });

  it('does not update the cached keys when the account changes before delete settles', async () => {
    state.queryData = state.keys.map(row => ({ ...row }));
    await mount();
    const remove = mutationFor('delete');
    const input = { id: 'key-1' };
    const context = await remove.onMutate?.(input);

    bumpAuthEpoch();
    await act(async () => {
      await remove.onSuccess?.({ success: true }, input, context);
      remove.onSettled?.({ success: true }, null, input, context);
    });

    expect(state.queryData).toEqual(state.keys);
    expect(state.client.invalidateQueries).not.toHaveBeenCalled();
  });

  it('cancels a refresh started while a delete is pending before removing the row', async () => {
    state.queryData = state.keys.map(row => ({ ...row }));
    await mount();
    const remove = mutationFor('delete');
    const input = { id: 'key-1' };
    const context = await remove.onMutate?.(input);
    const deliverStaleRead = startDelayedListRead(state.keys.map(row => ({ ...row })));

    await act(async () => {
      await remove.onSuccess?.({ success: true }, input, context);
      remove.onSettled?.({ success: true }, null, input, context);
    });
    deliverStaleRead();

    expect(state.queryData.map(row => row.id)).toEqual(['key-2b']);
    expect(state.client.invalidateQueries).not.toHaveBeenCalled();
  });

  it('reconciles instead of removing the row when the list was paused', async () => {
    state.queryData = state.keys.map(row => ({ ...row }));
    state.fetchStatus = 'paused';
    await mount();
    const remove = mutationFor('delete');
    const input = { id: 'key-1' };
    const context = await remove.onMutate?.(input);
    expect(context?.stale).toBe(true);
    expect(state.fetchStatus).toBe('idle');

    await act(async () => {
      await remove.onSuccess?.({ success: true }, input, context);
      remove.onSettled?.({ success: true }, null, input, context);
    });

    expect(state.client.invalidateQueries).toHaveBeenCalledWith({ queryKey: [] });
    expect(state.client.setQueryData).not.toHaveBeenCalled();
    expect(state.queryData.map(row => row.id)).toEqual(['key-1', 'key-2b']);
  });

  it.each(['paused', 'error'] as const)(
    'rolls back a failed toggle that became %s mid-flight and reconciles',
    async staleKind => {
      state.queryData = state.keys.map(row => ({ ...row }));
      await mount();
      const setEnabled = mutationFor('setEnabled');
      const input = { id: 'key-1', is_enabled: false };
      const context = await setEnabled.onMutate?.(input);
      expect(context?.stale).toBe(false);
      expect(state.queryData.find(row => row.id === 'key-1')?.is_enabled).toBe(false);

      if (staleKind === 'paused') {
        state.fetchStatus = 'paused';
      } else {
        state.error = true;
      }

      await act(async () => {
        await setEnabled.onError?.(new Error('toggle failed'), input, context);
        await Promise.resolve();
      });

      expect(state.queryData.find(row => row.id === 'key-1')?.is_enabled).toBe(true);
      expect(state.client.invalidateQueries).toHaveBeenCalledWith({ queryKey: [] });
    }
  );

  it('keeps the list reconciling after an invalidation without a completed read', async () => {
    state.queryData = state.keys.map(row => ({ ...row }));
    state.fetchStatus = 'paused';
    await mount();
    const setEnabled = mutationFor('setEnabled');
    const firstInput = { id: 'key-1', is_enabled: false };
    const firstContext = await setEnabled.onMutate?.(firstInput);
    const authoritative: Key = {
      id: 'key-1',
      provider_id: 'anthropic',
      provider_name: 'Anthropic (server)',
      is_enabled: false,
      management_source: 'user',
    };

    await act(async () => {
      await setEnabled.onSuccess?.(authoritative, firstInput, firstContext);
    });
    expect(state.client.invalidateQueries).toHaveBeenCalledTimes(1);

    // Invalidation can resolve without a fetch (inactive observer) or settle
    // after cancellation; neither counts as a completed read.
    emitListQueryAction('invalidate');
    emitListQueryAction('fetch');
    const secondInput = { id: 'key-2b', is_enabled: true };
    const secondContext = await setEnabled.onMutate?.(secondInput);
    expect(secondContext?.stale).toBe(true);
    expect(state.queryData.find(row => row.id === 'key-2b')?.is_enabled).toBe(false);

    emitListQueryAction('success');
    const thirdInput = { id: 'key-2b', is_enabled: true };
    const thirdContext = await setEnabled.onMutate?.(thirdInput);
    expect(thirdContext?.stale).toBe(false);
    expect(state.queryData.find(row => row.id === 'key-2b')?.is_enabled).toBe(true);
  });

  it('restores the confirmed row when a newer stale toggle fails after an older fresh toggle', async () => {
    state.queryData = state.keys.map(row => ({ ...row }));
    await mount();
    const setEnabled = mutationFor('setEnabled');
    const firstInput = { id: 'key-1', is_enabled: false };
    const firstContext = await setEnabled.onMutate?.(firstInput);
    expect(firstContext?.stale).toBe(false);
    expect(state.queryData.find(row => row.id === 'key-1')?.is_enabled).toBe(false);

    state.fetchStatus = 'paused';
    const secondInput = { id: 'key-1', is_enabled: true };
    const secondContext = await setEnabled.onMutate?.(secondInput);
    expect(secondContext?.stale).toBe(true);
    expect(state.queryData.find(row => row.id === 'key-1')?.is_enabled).toBe(false);

    await act(async () => {
      await setEnabled.onError?.(new Error('older toggle failed'), firstInput, firstContext);
    });
    expect(state.queryData.find(row => row.id === 'key-1')?.is_enabled).toBe(false);

    await act(async () => {
      await setEnabled.onError?.(new Error('newer toggle failed'), secondInput, secondContext);
    });
    expect(state.queryData.find(row => row.id === 'key-1')?.is_enabled).toBe(true);
    expect(state.client.invalidateQueries).toHaveBeenCalledWith({ queryKey: [] });
  });

  it('keeps toggles on different rows reconciling instead of canceling each other', async () => {
    state.queryData = state.keys.map(row => ({ ...row }));
    state.fetchStatus = 'paused';
    await mount();
    const setEnabled = mutationFor('setEnabled');
    const key1Input = { id: 'key-1', is_enabled: false };
    const key2Input = { id: 'key-2b', is_enabled: true };

    const firstContext = await setEnabled.onMutate?.(key1Input);
    expect(firstContext?.stale).toBe(true);
    expect(state.client.cancelQueries).toHaveBeenCalledTimes(1);
    expect(state.fetchStatus).toBe('idle');

    const secondContext = await setEnabled.onMutate?.(key2Input);
    expect(secondContext?.stale).toBe(true);
    expect(state.client.cancelQueries).toHaveBeenCalledTimes(1);
    expect(state.queryData.map(row => [row.id, row.is_enabled])).toEqual([
      ['key-1', true],
      ['key-2b', false],
    ]);

    const [firstKey, secondKey] = state.keys;
    if (!firstKey || !secondKey) {
      throw new Error('missing seeded keys');
    }
    const updatedKey1: Key = { ...firstKey, is_enabled: false };
    const updatedKey2: Key = { ...secondKey, is_enabled: true };
    await act(async () => {
      await setEnabled.onSuccess?.(updatedKey1, key1Input, firstContext);
      await setEnabled.onSuccess?.(updatedKey2, key2Input, secondContext);
    });

    expect(state.client.invalidateQueries).toHaveBeenCalledTimes(2);
    expect(state.client.cancelQueries).toHaveBeenCalledTimes(1);
    expect(state.client.setQueryData).not.toHaveBeenCalled();
    expect(state.queryData.map(row => [row.id, row.is_enabled])).toEqual([
      ['key-1', true],
      ['key-2b', false],
    ]);
  });

  it('restores the confirmed row when an older toggle fails after a stale success', async () => {
    state.queryData = state.keys.map(row => ({ ...row }));
    await mount();
    const setEnabled = mutationFor('setEnabled');
    const firstInput = { id: 'key-1', is_enabled: false };
    const firstContext = await setEnabled.onMutate?.(firstInput);
    expect(firstContext?.stale).toBe(false);
    expect(state.queryData.find(row => row.id === 'key-1')?.is_enabled).toBe(false);

    state.fetchStatus = 'paused';
    const secondInput = { id: 'key-1', is_enabled: true };
    const secondContext = await setEnabled.onMutate?.(secondInput);
    expect(secondContext?.stale).toBe(true);
    expect(state.queryData.find(row => row.id === 'key-1')?.is_enabled).toBe(false);

    const authoritative: Key = {
      id: 'key-1',
      provider_id: 'anthropic',
      provider_name: 'Anthropic (stale confirmation)',
      is_enabled: true,
      management_source: 'user',
    };
    await act(async () => {
      await setEnabled.onSuccess?.(authoritative, secondInput, secondContext);
    });
    expect(state.client.invalidateQueries).toHaveBeenCalledTimes(1);
    expect(state.queryData.find(row => row.id === 'key-1')).toEqual(authoritative);

    await act(async () => {
      await setEnabled.onError?.(new Error('older toggle failed'), firstInput, firstContext);
    });

    expect(state.queryData.find(row => row.id === 'key-1')).toEqual(authoritative);
    expect(state.client.invalidateQueries).toHaveBeenCalledWith({ queryKey: [] });
  });

  it('restores the confirmed row when an older fresh toggle fails before a newer stale toggle succeeds', async () => {
    state.queryData = state.keys.map(row => ({ ...row }));
    await mount();
    const setEnabled = mutationFor('setEnabled');
    const firstInput = { id: 'key-1', is_enabled: false };
    const firstContext = await setEnabled.onMutate?.(firstInput);
    expect(firstContext?.stale).toBe(false);
    expect(state.queryData.find(row => row.id === 'key-1')?.is_enabled).toBe(false);

    state.fetchStatus = 'paused';
    const secondInput = { id: 'key-1', is_enabled: true };
    const secondContext = await setEnabled.onMutate?.(secondInput);
    expect(secondContext?.stale).toBe(true);
    expect(state.queryData.find(row => row.id === 'key-1')?.is_enabled).toBe(false);

    await act(async () => {
      await setEnabled.onError?.(new Error('older toggle failed'), firstInput, firstContext);
    });
    expect(state.queryData.find(row => row.id === 'key-1')?.is_enabled).toBe(false);

    const authoritative: Key = {
      id: 'key-1',
      provider_id: 'anthropic',
      provider_name: 'Anthropic (stale confirmation)',
      is_enabled: true,
      management_source: 'user',
    };
    await act(async () => {
      await setEnabled.onSuccess?.(authoritative, secondInput, secondContext);
    });

    expect(state.queryData.find(row => row.id === 'key-1')).toEqual(authoritative);
    expect(state.client.invalidateQueries).toHaveBeenCalledWith({ queryKey: [] });
  });

  it('does not roll back a pending toggle when a server read confirms the optimistic row', async () => {
    state.queryData = state.keys.map(row => ({ ...row }));
    await mount();
    const setEnabled = mutationFor('setEnabled');
    const input = { id: 'key-1', is_enabled: false };
    const context = await setEnabled.onMutate?.(input);
    const optimisticRow = state.queryData.find(row => row.id === 'key-1');
    expect(optimisticRow?.is_enabled).toBe(false);

    // Structural sharing keeps the exact optimistic row object when the
    // authoritative read returns the same values.
    emitListQueryAction('success');
    expect(state.queryData.find(row => row.id === 'key-1')).toBe(optimisticRow);
    state.client.setQueryData.mockClear();
    state.fetchStatus = 'paused';

    await act(async () => {
      await setEnabled.onError?.(new Error('toggle failed'), input, context);
    });

    expect(state.queryData.find(row => row.id === 'key-1')).toBe(optimisticRow);
    expect(state.client.setQueryData).not.toHaveBeenCalled();
    expect(state.client.invalidateQueries).toHaveBeenCalledWith({ queryKey: [] });
  });

  it('does not overwrite a refetched row when a pending toggle fails stale', async () => {
    state.queryData = state.keys.map(row => ({ ...row }));
    await mount();
    const setEnabled = mutationFor('setEnabled');
    const input = { id: 'key-1', is_enabled: false };
    const context = await setEnabled.onMutate?.(input);
    expect(state.queryData.find(row => row.id === 'key-1')?.is_enabled).toBe(false);

    // A retry/refetch settles with authoritative server rows that replace the
    // optimistic snapshot while the mutation is still pending.
    const refreshed: Key = {
      id: 'key-1',
      provider_id: 'anthropic',
      provider_name: 'Anthropic (refetched)',
      is_enabled: false,
      management_source: 'user',
    };
    state.queryData = state.keys.map(row => (row.id === 'key-1' ? refreshed : { ...row }));
    state.client.setQueryData.mockClear();
    state.fetchStatus = 'paused';

    await act(async () => {
      await setEnabled.onError?.(new Error('toggle failed'), input, context);
    });

    expect(state.queryData[0]).toEqual(refreshed);
    expect(state.client.setQueryData).not.toHaveBeenCalled();
    expect(state.client.invalidateQueries).toHaveBeenCalledWith({ queryKey: [] });
  });

  it('rolls a reused toggle track back to the row confirmed by a settled read', async () => {
    state.queryData = state.keys.map(row => ({ ...row }));
    await mount();
    const setEnabled = mutationFor('setEnabled');
    const input = { id: 'key-1', is_enabled: false };
    const firstContext = await setEnabled.onMutate?.(input);
    expect(firstContext?.stale).toBe(false);
    expect(state.queryData.find(row => row.id === 'key-1')?.is_enabled).toBe(false);

    const refreshed: Key = {
      id: 'key-1',
      provider_id: 'anthropic',
      provider_name: 'Anthropic (server)',
      is_enabled: true,
      management_source: 'user',
    };
    state.queryData = state.keys.map(row => (row.id === 'key-1' ? refreshed : { ...row }));
    emitListQueryAction('success');

    const secondContext = await setEnabled.onMutate?.(input);
    expect(secondContext?.stale).toBe(false);
    expect(state.queryData.find(row => row.id === 'key-1')).toEqual({
      ...refreshed,
      is_enabled: false,
    });

    await act(async () => {
      await setEnabled.onError?.(new Error('toggle failed'), input, secondContext);
    });

    expect(state.queryData.find(row => row.id === 'key-1')).toEqual(refreshed);
  });

  it('hides the catalog mode switch when the provider has no catalog mappings', async () => {
    state.keys = [catalogKey({ supports_catalog_mode: false, serve_catalog_models: false })];
    const root = await mount();

    expect(
      root.findAll(
        node =>
          Object.is(node.type, SWITCH) && node.props.testID === 'provider-key-catalog-mode-key-1'
      )
    ).toEqual([]);
  });

  it('shows the catalog mode switch for a key already in catalog mode without provider mappings', async () => {
    state.keys = [
      catalogKey({
        supports_catalog_mode: false,
        serve_catalog_models: true,
        can_change_catalog_mode: true,
      }),
    ];
    const root = await mount();

    const toggle = catalogSwitch(root, 'key-1');
    expect(toggle.props.value).toBe(true);
    expect(toggle.props.disabled).toBe(false);
  });

  it('keeps organization key controls editable while the catalog switch is read-only for a billing manager', async () => {
    state.role = 'billing_manager';
    state.keys = [catalogKey({ can_change_catalog_mode: false })];
    const root = await mount('org_1');

    expect(switchFor(root, 'Anthropic').props.disabled).toBe(false);
    expect(button(root, 'Test key').props.disabled).toBe(false);
    expect(button(root, 'Edit key').props.disabled).toBe(false);
    expect(button(root, 'Remove').props.disabled).toBe(false);

    const toggle = catalogSwitch(root, 'key-1');
    expect(toggle.props.disabled).toBe(true);
    expect(toggle.props.accessibilityHint).toBe(
      'Only organization owners and admins can change this setting.'
    );

    const titles = root.findAll(
      node => Object.is(node.type, 'Text') && node.props.children === 'Use Kilo catalog model IDs'
    );
    expect(titles).toHaveLength(1);
    expect(String(titles[0]?.props.className)).toContain('text-ink2');
    const texts = root
      .findAll(node => Object.is(node.type, 'Text'))
      .map(node => node.props.children);
    expect(texts).toContain('Only organization owners and admins can change this setting.');
  });

  it('keeps a managed key catalog switch disabled without the organization read-only note', async () => {
    state.keys = [
      catalogKey({
        id: 'key-2',
        management_source: 'coding_plan',
        can_change_catalog_mode: false,
      }),
    ];
    const root = await mount('org_1');

    expect(catalogSwitch(root, 'key-2').props.disabled).toBe(true);
    const texts = root
      .findAll(node => Object.is(node.type, 'Text'))
      .map(node => node.props.children);
    expect(texts).toContain('Managed by your coding plan');
    expect(texts).not.toContain('Only organization owners and admins can change this setting.');
  });

  it('confirms turning catalog mode on for a personal key with an alert before sending', async () => {
    state.keys = [catalogKey()];
    const root = await mount();

    act(() => {
      (catalogSwitch(root, 'key-1').props.onValueChange as (value: boolean) => void)(true);
    });

    expect(state.confirm).not.toHaveBeenCalled();
    expect(state.mutate).not.toHaveBeenCalled();
    const alert = lastAlert();
    expect(alert.title).toBe('Use Kilo catalog model IDs for the Anthropic key?');
    expect(alert.message).toContain('anthropic/');
    expect(alert.buttons.some(candidate => candidate.style === 'destructive')).toBe(false);

    act(() => {
      confirmAlert();
    });
    expect(state.mutate).toHaveBeenCalledWith({ id: 'key-1', serve_catalog_models: true });
  });

  it('confirms turning catalog mode off for a personal key with an alert', async () => {
    state.keys = [catalogKey({ serve_catalog_models: true })];
    const root = await mount();

    act(() => {
      (catalogSwitch(root, 'key-1').props.onValueChange as (value: boolean) => void)(false);
    });

    expect(state.confirm).not.toHaveBeenCalled();
    expect(lastAlert().title).toBe('Use provider model IDs for the Anthropic key?');
    expect(lastAlert().message).toContain('anthropic/');
    act(() => {
      confirmAlert();
    });
    expect(state.mutate).toHaveBeenCalledWith({ id: 'key-1', serve_catalog_models: false });
  });

  it('sends the organization scope and chosen value when turning catalog mode on for an organization key', async () => {
    state.keys = [catalogKey()];
    const root = await mount('org_1');

    act(() => {
      (catalogSwitch(root, 'key-1').props.onValueChange as (value: boolean) => void)(true);
    });
    expect(state.confirm).not.toHaveBeenCalled();
    act(() => {
      confirmAlert();
    });
    expect(state.mutate).toHaveBeenCalledWith({
      organizationId: 'org_1',
      id: 'key-1',
      serve_catalog_models: true,
    });
  });

  it('confirms turning catalog mode off for an organization key with a destructive dialog', async () => {
    state.keys = [catalogKey({ serve_catalog_models: true })];
    const root = await mount('org_1');

    act(() => {
      (catalogSwitch(root, 'key-1').props.onValueChange as (value: boolean) => void)(false);
    });

    expect(state.alert).not.toHaveBeenCalled();
    expect(state.mutate).not.toHaveBeenCalled();
    const request = lastConfirm();
    expect(request.title).toBe('Use provider model IDs for the Anthropic key?');
    expect(request.message).toContain(
      'Organization model and provider restrictions no longer apply'
    );
    expect(request.confirmLabel).toBe('Use provider model IDs');
    act(() => {
      request.onConfirm();
    });
    expect(state.mutate).toHaveBeenCalledWith({
      organizationId: 'org_1',
      id: 'key-1',
      serve_catalog_models: false,
    });
  });

  it('does not flip the cached row before the catalog mode response and then applies it', async () => {
    state.keys = [catalogKey()];
    state.queryData = state.keys.map(row => ({ ...row }));
    await mount();
    const setCatalogMode = mutationFor('setCatalogMode');
    const input = { id: 'key-1', serve_catalog_models: true };

    const context = await setCatalogMode.onMutate?.(input);
    expect(context).toBeDefined();
    expect(state.queryData.find(row => row.id === 'key-1')?.serve_catalog_models).toBe(false);
    expect(state.client.setQueryData).not.toHaveBeenCalled();

    const authoritative: Key = { ...catalogKey(), serve_catalog_models: true };
    await act(async () => {
      await setCatalogMode.onSuccess?.(authoritative, input, context);
    });

    expect(state.queryData.find(row => row.id === 'key-1')?.serve_catalog_models).toBe(true);
    expect(state.client.invalidateQueries).not.toHaveBeenCalled();
    expect(announcingToast.success).toHaveBeenCalledWith('Key now serves Kilo catalog model IDs');
  });

  it('announces provider model IDs after turning catalog mode off', async () => {
    state.keys = [catalogKey({ serve_catalog_models: true })];
    state.queryData = state.keys.map(row => ({ ...row }));
    await mount();
    const setCatalogMode = mutationFor('setCatalogMode');
    const input = { id: 'key-1', serve_catalog_models: false };

    const context = await setCatalogMode.onMutate?.(input);
    const authoritative: Key = { ...catalogKey(), serve_catalog_models: false };
    await act(async () => {
      await setCatalogMode.onSuccess?.(authoritative, input, context);
    });

    expect(state.queryData.find(row => row.id === 'key-1')?.serve_catalog_models).toBe(false);
    expect(announcingToast.success).toHaveBeenCalledWith('Key now serves provider model IDs');
  });

  it('reconciles instead of patching the cache when the list is stale after catalog mode changes', async () => {
    state.keys = [catalogKey()];
    state.queryData = state.keys.map(row => ({ ...row }));
    state.error = true;
    await mount();
    const setCatalogMode = mutationFor('setCatalogMode');
    const input = { id: 'key-1', serve_catalog_models: true };

    const context = await setCatalogMode.onMutate?.(input);
    expect(context?.stale).toBe(true);
    expect(state.client.setQueryData).not.toHaveBeenCalled();

    const authoritative: Key = { ...catalogKey(), serve_catalog_models: true };
    await act(async () => {
      await setCatalogMode.onSuccess?.(authoritative, input, context);
    });

    expect(state.client.invalidateQueries).toHaveBeenCalledWith({ queryKey: [] });
    expect(state.client.setQueryData).not.toHaveBeenCalled();
    expect(state.queryData.find(row => row.id === 'key-1')?.serve_catalog_models).toBe(false);
  });

  it('reports a failed catalog mode change and keeps the cached row', async () => {
    state.keys = [catalogKey()];
    state.queryData = state.keys.map(row => ({ ...row }));
    await mount();
    const setCatalogMode = mutationFor('setCatalogMode');
    const input = { id: 'key-1', serve_catalog_models: true };

    const context = await setCatalogMode.onMutate?.(input);
    await act(async () => {
      await setCatalogMode.onError?.(new Error('catalog mode failed'), input, context);
    });

    expect(announcingToast.error).toHaveBeenCalledWith('catalog mode failed');
    expect(state.queryData.find(row => row.id === 'key-1')?.serve_catalog_models).toBe(false);
  });

  it('ignores a catalog mode response from an account that has since changed', async () => {
    state.keys = [catalogKey()];
    state.queryData = state.keys.map(row => ({ ...row }));
    await mount();
    const setCatalogMode = mutationFor('setCatalogMode');
    const input = { id: 'key-1', serve_catalog_models: true };

    const context = await setCatalogMode.onMutate?.(input);
    bumpAuthEpoch();
    const authoritative: Key = { ...catalogKey(), serve_catalog_models: true };
    await act(async () => {
      await setCatalogMode.onSuccess?.(authoritative, input, context);
    });

    expect(state.queryData.find(row => row.id === 'key-1')?.serve_catalog_models).toBe(false);
    expect(state.client.invalidateQueries).not.toHaveBeenCalled();
    expect(announcingToast.success).not.toHaveBeenCalled();
  });

  it('dispatches a catalog mode change for the current account', async () => {
    state.keys = [catalogKey()];
    state.queryData = state.keys.map(row => ({ ...row }));
    await mount();
    const setCatalogMode = mutationFor('setCatalogMode');
    const input = { id: 'key-1', serve_catalog_models: true };
    await setCatalogMode.onMutate?.(input);
    const updated: Key = { ...catalogKey(), serve_catalog_models: true };
    state.dispatch.setCatalogMode.mockResolvedValueOnce(updated);

    await expect(setCatalogMode.mutationFn?.(input)).resolves.toEqual(updated);
    expect(state.dispatch.setCatalogMode).toHaveBeenCalledTimes(1);
  });

  it('refuses to dispatch a catalog mode change after its epoch changes during cancellation', async () => {
    state.keys = [catalogKey()];
    state.queryData = state.keys.map(row => ({ ...row }));
    await mount();
    const setCatalogMode = mutationFor('setCatalogMode');
    let releaseCancel: () => void = () => undefined;
    state.client.cancelQueries.mockImplementationOnce(
      () =>
        new Promise<void>(resolve => {
          releaseCancel = resolve;
        })
    );

    const input = { id: 'key-1', serve_catalog_models: true };
    const pending = setCatalogMode.onMutate?.(input);
    bumpAuthEpoch();
    releaseCancel();
    const context = await pending;

    expect(context).toBeUndefined();
    await expect(setCatalogMode.mutationFn?.(input)).rejects.toThrow();
    expect(state.dispatch.setCatalogMode).not.toHaveBeenCalled();
    expect(state.client.setQueryData).not.toHaveBeenCalled();
  });

  it('offers priority controls only for multiple non-ChatGPT keys and excludes ChatGPT from reorder input', async () => {
    state.keys = [
      {
        id: 'key-1',
        provider_id: 'anthropic',
        provider_name: 'Anthropic',
        is_enabled: true,
        management_source: 'user',
      },
      {
        id: 'chatgpt-1',
        provider_id: 'openai-chatgpt',
        provider_name: 'OpenAI (Sign in with ChatGPT)',
        is_enabled: true,
        management_source: 'user',
      },
      {
        id: 'key-2b',
        provider_id: 'groq',
        provider_name: 'Groq',
        is_enabled: true,
        management_source: 'user',
      },
    ];
    const root = await mount();

    expect(root.findAll(node => node.props.testID === 'provider-key-priority-chatgpt-1')).toEqual(
      []
    );
    expect(priorityButton(root, 'key-1', 'up').props.disabled).toBe(true);
    expect(priorityButton(root, 'key-1', 'down').props.disabled).toBe(false);
    expect(priorityButton(root, 'key-2b', 'up').props.disabled).toBe(false);
    expect(priorityButton(root, 'key-2b', 'down').props.disabled).toBe(true);
    const positionLabels = root
      .findAll(node => Object.is(node.type, 'Text'))
      .map(node => node.props.children)
      .filter(child => typeof child === 'string' && child.startsWith('Priority '));
    expect(positionLabels).toEqual(['Priority 1', 'Priority 2']);

    expect(state.announce).not.toHaveBeenCalled();
    act(() => {
      (priorityButton(root, 'key-2b', 'up').props.onPress as () => void)();
    });

    expect(state.mutate).toHaveBeenCalledWith({ keyIds: ['key-2b', 'key-1'] });
    expect(state.announce).not.toHaveBeenCalled();

    const reorder = latestMutationFor('reorder');
    const input = state.mutate.mock.calls.at(-1)?.[0] as KeyMutationInput;
    const context = await reorder.onMutate?.(input);
    await act(async () => {
      await reorder.onSuccess?.(state.keys, input, context);
    });

    expect(state.announce).toHaveBeenCalledWith('Groq moved to priority 1 of 2.');
  });

  it('hides priority controls for a single reorderable key even with ChatGPT present', async () => {
    state.keys = [
      {
        id: 'key-1',
        provider_id: 'anthropic',
        provider_name: 'Anthropic',
        is_enabled: true,
        management_source: 'user',
      },
      {
        id: 'chatgpt-1',
        provider_id: 'openai-chatgpt',
        provider_name: 'OpenAI (Sign in with ChatGPT)',
        is_enabled: true,
        management_source: 'user',
      },
    ];
    const root = await mount();

    expect(
      root.findAll(node => String(node.props.testID).startsWith('provider-key-priority-'))
    ).toEqual([]);
  });

  it('disables priority controls for managed keys and read-only organization members', async () => {
    state.keys = [
      {
        id: 'managed-1',
        provider_id: 'anthropic',
        provider_name: 'Anthropic',
        is_enabled: true,
        management_source: 'coding_plan',
      },
      {
        id: 'key-2b',
        provider_id: 'groq',
        provider_name: 'Groq',
        is_enabled: true,
        management_source: 'user',
      },
    ];
    let root = await mount();

    expect(priorityButton(root, 'managed-1', 'up').props.disabled).toBe(true);
    expect(priorityButton(root, 'managed-1', 'down').props.disabled).toBe(true);
    expect(priorityButton(root, 'key-2b', 'up').props.disabled).toBe(true);
    act(() => {
      (priorityButton(root, 'key-2b', 'up').props.onPress as () => void)();
    });
    expect(state.mutate).not.toHaveBeenCalled();

    act(() => renderer?.unmount());
    renderer = undefined;
    state.role = 'member';
    state.keys = [catalogKey(), catalogKey({ id: 'key-2' })];
    root = await mount('org_1');

    expect(priorityButton(root, 'key-1', 'up').props.disabled).toBe(true);
    expect(priorityButton(root, 'key-1', 'down').props.disabled).toBe(true);
    expect(catalogSwitch(root, 'key-1').props.disabled).toBe(true);
  });

  it('disables priority controls for an organization billing manager while keeping key edits enabled', async () => {
    state.role = 'billing_manager';
    state.keys = [
      catalogKey(),
      catalogKey({ id: 'key-2', provider_id: 'groq', provider_name: 'Groq' }),
    ];
    const root = await mount('org_1');

    expect(switchFor(root, 'Anthropic').props.disabled).toBe(false);
    expect(priorityButton(root, 'key-1', 'down').props.disabled).toBe(true);
    expect(priorityButton(root, 'key-2', 'up').props.disabled).toBe(true);
    act(() => {
      (priorityButton(root, 'key-1', 'down').props.onPress as () => void)();
    });
    expect(state.mutate).not.toHaveBeenCalled();
  });

  it('keeps the ChatGPT connection at its current position while reordering optimistically', async () => {
    state.keys = [
      {
        id: 'key-1',
        provider_id: 'anthropic',
        provider_name: 'Anthropic',
        is_enabled: true,
        management_source: 'user',
      },
      {
        id: 'chatgpt-1',
        provider_id: 'openai-chatgpt',
        provider_name: 'OpenAI (Sign in with ChatGPT)',
        is_enabled: true,
        management_source: 'user',
      },
      {
        id: 'key-2b',
        provider_id: 'groq',
        provider_name: 'Groq',
        is_enabled: true,
        management_source: 'user',
      },
    ];
    state.queryData = state.keys.map(row => ({ ...row }));
    await mount();
    const reorder = latestMutationFor('reorder');

    const context = await reorder.onMutate?.({ keyIds: ['key-2b', 'key-1'] });

    expect(context?.stale).toBe(false);
    expect(state.queryData.map(row => row.id)).toEqual(['key-2b', 'chatgpt-1', 'key-1']);
  });

  it('merges the server order into current rows without reverting concurrent row changes', async () => {
    const anthropic: Key = {
      id: 'key-1',
      provider_id: 'anthropic',
      provider_name: 'Anthropic',
      is_enabled: true,
      management_source: 'user',
    };
    const groq: Key = {
      id: 'key-2b',
      provider_id: 'groq',
      provider_name: 'Groq',
      is_enabled: true,
      management_source: 'user',
    };
    const chatgpt: Key = {
      id: 'chatgpt-1',
      provider_id: 'openai-chatgpt',
      provider_name: 'OpenAI (Sign in with ChatGPT)',
      is_enabled: true,
      management_source: 'user',
    };
    state.keys = [anthropic, groq, chatgpt];
    state.queryData = state.keys.map(row => ({ ...row }));
    await mount();
    const reorder = latestMutationFor('reorder');
    const input = { keyIds: ['key-2b', 'key-1'] };
    const context = await reorder.onMutate?.(input);
    state.queryData = state.queryData.filter(row => row.id !== 'key-2b');
    const anthropicRow = state.queryData.find(row => row.id === 'key-1');
    if (anthropicRow) {
      anthropicRow.is_enabled = false;
    }

    await act(async () => {
      await reorder.onSuccess?.([groq, anthropic, chatgpt], input, context);
    });

    expect(state.queryData.map(row => row.id)).toEqual(['key-1', 'chatgpt-1']);
    expect(state.queryData.find(row => row.id === 'key-1')?.is_enabled).toBe(false);
  });

  it('rolls back only the order on a failed reorder without reverting concurrent row changes', async () => {
    const anthropic: Key = {
      id: 'key-1',
      provider_id: 'anthropic',
      provider_name: 'Anthropic',
      is_enabled: true,
      management_source: 'user',
    };
    const groq: Key = {
      id: 'key-2b',
      provider_id: 'groq',
      provider_name: 'Groq',
      is_enabled: true,
      management_source: 'user',
    };
    const chatgpt: Key = {
      id: 'chatgpt-1',
      provider_id: 'openai-chatgpt',
      provider_name: 'OpenAI (Sign in with ChatGPT)',
      is_enabled: true,
      management_source: 'user',
    };
    state.keys = [anthropic, groq, chatgpt];
    state.queryData = state.keys.map(row => ({ ...row }));
    await mount();
    const reorder = latestMutationFor('reorder');
    const input = { keyIds: ['key-2b', 'key-1'] };
    const context = await reorder.onMutate?.(input);
    state.queryData = state.queryData.filter(row => row.id !== 'key-2b');
    const anthropicRow = state.queryData.find(row => row.id === 'key-1');
    if (anthropicRow) {
      anthropicRow.is_enabled = false;
    }

    await act(async () => {
      await reorder.onError?.(new Error('Priority save failed'), input, context);
    });

    expect(state.queryData.map(row => row.id)).toEqual(['key-1', 'chatgpt-1']);
    expect(state.queryData.find(row => row.id === 'key-1')?.is_enabled).toBe(false);
  });

  it('reconciles the cached list when a reorder conflicts with keys changed elsewhere', async () => {
    state.keys = [
      {
        id: 'key-1',
        provider_id: 'anthropic',
        provider_name: 'Anthropic',
        is_enabled: true,
        management_source: 'user',
      },
      {
        id: 'key-2b',
        provider_id: 'groq',
        provider_name: 'Groq',
        is_enabled: true,
        management_source: 'user',
      },
    ];
    state.queryData = state.keys.map(row => ({ ...row }));
    await mount();
    const reorder = latestMutationFor('reorder');
    const input = { keyIds: ['key-2b', 'key-1'] };
    const context = await reorder.onMutate?.(input);
    const conflict = Object.assign(new Error('Your API keys changed'), {
      data: { code: 'CONFLICT' },
    });

    await act(async () => {
      await reorder.onError?.(conflict, input, context);
    });

    expect(state.client.invalidateQueries).toHaveBeenCalledWith({ queryKey: [] });
    expect(announcingToast.error).toHaveBeenCalledWith('Your API keys changed');
  });

  it('reorders the cached keys immediately and replaces them with the server order', async () => {
    const anthropic: Key = {
      id: 'key-1',
      provider_id: 'anthropic',
      provider_name: 'Anthropic',
      is_enabled: true,
      management_source: 'user',
    };
    const groq: Key = {
      id: 'key-2b',
      provider_id: 'groq',
      provider_name: 'Groq',
      is_enabled: true,
      management_source: 'user',
    };
    const chatgpt: Key = {
      id: 'chatgpt-1',
      provider_id: 'openai-chatgpt',
      provider_name: 'OpenAI (Sign in with ChatGPT)',
      is_enabled: true,
      management_source: 'user',
    };
    state.keys = [anthropic, groq, chatgpt];
    state.queryData = state.keys.map(row => ({ ...row }));
    await mount();
    const reorder = latestMutationFor('reorder');
    const input = { keyIds: ['key-2b', 'key-1'] };

    const context = await reorder.onMutate?.(input);
    expect(state.queryData.map(row => row.id)).toEqual(['key-2b', 'key-1', 'chatgpt-1']);

    const authoritative = [groq, anthropic, chatgpt];
    await act(async () => {
      await reorder.onSuccess?.(authoritative, input, context);
    });

    expect(state.queryData).toEqual(authoritative);
    expect(state.client.invalidateQueries).not.toHaveBeenCalled();
  });

  it('rolls back the cached order and reports an error when saving a reorder fails', async () => {
    const anthropic: Key = {
      id: 'key-1',
      provider_id: 'anthropic',
      provider_name: 'Anthropic',
      is_enabled: true,
      management_source: 'user',
    };
    const groq: Key = {
      id: 'key-2b',
      provider_id: 'groq',
      provider_name: 'Groq',
      is_enabled: true,
      management_source: 'user',
    };
    const chatgpt: Key = {
      id: 'chatgpt-1',
      provider_id: 'openai-chatgpt',
      provider_name: 'OpenAI (Sign in with ChatGPT)',
      is_enabled: true,
      management_source: 'user',
    };
    state.keys = [anthropic, groq, chatgpt];
    state.queryData = state.keys.map(row => ({ ...row }));
    await mount();
    const reorder = latestMutationFor('reorder');
    const input = { keyIds: ['key-2b', 'key-1'] };

    const context = await reorder.onMutate?.(input);
    expect(state.queryData.map(row => row.id)).toEqual(['key-2b', 'key-1', 'chatgpt-1']);

    await act(async () => {
      await reorder.onError?.(new Error('Priority save failed'), input, context);
    });

    expect(state.queryData.map(row => row.id)).toEqual(['key-1', 'key-2b', 'chatgpt-1']);
    expect(announcingToast.error).toHaveBeenCalledWith('Priority save failed');
  });

  it('reconciles instead of rolling back when the list is stale during a failed reorder', async () => {
    const anthropic: Key = {
      id: 'key-1',
      provider_id: 'anthropic',
      provider_name: 'Anthropic',
      is_enabled: true,
      management_source: 'user',
    };
    const groq: Key = {
      id: 'key-2b',
      provider_id: 'groq',
      provider_name: 'Groq',
      is_enabled: true,
      management_source: 'user',
    };
    state.keys = [anthropic, groq];
    state.queryData = state.keys.map(row => ({ ...row }));
    state.fetchStatus = 'paused';
    await mount();
    const reorder = latestMutationFor('reorder');
    const input = { keyIds: ['key-2b', 'key-1'] };

    const context = await reorder.onMutate?.(input);
    expect(context?.stale).toBe(true);
    expect(state.queryData.map(row => row.id)).toEqual(['key-1', 'key-2b']);

    await act(async () => {
      await reorder.onError?.(new Error('Priority save failed'), input, context);
    });

    expect(state.client.invalidateQueries).toHaveBeenCalledWith({ queryKey: [] });
    expect(announcingToast.error).toHaveBeenCalledWith('Priority save failed');
  });

  it('drops a reorder whose auth epoch changes while cancellation is pending', async () => {
    state.keys = [
      {
        id: 'key-1',
        provider_id: 'anthropic',
        provider_name: 'Anthropic',
        is_enabled: true,
        management_source: 'user',
      },
      {
        id: 'key-2b',
        provider_id: 'groq',
        provider_name: 'Groq',
        is_enabled: true,
        management_source: 'user',
      },
    ];
    state.queryData = state.keys.map(row => ({ ...row }));
    await mount();
    const reorder = latestMutationFor('reorder');
    let releaseCancel: () => void = () => undefined;
    state.client.cancelQueries.mockImplementationOnce(
      () =>
        new Promise<void>(resolve => {
          releaseCancel = resolve;
        })
    );

    const input = { keyIds: ['key-2b', 'key-1'] };
    const pending = reorder.onMutate?.(input);
    bumpAuthEpoch();
    releaseCancel();
    const context = await pending;

    expect(context).toBeUndefined();
    await expect(reorder.mutationFn?.(input)).rejects.toThrow();
    expect(state.dispatch.reorder).not.toHaveBeenCalled();
    expect(state.client.setQueryData).not.toHaveBeenCalled();
  });
});
