/* eslint-disable max-lines -- one suite covers every state, save outcome, photo action and exit of this screen, and each case drives the same react-native, expo-router and tRPC mock harness declared here. */
import { createElement, type ElementType } from 'react';
import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from 'vitest';

import '@/i18n';
import { bumpAuthEpoch } from '@/lib/auth/auth-epoch';
import { resetLeaveSettle } from '@/lib/navigation/leave-settle';
import { act, type ReactTestRenderer } from '@/test/renderer';
import { renderWithProviders } from '@/test/render-with-providers';

import { ProfileEditScreen } from './profile-edit-screen';
import type * as ReactQuery from '@tanstack/react-query';

type Links = { linkedinUrl: string | null; githubUrl: string | null };
type Profile = { avatarUrl: string | null; initials: string };
type MutationKey = 'update' | 'upload' | 'remove';

type MutationOptions = {
  key: MutationKey;
  onSuccess?: (data?: unknown) => void;
  onError?: (error: Error) => void;
};

type ConfirmRequest = {
  title: string;
  message: string;
  confirmLabel: string;
  onConfirm: () => void;
};

type ScreenState = {
  invalidate: Mock;
  setQueryData: Mock;
  links: Links;
  error: boolean;
  refetchLinks: Mock;
  profile: Profile;
  profilePending: boolean;
  profileError: boolean;
  profileFetching: boolean;
  refetchProfile: Mock;
  mutations: MutationOptions[];
  mutate: Mock;
  uploadMutate: Mock;
  removeMutate: Mock;
  pending: boolean;
  back: Mock;
  focused: boolean;
  headerBack: (() => void) | undefined;
  toastError: Mock;
  toastSuccess: Mock;
  showActionSheet: Mock;
  waitForActionSheetDismissal: Mock;
  encodeAvatarImage: Mock;
  requestCameraPermissions: Mock;
  launchCamera: Mock;
  launchLibrary: Mock;
  alert: Mock;
  openSettings: Mock;
  confirm: Mock;
};

const state = vi.hoisted((): ScreenState => ({
  links: { linkedinUrl: null, githubUrl: null },
  error: false,
  refetchLinks: vi.fn(),
  profile: { avatarUrl: null, initials: 'AL' },
  profilePending: false,
  profileError: false,
  profileFetching: false,
  refetchProfile: vi.fn(),
  mutations: [] as MutationOptions[],
  mutate: vi.fn(),
  uploadMutate: vi.fn(),
  removeMutate: vi.fn(),
  pending: false,
  invalidate: vi.fn(),
  setQueryData: vi.fn(),
  back: vi.fn(),
  focused: true,
  headerBack: undefined,
  toastError: vi.fn(),
  toastSuccess: vi.fn(),
  showActionSheet: vi.fn(),
  waitForActionSheetDismissal: vi.fn(),
  encodeAvatarImage: vi.fn(),
  requestCameraPermissions: vi.fn(),
  launchCamera: vi.fn(),
  launchLibrary: vi.fn(),
  alert: vi.fn(),
  openSettings: vi.fn(),
  confirm: vi.fn(),
}));

vi.mock('react-native', () => ({
  View: 'View',
  Alert: { alert: (...args: unknown[]) => state.alert(...args) },
  Linking: { openSettings: () => state.openSettings() },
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
    useQuery: (options?: { queryKey?: readonly unknown[] }) => {
      if (Array.isArray(options?.queryKey) && options.queryKey[0] === 'profile') {
        return {
          data: state.profilePending || state.profileError ? undefined : state.profile,
          isPending: state.profilePending,
          isError: state.profileError,
          isFetching: state.profileFetching,
          refetch: state.refetchProfile,
        };
      }
      return {
        data: state.links,
        isPending: false,
        isError: state.error,
        isFetching: false,
        refetch: state.refetchLinks,
      };
    },
    useQueryClient: () => ({
      invalidateQueries: state.invalidate,
      setQueryData: state.setQueryData,
    }),
    useMutation: (options: MutationOptions) => {
      state.mutations.push(options);
      if (options.key === 'upload') {
        return { mutate: state.uploadMutate, isPending: false };
      }
      if (options.key === 'remove') {
        return { mutate: state.removeMutate, isPending: false };
      }
      return { mutate: state.mutate, isPending: state.pending };
    },
  };
});
vi.mock('sonner-native', () => ({ toast: { error: state.toastError, success: vi.fn() } }));
vi.mock('@/lib/a11y/announcing-toast', () => ({
  announcingToast: { success: state.toastSuccess, error: vi.fn() },
}));
vi.mock('@/lib/trpc', () => ({
  useTRPC: () => ({
    user: {
      getProfileLinks: { queryOptions: () => ({}), queryKey: () => [] },
      updateProfile: {
        mutationOptions: (options: Omit<MutationOptions, 'key'>) => ({ ...options, key: 'update' }),
      },
      uploadAvatar: {
        mutationOptions: (options: Omit<MutationOptions, 'key'>) => ({ ...options, key: 'upload' }),
      },
      removeAvatar: {
        mutationOptions: (options: Omit<MutationOptions, 'key'>) => ({ ...options, key: 'remove' }),
      },
    },
  }),
}));
vi.mock('@/lib/profile-avatar', () => {
  class AvatarImageError extends Error {
    readonly reason: string;

    constructor(reason: string) {
      super(reason);
      this.reason = reason;
    }
  }
  return {
    PROFILE_AVATAR_QUERY_KEY: ['profile', 'avatar'],
    AvatarImageError,
    normalizeAvatarUrl: (raw: string | null | undefined, origin: string) => {
      const trimmed = raw?.trim();
      if (!trimmed) {
        return null;
      }
      return trimmed.startsWith('/') ? `${origin}${trimmed}` : trimmed;
    },
    fetchProfileAvatar: () => Promise.resolve(state.profile),
    encodeAvatarImage: (uri: string) => state.encodeAvatarImage(uri),
  };
});
vi.mock('@/lib/auth/uts-api', () => ({ kiloApiOrigin: () => 'https://api.example.com' }));
vi.mock('@/lib/action-sheet-dismissal', () => ({
  waitForActionSheetDismissal: state.waitForActionSheetDismissal,
}));
vi.mock('@/lib/agent-attachments/image-picker', () => ({
  IMAGE_PICKER_OPTIONS: { mediaTypes: ['images'], quality: 1 },
  launchImagePicker: async (launch: Promise<{ canceled: boolean; assets?: unknown[] }>) => {
    const result = await launch;
    return result.canceled ? [] : (result.assets ?? []);
  },
}));
vi.mock('expo-image-picker', () => ({
  requestCameraPermissionsAsync: () => state.requestCameraPermissions(),
  launchCameraAsync: () => state.launchCamera(),
  launchImageLibraryAsync: () => state.launchLibrary(),
}));
vi.mock('@expo/react-native-action-sheet', () => ({
  useActionSheet: () => ({ showActionSheetWithOptions: state.showActionSheet }),
}));
vi.mock('@/lib/hooks/use-themed-action-sheet', () => ({
  useThemedActionSheetOptions: () => ({}),
}));
vi.mock('@/lib/hooks/use-theme-colors', () => ({
  useThemeColors: () => ({
    foreground: '#000000',
    secondaryForeground: '#555555',
    destructive: '#ff0000',
  }),
}));
vi.mock('@/components/ui/dialog', () => ({
  useConfirmDialog: () => ({ confirm: state.confirm, dialog: 'ConfirmDialog' }),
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
vi.mock('@/components/ui/accessible-status', () => ({ AccessibleStatus: 'AccessibleStatus' }));
vi.mock('@/components/ui/image', () => ({ Image: 'Image' }));
vi.mock('@/components/ui/section', () => ({ Section: 'Section' }));
vi.mock('@/components/ui/icons', () => ({
  Camera: 'Camera',
  Trash2: 'Trash2',
  UserRound: 'UserRound',
}));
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

/** Type into the GitHub field, as a reader editing the link would. */
function typeGithub(root: ReactTestRenderer['root'], value: string): void {
  act(() => {
    (field(root, 'GitHub URL').props.onChangeText as (value: string) => void)(value);
  });
}

function button(root: ReactTestRenderer['root'], testID: string) {
  const found = root.findAll(node => Object.is(node.type, BUTTON) && node.props.testID === testID);
  const [only] = found;
  if (!only || found.length !== 1) {
    throw new Error(`expected one ${testID} button, found ${found.length}`);
  }
  return only;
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

function latestMutation(key: MutationKey): MutationOptions | undefined {
  return state.mutations.findLast(mutation => mutation.key === key);
}

function press(root: ReactTestRenderer['root']): void {
  act(() => {
    (saveButton(root).props.onPress as () => void)();
  });
}

function pressButton(root: ReactTestRenderer['root'], testID: string): void {
  act(() => {
    (button(root, testID).props.onPress as () => void)();
  });
}

async function chooseSource(index: number): Promise<void> {
  const call = state.showActionSheet.mock.calls.at(-1);
  const onSelect = call?.[1] as ((index: number) => void) | undefined;
  if (!onSelect) {
    throw new Error('missing action sheet selector');
  }
  await act(async () => {
    onSelect(index);
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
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
  state.error = false;
  state.profile = { avatarUrl: null, initials: 'AL' };
  state.profilePending = false;
  state.profileError = false;
  state.profileFetching = false;
  state.mutations = [];
  state.pending = false;
  state.focused = true;
  state.headerBack = undefined;
  state.mutate.mockClear();
  state.uploadMutate.mockClear();
  state.removeMutate.mockClear();
  state.invalidate.mockClear();
  state.setQueryData.mockClear();
  state.back.mockClear();
  state.toastError.mockClear();
  state.toastSuccess.mockClear();
  state.refetchLinks.mockClear();
  state.refetchProfile.mockClear();
  state.showActionSheet.mockClear();
  state.waitForActionSheetDismissal.mockReset().mockResolvedValue(undefined);
  state.encodeAvatarImage.mockReset().mockResolvedValue('AAAA');
  state.requestCameraPermissions.mockReset().mockResolvedValue({ granted: true });
  state.launchCamera
    .mockReset()
    .mockResolvedValue({ canceled: false, assets: [{ uri: 'file:///camera.jpg' }] });
  state.launchLibrary
    .mockReset()
    .mockResolvedValue({ canceled: false, assets: [{ uri: 'file:///library.jpg' }] });
  state.alert.mockClear();
  state.openSettings.mockClear();
  state.confirm.mockClear();
});

afterEach(() => {
  act(() => renderer?.unmount());
  renderer = undefined;
});

describe('ProfileEditScreen', () => {
  it('fills the fields with the saved links', async () => {
    state.links = {
      linkedinUrl: 'https://www.linkedin.com/in/ada',
      githubUrl: 'https://github.com/ada',
    };
    const root = await mount();

    expect(field(root, 'LinkedIn URL').props.defaultValue).toBe('https://www.linkedin.com/in/ada');
    expect(field(root, 'GitHub URL').props.defaultValue).toBe('https://github.com/ada');
  });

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
      latestMutation('update')?.onSuccess?.();
    });
    expect(state.invalidate).toHaveBeenCalledWith({ queryKey: [] });
    expect(state.back).toHaveBeenCalledTimes(1);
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
      latestMutation('update')?.onSuccess?.();
    });

    expect(state.invalidate).toHaveBeenCalledWith({ queryKey: [] });
    expect(state.toastSuccess).toHaveBeenCalledWith('Profile updated');
    expect(state.back).not.toHaveBeenCalled();
  });

  it('pops once for a save, and never for a repeated settle or a no-change Save', async () => {
    const root = await mount();

    typeGithub(root, 'https://github.com/ada');
    press(root);
    act(() => {
      latestMutation('update')?.onSuccess?.();
    });
    expect(state.back).toHaveBeenCalledTimes(1);

    act(() => {
      latestMutation('update')?.onSuccess?.();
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
      latestMutation('update')?.onSuccess?.();
    });
    expect(state.invalidate).toHaveBeenCalledWith({ queryKey: [] });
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
      latestMutation('update')?.onSuccess?.();
    });

    expect(state.invalidate).toHaveBeenCalledWith({ queryKey: [] });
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
      latestMutation('update')?.onError?.(new Error('Could not update profile'));
    });

    expect(state.toastError).toHaveBeenCalledWith('Could not update profile');
    expect(state.back).not.toHaveBeenCalled();
  });

  it('offers a retry when the saved links cannot be read', async () => {
    state.error = true;
    const root = await mount();

    expect(root.findAll(node => Object.is(node.type, 'QueryError'))).toHaveLength(1);
  });

  it('keeps the fields live and takes one save while a save is pending', async () => {
    state.links = { linkedinUrl: 'https://www.linkedin.com/in/ada', githubUrl: null };
    state.pending = true;
    const root = await mount();

    // The pending repaint of an Android text input publishes a text state built
    // from `defaultValue`, the link last saved, so the fields never take the
    // pending disable: they would show the old link instead of the one being sent.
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

  it('shows a photo skeleton while the profile loads', async () => {
    state.profilePending = true;
    const root = await mount();

    expect(root.findAll(node => node.props.testID === 'profile-photo-loading')).toHaveLength(1);
    expect(root.findAll(node => node.props.testID === 'profile-photo-fallback')).toHaveLength(0);
  });

  it('shows initials without a remove action when the account has no photo', async () => {
    state.profile = { avatarUrl: null, initials: 'AL' };
    const root = await mount();

    expect(root.findAll(node => node.props.testID === 'profile-photo-fallback')).toHaveLength(1);
    expect(root.findAll(node => node.props.testID === 'profile-photo-remove')).toHaveLength(0);
    expect(
      root.findAll(node => Object.is(node.type, 'Text') && node.props.children === 'AL')
    ).toHaveLength(1);
  });

  it('shows the current photo with change and remove actions', async () => {
    state.profile = {
      avatarUrl: 'https://api.example.com/api/avatars/00000000-0000-4000-8000-000000000001',
      initials: 'AL',
    };
    const root = await mount();

    const image = root.findAll(node => Object.is(node.type, 'Image'))[0];
    expect(image?.props.source).toEqual({
      uri: 'https://api.example.com/api/avatars/00000000-0000-4000-8000-000000000001',
    });
    expect(root.findAll(node => node.props.testID === 'profile-photo-change')).toHaveLength(1);
    expect(root.findAll(node => node.props.testID === 'profile-photo-remove')).toHaveLength(1);
  });

  it('keeps link editing usable and offers retry when the photo cannot be read', async () => {
    state.profileError = true;
    state.links = {
      linkedinUrl: 'https://www.linkedin.com/in/ada',
      githubUrl: 'https://github.com/ada',
    };
    const root = await mount();

    expect(root.findAll(node => node.props.testID === 'profile-photo-error')).toHaveLength(1);
    expect(field(root, 'LinkedIn URL').props.defaultValue).toBe('https://www.linkedin.com/in/ada');
    expect(field(root, 'GitHub URL').props.defaultValue).toBe('https://github.com/ada');

    pressButton(root, 'profile-photo-retry');
    expect(state.refetchProfile).toHaveBeenCalledTimes(1);
  });

  it('uploads a library photo, updates the avatar cache, and keeps unsaved link edits', async () => {
    state.profile = {
      avatarUrl: 'https://api.example.com/api/avatars/old',
      initials: 'AL',
    };
    const root = await mount();
    typeGithub(root, 'https://github.com/ada');

    pressButton(root, 'profile-photo-change');
    const options = state.showActionSheet.mock.calls[0]?.[0] as { options: string[] };
    expect(options.options).toEqual(['Camera', 'Photo Library', 'Cancel']);

    await chooseSource(1);

    expect(state.waitForActionSheetDismissal).toHaveBeenCalledTimes(1);
    expect(state.launchLibrary).toHaveBeenCalledTimes(1);
    expect(state.encodeAvatarImage).toHaveBeenCalledWith('file:///library.jpg');
    expect(state.uploadMutate).toHaveBeenCalledWith({ data_base64: 'AAAA' });

    state.profile = {
      avatarUrl: 'https://api.example.com/api/avatars/new',
      initials: 'AL',
    };
    act(() => {
      latestMutation('upload')?.onSuccess?.({ image_url: '/api/avatars/new' });
    });

    expect(state.setQueryData).toHaveBeenCalledWith(['profile', 'avatar'], expect.any(Function));
    expect(state.invalidate).toHaveBeenCalledWith({ queryKey: ['profile', 'avatar'] });
    const image = root.findAll(node => Object.is(node.type, 'Image'))[0];
    expect(image?.props.source).toEqual({
      uri: 'https://api.example.com/api/avatars/new',
    });

    press(root);
    expect(state.mutate).toHaveBeenCalledWith({ github_url: 'https://github.com/ada' });
  });

  it('confirms photo removal before removing and shows the empty fallback', async () => {
    state.profile = {
      avatarUrl: 'https://api.example.com/api/avatars/old',
      initials: 'AL',
    };
    const root = await mount();

    pressButton(root, 'profile-photo-remove');
    const request = state.confirm.mock.calls[0]?.[0] as ConfirmRequest;
    expect(request.title).toBe('Remove profile photo?');
    expect(request.confirmLabel).toBe('Remove');
    expect(state.removeMutate).not.toHaveBeenCalled();

    act(() => {
      request.onConfirm();
    });
    expect(state.removeMutate).toHaveBeenCalledTimes(1);

    state.profile = { avatarUrl: null, initials: 'AL' };
    act(() => {
      latestMutation('remove')?.onSuccess?.();
    });

    expect(state.setQueryData).toHaveBeenCalledWith(['profile', 'avatar'], expect.any(Function));
    expect(state.invalidate).toHaveBeenCalledWith({ queryKey: ['profile', 'avatar'] });
    expect(root.findAll(node => node.props.testID === 'profile-photo-fallback')).toHaveLength(1);
    expect(root.findAll(node => node.props.testID === 'profile-photo-remove')).toHaveLength(0);
  });

  it('shows the server message when photo removal fails and settles the action', async () => {
    state.profile = {
      avatarUrl: 'https://api.example.com/api/avatars/old',
      initials: 'AL',
    };
    const root = await mount();

    pressButton(root, 'profile-photo-remove');
    const request = state.confirm.mock.calls[0]?.[0] as ConfirmRequest;
    act(() => {
      request.onConfirm();
    });
    act(() => {
      latestMutation('remove')?.onError?.(new Error('Could not remove photo'));
    });

    expect(state.toastError).toHaveBeenCalledWith('Could not remove photo');
    expect(button(root, 'profile-photo-remove').props.loading).toBe(false);
  });

  it('opens settings when camera permission is denied', async () => {
    state.requestCameraPermissions.mockResolvedValue({ granted: false });
    const root = await mount();

    pressButton(root, 'profile-photo-change');
    await chooseSource(0);

    expect(state.launchCamera).not.toHaveBeenCalled();
    const alertCall = state.alert.mock.calls[0] as [
      string,
      string,
      { text: string; onPress?: () => void }[],
    ];
    expect(alertCall[0]).toBe('Camera Access Disabled');
    expect(alertCall[1]).toBe('Allow camera access in Settings to take a photo.');
    const openSettings = alertCall[2].find(action => action.text === 'Open Settings');
    act(() => {
      openSettings?.onPress?.();
    });
    expect(state.openSettings).toHaveBeenCalledTimes(1);
  });

  it('drops a photo upload completion after unmount', async () => {
    state.profile = {
      avatarUrl: 'https://api.example.com/api/avatars/old',
      initials: 'AL',
    };
    const root = await mount();
    pressButton(root, 'profile-photo-change');
    await chooseSource(1);
    const uploadOptions = latestMutation('upload');
    act(() => renderer?.unmount());
    renderer = undefined;
    state.invalidate.mockClear();
    state.setQueryData.mockClear();

    act(() => {
      uploadOptions?.onSuccess?.({ image_url: '/api/avatars/new' });
    });

    expect(state.setQueryData).not.toHaveBeenCalled();
    expect(state.invalidate).not.toHaveBeenCalled();
  });

  it('drops a photo upload completion after the auth epoch changes', async () => {
    state.profile = {
      avatarUrl: 'https://api.example.com/api/avatars/old',
      initials: 'AL',
    };
    const root = await mount();
    pressButton(root, 'profile-photo-change');
    await chooseSource(1);
    const uploadOptions = latestMutation('upload');
    state.invalidate.mockClear();
    state.setQueryData.mockClear();

    bumpAuthEpoch();
    act(() => {
      uploadOptions?.onSuccess?.({ image_url: '/api/avatars/new' });
    });

    expect(state.setQueryData).not.toHaveBeenCalled();
    expect(state.invalidate).not.toHaveBeenCalled();
  });
});
