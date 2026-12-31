import { isDefaultSessionTitle } from './session-live-summary';

/**
 * The user-facing title for a session, or undefined when the row carries no
 * name a person wrote. Surrounding whitespace is trimmed before the placeholder
 * check, so a padded creation title is treated as absent and a real title is
 * returned trimmed.
 */
export function sessionDisplayTitle(title: string | null | undefined): string | undefined {
  const trimmed = title?.trim();
  if (!trimmed || isDefaultSessionTitle(title)) {
    return undefined;
  }
  return trimmed;
}

/**
 * Longest session title carried by wire schemas, notification snapshots and summary fields.
 *
 * The bound counts UTF-16 code units, matching the slicing producers do. Runtime producers
 * shorten over-long stored titles to this bound rather than refusing snapshot generation.
 */
export const SESSION_TITLE_MAX_CHARS = 1024;

/**
 * A session title shortened to `SESSION_TITLE_MAX_CHARS` UTF-16 code units, never ending in a
 * lone high surrogate so the shortened value stays valid text.
 */
export function boundedSessionTitle(title: string): string {
  return title.slice(0, SESSION_TITLE_MAX_CHARS).replace(/[\uD800-\uDBFF]$/, '');
}
