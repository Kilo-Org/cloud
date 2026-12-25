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
function observationFor(
  token: string,
  sessionId: string | undefined
): ObservedRegistration | undefined {
  if (sessionId === undefined || observedRegistrations.size === 0) {
    return undefined;
  }
  return observedRegistrations.get(observationKey(token, sessionId));
}

/** Forgets the versions a delete retired, or was refused for. */
function forgetObservations(token: string, sessionId: string | undefined): void {
  if (observedRegistrations.size === 0) {
    return;
  }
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

// The lookup procedure accepts at most 100 tokens per request.
const ACTIVITY_LOOKUP_CHUNK_SIZE = 100;
// The unregister procedure accepts at most MAX_ACTIVITY_TOKENS_PER_USER (200) registrations.
const ACTIVITY_UNREGISTER_CHUNK_SIZE = 200;

const APNS_DEVICE_TOKEN_PATTERN = /^[a-fA-F0-9]{32,512}$/;

/** The row's token may be canonicalized by the server, so match it the same way. */
function canonicalActivityToken(token: string): string {
  return token.length >= 32 && token.length <= 512 && APNS_DEVICE_TOKEN_PATTERN.test(token)
    ? token.toLowerCase()
    : token;
}

type DeleteContext = {
  authToken: string;
  sessionId: string | undefined;
  observedByToken: Map<string, ObservedRegistration[]>;
  failedTokens: Set<string>;
};

type UnregisterChunk = {
  registrations: ObservedRegistration[];
  owners: string[];
};

function appendObservedRow(
  observedByToken: Map<string, ObservedRegistration[]>,
  owner: string,
  registration: ObservedRegistration
): void {
  const rows = observedByToken.get(owner);
  if (rows === undefined) {
    observedByToken.set(owner, [registration]);
  } else {
    rows.push(registration);
  }
}

type LookupActivityRow = {
  id: string;
  updatedAt: string;
  token: string;
  sessionId: string | null;
};

function recordLookedUpRows(
  chunk: readonly string[],
  activity: readonly LookupActivityRow[],
  context: DeleteContext
): void {
  const ownersByToken = new Map<string, string>();
  let extraOwners: Map<string, string[]> | undefined = undefined;
  for (const token of chunk) {
    const key = canonicalActivityToken(token);
    if (!ownersByToken.has(key)) {
      ownersByToken.set(key, token);
    } else {
      extraOwners ??= new Map();
      const extras = extraOwners.get(key);
      if (extras === undefined) {
        extraOwners.set(key, [token]);
      } else {
        extras.push(token);
      }
    }
  }
  for (const row of activity) {
    if (context.sessionId === undefined || row.sessionId === context.sessionId) {
      const key = ownersByToken.has(row.token) ? row.token : canonicalActivityToken(row.token);
      const owner = ownersByToken.get(key);
      if (owner !== undefined) {
        const registration: ObservedRegistration = { id: row.id, updatedAt: row.updatedAt };
        appendObservedRow(context.observedByToken, owner, registration);
        for (const token of extraOwners?.get(key) ?? []) {
          appendObservedRow(context.observedByToken, token, registration);
        }
      }
    }
  }
}

async function lookupActivityChunk(chunk: string[], context: DeleteContext): Promise<void> {
  try {
    const { activity } = await trpcClient.user.lookupDeliveryRegistrations.query({
      activityTokens: chunk,
    });
    recordLookedUpRows(chunk, activity, context);
  } catch (error) {
    noteUnregisterFailure(context.authToken, error);
    for (const token of chunk) {
      context.failedTokens.add(token);
    }
  }
}

function retainUnregisterFailures(
  pending: readonly string[] | undefined,
  chunk: UnregisterChunk,
  failedTokens: Set<string>
): void {
  if (pending !== undefined && pending.length > 0) {
    const pendingIds = new Set(pending);
    for (const [index, registration] of chunk.registrations.entries()) {
      const owner = chunk.owners[index];
      if (owner !== undefined && pendingIds.has(registration.id)) {
        failedTokens.add(owner);
      }
    }
    return;
  }
  for (const token of chunk.owners) {
    failedTokens.add(token);
  }
}

async function unregisterActivityChunk(
  chunk: UnregisterChunk,
  context: DeleteContext
): Promise<void> {
  try {
    const answer = await trpcClient.user.unregisterActivityToken.mutate({
      registrations: chunk.registrations,
    });
    /* A versioned delete answers `success: false` when a row moved since it
       was observed. The attempted tokens' observations are stale, so a retry
       reads the current versions instead of sending the refused ones again. */
    if (observedRegistrations.size > 0) {
      let previous: string | null = null;
      for (const token of chunk.owners) {
        if (token !== previous) {
          forgetObservations(token, context.sessionId);
          previous = token;
        }
      }
    }
    if (!answer.success) {
      const pending =
        'pendingRegistrationIds' in answer ? answer.pendingRegistrationIds : undefined;
      retainUnregisterFailures(pending, chunk, context.failedTokens);
    }
  } catch (error) {
    noteUnregisterFailure(context.authToken, error);
    for (const token of chunk.owners) {
      context.failedTokens.add(token);
    }
  }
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
  if (tokens.length === 0) {
    return [];
  }
  const uniqueTokens = tokens.length === 1 ? tokens : [...new Set(tokens)];
  const observedByToken = new Map<string, ObservedRegistration[]>();
  const tokensToLookUp: string[] = [];
  for (const token of uniqueTokens) {
    const observed = observationFor(token, sessionId);
    if (observed !== undefined) {
      observedByToken.set(token, [observed]);
    } else {
      tokensToLookUp.push(token);
    }
  }
  const failedTokens = new Set<string>();
  const context: DeleteContext = { authToken, sessionId, observedByToken, failedTokens };
  // A UTS delivery grant retires only the registration version it names, and
  // this process may not have observed every row: a restart empties the map,
  // and one device token names a row per followed session. Read the current
  // versions in batches, so a token's cleanup retires every row the server
  // holds for it.
  if (tokensToLookUp.length > 0) {
    const lookupPromises: Promise<void>[] = [];
    for (let start = 0; start < tokensToLookUp.length; start += ACTIVITY_LOOKUP_CHUNK_SIZE) {
      lookupPromises.push(
        lookupActivityChunk(
          tokensToLookUp.slice(start, start + ACTIVITY_LOOKUP_CHUNK_SIZE),
          context
        )
      );
    }
    await Promise.all(lookupPromises);
  }
  const registrations: ObservedRegistration[] = [];
  const registrationOwners: string[] = [];
  for (const token of uniqueTokens) {
    const rows = observedByToken.get(token);
    if (rows !== undefined) {
      for (const registration of rows) {
        registrations.push(registration);
        registrationOwners.push(token);
      }
    }
  }
  if (registrations.length > 0) {
    const unregisterPromises: Promise<void>[] = [];
    for (let start = 0; start < registrations.length; start += ACTIVITY_UNREGISTER_CHUNK_SIZE) {
      const end = start + ACTIVITY_UNREGISTER_CHUNK_SIZE;
      unregisterPromises.push(
        unregisterActivityChunk(
          {
            registrations: registrations.slice(start, end),
            owners: registrationOwners.slice(start, end),
          },
          context
        )
      );
    }
    await Promise.all(unregisterPromises);
  }
  for (const record of records) {
    for (const token of uniqueTokens) {
      if (failedTokens.size === 0 || !failedTokens.has(token)) {
        record.delete(token);
      }
    }
  }
  return failedTokens.size === 0 ? [] : tokens.filter(token => failedTokens.has(token));
}
