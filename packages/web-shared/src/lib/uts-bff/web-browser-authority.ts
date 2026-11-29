import 'server-only';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { and, eq, gt, inArray, isNull, lt, lte, or, sql } from 'drizzle-orm';
import {
  kilocode_users,
  web_browser_authorities,
  web_browser_continuations,
} from '@kilocode/db/schema';
import { isGoneOrDeletingBlockedReason } from '@kilocode/db/user-soft-delete';
import {
  db,
  type DrizzleConnection,
  type DrizzleTransaction,
} from '@kilocode/web-shared/lib/drizzle';

const COOKIE_LIFETIME_SECONDS = 30 * 24 * 60 * 60;
const PROOF_LIFETIME_SECONDS = 120;
const ISSUE_LEASE_SECONDS = 600;
const BINDING_COOKIE_PREFIX = 'kilo-web-binding-';
const INITIAL_BINDING_LIFETIME_SECONDS = 600 + PROOF_LIFETIME_SECONDS;
const BINDING_LIFETIME_SECONDS = 400 * 24 * 60 * 60;
const SESSION_COOKIE_PREFIX = 'kilo-web-authority-';
const SECRET = /^[A-Za-z0-9_-]{43}$/;
const GENERATION = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const BINDING_MARKER = /(?:^|;)\s*(?:__Host-)?kilo-web-binding(?=[-=;\s]|$)/i;
const SESSION_MARKER = /(?:^|;)\s*(?:__Host-)?kilo-web-authority-/i;
const MAX_COOKIE_HEADER_LENGTH = 32 * 1024;
const MAX_BINDING_CANDIDATES = 8;
// A deletion has no ordinary end receipt, whose SHA-256 hash is always hex.
const ACCOUNT_DELETION_SETTLED = 'account-deleted';

export type BrowserAuthority = typeof web_browser_authorities.$inferSelect;
export type BrowserContinuation = typeof web_browser_continuations.$inferSelect;
export type BrowserAuthorityAction = NonNullable<BrowserAuthority['reservation_action']>;
export type BrowserAuthorityFamily = NonNullable<BrowserAuthority['family']>;
type BrowserReservation =
  | { kind: 'idle' | 'invalid' }
  | { kind: 'issue' | 'end'; hash: string; expiresAt: number }
  | { kind: 'end_all'; hash: string; expiresAt: number; phase: 'rotate' | 'retire' };

export type BrowserAuthorityRead =
  | { kind: 'unbound' }
  | { kind: 'initial'; authority: BrowserAuthority }
  | { kind: 'ended'; authority: BrowserAuthority }
  | { kind: 'recoverable'; authority: BrowserAuthority; retirement: 'expired' | 'local' }
  | { kind: 'missing_credential'; authority: BrowserAuthority }
  | { kind: 'unavailable' }
  | { kind: 'current'; authority: BrowserAuthority; credential: string };

function hash(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function deadline(seconds: number): string {
  return new Date(Date.now() + seconds * 1000).toISOString();
}

function browserCookie(secure: boolean, name: string, value: string, lifetime: string): string {
  return `${secure ? '__Host-' : ''}${name}=${value}; Path=/; ${lifetime}; HttpOnly; SameSite=Lax${secure ? '; Secure' : ''}`;
}

function bindingCookie(
  secure: boolean,
  bindingHash: string,
  binding: string,
  expiresAt: Date
): string {
  return browserCookie(
    secure,
    `${BINDING_COOKIE_PREFIX}${bindingHash}`,
    binding,
    `Expires=${expiresAt.toUTCString()}`
  );
}

export function hasBrowserBinding(cookieHeader: string | null): boolean {
  return cookieHeader !== null && BINDING_MARKER.test(cookieHeader);
}

export function hasScopedBrowserAuthority(cookieHeader: string | null): boolean {
  return cookieHeader !== null && SESSION_MARKER.test(cookieHeader);
}

function initialBrowserBinding(lifetimeSeconds = INITIAL_BINDING_LIFETIME_SECONDS) {
  const binding = randomBytes(32).toString('base64url');
  const bindingHash = hash(binding);
  const expiry = new Date((Math.floor(Date.now() / 1000) + lifetimeSeconds) * 1000);
  const authority = {
    binding_hash: bindingHash,
    generation: randomUUID(),
    state: 'initial',
    expires_at: expiry.toISOString(),
    binding_expires_at: expiry.toISOString(),
  } as const;
  return { authority, binding, expiry };
}

export async function createBrowserBinding(secure: boolean): Promise<string> {
  const { authority, binding, expiry } = initialBrowserBinding();
  await db.insert(web_browser_authorities).values(authority);
  // An absolute deadline prevents late delivery from restarting an inert browser cookie's TTL.
  return bindingCookie(secure, authority.binding_hash, binding, expiry);
}

function parseBrowserAuthorityCookies(cookieHeader: string, secure: boolean) {
  if (cookieHeader.length > MAX_COOKIE_HEADER_LENGTH) return null;

  const hostPrefix = secure ? '__Host-' : '';
  const bindingPrefix = `${hostPrefix}${BINDING_COOKIE_PREFIX}`;
  const sessionPrefix = `${hostPrefix}${SESSION_COOKIE_PREFIX}`;
  const bindings = new Map<string, string>();
  const credentials = new Map<string, string>();
  for (const pair of cookieHeader.split(';')) {
    const isBinding = BINDING_MARKER.test(pair);
    if (!isBinding && !SESSION_MARKER.test(pair)) continue;
    const separator = pair.indexOf('=');
    if (separator === -1) return null;
    const name = pair.slice(0, separator).trim();
    const value = pair.slice(separator + 1).trim();
    if (isBinding) {
      if (bindings.size >= MAX_BINDING_CANDIDATES || !SECRET.test(value)) return null;
      const binding = hash(value);
      if (name !== `${bindingPrefix}${binding}` || bindings.has(binding)) return null;
      bindings.set(binding, value);
    } else {
      const generation = name.slice(sessionPrefix.length);
      if (
        !name.startsWith(sessionPrefix) ||
        !GENERATION.test(generation) ||
        !value ||
        credentials.has(generation)
      ) {
        return null;
      }
      credentials.set(generation, value);
    }
  }
  return { bindings, credentials };
}

export async function readBrowserAuthority(
  cookieHeader: string | null,
  secure: boolean
): Promise<BrowserAuthorityRead> {
  if (cookieHeader === null) return { kind: 'unbound' };
  const parsed = parseBrowserAuthorityCookies(cookieHeader, secure);
  if (parsed === null) return { kind: 'unavailable' };
  const { bindings, credentials } = parsed;
  if (bindings.size === 0) return { kind: credentials.size > 0 ? 'unavailable' : 'unbound' };

  try {
    const authorities = await db
      .select()
      .from(web_browser_authorities)
      .where(inArray(web_browser_authorities.binding_hash, [...bindings.keys()]))
      .limit(bindings.size);
    if (authorities.length !== bindings.size) return { kind: 'unavailable' };
    const now = Date.now();
    let established: BrowserAuthority | undefined;
    let initial: BrowserAuthority | undefined;
    let initialCount = 0;
    for (const authority of authorities) {
      const bindingExpiry = Date.parse(authority.binding_expires_at);
      if (!bindings.delete(authority.binding_hash) || !Number.isFinite(bindingExpiry)) {
        return { kind: 'unavailable' };
      }
      // An independently delayed bootstrap has no session authority. Never pick among competing
      // established bindings, even if one credential is absent or one session has since ended.
      if (authority.state === 'initial') {
        if (bindingExpiry > now) {
          initial = authority;
          initialCount++;
        }
      } else {
        if (established !== undefined || bindingExpiry <= now) return { kind: 'unavailable' };
        established = authority;
      }
    }
    const authority = established ?? (initialCount === 1 ? initial : undefined);
    if (authority === undefined) return { kind: 'unavailable' };

    const expiry = Date.parse(authority.expires_at);
    if (browserReservation(authority).kind === 'invalid') return { kind: 'unavailable' };
    if (!Number.isFinite(expiry)) return { kind: 'unavailable' };
    if (authority.state === 'initial' && credentials.size !== 0) return { kind: 'unavailable' };
    if (authority.state === 'initial' || authority.state === 'ended') {
      if (
        authority.family !== null ||
        authority.user_id !== null ||
        authority.credential_hash !== null
      ) {
        return { kind: 'unavailable' };
      }
      return authority.state === 'ended'
        ? { kind: 'ended', authority }
        : { kind: 'initial', authority };
    }
    if (
      authority.state !== 'live' ||
      (authority.family !== 'uts' && authority.family !== 'nextauth') ||
      authority.user_id === null ||
      authority.credential_hash === null
    )
      return { kind: 'unavailable' };

    const credential = credentials.get(authority.generation);
    if (credential !== undefined && hash(credential) !== authority.credential_hash)
      return { kind: 'unavailable' };
    if (expiry <= now) return { kind: 'recoverable', authority, retirement: 'expired' };
    if (credential !== undefined) return { kind: 'current', authority, credential };
    return authority.family === 'nextauth'
      ? { kind: 'recoverable', authority, retirement: 'local' }
      : { kind: 'missing_credential', authority };
  } catch {
    return { kind: 'unavailable' };
  }
}

export async function storeBrowserContinuation(
  proof: string,
  authority: Pick<BrowserAuthority, 'binding_hash' | 'generation'>,
  init: Pick<BrowserContinuation, 'kind'> &
    Partial<Pick<BrowserContinuation, 'user_id' | 'captcha_guid' | 'facts'>>,
  lifetimeSeconds = PROOF_LIFETIME_SECONDS
): Promise<void> {
  await db.transaction(async tx => {
    if (
      !(await continuationSubjectsAvailable(tx, init.user_id, init.captcha_guid)) ||
      !(await lockContinuationAuthority(tx, authority))
    ) {
      throw new Error('Browser continuation authority is no longer current');
    }
    await tx.insert(web_browser_continuations).values({
      ...init,
      proof_hash: hash(proof),
      binding_hash: authority.binding_hash,
      generation: authority.generation,
      expires_at: deadline(lifetimeSeconds),
    });
  });
}

// `oauth_start` already has the right retention and deletion policy. Domain separation
// keeps the connect intent's key distinct from any provider state correlation.
function openAiConnectIntentProof(intentId: string): string {
  return `kilo-web:openai-connect:${intentId}`;
}

export async function registerOpenAiConnectIntent(input: {
  intentId: string;
  userId: string;
  cookieHeader: string | null;
  secure: boolean;
  lifetimeSeconds: number;
}): Promise<{ name: string; value: string; expires: Date } | null> {
  const { intentId, userId, cookieHeader, secure, lifetimeSeconds } = input;
  const selected = await readBrowserAuthority(cookieHeader, secure);
  const proof = openAiConnectIntentProof(intentId);
  if (
    selected.kind === 'initial' ||
    (selected.kind === 'current' && selected.authority.user_id === userId)
  ) {
    await storeBrowserContinuation(
      proof,
      selected.authority,
      { kind: 'oauth_start', user_id: userId },
      lifetimeSeconds
    );
    return null;
  }
  if (selected.kind !== 'unbound' || hasScopedBrowserAuthority(cookieHeader)) {
    throw new Error('ChatGPT connection needs a current browser binding');
  }

  // An old NextAuth session may not yet have entered the scoped browser flow.
  const { authority, binding, expiry } = initialBrowserBinding(lifetimeSeconds);
  await db.transaction(async tx => {
    if (!(await continuationSubjectsAvailable(tx, userId))) {
      throw new Error('ChatGPT connection owner is no longer available');
    }
    await tx.insert(web_browser_authorities).values(authority);
    await tx.insert(web_browser_continuations).values({
      proof_hash: hash(proof),
      binding_hash: authority.binding_hash,
      generation: authority.generation,
      kind: 'oauth_start',
      user_id: userId,
      expires_at: deadline(lifetimeSeconds),
    });
  });
  return {
    name: `${secure ? '__Host-' : ''}${BINDING_COOKIE_PREFIX}${authority.binding_hash}`,
    value: binding,
    expires: expiry,
  };
}

export async function readOpenAiConnectIntent(intentId: string) {
  return readBrowserContinuation(openAiConnectIntentProof(intentId), 'oauth_start');
}

async function continuationSubjectsAvailable(
  connection: DrizzleConnection,
  userId?: string | null,
  captchaGuid?: string | null
): Promise<boolean> {
  const ids = [userId, captchaGuid].filter(id => id != null);
  if (ids.length === 0) return true;
  const users = await connection
    .select({ id: kilocode_users.id, blockedReason: kilocode_users.blocked_reason })
    .from(kilocode_users)
    .where(inArray(kilocode_users.id, ids))
    .orderBy(kilocode_users.id)
    .for('share');
  return (
    (userId == null || users.some(user => user.id === userId)) &&
    users.every(user => !isGoneOrDeletingBlockedReason(user.blockedReason))
  );
}

async function lockContinuationAuthority(
  connection: DrizzleConnection,
  expected: Pick<BrowserAuthority, 'binding_hash' | 'generation'>,
  linkingUserId?: string
): Promise<boolean> {
  const [matched] = await connection
    .select({ generation: web_browser_authorities.generation })
    .from(web_browser_authorities)
    .where(
      and(
        eq(web_browser_authorities.binding_hash, expected.binding_hash),
        eq(web_browser_authorities.generation, expected.generation),
        gt(web_browser_authorities.binding_expires_at, sql`now()`),
        linkingUserId === undefined
          ? undefined
          : and(
              claimableReservation('issue'),
              or(
                eq(web_browser_authorities.state, 'initial'),
                and(
                  eq(web_browser_authorities.state, 'live'),
                  eq(web_browser_authorities.user_id, linkingUserId)
                )
              )
            )
      )
    )
    .for('no key update');
  return matched !== undefined;
}

export async function replaceOAuthStartWithVerification(
  state: string,
  proof: string,
  expected: Pick<BrowserAuthority, 'binding_hash' | 'generation'>,
  facts: unknown,
  captchaGuid: string | null,
  userId: string | null
): Promise<boolean> {
  return db.transaction(async tx => {
    if (
      !(await continuationSubjectsAvailable(tx, userId, captchaGuid)) ||
      !(await lockContinuationAuthority(tx, expected))
    )
      return false;
    const [saved] = await tx
      .update(web_browser_continuations)
      .set({
        proof_hash: hash(proof),
        kind: 'legacy_sign_in',
        facts,
        captcha_guid: captchaGuid,
        user_id: userId,
        expires_at: deadline(PROOF_LIFETIME_SECONDS),
      })
      .where(
        and(
          eq(web_browser_continuations.proof_hash, hash(state)),
          eq(web_browser_continuations.kind, 'oauth_start'),
          eq(web_browser_continuations.binding_hash, expected.binding_hash),
          eq(web_browser_continuations.generation, expected.generation),
          gt(web_browser_continuations.expires_at, sql`now()`)
        )
      )
      .returning({ hash: web_browser_continuations.proof_hash });
    return saved !== undefined;
  });
}

export async function readBrowserContinuation(
  proof: string,
  kind: BrowserContinuation['kind']
): Promise<BrowserContinuation | undefined> {
  const [row] = await db
    .select()
    .from(web_browser_continuations)
    .where(
      and(
        eq(web_browser_continuations.proof_hash, hash(proof)),
        eq(web_browser_continuations.kind, kind),
        gt(web_browser_continuations.expires_at, sql`now()`)
      )
    )
    .limit(1);
  return row;
}

export function browserReservation(authority: BrowserAuthority): BrowserReservation {
  const {
    reservation_hash: hash,
    reservation_action: kind,
    reservation_expires_at: deadline,
    reservation_rotated: rotated,
  } = authority;
  if (hash === null && kind === null && deadline === null && !rotated) return { kind: 'idle' };
  if (hash === null || deadline === null) return { kind: 'invalid' };
  const expiresAt = Date.parse(deadline);
  if (!Number.isFinite(expiresAt)) return { kind: 'invalid' };
  if (kind === 'end_all') return { kind, hash, expiresAt, phase: rotated ? 'retire' : 'rotate' };
  if ((kind === 'issue' || kind === 'end') && !rotated) return { kind, hash, expiresAt };
  return { kind: 'invalid' };
}

export function browserReservationIsLive(authority: BrowserAuthority): boolean {
  const reservation = browserReservation(authority);
  return (
    reservation.kind === 'invalid' ||
    ('expiresAt' in reservation && reservation.expiresAt > Date.now())
  );
}

function claimableReservation(action: BrowserAuthorityAction) {
  return or(
    isNull(web_browser_authorities.reservation_hash),
    and(
      lte(web_browser_authorities.reservation_expires_at, sql`now()`),
      action === 'end'
        ? undefined
        : or(
            eq(web_browser_authorities.reservation_action, 'issue'),
            action === 'end_all'
              ? and(
                  eq(web_browser_authorities.reservation_action, 'end_all'),
                  eq(web_browser_authorities.reservation_rotated, false)
                )
              : undefined
          )
    )
  );
}

const idleReservation = {
  reservation_hash: null,
  reservation_action: null,
  reservation_rotated: false,
  reservation_expires_at: null,
};

/** A same-origin start can reconcile a dead generation without issuing a new binding. */
export async function recoverBrowserAuthority(
  read: Extract<BrowserAuthorityRead, { kind: 'recoverable' }>,
  cookieHeader: string | null,
  secure: boolean
): Promise<{ authority: BrowserAuthority; setCookies: readonly string[] } | undefined> {
  const { authority } = read;
  const parsed = cookieHeader === null ? null : parseBrowserAuthorityCookies(cookieHeader, secure);
  if (!parsed?.bindings.has(authority.binding_hash)) return undefined;
  const credential = parsed.credentials.get(authority.generation);
  if (
    credential !== undefined &&
    (read.retirement === 'local' || hash(credential) !== authority.credential_hash)
  ) {
    return undefined;
  }
  const [ended] = await db
    .update(web_browser_authorities)
    .set({
      ...idleReservation,
      state: 'ended',
      generation: randomUUID(),
      family: null,
      user_id: null,
      credential_hash: null,
    })
    .where(
      and(
        eq(web_browser_authorities.binding_hash, authority.binding_hash),
        eq(web_browser_authorities.generation, authority.generation),
        eq(web_browser_authorities.state, 'live'),
        gt(web_browser_authorities.binding_expires_at, sql`now()`),
        claimableReservation('end'),
        read.retirement === 'expired'
          ? lte(web_browser_authorities.expires_at, sql`now()`)
          : eq(web_browser_authorities.family, 'nextauth')
      )
    )
    .returning();
  return ended === undefined
    ? undefined
    : {
        authority: ended,
        setCookies: observedPredecessors(parsed.credentials, secure, ended.generation),
      };
}

export async function reserveBrowserAuthority(
  binding: string,
  generation: string,
  operation: string,
  action: BrowserAuthorityAction,
  connection: DrizzleConnection = db,
  expiresAt = deadline(ISSUE_LEASE_SECONDS),
  replaceOperation?: string
): Promise<boolean> {
  const [reserved] = await connection
    .update(web_browser_authorities)
    .set({
      reservation_hash: hash(operation),
      reservation_action: action,
      reservation_rotated: false,
      reservation_expires_at: expiresAt,
    })
    .where(
      and(
        eq(web_browser_authorities.binding_hash, binding),
        eq(web_browser_authorities.generation, generation),
        replaceOperation === undefined
          ? claimableReservation(action)
          : or(
              claimableReservation(action),
              and(
                eq(web_browser_authorities.reservation_hash, hash(replaceOperation)),
                eq(web_browser_authorities.reservation_action, 'issue'),
                gt(web_browser_authorities.reservation_expires_at, sql`now()`)
              )
            ),
        gt(web_browser_authorities.binding_expires_at, sql`now()`)
      )
    )
    .returning({ generation: web_browser_authorities.generation });
  return reserved !== undefined;
}

const claimLost = Symbol('browser continuation has no claimable generation');

export async function consumeOpenAiConnectIntent(
  stateCorrelation: string,
  expected: BrowserAuthority,
  intentId: string,
  userId: string
): Promise<boolean> {
  return db
    .transaction(async tx => {
      if (!(await lockContinuationAuthority(tx, expected, userId))) return false;
      const rows = await tx
        .delete(web_browser_continuations)
        .where(
          and(
            eq(web_browser_continuations.binding_hash, expected.binding_hash),
            eq(web_browser_continuations.generation, expected.generation),
            eq(web_browser_continuations.kind, 'oauth_start'),
            eq(web_browser_continuations.user_id, userId),
            gt(web_browser_continuations.expires_at, sql`now()`),
            or(
              eq(web_browser_continuations.proof_hash, hash(openAiConnectIntentProof(intentId))),
              and(
                eq(web_browser_continuations.proof_hash, hash(stateCorrelation)),
                sql`${web_browser_continuations.facts}->'openAiLink'->>'intentId' = ${intentId}`
              )
            )
          )
        )
        .returning({ proof: web_browser_continuations.proof_hash });
      // A partial claim must not consume either row or open a replay window.
      if (rows.length !== 2) throw claimLost;
      return true;
    })
    .catch((error: unknown) => {
      if (error === claimLost) return false;
      throw error;
    });
}

export async function consumeBrowserContinuation(
  proof: string,
  expected: BrowserAuthority,
  kind: BrowserContinuation['kind'],
  action: BrowserAuthorityAction | null,
  operation = proof,
  replaceOperation?: string
): Promise<BrowserContinuation | undefined> {
  // Match deletion's authority → continuation lock order; an absent proof rolls back the claim.
  return db
    .transaction(async tx => {
      if (
        !(await reserveBrowserAuthority(
          expected.binding_hash,
          expected.generation,
          operation,
          action ?? 'issue',
          tx,
          undefined,
          replaceOperation
        ))
      )
        return undefined;
      const [claimed] = await tx
        .delete(web_browser_continuations)
        .where(
          and(
            eq(web_browser_continuations.proof_hash, hash(proof)),
            eq(web_browser_continuations.binding_hash, expected.binding_hash),
            eq(web_browser_continuations.generation, expected.generation),
            eq(web_browser_continuations.kind, kind),
            gt(web_browser_continuations.expires_at, sql`now()`),
            ...((kind === 'passkey_current' || kind === 'sign_out') && expected.user_id !== null
              ? [eq(web_browser_continuations.user_id, expected.user_id)]
              : [])
          )
        )
        .returning();
      if (claimed === undefined) throw claimLost;
      if (action === null) {
        await releaseBrowserAuthority(expected, operation, tx);
      } else {
        await tx
          .update(web_browser_authorities)
          .set({
            reservation_expires_at:
              kind === 'legacy_sign_in' ? deadline(ISSUE_LEASE_SECONDS) : claimed.expires_at,
            ...(kind === 'legacy_sign_in' &&
            replaceOperation !== undefined &&
            expected.family === 'uts'
              ? ({ state: 'ended', family: null, user_id: null, credential_hash: null } as const)
              : {}),
          })
          .where(ownedReservation(expected, operation));
      }
      return claimed;
    })
    .catch((error: unknown) => {
      if (error === claimLost) return undefined;
      throw error;
    });
}

export function ownsBrowserReservation(
  authority: BrowserAuthority,
  operation: string,
  action: BrowserAuthorityAction
): boolean {
  const reservation = browserReservation(authority);
  return (
    'hash' in reservation &&
    reservation.hash === hash(operation) &&
    reservation.kind === action &&
    reservation.expiresAt > Date.now()
  );
}

export function completedBrowserEnd(authority: BrowserAuthority, proof: string): boolean {
  return authority.last_end_hash === hash(proof);
}

export async function markBrowserEndRotation(
  expected: BrowserAuthority,
  proof: string,
  connection: DrizzleConnection
): Promise<boolean> {
  const [marked] = await connection
    .update(web_browser_authorities)
    .set({ reservation_rotated: true })
    .where(
      and(
        ownedReservation(expected, proof),
        eq(web_browser_authorities.reservation_action, 'end_all'),
        gt(web_browser_authorities.reservation_expires_at, sql`now()`),
        eq(web_browser_authorities.reservation_rotated, false)
      )
    )
    .returning({ binding: web_browser_authorities.binding_hash });
  return marked !== undefined;
}

function ownedReservation(expected: BrowserAuthority, operation: string) {
  return and(
    eq(web_browser_authorities.binding_hash, expected.binding_hash),
    eq(web_browser_authorities.generation, expected.generation),
    eq(web_browser_authorities.reservation_hash, hash(operation))
  );
}

export async function releaseBrowserAuthority(
  expected: BrowserAuthority,
  operation: string,
  connection: DrizzleConnection = db
): Promise<void> {
  await connection
    .update(web_browser_authorities)
    .set(idleReservation)
    .where(
      and(
        ownedReservation(expected, operation),
        eq(web_browser_authorities.reservation_rotated, false)
      )
    );
}
export async function publishBrowserAuthority(
  expected: BrowserAuthority,
  operation: string,
  publication: {
    generation: string;
    family: BrowserAuthorityFamily;
    userId: string;
    credential: string;
    expiresAt: string;
  },
  secure: boolean,
  cookieHeader: string | null
): Promise<readonly string[] | null> {
  const now = Date.now();
  const originalBindingExpiry = Date.parse(expected.binding_expires_at);
  if (!(originalBindingExpiry > now)) return null;
  const firstPublication = expected.state === 'initial';
  const parsed = cookieHeader === null ? null : parseBrowserAuthorityCookies(cookieHeader, secure);
  const originalBinding = parsed?.bindings.get(expected.binding_hash);
  if (parsed === null || originalBinding === undefined) return null;
  if (firstPublication && parsed.credentials.size !== 0) return null;
  if (expected.state === 'live') {
    const observed = parsed.credentials.get(expected.generation);
    if (observed === undefined || hash(observed) !== expected.credential_hash) return null;
  }
  const binding = firstPublication ? originalBinding : undefined;
  const bindingExpiry = new Date(
    firstPublication
      ? (Math.floor(now / 1000) + BINDING_LIFETIME_SECONDS) * 1000
      : originalBindingExpiry
  );
  const hardExpiry = Math.min(
    Date.parse(publication.expiresAt),
    bindingExpiry.getTime(),
    now + COOKIE_LIFETIME_SECONDS * 1000
  );
  if (!Number.isFinite(hardExpiry) || hardExpiry <= now) return null;
  // UTS truncates its immutable expiry to seconds on the wire. A shorter browser cookie cap
  // is not evidence of retirement, nor is the last fractional second of the issuer lifetime.
  const authorityExpiry =
    publication.family === 'uts' ? Date.parse(publication.expiresAt) + 1000 : hardExpiry;
  const { generation } = publication;
  if (generation === expected.generation || parsed.credentials.has(generation)) return null;
  const published = await db.transaction(async tx => {
    const [user] = await tx
      .select({ blockedReason: kilocode_users.blocked_reason })
      .from(kilocode_users)
      .where(eq(kilocode_users.id, publication.userId))
      .for('update');
    if (!user || isGoneOrDeletingBlockedReason(user.blockedReason)) return undefined;
    const [row] = await tx
      .update(web_browser_authorities)
      .set({
        generation,
        family: publication.family,
        user_id: publication.userId,
        credential_hash: hash(publication.credential),
        state: 'live',
        expires_at: new Date(authorityExpiry).toISOString(),
        ...(firstPublication ? { binding_expires_at: bindingExpiry.toISOString() } : {}),
        ...(expected.last_end_hash === ACCOUNT_DELETION_SETTLED ? { last_end_hash: null } : {}),
        ...idleReservation,
      })
      .where(
        and(
          ownedReservation(expected, operation),
          eq(web_browser_authorities.reservation_action, 'issue'),
          gt(web_browser_authorities.reservation_expires_at, sql`now()`),
          gt(web_browser_authorities.binding_expires_at, sql`now()`)
        )
      )
      .returning({ generation: web_browser_authorities.generation });
    return row;
  });
  if (published === undefined) return null;
  const name = `${SESSION_COOKIE_PREFIX}${generation}`;
  const sessionCookie = browserCookie(
    secure,
    name,
    publication.credential,
    `Max-Age=${Math.floor((hardExpiry - now) / 1000)}`
  );
  const setCookies = [sessionCookie];
  if (binding !== undefined) {
    setCookies.push(bindingCookie(secure, expected.binding_hash, binding, bindingExpiry));
  }
  setCookies.push(...observedPredecessors(parsed.credentials, secure, generation));
  return setCookies;
}

/** Expire only names from the request snapshot, excluding the selected or published generation. */
function observedPredecessors(
  credentials: Map<string, string>,
  secure: boolean,
  successor?: string
): string[] {
  const expired: string[] = [];
  for (const generation of credentials.keys()) {
    if (generation !== successor) {
      expired.push(browserCookie(secure, `${SESSION_COOKIE_PREFIX}${generation}`, '', 'Max-Age=0'));
    }
  }
  return expired;
}

// The caller supplies the primary selection for this exact request. A generation cookie is
// emitted only after its publication CAS commits, and the request snapshot precedes this read.
export function staleBrowserAuthorityCookies(
  selected: BrowserAuthorityRead,
  cookieHeader: string | null,
  secure: boolean
): readonly string[] {
  if (
    cookieHeader === null ||
    selected.kind === 'unbound' ||
    selected.kind === 'unavailable' ||
    selected.kind === 'initial' ||
    !hasScopedBrowserAuthority(cookieHeader)
  ) {
    return [];
  }
  const parsed = parseBrowserAuthorityCookies(cookieHeader, secure);
  if (!parsed?.bindings.has(selected.authority.binding_hash)) return [];
  if (selected.kind === 'ended' && parsed.credentials.has(selected.authority.generation)) return [];
  return observedPredecessors(parsed.credentials, secure, selected.authority.generation);
}

export function deletedBrowserCookies(
  selected: BrowserAuthorityRead,
  cookieHeader: string | null,
  secure: boolean
): readonly string[] | null {
  if (
    selected.kind !== 'ended' ||
    selected.authority.last_end_hash !== ACCOUNT_DELETION_SETTLED ||
    cookieHeader === null
  ) {
    return null;
  }
  const parsed = parseBrowserAuthorityCookies(cookieHeader, secure);
  if (
    !parsed?.bindings.has(selected.authority.binding_hash) ||
    parsed.credentials.has(selected.authority.generation)
  ) {
    return null;
  }
  return observedPredecessors(parsed.credentials, secure);
}

export async function retireBrowserAuthority(
  expected: BrowserAuthority,
  operation: string,
  secure: boolean,
  cookieHeader: string | null,
  settlement: 'issuer_expiry' | 'confirmed'
): Promise<readonly string[] | null> {
  const parsed = cookieHeader === null ? null : parseBrowserAuthorityCookies(cookieHeader, secure);
  if (!parsed?.bindings.has(expected.binding_hash)) return null;
  const original = parsed.credentials.get(expected.generation);
  if (original !== undefined && hash(original) !== expected.credential_hash) return null;
  const [retired] = await db
    .update(web_browser_authorities)
    .set({
      state: 'ended',
      generation: randomUUID(),
      family: null,
      user_id: null,
      credential_hash: null,
      expires_at: deadline(COOKIE_LIFETIME_SECONDS),
      ...idleReservation,
      last_end_hash: hash(operation),
    })
    .where(
      and(
        ownedReservation(expected, operation),
        settlement === 'issuer_expiry'
          ? lte(web_browser_authorities.expires_at, sql`now()`)
          : undefined,
        or(
          eq(web_browser_authorities.reservation_action, 'end'),
          eq(web_browser_authorities.reservation_action, 'end_all')
        )
      )
    )
    .returning({ generation: web_browser_authorities.generation });
  if (retired === undefined) return null;
  return observedPredecessors(parsed.credentials, secure);
}

// Probe the owning connection. Only an entirely absent pair permits skipping cleanup.
async function browserAuthoritySchemaExists(connection: DrizzleConnection): Promise<boolean> {
  const { rows } = await connection.execute<{ absent: boolean }>(sql`
    SELECT to_regclass('web_browser_authorities') IS NULL
      AND to_regclass('web_browser_continuations') IS NULL AS absent
  `);
  return rows[0]?.absent !== true;
}

export async function cleanupExpiredBrowserAuthorityRows(now: Date): Promise<void> {
  const cutoff = now.toISOString();
  await db.transaction(async tx => {
    if (!(await browserAuthoritySchemaExists(tx))) return;
    await tx
      .delete(web_browser_authorities)
      .where(
        and(claimableReservation('end'), lt(web_browser_authorities.binding_expires_at, cutoff))
      );
    await tx
      .delete(web_browser_continuations)
      .where(lt(web_browser_continuations.expires_at, cutoff));
  });
}

export async function deleteUserBrowserAuthorities(
  connection: DrizzleTransaction,
  userId: string
): Promise<void> {
  if (!(await browserAuthoritySchemaExists(connection))) return;
  // The deletion caller holds the user row, as publication does before touching authority.
  const retired = await connection
    .update(web_browser_authorities)
    .set({
      state: 'ended',
      generation: sql`gen_random_uuid()`,
      family: null,
      user_id: null,
      credential_hash: null,
      expires_at: sql`${web_browser_authorities.binding_expires_at}`,
      ...idleReservation,
      last_end_hash: ACCOUNT_DELETION_SETTLED,
    })
    .where(eq(web_browser_authorities.user_id, userId))
    .returning({ binding: web_browser_authorities.binding_hash });
  await connection.delete(web_browser_continuations).where(
    or(
      eq(web_browser_continuations.user_id, userId),
      sql`${web_browser_continuations.captcha_guid}::text = ${userId}`,
      retired.length === 0
        ? undefined
        : inArray(
            web_browser_continuations.binding_hash,
            retired.map(row => row.binding)
          )
    )
  );
}
