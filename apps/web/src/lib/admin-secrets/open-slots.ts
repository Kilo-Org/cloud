/**
 * Ids of the loaded requests that no longer await their write: revoked, expired, claimed
 * or settled. A slot token cached for one of them can never be spent again.
 */
export function settledRequestIds(
  requests: ReadonlyArray<{ id: string; status: string }>
): ReadonlySet<string> {
  return new Set(
    requests.filter(request => request.status !== 'approved_awaiting_write').map(r => r.id)
  );
}

/**
 * Drops cached blind-write slots whose request has settled. A slot whose request is not
 * loaded (a later page) stays: absence is not evidence. Returns `slots` itself when nothing
 * was dropped, so a React state update bails out.
 */
export function pruneSettledSlots<T>(
  slots: Record<string, T>,
  settled: ReadonlySet<string>
): Record<string, T> {
  if (!Object.keys(slots).some(id => settled.has(id))) return slots;
  return Object.fromEntries(Object.entries(slots).filter(([id]) => !settled.has(id)));
}
