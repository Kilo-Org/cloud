import { type MobileRouter } from '@kilocode/trpc/mobile';
import { type SelfCleanupProcedure } from '@kilocode/app-shared/auth';
import {
  createTRPCClient,
  httpBatchLink,
  httpLink,
  type OperationResultObservable,
  type OperationResultObserver,
  splitLink,
  type TRPCLink,
} from '@trpc/client';
import { createTRPCContext } from '@trpc/tanstack-react-query';
import { CONTROL_PLANE_DEADLINE_MS, withDeadline } from '@kilocode/event-service';
import * as SecureStore from '@/lib/auth/secure-store';

import { API_BASE_URL, E2E_LATENCY_MESSAGES_MS, E2E_LATENCY_SESSION_MS } from '@/lib/config';
import { performRefresh, REFRESH_MARGIN_MS } from '@/lib/auth/credentials';
import { buildAuthHeaders } from '@/lib/auth/auth-header';
import { buildClientMetadataHeaders } from '@/lib/client-metadata';
import { shouldRefreshBeforeRequest } from '@/lib/auth/native-auth-contract';
import { createNetworkErrorFetch, readTrpcResponseError } from '@/lib/telemetry/network-errors';
import { postLatencyBatch } from '@/lib/telemetry/latency-ingest';
import { createLatencyBuffer, createLatencyFetch } from '@/lib/telemetry/request-latency';
import { requestUrlString } from '@/lib/telemetry/request-target';
import { isSignOutActive } from '@/lib/auth/sign-out-state';
import { currentAuthEpoch, isCurrentAuthEpoch } from '@/lib/auth/auth-epoch';
import { tagDispatchSessionAt } from '@/lib/auth/dispatch-epoch';
import { MOBILE_GUIDED_RECONNECT, MOBILE_USES_UTS } from '@/lib/auth/token-issuer';
import { createMobileUtsTrpcLink } from '@/lib/auth/uts-trpc';
import { MobileUtsError } from '@/lib/auth/uts-error';
import { isForcedProcedure, withForceState } from '@/lib/force-state-fixture';
import {
  type ActiveTokenSnapshot,
  expiryAtMs,
  getActiveToken,
  getActiveTokenSnapshot,
  getAuthTokenForRequest,
  hasReconnectLegacyOwner,
  isSignOutTeardownActive,
  publishActiveTokenExpiry,
} from '@/lib/auth/token-owner';
import { isProtectedDataAvailable, whenProtectedDataAvailableWithin } from '@/lib/protected-data';
import { TOKEN_EXPIRES_AT_KEY } from '@/lib/storage-keys';

export const { TRPCProvider, useTRPC } = createTRPCContext<MobileRouter>();

const trpcUrl = `${API_BASE_URL}/api/trpc`;

/**
 * Procedures that leave the tRPC batch and get their own HTTP call. Source:
 * Axiom dashboard d35acea0-747f-4200-9d04-847a2e30a554, panel "Unbatch
 * candidates — caller-seconds lost", read 2026-09-18T02:48Z: user.getMe
 * 3,475 batches / 5,836 caller-seconds lost, activeSessions.list 2,129,
 * cliSessionsV2.getSessionMessagesPage 1,597.
 */
const UNBATCHED_PROCEDURE_PATHS = [
  'user.getMe',
  'activeSessions.list',
  'cliSessionsV2.getSessionMessagesPage',
  // Self-cleanup: the context admits a blocked account only for a request
  // whose every call is one of these procedures. Sign-out and the logout
  // reconciliation fire cleanups while other screens are still mounted, so a
  // batched cleanup would share its request with whatever else is pending and
  // the whole request — cleanup included — would be refused. Keeping each on
  // its own request means the gate only ever sees cleanup calls there.
  //
  // These three are the shared list the server reads
  // (`@kilocode/app-shared/auth`), and the assertion below fails the typecheck
  // when one of them is missing here.
  'user.revokeCurrentDeviceSession',
  'user.unregisterPushToken',
  'user.unregisterActivityToken',
] as const;

type UnbatchedProcedure = (typeof UNBATCHED_PROCEDURE_PATHS)[number];

/** Fails to compile with the offending name when `T` is not `never`. */
type AssertNever<T extends never> = T;

// A shared self-cleanup left out above would ride the batch, and the server
// refuses every call in a mixed request, so the cleanup itself would fail.
type UnlistedSelfCleanup = Exclude<SelfCleanupProcedure, UnbatchedProcedure>;

// The set is typed with the assertion so the guard is consumed rather than an
// exported alias no one imports: a shared cleanup missing above makes
// `AssertNever` reject its own argument and the typecheck names it.
export const UNBATCHED_PROCEDURES: ReadonlySet<string> = new Set<
  UnbatchedProcedure | AssertNever<UnlistedSelfCleanup>
>(UNBATCHED_PROCEDURE_PATHS);

/**
 * E2E-only artificial backend latency (repro for latency-dependent UI states,
 * e.g. the session-open empty flash). When E2E_LATENCY_* env vars are set at
 * Metro bundle time, matching procedure responses arrive late at the app —
 * the same condition a slow production backend creates. Disabled (0) unless
 * the env vars are explicitly set; never set them outside E2E.
 */
const E2E_LATENCY_RULES: readonly (readonly [procedure: string, delayMs: number])[] = [
  ['cliSessionsV2.get', E2E_LATENCY_SESSION_MS],
  ['cliSessionsV2.getSessionMessagesPage', E2E_LATENCY_MESSAGES_MS],
];

function e2eLatencyForUrl(url: string): number {
  let delayMs = 0;
  for (const [procedure, procedureDelayMs] of E2E_LATENCY_RULES) {
    if (procedureDelayMs > delayMs && url.includes(procedure)) {
      delayMs = procedureDelayMs;
    }
  }
  return delayMs;
}

const e2eLatencyFetch: typeof fetch = async (url, init) => {
  const delayMs = e2eLatencyForUrl(requestUrlString(url));
  if (delayMs > 0) {
    await new Promise(resolve => {
      setTimeout(resolve, delayMs);
    });
  }
  return fetch(url, init);
};

const e2eFetch =
  E2E_LATENCY_SESSION_MS > 0 || E2E_LATENCY_MESSAGES_MS > 0 ? e2eLatencyFetch : fetch;

/**
 * The instant a request's control-plane budget started, carried from the auth
 * header build to the fetch and removed there before the request reaches the
 * wire.
 *
 * The unlock wait is the only part of a tRPC call that spends this budget
 * before the request itself starts (see `waitForProtectedData`), so only a
 * build that waited carries the stamp. The header build also runs a proactive
 * refresh and a cold expiry read, but each of those has its own deadline: a
 * slow refresh must not eat the budget of the request that follows it. tRPC
 * resolves the headers and only then calls the link's fetch, handing the two no
 * shared per-request object, so the wait's start travels in the headers. The
 * deadline then covers the wait and the request together instead of the wait
 * buying the request a second full deadline — a locked background run stays
 * inside one `CONTROL_PLANE_DEADLINE_MS` rather than roughly twice it.
 */
const REQUEST_BUDGET_START_HEADER = 'x-kilo-request-budget-start';

/**
 * The budget left once `startedAt` is spent, or the full deadline when the
 * stamp is absent or unreadable.
 */
function remainingBudgetMs(startedAt: string | null | undefined): number {
  if (startedAt === null || startedAt === undefined) {
    return CONTROL_PLANE_DEADLINE_MS;
  }
  const startedAtMs = Number(startedAt);
  if (!Number.isFinite(startedAtMs)) {
    return CONTROL_PLANE_DEADLINE_MS;
  }
  // A header build that spent the whole budget leaves nothing for the request:
  // it fails as the timeout it is instead of being sent with a fresh deadline.
  return Math.max(0, CONTROL_PLANE_DEADLINE_MS - (Date.now() - startedAtMs));
}

/**
 * The budget a request has left once its header build is done, plus the headers
 * to send — the same headers without the bookkeeping stamp. A request whose
 * caller built its own headers carries no stamp and keeps the full deadline.
 */
function takeRequestBudget(headers: RequestInit['headers']) {
  if (headers === undefined || Array.isArray(headers)) {
    return { remainingMs: CONTROL_PLANE_DEADLINE_MS, headers };
  }
  if (headers instanceof Headers) {
    const remainingMs = remainingBudgetMs(headers.get(REQUEST_BUDGET_START_HEADER));
    const sent = new Headers(headers);
    sent.delete(REQUEST_BUDGET_START_HEADER);
    return { remainingMs, headers: sent };
  }
  const sent = Object.fromEntries(
    Object.entries(headers).filter(([name]) => name !== REQUEST_BUDGET_START_HEADER)
  );
  return { remainingMs: remainingBudgetMs(headers[REQUEST_BUDGET_START_HEADER]), headers: sent };
}

/**
 * Fetch wrapper that adds a control-plane deadline (15 s), less whatever the
 * auth header build already spent of it. When E2E latency values are set the
 * deadline is extended by the applicable delay so the synthetic latency does
 * not eat into the real request budget.
 */
export const deadlineFetch: typeof fetch = async (url, init) => {
  const delayMs = e2eLatencyForUrl(requestUrlString(url));
  const budget = takeRequestBudget(init?.headers);
  const response = await withDeadline(
    budget.remainingMs + delayMs,
    async signal => {
      const res = await e2eFetch(url, { ...init, headers: budget.headers, signal });
      return res;
    },
    init?.signal ?? undefined
  );
  return response;
};

// Reports every failed (or >=400) tRPC request once at warning level. The
// global fetch wrapper skips `/api/trpc` URLs so this is the only reporter.
// A batched call answers 207 when it mixes results and errors; the body is
// parsed (via a clone) so the failing procedure's code is reported. A batch
// that yields no error status or code records nothing: all items succeeded, the
// error detail is unreadable, or the body cannot be read.
const observedFetch = createNetworkErrorFetch(deadlineFetch, {
  source: 'trpc',
  isResponseError: status => status >= 400 || status === 207,
  readResponseError: readTrpcResponseError,
});

const latencyBuffer = createLatencyBuffer({
  send: postLatencyBatch,
  now: () => Date.now(),
  schedule: (fn, ms) => {
    const timer = setTimeout(fn, ms);
    return () => {
      clearTimeout(timer);
    };
  },
});

// tRPC's single `httpLink` omits the request body for a call with no input.
// The server reads that as `undefined`, which a procedure with a required
// `.input()` schema rejects with 400 BAD_REQUEST (`activeSessions.list` is
// called that way from the session resolver), while the batched link sends
// `{}` for the same call. Send the empty object the batched link sends so an
// unbatched no-input query reaches its procedure with the input the schema
// expects. Only a POST with no body is touched; a caller's own body is kept.
const withJsonBody: typeof fetch = async (input, init) => {
  const normalized =
    init?.method === 'POST' && init.body === undefined ? { ...init, body: '{}' } : init;
  const response = await observedFetch(input, normalized);
  return response;
};

// Every tRPC HTTP call (single or batched) gets a per-call `x-kilo-request-id`
// header and records one latency sample, so the server timing line and the
// client sample join by the same id. The id comes from the platform `crypto`
// API, which both iOS and Android expose (`randomUUID` on Hermes), so one
// implementation serves both and no native-module import or per-platform
// branch is kept. A runtime without that API still gets an id from the
// timestamp fallback rather than dropping the sample.
function newRequestId(): string {
  // oxlint-disable-next-line anti-slop/no-reflect-get -- a typed access would make TS treat the runtime fallback as dead code
  const platformCrypto = Reflect.get(globalThis, 'crypto') as
    | { randomUUID?: () => string }
    | undefined;
  if (platformCrypto?.randomUUID !== undefined) {
    return platformCrypto.randomUUID();
  }
  return `req-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
}

const measuredFetch = createLatencyFetch(withJsonBody, latencyBuffer, {
  now: () => Date.now(),
  newId: newRequestId,
});

/**
 * The cold expiry read, as the owner has no resolved expiry yet. While iOS
 * protected data is unavailable the keychain refuses every read and that
 * refusal is the documented, unreported state (see `lib/protected-data`): the
 * read is skipped, nothing is published, and the expiry stays unknown — so the
 * request goes out on the held token and a later unlocked request resolves it.
 * An unknown expiry must not become a known-absent one. The guard's own check
 * runs synchronously inside `SecureStore.getItemAsync`, so the check here
 * decides the call it wraps. Any other rejection keeps the caller's behavior.
 */
async function readColdExpiry(active: ActiveTokenSnapshot | null): Promise<number | null> {
  if (!isProtectedDataAvailable()) {
    return null;
  }
  const expiresAtStr = await SecureStore.getItemAsync(TOKEN_EXPIRES_AT_KEY);
  const resolvedExpiresAtMs = expiresAtStr ? Number(expiresAtStr) : null;
  // The read completed: publish what it found so this runs once per token.
  // `absent` is a resolved answer, so a session with a token but no stored
  // expiry never reads the keychain again. A newer owner published while the
  // expiry was read keeps its own token and expiry.
  if (active) {
    publishActiveTokenExpiry(
      active,
      resolvedExpiresAtMs === null
        ? { kind: 'absent' }
        : { kind: 'known', atMs: resolvedExpiresAtMs }
    );
  }
  return resolvedExpiresAtMs;
}

/**
 * Waits for the credential gate when no bearer could be served.
 *
 * While iOS protected data is unavailable the keychain refuses every read, so a
 * request built now would go out with no bearer and the server would refuse it
 * as unauthenticated. That is the documented locked state, not a session
 * failure: wait for the unlock the startup restore already waits for, bounded by
 * the control-plane deadline so a background request can never outlive the
 * app's own request budget. Past the bound the request proceeds exactly as it
 * did before — no token, no event.
 *
 * One wait is shared by every request that needs it: an unlock releases them
 * all, and past the deadline a single timer leaves the protected-data waiter
 * set, so a long lock under repeated requests accumulates nothing.
 *
 * Android never reaches the wait: it has no protected-data source, so
 * `isProtectedDataAvailable()` is always true there and foreground requests take
 * the held-token path.
 */
let unlockWait: Promise<void> | null = null;

async function waitForProtectedData(): Promise<void> {
  if (isProtectedDataAvailable()) {
    return;
  }
  unlockWait ??= whenProtectedDataAvailableWithin(CONTROL_PLANE_DEADLINE_MS);
  const wait = unlockWait;
  try {
    await wait;
  } finally {
    // Only the wait that settled may clear the slot: a newer one created after
    // an unlock belongs to the requests behind it.
    if (unlockWait === wait) {
      unlockWait = null;
    }
  }
}

/**
 * Adds the request's budget stamp when the build spent an unlock wait: the
 * fetch that follows then gets only what the wait left. A build that did not
 * wait stamps nothing, so its request keeps the whole deadline.
 */
function withUnlockWaitStamp(headers: Record<string, string>, unlockWaitStartMs: number | null) {
  if (unlockWaitStartMs === null) {
    return headers;
  }
  return { ...headers, [REQUEST_BUDGET_START_HEADER]: String(unlockWaitStartMs) };
}

/**
 * The links' header build.
 *
 * The budget stamp is taken only at the unlock wait: a proactive refresh, a
 * cold expiry read or anything else this build does must not be charged to the
 * request that follows it (see {@link REQUEST_BUDGET_START_HEADER}).
 */
async function getAuthHeaders(): Promise<Record<string, string>> {
  let token = await getAuthTokenForRequest();
  let unlockWaitStartMs: number | null = null;
  // The app's own knowledge that no session exists — a sign-out in progress or
  // a sign-out that finished since (its teardown flag stays set until a
  // sign-in publishes a pair) — means no unlock can bring a bearer back, and
  // both flags answer without touching the keychain the lock refuses. A cold
  // launch of a signed-out device is still indistinguishable from a locked
  // session: every record of a session is a keychain item.
  const signedOut = isSignOutTeardownActive() || isSignOutActive();
  if (!token && !isProtectedDataAvailable() && !signedOut) {
    unlockWaitStartMs = Date.now();
    await waitForProtectedData();
    token = await getAuthTokenForRequest();
  }
  if (!token) {
    return withUnlockWaitStamp(
      { ...buildAuthHeaders(token), ...buildClientMetadataHeaders() },
      unlockWaitStartMs
    );
  }

  // Proactive refresh: if the token is expiring within the margin, rotate
  // before this request hits a 401. performRefresh handles single-flight
  // so concurrent requests share one rotation. A completed cold read is
  // recorded in the owner as known or known-absent, so TOKEN_EXPIRES_AT_KEY is
  // read once per token: a session with a token but no stored expiry reads it
  // once and is answered `absent` from then on. A locked read publishes
  // nothing and leaves the expiry unknown, so the next unlocked request reads
  // it; while it is unknown no rotation is attempted and the held token is
  // used as it is.
  const active = getActiveTokenSnapshot();
  const expiresAtMs =
    active && active.expiry.kind !== 'unknown'
      ? expiryAtMs(active.expiry)
      : await readColdExpiry(active);
  // Prefer the newest owner token: a sign-in or refresh may have published a
  // newer one while the cold reads were in flight.
  const newest = getActiveToken();
  const currentToken = newest?.token ?? token;
  const currentExpiresAtMs = newest ? newest.expiresAtMs : expiresAtMs;
  if (
    currentExpiresAtMs !== null &&
    shouldRefreshBeforeRequest(currentExpiresAtMs, Date.now(), REFRESH_MARGIN_MS)
  ) {
    await performRefresh();
    const refreshedToken = getActiveToken()?.token ?? (await getAuthTokenForRequest());
    return withUnlockWaitStamp(
      { ...buildAuthHeaders(refreshedToken), ...buildClientMetadataHeaders() },
      unlockWaitStartMs
    );
  }

  return withUnlockWaitStamp(
    { ...buildAuthHeaders(currentToken), ...buildClientMetadataHeaders() },
    unlockWaitStartMs
  );
}

async function fencedLegacyHeaders(epoch: unknown): Promise<Record<string, string>> {
  if (typeof epoch !== 'number' || !isCurrentAuthEpoch(epoch)) {
    throw new MobileUtsError('superseded');
  }
  const headers = await getAuthHeaders();
  if (!isCurrentAuthEpoch(epoch) || !hasReconnectLegacyOwner()) {
    throw new MobileUtsError('superseded');
  }
  return headers;
}

// Both links share one latency-measured fetch. In a dev build it also answers
// a dev-only forced data state (`force-state-fixture.ts`); the split below
// sends every forced procedure to the single link, and a batched call passes.
const linkFetch = __DEV__ ? withForceState(measuredFetch) : measuredFetch;

/** The observer a link's result is subscribed with. */
type ObserverOf = Partial<OperationResultObserver<MobileRouter, unknown>>;

/**
 * Tags every operation's error with the auth epoch captured when the operation
 * started, so the shared raises can tell a refusal dispatched by the previous
 * session from one the current session dispatched (see
 * `auth/dispatch-epoch.ts`). It is first in `trpcLinks` so every call is tagged,
 * including the ones the split sends to the single link.
 */
export function createDispatchSessionLink(): TRPCLink<MobileRouter> {
  return () =>
    ({ op, next }) => {
      // Captured when the operation starts: the session that issued this call.
      const epoch = currentAuthEpoch();
      const request = MOBILE_USES_UTS
        ? { ...op, context: { ...op.context, mobileAuthEpoch: epoch } }
        : op;
      const result = {
        subscribe(observer: ObserverOf) {
          const subscription = next(request).subscribe({
            next: value => {
              observer.next?.(value);
            },
            error: error => {
              tagDispatchSessionAt(error, epoch);
              observer.error?.(error);
            },
            complete: () => {
              observer.complete?.();
            },
          });
          return {
            unsubscribe: () => {
              subscription.unsubscribe();
            },
          };
        },
      };
      // `OperationResultObservable` also declares `pipe`, which only the
      // `observable` helper in `@trpc/server` builds. The app cannot depend on
      // that server package, and `@trpc/client` does not re-export the helper;
      // the chain only ever calls `subscribe` on a link's result (its own
      // `createChain` wraps each link in an observable and subscribes once), so
      // the object above is the whole runtime contract, and `pipe` is the only
      // member left to bridge.
      return result as OperationResultObservable<MobileRouter, unknown>;
    };
}

const singleLink = httpLink({
  url: trpcUrl,
  headers: MOBILE_GUIDED_RECONNECT
    ? ({ op }) => fencedLegacyHeaders(op.context.mobileAuthEpoch)
    : getAuthHeaders,
  fetch: linkFetch,
  methodOverride: 'POST',
});

const batchLink = httpBatchLink({
  url: trpcUrl,
  headers: MOBILE_GUIDED_RECONNECT
    ? ({ opList }) => {
        const epoch = opList[0].context.mobileAuthEpoch;
        if (opList.some(op => op.context.mobileAuthEpoch !== epoch)) {
          throw new MobileUtsError('superseded');
        }
        return fencedLegacyHeaders(epoch);
      }
    : getAuthHeaders,
  fetch: linkFetch,
  methodOverride: 'POST',
});

const legacyLink = splitLink({
  condition: op =>
    op.context.skipBatch === true ||
    UNBATCHED_PROCEDURES.has(op.path) ||
    (__DEV__ && isForcedProcedure(op.path)),
  true: singleLink,
  false: batchLink,
});

const trpcLinks = [
  createDispatchSessionLink(),
  MOBILE_GUIDED_RECONNECT
    ? splitLink({
        condition: hasReconnectLegacyOwner,
        true: legacyLink,
        false: createMobileUtsTrpcLink(),
      })
    : MOBILE_USES_UTS
      ? createMobileUtsTrpcLink()
      : legacyLink,
];

export const trpcClient = createTRPCClient<MobileRouter>({
  links: trpcLinks,
});
