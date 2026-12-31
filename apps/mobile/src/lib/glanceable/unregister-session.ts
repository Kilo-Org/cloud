/* eslint-disable max-lines -- batched teardown keeps request limits and per-token reconciliation together */
import { canonicalizeApnsDeviceToken } from '@kilocode/notifications/schemas';
import { kiloApiAccessToken } from '@/lib/auth/uts-api';
import { PROFILE_SCOPE } from '@/lib/auth/uts-config';
import { isUnauthorizedTrpcError } from '@/lib/auth/trpc-unauthorized';
import { trpcClient } from '@/lib/trpc';

/**
 * Session gate for activity-token deletes. The server deletes a row only for
 * the authenticated owner, so a delete without a session (signed out, or the
 * sign-in teardown window) or with a token the server already refused can only
 * answer 401. The caller keeps its tokens for the next authorized cleanup
 * instead of sending a call that cannot succeed.
 */

// The access token the server refused (context-level 401) for a delete. A
// refresh or a sign-in publishes a different token, which lifts the block.
let refusedToken: string | null = null;

/** The row a registration answered for one token: the exact version a delete may retire. */
export type ObservedRegistration = { id: string; updatedAt: string };

/**
 * One Android device shares its push token across every session it follows, so a token names one
 * row per session. The observation is keyed by both: a delete that retires one session's row must
 * not speak for another session's.
 */
function observationKey(token: string, sessionId: string | undefined): string {
  return `${token}\u0000${sessionId ?? ''}`;
}

const observedRegistrations = new Map<string, ObservedRegistration>();

/**
 * Record the registration row the server answered, so a later delete names the version it
 * observed instead of the token form a UTS delivery grant may not use.
 */
export function noteObservedRegistration(
  token: string,
  sessionId: string | undefined,
  registration: ObservedRegistration | undefined
): void {
  if (registration !== undefined) {
    observedRegistrations.set(observationKey(token, sessionId), registration);
  }
}

/** A registration version as it is persisted beside the token it belongs to. */
export type ObservedRegistrationVersion = {
  token: string;
  sessionId: string | null;
  id: string;
  updatedAt: string;
};

/**
 * The versions observed for `tokens`, keyed back to their token and session. The logout record
 * persists them so a retry names the exact row this grant may retire, even after a restart.
 */
export function observedRegistrationVersions(
  tokens: readonly string[]
): ObservedRegistrationVersion[] {
  const versions: ObservedRegistrationVersion[] = [];
  for (const token of tokens) {
    const prefix = `${token}\u0000`;
    for (const [key, registration] of observedRegistrations.entries()) {
      if (key.startsWith(prefix)) {
        const sessionId = key.slice(prefix.length);
        versions.push({
          token,
          sessionId: sessionId === '' ? null : sessionId,
          ...registration,
        });
      }
    }
  }
  return versions;
}

/**
 * The observed version of one session's row. A cleanup of the whole token names no session, and the
 * observations of this process may cover only some of its rows, so it answers none.
 */
function observationFor(token: string, sessionId: string | undefined): ObservedRegistration[] {
  if (sessionId === undefined) {
    return [];
  }
  const exact = observedRegistrations.get(observationKey(token, sessionId));
  return exact === undefined ? [] : [exact];
}

/** Forgets the versions a delete retired, or was refused for. */
function forgetObservations(token: string, sessionId: string | undefined): void {
  if (sessionId !== undefined) {
    observedRegistrations.delete(observationKey(token, sessionId));
    return;
  }
  const prefix = `${token}\u0000`;
  const retired: string[] = [];
  for (const key of observedRegistrations.keys()) {
    if (key.startsWith(prefix)) {
      retired.push(key);
    }
  }
  for (const key of retired) {
    observedRegistrations.delete(key);
  }
}

/** The token a delete would send now, or null when the delete cannot authorize. */
export async function readUnregisterAuthToken(): Promise<string | null> {
  try {
    const token = await kiloApiAccessToken(PROFILE_SCOPE, undefined, {
      allowSignOutTeardown: true,
    });
    return token === refusedToken ? null : token;
  } catch {
    // A missing grant or a locked keychain cannot supply a token now; a later cleanup retries.
    return null;
  }
}

/** Blocks further deletes with `token` when the server refused its session. */
function noteUnregisterFailure(token: string, error: unknown): void {
  if (isUnauthorizedTrpcError(error)) {
    refusedToken = token;
  }
}

export function _resetUnregisterSessionForTests(): void {
  refusedToken = null;
  observedRegistrations.clear();
}

/** Every token in the given record sets, once, in first-seen order. */
export function unionTokens(records: readonly Set<string>[]): string[] {
  const merged = new Set<string>();
  for (const record of records) {
    for (const token of record) {
      merged.add(token);
    }
  }
  return [...merged];
}

/** The server's per-request limits for the batched lookup and versioned delete. */
export const LOOKUP_TOKENS_PER_REQUEST = 100;
export const REGISTRATIONS_PER_REQUEST = 200;

export function chunk<T>(items: readonly T[], size: number): T[][] {
  const chunks: T[][] = [];
  for (let start = 0; start < items.length; start += size) {
    chunks.push(items.slice(start, start + size));
  }
  return chunks;
}

type Registration = {
  id: string;
  updatedAt: string;
  owners: Set<string>;
  conflict: boolean;
};

type LookupRow = {
  id: string;
  updatedAt: string;
  token: string;
  sessionId?: string | null;
};

function registrationsByToken(
  chunkTokens: readonly string[],
  activity: readonly LookupRow[],
  sessionIdForToken?: (token: string) => string | undefined
): Map<string, ObservedRegistration[]> {
  const tokensByCanonical = new Map<string, string[]>();
  for (const token of chunkTokens) {
    const canonical = canonicalizeApnsDeviceToken(token);
    const matches = tokensByCanonical.get(canonical);
    if (matches === undefined) {
      tokensByCanonical.set(canonical, [token]);
    } else {
      matches.push(token);
    }
  }
  const rowsByToken = new Map<string, ObservedRegistration[]>(
    chunkTokens.map(token => [token, []])
  );
  for (const row of activity) {
    const matches = tokensByCanonical.get(canonicalizeApnsDeviceToken(row.token));
    if (matches !== undefined) {
      const registration = { id: row.id, updatedAt: row.updatedAt };
      for (const token of matches) {
        const sessionId = sessionIdForToken?.(token);
        if (sessionId === undefined || row.sessionId === sessionId) {
          rowsByToken.get(token)?.push(registration);
        }
      }
    }
  }
  return rowsByToken;
}

export type RegistrationDeleteTarget = { id: string; updatedAt: string };

export type DeleteActivityRegistrationChunksOptions<
  T extends RegistrationDeleteTarget = RegistrationDeleteTarget,
> = {
  beforeChunk?: () => boolean;
  onSettled?: (chunkRegistrations: readonly T[]) => void;
  onError?: (error: unknown, chunkRegistrations: readonly T[]) => void;
};

/** Delete registration rows in at-most-200-registration chunks, returning unconfirmed and pending ids. */
export async function deleteActivityRegistrationChunks<T extends RegistrationDeleteTarget>(
  registrations: readonly T[],
  options: DeleteActivityRegistrationChunksOptions<T> = {}
): Promise<{ outstandingIds: Set<string>; reportedPendingIds: Set<string> }> {
  const outstandingIds = new Set(registrations.map(registration => registration.id));
  const reportedPendingIds = new Set<string>();
  function retireChunk(
    answer: { success: boolean; pendingRegistrationIds?: string[] },
    chunkIds: ReadonlySet<string>
  ): void {
    if (answer.success) {
      for (const id of chunkIds) {
        outstandingIds.delete(id);
      }
      return;
    }
    const pendingIds = Array.isArray(answer.pendingRegistrationIds)
      ? answer.pendingRegistrationIds
      : null;
    if (!pendingIds?.every(id => chunkIds.has(id))) {
      return;
    }
    const pending = new Set(pendingIds);
    for (const id of chunkIds) {
      if (pending.has(id)) {
        reportedPendingIds.add(id);
      } else {
        outstandingIds.delete(id);
      }
    }
  }
  for (const chunkRegistrations of chunk(registrations, REGISTRATIONS_PER_REQUEST)) {
    if (options.beforeChunk && !options.beforeChunk()) {
      break;
    }
    const chunkIds = new Set(chunkRegistrations.map(registration => registration.id));
    try {
      // eslint-disable-next-line no-await-in-loop -- bounded chunks retire tokens in input order
      const answer = await trpcClient.user.unregisterActivityToken.mutate({
        registrations: chunkRegistrations.map(({ id, updatedAt }) => ({ id, updatedAt })),
      });
      options.onSettled?.(chunkRegistrations);
      retireChunk(answer, chunkIds);
    } catch (error) {
      options.onError?.(error, chunkRegistrations);
    }
  }
  return { outstandingIds, reportedPendingIds };
}

type ActivityTokenSessionIds = string | ReadonlyMap<string, string>;

function sessionIdFor(
  sessionIds: ActivityTokenSessionIds | undefined,
  token: string
): string | undefined {
  // oxlint-disable-next-line anti-slop/no-runtime-typeof -- the public boundary accepts a shared session id or a per-token map; the union has no discriminant
  if (typeof sessionIds === 'string') {
    return sessionIds;
  }
  return sessionIds?.get(token);
}

/**
 * Delete each token for the authenticated owner and drop every deleted token
 * from the given record sets. Returns the tokens whose delete failed, so the
 * caller keeps them for a later cleanup.
 */
// eslint-disable-next-line max-params -- the token, the session gate, and the record sets a delete reconciles
export async function deleteActivityTokens(
  tokens: readonly string[],
  authToken: string,
  records: readonly Set<string>[],
  sessionIds?: ActivityTokenSessionIds
): Promise<string[]> {
  const uniqueTokens = [...new Set(tokens)];
  const sessionIdForToken =
    sessionIds === undefined ? undefined : (token: string) => sessionIdFor(sessionIds, token);
  const failed = new Set<string>();
  const retired = new Set<string>();
  const removeToken = (token: string): void => {
    for (const record of records) {
      record.delete(token);
    }
  };

  const observed = new Map<string, ObservedRegistration[]>();
  const lookupTokens: string[] = [];
  for (const token of uniqueTokens) {
    const versions = observationFor(token, sessionIdForToken?.(token));
    if (versions.length > 0) {
      observed.set(token, versions);
    } else {
      lookupTokens.push(token);
    }
  }

  const lookedUp = new Map<string, ObservedRegistration[]>();
  for (const chunkTokens of chunk(lookupTokens, LOOKUP_TOKENS_PER_REQUEST)) {
    try {
      // A UTS delivery grant retires only the registration version it names,
      // and this process may not have observed every row: a restart empties
      // the map, and one device token names a row per followed session. Read
      // the current versions, so a token's cleanup retires every row the
      // server holds for it.
      // eslint-disable-next-line no-await-in-loop -- bounded chunks keep request order deterministic
      const { activity } = await trpcClient.user.lookupDeliveryRegistrations.query({
        activityTokens: [...chunkTokens],
      });
      const rowsByToken = registrationsByToken(chunkTokens, activity, sessionIdForToken);
      for (const token of chunkTokens) {
        const rows = rowsByToken.get(token) ?? [];
        if (rows.length === 0) {
          // The server holds no row for it: already retired.
          removeToken(token);
          retired.add(token);
        } else {
          lookedUp.set(token, rows);
        }
      }
    } catch (error) {
      noteUnregisterFailure(authToken, error);
      for (const token of chunkTokens) {
        failed.add(token);
      }
    }
  }

  /* A token may name one row per followed session, and an APNs token may come
     back in another spelling of the same hex value. Reconcile rows back to
     every matching input token, deduplicating identical registrations. */
  const registrationsById = new Map<string, Registration>();
  for (const token of uniqueTokens) {
    if (!failed.has(token) && !retired.has(token)) {
      for (const row of observed.get(token) ?? lookedUp.get(token) ?? []) {
        const existing = registrationsById.get(row.id);
        if (existing === undefined) {
          registrationsById.set(row.id, {
            id: row.id,
            updatedAt: row.updatedAt,
            owners: new Set([token]),
            conflict: false,
          });
        } else {
          existing.conflict = existing.conflict || existing.updatedAt !== row.updatedAt;
          existing.owners.add(token);
        }
      }
    }
  }
  for (const registration of registrationsById.values()) {
    if (registration.conflict) {
      for (const token of registration.owners) {
        failed.add(token);
      }
    }
  }

  const registrations: Registration[] = [];
  const seenIds = new Set<string>();
  for (const token of uniqueTokens) {
    if (!failed.has(token) && !retired.has(token)) {
      for (const row of observed.get(token) ?? lookedUp.get(token) ?? []) {
        const registration = registrationsById.get(row.id);
        if (registration !== undefined && !registration.conflict && !seenIds.has(registration.id)) {
          seenIds.add(registration.id);
          registrations.push(registration);
        }
      }
    }
  }

  // Each token stays outstanding until every one of its registrations is confirmed retired.
  const { outstandingIds } = await deleteActivityRegistrationChunks(registrations, {
    onSettled: chunkRegistrations => {
      const affectedTokens = new Set<string>();
      for (const registration of chunkRegistrations) {
        for (const owner of registration.owners) {
          affectedTokens.add(owner);
        }
      }
      /* A versioned delete answers `success: false` when rows moved since they
         were observed. The affected tokens' observations are stale, so a retry
         reads the current versions instead of sending the refused ones again. */
      for (const token of affectedTokens) {
        forgetObservations(token, sessionIdForToken?.(token));
      }
    },
    onError: error => {
      // A failed mutation leaves its affected tokens outstanding and keeps observations.
      noteUnregisterFailure(authToken, error);
    },
  });
  const outstandingTokens = new Set<string>();
  for (const registration of registrations) {
    if (outstandingIds.has(registration.id)) {
      for (const token of registration.owners) {
        outstandingTokens.add(token);
      }
    }
  }

  for (const token of uniqueTokens) {
    if (!failed.has(token) && !retired.has(token)) {
      if (outstandingTokens.has(token)) {
        failed.add(token);
      } else {
        removeToken(token);
        retired.add(token);
      }
    }
  }

  return tokens.filter(token => failed.has(token));
}
