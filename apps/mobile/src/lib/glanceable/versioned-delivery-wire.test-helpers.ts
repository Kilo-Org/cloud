/**
 * A versioned activity-registration wire for suites that assert which rows a
 * cleanup removes. Every looked-up token owns a scope row and one row per known
 * session; a retire of a token's scope row (no session selector) reports one
 * whole-token removal `{ token }`, and a retire of only session rows reports
 * `{ token, sessionId }` per session. `remove` answering a rejection keeps
 * those rows, which the wire reports as pending.
 */
type Removal = { token: string; sessionId?: string };
type Version = { id: string; updatedAt: string };

const UPDATED_AT = '1';

function rowId(token: string, sessionId: string | null): string {
  return JSON.stringify([token, sessionId]);
}

function parseRowId(id: string): [string, string | null] {
  const parsed: unknown = JSON.parse(id);
  if (
    Array.isArray(parsed) &&
    typeof parsed[0] === 'string' &&
    (parsed[1] === null || typeof parsed[1] === 'string')
  ) {
    return [parsed[0], parsed[1]];
  }
  throw new Error(`Unknown registration ${id}`);
}

export function versionedDeliveryWire(
  remove: (input: Removal) => Promise<unknown>,
  sessions: () => readonly string[] = () => []
) {
  return {
    lookupDeliveryRegistrations: {
      async query(input: { activityTokens?: string[] }) {
        await Promise.resolve();
        return {
          expo: null,
          activity: (input.activityTokens ?? []).flatMap(token =>
            [null, ...sessions()].map(sessionId => ({
              id: rowId(token, sessionId),
              updatedAt: UPDATED_AT,
              token,
              sessionId,
            }))
          ),
        };
      },
    },
    unregisterActivityToken: {
      async mutate(input: { registrations: Version[] }) {
        const byToken = new Map<string, { ids: string[]; sessions: (string | null)[] }>();
        for (const { id } of input.registrations) {
          const [token, sessionId] = parseRowId(id);
          const entry = byToken.get(token) ?? { ids: [], sessions: [] };
          entry.ids.push(id);
          entry.sessions.push(sessionId);
          byToken.set(token, entry);
        }
        const pending: string[] = [];
        await Promise.all(
          [...byToken].map(async ([token, entry]) => {
            const removals: Removal[] = entry.sessions.includes(null)
              ? [{ token }]
              : entry.sessions.flatMap(sessionId =>
                  sessionId === null ? [] : [{ token, sessionId }]
                );
            const settled = await Promise.allSettled(removals.map(async removal => remove(removal)));
            if (settled.some(outcome => outcome.status === 'rejected')) {
              pending.push(...entry.ids);
            }
          })
        );
        return { success: pending.length === 0, pendingRegistrationIds: pending };
      },
    },
  };
}
