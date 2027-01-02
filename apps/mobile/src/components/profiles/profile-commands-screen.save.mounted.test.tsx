/* eslint-disable max-lines -- one cohesive leave suite: the removal guard, the save queue behind it, and the failure paths share the navigator mock harness */
import { beforeEach, describe, expect, it, vi } from 'vitest';

import '@/i18n';
import {
  changeRowText,
  commitRow,
  findFields,
  mountScreen,
  pressBack,
  pressButton,
  rerenderScreen,
  testCommands,
  type TestCommands,
} from '@/components/profiles/profile-commands-screen.test-helpers';
import { act } from '@/test/renderer';
import { waitFor } from '@/test/render-with-providers';
import { bumpAuthEpoch } from '@/lib/auth/auth-epoch';
import { setSignOutActive } from '@/lib/auth/sign-out-state';
import { clearFormDrafts, readFormDraft, resetFormDraftsForTests } from '@/lib/form-draft';

const h = vi.hoisted(() => ({
  error: vi.fn(),
  announceForAccessibility: vi.fn(),
  query: {
    data: undefined as TestCommands | undefined,
    dataUpdatedAt: 0 as number | undefined,
    isError: false,
    isPending: true,
    isRefetching: false,
    refetch: vi.fn(),
  },
  mutations: {
    setCommands: { mutateAsync: vi.fn() },
  },
  back: vi.fn(),
  // The navigator side of `usePreventRemove`: while prevention is on, a
  // removal attempt is blocked and replayed through `repeat` only after the
  // screen has persisted its list.
  guard: {
    enabled: false,
    callback: undefined as ((options: { repeat: () => void }) => void) | undefined,
  },
}));

vi.mock('@/lib/hooks/use-can-manage-profiles', () => ({
  useOrganizationProfilePermission: () => 'allowed',
}));
vi.mock('@/lib/hooks/use-agent-profiles', () => ({
  useAgentProfileCommands: () => h.query,
  useAgentProfileMetadataList: () => ({
    profiles: [{ id: 'profile-1', name: 'Team profile' }],
    isLoading: false,
  }),
  useAgentProfileMutations: () => h.mutations,
}));
vi.mock('expo-router', () => ({
  useRouter: () => ({
    back: () => {
      if (h.guard.enabled && h.guard.callback) {
        h.guard.callback({
          repeat: () => {
            h.back();
          },
        });
        return;
      }
      h.back();
    },
    canGoBack: () => true,
  }),
  usePreventRemove: (enabled: boolean, handler: (options: { repeat: () => void }) => void) => {
    h.guard.enabled = enabled;
    h.guard.callback = handler;
  },
}));
vi.mock('sonner-native', () => ({ toast: { error: h.error } }));
vi.mock('react-native', () => ({
  Platform: { OS: 'android' },
  AccessibilityInfo: { announceForAccessibility: h.announceForAccessibility },
  View: 'View',
  ScrollView: 'ScrollView',
  Pressable: 'Pressable',
}));
vi.mock('@/lib/hooks/use-theme-colors', () => ({
  useThemeColors: () => ({ mutedForeground: '#000000', destructive: '#FF0000' }),
}));
vi.mock('@/components/screen-header', () => ({ ScreenHeader: 'ScreenHeader' }));
vi.mock('@/components/tab-screen', () => ({ TabScreenScrollView: 'ScrollView' }));
vi.mock('@/components/query-error', () => ({ QueryError: 'QueryError' }));
vi.mock('@/components/empty-state', () => ({
  EmptyState: 'EmptyState',
  StateAction: 'StateAction',
}));
vi.mock('@/components/ui/button', () => ({ Button: 'Button' }));
vi.mock('@/components/ui/form-field', async () => {
  // vi.mock factories are hoisted above the module's imports, so the React
  // helpers must be loaded inside the factory.
  const { createElement, useRef } = await import('react');
  return {
    FormField: (props: { defaultValue?: string; onChangeText?: (value: string) => void }) => {
      // Native uncontrolled text only accepts defaultValue when mounted.
      const nativeText = useRef(props.defaultValue);
      return createElement('FormField', {
        ...props,
        nativeText: nativeText.current,
        onChangeText: (value: string) => {
          nativeText.current = value;
          props.onChangeText?.(value);
        },
      });
    },
  };
});
vi.mock('@/components/ui/skeleton', () => ({ Skeleton: 'Skeleton' }));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('@/components/ui/icons', () => ({
  ChevronDown: 'ChevronDown',
  ChevronUp: 'ChevronUp',
  Terminal: 'Terminal',
  Trash2: 'Trash2',
}));

describe('ProfileCommandsScreen Back', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetFormDraftsForTests();
    setSignOutActive(false);
    h.guard.enabled = false;
    h.guard.callback = undefined;
    Object.assign(h.query, {
      data: undefined,
      dataUpdatedAt: 0,
      isError: false,
      isPending: true,
      isRefetching: false,
    });
  });

  it('saves the focused edit before the header Back leaves the screen', async () => {
    h.query.data = testCommands(['git fetch']);
    h.query.isPending = false;
    const pending = Promise.withResolvers<{ success: boolean }>();
    h.mutations.setCommands.mutateAsync.mockReturnValueOnce(pending.promise);
    const { renderer, unmount } = await mountScreen();

    // No blur and no submit: the row keeps focus while Back is pressed.
    changeRowText(renderer.root, 0, 'git fetch --tags');
    pressBack(renderer.root);

    await waitFor(() => h.mutations.setCommands.mutateAsync.mock.calls.length === 1);
    expect(h.mutations.setCommands.mutateAsync).toHaveBeenCalledWith({
      profileId: 'profile-1',
      commands: ['git fetch --tags'],
    });
    expect(h.back).not.toHaveBeenCalled();

    await act(async () => {
      pending.resolve({ success: true });
      await pending.promise;
    });

    await waitFor(() => h.back.mock.calls.length > 0);
    expect(h.back).toHaveBeenCalledTimes(1);
    unmount();
  });

  it('saves a multi-line edit typed without blurring when Back is pressed', async () => {
    h.query.data = testCommands(['git fetch']);
    h.query.isPending = false;
    const pending = Promise.withResolvers<{ success: boolean }>();
    h.mutations.setCommands.mutateAsync.mockReturnValueOnce(pending.promise);
    const { renderer, unmount } = await mountScreen();
    const script = [
      'if [ -f pnpm-lock.yaml ]; then',
      '  pnpm install --frozen-lockfile',
      'fi',
    ].join('\n');

    // The field keeps focus while the whole script sits in the row, line
    // breaks included; Back persists exactly that text.
    changeRowText(renderer.root, 0, script);
    pressBack(renderer.root);

    await waitFor(() => h.mutations.setCommands.mutateAsync.mock.calls.length === 1);
    expect(h.mutations.setCommands.mutateAsync).toHaveBeenCalledWith({
      profileId: 'profile-1',
      commands: [script],
    });
    expect(h.back).not.toHaveBeenCalled();

    await act(async () => {
      pending.resolve({ success: true });
      await pending.promise;
    });

    await waitFor(() => h.back.mock.calls.length > 0);
    expect(h.back).toHaveBeenCalledTimes(1);
    unmount();
  });

  it('does not write twice when a blur save is already in flight for Back', async () => {
    h.query.data = testCommands(['a']);
    h.query.isPending = false;
    const pending = Promise.withResolvers<{ success: boolean }>();
    h.mutations.setCommands.mutateAsync.mockReturnValueOnce(pending.promise);
    const { renderer, unmount } = await mountScreen();

    changeRowText(renderer.root, 0, 'edited');
    commitRow(renderer.root, 0);
    pressBack(renderer.root);

    await waitFor(() => h.mutations.setCommands.mutateAsync.mock.calls.length === 1);
    expect(h.back).not.toHaveBeenCalled();

    await act(async () => {
      pending.resolve({ success: true });
      await pending.promise;
    });

    await waitFor(() => h.back.mock.calls.length > 0);
    expect(h.mutations.setCommands.mutateAsync).toHaveBeenCalledTimes(1);
    expect(h.back).toHaveBeenCalledTimes(1);
    unmount();
  });

  it('keeps the screen and the draft when the Back save fails', async () => {
    h.query.data = testCommands(['a']);
    h.query.isPending = false;
    const error = new Error('placeholder');
    error.message = '';
    h.mutations.setCommands.mutateAsync.mockRejectedValueOnce(error);
    const { renderer, unmount } = await mountScreen();

    changeRowText(renderer.root, 0, 'unsaved');
    pressBack(renderer.root);
    await waitFor(() => h.error.mock.calls.length > 0);

    expect(h.back).not.toHaveBeenCalled();
    expect(h.error.mock.calls[0]?.[0]).toBe("Couldn't save setup commands");
    expect(h.announceForAccessibility).toHaveBeenCalledWith("Couldn't save setup commands");
    expect(findFields(renderer.root)[0]?.props.nativeText).toBe('unsaved');
    unmount();
  });

  it('sends the newest list after a pending save settles and leaves only then', async () => {
    h.query.data = testCommands(['a']);
    h.query.isPending = false;
    const first = Promise.withResolvers<{ success: boolean }>();
    const second = Promise.withResolvers<{ success: boolean }>();
    h.mutations.setCommands.mutateAsync
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);
    const { renderer, unmount } = await mountScreen();

    changeRowText(renderer.root, 0, 'first');
    commitRow(renderer.root, 0);
    changeRowText(renderer.root, 0, 'second');
    pressBack(renderer.root);

    // The newer whole list waits for the in-flight write instead of racing it.
    await waitFor(() => h.mutations.setCommands.mutateAsync.mock.calls.length === 1);
    expect(h.mutations.setCommands.mutateAsync).toHaveBeenLastCalledWith({
      profileId: 'profile-1',
      commands: ['first'],
    });
    expect(h.back).not.toHaveBeenCalled();

    await act(async () => {
      first.resolve({ success: true });
      await first.promise;
    });
    await waitFor(() => h.mutations.setCommands.mutateAsync.mock.calls.length === 2);
    expect(h.mutations.setCommands.mutateAsync).toHaveBeenLastCalledWith({
      profileId: 'profile-1',
      commands: ['second'],
    });
    expect(h.back).not.toHaveBeenCalled();

    await act(async () => {
      second.resolve({ success: true });
      await second.promise;
    });

    await waitFor(() => h.back.mock.calls.length > 0);
    expect(h.back).toHaveBeenCalledTimes(1);
    unmount();
  });

  it('saves an edit typed while the Back write is in flight before leaving', async () => {
    h.query.data = testCommands(['a']);
    h.query.isPending = false;
    const first = Promise.withResolvers<{ success: boolean }>();
    const second = Promise.withResolvers<{ success: boolean }>();
    h.mutations.setCommands.mutateAsync
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);
    const { renderer, unmount } = await mountScreen();

    changeRowText(renderer.root, 0, 'first');
    pressBack(renderer.root);
    changeRowText(renderer.root, 0, 'second');
    await waitFor(() => h.mutations.setCommands.mutateAsync.mock.calls.length === 1);
    expect(h.back).not.toHaveBeenCalled();

    await act(async () => {
      first.resolve({ success: true });
      await first.promise;
    });
    await waitFor(() => h.mutations.setCommands.mutateAsync.mock.calls.length === 2);
    expect(h.mutations.setCommands.mutateAsync).toHaveBeenLastCalledWith({
      profileId: 'profile-1',
      commands: ['second'],
    });
    expect(h.back).not.toHaveBeenCalled();

    await act(async () => {
      second.resolve({ success: true });
      await second.promise;
    });
    await waitFor(() => h.back.mock.calls.length > 0);
    expect(h.back).toHaveBeenCalledTimes(1);
    unmount();
  });

  it('leaves without a write when Back only dismisses an empty draft row', async () => {
    h.query.data = testCommands(['a']);
    h.query.isPending = false;
    const { renderer, unmount } = await mountScreen();

    pressButton(renderer.root);
    pressBack(renderer.root);

    await waitFor(() => h.back.mock.calls.length > 0);
    expect(h.mutations.setCommands.mutateAsync).not.toHaveBeenCalled();
    expect(h.back).toHaveBeenCalledTimes(1);
    unmount();
  });

  it('arms the removal guard only while there is unsaved work or a write in flight', async () => {
    h.query.data = testCommands(['a']);
    h.query.isPending = false;
    const pending = Promise.withResolvers<{ success: boolean }>();
    h.mutations.setCommands.mutateAsync.mockReturnValueOnce(pending.promise);
    const { renderer, unmount } = await mountScreen();

    // A clean list removes the route on the first attempt, as before.
    expect(h.guard.enabled).toBe(false);

    changeRowText(renderer.root, 0, 'edited');
    expect(h.guard.enabled).toBe(true);

    // The in-flight write keeps the guard on until the server confirms it.
    commitRow(renderer.root, 0);
    expect(h.guard.enabled).toBe(true);

    await act(async () => {
      pending.resolve({ success: true });
      await pending.promise;
    });
    await waitFor(() => !h.guard.enabled);
    unmount();
  });

  it('saves the focused edit when a system back is blocked, then replays the leave', async () => {
    h.query.data = testCommands(['git fetch']);
    h.query.isPending = false;
    const pending = Promise.withResolvers<{ success: boolean }>();
    h.mutations.setCommands.mutateAsync.mockReturnValueOnce(pending.promise);
    const { renderer, unmount } = await mountScreen();

    // The navigator blocks the hardware-back removal and hands it to the guard.
    changeRowText(renderer.root, 0, 'git fetch --tags');
    act(() => {
      h.guard.callback?.({
        repeat: () => {
          h.back();
        },
      });
    });

    await waitFor(() => h.mutations.setCommands.mutateAsync.mock.calls.length === 1);
    expect(h.mutations.setCommands.mutateAsync).toHaveBeenCalledWith({
      profileId: 'profile-1',
      commands: ['git fetch --tags'],
    });
    expect(h.back).not.toHaveBeenCalled();

    await act(async () => {
      pending.resolve({ success: true });
      await pending.promise;
    });

    await waitFor(() => h.back.mock.calls.length > 0);
    expect(h.back).toHaveBeenCalledTimes(1);
    unmount();
  });

  it('leaves a switched profile without saving the previous profile draft', async () => {
    h.query.data = testCommands(['profile-1 command']);
    h.query.isPending = false;
    const { renderer, queryClient, unmount } = await mountScreen(undefined, 'profile-1');

    changeRowText(renderer.root, 0, 'profile-1 draft');
    h.query.data = testCommands(['profile-2 command']);
    act(() => {
      rerenderScreen(renderer, queryClient, { profileId: 'profile-2' });
    });
    expect(findFields(renderer.root).map(field => field.props.nativeText)).toEqual([
      'profile-2 command',
    ]);

    pressBack(renderer.root);
    await waitFor(() => h.back.mock.calls.length > 0);
    expect(h.mutations.setCommands.mutateAsync).not.toHaveBeenCalled();
    expect(h.back).toHaveBeenCalledTimes(1);
    unmount();
  });

  it('leaves a switched organization without saving the previous organization draft', async () => {
    h.query.data = testCommands(['org-a command']);
    h.query.isPending = false;
    const { renderer, queryClient, unmount } = await mountScreen('org-a');

    changeRowText(renderer.root, 0, 'org-a draft');
    h.query.data = testCommands(['org-b command']);
    act(() => {
      rerenderScreen(renderer, queryClient, { organizationId: 'org-b' });
    });
    expect(findFields(renderer.root).map(field => field.props.nativeText)).toEqual([
      'org-b command',
    ]);

    pressBack(renderer.root);
    await waitFor(() => h.back.mock.calls.length > 0);
    expect(h.mutations.setCommands.mutateAsync).not.toHaveBeenCalled();
    expect(h.back).toHaveBeenCalledTimes(1);
    unmount();
  });

  it('does not replay navigation when a Back save settles after unmount', async () => {
    h.query.data = testCommands(['a']);
    h.query.isPending = false;
    const pending = Promise.withResolvers<{ success: boolean }>();
    h.mutations.setCommands.mutateAsync.mockReturnValueOnce(pending.promise);
    const { renderer, unmount } = await mountScreen();

    changeRowText(renderer.root, 0, 'edited');
    pressBack(renderer.root);
    await waitFor(() => h.mutations.setCommands.mutateAsync.mock.calls.length === 1);
    unmount();

    await act(async () => {
      pending.resolve({ success: true });
      await pending.promise;
    });
    // Let leave() resume past the awaited save before asserting it stopped.
    await new Promise(resolve => {
      setTimeout(resolve, 0);
    });
    expect(h.back).not.toHaveBeenCalled();
  });

  it('clears the saved draft when a Back save settles after unmount', async () => {
    h.query.data = testCommands(['a']);
    h.query.isPending = false;
    const pending = Promise.withResolvers<{ success: boolean }>();
    h.mutations.setCommands.mutateAsync.mockReturnValueOnce(pending.promise);
    const { renderer, unmount } = await mountScreen();

    changeRowText(renderer.root, 0, 'edited');
    pressBack(renderer.root);
    await waitFor(() => h.mutations.setCommands.mutateAsync.mock.calls.length === 1);
    unmount();

    await act(async () => {
      pending.resolve({ success: true });
      await pending.promise;
    });
    await new Promise(resolve => {
      setTimeout(resolve, 0);
    });

    h.query.data = testCommands(['edited']);
    const next = await mountScreen();
    expect(findFields(next.renderer.root)[0]?.props.nativeText).toBe('edited');
    expect(h.guard.enabled).toBe(false);

    pressBack(next.renderer.root);
    await waitFor(() => h.back.mock.calls.length > 0);
    expect(h.mutations.setCommands.mutateAsync).toHaveBeenCalledTimes(1);
    next.unmount();
  });

  it('keeps a newer draft for the same scope when the unmounted Back save settles', async () => {
    h.query.data = testCommands(['a']);
    h.query.isPending = false;
    const pending = Promise.withResolvers<{ success: boolean }>();
    h.mutations.setCommands.mutateAsync.mockReturnValueOnce(pending.promise);
    const { renderer, unmount } = await mountScreen();

    changeRowText(renderer.root, 0, 'edited');
    pressBack(renderer.root);
    await waitFor(() => h.mutations.setCommands.mutateAsync.mock.calls.length === 1);
    unmount();

    h.query.data = testCommands(['edited']);
    const next = await mountScreen();
    changeRowText(next.renderer.root, 0, 'newer draft');
    next.unmount();

    await act(async () => {
      pending.resolve({ success: true });
      await pending.promise;
    });
    await new Promise(resolve => {
      setTimeout(resolve, 0);
    });

    const third = await mountScreen();
    expect(findFields(third.renderer.root)[0]?.props.nativeText).toBe('newer draft');
    third.unmount();
  });

  it('remounts a saved list cleanly before refetch without sending it again', async () => {
    h.query.data = testCommands(['old']);
    h.query.isPending = false;
    h.mutations.setCommands.mutateAsync.mockResolvedValue({ success: true });
    const first = await mountScreen();
    changeRowText(first.renderer.root, 0, 'saved');
    commitRow(first.renderer.root, 0);
    await waitFor(() => h.mutations.setCommands.mutateAsync.mock.calls.length === 1);
    await waitFor(() => !h.guard.enabled);
    first.unmount();

    // The query still holds the pre-save list.
    const second = await mountScreen();
    expect(findFields(second.renderer.root)[0]?.props.nativeText).toBe('saved');
    expect(h.guard.enabled).toBe(false);
    pressBack(second.renderer.root);
    await waitFor(() => h.back.mock.calls.length > 0);
    expect(h.mutations.setCommands.mutateAsync).toHaveBeenCalledTimes(1);
    second.unmount();
  });

  it('does not let an already-observed stale refetch roll back the saved baseline', async () => {
    h.query.data = testCommands(['old']);
    h.query.isPending = false;
    h.mutations.setCommands.mutateAsync.mockResolvedValue({ success: true });
    const { renderer, queryClient, unmount } = await mountScreen();
    changeRowText(renderer.root, 0, 'saved');
    commitRow(renderer.root, 0);
    await waitFor(() => h.mutations.setCommands.mutateAsync.mock.calls.length === 1);
    await waitFor(() => !h.guard.enabled);

    // A fresh array with the pre-save contents is the snapshot already observed.
    h.query.data = testCommands(['old']);
    act(() => {
      rerenderScreen(renderer, queryClient);
    });
    expect(findFields(renderer.root)[0]?.props.nativeText).toBe('saved');
    expect(h.guard.enabled).toBe(false);
    pressBack(renderer.root);
    await waitFor(() => h.back.mock.calls.length > 0);
    expect(h.mutations.setCommands.mutateAsync).toHaveBeenCalledTimes(1);
    unmount();
  });

  it('advances a dirty draft baseline to cached server truth on mount', async () => {
    h.query.data = testCommands(['old']);
    h.query.isPending = false;
    const first = await mountScreen();
    changeRowText(first.renderer.root, 0, 'draft');
    first.unmount();

    h.query.data = testCommands(['remote']);
    const second = await mountScreen();
    expect(findFields(second.renderer.root)[0]?.props.nativeText).toBe('draft');
    changeRowText(second.renderer.root, 0, 'remote');
    expect(h.guard.enabled).toBe(false);
    pressBack(second.renderer.root);
    await waitFor(() => h.back.mock.calls.length > 0);
    expect(h.mutations.setCommands.mutateAsync).not.toHaveBeenCalled();
    second.unmount();
  });

  it('restores the previous baseline when a save fails after unmount', async () => {
    h.query.data = testCommands(['old']);
    h.query.isPending = false;
    const pending = Promise.withResolvers<{ success: boolean }>();
    h.mutations.setCommands.mutateAsync.mockReturnValueOnce(pending.promise);
    const first = await mountScreen();
    changeRowText(first.renderer.root, 0, 'draft');
    commitRow(first.renderer.root, 0);
    await waitFor(() => h.mutations.setCommands.mutateAsync.mock.calls.length === 1);
    first.unmount();

    const error = new Error('placeholder');
    error.message = '';
    await act(async () => {
      pending.reject(error);
      await pending.promise.catch(() => undefined);
    });
    await new Promise(resolve => {
      setTimeout(resolve, 0);
    });

    h.mutations.setCommands.mutateAsync.mockResolvedValueOnce({ success: true });
    const second = await mountScreen();
    expect(findFields(second.renderer.root)[0]?.props.nativeText).toBe('draft');
    expect(h.guard.enabled).toBe(true);
    pressBack(second.renderer.root);
    await waitFor(() => h.mutations.setCommands.mutateAsync.mock.calls.length === 2);
    expect(h.mutations.setCommands.mutateAsync).toHaveBeenLastCalledWith({
      profileId: 'profile-1',
      commands: ['draft'],
    });
    second.unmount();
  });

  it('keeps the screen and retries on the next system back when the save fails', async () => {
    h.query.data = testCommands(['a']);
    h.query.isPending = false;
    const error = new Error('placeholder');
    error.message = '';
    h.mutations.setCommands.mutateAsync
      .mockRejectedValueOnce(error)
      .mockResolvedValueOnce({ success: true });
    const { renderer, unmount } = await mountScreen();

    changeRowText(renderer.root, 0, 'unsaved');
    act(() => {
      h.guard.callback?.({
        repeat: () => {
          h.back();
        },
      });
    });
    await waitFor(() => h.error.mock.calls.length > 0);
    expect(h.back).not.toHaveBeenCalled();
    expect(findFields(renderer.root)[0]?.props.nativeText).toBe('unsaved');

    act(() => {
      h.guard.callback?.({
        repeat: () => {
          h.back();
        },
      });
    });
    await waitFor(() => h.back.mock.calls.length > 0);
    expect(h.mutations.setCommands.mutateAsync).toHaveBeenCalledTimes(2);
    expect(h.mutations.setCommands.mutateAsync).toHaveBeenLastCalledWith({
      profileId: 'profile-1',
      commands: ['unsaved'],
    });
    unmount();
  });

  it('accepts a genuine remote revert when a newer server snapshot arrives', async () => {
    h.query.data = testCommands(['old']);
    h.query.isPending = false;
    h.mutations.setCommands.mutateAsync.mockResolvedValue({ success: true });
    const { renderer, queryClient, unmount } = await mountScreen();
    changeRowText(renderer.root, 0, 'saved');
    commitRow(renderer.root, 0);
    await waitFor(() => h.mutations.setCommands.mutateAsync.mock.calls.length === 1);
    await waitFor(() => !h.guard.enabled);

    // A new refetch returns the original list with a newer update timestamp.
    h.query.data = testCommands(['old']);
    h.query.dataUpdatedAt = 1;
    act(() => {
      rerenderScreen(renderer, queryClient);
    });
    expect(findFields(renderer.root)[0]?.props.nativeText).toBe('old');
    expect(h.guard.enabled).toBe(false);
    pressBack(renderer.root);
    await waitFor(() => h.back.mock.calls.length > 0);
    expect(h.mutations.setCommands.mutateAsync).toHaveBeenCalledTimes(1);
    unmount();
  });

  it('evicts the stored draft once a fresh server snapshot confirms the saved list', async () => {
    const scope = 'profiles:commands:personal:profile-1';
    h.query.data = testCommands(['old']);
    h.query.isPending = false;
    h.mutations.setCommands.mutateAsync.mockResolvedValue({ success: true });
    const { renderer, queryClient, unmount } = await mountScreen();
    changeRowText(renderer.root, 0, 'saved');
    commitRow(renderer.root, 0);
    await waitFor(() => h.mutations.setCommands.mutateAsync.mock.calls.length === 1);
    await waitFor(() => !h.guard.enabled);
    expect(readFormDraft<unknown>(scope, 'record', undefined)).toBeDefined();

    h.query.data = testCommands(['saved']);
    h.query.dataUpdatedAt = 1;
    act(() => {
      rerenderScreen(renderer, queryClient);
    });
    expect(findFields(renderer.root)[0]?.props.nativeText).toBe('saved');
    expect(readFormDraft<unknown>(scope, 'record', undefined)).toBeUndefined();
    unmount();
  });

  it('does not retain a draft record for an untouched server list', async () => {
    h.query.data = testCommands(['keep']);
    h.query.isPending = false;
    const { unmount } = await mountScreen();
    expect(
      readFormDraft<unknown>('profiles:commands:personal:profile-1', 'record', undefined)
    ).toBeUndefined();
    unmount();
  });

  it('keeps the removal guard on after a remount while a save is still in flight', async () => {
    h.query.data = testCommands(['a']);
    h.query.isPending = false;
    const pending = Promise.withResolvers<{ success: boolean }>();
    h.mutations.setCommands.mutateAsync.mockReturnValueOnce(pending.promise);
    const first = await mountScreen();
    changeRowText(first.renderer.root, 0, 'edited');
    commitRow(first.renderer.root, 0);
    await waitFor(() => h.mutations.setCommands.mutateAsync.mock.calls.length === 1);
    first.unmount();

    const second = await mountScreen();
    expect(h.guard.enabled).toBe(true);
    pressBack(second.renderer.root);
    await waitFor(() => h.mutations.setCommands.mutateAsync.mock.calls.length === 1);
    expect(h.back).not.toHaveBeenCalled();

    await act(async () => {
      pending.resolve({ success: true });
      await pending.promise;
    });
    await waitFor(() => h.back.mock.calls.length > 0);
    expect(h.mutations.setCommands.mutateAsync).toHaveBeenCalledTimes(1);
    second.unmount();
  });

  it('settles a successful save that lands during an aborted auth transition', async () => {
    const scope = 'profiles:commands:personal:profile-1';
    h.query.data = testCommands(['a']);
    h.query.isPending = false;
    const pending = Promise.withResolvers<{ success: boolean }>();
    h.mutations.setCommands.mutateAsync.mockReturnValueOnce(pending.promise);
    const { renderer, unmount } = await mountScreen();

    changeRowText(renderer.root, 0, 'edited');
    commitRow(renderer.root, 0);
    await waitFor(() => h.mutations.setCommands.mutateAsync.mock.calls.length === 1);

    // The fence is raised and then rolled back without bumping the epoch, so
    // the draft still belongs to the active account.
    setSignOutActive(true);
    await act(async () => {
      pending.resolve({ success: true });
      await pending.promise;
    });
    setSignOutActive(false);

    const record = readFormDraft<{ pendingSaves: number; baseline: readonly string[] }>(
      scope,
      'record',
      { pendingSaves: -1, baseline: [] }
    );
    expect(record.pendingSaves).toBe(0);
    expect(record.baseline).toEqual(['edited']);
    await waitFor(() => !h.guard.enabled);
    pressBack(renderer.root);
    await waitFor(() => h.back.mock.calls.length > 0);
    expect(h.mutations.setCommands.mutateAsync).toHaveBeenCalledTimes(1);
    unmount();
  });

  it('settles a failed save that lands during an aborted auth transition', async () => {
    const scope = 'profiles:commands:personal:profile-1';
    h.query.data = testCommands(['a']);
    h.query.isPending = false;
    const first = Promise.withResolvers<{ success: boolean }>();
    const second = Promise.withResolvers<{ success: boolean }>();
    h.mutations.setCommands.mutateAsync
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);
    const { renderer, unmount } = await mountScreen();

    changeRowText(renderer.root, 0, 'unsaved');
    commitRow(renderer.root, 0);
    await waitFor(() => h.mutations.setCommands.mutateAsync.mock.calls.length === 1);

    setSignOutActive(true);
    const error = new Error('placeholder');
    error.message = '';
    await act(async () => {
      first.reject(error);
      await first.promise.catch(() => undefined);
    });
    setSignOutActive(false);

    expect(
      readFormDraft<{ pendingSaves: number }>(scope, 'record', { pendingSaves: -1 }).pendingSaves
    ).toBe(0);

    // The released pending slot lets a later retry settle so the screen leaves.
    pressBack(renderer.root);
    await waitFor(() => h.mutations.setCommands.mutateAsync.mock.calls.length === 2);
    await act(async () => {
      second.resolve({ success: true });
      await second.promise;
    });
    await waitFor(() => h.back.mock.calls.length > 0);
    expect(h.guard.enabled).toBe(false);
    unmount();
  });

  it('does not recreate or toast a draft when a failed save settles after the account changes', async () => {
    const scope = 'profiles:commands:personal:profile-1';
    h.query.data = testCommands(['a']);
    h.query.isPending = false;
    const pending = Promise.withResolvers<{ success: boolean }>();
    h.mutations.setCommands.mutateAsync.mockReturnValueOnce(pending.promise);
    const { renderer, unmount } = await mountScreen();
    changeRowText(renderer.root, 0, 'edited');
    commitRow(renderer.root, 0);
    await waitFor(() => h.mutations.setCommands.mutateAsync.mock.calls.length === 1);
    expect(readFormDraft<unknown>(scope, 'record', undefined)).toBeDefined();
    unmount();

    clearFormDrafts();
    bumpAuthEpoch();
    const error = new Error('placeholder');
    error.message = '';
    await act(async () => {
      pending.reject(error);
      await pending.promise.catch(() => undefined);
    });
    await new Promise(resolve => {
      setTimeout(resolve, 0);
    });

    expect(readFormDraft<unknown>(scope, 'record', undefined)).toBeUndefined();
    expect(h.error).not.toHaveBeenCalled();
    expect(h.announceForAccessibility).not.toHaveBeenCalled();
  });

  it('keeps newer server truth as the baseline when an in-flight save fails after remount', async () => {
    h.query.data = testCommands(['old']);
    h.query.isPending = false;
    const pending = Promise.withResolvers<{ success: boolean }>();
    h.mutations.setCommands.mutateAsync.mockReturnValueOnce(pending.promise);
    const first = await mountScreen();
    changeRowText(first.renderer.root, 0, 'draft');
    commitRow(first.renderer.root, 0);
    await waitFor(() => h.mutations.setCommands.mutateAsync.mock.calls.length === 1);
    first.unmount();

    // Newer server truth arrives while the save is still pending.
    h.query.data = testCommands(['remote']);
    h.query.dataUpdatedAt = 1;
    const second = await mountScreen();
    expect(findFields(second.renderer.root)[0]?.props.nativeText).toBe('draft');

    const error = new Error('placeholder');
    error.message = '';
    await act(async () => {
      pending.reject(error);
      await pending.promise.catch(() => undefined);
    });
    await waitFor(() => h.error.mock.calls.length > 0);
    expect(findFields(second.renderer.root)[0]?.props.nativeText).toBe('draft');

    // Returning to the newer server truth is clean, so no older baseline was restored.
    changeRowText(second.renderer.root, 0, 'remote');
    commitRow(second.renderer.root, 0);
    expect(h.mutations.setCommands.mutateAsync).toHaveBeenCalledTimes(1);
    second.unmount();
  });

  it('queues a revert matching the old baseline while an earlier save is in flight', async () => {
    h.query.data = testCommands(['a']);
    h.query.isPending = false;
    const first = Promise.withResolvers<{ success: boolean }>();
    const second = Promise.withResolvers<{ success: boolean }>();
    h.mutations.setCommands.mutateAsync
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);
    const { renderer, unmount } = await mountScreen();

    changeRowText(renderer.root, 0, 'b');
    commitRow(renderer.root, 0);
    await waitFor(() => h.mutations.setCommands.mutateAsync.mock.calls.length === 1);
    changeRowText(renderer.root, 0, 'a');
    commitRow(renderer.root, 0);

    await act(async () => {
      first.resolve({ success: true });
      await first.promise;
    });
    await waitFor(() => h.mutations.setCommands.mutateAsync.mock.calls.length === 2);
    expect(h.mutations.setCommands.mutateAsync).toHaveBeenLastCalledWith({
      profileId: 'profile-1',
      commands: ['a'],
    });

    await act(async () => {
      second.resolve({ success: true });
      await second.promise;
    });
    await waitFor(() => !h.guard.enabled);
    unmount();
  });

  it('does not let a refetch landed during a save overwrite the saved list', async () => {
    h.query.data = testCommands(['old']);
    h.query.isPending = false;
    const pending = Promise.withResolvers<{ success: boolean }>();
    h.mutations.setCommands.mutateAsync.mockReturnValueOnce(pending.promise);
    const scope = 'profiles:commands:personal:profile-1';
    const { renderer, queryClient, unmount } = await mountScreen();
    changeRowText(renderer.root, 0, 'saved');
    commitRow(renderer.root, 0);
    await waitFor(() => h.mutations.setCommands.mutateAsync.mock.calls.length === 1);

    // A background refetch returns the pre-save list with a newer timestamp
    // before the write settles; it must not replace the saved draft afterwards.
    h.query.data = testCommands(['old']);
    h.query.dataUpdatedAt = 1;
    act(() => {
      rerenderScreen(renderer, queryClient);
    });
    expect(findFields(renderer.root)[0]?.props.nativeText).toBe('saved');

    await act(async () => {
      pending.resolve({ success: true });
      await pending.promise;
    });
    await waitFor(() => !h.guard.enabled);
    expect(findFields(renderer.root)[0]?.props.nativeText).toBe('saved');
    expect(readFormDraft<unknown>(scope, 'record', undefined)).toBeDefined();

    // A genuine revert with a still newer snapshot is accepted.
    h.query.data = testCommands(['old']);
    h.query.dataUpdatedAt = 2;
    act(() => {
      rerenderScreen(renderer, queryClient);
    });
    expect(findFields(renderer.root)[0]?.props.nativeText).toBe('old');
    unmount();
  });

  it('does not rewrite a draft cleared while the screen stays mounted', async () => {
    h.query.data = testCommands(['server']);
    h.query.isPending = false;
    const scope = 'profiles:commands:personal:profile-1';
    const { renderer, queryClient, unmount } = await mountScreen();
    changeRowText(renderer.root, 0, 'draft');
    expect(readFormDraft<unknown>(scope, 'record', undefined)).toBeDefined();

    clearFormDrafts();
    h.query.data = testCommands(['server']);
    h.query.dataUpdatedAt = 2;
    act(() => {
      rerenderScreen(renderer, queryClient);
    });
    expect(readFormDraft<unknown>(scope, 'record', undefined)).toBeUndefined();
    expect(findFields(renderer.root)[0]?.props.nativeText).toBe('server');
    unmount();
  });
});
