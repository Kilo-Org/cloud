import {
  h,
  resetProfileOverview,
  rowCounts,
} from '@/components/profiles/profile-overview-screen.harness.test-helpers';
import {
  changeText,
  findAll,
  findField,
  findOne,
  findRow,
  mountScreen,
  pressDelete,
  pressSave,
  queryErrorProps,
  rerenderScreen,
  rowSubtitles,
  testProfile,
} from '@/components/profiles/profile-overview-screen.test-helpers';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { i18n } from '@/i18n';
import { act } from '@/test/renderer';
import { backAcceptedBy, noteAcceptedBack, resetLeaveSettle } from '@/lib/navigation/leave-settle';
import { waitFor } from '@/test/render-with-providers';
import { RequestDeadlineError } from '@kilocode/event-service';
import { QueryClient } from '@tanstack/react-query';

describe('profile-overview-screen.guard', () => {
  function discardRequest() {
    const request = h.confirm.mock.calls.at(-1)?.[0] as
      | { onConfirm?: () => void; onCancel?: () => void }
      | undefined;
    if (!request) {
      throw new Error('the discard confirmation was not raised');
    }
    return request;
  }

  /** Hand the guard the removal the navigator produces for a Back press. */
  function pressBack(handler = h.guard.handler) {
    if (!handler) {
      throw new Error('the metadata guard did not register a removal handler');
    }
    act(() => {
      handler({
        data: { action: { type: 'GO_BACK' } },
        repeat: () => {
          h.repeatSawEnabled.push(h.guard.enabled);
          h.repeat();
        },
      });
    });
  }

  describe('ProfileOverviewScreen unsaved metadata guard', () => {
    beforeEach(() => {
      resetProfileOverview();
      resetLeaveSettle();
      h.query.data = testProfile();
      h.query.isPending = false;
    });

    it('leaves an untouched form without asking', async () => {
      await mountScreen();

      expect(h.guard.enabled).toBe(false);
    });

    it('asks before leaving a description edit, and Keep editing keeps the text', async () => {
      const { renderer } = await mountScreen();

      changeText(renderer.root, 'Profile description', 'Unsaved description');
      expect(h.guard.enabled).toBe(true);

      pressBack();

      expect(h.confirm).toHaveBeenCalledTimes(1);
      expect(h.confirm.mock.calls[0]?.[0]).toMatchObject({
        title: 'Discard changes?',
        message: 'Your changes will be lost.',
        confirmLabel: 'Discard',
        cancelLabel: 'Keep editing',
      });

      act(() => {
        discardRequest().onCancel?.();
      });

      expect(h.repeat).not.toHaveBeenCalled();
      expect(h.guard.enabled).toBe(true);
      expect(findField(renderer.root, 'Profile description').props.defaultValue).toBe(
        'Unsaved description'
      );
    });

    it('Keep editing frees the Back it was asked about', async () => {
      const { renderer } = await mountScreen();

      changeText(renderer.root, 'Profile description', 'Unsaved description');
      // The Back that opened the prompt is recorded before this guard answers.
      noteAcceptedBack('profile-overview-route');
      pressBack();

      act(() => {
        discardRequest().onCancel?.();
      });

      // Nothing is leaving, so a save that resolves now must still pop.
      expect(backAcceptedBy('profile-overview-route')).toBe(false);
    });

    it('Discard replays the leave and disarms the guard', async () => {
      const { renderer } = await mountScreen();

      changeText(renderer.root, 'Profile name', 'Renamed');
      pressBack();
      expect(h.repeat).not.toHaveBeenCalled();

      await act(async () => {
        discardRequest().onConfirm?.();
        await Promise.resolve();
      });

      expect(h.repeat).toHaveBeenCalledTimes(1);
      // The replayed action dispatched only after the render that dropped the
      // prevention, so the listener could not intercept it a second time.
      expect(h.repeatSawEnabled).toEqual([false]);
      expect(h.guard.enabled).toBe(false);
    });

    it('disarms the guard once a save succeeds', async () => {
      h.mutations.update.mutateAsync.mockResolvedValue({ success: true });
      const { renderer } = await mountScreen();

      changeText(renderer.root, 'Profile description', 'Saved description');
      expect(h.guard.enabled).toBe(true);

      await pressSave(renderer.root);
      await waitFor(() => h.success.mock.calls.length > 0);

      expect(h.guard.enabled).toBe(false);
    });

    // A save already in flight owns the route: Back is dropped without a prompt,
    // because Discard would pop a screen whose write still lands. This case fails
    // on the code before the fix, where the pending update was invisible to the
    // guard and the Back press raised the discard confirmation.
    it('drops Back while a save is in flight, and asks again after it settles', async () => {
      const { renderer, queryClient } = await mountScreen();

      changeText(renderer.root, 'Profile description', 'Saving description');
      h.mutations.update.isPending = true;
      await act(async () => {
        rerenderScreen(renderer, queryClient);
        await Promise.resolve();
      });
      expect(h.guard.enabled).toBe(true);

      pressBack();

      expect(h.confirm).not.toHaveBeenCalled();
      expect(h.repeat).not.toHaveBeenCalled();
      expect(h.guard.enabled).toBe(true);

      h.mutations.update.isPending = false;
      await act(async () => {
        rerenderScreen(renderer, queryClient);
        await Promise.resolve();
      });
      pressBack();

      expect(h.confirm).toHaveBeenCalledOnce();
      expect(h.repeat).not.toHaveBeenCalled();
    });

    // The delete dialog used to offer `common.delete` as its label, so the one
    // action that removes the whole profile read like any other delete.
    it('asks for the profile delete with a label that names this profile', async () => {
      h.mutations.deleteProfile.mutateAsync.mockResolvedValue({ success: true });
      const { renderer } = await mountScreen();

      await pressDelete(renderer.root, h.confirm);

      const request = h.confirm.mock.calls[0]?.[0] as
        | { title: string; message: string; confirmLabel: string }
        | undefined;
      expect(request).toMatchObject({
        title: i18n.t('profiles.deleteTitle'),
        message: i18n.t('profiles.deleteMessage'),
        confirmLabel: i18n.t('profiles.deleteConfirm'),
      });
      expect(request?.confirmLabel).not.toBe(i18n.t('common.delete'));

      await waitFor(() => h.back.mock.calls.length > 0);
    });

    it('does not ask about the edits of a profile that was just deleted', async () => {
      h.mutations.deleteProfile.mutateAsync.mockResolvedValue({ success: true });
      const { renderer } = await mountScreen();

      changeText(renderer.root, 'Profile description', 'Unsaved description');
      expect(h.guard.enabled).toBe(true);
      // The pop the delete dispatches reaches the listener that was armed for
      // the render before the flag cleared, so keep that handler.
      const armed = h.guard.handler;

      await pressDelete(renderer.root, h.confirm);

      await waitFor(() => h.back.mock.calls.length > 0);
      expect(h.guard.enabled).toBe(false);

      // The removal the pop triggers leaves instead of asking about a profile
      // the server no longer has.
      h.confirm.mockClear();
      pressBack(armed);
      expect(h.confirm).not.toHaveBeenCalled();
      expect(h.repeatSawEnabled).toEqual([false]);
    });
  });
});

describe('profile-overview-screen.identity', () => {
  beforeEach(() => {
    resetProfileOverview();
  });

  describe('ProfileOverviewScreen identity', () => {
    it('renders the overview in TabScreenScrollView, including the delete action', async () => {
      h.query.data = testProfile();
      h.query.isPending = false;

      const { renderer } = await mountScreen();

      // The name takes the title slot the loading bar held: one heading, no
      // placeholder left behind it.
      expect(findOne(renderer.root, 'ScreenHeader').props.titleContent).toBeUndefined();

      // The shared scroll view reserves the tab bar (and, while the keyboard is
      // up, the IME) below its viewport, so the destructive action at the end of
      // the content stays reachable above both. A bare ScrollView parked it
      // behind the bar.
      const scroll = findOne(renderer.root, 'TabScreenScrollView');
      // The metadata form's multiline Description (and any field reached by
      // scrolling) must come out from behind the keyboard; the native iOS content
      // inset is what reveals the focused field, and TabScreenScrollView then
      // leaves the IME to it instead of reserving the frame margin twice.
      expect(scroll.props.automaticallyAdjustKeyboardInsets).toBe(true);
      expect(findAll(renderer.root, 'ScrollView')).toHaveLength(0);

      const buttons = findAll(renderer.root, 'Button');
      expect(buttons).toHaveLength(2);
      expect(findAll(scroll, 'Button')).toHaveLength(buttons.length);
    });

    it('empty: an empty profile still renders all seven rows, with no count beside them', async () => {
      h.query.data = testProfile();
      h.query.isPending = false;

      const { renderer } = await mountScreen();

      expect(rowCounts(renderer.root)).toEqual(Array.from({ length: 7 }, () => null));
      expect(findRow(renderer.root, 'Import config')).toBeDefined();
    });

    it('happy: the default toggle calls setAsDefault and clearDefault', async () => {
      h.query.data = testProfile({ isDefault: false });
      h.query.isPending = false;

      const { renderer } = await mountScreen();

      const defaultRow = findOne(renderer.root, 'PreferenceRow');

      act(() => {
        (defaultRow.props as { onValueChange: (next: boolean) => void }).onValueChange(true);
      });
      expect(h.mutations.setAsDefault.mutate).toHaveBeenCalledWith({ profileId: 'profile-1' });

      act(() => {
        (defaultRow.props as { onValueChange: (next: boolean) => void }).onValueChange(false);
      });
      expect(h.mutations.clearDefault.mutate).toHaveBeenCalledWith({ profileId: 'profile-1' });
    });

    it('happy: confirming delete toasts and navigates back', async () => {
      h.query.data = testProfile();
      h.query.isPending = false;
      h.mutations.deleteProfile.mutateAsync.mockResolvedValue({ success: true });

      const { renderer } = await mountScreen();

      await pressDelete(renderer.root, h.confirm);

      await waitFor(() => h.mutations.deleteProfile.mutateAsync.mock.calls.length > 0);
      expect(h.mutations.deleteProfile.mutateAsync.mock.calls[0]?.[0]).toEqual({
        profileId: 'profile-1',
      });
      await waitFor(() => h.back.mock.calls.length > 0);
      expect(h.back).toHaveBeenCalledTimes(1);
    });

    it('non-retryable: a PRECONDITION_FAILED delete shows deleteBlocked and stays', async () => {
      h.query.data = testProfile();
      h.query.isPending = false;
      h.mutations.deleteProfile.mutateAsync.mockRejectedValue({
        data: { code: 'PRECONDITION_FAILED' },
      });

      const { renderer } = await mountScreen();

      await pressDelete(renderer.root, h.confirm);

      await waitFor(() => h.error.mock.calls.length > 0);
      expect(h.error).toHaveBeenCalledWith(
        'This profile is used by a webhook trigger. Remove it from those triggers first.'
      );
      expect(h.back).not.toHaveBeenCalled();
      expect(findField(renderer.root, 'Profile name')).toBeTruthy();
    });

    it('retryable: a generic delete failure with no usable message adds deleteFailed', async () => {
      h.query.data = testProfile();
      h.query.isPending = false;
      const error = Object.assign(new Error('Unavailable'), { message: '' });
      h.mutations.deleteProfile.mutateAsync.mockRejectedValue(error);

      const { renderer } = await mountScreen();

      await pressDelete(renderer.root, h.confirm);

      await waitFor(() => h.error.mock.calls.length > 0);
      expect(h.error).toHaveBeenCalledWith("Couldn't delete profile");
      expect(h.back).not.toHaveBeenCalled();
    });
  });
});

describe('profile-overview-screen.offline', () => {
  describe('ProfileOverviewScreen offline refetch', () => {
    beforeEach(() => {
      resetProfileOverview();
    });

    it('offline refetch failure keeps the cached profile mounted and names connectivity', async () => {
      h.query.data = testProfile();
      h.query.isPending = false;
      h.query.isError = true;
      h.connectivity = 'offline';

      const { renderer, unmount } = await mountScreen();

      expect(findOne(renderer.root, 'QueryError').props.variant).toBe('offline');
      // The cached profile stays usable under the banner.
      expect(findField(renderer.root, 'Profile name')).toBeTruthy();
      expect(findAll(renderer.root, 'ConfigureRow').length).toBeGreaterThan(0);
      expect(findOne(renderer.root, 'QueryError').props.placement).toBe('top');

      unmount();
    });

    it('online refetch failure with cached profile keeps the server variant', async () => {
      h.query.data = testProfile();
      h.query.isPending = false;
      h.query.isError = true;
      h.connectivity = 'online';

      const { renderer, unmount } = await mountScreen();

      expect(findOne(renderer.root, 'QueryError').props.variant).toBe('server');
      expect(findField(renderer.root, 'Profile name')).toBeTruthy();

      unmount();
    });

    it('unknown connectivity refetch failure keeps the server variant', async () => {
      h.query.data = testProfile();
      h.query.isPending = false;
      h.query.isError = true;
      h.connectivity = 'unknown';

      const { renderer, unmount } = await mountScreen();

      expect(findOne(renderer.root, 'QueryError').props.variant).toBe('server');

      unmount();
    });

    it('error with no cached data renders only the error, no form', async () => {
      h.query.data = undefined;
      h.query.isPending = false;
      h.query.isError = true;
      h.connectivity = 'offline';

      const { renderer, unmount } = await mountScreen();

      expect(findOne(renderer.root, 'QueryError').props.variant).toBe('offline');
      expect(findAll(renderer.root, 'FormField')).toHaveLength(0);
      // Nothing sits under the error, so it owns the surface: it centres and no
      // tab scroller wraps it.
      expect(findOne(renderer.root, 'QueryError').props.placement).toBe('center');
      expect(findAll(renderer.root, 'TabScreenScrollView')).toHaveLength(0);

      unmount();
    });

    it('success render passes no QueryError', async () => {
      h.query.data = testProfile();
      h.query.isPending = false;

      const { renderer, unmount } = await mountScreen();

      expect(findAll(renderer.root, 'QueryError')).toHaveLength(0);

      unmount();
    });
  });
});

describe('profile-overview-screen.readonly', () => {
  describe('ProfileOverviewScreen without the manage role', () => {
    beforeEach(() => {
      resetProfileOverview();
      h.permission = 'read-only';
    });

    it('renders a read-only overview for an organization profile', async () => {
      h.query.data = testProfile();
      h.query.isPending = false;

      const { renderer, unmount } = await mountScreen('org-1');

      // The statement that names who may change an organization profile sits in
      // the slot the manager's delete action would occupy, above the inert form.
      expect(findAll(renderer.root, 'Text').map(node => node.props.children)).toContain(
        'Only organization owners and admins can change organization profiles.'
      );

      // No destructive delete action for a non-manager.
      expect(findAll(renderer.root, 'Button')).toHaveLength(1);

      // The metadata save button stays in the tree but disabled.
      expect(findAll(renderer.root, 'Button')[0]?.props.disabled).toBe(true);

      // The default toggle is disabled.
      expect(findAll(renderer.root, 'PreferenceRow')[0]?.props.disabled).toBe(true);
      expect(findAll(renderer.root, 'ProfileRepoPinsSection')[0]?.props.canManage).toBe(false);

      unmount();
    });

    it('never guards the metadata of a read-only viewer', async () => {
      h.query.data = testProfile();
      h.query.isPending = false;

      const { renderer, unmount } = await mountScreen('org-1');

      changeText(renderer.root, 'Profile description', 'Typed into a disabled field');

      expect(h.guard.enabled).toBe(false);

      unmount();
    });

    it('claims neither of the two roles while the role is unresolved', async () => {
      h.query.data = testProfile();
      h.query.isPending = false;
      h.permission = 'resolving';

      const { renderer, unmount } = await mountScreen('org-1');

      // The membership list has not answered, so the screen says neither that
      // the reader may change the profile nor that someone else must.
      expect(findAll(renderer.root, 'Text').map(node => node.props.children)).not.toContain(
        'Only organization owners and admins can change organization profiles.'
      );
      // The metadata form's own Save button is the only one left: no Import and
      // no Delete, the same as a member.
      expect(findAll(renderer.root, 'Button')).toHaveLength(1);

      unmount();
    });
  });
});

describe('profile-overview-screen.sections', () => {
  beforeEach(() => {
    resetProfileOverview();
  });

  describe('ProfileOverviewScreen sections', () => {
    it('loading: renders skeleton rows and no content rows', async () => {
      const { renderer } = await mountScreen();

      expect(findAll(renderer.root, 'Skeleton').length).toBeGreaterThan(0);
      expect(findAll(renderer.root, 'ConfigureRow')).toHaveLength(0);
      // The header holds a title-shaped bar while the read is out, so the heading
      // does not swap its text when the name arrives.
      expect(findOne(renderer.root, 'ScreenHeader').props.titleContent).toMatchObject({
        type: 'Skeleton',
      });
    });

    it('error: renders QueryError and Retry refetches', async () => {
      Object.assign(h.query, { isError: true, isPending: false });

      const { renderer } = await mountScreen();

      const queryError = findOne(renderer.root, 'QueryError');
      expect(queryError.props.title).toBe("Couldn't load profiles");
      act(queryError.props.onRetry as () => void);
      expect(h.query.refetch).toHaveBeenCalledTimes(1);
    });

    it('happy: seeds the fields, lists the sections, and saves the metadata', async () => {
      h.query.data = testProfile({
        varCount: 1,
        commandCount: 2,
        skillCount: 1,
      });
      h.query.isPending = false;
      h.mutations.update.mutateAsync.mockResolvedValue({ success: true });

      const { renderer } = await mountScreen();

      expect(findField(renderer.root, 'Profile name').props.defaultValue).toBe('Backend debugging');
      expect(findField(renderer.root, 'Profile description').props.defaultValue).toBe(
        'Old description'
      );
      // The seven sections in the web editor's order, then the Import config row.
      // A count is a trailing value, and a section with nothing in it shows no
      // number at all.
      expect(rowCounts(renderer.root)).toEqual(['1', '2', null, null, '1', null, null]);
      const subtitles = rowSubtitles(renderer.root);
      expect(subtitles.slice(0, 7)).toEqual(Array.from({ length: 7 }, () => undefined));
      expect(subtitles[7]).toBe('Paste a config and review its changes');

      act(() => {
        (findRow(renderer.root, 'Skills').props as { onPress: () => void }).onPress();
      });
      expect(h.push).toHaveBeenCalledWith('/profiles/profile-1/skills');

      changeText(renderer.root, 'Profile name', '  Renamed  ');
      await pressSave(renderer.root);

      await waitFor(() => h.mutations.update.mutateAsync.mock.calls.length > 0);
      expect(h.mutations.update.mutateAsync.mock.calls[0]?.[0]).toEqual({
        profileId: 'profile-1',
        name: 'Renamed',
        description: 'Old description',
      });
      await waitFor(() => h.success.mock.calls.length > 0);
      expect(h.success).toHaveBeenCalledWith('Updated');
    });

    it('retains edited metadata after a failed save and clears the error after an explicit retry', async () => {
      h.query.data = testProfile();
      h.query.isPending = false;
      const error = Object.assign(new Error('Unavailable'), { message: '' });
      h.mutations.update.mutateAsync
        .mockRejectedValueOnce(error)
        .mockResolvedValueOnce({ success: true });

      const { renderer, queryClient } = await mountScreen();

      changeText(renderer.root, 'Profile name', 'Renamed');
      changeText(renderer.root, 'Profile description', 'Retained description');
      await pressSave(renderer.root);
      await waitFor(() => findAll(renderer.root, 'AccessibleStatus').length === 1);
      expect(h.error).toHaveBeenCalledTimes(1);

      // An unrelated profile refetch must not replace the failed draft.
      h.query.data = testProfile({ varCount: 1 });
      rerenderScreen(renderer, queryClient);
      expect(findField(renderer.root, 'Profile name').props.defaultValue).toBe('Renamed');
      expect(findField(renderer.root, 'Profile description').props.defaultValue).toBe(
        'Retained description'
      );
      await pressSave(renderer.root);
      await waitFor(() => h.success.mock.calls.length === 1);

      expect(h.mutations.update.mutateAsync.mock.calls.map(([input]) => input)).toEqual([
        { profileId: 'profile-1', name: 'Renamed', description: 'Retained description' },
        { profileId: 'profile-1', name: 'Renamed', description: 'Retained description' },
      ]);
      expect(findAll(renderer.root, 'AccessibleStatus')).toHaveLength(0);
    });

    it('keeps unsaved metadata edits when a refetch changes only updatedAt', async () => {
      h.query.data = testProfile();
      h.query.isPending = false;

      const { renderer, queryClient } = await mountScreen();

      changeText(renderer.root, 'Profile name', 'Renamed');

      // Toggling the default invalidates the detail query; the refetched profile
      // carries a new updatedAt but the same name and description.
      h.query.data = testProfile({ isDefault: true, updatedAt: '2026-02-02T00:00:00.000Z' });
      await act(async () => {
        rerenderScreen(renderer, queryClient);
        await Promise.resolve();
      });

      await pressSave(renderer.root);

      await waitFor(() => h.mutations.update.mutateAsync.mock.calls.length > 0);
      expect(h.mutations.update.mutateAsync.mock.calls[0]?.[0]).toEqual({
        profileId: 'profile-1',
        name: 'Renamed',
        description: 'Old description',
      });
    });

    it('keeps unsaved metadata edits when a refetch differs only in whitespace', async () => {
      h.query.data = testProfile();
      h.query.isPending = false;

      const { renderer, queryClient } = await mountScreen();

      changeText(renderer.root, 'Profile name', 'Renamed');

      h.query.data = testProfile({
        name: '  Backend debugging  ',
        description: ' Old description ',
      });
      await act(async () => {
        rerenderScreen(renderer, queryClient);
        await Promise.resolve();
      });

      await pressSave(renderer.root);

      await waitFor(() => h.mutations.update.mutateAsync.mock.calls.length > 0);
      expect(h.mutations.update.mutateAsync.mock.calls[0]?.[0]).toEqual({
        profileId: 'profile-1',
        name: 'Renamed',
        description: 'Old description',
      });
    });

    it('resets the metadata form when the reused route switches to a profile with identical metadata', async () => {
      h.query.data = testProfile();
      h.query.isPending = false;

      const { renderer, queryClient } = await mountScreen();

      changeText(renderer.root, 'Profile name', 'Unsaved edit');

      h.query.data = testProfile({ id: 'profile-2' });
      await act(async () => {
        rerenderScreen(renderer, queryClient, { profileId: 'profile-2' });
        await Promise.resolve();
      });

      expect(findField(renderer.root, 'Profile name').props.defaultValue).toBe('Backend debugging');
      expect(findField(renderer.root, 'Profile description').props.defaultValue).toBe(
        'Old description'
      );
    });
  });
});

describe('profile-overview-screen.terminal', () => {
  describe('ProfileOverviewScreen terminal error states', () => {
    beforeEach(() => {
      resetProfileOverview();
    });

    it('stale row: NOT_FOUND names the missing profile, offers no Retry, and refreshes the lists', async () => {
      Object.assign(h.query, {
        data: testProfile(),
        isError: true,
        isPending: false,
        error: { data: { code: 'NOT_FOUND', httpStatus: 404 } },
      });
      const invalidate = vi.spyOn(QueryClient.prototype, 'invalidateQueries');

      const { renderer, unmount } = await mountScreen();

      const props = queryErrorProps(renderer.root);
      expect(props.variant).toBe('not-found');
      // The not-found variant's own copy names the removal; the screen's generic
      // load-failure title would claim the app broke.
      expect(props.title).toBeUndefined();
      // Retry would re-issue the same answer, and the header's back control is
      // already the way out, so no second control is composed here.
      expect(props.onRetry).toBeUndefined();
      expect(props.action).toBeUndefined();
      // A cached profile must not stay editable once the server refuses it.
      expect(findAll(renderer.root, 'FormField')).toHaveLength(0);
      expect(findAll(renderer.root, 'Button')).toHaveLength(0);
      // With nothing to show under it, the error owns the surface: it centres and
      // no tab scroller holds it.
      expect(props.placement).toBe('center');
      expect(findAll(renderer.root, 'TabScreenScrollView')).toHaveLength(0);
      // Without history the header back lands on the Profiles list.
      expect(findOne(renderer.root, 'ScreenHeader').props.backFallback).toBe(
        '/(app)/(tabs)/(3_profile)/profiles'
      );

      // The dead row leaves the lists; the failed detail read is not refetched.
      await waitFor(() =>
        invalidate.mock.calls.some(call => call[0]?.queryKey?.[1] === 'listCombined')
      );
      expect(invalidate).toHaveBeenCalledWith({ queryKey: ['agentProfiles', 'list'] });
      expect(h.query.refetch).not.toHaveBeenCalled();

      unmount();
    });

    it('app stack: the header Back falls back to the app stack Profiles list', async () => {
      Object.assign(h.query, { data: testProfile(), isError: false, isPending: false });

      const { renderer, unmount } = await mountScreen(undefined, 'app');

      // Both Stacks mount this screen, and a cold deep link arrives with nothing
      // to pop, so the fallback stays in the Stack that mounted it.
      expect(findOne(renderer.root, 'ScreenHeader').props.backFallback).toBe(
        '/(app)/profile-management'
      );

      unmount();
    });

    it('permission: a refused read shows the permission state without Retry', async () => {
      Object.assign(h.query, {
        data: testProfile(),
        isError: true,
        isPending: false,
        error: { data: { code: 'FORBIDDEN', httpStatus: 403 } },
      });

      const { renderer, unmount } = await mountScreen();

      const props = queryErrorProps(renderer.root);
      expect(props.variant).toBe('permission');
      expect(props.onRetry).toBeUndefined();
      expect(props.action).toBeUndefined();
      expect(findAll(renderer.root, 'FormField')).toHaveLength(0);

      unmount();
    });

    it('timeout: a slow response leaves the title to the timeout variant copy', async () => {
      Object.assign(h.query, {
        data: testProfile(),
        isError: true,
        isPending: false,
        error: new RequestDeadlineError(15_000),
      });

      const { renderer, unmount } = await mountScreen();

      const props = queryErrorProps(renderer.root);
      expect(props.variant).toBe('timeout');
      expect(props.title).toBeUndefined();
      expect(props.onRetry).toBeDefined();

      unmount();
    });

    it('retryable: a failure without a code keeps the banner, the Retry action and the cached editor', async () => {
      Object.assign(h.query, {
        data: testProfile(),
        isError: true,
        isPending: false,
        error: new Error('aborted'),
      });

      const { renderer, unmount } = await mountScreen();

      const props = queryErrorProps(renderer.root);
      expect(props.variant).toBe('server');
      expect(props.title).toBe("Couldn't load profiles");
      expect(props.onRetry).toBeDefined();
      expect(findAll(renderer.root, 'FormField').length).toBeGreaterThan(0);
      // The cached editor sits under the error, so it stays a banner in the body.
      expect(props.placement).toBe('top');
      expect(findAll(renderer.root, 'TabScreenScrollView')).toHaveLength(1);

      unmount();
    });

    // The tab keeps this stack across tab switches, so a route that showed a
    // working profile and then loses it leaves nothing to read and nothing to
    // press. The screen returns the tab to its Profile root instead.
    it('gone after rendering: a deleted profile returns the Profile tab to its root', async () => {
      Object.assign(h.query, { data: testProfile(), isPending: false });

      const { renderer, queryClient, unmount } = await mountScreen();
      expect(findAll(renderer.root, 'FormField').length).toBeGreaterThan(0);

      Object.assign(h.query, {
        isError: true,
        error: { data: { code: 'NOT_FOUND', httpStatus: 404 } },
      });
      await act(async () => {
        rerenderScreen(renderer, queryClient);
        await Promise.resolve();
      });

      expect(queryErrorProps(renderer.root).variant).toBe('not-found');
      expect(h.dismissAll).toHaveBeenCalledTimes(1);

      unmount();
    });

    it('gone on arrival: a cached profile the first read refuses keeps the terminal view', async () => {
      Object.assign(h.query, {
        data: testProfile(),
        isError: true,
        isPending: false,
        error: { data: { code: 'NOT_FOUND', httpStatus: 404 } },
      });

      const { renderer, unmount } = await mountScreen();

      // The profile never painted, so the reader must still see why the route is
      // empty, and Back stays the way out.
      expect(queryErrorProps(renderer.root).variant).toBe('not-found');
      expect(findAll(renderer.root, 'FormField')).toHaveLength(0);
      expect(h.dismissAll).not.toHaveBeenCalled();

      unmount();
    });

    it('permission after rendering: the refusal keeps its screen so the reason stays readable', async () => {
      Object.assign(h.query, { data: testProfile(), isPending: false });

      const { renderer, queryClient, unmount } = await mountScreen();
      expect(findAll(renderer.root, 'FormField').length).toBeGreaterThan(0);

      Object.assign(h.query, {
        isError: true,
        error: { data: { code: 'FORBIDDEN', httpStatus: 403 } },
      });
      await act(async () => {
        rerenderScreen(renderer, queryClient);
        await Promise.resolve();
      });

      // A permission answer is about the reader's access, not a deletion: the
      // screen states it, so leaving would discard the only explanation.
      expect(queryErrorProps(renderer.root).variant).toBe('permission');
      expect(h.dismissAll).not.toHaveBeenCalled();

      unmount();
    });

    it('retryable after rendering: the stack stays for the Retry and the cached editor', async () => {
      Object.assign(h.query, { data: testProfile(), isPending: false });

      const { renderer, queryClient, unmount } = await mountScreen();

      Object.assign(h.query, { isError: true, error: new Error('aborted') });
      await act(async () => {
        rerenderScreen(renderer, queryClient);
        await Promise.resolve();
      });

      expect(queryErrorProps(renderer.root).onRetry).toBeDefined();
      expect(findAll(renderer.root, 'FormField').length).toBeGreaterThan(0);
      expect(h.dismissAll).not.toHaveBeenCalled();

      unmount();
    });

    it('app stack: a rendered profile that is then refused keeps the terminal view', async () => {
      Object.assign(h.query, { data: testProfile(), isPending: false });

      const { renderer, queryClient, unmount } = await mountScreen(undefined, 'app');

      Object.assign(h.query, {
        isError: true,
        error: { data: { code: 'NOT_FOUND', httpStatus: 404 } },
      });
      await act(async () => {
        rerenderScreen(renderer, queryClient, { stack: 'app' });
        await Promise.resolve();
      });

      expect(queryErrorProps(renderer.root).variant).toBe('not-found');
      expect(h.dismissAll).not.toHaveBeenCalled();

      unmount();
    });

    it('other profile: an instance that served another profile keeps the refusal', async () => {
      Object.assign(h.query, { data: testProfile(), isPending: false });

      const { renderer, queryClient, unmount } = await mountScreen();
      expect(findAll(renderer.root, 'FormField').length).toBeGreaterThan(0);

      // The navigator reuses this instance when it opens the same route name with
      // other params, so it now serves a profile it never painted.
      Object.assign(h.query, {
        data: testProfile({ id: 'profile-2', name: 'Second profile' }),
        isError: true,
        error: { data: { code: 'NOT_FOUND', httpStatus: 404 } },
      });
      await act(async () => {
        rerenderScreen(renderer, queryClient, { profileId: 'profile-2' });
        await Promise.resolve();
      });

      expect(queryErrorProps(renderer.root).variant).toBe('not-found');
      expect(h.dismissAll).not.toHaveBeenCalled();

      unmount();
    });
  });
});
