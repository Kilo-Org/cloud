/**
 * Default session title formatting and detection.
 *
 * The isolated wrapper build cannot resolve `@kilocode/session-ingest-contracts`,
 * so the contract is mirrored here. `default-session-title.parity.test.ts` keeps
 * this copy equal to the canonical package.
 */

/**
 * The title the backend seeds at creation: `New session - <ISO>` for a root
 * session and `Child session - <ISO>` for a child.
 */
const DEFAULT_SESSION_TITLE_PREFIXES = {
  root: 'New session - ',
  child: 'Child session - ',
} as const;

export type DefaultSessionTitleKind = keyof typeof DEFAULT_SESSION_TITLE_PREFIXES;

const DEFAULT_SESSION_TITLE_PREFIX_PATTERN = Object.values(DEFAULT_SESSION_TITLE_PREFIXES)
  .map(prefix => prefix.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&'))
  .join('|');

export const DEFAULT_SESSION_TITLE_PATTERN = new RegExp(
  `^(${DEFAULT_SESSION_TITLE_PREFIX_PATTERN})\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}\\.\\d{3}Z$`
);

/**
 * The creation placeholder title for a new session, derived from the same
 * prefix table the detector reads.
 */
export function formatDefaultSessionTitle(
  kind: DefaultSessionTitleKind = 'root',
  now: Date | number = new Date()
): string {
  const date = now instanceof Date ? now : new Date(now);
  return `${DEFAULT_SESSION_TITLE_PREFIXES[kind]}${date.toISOString()}`;
}

/** Whether the title is still the creation placeholder, or missing entirely. */
export function isDefaultSessionTitle(title: string | null | undefined): boolean {
  if (title == null) return true;
  const trimmed = title.trim();
  return trimmed.length === 0 || DEFAULT_SESSION_TITLE_PATTERN.test(trimmed);
}
