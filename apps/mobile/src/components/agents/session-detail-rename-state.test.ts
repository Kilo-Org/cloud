import { describe, expect, it } from 'vitest';

import { i18n } from '@/i18n';
import { sessionDisplayTitle } from '@/lib/session-display-title';

import {
  getSessionDetailRenameState,
  initialRenameState,
  titleFromSessionUpdatedEvent,
} from './session-detail-rename-state';

describe('getSessionDetailRenameState', () => {
  const fallbackTitle = 'Session';
  const placeholderTitle = 'New session - 2026-09-21T15:44:47.176Z';

  it('returns a non-interactive title while the session record is still loading', () => {
    expect(
      getSessionDetailRenameState({
        fallbackTitle,
        isLoaded: false,
        serverTitle: undefined,
        renameState: initialRenameState(),
      })
    ).toEqual({
      title: fallbackTitle,
      isTitleInteractive: false,
      modalInitialValue: null,
      isModalOpen: false,
    });
  });

  it('exposes the title as interactive once the current session record is loaded', () => {
    expect(
      getSessionDetailRenameState({
        fallbackTitle,
        isLoaded: true,
        serverTitle: 'Original',
        renameState: initialRenameState(),
      })
    ).toEqual({
      title: 'Original',
      isTitleInteractive: true,
      modalInitialValue: null,
      isModalOpen: false,
    });
  });

  it('returns a real caller fallback unchanged and normalizes a placeholder one', () => {
    for (const fallback of ['Session', 'Fix login bug']) {
      const state = getSessionDetailRenameState({
        fallbackTitle: fallback,
        isLoaded: true,
        serverTitle: undefined,
        renameState: initialRenameState(),
      });
      expect(state.title).toBe(fallback);
    }
    for (const fallback of ['New session - 2026-09-22T17:26:31.465Z', '   ']) {
      const state = getSessionDetailRenameState({
        fallbackTitle: fallback,
        isLoaded: true,
        serverTitle: undefined,
        renameState: initialRenameState(),
      });
      expect(state.title).toBe(i18n.t('agentChat.session.title'));
    }
  });

  it('shows the fallback title instead of a generated server placeholder', () => {
    // The server stamps `New session - <ISO instant>` at creation and only
    // replaces it after the first message. The header must never paint that
    // machine string, and the placeholder must not disable renaming.
    for (const serverTitle of [
      'New session - 2026-09-20T08:10:35.172Z',
      'New session - 2026-09-22T01:09:45.623Z',
      'New session - 2026-09-22T02:05:22.778Z',
      placeholderTitle,
    ]) {
      const state = getSessionDetailRenameState({
        fallbackTitle,
        isLoaded: true,
        serverTitle,
        renameState: initialRenameState(),
      });
      expect(state.title).toBe(fallbackTitle);
      expect(state.isTitleInteractive).toBe(true);
    }
  });

  it('keeps a real server title over the fallback name', () => {
    expect(
      getSessionDetailRenameState({
        fallbackTitle,
        isLoaded: true,
        serverTitle: 'Fix the session header',
        renameState: initialRenameState(),
      }).title
    ).toBe('Fix the session header');
  });

  it('shows the localized fallback for a child-session placeholder title', () => {
    expect(
      getSessionDetailRenameState({
        fallbackTitle,
        isLoaded: true,
        serverTitle: 'Child session - 2026-09-22T02:05:22.778Z',
        renameState: initialRenameState(),
      }).title
    ).toBe(fallbackTitle);
  });

  it('shows the localized fallback for a blank server title', () => {
    expect(
      getSessionDetailRenameState({
        fallbackTitle,
        isLoaded: true,
        serverTitle: '   ',
        renameState: initialRenameState(),
      }).title
    ).toBe(fallbackTitle);
  });

  it('seeds the rename modal with the resolved label, never the placeholder', () => {
    // The header shows "Session" for a placeholder, so the modal must open on
    // "Session" too.
    const state = getSessionDetailRenameState({
      fallbackTitle,
      isLoaded: true,
      serverTitle: placeholderTitle,
      renameState: { ...initialRenameState(), isModalOpen: true },
    });
    expect(state.title).toBe(fallbackTitle);
    expect(state.modalInitialValue).toBe(fallbackTitle);
    expect(state.modalInitialValue).not.toContain('2026-09-21');
  });

  it('shows the optimistic override in the header when one is pending', () => {
    expect(
      getSessionDetailRenameState({
        fallbackTitle,
        isLoaded: true,
        serverTitle: 'Original',
        renameState: {
          ...initialRenameState(),
          titleOverride: { title: 'Pending', serverTitle: 'Original' },
        },
      })
    ).toEqual({
      title: 'Pending',
      isTitleInteractive: true,
      modalInitialValue: null,
      isModalOpen: false,
    });
  });

  it('seeds the modal with the current title only while it is open', () => {
    const open = getSessionDetailRenameState({
      fallbackTitle,
      isLoaded: true,
      serverTitle: 'Original',
      renameState: { ...initialRenameState(), isModalOpen: true },
    });
    expect(open.modalInitialValue).toBe('Original');
    expect(open.isTitleInteractive).toBe(true);
    expect(open.isModalOpen).toBe(true);

    const closed = getSessionDetailRenameState({
      fallbackTitle,
      isLoaded: true,
      serverTitle: 'Original',
      renameState: initialRenameState(),
    });
    expect(closed.modalInitialValue).toBeNull();
    expect(closed.isModalOpen).toBe(false);
  });

  it('seeds the modal with the optimistic override when one is pending', () => {
    // The modal should always start from whatever the header is currently
    // showing so re-opening after a prior optimistic update still presents
    // the live value.
    expect(
      getSessionDetailRenameState({
        fallbackTitle,
        isLoaded: true,
        serverTitle: 'Original',
        renameState: {
          ...initialRenameState(),
          isModalOpen: true,
          titleOverride: { title: 'Pending', serverTitle: 'Original' },
        },
      }).modalInitialValue
    ).toBe('Pending');
  });

  it('falls back to the untitled copy for a loaded session whose server title normalized away', () => {
    expect(
      getSessionDetailRenameState({
        fallbackTitle,
        isLoaded: true,
        serverTitle: undefined,
        renameState: initialRenameState(),
      })
    ).toEqual({
      title: fallbackTitle,
      isTitleInteractive: true,
      modalInitialValue: null,
      isModalOpen: false,
    });
  });

  it('resolves a placeholder fallback title to the generic Session label while loading', () => {
    // The list cache can hand the detail screen a placeholder as its
    // `cachedTitle`; the header still shows the generic label, not a
    // timestamp, while the session record loads.
    const state = getSessionDetailRenameState({
      fallbackTitle: placeholderTitle,
      isLoaded: false,
      serverTitle: undefined,
      renameState: initialRenameState(),
    });
    expect(state.title).toBe(i18n.t('agentChat.session.title'));
    expect(state.title).toBe('Session');
    expect(state.title).not.toContain('2026-09-21');
  });

  it('keeps an optimistic rename even when the typed title looks like a placeholder', () => {
    const state = getSessionDetailRenameState({
      fallbackTitle,
      isLoaded: true,
      serverTitle: 'Original',
      renameState: {
        ...initialRenameState(),
        titleOverride: { title: placeholderTitle, serverTitle: 'Original' },
      },
    });
    expect(state.title).toBe(placeholderTitle);
  });

  it('trims a real server title before showing it', () => {
    expect(
      getSessionDetailRenameState({
        fallbackTitle,
        isLoaded: true,
        serverTitle: '  Original  ',
        renameState: initialRenameState(),
      }).title
    ).toBe('Original');
  });

  it('ignores an override recorded against a different authoritative server title', () => {
    expect(
      getSessionDetailRenameState({
        fallbackTitle,
        isLoaded: true,
        serverTitle: 'Updated',
        renameState: {
          ...initialRenameState(),
          titleOverride: { title: 'Pending', serverTitle: 'Original' },
        },
      }).title
    ).toBe('Updated');
  });
});

describe('sessionDisplayTitle', () => {
  it('hides the auto-title placeholder so the header shows its fallback', () => {
    expect(sessionDisplayTitle('New session - 2026-01-01T00:00:00.000Z')).toBeUndefined();
    expect(sessionDisplayTitle('Child session - 2026-01-01T00:00:00.000Z')).toBeUndefined();
  });

  it('keeps a real title untouched', () => {
    expect(sessionDisplayTitle('Mobile layout refinement')).toBe('Mobile layout refinement');
  });

  it('treats null, undefined and blank titles as untitled', () => {
    expect(sessionDisplayTitle(null)).toBeUndefined();
    expect(sessionDisplayTitle(undefined)).toBeUndefined();
    expect(sessionDisplayTitle('   ')).toBeUndefined();
  });
});

function sessionUpdatedPayload(
  over: { sessionId?: string; title?: string | null; source?: string } = {}
) {
  return {
    source: over.source ?? 'v2',
    session: {
      sessionId: over.sessionId ?? 'ses-1',
      title: over.title === undefined ? 'Auto Title' : over.title,
    },
  };
}

describe('titleFromSessionUpdatedEvent', () => {
  it('returns the title for this session', () => {
    expect(titleFromSessionUpdatedEvent('ses-1', sessionUpdatedPayload())).toBe('Auto Title');
  });

  it('ignores another session', () => {
    expect(
      titleFromSessionUpdatedEvent('ses-1', sessionUpdatedPayload({ sessionId: 'ses-2' }))
    ).toBeUndefined();
  });

  it('ignores a blank or null title', () => {
    expect(
      titleFromSessionUpdatedEvent('ses-1', sessionUpdatedPayload({ title: null }))
    ).toBeUndefined();
    expect(
      titleFromSessionUpdatedEvent('ses-1', sessionUpdatedPayload({ title: '  ' }))
    ).toBeUndefined();
  });

  it('ignores the backend placeholder titles so a live event cannot repaint the machine string', () => {
    expect(
      titleFromSessionUpdatedEvent(
        'ses-1',
        sessionUpdatedPayload({ title: 'New session - 2026-09-22T01:09:45.623Z' })
      )
    ).toBeUndefined();
    expect(
      titleFromSessionUpdatedEvent(
        'ses-1',
        sessionUpdatedPayload({ title: 'Child session - 2026-09-22T01:09:45.623Z' })
      )
    ).toBeUndefined();
  });
});
