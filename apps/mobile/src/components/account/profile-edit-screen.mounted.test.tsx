/* eslint-disable max-lines -- one suite covers every state, save outcome, photo action and exit of this screen, and each case drives the same react-native, expo-router and tRPC mock harness declared here. */
import { createElement, type ElementType } from 'react';
import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from 'vitest';

import '@/i18n';
import { AvatarImageError } from '@/lib/avatar-upload';
import { resetLeaveSettle } from '@/lib/navigation/leave-settle';
import { act, type ReactTestRenderer } from '@/test/renderer';
import { renderWithProviders, waitFor } from '@/test/render-with-providers';

import { ProfileEditScreen } from './profile-edit-screen';
import type * as ReactQuery from '@tanstack/react-query';

type Links = { linkedinUrl: string | null; githubUrl: string | null };
type AvatarProfile = { avatarUrl: string | null; name: string; email: string };
type MutationKind = 'updateProfile' | 'uploadAvatar' | 'removeAvatar';

type MutationOptions = {
  __name?: MutationKind;
  onSuccess?: (data?: { image_url?: string }) => void;
  onError?: (error: Error) => void;
};

type ScreenState = {
  invalidate: Mock;
  links: Links;
  error: boolean;
  avatar: AvatarProfile;
  avatarError: boolean;
  avatarPending: boolean;
  mutations: MutationOptions[];
  mutate: Mock;
  pendingMutations: MutationKind[];
  crop: Mock;
  picker: Mock;
  back: Mock;
  focused: boolean;
  headerBack: (() => void) | undefined;
  toastError: Mock;
  toastSuccess: Mock;
  confirm: Mock;
  registerTempFile: Mock;
};

const state = vi.hoisted((): ScreenState => ({
  links: { linkedinUrl: null, githubUrl: null },
  error: false,
  avatar: { avatarUrl: null, name: 'Ada Lovelace', email: 'ada@example.com' },
  avatarError: false,
  avatarPending: false,
  mutations: [] as MutationOptions[],
  mutate: vi.fn(),
  pendingMutations: [],
  crop: vi.fn(),
  picker: vi.fn(),
  invalidate: vi.fn(),
  back: vi.fn(),
  focused: true,
  headerBack: undefined,
  toastError: vi.fn(),
  toastSuccess: vi.fn(),
  confirm: vi.fn(),
  registerTempFile: vi.fn(),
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
vi.mock('expo-image-picker', () => ({
  launchImageLibraryAsync: (...args: unknown[]) => state.picker(...args),
}));
vi.mock('@/lib/avatar-upload', () => {
  class MockAvatarImageError extends Error {
    readonly reason: string;

    constructor(reason: string) {
      super(reason);
      this.reason = reason;
    }
  }
  return {
    AvatarImageError: MockAvatarImageError,
    PROFILE_AVATAR_QUERY_KEY: ['profile', 'avatar'],
    fetchProfileSummary: () => Promise.resolve(state.avatar),
    cropAndEncodeAvatar: (uri: string) => state.crop(uri),
  };
});
vi.mock('@tanstack/react-query', async importOriginal => {
  // The provider and client stay real so renderWithProviders works; only the
  // hooks the screen calls are replaced.
  const actual = await importOriginal<typeof ReactQuery>();
  return {
    ...actual,
    useQuery: (options: { queryKey?: readonly unknown[] }) => {
      if (options.queryKey?.[0] === 'profile') {
        return {
          data: state.avatar,
          isPending: state.avatarPending,
          isError: state.avatarError,
          isFetching: false,
          refetch: vi.fn(),
        };
      }
      return {
        data: state.links,
        isPending: false,
        isError: state.error,
        isFetching: false,
        refetch: vi.fn(),
      };
    },
    useQueryClient: () => ({ invalidateQueries: state.invalidate }),
    useMutation: (options: MutationOptions) => {
      state.mutations.push(options);
      return {
        mutate: state.mutate,
        isPending: state.pendingMutations.includes(options.__name ?? 'updateProfile'),
      };
    },
  };
});
vi.mock('sonner-native', () => ({ toast: { error: state.toastError, success: vi.fn() } }));
vi.mock('@/lib/a11y/announcing-toast', () => ({
  announcingToast: { success: state.toastSuccess, error: vi.fn() },
}));
vi.mock('@/lib/trpc', () => {
  const mutationOptions =
    (name: MutationKind) =>
    (options: MutationOptions): MutationOptions => ({ ...options, __name: name });
  return {
    useTRPC: () => ({
      user: {
        getProfileLinks: {
          queryOptions: () => ({ queryKey: ['user', 'getProfileLinks'] }),
          queryKey: () => [],
        },
        updateProfile: { mutationOptions: mutationOptions('updateProfile') },
        uploadAvatar: { mutationOptions: mutationOptions('uploadAvatar') },
        removeAvatar: { mutationOptions: mutationOptions('removeAvatar') },
      },
    }),
  };
});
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
vi.mock('@/components/ui/skeleton', () => ({ Skeleton: 'Skeleton' }));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('@/components/ui/button', () => ({ Button: 'Button' }));
vi.mock('@/components/ui/dialog', () => ({
  useConfirmDialog: () => ({ confirm: state.confirm, dialog: null }),
}));
vi.mock('@/lib/temp-file-registry', () => ({ registerTempFile: state.registerTempFile }));
vi.mock('@/components/ui/form-field', () => ({ FormField: 'FormField' }));
vi.mock('@/components/ui/form-field-label', () => ({ FormFieldLabel: 'FormFieldLabel' }));
vi.mock('@/components/ui/image', () => ({ Image: 'Image' }));

const FIELD = 'FormField' as ElementType;
const BUTTON = 'Button' as ElementType;
const TEXT = 'Text' as ElementType;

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

function buttonsWithText(root: ReactTestRenderer['root'], label: string) {
  return root.findAll(
    node =>
      Object.is(node.type, BUTTON) &&
      node.findAll(child => Object.is(child.type, TEXT) && child.props.children === label).length >
        0
  );
}

function button(root: ReactTestRenderer['root'], label: string) {
  const [only] = buttonsWithText(root, label);
  if (!only) {
    throw new Error(`missing ${label} button`);
  }
  return only;
}

function pressButton(root: ReactTestRenderer['root'], label: string): void {
  act(() => {
    (button(root, label).props.onPress as () => void)();
  });
}

function saveButton(root: ReactTestRenderer['root']) {
  return button(root, 'Save');
}

function press(root: ReactTestRenderer['root']): void {
  pressButton(root, 'Save');
}

function mutation(name: MutationKind): MutationOptions {
  const found = state.mutations.toReversed().find(options => options.__name === name);
  if (!found) {
    throw new Error(`missing ${name} mutation`);
  }
  return found;
}

function statusMessages(root: ReactTestRenderer['root']) {
  return root
    .findAll(node => Object.is(node.type, 'AccessibleStatus'))
    .map(node => node.props.message);
}

function textValues(root: ReactTestRenderer['root']) {
  return root.findAll(node => Object.is(node.type, TEXT)).map(node => node.props.children);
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
  state.avatar = { avatarUrl: null, name: 'Ada Lovelace', email: 'ada@example.com' };
  state.avatarError = false;
  state.avatarPending = false;
  state.mutations = [];
  state.pendingMutations = [];
  state.crop.mockReset();
  state.crop.mockResolvedValue('BASE64');
  state.picker.mockReset();
  state.picker.mockResolvedValue({ canceled: false, assets: [] });
  state.focused = true;
  state.headerBack = undefined;
  state.mutate.mockClear();
  state.invalidate.mockClear();
  state.back.mockClear();
  state.toastError.mockClear();
  state.toastSuccess.mockClear();
  state.confirm.mockReset();
  state.registerTempFile.mockReset();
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

  it('shows initials and hides Remove when the account has no avatar', async () => {
    const root = await mount();

    expect(root.findAll(node => Object.is(node.type, 'Image'))).toHaveLength(0);
    expect(buttonsWithText(root, 'Remove')).toHaveLength(0);
    expect(textValues(root)).toContain('AL');
  });

  it('uploads a picked photo and updates the preview on success', async () => {
    state.avatar = { avatarUrl: null, name: 'Ada Lovelace', email: 'ada@example.com' };
    state.picker.mockResolvedValue({
      canceled: false,
      assets: [{ uri: 'file:///picked.jpg', width: 800, height: 600 }],
    });
    state.crop.mockResolvedValue('BASE64DATA');
    const root = await mount();

    pressButton(root, 'Upload photo');
    await waitFor(() => state.mutate.mock.calls.length > 0);

    expect(state.picker).toHaveBeenCalledWith({ mediaTypes: ['images'], quality: 1 });
    expect(state.registerTempFile).toHaveBeenCalledWith('file:///picked.jpg');
    expect(state.crop).toHaveBeenCalledWith('file:///picked.jpg');
    expect(state.mutate).toHaveBeenCalledWith({ data_base64: 'BASE64DATA' });

    act(() => {
      mutation('uploadAvatar').onSuccess?.({ image_url: 'https://cdn.example.test/new.png' });
    });

    expect(state.invalidate).toHaveBeenCalledTimes(1);
    expect(state.invalidate).toHaveBeenCalledWith({ queryKey: ['profile', 'avatar'] });
    const images = root.findAll(node => Object.is(node.type, 'Image'));
    expect(images).toHaveLength(1);
    expect(images[0]?.props.source).toEqual({ uri: 'https://cdn.example.test/new.png' });
    expect(buttonsWithText(root, 'Remove')).toHaveLength(1);
  });

  it('confirms before removing the avatar and hides Remove on success', async () => {
    state.avatar = {
      avatarUrl: 'https://cdn.example.test/old.png',
      name: 'Ada Lovelace',
      email: 'ada@example.com',
    };
    const root = await mount();

    expect(buttonsWithText(root, 'Remove')).toHaveLength(1);
    pressButton(root, 'Remove');

    expect(state.mutate).not.toHaveBeenCalled();
    const ask = state.confirm.mock.calls.at(-1)?.[0] as
      | { title: string; message: string; confirmLabel: string; onConfirm: () => void }
      | undefined;
    expect(ask?.title).toBe('Delete Profile photo?');
    expect(ask?.message).toBe('This cannot be undone.');
    expect(ask?.confirmLabel).toBe('Remove');
    act(() => {
      ask?.onConfirm();
    });

    expect(state.mutate.mock.calls).toEqual([[]]);

    act(() => {
      mutation('removeAvatar').onSuccess?.();
    });

    expect(state.invalidate).toHaveBeenCalledTimes(1);
    expect(state.invalidate).toHaveBeenCalledWith({ queryKey: ['profile', 'avatar'] });
    expect(root.findAll(node => Object.is(node.type, 'Image'))).toHaveLength(0);
    expect(buttonsWithText(root, 'Remove')).toHaveLength(0);
  });

  it('surfaces upload failures via toast and inline text', async () => {
    state.picker.mockResolvedValue({
      canceled: false,
      assets: [{ uri: 'file:///picked.jpg', width: 800, height: 600 }],
    });
    const root = await mount();

    pressButton(root, 'Upload photo');
    await waitFor(() => state.mutate.mock.calls.length > 0);

    act(() => {
      mutation('uploadAvatar').onError?.(new Error('Too many avatar uploads. Please wait.'));
    });

    expect(state.toastError).toHaveBeenCalledWith('Too many avatar uploads. Please wait.');
    expect(statusMessages(root)).toContain('Too many avatar uploads. Please wait.');
  });

  it('surfaces remove failures via toast and inline text', async () => {
    state.avatar = {
      avatarUrl: 'https://cdn.example.test/old.png',
      name: 'Ada Lovelace',
      email: 'ada@example.com',
    };
    const root = await mount();

    pressButton(root, 'Remove');
    const ask = state.confirm.mock.calls.at(-1)?.[0] as { onConfirm: () => void } | undefined;
    act(() => {
      ask?.onConfirm();
    });
    act(() => {
      mutation('removeAvatar').onError?.(new Error('Could not remove photo.'));
    });

    expect(state.toastError).toHaveBeenCalledWith('Could not remove photo.');
    expect(statusMessages(root)).toContain('Could not remove photo.');
  });

  it('reports a photo that could not be encoded as a processing failure', async () => {
    state.picker.mockResolvedValue({
      canceled: false,
      assets: [{ uri: 'file:///picked.jpg', width: 800, height: 600 }],
    });
    state.crop.mockRejectedValueOnce(new AvatarImageError('processFailed'));
    const root = await mount();

    pressButton(root, 'Upload photo');
    await waitFor(() => statusMessages(root).length > 0);

    expect(statusMessages(root)).toContain('Could not process the selected image.');
    expect(state.mutate).not.toHaveBeenCalled();
  });

  it.each(['uploadAvatar', 'removeAvatar'] as const)(
    'disables only the photo actions while %s is pending and keeps the link fields live',
    async pending => {
      state.avatar = {
        avatarUrl: 'https://cdn.example.test/old.png',
        name: 'Ada Lovelace',
        email: 'ada@example.com',
      };
      state.pendingMutations = [pending];
      const root = await mount();

      const uploadLabel = pending === 'uploadAvatar' ? 'Uploading photo…' : 'Upload photo';
      const removeLabel = pending === 'removeAvatar' ? 'Removing…' : 'Remove';
      expect(field(root, 'LinkedIn URL').props.disabled).toBeUndefined();
      expect(field(root, 'GitHub URL').props.disabled).toBeUndefined();
      expect(button(root, uploadLabel).props.loading).toBe(pending === 'uploadAvatar');
      expect(button(root, removeLabel).props.loading).toBe(pending === 'removeAvatar');
      expect(button(root, uploadLabel).props.disabled).toBe(true);
      expect(button(root, removeLabel).props.disabled).toBe(true);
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
      mutation('updateProfile').onSuccess?.();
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
      mutation('updateProfile').onSuccess?.();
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
      mutation('updateProfile').onSuccess?.();
    });
    expect(state.back).toHaveBeenCalledTimes(1);

    act(() => {
      mutation('updateProfile').onSuccess?.();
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
      mutation('updateProfile').onSuccess?.();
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
      mutation('updateProfile').onSuccess?.();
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
      mutation('updateProfile').onError?.(new Error('Could not update profile'));
    });

    expect(state.toastError).toHaveBeenCalledWith('Could not update profile');
    expect(state.back).not.toHaveBeenCalled();
  });

  it('offers a retry when the saved links cannot be read', async () => {
    state.error = true;
    const root = await mount();

    expect(root.findAll(node => Object.is(node.type, 'QueryError'))).toHaveLength(1);
  });

  it('offers a retry when the profile read fails', async () => {
    state.avatarError = true;
    const root = await mount();

    expect(root.findAll(node => Object.is(node.type, 'QueryError'))).toHaveLength(1);
  });

  it('applies a refreshed avatar from the profile read while idle', async () => {
    state.avatar = {
      avatarUrl: 'https://cdn.example.test/old.png',
      name: 'Ada Lovelace',
      email: 'ada@example.com',
    };
    const root = await mount();
    expect(
      root.findAll(node => Object.is(node.type, 'Image')).map(node => node.props.source)
    ).toEqual([{ uri: 'https://cdn.example.test/old.png' }]);

    state.avatar = {
      avatarUrl: 'https://cdn.example.test/new.png',
      name: 'Ada Lovelace',
      email: 'ada@example.com',
    };
    act(() => {
      renderer?.update(createElement(ProfileEditScreen));
    });
    const next = renderer?.root ?? root;
    expect(
      next.findAll(node => Object.is(node.type, 'Image')).map(node => node.props.source)
    ).toEqual([{ uri: 'https://cdn.example.test/new.png' }]);
  });

  it('keeps the fields live and takes one save while a save is pending', async () => {
    state.links = { linkedinUrl: 'https://www.linkedin.com/in/ada', githubUrl: null };
    state.pendingMutations = ['updateProfile'];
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
});
