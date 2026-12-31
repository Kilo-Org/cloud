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

export type SessionRowLiveGlyphKind = 'idle' | 'running';
export type SessionRowLiveLabelKey = 'common.idle' | 'common.working';

/**
 * The single live-status presentation shared by the row glyph, the
 * screen-reader label, and the preview header. Any live row whose kind is not
 * `idle` — including an absent or unknown status — is presented as running.
 */
export function selectSessionRowLiveStatus(statusKind?: GlanceableStatusKind | null): {
  glyphKind: SessionRowLiveGlyphKind;
  labelKey: SessionRowLiveLabelKey;
} {
  return statusKind === 'idle'
    ? { glyphKind: 'idle', labelKey: 'common.idle' }
    : { glyphKind: 'running', labelKey: 'common.working' };
}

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
