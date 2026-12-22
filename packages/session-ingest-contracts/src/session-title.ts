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
