import { kiloApiAccessToken } from '@/lib/auth/uts-api';
import { PROFILE_SCOPE } from '@/lib/auth/uts-config';
import { isUnauthorizedTrpcError } from '@/lib/auth/trpc-unauthorized';
import { trpcClient } from '@/lib/trpc';

import { type ActivityAuthTokenProvider } from './sink-registry';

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

/**
 * The token a delete would send now, or null when the delete cannot authorize.
 * A supplied provider scopes the read to the retiring grant during a teardown.
 */
export async function readUnregisterAuthToken(
  provider?: ActivityAuthTokenProvider
): Promise<string | null> {
  try {
    const token =
      provider === undefined
        ? await kiloApiAccessToken(PROFILE_SCOPE)
        : await provider(PROFILE_SCOPE);
    return token === null || token === refusedToken ? null : token;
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
  sessionId?: string,
  authProvider?: ActivityAuthTokenProvider
): Promise<string[]> {
  const teardownOptions =
    authProvider === undefined
      ? undefined
      : { context: { skipBatch: true, mobileActivityTeardown: authProvider } };
  const results = await Promise.all(
    tokens.map(async token => {
      try {
        let observed = observationFor(token, sessionId);
        if (observed.length === 0) {
          // A UTS delivery grant retires only the registration version it
          // names, and this process may not have observed every row: a restart
          // empties the map, and one device token names a row per followed
          // session. Read the current versions, so a token's cleanup retires
          // every row the server holds for it.
          const lookupInput = { activityTokens: [token] };
          const { activity } =
            teardownOptions === undefined
              ? await trpcClient.user.lookupDeliveryRegistrations.query(lookupInput)
              : await trpcClient.user.lookupDeliveryRegistrations.query(
                  lookupInput,
                  teardownOptions
                );
          observed = activity
            .filter(row => sessionId === undefined || row.sessionId === sessionId)
            .map(row => ({ id: row.id, updatedAt: row.updatedAt }));
          if (observed.length === 0) {
            // The server holds no row for it: already retired.
            for (const record of records) {
              record.delete(token);
            }
            return true;
          }
        }
        const deleteInput = { registrations: observed };
        const answer =
          teardownOptions === undefined
            ? await trpcClient.user.unregisterActivityToken.mutate(deleteInput)
            : await trpcClient.user.unregisterActivityToken.mutate(deleteInput, teardownOptions);
        /* A versioned delete answers `success: false` when the row moved since it was observed.
           The token stays for the retry; its observation is stale, so the retry reads the current
           version instead of sending the refused one again. */
        forgetObservations(token, sessionId);
        if (!answer.success) {
          return false;
        }
        for (const record of records) {
          record.delete(token);
        }
        return true;
      } catch (error) {
        noteUnregisterFailure(authToken, error);
        return false;
      }
    })
  );
  return tokens.filter((_token, index) => !results[index]);
}
