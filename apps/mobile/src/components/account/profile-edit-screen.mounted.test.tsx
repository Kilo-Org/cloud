/* eslint-disable max-lines -- one suite covers every state, save outcome and exit of this screen, and each case drives the same react-native, expo-router and tRPC mock harness declared here. */
import { createElement, type ElementType } from 'react';
import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from 'vitest';

import '@/i18n';
import { resetLeaveSettle } from '@/lib/navigation/leave-settle';
import { act, type ReactTestRenderer } from '@/test/renderer';
import { renderWithProviders, waitFor } from '@/test/render-with-providers';

import { ProfileEditScreen } from './profile-edit-screen';
import type * as ReactQuery from '@tanstack/react-query';

type Links = { linkedinUrl: string | null; githubUrl: string | null };

type MutationOptions = {
  _kind?: 'update' | 'upload' | 'remove';
  onSuccess?: (data?: unknown) => void;
  onError?: (error: Error) => void;
};

type MutationState = {
  mutations: MutationOptions[];
  mutate: Mock;
  pending: boolean;
};

type ConfirmRequest = {
  title: string;
  message: string;
  confirmLabel: string;
  onConfirm: () => void;
};

type ScreenState = {
  invalidate: Mock;
  links: Links;
  linksPending: boolean;
  error: boolean;
  mutations: MutationOptions[];
  mutate: Mock;
  pending: boolean;
  upload: MutationState;
  remove: MutationState;
  launchImageLibrary: Mock;
  confirmRequests: ConfirmRequest[];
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
  mutations: [] as MutationOptions[],
  mutate: vi.fn(),
  pending: false,
  upload: { mutations: [], mutate: vi.fn(), pending: false },
  remove: { mutations: [], mutate: vi.fn(), pending: false },
  launchImageLibrary: vi.fn(),
  confirmRequests: [],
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
    useQuery: () => ({
      data: state.links,
      isPending: state.linksPending,
      isError: state.error,
      isFetching: false,
      refetch: vi.fn(),
    }),
    useQueryClient: () => ({ invalidateQueries: state.invalidate }),
    useMutation: (options: MutationOptions) => {
      if (options._kind === 'upload') {
        return { mutate: state.upload.mutate, isPending: state.upload.pending };
      }
      if (options._kind === 'remove') {
        return { mutate: state.remove.mutate, isPending: state.remove.pending };
      }
      return { mutate: state.mutate, isPending: state.pending };
    },
  };
});
vi.mock('expo-image-picker', () => ({ launchImageLibraryAsync: state.launchImageLibrary }));
vi.mock('expo-image-manipulator', () => {
  const saveResult = {
    uri: 'file:///cache/avatar.webp',
    width: 256,
    height: 256,
    base64: 'AVATAR_B64',
  };
  return {
    SaveFormat: { WEBP: 'webp', PNG: 'png', JPEG: 'jpeg' },
    ImageManipulator: {
      manipulate: () => {
        const context = {
          crop: () => context,
          resize: () => context,
          renderAsync: () =>
            Promise.resolve({
              width: 400,
              height: 400,
              release: vi.fn(),
              saveAsync: () => Promise.resolve(saveResult),
            }),
        };
        return context;
      },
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
        mutationOptions: (options: MutationOptions) => {
          state.mutations.push(options);
          return { ...options, _kind: 'update' };
        },
      },
      uploadAvatar: {
        mutationOptions: (options: MutationOptions) => {
          state.upload.mutations.push(options);
          return { ...options, _kind: 'upload' };
        },
      },
      removeAvatar: {
        mutationOptions: (options: MutationOptions) => {
          state.remove.mutations.push(options);
          return { ...options, _kind: 'remove' };
        },
      },
    },
  }),
}));
vi.mock('@/lib/hooks/use-theme-colors', () => ({
  useThemeColors: () => ({
    foreground: '#000000',
    mutedForeground: '#666666',
    destructive: '#ff0000',
  }),
}));
vi.mock('@/components/ui/dialog', () => ({
  useConfirmDialog: () => ({
    confirm: (request: ConfirmRequest) => {
      state.confirmRequests.push(request);
    },
    dialog: 'ConfirmDialog',
  }),
}));
vi.mock('@/components/ui/image', () => ({ Image: 'Image' }));
vi.mock('@/components/ui/icons', () => ({ ImageIcon: 'ImageIcon', Trash2: 'Trash2' }));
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

function labelledButton(root: ReactTestRenderer['root'], label: string) {
  const found = root.findAll(
    node => Object.is(node.type, BUTTON) && node.props.accessibilityLabel === label
  );
  const [only] = found;
  if (!only || found.length !== 1) {
    throw new Error(`expected one ${label} button, found ${found.length}`);
  }
  return only;
}

function pressLabelled(root: ReactTestRenderer['root'], label: string): void {
  act(() => {
    (labelledButton(root, label).props.onPress as () => void)();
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
  state.mutations = [];
  state.pending = false;
  state.upload = { mutations: [], mutate: vi.fn(), pending: false };
  state.remove = { mutations: [], mutate: vi.fn(), pending: false };
  state.launchImageLibrary.mockReset();
  state.confirmRequests = [];
  state.focused = true;
  state.headerBack = undefined;
  state.mutate.mockClear();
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

  it('keeps the fields live and takes one save while a save is pending', async () => {
    state.links = { linkedinUrl: 'https://www.linkedin.com/in/ada', githubUrl: null };
    state.pending = true;
    const root = await mount();

    // The pending repaint of an Android text input publishes a text state built
    // from `defaultValue`, the link last saved, so the fields never take the
    // pending disable: they would show the old link instead of the one being sent.
    expect(field(root, 'Display name').props.disabled).toBeUndefined();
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

  it('shows skeletons while the saved data loads', async () => {
    state.linksPending = true;
    const root = await mount();

    expect(root.findAll(node => Object.is(node.type, 'Skeleton')).length).toBeGreaterThan(0);
    expect(root.findAll(node => Object.is(node.type, FIELD))).toHaveLength(0);
  });

  it('submits a trimmed display name and leaves the links untouched', async () => {
    const root = await mount();

    act(() => {
      (field(root, 'Display name').props.onChangeText as (value: string) => void)(
        '  Ada Lovelace  '
      );
    });
    press(root);

    expect(state.mutate).toHaveBeenCalledWith({ display_name: 'Ada Lovelace' });
  });

  it('rejects a display name with @ without a round trip', async () => {
    const root = await mount();

    act(() => {
      (field(root, 'Display name').props.onChangeText as (value: string) => void)('ada @handle');
    });
    press(root);

    expect(state.mutate).not.toHaveBeenCalled();
    expect(field(root, 'Display name').props.error).toBe('Display name cannot contain @');
  });

  it('uploads a picked photo, ignores a duplicate press, and previews the saved avatar', async () => {
    state.launchImageLibrary.mockResolvedValue({
      canceled: false,
      assets: [{ uri: 'file:///photo.jpg' }],
    });
    const root = await mount();

    pressLabelled(root, 'Upload photo');
    await waitFor(() => state.upload.mutate.mock.calls.length === 1);
    expect(state.upload.mutate).toHaveBeenCalledWith({ data_base64: 'AVATAR_B64' });

    pressLabelled(root, 'Upload photo');
    await act(async () => {
      await Promise.resolve();
    });
    expect(state.upload.mutate).toHaveBeenCalledTimes(1);

    act(() => {
      state.upload.mutations.at(-1)?.onSuccess?.({
        image_url: 'https://example.test/avatar.webp',
      });
    });
    expect(state.toastSuccess).toHaveBeenCalledWith('Profile photo updated');
    const images = root.findAll(node => Object.is(node.type, 'Image'));
    expect(images).toHaveLength(1);
    expect(images[0]?.props.source).toEqual({ uri: 'https://example.test/avatar.webp' });
  });

  it('asks to confirm photo removal and removes once on confirmation', async () => {
    const root = await mount();

    pressLabelled(root, 'Remove photo');
    expect(state.confirmRequests).toHaveLength(1);
    expect(state.remove.mutate).not.toHaveBeenCalled();
    const request = state.confirmRequests[0];
    expect(request?.title).toBe('Remove profile photo?');

    act(() => {
      request?.onConfirm();
      request?.onConfirm();
    });
    expect(state.remove.mutate).toHaveBeenCalledTimes(1);

    act(() => {
      state.remove.mutations.at(-1)?.onSuccess?.();
    });
    expect(state.toastSuccess).toHaveBeenCalledWith('Profile photo removed');
  });

  it('reports avatar upload failures through the error toast', async () => {
    state.launchImageLibrary.mockResolvedValue({
      canceled: false,
      assets: [{ uri: 'file:///photo.jpg' }],
    });
    const root = await mount();

    pressLabelled(root, 'Upload photo');
    await waitFor(() => state.upload.mutate.mock.calls.length === 1);
    act(() => {
      state.upload.mutations.at(-1)?.onError?.(new Error('Upload refused'));
    });

    expect(state.toastError).toHaveBeenCalledWith('Upload refused');
  });
});
