/* eslint-disable max-lines -- one cohesive mounted suite: menu, dialog, polling, and accessibility cases share the overlay harness */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { i18n } from '@/i18n';
import { act } from '@/test/renderer';

import {
  attentionPhase,
  BASE_TARGET,
  liveRowRefetchInterval,
  mountOverlay,
  openPreview,
  pressByLabel,
  previewState,
  resetPreviewHolder,
  resetPreviewStore,
  setOverlayLockStatus,
  targetWith,
  textWith,
} from './session-preview-overlay.test-helpers';
import {
  clearSessionPreviewStore,
  closeSessionPreviewStore,
  getSessionPreviewOpenEpoch,
  getSessionPreviewSnapshot,
  releaseSessionPreviewStore,
} from './session-preview-state';
import { isModalSurfacePresented } from '@/lib/modal-surface-veil';

beforeEach(resetPreviewHolder);
afterEach(resetPreviewStore);

describe('SessionPreviewOverlay', () => {
  it('renders the transcript rows and every menu item for an open target', () => {
    previewState.transcript.data = [
      { info: { id: 'm1' }, parts: [] },
      { info: { id: 'm2' }, parts: [] },
    ];
    const renderer = mountOverlay();
    openPreview(
      targetWith({
        onRename: vi.fn<(title: string) => void>(),
        onDelete: vi.fn<() => void>(),
        onExit: vi.fn<() => void>(),
      })
    );

    expect(renderer.root.findAllByType('MessageBubble')).toHaveLength(2);
    expect(textWith(renderer, BASE_TARGET.title)).toHaveLength(1);
    for (const label of [
      i18n.t('glanceable.openSession'),
      i18n.t('common.rename'),
      i18n.t('agentChat.remoteSession.exitSession'),
      i18n.t('agents.sessionRow.deleteSession'),
      i18n.t('common.cancel'),
    ]) {
      expect(textWith(renderer, label)).toHaveLength(1);
    }
  });

  it('shows the transcript skeleton while the first page loads', () => {
    previewState.transcript.isLoading = true;
    const renderer = mountOverlay();
    openPreview(targetWith({}));

    expect(renderer.root.findAllByType('SessionSkeletonMessages')).toHaveLength(1);
    expect(textWith(renderer, i18n.t('agentChat.session.emptyTitle'))).toHaveLength(0);
  });

  it('offers a working Retry for a retryable transcript failure', () => {
    previewState.transcript.isError = true;
    previewState.transcript.error = { data: { code: 'INTERNAL_SERVER_ERROR' } };
    const renderer = mountOverlay();
    openPreview(targetWith({}));

    expect(textWith(renderer, i18n.t('queryError.serverTitle'))).toHaveLength(1);
    pressByLabel(renderer, i18n.t('common.retry'));
    expect(previewState.transcript.refetch).toHaveBeenCalledTimes(1);
  });

  it('renders no Retry for a non-retryable transcript failure', () => {
    previewState.transcript.isError = true;
    previewState.transcript.error = { data: { code: 'NOT_FOUND' } };
    const renderer = mountOverlay();
    openPreview(targetWith({}));

    expect(textWith(renderer, i18n.t('common.notFound'))).toHaveLength(1);
    expect(
      renderer.root.findAllByProps({ accessibilityLabel: i18n.t('common.retry') })
    ).toHaveLength(0);
  });

  it('closes the preview before a menu item runs its handler', () => {
    const observed: { visible: boolean | null } = { visible: null };
    const renderer = mountOverlay();
    openPreview(
      targetWith({
        onExit: () => {
          observed.visible = getSessionPreviewSnapshot().visible;
        },
      })
    );

    pressByLabel(renderer, i18n.t('agentChat.remoteSession.exitSession'));
    expect(observed.visible).toBe(false);
  });

  it('shows the in-app delete confirmation as the menu item action', () => {
    const renderer = mountOverlay();
    const onDelete = vi.fn<() => void>();
    openPreview(targetWith({ onDelete }));

    pressByLabel(renderer, i18n.t('agents.sessionRow.deleteSession'));
    const dialogs = renderer.root.findAllByType('DestructiveConfirmDialog');
    expect(dialogs).toHaveLength(1);
    const dialog = dialogs[0];
    if (!dialog) {
      throw new Error('missing delete confirm');
    }
    expect(dialog.props).toMatchObject({
      title: i18n.t('agents.sessionRow.deleteTitle'),
      message: i18n.t('agents.sessionRow.deleteMessage'),
      confirmLabel: i18n.t('common.delete'),
    });
    expect(onDelete).not.toHaveBeenCalled();

    act(() => {
      (dialog.props.onConfirm as () => void)();
    });
    expect(onDelete).toHaveBeenCalledTimes(1);
    // The confirm closes itself before running the delete.
    expect(renderer.root.findAllByType('DestructiveConfirmDialog')).toHaveLength(0);
  });

  it('holds the target while the delete confirmation is open', () => {
    const renderer = mountOverlay();
    const onDelete = vi.fn<() => void>();
    openPreview(targetWith({ onDelete }));

    pressByLabel(renderer, i18n.t('agents.sessionRow.deleteSession'));
    // The overlay must survive the exit animation so the confirm stays on
    // screen; a cancelled confirm then releases the target.
    expect(getSessionPreviewSnapshot().target).not.toBeNull();

    const dialog = renderer.root.findAllByType('DestructiveConfirmDialog')[0];
    if (!dialog) {
      throw new Error('missing delete confirm');
    }
    act(() => {
      (dialog.props.onCancel as () => void)();
    });

    expect(onDelete).not.toHaveBeenCalled();
    expect(getSessionPreviewSnapshot().target).toBeNull();
  });

  it('keeps the iOS rename prompt and releases after it is dismissed', () => {
    const renderer = mountOverlay();
    openPreview(targetWith({ onRename: vi.fn<(title: string) => void>() }));

    pressByLabel(renderer, i18n.t('common.rename'));
    expect(previewState.prompt).toHaveBeenCalledTimes(1);
    // The native prompt is not part of the preview tree, so the close already
    // released the target.
    expect(getSessionPreviewSnapshot().target).toBeNull();
  });

  it('holds the target while the Android rename dialog is open', () => {
    previewState.platformOS = 'android';
    const renderer = mountOverlay();
    openPreview(targetWith({ onRename: vi.fn<(title: string) => void>() }));

    pressByLabel(renderer, i18n.t('common.rename'));
    const dialogs = renderer.root.findAllByType('RenameModal');
    expect(dialogs).toHaveLength(1);
    // The overlay must survive the exit animation so the dialog stays on screen.
    expect(getSessionPreviewSnapshot().target).not.toBeNull();

    const dialog = dialogs[0];
    if (!dialog) {
      throw new Error('missing rename dialog');
    }
    (dialog.props.onClose as () => void)();
    expect(getSessionPreviewSnapshot().target).toBeNull();
  });

  it('runs the Open item through the row navigation', () => {
    const onOpen = vi.fn<() => void>();
    const renderer = mountOverlay();
    openPreview(targetWith({ onOpen }));

    pressByLabel(renderer, i18n.t('glanceable.openSession'));
    expect(onOpen).toHaveBeenCalledTimes(1);
    expect(getSessionPreviewSnapshot().target).toBeNull();
  });

  it('releases the target when Cancel closes the preview', () => {
    const renderer = mountOverlay();
    openPreview(targetWith({}));

    pressByLabel(renderer, i18n.t('common.cancel'));
    expect(getSessionPreviewSnapshot().target).toBeNull();
  });

  it('releases the target when the backdrop is tapped', () => {
    const renderer = mountOverlay();
    openPreview(targetWith({}));

    pressByLabel(renderer, i18n.t('common.close'));
    expect(getSessionPreviewSnapshot().target).toBeNull();
  });

  it('shows the needs-input state of a live session from the polled row', () => {
    previewState.row.data = {
      status: 'question',
      status_updated_at: '2026-07-01T00:00:00.000Z',
      total_cost_microdollars: null,
    };
    const renderer = mountOverlay();
    openPreview(targetWith({ live: true, status: 'running' }));

    expect(textWith(renderer, i18n.t('agents.sessionRow.needsInput'))).toHaveLength(1);
  });

  it('refetches the transcript on row activity changes and stops on terminal', () => {
    previewState.row.data = {
      status: 'running',
      status_updated_at: '2026-07-01T00:00:00.000Z',
      last_activity_at: '2026-07-01T00:00:00.000Z',
      total_cost_microdollars: null,
    };
    const renderer = mountOverlay();
    openPreview(targetWith({ live: true }));

    expect(renderer.root.findAllByType('MessageBubble')).toHaveLength(0);
    expect(previewState.transcriptOptions).toMatchObject({
      enabled: true,
      refetchInterval: false,
      refetchIntervalInBackground: false,
    });
    expect(previewState.rowOptions).toMatchObject({
      retry: false,
      enabled: true,
      refetchIntervalInBackground: false,
    });
    expect(liveRowRefetchInterval()).toBe(2500);
    // The transcript may be cached or race the row read, so the first observed
    // row refetches it instead of trusting an unseen baseline.
    expect(previewState.transcript.refetch).toHaveBeenCalledTimes(1);

    // An unchanged row poll has the same activity key, so no transcript read.
    previewState.row.data = {
      status: 'running',
      status_updated_at: '2026-07-01T00:00:00.000Z',
      last_activity_at: '2026-07-01T00:00:00.000Z',
      total_cost_microdollars: null,
    };
    openPreview(targetWith({ live: true }));
    expect(previewState.transcript.refetch).toHaveBeenCalledTimes(1);

    // New row activity refetches the transcript once.
    previewState.row.data = {
      status: 'running',
      status_updated_at: '2026-07-01T00:00:00.000Z',
      last_activity_at: '2026-07-01T00:00:01.000Z',
      total_cost_microdollars: null,
    };
    openPreview(targetWith({ live: true }));
    expect(previewState.transcript.refetch).toHaveBeenCalledTimes(2);

    // The transition to a terminal state still lands the final transcript page,
    // then row polling stops.
    previewState.row.data = {
      status: 'completed',
      status_updated_at: '2026-07-01T00:00:02.000Z',
      last_activity_at: '2026-07-01T00:00:02.000Z',
      total_cost_microdollars: null,
    };
    openPreview(targetWith({ live: true }));
    expect(previewState.transcript.refetch).toHaveBeenCalledTimes(3);
    expect(liveRowRefetchInterval()).toBe(false);

    // Later renders of the terminal row do not schedule another transcript read.
    openPreview(targetWith({ live: true }));
    expect(previewState.transcript.refetch).toHaveBeenCalledTimes(3);
    expect(liveRowRefetchInterval()).toBe(false);
  });

  it('refetches once when a preview opens on an already terminal live row', () => {
    previewState.row.data = {
      status: 'completed',
      status_updated_at: '2026-07-01T00:00:02.000Z',
      last_activity_at: '2026-07-01T00:00:02.000Z',
      total_cost_microdollars: null,
    };
    const renderer = mountOverlay();
    openPreview(targetWith({ live: true }));

    expect(renderer.root.findAllByType('MessageBubble')).toHaveLength(0);
    expect(previewState.transcript.refetch).toHaveBeenCalledTimes(1);
    expect(liveRowRefetchInterval()).toBe(false);

    // Polling has stopped, so later renders cannot schedule another read.
    openPreview(targetWith({ live: true }));
    expect(previewState.transcript.refetch).toHaveBeenCalledTimes(1);
  });

  it('disables preview polling while hidden behind the delete confirmation', () => {
    previewState.row.data = {
      status: 'running',
      status_updated_at: '2026-07-01T00:00:00.000Z',
      total_cost_microdollars: null,
    };
    const renderer = mountOverlay();
    openPreview(targetWith({ live: true, onDelete: vi.fn<() => void>() }));
    expect(liveRowRefetchInterval()).toBe(2500);

    pressByLabel(renderer, i18n.t('agents.sessionRow.deleteSession'));

    // The confirm keeps the overlay mounted while it is hidden.
    expect(getSessionPreviewSnapshot().target).not.toBeNull();
    expect(renderer.root.findAllByType('DestructiveConfirmDialog')).toHaveLength(1);
    expect(previewState.rowOptions?.enabled).toBe(false);
    expect(liveRowRefetchInterval()).toBe(false);
    expect(previewState.transcriptOptions?.enabled).toBe(false);
    expect(previewState.transcriptOptions?.refetchInterval).toBe(false);
    expect(previewState.transcriptOptions?.refetchIntervalInBackground).toBe(false);
  });

  it('stops polling the live row after the query errors', () => {
    previewState.row.data = {
      status: 'running',
      status_updated_at: '2026-07-01T00:00:00.000Z',
      total_cost_microdollars: null,
    };
    previewState.row.status = 'error';
    const renderer = mountOverlay();
    openPreview(targetWith({ live: true }));

    expect(renderer.root.findAllByType('MessageBubble')).toHaveLength(0);
    expect(liveRowRefetchInterval()).toBe(false);

    previewState.row.data = undefined;
    openPreview(targetWith({ live: true }));
    expect(liveRowRefetchInterval()).toBe(false);
  });

  it('never enables or polls the live row for a non-live preview', () => {
    previewState.row.data = {
      status: 'running',
      status_updated_at: '2026-07-01T00:00:00.000Z',
      total_cost_microdollars: null,
    };
    const renderer = mountOverlay();
    openPreview(targetWith({ live: false }));

    expect(renderer.root.findAllByType('MessageBubble')).toHaveLength(0);
    expect(previewState.rowOptions?.enabled).toBe(false);
    expect(liveRowRefetchInterval()).toBe(false);
    expect(previewState.transcriptOptions?.refetchInterval).toBe(false);
    expect(previewState.transcriptOptions?.refetchIntervalInBackground).toBe(false);
    expect(previewState.transcript.refetch).not.toHaveBeenCalled();
  });

  it('shows cost without a working state for a finished session', () => {
    const renderer = mountOverlay();
    openPreview(
      targetWith({
        live: false,
        status: 'completed',
        totalCostMicrodollars: 120_000,
      })
    );

    expect(textWith(renderer, `${i18n.t('common.working')} · $0.12`)).toHaveLength(0);
    expect(textWith(renderer, '\u2066$0.12\u2069')).toHaveLength(1);
  });

  it('shows Scheduled for a scheduled live preview instead of Working or Idle', () => {
    const renderer = mountOverlay();
    openPreview(
      targetWith({
        live: true,
        status: 'scheduled',
      })
    );

    expect(textWith(renderer, i18n.t('common.scheduled'))).toHaveLength(1);
    expect(textWith(renderer, i18n.t('common.working'))).toHaveLength(0);
    expect(textWith(renderer, i18n.t('common.idle'))).toHaveLength(0);
  });

  it('shows Scheduled for a stored scheduled preview', () => {
    const renderer = mountOverlay();
    openPreview(
      targetWith({
        live: false,
        status: 'scheduled',
      })
    );

    expect(textWith(renderer, i18n.t('common.scheduled'))).toHaveLength(1);
  });

  it('lets a polled needs-input row override a scheduled open-time status', () => {
    previewState.row.data = {
      status: 'question',
      status_updated_at: '2026-07-01T00:00:00.000Z',
      total_cost_microdollars: null,
    };
    const renderer = mountOverlay();
    openPreview(targetWith({ live: true, status: 'scheduled' }));

    expect(textWith(renderer, i18n.t('agents.sessionRow.needsInput'))).toHaveLength(1);
    expect(textWith(renderer, i18n.t('common.scheduled'))).toHaveLength(0);
  });

  it('contains VoiceOver in the card and menu column on open', () => {
    const renderer = mountOverlay();
    openPreview(
      targetWith({
        onRename: vi.fn<(title: string) => void>(),
        onDelete: vi.fn<() => void>(),
      })
    );

    // One modal surface, and it wraps both the card and the menu panel — the
    // dimmed list behind the portal is what `accessibilityViewIsModal` hides.
    const modalSurfaces = renderer.root.findAllByProps({ accessibilityViewIsModal: true });
    expect(modalSurfaces).toHaveLength(1);
    const modalSurface = modalSurfaces[0];
    if (!modalSurface) {
      throw new Error('missing modal surface');
    }
    expect(
      modalSurface.findAllByProps({ accessibilityLabel: i18n.t('glanceable.openSession') })
    ).toHaveLength(1);
    expect(
      modalSurface.findAllByProps({ accessibilityLabel: i18n.t('common.cancel') })
    ).toHaveLength(1);
  });

  it('takes the covered screen out of the tree while the preview is up', () => {
    const renderer = mountOverlay();
    openPreview(targetWith({}));

    // The preview is a portal overlay inside the app window: on Android nothing
    // hides the dimmed list and tab bar it covers (`accessibilityViewIsModal`
    // above is ignored there), so the overlay holds the root's modal veil for as
    // long as it is mounted.
    expect(isModalSurfacePresented()).toBe(true);

    pressByLabel(renderer, i18n.t('common.cancel'));
    resetPreviewStore();

    expect(isModalSurfacePresented()).toBe(false);
  });

  it('derives a stored preview state from the row status it was opened with', () => {
    const renderer = mountOverlay();
    // A stored (non-live) target: no polled row, so the header derives its
    // state from the raw status the preview carries.
    attentionPhase.current = 'loading';
    openPreview(targetWith({ live: false, status: 'question' }));

    // Held: an unloaded store is not an answer, so no state label is drawn.
    expect(textWith(renderer, i18n.t('agents.sessionRow.needsInput'))).toHaveLength(0);

    // Settled with no ack for this raise: the header re-derives from the status
    // it carries, so the label appears once the store answers.
    attentionPhase.current = 'ready';
    attentionPhase.acked = false;
    openPreview(targetWith({ live: false, status: 'question' }));

    expect(textWith(renderer, i18n.t('agents.sessionRow.needsInput')).length).toBeGreaterThan(0);
  });

  it('does not fall back to the opened status when the live row reports none', () => {
    // A finished live row reports `status: null`. The header must read that as
    // "no raise", not fall back to the status the preview was opened with.
    previewState.row.data = {
      status: null,
      status_updated_at: null,
      total_cost_microdollars: null,
    };
    const renderer = mountOverlay();
    attentionPhase.current = 'ready';
    attentionPhase.acked = false;
    openPreview(targetWith({ live: true, status: 'question', statusUpdatedAt: 'R1' }));

    expect(textWith(renderer, i18n.t('agents.sessionRow.needsInput'))).toHaveLength(0);
  });

  it('shows cost only when a live row reports a terminal status', () => {
    previewState.row.data = {
      status: 'completed',
      status_updated_at: '2026-01-01T00:00:00.000Z',
      total_cost_microdollars: 150_000,
    };
    const renderer = mountOverlay();
    openPreview(
      targetWith({
        live: true,
        status: 'idle',
        totalCostMicrodollars: 100_000,
      })
    );

    expect(textWith(renderer, i18n.t('common.working'))).toHaveLength(0);
    expect(textWith(renderer, i18n.t('common.idle'))).toHaveLength(0);
    expect(textWith(renderer, i18n.t('common.scheduled'))).toHaveLength(0);
    expect(textWith(renderer, i18n.t('agents.sessionRow.needsInput'))).toHaveLength(0);
    expect(textWith(renderer, '\u2066$0.15\u2069')).toHaveLength(1);
  });

  it('shows cost only when a live row reports a null status', () => {
    previewState.row.data = {
      status: null,
      status_updated_at: null,
      total_cost_microdollars: 150_000,
    };
    const renderer = mountOverlay();
    openPreview(
      targetWith({
        live: true,
        status: 'question',
        statusUpdatedAt: 'R1',
        totalCostMicrodollars: 100_000,
      })
    );

    expect(textWith(renderer, i18n.t('common.working'))).toHaveLength(0);
    expect(textWith(renderer, i18n.t('common.idle'))).toHaveLength(0);
    expect(textWith(renderer, i18n.t('common.scheduled'))).toHaveLength(0);
    expect(textWith(renderer, i18n.t('agents.sessionRow.needsInput'))).toHaveLength(0);
    expect(textWith(renderer, '\u2066$0.15\u2069')).toHaveLength(1);
  });

  it('derives Idle from a non-terminal live row status', () => {
    previewState.row.data = {
      status: 'idle',
      status_updated_at: '2026-01-01T00:00:00.000Z',
      total_cost_microdollars: null,
    };
    const renderer = mountOverlay();
    openPreview(
      targetWith({
        live: true,
        status: 'running',
        totalCostMicrodollars: 120_000,
      })
    );

    expect(textWith(renderer, `${i18n.t('common.idle')} · \u2066$0.12\u2069`)).toHaveLength(1);
    expect(textWith(renderer, `${i18n.t('common.working')} · \u2066$0.12\u2069`)).toHaveLength(0);
  });

  it('keeps a stored non-live preview without Working or Idle even with a raw status', () => {
    const renderer = mountOverlay();
    openPreview(
      targetWith({
        live: false,
        status: 'idle',
        totalCostMicrodollars: 120_000,
      })
    );

    expect(textWith(renderer, i18n.t('common.idle'))).toHaveLength(0);
    expect(textWith(renderer, i18n.t('common.working'))).toHaveLength(0);
    expect(textWith(renderer, '\u2066$0.12\u2069')).toHaveLength(1);
  });

  it('moves accessibility focus to the first menu row once the portal mounts it', () => {
    const renderer = mountOverlay();
    openPreview(targetWith({}));

    expect(previewState.requestA11yFocus).toHaveBeenCalledTimes(1);
    // The portal mounts the panel a commit after the overlay, so the move has
    // to come from the row's ref callback. If it came from the open effect the
    // recorded node would be absent and VoiceOver would stay on the dimmed
    // list behind the modal.
    expect(previewState.focusMoveHadNode).toEqual([true]);

    // Closing re-runs the effect for `visible: false` and must not steal
    // focus again.
    pressByLabel(renderer, i18n.t('common.cancel'));
    expect(previewState.requestA11yFocus).toHaveBeenCalledTimes(1);
  });

  it('returns focus to the invoking row after a dismissal unmounts the overlay', async () => {
    const observed: { veilPresented: boolean | null; targetPresent: boolean | null } = {
      veilPresented: null,
      targetPresent: null,
    };
    const restoreFocus = vi.fn(() => {
      observed.veilPresented = isModalSurfacePresented();
      observed.targetPresent = getSessionPreviewSnapshot().target !== null;
    });
    const renderer = mountOverlay();
    openPreview(targetWith({ restoreFocus }));

    pressByLabel(renderer, i18n.t('common.cancel'));
    expect(restoreFocus).not.toHaveBeenCalled();

    await act(async () => {
      await new Promise<void>(resolve => {
        setTimeout(resolve, 0);
      });
    });

    expect(restoreFocus).toHaveBeenCalledTimes(1);
    expect(observed).toEqual({ veilPresented: false, targetPresent: false });
  });

  it('does not return focus when a menu action navigates away', async () => {
    const onOpen = vi.fn<() => void>();
    const restoreFocus = vi.fn<() => void>();
    const renderer = mountOverlay();
    openPreview(targetWith({ onOpen, restoreFocus }));

    pressByLabel(renderer, i18n.t('glanceable.openSession'));
    await act(async () => {
      await new Promise<void>(resolve => {
        setTimeout(resolve, 0);
      });
    });

    expect(onOpen).toHaveBeenCalledTimes(1);
    expect(restoreFocus).not.toHaveBeenCalled();
  });

  it('ignores a pending restore after another preview opened and released', async () => {
    const restoreFocus = vi.fn<() => void>();
    const renderer = mountOverlay();
    openPreview(targetWith({ sessionId: 'ses-1', restoreFocus }));

    pressByLabel(renderer, i18n.t('common.cancel'));
    openPreview(targetWith({ sessionId: 'ses-2' }));
    // Release ses-2 too: the snapshot target is null again, so only the epoch
    // mismatch can keep the stale restore from firing.
    act(() => {
      closeSessionPreviewStore();
      releaseSessionPreviewStore();
    });
    await act(async () => {
      await new Promise<void>(resolve => {
        setTimeout(resolve, 0);
      });
    });

    expect(getSessionPreviewSnapshot().target).toBeNull();
    expect(restoreFocus).not.toHaveBeenCalled();
  });

  it('ignores a pending restore when the account boundary clears the preview', async () => {
    const restoreFocus = vi.fn<() => void>();
    const renderer = mountOverlay();
    openPreview(targetWith({ restoreFocus }));

    pressByLabel(renderer, i18n.t('common.cancel'));
    clearSessionPreviewStore();
    await act(async () => {
      await new Promise<void>(resolve => {
        setTimeout(resolve, 0);
      });
    });

    expect(restoreFocus).not.toHaveBeenCalled();
  });

  it.each(['locked', 'preference-loading'] as const)(
    'renders nothing, starts no queries, and clears the preview while %s',
    appLockStatus => {
      const renderer = mountOverlay(appLockStatus);
      openPreview(
        targetWith({
          onRename: vi.fn<(title: string) => void>(),
          onDelete: vi.fn<() => void>(),
        })
      );

      expect(textWith(renderer, BASE_TARGET.title)).toHaveLength(0);
      expect(renderer.root.findAllByProps({ accessibilityViewIsModal: true })).toHaveLength(0);
      expect(renderer.root.findAllByType('RenameModal')).toHaveLength(0);
      expect(renderer.root.findAllByType('DestructiveConfirmDialog')).toHaveLength(0);
      expect(previewState.transcriptOptions).toBeUndefined();
      expect(previewState.rowOptions).toBeUndefined();
      expect(isModalSurfacePresented()).toBe(false);
      expect(getSessionPreviewSnapshot()).toEqual({ target: null, visible: false });
    }
  );

  it('unmounts an open preview when locked and does not reopen it on unlock', () => {
    const renderer = mountOverlay();
    openPreview(
      targetWith({
        onRename: vi.fn<(title: string) => void>(),
        onDelete: vi.fn<() => void>(),
      })
    );
    expect(textWith(renderer, BASE_TARGET.title)).toHaveLength(1);
    expect(isModalSurfacePresented()).toBe(true);

    setOverlayLockStatus(renderer, 'locked');

    expect(textWith(renderer, BASE_TARGET.title)).toHaveLength(0);
    expect(renderer.root.findAllByProps({ accessibilityViewIsModal: true })).toHaveLength(0);
    expect(previewState.transcriptOptions?.enabled).not.toBe(true);
    expect(previewState.rowOptions?.enabled).not.toBe(true);
    expect(isModalSurfacePresented()).toBe(false);
    expect(getSessionPreviewSnapshot()).toEqual({ target: null, visible: false });

    setOverlayLockStatus(renderer, 'unlocked');

    expect(textWith(renderer, BASE_TARGET.title)).toHaveLength(0);
    expect(isModalSurfacePresented()).toBe(false);
    expect(getSessionPreviewSnapshot()).toEqual({ target: null, visible: false });
  });

  it('fences a deferred focus restore when the app locks mid-dismissal', async () => {
    const restoreFocus = vi.fn<() => void>();
    previewState.deferCloseAnimation = true;
    const renderer = mountOverlay();
    openPreview(targetWith({ restoreFocus }));

    pressByLabel(renderer, i18n.t('common.cancel'));
    setOverlayLockStatus(renderer, 'locked');
    expect(getSessionPreviewSnapshot().target).toBeNull();

    await act(async () => {
      previewState.pendingAnimationCallbacks.shift()?.();
      await new Promise<void>(resolve => {
        setTimeout(resolve, 0);
      });
    });

    expect(restoreFocus).not.toHaveBeenCalled();
  });

  it('drops a deferred focus restore when the app locks after the preview closes', async () => {
    const restoreFocus = vi.fn<() => void>();
    const renderer = mountOverlay();
    openPreview(targetWith({ restoreFocus }));

    pressByLabel(renderer, i18n.t('common.cancel'));
    expect(getSessionPreviewSnapshot().target).toBeNull();
    const epochWhileUnlocked = getSessionPreviewOpenEpoch();
    setOverlayLockStatus(renderer, 'locked');
    expect(getSessionPreviewOpenEpoch()).toBeGreaterThan(epochWhileUnlocked);

    await act(async () => {
      await new Promise<void>(resolve => {
        setTimeout(resolve, 0);
      });
    });

    expect(restoreFocus).not.toHaveBeenCalled();
  });

  it('does not restore focus when a menu action runs during the exit animation', async () => {
    const onOpen = vi.fn<() => void>();
    const restoreFocus = vi.fn<() => void>();
    const renderer = mountOverlay();
    previewState.deferCloseAnimation = true;
    openPreview(targetWith({ onOpen, restoreFocus }));

    pressByLabel(renderer, i18n.t('common.cancel'));
    // The overlay stays mounted through the close animation, so its menu rows
    // are still pressable; the action takes over and cancels the restore.
    pressByLabel(renderer, i18n.t('glanceable.openSession'));
    await act(async () => {
      previewState.pendingAnimationCallbacks.shift()?.();
      await new Promise<void>(resolve => {
        setTimeout(resolve, 0);
      });
    });

    expect(onOpen).toHaveBeenCalledTimes(1);
    expect(restoreFocus).not.toHaveBeenCalled();
  });
});
