import { describe, expect, it } from 'vitest';

import {
  getSessionDetailRenameState,
  initialRenameState,
  type RenameState,
  renameStateReducer,
} from './session-detail-rename-state';

describe('renameStateReducer', () => {
  it('opens and closes the modal', () => {
    const opened = renameStateReducer(initialRenameState(), { type: 'openModal' });
    expect(opened.isModalOpen).toBe(true);

    const closed = renameStateReducer(opened, { type: 'closeModal' });
    expect(closed.isModalOpen).toBe(false);
    expect(closed).toEqual(initialRenameState());
  });

  it('sets the optimistic title while keeping the modal open on submit', () => {
    const modalOpen = renameStateReducer(initialRenameState(), { type: 'openModal' });
    const next = renameStateReducer(modalOpen, {
      type: 'submit',
      nextTitle: 'Renamed',
      serverTitle: 'Original',
    });
    // RenameModal awaits onSave and only calls onClose after success. The
    // reducer must keep the modal mounted so a rejection can display the
    // inline error and allow retry.
    expect(next.isModalOpen).toBe(true);
    expect(next.titleOverride).toEqual({ title: 'Renamed', serverTitle: 'Original' });
  });

  it('restores the previously displayed title on submit failure while keeping the modal open', () => {
    const modalOpen = renameStateReducer(initialRenameState(), { type: 'openModal' });
    const submitted = renameStateReducer(modalOpen, {
      type: 'submit',
      nextTitle: 'Renamed',
      serverTitle: 'Original',
    });
    const failed = renameStateReducer(submitted, {
      type: 'submitFailure',
      previousTitle: 'Original',
      serverTitle: 'Original',
    });
    expect(failed.titleOverride).toEqual({ title: 'Original', serverTitle: 'Original' });
    expect(failed.isModalOpen).toBe(true);
  });

  it('restores the previously displayed title on a second failure after a successful rename', () => {
    // The authoritative server title stays A because the detail manager's
    // fetchedData is not refreshed by list-query invalidation. After the
    // first rename A→B succeeds, the displayed title is optimistic B. A
    // second rename B→C must fail back to B, not to stale A.
    const getDisplayedTitle = (state: RenameState) =>
      getSessionDetailRenameState({
        fallbackTitle: 'Session',
        isLoaded: true,
        serverTitle: 'A',
        renameState: state,
      }).title;

    let state = initialRenameState();
    state = renameStateReducer(state, { type: 'openModal' });
    state = renameStateReducer(state, { type: 'submit', nextTitle: 'B', serverTitle: 'A' });
    expect(getDisplayedTitle(state)).toBe('B');

    state = renameStateReducer(state, { type: 'openModal' });
    const displayedBeforeSecondSubmit = getDisplayedTitle(state);
    expect(displayedBeforeSecondSubmit).toBe('B');

    state = renameStateReducer(state, { type: 'submit', nextTitle: 'C', serverTitle: 'A' });
    state = renameStateReducer(state, {
      type: 'submitFailure',
      previousTitle: displayedBeforeSecondSubmit,
      serverTitle: 'A',
    });
    expect(getDisplayedTitle(state)).toBe('B');
  });

  it('lets a live title replace an existing override recorded against the same baseline', () => {
    const submitted = renameStateReducer(initialRenameState(), {
      type: 'submit',
      nextTitle: 'Renamed',
      serverTitle: 'Original',
    });
    const live = renameStateReducer(submitted, {
      type: 'sessionTitleUpdated',
      title: 'Live title',
      serverTitle: 'Original',
    });
    expect(live.titleOverride).toEqual({ title: 'Live title', serverTitle: 'Original' });
  });

  it('clears the override when the authoritative server title changes', () => {
    const submitted = renameStateReducer(initialRenameState(), {
      type: 'submit',
      nextTitle: 'Renamed',
      serverTitle: 'Original',
    });
    const updated = renameStateReducer(submitted, {
      type: 'serverTitleChanged',
      serverTitle: 'Updated',
    });
    expect(updated.titleOverride).toBeNull();
    expect(updated.isModalOpen).toBe(false);
  });

  it('retains an override recorded against the new authoritative title', () => {
    const modalOpen = renameStateReducer(initialRenameState(), { type: 'openModal' });
    const live = renameStateReducer(modalOpen, {
      type: 'sessionTitleUpdated',
      title: 'Live title',
      serverTitle: 'Updated',
    });
    const updated = renameStateReducer(live, {
      type: 'serverTitleChanged',
      serverTitle: 'Updated',
    });
    expect(updated.titleOverride).toEqual({ title: 'Live title', serverTitle: 'Updated' });
    expect(updated.isModalOpen).toBe(false);
  });

  it('closes the modal and clears the override when the session changes', () => {
    const modalOpen = renameStateReducer(initialRenameState(), { type: 'openModal' });
    const submitted = renameStateReducer(modalOpen, {
      type: 'submit',
      nextTitle: 'Renamed',
      serverTitle: 'Original',
    });
    const changed = renameStateReducer(submitted, { type: 'sessionChanged' });
    expect(changed.isModalOpen).toBe(false);
    expect(changed.titleOverride).toBeNull();
  });
});
