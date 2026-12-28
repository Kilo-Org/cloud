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
type UploadResult = { image_url: string };
type MutationKind = 'updateProfile' | 'uploadAvatar' | 'removeAvatar';
type ConfirmRequest = {
  title: string;
  message: string;
  confirmLabel: string;
  onConfirm: () => void;
};

type MutationOptions = {
  kind?: MutationKind;
  networkMode?: string;
  onSuccess?: (data?: UploadResult) => void;
  onError?: (error: Error) => void;
};

type ScreenState = {
  invalidate: Mock;
  links: Links;
  error: boolean;
  loading: boolean;
  mutations: MutationOptions[];
  mutate: Mock;
  pending: boolean;
  uploadOptions: MutationOptions | undefined;
  removeOptions: MutationOptions | undefined;
  uploadMutate: Mock;
  removeMutate: Mock;
  uploadPending: boolean;
  removePending: boolean;
  confirm: Mock;
  pickAvatar: Mock;
  back: Mock;
  focused: boolean;
  headerBack: (() => void) | undefined;
  toastError: Mock;
  toastSuccess: Mock;
};

const state = vi.hoisted((): ScreenState => ({
  links: { linkedinUrl: null, githubUrl: null },
  error: false,
  loading: false,
  mutations: [] as MutationOptions[],
  mutate: vi.fn(),
  pending: false,
  uploadOptions: undefined,
  removeOptions: undefined,
  uploadMutate: vi.fn(),
  removeMutate: vi.fn(),
  uploadPending: false,
  removePending: false,
  confirm: vi.fn(),
  pickAvatar: vi.fn(),
  invalidate: vi.fn(),
  back: vi.fn(),
  focused: true,
  headerBack: undefined,
  toastError: vi.fn(),
  toastSuccess: vi.fn(),
}));

vi.mock('react-native', () => ({
  View: 'View',
  useColorScheme: () => 'light',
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
    useQuery: () => ({
      data: state.loading ? undefined : state.links,
      isPending: state.loading,
      isError: state.error,
      isFetching: false,
      refetch: vi.fn(),
    }),
    useQueryClient: () => ({ invalidateQueries: state.invalidate }),
    useMutation: (options: MutationOptions) => {
      const kind = options.kind ?? 'updateProfile';
      if (kind === 'uploadAvatar') {
        state.uploadOptions = options;
        return { mutate: state.uploadMutate, isPending: state.uploadPending };
      }
      if (kind === 'removeAvatar') {
        state.removeOptions = options;
        return { mutate: state.removeMutate, isPending: state.removePending };
      }
      state.mutations.push(options);
      return { mutate: state.mutate, isPending: state.pending };
    },
  };
});
vi.mock('sonner-native', () => ({ toast: { error: state.toastError, success: vi.fn() } }));
vi.mock('@/lib/a11y/announcing-toast', () => ({
  announcingToast: { success: state.toastSuccess, error: state.toastError },
}));
vi.mock('@/lib/trpc', () => ({
  useTRPC: () => ({
    user: {
      getProfileLinks: { queryOptions: () => ({}), queryKey: () => [] },
      updateProfile: {
        mutationOptions: (options: MutationOptions) => ({ ...options, kind: 'updateProfile' }),
      },
      uploadAvatar: {
        mutationOptions: (options: MutationOptions) => ({ ...options, kind: 'uploadAvatar' }),
      },
      removeAvatar: {
        mutationOptions: (options: MutationOptions) => ({ ...options, kind: 'removeAvatar' }),
      },
    },
  }),
}));
vi.mock('./profile-avatar', () => ({ pickAvatarImage: state.pickAvatar }));
vi.mock('@/components/ui/dialog', () => ({
  useConfirmDialog: () => ({ confirm: state.confirm, dialog: null }),
}));
vi.mock('@/components/ui/image', () => ({ Image: 'Image' }));
vi.mock('@/components/ui/icons', () => ({ ImageIcon: 'ImageIcon', Trash2: 'Trash2' }));
vi.mock('@/components/ui/accessible-status', () => ({ AccessibleStatus: 'AccessibleStatus' }));
vi.mock('@/components/ui/form-field-label', () => ({ FormFieldLabel: 'FormFieldLabel' }));
vi.mock('@/lib/hooks/use-theme-colors', () => ({
  useThemeColors: () => ({ foreground: '#000000', mutedForeground: '#888888' }),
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

const UPLOAD_LABEL = 'Upload photo';
const REMOVE_LABEL = 'Remove photo';

function avatarButton(root: ReactTestRenderer['root'], label: string) {
  const found = root.findAll(
    node => Object.is(node.type, BUTTON) && node.props.accessibilityLabel === label
  );
  const [only] = found;
  if (!only || found.length !== 1) {
    throw new Error(`expected one ${label} button, found ${found.length}`);
  }
  return only;
}

function hasAvatarButton(root: ReactTestRenderer['root'], label: string): boolean {
  return (
    root.findAll(node => Object.is(node.type, BUTTON) && node.props.accessibilityLabel === label)
      .length > 0
  );
}

async function pressUpload(root: ReactTestRenderer['root']): Promise<void> {
  const onPress = avatarButton(root, UPLOAD_LABEL).props.onPress as () => void;
  await act(async () => {
    onPress();
    await Promise.resolve();
    await Promise.resolve();
  });
}

function pressRemove(root: ReactTestRenderer['root']): void {
  act(() => {
    (avatarButton(root, REMOVE_LABEL).props.onPress as () => void)();
  });
}

function lastConfirm(): ConfirmRequest {
  const request = state.confirm.mock.calls.at(-1)?.[0] as ConfirmRequest | undefined;
  if (!request) {
    throw new Error('confirm was never requested');
  }
  return request;
}

function inlineAvatarError(root: ReactTestRenderer['root']): string | undefined {
  const statuses = root.findAll(node => Object.is(node.type, 'AccessibleStatus'));
  return (statuses.at(-1)?.props.message as string | null | undefined) ?? undefined;
}

function avatarImages(root: ReactTestRenderer['root']) {
  return root.findAll(node => Object.is(node.type, 'Image'));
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
  state.loading = false;
  state.mutations = [];
  state.pending = false;
  state.uploadOptions = undefined;
  state.removeOptions = undefined;
  state.uploadPending = false;
  state.removePending = false;
  state.focused = true;
  state.headerBack = undefined;
  state.mutate.mockClear();
  state.uploadMutate.mockClear();
  state.removeMutate.mockClear();
  state.confirm.mockClear();
  state.pickAvatar.mockClear();
  state.invalidate.mockClear();
  state.back.mockClear();
  state.toastError.mockClear();
  state.toastSuccess.mockClear();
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
      state.mutations[0]?.onSuccess?.();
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
      state.mutations.at(-1)?.onSuccess?.();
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
      state.mutations.at(-1)?.onSuccess?.();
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

  it('attempts photo mutations even while the device reports offline', async () => {
    await mount();

    expect(state.uploadOptions?.networkMode).toBe('always');
    expect(state.removeOptions?.networkMode).toBe('always');
  });

  it('disables the photo actions while a link save is pending', async () => {
    state.pending = true;
    const root = await mount();

    expect(avatarButton(root, UPLOAD_LABEL).props.disabled).toBe(true);
    await pressUpload(root);
    expect(state.pickAvatar).not.toHaveBeenCalled();
  });

  it('disables Save and refuses a no-change Save while a photo is uploading', async () => {
    state.pickAvatar.mockResolvedValueOnce({ status: 'picked', dataBase64: 'AVATAR' });
    const root = await mount();

    await pressUpload(root);

    expect(state.uploadMutate).toHaveBeenCalledTimes(1);
    expect(saveButton(root).props.disabled).toBe(true);
    press(root);
    expect(state.back).not.toHaveBeenCalled();
  });

  it('ignores an upload outcome after the screen unmounted', async () => {
    state.pickAvatar.mockResolvedValueOnce({ status: 'picked', dataBase64: 'AVATAR' });
    const root = await mount();
    await pressUpload(root);
    const uploadOptions = state.uploadOptions;

    act(() => renderer?.unmount());
    renderer = undefined;
    act(() => {
      uploadOptions?.onSuccess?.({
        image_url: 'https://app.kilo.ai/api/avatars/00000000-0000-4000-8000-000000000001',
      });
    });

    expect(state.toastSuccess).not.toHaveBeenCalled();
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

  it('shows the photo and field skeletons while the links load', async () => {
    state.loading = true;
    const root = await mount();

    expect(root.findAll(node => Object.is(node.type, 'Skeleton')).length).toBeGreaterThanOrEqual(5);
    expect(root.findAll(node => Object.is(node.type, FIELD))).toHaveLength(0);
    expect(root.findAll(node => Object.is(node.type, BUTTON))).toHaveLength(0);
  });

  it('uploads a picked photo and shows the returned avatar', async () => {
    const imageUrl = 'https://app.kilo.ai/api/avatars/00000000-0000-4000-8000-000000000001';
    state.pickAvatar.mockResolvedValueOnce({ status: 'picked', dataBase64: 'AVATAR' });
    const root = await mount();

    await pressUpload(root);

    expect(state.pickAvatar).toHaveBeenCalledTimes(1);
    expect(state.uploadMutate).toHaveBeenCalledWith({ data_base64: 'AVATAR' });
    expect(avatarButton(root, UPLOAD_LABEL).props.disabled).toBe(true);
    expect(hasAvatarButton(root, REMOVE_LABEL)).toBe(false);

    act(() => {
      state.uploadOptions?.onSuccess?.({ image_url: imageUrl });
    });

    const images = avatarImages(root);
    expect(images).toHaveLength(1);
    expect(images[0]?.props.source).toEqual({ uri: imageUrl });
    expect(state.toastSuccess).toHaveBeenCalledWith('Profile photo updated');
    expect(avatarButton(root, UPLOAD_LABEL).props.disabled).toBe(false);
    expect(avatarButton(root, REMOVE_LABEL).props.disabled).toBe(false);
  });

  it('reports a failed upload inline and as a toast, then releases the controls', async () => {
    state.pickAvatar.mockResolvedValueOnce({ status: 'picked', dataBase64: 'AVATAR' });
    const root = await mount();

    await pressUpload(root);
    act(() => {
      state.uploadOptions?.onError?.(
        new Error('Too many avatar uploads. Please wait before trying again.')
      );
    });

    expect(state.toastError).toHaveBeenCalledWith(
      'Too many avatar uploads. Please wait before trying again.'
    );
    expect(inlineAvatarError(root)).toBe('Failed to upload photo. Please try again.');
    expect(avatarButton(root, UPLOAD_LABEL).props.disabled).toBe(false);
  });

  it('reports an image that cannot be resized within the avatar budget', async () => {
    state.pickAvatar.mockResolvedValueOnce({ status: 'failed', reason: 'too-large' });
    const root = await mount();

    await pressUpload(root);

    expect(state.uploadMutate).not.toHaveBeenCalled();
    expect(inlineAvatarError(root)).toBe(
      'This image is too large to upload. Choose a simpler photo.'
    );
    expect(state.toastError).toHaveBeenCalledWith(
      'This image is too large to upload. Choose a simpler photo.'
    );
  });

  it('reports denied photo library access without uploading', async () => {
    state.pickAvatar.mockResolvedValueOnce({ status: 'permission-denied' });
    const root = await mount();

    await pressUpload(root);

    expect(state.uploadMutate).not.toHaveBeenCalled();
    expect(inlineAvatarError(root)).toBe(
      'Allow photo library access in Settings to choose a photo.'
    );
  });

  it('leaves the avatar untouched when the picker is cancelled', async () => {
    state.pickAvatar.mockResolvedValueOnce({ status: 'cancelled' });
    const root = await mount();

    await pressUpload(root);

    expect(state.uploadMutate).not.toHaveBeenCalled();
    expect(inlineAvatarError(root)).toBeUndefined();
    expect(avatarImages(root)).toHaveLength(0);
    expect(avatarButton(root, UPLOAD_LABEL).props.disabled).toBe(false);
  });

  it('disables the upload action while a photo is being encoded and ignores another tap', async () => {
    let resolvePick: ((value: { status: 'cancelled' }) => void) | undefined = undefined;
    state.pickAvatar.mockReturnValueOnce(
      new Promise<{ status: 'cancelled' }>(resolve => {
        resolvePick = resolve;
      })
    );
    const root = await mount();

    await pressUpload(root);

    expect(state.pickAvatar).toHaveBeenCalledTimes(1);
    expect(avatarButton(root, UPLOAD_LABEL).props.disabled).toBe(true);
    expect(hasAvatarButton(root, REMOVE_LABEL)).toBe(false);
    act(() => {
      (avatarButton(root, UPLOAD_LABEL).props.onPress as () => void)();
    });
    expect(state.pickAvatar).toHaveBeenCalledTimes(1);

    await act(async () => {
      resolvePick?.({ status: 'cancelled' });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(avatarButton(root, UPLOAD_LABEL).props.disabled).toBe(false);
  });

  it('asks before removing the photo and removes it only after confirmation', async () => {
    const imageUrl = 'https://app.kilo.ai/api/avatars/00000000-0000-4000-8000-000000000001';
    state.pickAvatar.mockResolvedValueOnce({ status: 'picked', dataBase64: 'AVATAR' });
    const root = await mount();
    await pressUpload(root);
    act(() => {
      state.uploadOptions?.onSuccess?.({ image_url: imageUrl });
    });
    expect(avatarImages(root)).toHaveLength(1);

    pressRemove(root);

    expect(state.confirm).toHaveBeenCalledTimes(1);
    expect(state.removeMutate).not.toHaveBeenCalled();
    expect(avatarImages(root)).toHaveLength(1);
    const request = lastConfirm();
    expect(request.title).toBe('Remove profile photo?');
    expect(request.confirmLabel).toBe('Remove');

    act(() => {
      request.onConfirm();
    });
    expect(state.removeMutate).toHaveBeenCalledTimes(1);
    expect(avatarButton(root, UPLOAD_LABEL).props.disabled).toBe(true);
    expect(avatarButton(root, REMOVE_LABEL).props.disabled).toBe(true);

    act(() => {
      state.removeOptions?.onSuccess?.();
    });
    expect(avatarImages(root)).toHaveLength(0);
    expect(state.toastSuccess).toHaveBeenCalledWith('Profile photo removed');
    expect(avatarButton(root, UPLOAD_LABEL).props.disabled).toBe(false);
    expect(hasAvatarButton(root, REMOVE_LABEL)).toBe(false);
  });

  it('keeps the avatar when the removal confirmation is cancelled', async () => {
    const imageUrl = 'https://app.kilo.ai/api/avatars/00000000-0000-4000-8000-000000000001';
    state.pickAvatar.mockResolvedValueOnce({ status: 'picked', dataBase64: 'AVATAR' });
    const root = await mount();
    await pressUpload(root);
    act(() => {
      state.uploadOptions?.onSuccess?.({ image_url: imageUrl });
    });

    pressRemove(root);

    expect(lastConfirm().title).toBe('Remove profile photo?');
    expect(state.removeMutate).not.toHaveBeenCalled();
    expect(avatarImages(root)).toHaveLength(1);
    expect(avatarButton(root, REMOVE_LABEL).props.disabled).toBe(false);
  });

  it('reports a refused photo removal inline and as a toast', async () => {
    const imageUrl = 'https://app.kilo.ai/api/avatars/00000000-0000-4000-8000-000000000001';
    state.pickAvatar.mockResolvedValueOnce({ status: 'picked', dataBase64: 'AVATAR' });
    const root = await mount();
    await pressUpload(root);
    act(() => {
      state.uploadOptions?.onSuccess?.({ image_url: imageUrl });
    });
    pressRemove(root);
    act(() => {
      lastConfirm().onConfirm();
    });
    act(() => {
      state.removeOptions?.onError?.(new Error('Account is blocked'));
    });

    expect(state.toastError).toHaveBeenCalledWith('Account is blocked');
    expect(inlineAvatarError(root)).toBe('Failed to remove photo. Please try again.');
    expect(avatarButton(root, REMOVE_LABEL).props.disabled).toBe(false);
  });
});
