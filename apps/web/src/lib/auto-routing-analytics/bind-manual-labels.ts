import type { TurnGroupingInput } from './turn-grouping';

/** Internal caller boundary. Preserve usage; discard unverifiable label links. */
export function bindManualLabelsToBillingUser<
  T extends Pick<TurnGroupingInput, 'usage' | 'labelAttempts' | 'requestLabels'>,
>(rows: T): T {
  const users = new Map<string, string | null>();
  for (const row of rows.usage) {
    users.set(row.id, users.has(row.id) ? null : row.kiloUserId);
  }
  const attempts = new Map<string, (typeof rows.labelAttempts)[number] | null>();
  for (const attempt of rows.labelAttempts) {
    const previous = attempts.get(attempt.usageId);
    if (previous === null) continue;
    if (
      previous &&
      (previous.kiloUserId !== attempt.kiloUserId || previous.requestClaim !== attempt.requestClaim)
    ) {
      attempts.set(attempt.usageId, null);
    } else if (!previous) {
      attempts.set(attempt.usageId, attempt);
    }
  }
  const labelAttempts = [...attempts.values()].filter(
    (attempt): attempt is NonNullable<typeof attempt> =>
      attempt !== null && users.get(attempt.usageId) === attempt.kiloUserId
  );
  const keys = new Set(labelAttempts.map(a => JSON.stringify([a.kiloUserId, a.requestClaim])));
  const requestLabels = rows.requestLabels.filter(l =>
    keys.has(JSON.stringify([l.kiloUserId, l.requestClaim]))
  );
  return { ...rows, labelAttempts, requestLabels };
}
