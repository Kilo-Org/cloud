import {
  h,
  resetProfileOverview,
} from '@/components/profiles/profile-overview-screen.harness.test-helpers';
import {
  changeText,
  findField,
  mountScreen,
  pressDelete,
  pressSave,
  rerenderScreen,
  testProfile,
} from '@/components/profiles/profile-overview-screen.test-helpers';
import { beforeEach, describe, expect, it } from 'vitest';

import { i18n } from '@/i18n';
import { act } from '@/test/renderer';
import { backAcceptedBy, noteAcceptedBack, resetLeaveSettle } from '@/lib/navigation/leave-settle';
import { waitFor } from '@/test/render-with-providers';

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
