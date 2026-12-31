import { type GlanceableStatusKind } from '@kilocode/app-shared/glanceable-agents-snapshot';

/**
 * The row-level status precedence shared by every session-row presentation
 * surface: the visible eyebrow, the screen-reader label, and the preview
 * header.
 *
 * Precedence: needsInput > scheduled > live > none.
 *
 * `scheduled` keys off the status kind rather than the live flag, so a stored
 * history row and an active scheduled session agree. Needs-input attention
 * always outranks scheduled and live, suppressing their labels.
 */
export type SessionRowStatusKind = 'needsInput' | 'scheduled' | 'live' | 'none';

export function selectSessionRowStatusKind(input: {
  needsInput: boolean;
  statusKind?: GlanceableStatusKind | null;
  live: boolean;
}): SessionRowStatusKind {
  if (input.needsInput) {
    return 'needsInput';
  }
  if (input.statusKind === 'scheduled') {
    return 'scheduled';
  }
  if (input.live) {
    return 'live';
  }
  return 'none';
}

export type SessionRowLivePresentation = {
  glyphKind: 'idle' | 'running';
  labelKey: 'common.idle' | 'common.working' | 'agents.sessionList.live';
};

/**
 * The single live-row status mapping shared by the row glyph, the spoken
 * label, and the preview header. A missing kind keeps the historical running
 * glyph and static LIVE word instead of guessing a working state.
 */
export function selectSessionRowLivePresentation(
  statusKind?: GlanceableStatusKind | null
): SessionRowLivePresentation {
  if (statusKind === 'idle') {
    return { glyphKind: 'idle', labelKey: 'common.idle' };
  }
  return {
    glyphKind: 'running',
    labelKey: statusKind != null ? 'common.working' : 'agents.sessionList.live',
  };
}
