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

/** Every observed version of `token`: the session's own row, or all of them for a scope cleanup. */
function observationsFor(token: string, sessionId: string | undefined): ObservedRegistration[] {
  if (sessionId !== undefined) {
    const exact = observedRegistrations.get(observationKey(token, sessionId));
    return exact === undefined ? [] : [exact];
  }
  const prefix = `${token}\u0000`;
  return [...observedRegistrations.entries()]
    .filter(([key]) => key.startsWith(prefix))
    .map(([, registration]) => registration);
}

/** Forgets the versions a successful delete retired. */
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
    const token = await kiloApiAccessToken(PROFILE_SCOPE);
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
  sessionId?: string
): Promise<string[]> {
  const results = await Promise.all(
    tokens.map(async token => {
      try {
        /* A scope teardown must ask the server for every registration the token owns: an in-memory
           observation can be partial after a restart or a lost upsert response, and the shared
           Android token names both the aggregate and per-session rows. A single-session delete can
           trust its exact observation, because (token, session_id) is unique on the server. */
        let observed = sessionId === undefined ? [] : observationsFor(token, sessionId);
        if (observed.length === 0) {
          // A restart empties the observation map, and a UTS delivery grant
          // retires only the registration version it names: read the current
          // versions for this token (and session, when one is named) first.
          const { activity } = await trpcClient.user.lookupDeliveryRegistrations.query({
            activityTokens: [token],
          });
          observed = activity
            .filter(row => sessionId === undefined || row.sessionId === sessionId)
            .map(row => ({ id: row.id, updatedAt: row.updatedAt }));
          if (observed.length === 0) {
            // The server holds no row for it: already retired.
            forgetObservations(token, sessionId);
            for (const record of records) {
              record.delete(token);
            }
            return true;
          }
        }
        const answer = await trpcClient.user.unregisterActivityToken.mutate({
          registrations: observed,
        });
        /* A versioned delete answers `success: false` when the row moved since it was observed.
           The token and its observation stay, so the caller keeps it for the reconciliation retry
           that reads the current version. */
        if (!answer.success) {
          return false;
        }
        forgetObservations(token, sessionId);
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
