/* eslint-disable max-lines -- one suite covers every state, save outcome and exit of this screen, and each case drives the same react-native, expo-router and tRPC mock harness declared here. */
import { createElement, type ElementType } from 'react';
import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from 'vitest';

import '@/i18n';
import { resetLeaveSettle } from '@/lib/navigation/leave-settle';
import { act, type ReactTestRenderer } from '@/test/renderer';
import { renderWithProviders } from '@/test/render-with-providers';

import { ProfileEditScreen } from './profile-edit-screen';
import type * as ReactQuery from '@tanstack/react-query';

type Links = { linkedinUrl: string | null; githubUrl: string | null };

type MutationOptions = {
  onSuccess?: () => void;
  onError?: (error: Error) => void;
};

type QueryOptions = { readonly queryKey?: readonly unknown[]; readonly enabled?: boolean };

type ScreenState = {
  invalidate: Mock;
  links: Links;
  linksPending: boolean;
  error: boolean;
  displayName: string;
  displayNameError: boolean;
  displayNamePending: boolean;
  userId: string | undefined;
  identityLoading: boolean;
  identityError: boolean;
  identityFetching: boolean;
  queries: QueryOptions[];
  refetchLinks: Mock;
  refetchDisplayName: Mock;
  refetchIdentity: Mock;
  mutations: MutationOptions[];
  mutate: Mock;
  pending: boolean;
  back: Mock;
  focused: boolean;
  headerBack: (() => void) | undefined;
  toastError: Mock;
  toastSuccess: Mock;
};

const state = vi.hoisted((): ScreenState => ({
  links: { linkedinUrl: null, githubUrl: null },
  linksPending: false,
  error: false,
  displayName: 'Ada Lovelace',
  displayNameError: false,
  displayNamePending: false,
  userId: 'user-1',
  identityLoading: false,
  identityError: false,
  identityFetching: false,
  queries: [],
  refetchLinks: vi.fn(),
  refetchDisplayName: vi.fn(),
  refetchIdentity: vi.fn(),
  mutations: [] as MutationOptions[],
  mutate: vi.fn(),
  pending: false,
  invalidate: vi.fn(),
  back: vi.fn(),
  focused: true,
  headerBack: undefined,
  toastError: vi.fn(),
  toastSuccess: vi.fn(),
}));

vi.mock('react-native', () => ({
  View: 'View',
  // Nothing dispatches a hardware Back in this harness, so the subscription only
  // has to answer the hook's cleanup.
  BackHandler: {
    addEventListener: () => ({
      remove: () => {
        // no listener was registered
      },
    }),
  },
}));
vi.mock('expo-router', () => {
  // Stable objects, like the real hooks: a new identity per render would re-run
  // the effects `usePopOnce` registers on them. The screen's own Back press asks
  // whether there is history to pop; this harness always has some.
  const router = { back: state.back, canGoBack: () => true };
  const navigation = {
    isFocused: () => state.focused,
    addListener: () => () => {
      // the mocked navigator never emits `blur`
    },
    // This route alone, with no scene below it: a dismissal names no reveal
    // scene and its window settles as it always did.
    getState: () => ({ index: 0, routes: [{ key: 'route-this' }] }),
    getParent: () => undefined,
  };
  return { useRouter: () => router, useNavigation: () => navigation };
});
vi.mock('@tanstack/react-query', async importOriginal => {
  // The provider and client stay real so renderWithProviders works; only the
  // hooks the screen calls are replaced.
  const actual = await importOriginal<typeof ReactQuery>();
  return {
    ...actual,
    useQuery: (options: QueryOptions) => {
      state.queries.push(options);
      if (options.queryKey?.[1] === 'profileDisplayName') {
        return {
          data: state.displayName,
          isPending: state.displayNamePending || state.userId === undefined,
          isError: state.displayNameError,
          isFetching: false,
          refetch: state.refetchDisplayName,
        };
      }
      return {
        data: state.links,
        isPending: state.linksPending,
        isError: state.error,
        isFetching: false,
        refetch: state.refetchLinks,
      };
    },
    useQueryClient: () => ({ invalidateQueries: state.invalidate }),
    useMutation: (options: MutationOptions) => {
      state.mutations.push(options);
      return { mutate: state.mutate, isPending: state.pending };
    },
  };
});
vi.mock('sonner-native', () => ({ toast: { error: state.toastError, success: vi.fn() } }));
vi.mock('@/lib/a11y/announcing-toast', () => ({
  announcingToast: { success: state.toastSuccess, error: vi.fn() },
}));
vi.mock('@/lib/auth/profile-read', () => ({ readProfileDisplayName: vi.fn() }));
vi.mock('@/lib/hooks/use-current-user-id', () => ({
  useCurrentUserId: () => ({
    userId: state.userId,
    isLoading: state.identityLoading,
    isFetchError: state.identityError,
    isFetching: state.identityFetching,
    refetch: state.refetchIdentity,
  }),
}));
vi.mock('@/lib/trpc', () => ({
  useTRPC: () => ({
    user: {
      getProfileLinks: {
        queryOptions: () => ({ queryKey: ['user', 'getProfileLinks'] }),
        queryKey: () => ['user', 'getProfileLinks'],
      },
      updateProfile: { mutationOptions: (options: MutationOptions) => options },
    },
  }),
}));
vi.mock('@/components/screen-header', () => ({
  // The real header runs its `onBack` for a Back press; keep that callback so a
  // test can deliver the press.
  ScreenHeader: (props: { onBack?: () => void }) => {
    state.headerBack = props.onBack;
    return 'ScreenHeader';
  },
}));
vi.mock('@/components/tab-screen', () => ({ TabScreenScrollView: 'ScrollView' }));
vi.mock('@/components/query-error', () => ({ QueryError: 'QueryError' }));
vi.mock('@/components/ui/skeleton', () => ({ Skeleton: 'Skeleton' }));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('@/components/ui/button', () => ({ Button: 'Button' }));
vi.mock('@/components/ui/form-field', () => ({ FormField: 'FormField' }));

const FIELD = 'FormField' as ElementType;
const BUTTON = 'Button' as ElementType;

let renderer: ReactTestRenderer | undefined = undefined;

async function mount() {
  const view = await renderWithProviders(createElement(ProfileEditScreen));
  renderer = view.renderer;
  return view.renderer.root;
}

function field(root: ReactTestRenderer['root'], label: string) {
  const found = root.findAll(node => Object.is(node.type, FIELD) && node.props.label === label);
  const [only] = found;
  if (!only || found.length !== 1) {
    throw new Error(`expected one ${label} field, found ${found.length}`);
  }
  return only;
}

/** Type into the display name field, as a reader editing the name would. */
function typeDisplayName(root: ReactTestRenderer['root'], value: string): void {
  act(() => {
    (field(root, 'Profile display name').props.onChangeText as (value: string) => void)(value);
  });
}

/** Type into the GitHub field, as a reader editing the link would. */
function typeGithub(root: ReactTestRenderer['root'], value: string): void {
  act(() => {
    (field(root, 'GitHub URL').props.onChangeText as (value: string) => void)(value);
  });
}

function saveButton(root: ReactTestRenderer['root']) {
  const found = root.findAll(
    node => Object.is(node.type, BUTTON) && node.props.className !== undefined
  );
  const last = found.at(-1);
  if (!last) {
    throw new Error('missing Save button');
  }
  return last;
}

function press(root: ReactTestRenderer['root']): void {
  act(() => {
    (saveButton(root).props.onPress as () => void)();
  });
}

/**
 * The reader's Back on this screen's header. The real header dispatches through
 * `useHeaderBack`: a declared `onBack` is the handler, and without one it pops
 * with `router.back()` of its own. Both arms are reproduced here, so a screen
 * that leaves the header to pop by itself is measured, not excused.
 */
function pressHeaderBack(): void {
  const onBack = state.headerBack;
  act(() => {
    if (onBack) {
      onBack();
      return;
    }
    state.back();
  });
}

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  resetLeaveSettle();
  state.links = { linkedinUrl: null, githubUrl: null };
  state.linksPending = false;
  state.error = false;
  state.displayName = 'Ada Lovelace';
  state.displayNameError = false;
  state.displayNamePending = false;
  state.userId = 'user-1';
  state.identityLoading = false;
  state.identityError = false;
  state.identityFetching = false;
  state.queries = [];
  state.mutations = [];
  state.pending = false;
  state.focused = true;
  state.headerBack = undefined;
  state.mutate.mockClear();
  state.invalidate.mockClear();
  state.back.mockClear();
  state.refetchLinks.mockClear();
  state.refetchDisplayName.mockClear();
  state.refetchIdentity.mockClear();
  state.toastError.mockClear();
  state.toastSuccess.mockClear();
});

afterEach(() => {
  act(() => renderer?.unmount());
  renderer = undefined;
});

describe('ProfileEditScreen', () => {
  it('fills the fields with the saved display name and links', async () => {
    state.displayName = 'Grace Hopper';
    state.links = {
      linkedinUrl: 'https://www.linkedin.com/in/ada',
      githubUrl: 'https://github.com/ada',
    };
    const root = await mount();

    const displayName = field(root, 'Profile display name');
    expect(displayName.props.defaultValue).toBe('Grace Hopper');
    expect(displayName.props.maxLength).toBe(100);
    expect(displayName.props.autoCapitalize).toBe('words');
    expect(displayName.props.autoCorrect).toBe(false);
    expect(displayName.props.textContentType).toBe('name');
    expect(displayName.props.autoComplete).toBe('name');
    expect(field(root, 'LinkedIn URL').props.defaultValue).toBe('https://www.linkedin.com/in/ada');
    expect(field(root, 'GitHub URL').props.defaultValue).toBe('https://github.com/ada');
  });

  it('keys the display name read by the active account', async () => {
    state.userId = 'user-42';
    await mount();

    const query = state.queries.findLast(options => options.queryKey?.[1] === 'profileDisplayName');
    expect(query?.queryKey).toEqual(['user', 'profileDisplayName', 'user-42']);
    expect(query?.enabled).toBe(true);
  });

  it('disables the display name read and shows loading without an active account', async () => {
    state.userId = undefined;
    const root = await mount();

    const query = state.queries.findLast(options => options.queryKey?.[1] === 'profileDisplayName');
    expect(query?.enabled).toBe(false);
    expect(root.findAll(node => Object.is(node.type, FIELD))).toHaveLength(0);
  });

  it.each(['links', 'displayName'] as const)(
    'shows loading skeletons while the %s read is pending',
    async pending => {
      if (pending === 'links') {
        state.linksPending = true;
      } else {
        state.displayNamePending = true;
      }
      const root = await mount();

      expect(root.findAll(node => Object.is(node.type, 'Skeleton')).length).toBeGreaterThan(0);
      expect(root.findAll(node => Object.is(node.type, FIELD))).toHaveLength(0);
    }
  );

  it('submits only the edited link and returns on success', async () => {
    const root = await mount();

    act(() => {
      (field(root, 'LinkedIn URL').props.onChangeText as (value: string) => void)(
        'https://www.linkedin.com/in/ada'
      );
    });
    press(root);

    expect(state.mutate).toHaveBeenCalledWith({ linkedin_url: 'https://www.linkedin.com/in/ada' });

    act(() => {
      state.mutations[0]?.onSuccess?.();
    });
    expect(state.invalidate).toHaveBeenCalledWith({ queryKey: ['user', 'getProfileLinks'] });
    expect(state.invalidate).toHaveBeenCalledWith({ queryKey: ['user', 'profileDisplayName'] });
    expect(state.back).toHaveBeenCalledTimes(1);
  });

  it('submits a changed display name trimmed', async () => {
    const root = await mount();

    typeDisplayName(root, '  Grace Hopper  ');
    press(root);

    expect(state.mutate).toHaveBeenCalledWith({ display_name: 'Grace Hopper' });
  });

  it('submits a changed display name together with a changed link', async () => {
    const root = await mount();

    typeDisplayName(root, 'Grace Hopper');
    typeGithub(root, 'https://github.com/grace');
    press(root);

    expect(state.mutate).toHaveBeenCalledWith({
      display_name: 'Grace Hopper',
      github_url: 'https://github.com/grace',
    });
  });

  it.each([
    ['   ', 'Display name is required'],
    ['a'.repeat(101), 'Display name must be 100 characters or fewer'],
    ['@'.repeat(101), 'Display name must be 100 characters or fewer'],
    ['ada@example.com', 'Display name cannot contain @'],
    ['ada＠example.com', 'Display name cannot contain @'],
    ['😀', 'Enter a valid display name'],
    ['undefined', 'Enter a valid display name'],
  ])('rejects the display name %j with %s', async (value, message) => {
    const root = await mount();

    typeDisplayName(root, value);
    press(root);

    expect(state.mutate).not.toHaveBeenCalled();
    expect(field(root, 'Profile display name').props.error).toBe(message);
  });

  it.each([
    ['a legacy email-like name', 'ada@example.com'],
    ['an empty name', ''],
  ])('omits an untouched %s without blocking URL saves', async (_label, displayName) => {
    state.displayName = displayName;
    const root = await mount();

    typeGithub(root, 'https://github.com/ada');
    press(root);

    expect(state.mutate).toHaveBeenCalledWith({ github_url: 'https://github.com/ada' });
    expect(state.mutate.mock.calls[0]?.[0]).not.toHaveProperty('display_name');
    expect(field(root, 'Profile display name').props.error).toBeUndefined();
  });

  it('submits a valid replacement for a legacy display name', async () => {
    state.displayName = 'ada@example.com';
    const root = await mount();

    typeDisplayName(root, 'Ada Lovelace');
    press(root);

    expect(state.mutate).toHaveBeenCalledWith({ display_name: 'Ada Lovelace' });
  });

  it('does not pop the screen beneath when the reader left before the save settled', async () => {
    const root = await mount();

    typeGithub(root, 'https://github.com/ada');
    press(root);
    expect(state.mutate).toHaveBeenCalledWith({ github_url: 'https://github.com/ada' });
    expect(state.back).not.toHaveBeenCalled();

    // The reader's Back reached the navigator, so this screen is already leaving.
    state.focused = false;
    act(() => {
      state.mutations.at(-1)?.onSuccess?.();
    });

    expect(state.invalidate).toHaveBeenCalledWith({ queryKey: ['user', 'getProfileLinks'] });
    expect(state.toastSuccess).toHaveBeenCalledWith('Profile updated');
    expect(state.back).not.toHaveBeenCalled();
  });

  it('pops once for a save, and never for a repeated settle or a no-change Save', async () => {
    const root = await mount();

    typeGithub(root, 'https://github.com/ada');
    press(root);
    act(() => {
      state.mutations.at(-1)?.onSuccess?.();
    });
    expect(state.back).toHaveBeenCalledTimes(1);

    act(() => {
      state.mutations.at(-1)?.onSuccess?.();
    });
    expect(state.back).toHaveBeenCalledTimes(1);

    // Back to the saved value: Save submits nothing, and must not pop either.
    act(() => {
      (field(root, 'GitHub URL').props.onChangeText as (value: string) => void)('');
    });
    press(root);

    expect(state.mutate).toHaveBeenCalledTimes(1);
    expect(state.back).toHaveBeenCalledTimes(1);
  });

  it('leaves once when the save completes before the reader presses Back', async () => {
    const root = await mount();

    typeGithub(root, 'https://github.com/ada');
    press(root);

    // The mutation settles first: the completion pops the editor and opens the
    // leave window.
    act(() => {
      state.mutations.at(-1)?.onSuccess?.();
    });
    expect(state.invalidate).toHaveBeenCalledWith({ queryKey: ['user', 'getProfileLinks'] });
    expect(state.back).toHaveBeenCalledTimes(1);

    // The reader's Back still reaches this header during that pop, because the
    // header stays the touch owner until the transition ends.
    pressHeaderBack();

    expect(state.back).toHaveBeenCalledTimes(1);
  });

  it('leaves once when the header Back precedes the save completion', async () => {
    const root = await mount();

    typeGithub(root, 'https://github.com/ada');
    press(root);

    // The reader leaves through the header while the save is in flight.
    pressHeaderBack();
    expect(state.back).toHaveBeenCalledTimes(1);

    // The navigator applied that Back, so this route is no longer focused when
    // the save settles.
    state.focused = false;
    act(() => {
      state.mutations.at(-1)?.onSuccess?.();
    });

    expect(state.invalidate).toHaveBeenCalledWith({ queryKey: ['user', 'getProfileLinks'] });
    expect(state.toastSuccess).toHaveBeenCalledWith('Profile updated');
    expect(state.back).toHaveBeenCalledTimes(1);
  });

  it('rejects a link that is not a URL without a round trip', async () => {
    const root = await mount();

    act(() => {
      (field(root, 'GitHub URL').props.onChangeText as (value: string) => void)('github.com/ada');
    });
    press(root);

    expect(state.mutate).not.toHaveBeenCalled();
    expect(field(root, 'GitHub URL').props.error).toBe(
      'Enter a URL that starts with http:// or https://'
    );
  });

  it('clears a link by submitting null', async () => {
    state.links = { linkedinUrl: null, githubUrl: 'https://github.com/ada' };
    const root = await mount();

    act(() => {
      (field(root, 'GitHub URL').props.onChangeText as (value: string) => void)('');
    });
    press(root);

    expect(state.mutate).toHaveBeenCalledWith({ github_url: null });
  });

  it('returns without a request when nothing changed', async () => {
    const root = await mount();

    press(root);

    expect(state.mutate).not.toHaveBeenCalled();
    expect(state.back).toHaveBeenCalledTimes(1);
  });

  it('shows the server message when a save is refused', async () => {
    const root = await mount();
    act(() => {
      (field(root, 'LinkedIn URL').props.onChangeText as (value: string) => void)(
        'https://www.linkedin.com/in/ada'
      );
    });
    press(root);

    act(() => {
      state.mutations[0]?.onError?.(new Error('Could not update profile'));
    });

    expect(state.toastError).toHaveBeenCalledWith('Could not update profile');
    expect(state.back).not.toHaveBeenCalled();
  });

  it('offers a retry when the saved links cannot be read', async () => {
    state.error = true;
    const root = await mount();

    expect(root.findAll(node => Object.is(node.type, 'QueryError'))).toHaveLength(1);
  });

  it('offers a retry when the display name cannot be read', async () => {
    state.displayNameError = true;
    const root = await mount();

    expect(root.findAll(node => Object.is(node.type, 'QueryError'))).toHaveLength(1);
  });

  it('offers a retry when the identity cannot be read', async () => {
    state.identityError = true;
    const root = await mount();

    expect(root.findAll(node => Object.is(node.type, 'QueryError'))).toHaveLength(1);
    expect(root.findAll(node => Object.is(node.type, FIELD))).toHaveLength(0);
  });

  it('shows loading while the identity is loading', async () => {
    state.userId = undefined;
    state.identityLoading = true;
    const root = await mount();

    expect(root.findAll(node => Object.is(node.type, 'Skeleton')).length).toBeGreaterThan(0);
    expect(root.findAll(node => Object.is(node.type, 'QueryError'))).toHaveLength(0);
  });

  it('retries both profile reads from the error state', async () => {
    state.error = true;
    const root = await mount();
    const [errorView] = root.findAll(node => Object.is(node.type, 'QueryError'));
    if (!errorView) {
      throw new Error('missing QueryError');
    }

    act(() => {
      (errorView.props.onRetry as () => void)();
    });

    expect(state.refetchIdentity).toHaveBeenCalledTimes(1);
    expect(state.refetchLinks).toHaveBeenCalledTimes(1);
    expect(state.refetchDisplayName).toHaveBeenCalledTimes(1);
  });

  it('does not refetch the display name while the user id is unknown', async () => {
    state.identityError = true;
    state.userId = undefined;
    const root = await mount();
    const [errorView] = root.findAll(node => Object.is(node.type, 'QueryError'));
    if (!errorView) {
      throw new Error('missing QueryError');
    }

    act(() => {
      (errorView.props.onRetry as () => void)();
    });

    expect(state.refetchIdentity).toHaveBeenCalledTimes(1);
    expect(state.refetchLinks).toHaveBeenCalledTimes(1);
    expect(state.refetchDisplayName).not.toHaveBeenCalled();
  });

  it('keeps the fields live and takes one save while a save is pending', async () => {
    state.links = { linkedinUrl: 'https://www.linkedin.com/in/ada', githubUrl: null };
    state.pending = true;
    const root = await mount();

    // The pending repaint of an Android text input publishes a text state built
    // from `defaultValue`, the value last saved, so the fields never take the
    // pending disable: they would show the old value instead of the one being sent.
    expect(field(root, 'Profile display name').props.disabled).toBeUndefined();
    expect(field(root, 'LinkedIn URL').props.disabled).toBeUndefined();
    expect(field(root, 'GitHub URL').props.disabled).toBeUndefined();
    expect(saveButton(root).props.loading).toBe(true);

    // This render already reads the save as pending, so the guard refuses the press.
    typeGithub(root, 'https://github.com/ada');
    press(root);

    expect(state.mutate).not.toHaveBeenCalled();
  });

  it('saves once when Save is pressed twice before the button shows the save as pending', async () => {
    const root = await mount();

    // `state.pending` stays false for the whole case: the pending render never
    // commits, so both presses run the handler that still reads `isPending` as
    // false, exactly as on the device when the second tap arrives first.
    typeGithub(root, 'https://github.com/ada');
    press(root);
    press(root);

    expect(state.mutate).toHaveBeenCalledTimes(1);
    expect(state.mutate).toHaveBeenCalledWith({ github_url: 'https://github.com/ada' });
  });
});
