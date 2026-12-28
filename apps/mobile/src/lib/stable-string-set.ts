/**
 * Zero-dependency identity helpers for active-session membership.
 *
 * Routine active-session heartbeats replace the cached session array even when
 * no session joined or left. Consumers bind the derived id set into memoized
 * list renderers, so returning a fresh Set for identical membership would
 * re-render every visible history row. These helpers return the previous set
 * reference whenever the next membership is unchanged.
 */

/** Shared empty set so empty membership does not allocate per render. */
export const EMPTY_STRING_SET: ReadonlySet<string> = new Set<string>();

function sameStringSet(previous: ReadonlySet<string>, next: ReadonlySet<string>): boolean {
  if (previous === next) {
    return true;
  }
  if (previous.size !== next.size) {
    return false;
  }
  for (const id of previous) {
    if (!next.has(id)) {
      return false;
    }
  }
  return true;
}

/**
 * Return `previous` when `next` has the same string membership (regardless of
 * insertion order, including empty sets); otherwise return `next`.
 */
export function stabilizeStringSet(
  previous: ReadonlySet<string> | undefined,
  next: ReadonlySet<string>
): ReadonlySet<string> {
  if (previous && sameStringSet(previous, next)) {
    return previous;
  }
  return next;
}

/**
 * Build a stable id set from an iterable of session ids. Duplicate ids collapse
 * without hiding a departed id, and unchanged empty or single-element
 * membership reuses `previous` without allocating a candidate set.
 */
export function stabilizeSessionIdSet(
  previous: ReadonlySet<string> | undefined,
  ids: Iterable<string>
): ReadonlySet<string> {
  const list = Array.isArray(ids) ? (ids as readonly string[]) : [...ids];
  if (list.length === 0) {
    return previous?.size === 0 ? previous : EMPTY_STRING_SET;
  }
  if (previous?.size === 1) {
    const only = previous.values().next().value;
    let unchanged = true;
    for (const id of list) {
      if (id !== only) {
        unchanged = false;
        break;
      }
    }
    if (unchanged) {
      return previous;
    }
  }
  const next = new Set<string>();
  if (!previous) {
    for (const id of list) {
      next.add(id);
    }
    return next;
  }
  let allKnown = true;
  for (const id of list) {
    next.add(id);
    if (!previous.has(id)) {
      allKnown = false;
    }
  }
  if (allKnown && next.size === previous.size) {
    return previous;
  }
  return next;
}
