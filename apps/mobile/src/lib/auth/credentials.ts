/* eslint-disable max-lines -- refresh refusal, rotation and legacy persistence share one credential owner */
import * as SecureStore from 'expo-secure-store';

import { API_BASE_URL } from '@/lib/config';
import { currentAuthEpoch, isCurrentAuthEpoch } from '@/lib/auth/auth-epoch';
import {
  classifyAuthResponse,
  reportAuthTerminalFailure,
  UserBlockRefusalBodySchema,
} from '@/lib/auth/auth-response-class';
import { parseTokenPair } from '@/lib/auth/native-auth-contract';
import {
  readStoredValueRetryingNull,
  readStoredValueWithRetry,
} from '@/lib/auth/secure-store-read';
import { deleteStoredValue, writeStoredValue } from '@/lib/auth/secure-store-value';
import {
  getActiveToken,
  hasReconnectLegacyOwner,
  isSignOutTeardownActive,
  setActiveToken,
} from '@/lib/auth/token-owner';
import { sendRefreshRequest } from '@/lib/auth/refresh-request';
import { MOBILE_USES_UTS } from '@/lib/auth/token-issuer';
import { getRetiredLegacyRecordKey } from '@/lib/auth/legacy-retirement';
import { chainSave } from '@/lib/hooks/save-chain';
import { isProtectedDataAvailable } from '@/lib/protected-data';
import { AUTH_TOKEN_KEY, REFRESH_TOKEN_KEY, TOKEN_EXPIRES_AT_KEY } from '@/lib/storage-keys';
import { CONTROL_PLANE_DEADLINE_MS, withDeadline } from '@kilocode/event-service';

// Apple `kSecAttrAccessibleWhenUnlockedThisDeviceOnly` is not in iCloud or
// iTunes backup and does not migrate to a new device. Pin every bearer-token
// write and delete to it so credentials never follow a device restore.
export const IOS_BEARER_SECURE_STORE_OPTIONS = {
  keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY,
};

/**
 * Credential persistence and refresh rotation, with no React dependency.
 *
 * Split out of `auth-context.tsx` so the modules that need only the token
 * lifecycle — `trpc.ts` and `exchange-legacy-token.ts` — do not import the
 * provider. Those imports formed two require cycles
 * (auth-context -> exchange-legacy-token -> auth-context, and
 * auth-context -> logout-cleanup -> trpc -> auth-context) that survived only
 * because every use sat inside a function body.
 */

// Single-flight refresh lock. Only the first caller initiates the rotation;
// concurrent callers await the same promise.
let refreshPromise: Promise<RefreshOutcome> | null = null;

/**
 * The answer to one refresh attempt, tagged by the one state it is in. A caller
 * switches on `kind`; no state is spelled as optional flags on another, so a
 * combination such as "refused and unreadable" cannot be constructed.
 */
type RefreshSuccess = {
  kind: 'ok';
  token: string;
  refreshToken: string;
  expiresIn: number;
  /** The session that asked. A handler publishes the pair only while this is
   *  still the current epoch: the epoch can move while the rotation awaits. */
  sessionVersion: number;
};
/** The server refused the stored pair: the session that owned it is over. */
type RefreshRefused = {
  kind: 'refused';
  /** The session that owned the refusal. A handler must drop the refusal when
   *  this is no longer the current epoch: the epoch can move while the clear
   *  awaits, and signing out then would tear down the newer session. */
  sessionVersion: number;
  /** True when the 401 body named `USER_BLOCKED`: the session ended because
   *  the account is blocked, so the sign-out it drives can explain why. */
  userBlocked?: boolean;
};
/**
 * A failure the next attempt can recover from: the stored set is untouched, or
 * a rotation advanced it partway or fully to the pair the server just issued
 * before a later key write failed. One such failure always leaves a refresh
 * token the next attempt can present: the issued replacement, which was never
 * consumed, or the previous one, which the server recovers once inside its
 * lost-rotation grace. A second failure that keeps the previous token uses that
 * recovery up, and the server's reuse protection then ends the session — the
 * outcome left when the device cannot store a replacement.
 */
type RefreshTransient = {
  kind: 'transient';
  /** The server's own back-off from a 429/503 `Retry-After`, when it sent one. */
  retryAfterMs?: number;
};
/** The session moved or sign-out began while the rotation awaited. */
type RefreshSuperseded = { kind: 'superseded' };
/**
 * The refresh-token read spent its whole budget on `null` and no member of the
 * credential set is present: there is no session to renew. Never a refusal —
 * a null member is not a signed-out session, so the caller must not sign out.
 */
type RefreshUnreadable = { kind: 'unreadable' };
/**
 * The credential set holds a member but no refresh token, and the read that
 * found this was reliable (the device was unlocked, so the null is an absence,
 * not a refused read): the set can never rotate. Once the server refuses the
 * token nothing can renew it, so the caller ends the session — once — instead
 * of retrying a rotation that has no credential to present.
 */
type RefreshUnrenewable = {
  kind: 'unrenewable';
  /** The session that owned the read. A handler drops this outcome once the
   *  epoch has moved: the set it describes no longer belongs to the person. */
  sessionVersion: number;
};
export type RefreshOutcome =
  | RefreshSuccess
  | RefreshRefused
  | RefreshTransient
  | RefreshSuperseded
  | RefreshUnreadable
  | RefreshUnrenewable;

/**
 * The refusal that cleared the stored pair, kept for the session that owned it.
 *
 * Several callers rotate and discard the outcome (the request-header rotation,
 * the native remote credential, the glanceable approve). The clear leaves the
 * next refresh nothing to present, so it answers `unreadable`, and a 401 that
 * follows would otherwise leave a signed-in surface on a dead token. A newer
 * sign-in or sign-out moves the epoch, which retires the record.
 */
let recordedRefusal: RefreshRefused | null = null;

let reconnectRefusedEpoch: number | undefined = undefined;

export function isLegacyReconnectRefused(epoch: number): boolean {
  return reconnectRefusedEpoch === epoch;
}

/**
 * The outcome a handler that ends sessions acts on: an `unreadable` refresh in
 * the session whose pair a refusal already cleared is that refusal.
 */
export function withRecordedRefusal(outcome: RefreshOutcome): RefreshOutcome {
  if (
    outcome.kind === 'unreadable' &&
    recordedRefusal !== null &&
    isCurrentAuthEpoch(recordedRefusal.sessionVersion)
  ) {
    return recordedRefusal;
  }
  return outcome;
}

// The one refresh route. Named so the classification fingerprints and the
// request path can never drift apart.
const REFRESH_PATH = '/api/auth/native/refresh';

// Proactive refresh window: refresh when the token expires within 5 minutes.
export const REFRESH_MARGIN_MS = 5 * 60 * 1000;

/** Serializes every credential write on one FIFO chain. */
export async function writeCredentials<T>(write: () => Promise<T>): Promise<T> {
  const result = await chainSave('credentials', write);
  return result;
}

/**
 * Delete the stored bearer pair.
 *
 * Called when a 401 proves the credential is gone: keeping the dead pair is
 * what makes every later request try again and fail again. The deletes run on
 * the serialized credential queue, so a sign-in or sign-out that moved the
 * epoch first wins and this clear is skipped rather than resurrecting a
 * teardown. `epoch` is the session that owned the refusal, captured before the
 * request that produced it.
 *
 * The in-memory owner is deliberately NOT dropped here. Sign-out's teardown
 * clears it, and until then it must keep serving: the refusal-triggered
 * sign-out's remote cleanup (device-session revoke, push-token unregister)
 * runs BEFORE the epoch bump and reads the owner for its Authorization header
 * (`getAuthTokenForRequest`). Emptying the owner here would send that cleanup
 * unauthenticated and fail it. Dropping the stored refresh token is what stops
 * the loop: the next refresh finds none and returns without a request
 * (unreadable, not a refusal — see `RefreshUnreadable`).
 */
async function clearStoredCredentialsAtEpoch(epoch: number): Promise<void> {
  const superseded = (): boolean => !isCurrentAuthEpoch(epoch) || isSignOutTeardownActive();
  if (superseded()) {
    return;
  }
  await writeCredentials(async () => {
    if (superseded()) {
      return;
    }
    // Best effort, like sign-out's credential batch: a keychain rejection must
    // not escape into doRefresh's catch, which would downgrade this terminal
    // 401 into a retryable outcome and restart the very loop it must stop. The
    // refusal is reported by the caller regardless.
    await Promise.allSettled([
      SecureStore.deleteItemAsync(AUTH_TOKEN_KEY, IOS_BEARER_SECURE_STORE_OPTIONS),
      SecureStore.deleteItemAsync(REFRESH_TOKEN_KEY, IOS_BEARER_SECURE_STORE_OPTIONS),
      SecureStore.deleteItemAsync(TOKEN_EXPIRES_AT_KEY, IOS_BEARER_SECURE_STORE_OPTIONS),
    ]);
  });
}

type PersistCredentialsOptions = {
  expiresIn?: number;
  expectedEpoch?: number;
  /**
   * What a keychain rejection leaves behind when an earlier key of this attempt
   * already committed.
   *
   * `'clear'` (the default; sign-in and the legacy exchange) wipes the set. A
   * sign-in introduces a session the device does not hold yet, so a surviving
   * partial set could pair the new account's access token with the previous
   * account's refresh token.
   *
   * `'preserve'` (the refresh rotation) keeps the keys that landed. The pair
   * belongs to the session already stored, the server keeps the presented
   * refresh token recoverable for a bounded window (`LOST_ROTATION_GRACE_MS` in
   * the web app's `lib/auth/device-sessions`), and the replacement it issued is
   * unusable if the device drops it. Whatever position the failure lands in, the
   * next refresh then rotates instead of finding an empty set.
   */
  partialWrite?: 'clear' | 'preserve';
};

/**
 * Persists a credential pair through the serialized credential write queue.
 * Returns whether the pair was published to the token owner. A newer sign-in
 * or sign-out that superseded the write while it waited or ran fences it:
 * any partial credential keys already committed are cleared and nothing is
 * published, so a stale sign-in can never surface.
 */
export async function persistSignInCredentialsAtEpoch(
  token: string,
  refreshToken: string | undefined,
  options: PersistCredentialsOptions
): Promise<boolean> {
  const epoch = options.expectedEpoch ?? currentAuthEpoch();
  const expiresIn = options.expiresIn;
  const expiresAtMs = refreshToken && expiresIn ? Date.now() + expiresIn * 1000 : null;
  const hasPair = expiresAtMs !== null;

  // Wipe every credential key a fenced write may already have committed.
  // Runs inside the serialized write queue, so it cannot remove the keys of
  // a newer sign-in or sign-out: their own credential write is queued
  // strictly behind this one.
  const clearPartialCredentials = async (): Promise<void> => {
    await deleteStoredValue(AUTH_TOKEN_KEY, IOS_BEARER_SECURE_STORE_OPTIONS);
    await deleteStoredValue(REFRESH_TOKEN_KEY, IOS_BEARER_SECURE_STORE_OPTIONS);
    await deleteStoredValue(TOKEN_EXPIRES_AT_KEY, IOS_BEARER_SECURE_STORE_OPTIONS);
  };

  // Whether any credential key of this attempt reached the keychain. A later
  // rejection then knows the store may hold a partial set: under `'clear'` it
  // wipes it, and under `'preserve'` it keeps it. A failure on the very first
  // operation leaves the previous session untouched, so a transient keychain
  // failure stays retryable instead of signing out.
  let committedAny = false;

  // Fence one credential operation: skip it when the epoch moved before the
  // op, and clear the partial pair when it moved during the op.
  const commitWrite = async (key: string, value?: string): Promise<boolean> => {
    if (!isCurrentAuthEpoch(epoch)) {
      return false;
    }
    // A keychain write/delete that rejects is reported at warning level with
    // the stable operation fingerprint and then propagates, so sign-in lands
    // on its persist-error state instead of publishing a half-written pair.
    await (value === undefined
      ? deleteStoredValue(key, IOS_BEARER_SECURE_STORE_OPTIONS)
      : writeStoredValue(key, value, IOS_BEARER_SECURE_STORE_OPTIONS));
    committedAny = true;
    if (!isCurrentAuthEpoch(epoch)) {
      await clearPartialCredentials();
      return false;
    }
    return true;
  };

  let published = false;
  await writeCredentials(async () => {
    try {
      if (!(await commitWrite(AUTH_TOKEN_KEY, token))) {
        return;
      }
      if (!(await commitWrite(REFRESH_TOKEN_KEY, hasPair ? refreshToken : undefined))) {
        return;
      }
      if (!(await commitWrite(TOKEN_EXPIRES_AT_KEY, hasPair ? String(expiresAtMs) : undefined))) {
        return;
      }
    } catch (error) {
      // A later keychain operation rejected. Under `'clear'` the store may hold
      // a partial credential set that must not survive, so wipe it best-effort
      // in the same serialized slot — so it cannot touch a newer sign-in's keys
      // — then rethrow the original failure. A cleanup failure is swallowed so
      // it cannot mask the write failure the caller owns. Under `'preserve'`
      // the keys that landed are kept: the pair is the one the server just
      // issued to this session, and the next attempt can rotate from it.
      if (committedAny && options.partialWrite !== 'preserve') {
        try {
          await clearPartialCredentials();
        } catch {
          // Best effort: the caller must still see the original failure.
        }
      }
      throw error;
    }
    // Every fenced operation passed its post-check and nothing awaited since
    // the last one, so the epoch is still current: publish to the owner.
    setActiveToken(token, expiresAtMs);
    published = true;
  });
  return published;
}

export async function performRefresh(): Promise<RefreshOutcome> {
  if (MOBILE_USES_UTS && !hasReconnectLegacyOwner()) {
    return { kind: 'unreadable' };
  }
  if (refreshPromise) {
    const outcome = await refreshPromise;
    return outcome;
  }

  refreshPromise = doRefresh();
  try {
    const outcome = await refreshPromise;
    return outcome;
  } finally {
    refreshPromise = null;
  }
}

/**
 * Whether the stored credential set still holds a member after the refresh-token
 * read answered `null`. The token and the expiry are read as one unit so a
 * session is never called absent because one member could not be read. Both
 * reads are best-effort: the null already settled the outcome, so a rejection
 * here cannot change it.
 *
 * Only the store counts. The in-memory owner outlives a 401's credential clear
 * on purpose — sign-out's remote cleanup still reads it — so counting it would
 * make a set the clear already emptied look unrenewable.
 */
async function hasStoredCredentialMember(): Promise<boolean> {
  const [storedAuthToken, storedExpiresAt] = await Promise.allSettled([
    readStoredValueWithRetry(AUTH_TOKEN_KEY),
    readStoredValueWithRetry(TOKEN_EXPIRES_AT_KEY),
  ]);
  return (
    (storedAuthToken.status === 'fulfilled' && storedAuthToken.value !== null) ||
    (storedExpiresAt.status === 'fulfilled' && storedExpiresAt.value !== null)
  );
}

/**
 * The most a refusal body may take after its head. A 401 is terminal on its
 * status and a 403 is retryable on a body that is not the route's own refusal,
 * so a body that stalls costs only the blocked-account copy — never the
 * classification.
 */
const REFUSAL_BODY_BUDGET_MS = 1_500;

/**
 * The most of a refusal body the refresh route can occupy. The route writes one
 * short JSON object; a longer body is an intermediary's page, and no prefix of
 * it can name the route's refusal, so only the capped prefix is parsed.
 */
const REFUSAL_BODY_MAX_CHARS = 1_024;

async function doRefresh(): Promise<RefreshOutcome> {
  const sessionVersion = currentAuthEpoch();
  // A refresh is superseded when the session moved or sign-out teardown
  // began: it must then neither read the old refresh token nor publish a new
  // credential pair, so the auth-transition queue never waits on a stale
  // rotation during the teardown gap.
  const superseded = (): boolean =>
    !isCurrentAuthEpoch(sessionVersion) || isSignOutTeardownActive();
  if (superseded()) {
    return { kind: 'superseded' };
  }
  try {
    let storedRefreshToken = await readStoredValueWithRetry(REFRESH_TOKEN_KEY);
    if (superseded()) {
      return { kind: 'superseded' };
    }
    if (storedRefreshToken === null) {
      // A null is not proof of an absent session: a keychain item written
      // WHEN_UNLOCKED_THIS_DEVICE_ONLY answers null while the device is not
      // yet unlocked. Retry the null exactly like a rejection before
      // concluding the credential set cannot refresh.
      storedRefreshToken = await readStoredValueRetryingNull(REFRESH_TOKEN_KEY);
      if (superseded()) {
        return { kind: 'superseded' };
      }
    }
    if (storedRefreshToken === null && !isProtectedDataAvailable()) {
      // The device locked during the reads: the null is a refused read, not an
      // unreadable credential set. Retry later; never raise the restore error.
      return { kind: 'transient' };
    }
    if (storedRefreshToken === null) {
      // The credential set is one unit: a refresh-token absence is never a
      // signed-out session on its own. Which of the two it is depends on what
      // the rest of the set holds, and only a present member owes the person
      // an end to the session instead of a retry.
      if (await hasStoredCredentialMember()) {
        // A token-only set (the legacy long-lived sign-in, or an interrupted
        // legacy exchange) can never rotate. The device was unlocked, so this
        // null is a real absence: the rotation is unrenewable, and the caller
        // ends the session once rather than retrying forever.
        return { kind: 'unrenewable', sessionVersion };
      }
      return { kind: 'unreadable' };
    }

    if (
      !MOBILE_USES_UTS &&
      getActiveToken() === null &&
      (await getRetiredLegacyRecordKey()) !== null
    ) {
      return { kind: 'unreadable' };
    }
    if (superseded()) {
      return { kind: 'superseded' };
    }
    // Bound the whole exchange — the request and its body — at the control-plane
    // deadline, so a hung backend can never leave the refresh (or a sign-out
    // queueing behind its credential write) waiting forever, and an abandoned
    // exchange is aborted rather than merely ignored.
    const exchange = await withDeadline(CONTROL_PLANE_DEADLINE_MS, async signal => {
      const answer = await sendRefreshRequest({
        url: `${API_BASE_URL}${REFRESH_PATH}`,
        body: JSON.stringify({ refreshToken: storedRefreshToken }),
        signal,
      });
      // The status is already known here, before any body is read: that is the
      // whole point of the transport. A 401 is terminal on the status alone, so
      // its body gets a short budget and a body that stalls only costs the
      // blocked-account copy. A 403 needs its whole body, because the route has
      // no 403 branch: the body is what tells its own refusal apart from an
      // intermediary's (an edge firewall, a WAF, a proxy) refusal, which proves
      // nothing about the stored pair — so it is read for as long as the one
      // deadline allows and classified on the status alone if it never comes.
      // Only the two statuses whose refusal the body can change are read: a 401
      // names the blocked account, and a 403 says whether the refusal came from
      // the route. A 429 keeps the `Retry-After` it sent at the head and every
      // other status is classified on the status alone, so a body that stalls
      // there cannot delay the answer at all.
      const readsRefusalBody = !answer.ok && (answer.status === 401 || answer.status === 403);
      const refusalText = readsRefusalBody
        ? await answer.text(
            answer.status === 401 ? REFUSAL_BODY_BUDGET_MS : CONTROL_PLANE_DEADLINE_MS
          )
        : null;
      // A status that needs no body leaves the response unread: the exchange is
      // released here so it cannot hold the connection after its answer was
      // used.
      if (!readsRefusalBody && !answer.ok) {
        answer.release();
      }
      const successText = answer.ok ? await answer.text(CONTROL_PLANE_DEADLINE_MS) : null;
      return { answer, refusalText, successText };
    });
    const { answer, refusalText, successText } = exchange;
    const successBody: unknown =
      successText === null ? undefined : (JSON.parse(successText) as unknown);
    const { status, ok, retryAfter } = answer;

    if (superseded()) {
      return { kind: 'superseded' };
    }

    if (!ok) {
      // Both refusal bodies are parsed here: the 403's decides whether the
      // answer came from the route (its own JSON refusal) or an intermediary
      // (anything else, which keeps the 403 retryable), and the 401's names a
      // blocked account. A body that is not JSON — empty, an intermediary's
      // page — offers neither, so it stays undefined.
      let refusalBody: unknown = undefined;
      try {
        refusalBody = JSON.parse(refusalText?.slice(0, REFUSAL_BODY_MAX_CHARS) ?? '');
      } catch {
        refusalBody = undefined;
      }
      const classified = classifyAuthResponse({
        path: REFRESH_PATH,
        status,
        retryAfterHeader: retryAfter,
        body: refusalBody,
      });
      if (classified.kind === 'terminal') {
        if (hasReconnectLegacyOwner()) {
          reconnectRefusedEpoch = sessionVersion;
        }
        // Report before the awaited clear: this refusal belongs to the epoch
        // that was current when it was classified, and a sign-in that bumps
        // the epoch while the credential deletion is pending must not have its
        // own later refusal deduped against this one. The parsed body tells the
        // route's three 401 refusals apart (expired, revoked, blocked), so the
        // report is keyed by the class it names rather than by status alone.
        reportAuthTerminalFailure(REFRESH_PATH, classified.status, { body: refusalBody });
        if (classified.clearCredential) {
          await clearStoredCredentialsAtEpoch(sessionVersion);
        }
        // The 401 body is the only place this route names a blocked account.
        // The refused outcome carries it so the unauthorized handler can
        // explain the session end instead of only signing out.
        const userBlocked =
          status === 401 && UserBlockRefusalBodySchema.safeParse(refusalBody).success;
        const refused: RefreshRefused = userBlocked
          ? { kind: 'refused', sessionVersion, userBlocked: true }
          : { kind: 'refused', sessionVersion };
        if (classified.clearCredential) {
          recordedRefusal = refused;
        }
        return refused;
      }
      if (classified.kind === 'retry') {
        return { kind: 'transient', retryAfterMs: classified.retryAfterMs };
      }
      // A 2xx that failed `response.ok` is impossible; fall through to the
      // retryable state rather than inventing a seventh one.
      return { kind: 'transient' };
    }

    const parsed = parseTokenPair(successBody);

    if (!parsed?.refreshToken || !parsed.expiresIn) {
      return { kind: 'transient' };
    }

    if (superseded()) {
      return { kind: 'superseded' };
    }

    const published = await persistSignInCredentialsAtEpoch(parsed.token, parsed.refreshToken, {
      expiresIn: parsed.expiresIn,
      expectedEpoch: sessionVersion,
      // The server already consumed the presented refresh token and issued this
      // pair. If a later key write fails, keeping what landed is the only way
      // the retry can rotate: the replacement is not re-issued, and the server
      // recovers the presented token only inside its lost-rotation grace.
      partialWrite: 'preserve',
    });
    if (!published) {
      return { kind: 'superseded' };
    }

    return {
      kind: 'ok',
      token: parsed.token,
      refreshToken: parsed.refreshToken,
      expiresIn: parsed.expiresIn,
      sessionVersion,
    };
  } catch {
    return { kind: 'transient' };
  }
}
