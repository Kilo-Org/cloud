import 'server-only';
import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto';
import { and, eq, gt, inArray, lte, or, sql, type SQL } from 'drizzle-orm';
import {
  kilocode_users,
  web_browser_authorities,
  web_browser_continuations,
  type User,
} from '@kilocode/db/schema';
import type { SsoDomainAuthority } from '@kilocode/web-shared/lib/organizations/organization-sso-policy';
import {
  UTS_BROWSER_HANDOFF_PROOF_SECONDS,
  UTS_BROWSER_SESSION_ABSOLUTE_SECONDS,
} from '@kilocode/uts-contracts';
import { z } from 'zod';
import {
  goneOrDeletingBlockedReasonSql,
  isGoneOrDeletingBlockedReason,
} from '@kilocode/db/user-soft-delete';
import { readNextAuthSecret } from '@kilocode/web-shared/lib/tokens';
import { isBlockedAccount } from '@kilocode/web-shared/lib/user/account-status';
import { claimReportWindow } from '@kilocode/web-shared/lib/ai-gateway/report-window';
import { bumpBrowserSessionReadEpoch } from '@kilocode/web-shared/lib/uts-bff/browser-session-config';
import {
  isWebSessionCurrent,
  revokeWebSessions,
} from '@kilocode/web-shared/lib/web-session-revocation';
import {
  db,
  type DrizzleConnection,
  type DrizzleTransaction,
} from '@kilocode/web-shared/lib/drizzle';
import {
  storeBrowserSessionRetirement,
  type BrowserSessionRetirement,
} from './web-browser-retirement';
import {
  ssoAuthorityForUser,
  ssoClaimsJoinCondition,
  ssoClaimsLateral,
  userEmailDomain,
} from './user-sso-authority';
import {
  hasScopedBrowserAuthorityCookie,
  SCOPED_AUTHORITY_COOKIE_PREFIX,
} from './browser-session-config';

const COOKIE_LIFETIME_SECONDS = UTS_BROWSER_SESSION_ABSOLUTE_SECONDS;
const PROOF_LIFETIME_SECONDS = UTS_BROWSER_HANDOFF_PROOF_SECONDS;
const ISSUE_LEASE_SECONDS = 600;
const BINDING_COOKIE_BASE = 'kilo-web-binding';
const BINDING_COOKIE_PREFIX = `${BINDING_COOKIE_BASE}-`;
const LEGACY_BOOTSTRAP_COOKIE_SUFFIX = '-bootstrap';
const INITIAL_BINDING_LIFETIME_SECONDS = 600 + PROOF_LIFETIME_SECONDS;
const LEGACY_BINDING_LIFETIME_SECONDS = 15 * 60;
const BINDING_LIFETIME_SECONDS = 400 * 24 * 60 * 60;
const SESSION_COOKIE_PREFIX = SCOPED_AUTHORITY_COOKIE_PREFIX;
const SECRET = /^[A-Za-z0-9_-]{43}$/;
const GENERATION = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const BINDING_MARKER = new RegExp(
  `(?:^|;)\\s*(?:__Host-)?${BINDING_COOKIE_BASE}(?=[-=;\\s]|$)`,
  'i'
);
// Exact-case per-pair form for presence detection: the authority parser
// accepts only the exact `__Host-` prefix and lowercase name, so presence
// must agree with it or a planted spelling selects a refusal-only branch
// over a real session (mirrors `SCOPED_AUTHORITY_PAIR` in
// `browser-session-config.ts`).
const BINDING_PAIR = new RegExp(`^\\s*(__Host-)?${BINDING_COOKIE_BASE}(?=[-=;\\s]|$)`);
// Per-pair form for the cookie parser; the exported detector matches a whole header.
const SESSION_MARKER = new RegExp(`(?:^|;)\\s*(?:__Host-)?${SCOPED_AUTHORITY_COOKIE_PREFIX}`, 'i');
const MAX_COOKIE_HEADER_LENGTH = 32 * 1024;
const MAX_BINDING_CANDIDATES = 8;
const MAX_LIVE_SIGN_OUT_CONTINUATIONS = 4;
const MAX_LIVE_UTS_START_CONTINUATIONS = 8;
// A deletion has no ordinary end receipt, whose SHA-256 hash is always hex.
const ACCOUNT_DELETION_SETTLED = 'account-deleted';
const BROWSER_START_RECOVERY = 'browser-start-recovery';
const UTS_BROWSER_START_RECOVERY = 'uts-browser-start-recovery';
const UTS_ROLLOUT_REFUSED = 'uts-rollout-refused';

export type BrowserAuthority = typeof web_browser_authorities.$inferSelect;
export type BrowserContinuation = typeof web_browser_continuations.$inferSelect;
export type BrowserAuthorityAction = NonNullable<BrowserAuthority['reservation_action']>;
export type BrowserAuthorityFamily = NonNullable<BrowserAuthority['family']>;
type BrowserReservation =
  | { kind: 'idle' | 'invalid' }
  | { kind: 'issue' | 'end'; hash: string; expiresAt: number }
  | { kind: 'end_all'; hash: string; expiresAt: number; phase: 'rotate' | 'retire' };

/**
 * `superseded` names the presented ended bindings a read did not select. They carry no session
 * and no publication in flight, so `staleBrowserAuthorityCookies` expires their cookies.
 */
export type BrowserAuthorityRead =
  | { kind: 'unbound' }
  | { kind: 'initial'; authority: BrowserAuthority }
  | { kind: 'ended'; authority: BrowserAuthority; superseded?: readonly string[] }
  | {
      kind: 'recoverable';
      authority: BrowserAuthority;
      retirement: 'expired' | 'local';
      superseded?: readonly string[];
    }
  | { kind: 'missing_credential'; authority: BrowserAuthority; superseded?: readonly string[] }
  /**
   * `competing`: the presented bindings hold more than one session (or one that may still
   * publish beside a live one). No retry can choose between them; only a browser reset can.
   */
  | { kind: 'unavailable'; competing?: true }
  /**
   * The presented authority cookies can never name a session: their rows are absent, their
   * bindings expired, or they are only unused bindings that competing sign-in starts left behind.
   * The browser is signed out, not unchecked; the caller clears the presented cookies.
   */
  | { kind: 'stale' }
  | {
      kind: 'current';
      authority: BrowserAuthority;
      credential: string;
      superseded?: readonly string[];
    };

/**
 * Why a read selected no authority. Only `stale` reasons describe a browser that is signed out;
 * every other reason is a transient failure or a row no writer produces, and stays a retry answer.
 */
type BrowserAuthorityRejection =
  | {
      kind: 'stale';
      reason: 'absent_row' | 'expired_binding' | 'unused_candidates' | 'unused_credential';
    }
  | {
      kind: 'unavailable';
      reason:
        | 'cookie_parse'
        | 'expired_binding_reserved'
        | 'partial_row'
        | 'competing_established'
        | 'competing_initial'
        | 'row_shape'
        | 'invalid_reservation'
        | 'expiry'
        | 'ended_shape'
        | 'live_shape'
        | 'credential_mismatch'
        | 'no_candidate'
        | 'database';
    };

type BrowserAuthorityClassification<T extends { authority: BrowserAuthority }> =
  | Exclude<BrowserAuthorityRead, { kind: 'unavailable' | 'stale' | 'current' }>
  | BrowserAuthorityRejection
  | { kind: 'current'; chosen: T; credential: string; superseded?: readonly string[] };

/**
 * Reports why a read selected no authority, at most once per reason per report window in this
 * process. The line names only the outcome and the branch: no cookie, account or session value.
 */
const pendingAuthorityOutcomes = new Map<string, number>();

function rejectBrowserAuthority(
  rejection: BrowserAuthorityRejection
): Extract<BrowserAuthorityRead, { kind: 'unavailable' | 'stale' }> {
  const { kind, reason } = rejection;
  const key = `browser-authority:${kind}:${reason}`;
  const count = (pendingAuthorityOutcomes.get(key) ?? 0) + 1;
  if (claimReportWindow(key, Date.now())) {
    pendingAuthorityOutcomes.set(key, 0);
    console.warn(
      JSON.stringify({ event: 'browser_authority_unreadable', outcome: kind, reason, count })
    );
  } else {
    pendingAuthorityOutcomes.set(key, count);
  }
  return reason === 'competing_established' ? { kind: 'unavailable', competing: true } : { kind };
}

/** Tests start from clean counters; the report window resets separately. */
export function resetBrowserAuthorityReportForTest(): void {
  pendingAuthorityOutcomes.clear();
}

function hash(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function deadline(seconds: number): string {
  return new Date(Date.now() + seconds * 1000).toISOString();
}

function browserCookie(secure: boolean, name: string, value: string, lifetime: string): string {
  return `${secure ? '__Host-' : ''}${name}=${value}; Path=/; ${lifetime}; HttpOnly; SameSite=Lax${secure ? '; Secure' : ''}`;
}

function bindingCookieName(bindingHash: string, legacyBootstrap: boolean): string {
  return `${BINDING_COOKIE_PREFIX}${bindingHash}${legacyBootstrap ? LEGACY_BOOTSTRAP_COOKIE_SUFFIX : ''}`;
}

function bindingCookie(
  secure: boolean,
  bindingHash: string,
  binding: string,
  expiresAt: Date,
  legacyBootstrap = false
): string {
  return browserCookie(
    secure,
    bindingCookieName(bindingHash, legacyBootstrap),
    binding,
    `Expires=${expiresAt.toUTCString()}`
  );
}

export function hasBrowserBinding(
  cookieHeader: string | null,
  runtime: Readonly<Record<string, string | undefined>> = process.env
): boolean {
  if (cookieHeader === null) return false;
  // A Vercel deployment serves HTTPS, where only a `__Host-` cookie is this
  // origin's own: a sibling subdomain can plant the bare name, and a
  // case-variant spelling is a different cookie the parser rejects. Both
  // count as absent here, exactly as in `hasScopedBrowserAuthorityCookie`.
  const bareAllowed = runtime.VERCEL === undefined;
  return cookieHeader.split(';').some(pair => {
    const match = BINDING_PAIR.exec(pair);
    return match !== null && (bareAllowed || match[1] !== undefined);
  });
}

export function hasScopedBrowserAuthority(cookieHeader: string | null): boolean {
  return hasScopedBrowserAuthorityCookie(cookieHeader);
}

function initialBrowserBinding(
  lifetimeSeconds = INITIAL_BINDING_LIFETIME_SECONDS,
  generation = randomUUID(),
  binding = randomBytes(32).toString('base64url')
) {
  const bindingHash = hash(binding);
  const expiry = new Date((Math.floor(Date.now() / 1000) + lifetimeSeconds) * 1000);
  const authority = {
    binding_hash: bindingHash,
    generation,
    state: 'initial',
    expires_at: expiry.toISOString(),
    binding_expires_at: expiry.toISOString(),
  } as const;
  return { authority, binding, expiry };
}

/**
 * The binding row and its cookie together: one `INSERT ... RETURNING` so a caller that needs the
 * row (its generation, binding hash and expiry) does not read it back or guess it.
 */
export async function createBrowserBindingWithAuthority(
  secure: boolean
): Promise<{ authority: BrowserAuthority; cookie: string }> {
  const { authority, binding } = initialBrowserBinding();
  const [inserted] = await db.insert(web_browser_authorities).values(authority).returning();
  if (inserted === undefined) throw new Error('Browser binding was not created');
  // An absolute deadline prevents late delivery from restarting an inert browser cookie's TTL.
  return {
    authority: inserted,
    cookie: bindingCookie(
      secure,
      inserted.binding_hash,
      binding,
      new Date(inserted.binding_expires_at)
    ),
  };
}

export async function createBrowserBinding(secure: boolean): Promise<string> {
  return (await createBrowserBindingWithAuthority(secure)).cookie;
}

const timestampText = z
  .union([z.date(), z.string()])
  .transform(value => (value instanceof Date ? value : new Date(value)).toISOString());

const continuationRowSchema = z.object({
  proof_hash: z.string(),
  binding_hash: z.string(),
  generation: z.string(),
  kind: z.enum([
    'oauth_start',
    'uts_start',
    'legacy_sign_in',
    'passkey_start',
    'passkey_current',
    'sign_out',
  ]),
  user_id: z.string().nullable(),
  captcha_guid: z.string().nullable(),
  facts: z.unknown(),
  expires_at: timestampText,
});

const createdBindingCookieRowSchema = z.object({
  binding_hash: z.string(),
  binding_expires_at: timestampText,
});

/**
 * A fresh binding and its `uts_start` continuation in one autocommit CTE: the authority
 * `INSERT ... RETURNING` feeds the continuation insert, so a browser that fails between the
 * two writes never leaves an orphan binding row, and no second lock-only transaction follows.
 * The binding cookie is minted from the inserted row and emitted by the caller only after
 * this succeeds.
 */
export async function createBrowserBindingWithContinuation(
  secure: boolean,
  proof: string,
  lifetimeSeconds: number = 600
): Promise<{ cookie: string }> {
  const { authority, binding } = initialBrowserBinding();
  const result = await db.execute(sql`
    WITH inserted AS (
      INSERT INTO web_browser_authorities
        (binding_hash, generation, state, expires_at, binding_expires_at)
      VALUES (
        ${authority.binding_hash}, ${authority.generation}::uuid, 'initial',
        ${authority.expires_at}::timestamptz, ${authority.binding_expires_at}::timestamptz
      )
      RETURNING binding_hash, generation, binding_expires_at
    ), continuation AS (
      INSERT INTO web_browser_continuations
        (proof_hash, binding_hash, generation, kind, user_id, expires_at)
      SELECT ${hash(proof)}, inserted.binding_hash, inserted.generation, 'uts_start', NULL,
        ${deadline(lifetimeSeconds)}::timestamptz
      FROM inserted
      RETURNING proof_hash
    )
    SELECT inserted.binding_hash, inserted.binding_expires_at
    FROM inserted JOIN continuation ON true
  `);
  const [inserted] = z.array(createdBindingCookieRowSchema).parse(result.rows);
  if (inserted === undefined) throw new Error('Browser binding was not created');
  return {
    cookie: bindingCookie(
      secure,
      inserted.binding_hash,
      binding,
      new Date(inserted.binding_expires_at)
    ),
  };
}

type VerifiedBrowserBindingSession = {
  userId: string;
  webSessionId: string;
  webSessionPepper: string | null;
};

async function lockConnectUser(
  tx: DrizzleTransaction,
  userId: string,
  pepper: string | null,
  lock: 'share' | 'no key update'
): Promise<boolean> {
  const [user] = await tx
    .select({
      blocked_at: kilocode_users.blocked_at,
      blocked_reason: kilocode_users.blocked_reason,
      web_session_pepper: kilocode_users.web_session_pepper,
    })
    .from(kilocode_users)
    .where(eq(kilocode_users.id, userId))
    .for(lock);
  return user !== undefined && !isBlockedAccount(user) && isWebSessionCurrent(pepper, user);
}

// Only callers holding a verified legacy session can obtain this cookie. The lookup and
// cookie use distinct MAC domains; a new random generation never reuses stale cookie bytes.
async function getOrCreateLegacyBrowserBinding(
  tx: DrizzleTransaction,
  session: VerifiedBrowserBindingSession,
  signingSecret: string
) {
  const { userId, webSessionId, webSessionPepper } = session;
  const key = createHmac('sha256', signingSecret)
    .update(`kilo-web:legacy-bootstrap:v1:${JSON.stringify([userId, webSessionId])}`)
    .digest('hex');
  const proofHash = hash(key);
  const secretFor = (generation: string) =>
    createHmac('sha256', signingSecret)
      .update(`kilo-web:legacy-binding:v1:${key}:${generation}`)
      .digest('base64url');

  // Serializes both entry points and fences account revocation before taking any authority lock.
  if (!(await lockConnectUser(tx, userId, webSessionPepper, 'no key update'))) {
    throw new Error('Legacy browser session is no longer current');
  }
  const [existing] = await tx
    .select({
      authority: web_browser_authorities,
      generation: web_browser_continuations.generation,
    })
    .from(web_browser_continuations)
    .innerJoin(
      web_browser_authorities,
      eq(web_browser_authorities.binding_hash, web_browser_continuations.binding_hash)
    )
    .where(eq(web_browser_continuations.proof_hash, proofHash))
    .for('no key update', { of: web_browser_authorities });
  if (existing !== undefined) {
    const { authority, generation } = existing;
    const binding = secretFor(generation);
    const expiry = new Date(authority.binding_expires_at);
    const currentUntil = Date.parse(authority.expires_at);
    const reservation = browserReservation(authority);
    if (
      authority.generation !== generation ||
      authority.state !== 'initial' ||
      authority.family !== null ||
      authority.user_id !== null ||
      authority.credential_hash !== null ||
      authority.last_end_hash !== null ||
      authority.binding_hash !== hash(binding) ||
      !Number.isFinite(expiry.getTime()) ||
      !Number.isFinite(currentUntil) ||
      reservation.kind === 'invalid'
    ) {
      throw new Error('Legacy browser binding is no longer initial');
    }
    const now = Date.now();
    if (expiry.getTime() > now && currentUntil > now) return { authority, binding, expiry };
    if (expiry.getTime() > now || currentUntil > now || reservation.kind !== 'idle') {
      throw new Error('Legacy browser binding is no longer initial');
    }
    // Replace only an inert expired bootstrap. Its lookup and proofs cascade in this transaction.
    await tx
      .delete(web_browser_authorities)
      .where(eq(web_browser_authorities.binding_hash, authority.binding_hash));
  }

  const generation = randomUUID();
  const created = initialBrowserBinding(
    LEGACY_BINDING_LIFETIME_SECONDS,
    generation,
    secretFor(generation)
  );
  await tx.insert(web_browser_authorities).values(created.authority);
  // Keep the lookup for the authority's lifetime (including first publication), so an
  // old unbound request cannot bootstrap a new binding after this one advances or ends.
  await tx.insert(web_browser_continuations).values({
    proof_hash: proofHash,
    binding_hash: created.authority.binding_hash,
    generation,
    kind: 'oauth_start',
    user_id: userId,
    expires_at: deadline(BINDING_LIFETIME_SECONDS + LEGACY_BINDING_LIFETIME_SECONDS),
  });
  return created;
}

export async function createLegacyBrowserBinding(
  secure: boolean,
  session: VerifiedBrowserBindingSession
): Promise<string> {
  const signingSecret = await readNextAuthSecret();
  const { authority, binding, expiry } = await db.transaction(tx =>
    getOrCreateLegacyBrowserBinding(tx, session, signingSecret)
  );
  return bindingCookie(secure, authority.binding_hash, binding, expiry, true);
}

function parseBrowserAuthorityCookies(cookieHeader: string, secure: boolean) {
  const hostPrefix = secure ? '__Host-' : '';
  const bindingPrefix = `${hostPrefix}${BINDING_COOKIE_PREFIX}`;
  const sessionPrefix = `${hostPrefix}${SESSION_COOKIE_PREFIX}`;
  const bindings = new Map<string, string>();
  let bootstraps: Map<string, string> | undefined;
  const credentials = new Map<string, string>();
  // Only the pairs this parser reads count toward its limit, so unrelated cookies never make the
  // authority unreadable.
  let recognizedLength = 0;
  for (const pair of cookieHeader.split(';')) {
    const isBinding = BINDING_MARKER.test(pair);
    if (!isBinding && !SESSION_MARKER.test(pair)) continue;
    // On HTTPS only a `__Host-` cookie is this origin's own; a sibling subdomain can plant the
    // bare name, which must neither select nor spoil the authority.
    if (secure && !pair.trimStart().startsWith(hostPrefix)) continue;
    const separator = pair.indexOf('=');
    if (separator === -1) return null;
    const name = pair.slice(0, separator).trim();
    recognizedLength += pair.length + 1;
    if (recognizedLength > MAX_COOKIE_HEADER_LENGTH) return null;
    const value = pair.slice(separator + 1).trim();
    if (isBinding) {
      if (!SECRET.test(value)) return null;
      const binding = hash(value);
      const publishedName = `${bindingPrefix}${binding}`;
      const bootstrap = name !== publishedName;
      if (bootstrap && name !== `${publishedName}${LEGACY_BOOTSTRAP_COOKIE_SUFFIX}`) return null;
      const names = bootstrap ? (bootstraps ??= new Map()) : bindings;
      if (names.size >= MAX_BINDING_CANDIDATES || names.has(binding)) return null;
      names.set(binding, value);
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
  // A delayed bootstrap can replace only its short-lived cookie. If both names are
  // present, treat them as one candidate only after verifying the same binding value.
  if (bootstraps !== undefined) {
    for (const [binding, value] of bootstraps) {
      const seen = bindings.get(binding);
      if (seen === undefined ? bindings.size >= MAX_BINDING_CANDIDATES : seen !== value)
        return null;
      bindings.set(binding, value);
    }
  }
  return { bindings, credentials };
}

export type BrowserAuthorityWithUserRead =
  | Exclude<BrowserAuthorityRead, { kind: 'current' }>
  | {
      kind: 'current';
      authority: BrowserAuthority;
      credential: string;
      superseded?: readonly string[];
      user: User | null;
      /** The live SSO authority of the user's email domain, read in the same SELECT. */
      ssoAuthority?: SsoDomainAuthority;
    };

export async function readBrowserAuthority(
  cookieHeader: string | null,
  secure: boolean,
  connection: DrizzleConnection = db
): Promise<BrowserAuthorityRead> {
  return selectBrowserAuthority(cookieHeader, secure, undefined, connection);
}

function classifySelectedAuthority<T extends { authority: BrowserAuthority }>(
  rows: readonly T[],
  bindings: Map<string, string>,
  credentials: Map<string, string>
): BrowserAuthorityClassification<T> {
  if (rows.length !== bindings.size) {
    // Every presented binding without a row names no session; a partial set selects nothing.
    return rows.length === 0
      ? { kind: 'stale', reason: 'absent_row' }
      : { kind: 'unavailable', reason: 'partial_row' };
  }
  const now = Date.now();
  let established: T | undefined;
  let initial: T | undefined;
  let initialCount = 0;
  let expired = false;
  let liveReservation = false;
  let ended: T[] | undefined;
  for (const row of rows) {
    const { authority } = row;
    const bindingExpiry = Date.parse(authority.binding_expires_at);
    if (!bindings.delete(authority.binding_hash) || !Number.isFinite(bindingExpiry)) {
      return { kind: 'unavailable', reason: 'row_shape' };
    }
    // A reservation no writer produces is a row fault: fail closed before any stale recovery.
    const reservation = browserReservation(authority);
    if (reservation.kind === 'invalid')
      return { kind: 'unavailable', reason: 'invalid_reservation' };
    const reserved = 'expiresAt' in reservation && reservation.expiresAt > now;
    if (reserved) liveReservation = true;
    // An independently delayed bootstrap has no session authority. Never pick among bindings
    // that hold a session or may still publish one, even if one credential is absent. An ended
    // binding with no reservation in flight holds neither, so it competes with none of them.
    if (authority.state === 'initial') {
      if (bindingExpiry > now) {
        initial = row;
        initialCount++;
      } else {
        expired = true;
      }
    } else if (bindingExpiry <= now) {
      expired = true;
    } else if (authority.state === 'ended' && !reserved) {
      if (
        authority.family !== null ||
        authority.user_id !== null ||
        authority.credential_hash !== null
      ) {
        return { kind: 'unavailable', reason: 'ended_shape' };
      }
      (ended ??= []).push(row);
    } else if (established !== undefined) {
      return { kind: 'unavailable', reason: 'competing_established' };
    } else {
      established = row;
    }
  }
  if (established === undefined && ended !== undefined) {
    // With no session among them, the most recently ended binding is selected as a sole one is.
    let newest = 0;
    for (let index = 1; index < ended.length; index++) {
      if (
        Date.parse(ended[index].authority.expires_at) >
        Date.parse(ended[newest].authority.expires_at)
      ) {
        newest = index;
      }
    }
    [established] = ended.splice(newest, 1);
  }
  const pruned =
    ended === undefined || ended.length === 0
      ? {}
      : { superseded: ended.map(row => row.authority.binding_hash) };
  if (established === undefined && initialCount === 0) {
    // No live row, no credential and no flow: every presented binding is past its deadline. A
    // publication can still commit just after the deadline it was admitted before, so a live
    // reservation keeps the retry answer instead of expiring the cookie that publish is issuing.
    if (!expired) return { kind: 'unavailable', reason: 'no_candidate' };
    return liveReservation
      ? { kind: 'unavailable', reason: 'expired_binding_reserved' }
      : { kind: 'stale', reason: 'expired_binding' };
  }
  if (established === undefined && initialCount > 1) {
    // Several unused bindings name no session. With no credential and no publication in flight the
    // browser is signed out, so competing sign-in starts must not block it as a retry.
    return credentials.size === 0 && !liveReservation
      ? { kind: 'stale', reason: 'unused_candidates' }
      : { kind: 'unavailable', reason: 'competing_initial' };
  }
  const chosen = established ?? initial;
  if (chosen === undefined) return { kind: 'unavailable', reason: 'no_candidate' };
  const { authority } = chosen;

  const expiry = Date.parse(authority.expires_at);
  if (!Number.isFinite(expiry)) return { kind: 'unavailable', reason: 'expiry' };
  if (authority.state === 'initial') {
    if (credentials.size !== 0) {
      // An unused binding holds no session, so a credential for another generation names none.
      return liveReservation
        ? { kind: 'unavailable', reason: 'competing_initial' }
        : { kind: 'stale', reason: 'unused_credential' };
    }
    return { kind: 'initial', authority };
  }
  if (authority.state === 'ended') {
    if (
      authority.family !== null ||
      authority.user_id !== null ||
      authority.credential_hash !== null
    ) {
      return { kind: 'unavailable', reason: 'ended_shape' };
    }
    return { kind: 'ended', authority, ...pruned };
  }
  if (
    authority.state !== 'live' ||
    (authority.family !== 'uts' && authority.family !== 'nextauth') ||
    authority.user_id === null ||
    authority.credential_hash === null
  )
    return { kind: 'unavailable', reason: 'live_shape' };

  const credential = credentials.get(authority.generation);
  if (credential !== undefined && hash(credential) !== authority.credential_hash)
    return { kind: 'unavailable', reason: 'credential_mismatch' };
  if (expiry <= now) return { kind: 'recoverable', authority, retirement: 'expired', ...pruned };
  if (credential !== undefined) return { kind: 'current', chosen, credential, ...pruned };
  return authority.family === 'nextauth'
    ? { kind: 'recoverable', authority, retirement: 'local', ...pruned }
    : { kind: 'missing_credential', authority, ...pruned };
}

/**
 * Reads the scoped browser authority row and LEFT JOINs its owning `kilocode_users` row in one
 * primary SELECT so warm authenticated requests avoid separate user and pepper round-trips.
 */
export async function readBrowserAuthorityWithUser(
  cookieHeader: string | null,
  secure: boolean,
  connection: DrizzleConnection = db
): Promise<BrowserAuthorityWithUserRead> {
  if (cookieHeader === null) return { kind: 'unbound' };
  const parsed = parseBrowserAuthorityCookies(cookieHeader, secure);
  if (parsed === null)
    return rejectBrowserAuthority({ kind: 'unavailable', reason: 'cookie_parse' });
  const { bindings, credentials } = parsed;
  if (bindings.size === 0) return { kind: 'unbound' };

  // One aggregated row per authority (jsonb_agg over no GROUP BY always yields one row), so
  // the lateral join never multiplies the candidate rows the classifier counts. The claims
  // are the same live rows the SSO resolver reads, matched on the joined user's domain. The
  // join condition skips the lateral entirely for rows with no email or a gmail.com domain,
  // which can never carry SSO authority; every other row reads byte-identical claims.
  const ssoClaims = ssoClaimsLateral(connection);
  try {
    const rows = await connection
      .select({
        authority: web_browser_authorities,
        user: kilocode_users,
        ssoClaims: ssoClaims.claims,
        ssoDomain: userEmailDomain,
      })
      .from(web_browser_authorities)
      .leftJoin(
        kilocode_users,
        and(
          eq(kilocode_users.id, web_browser_authorities.user_id),
          eq(web_browser_authorities.family, 'uts')
        )
      )
      .leftJoinLateral(ssoClaims, ssoClaimsJoinCondition)
      .where(inArray(web_browser_authorities.binding_hash, [...bindings.keys()]))
      .limit(bindings.size);
    const classified = classifySelectedAuthority(rows, bindings, credentials);
    if (classified.kind === 'unavailable' || classified.kind === 'stale')
      return rejectBrowserAuthority(classified);
    if (classified.kind !== 'current') return classified;
    const { chosen, ...current } = classified;
    return {
      ...current,
      authority: chosen.authority,
      user: chosen.user,
      ssoAuthority: ssoAuthorityForUser(chosen.user, chosen.ssoClaims, chosen.ssoDomain),
    };
  } catch {
    return rejectBrowserAuthority({ kind: 'unavailable', reason: 'database' });
  }
}

async function selectBrowserAuthority(
  cookieHeader: string | null,
  secure: boolean,
  tx?: DrizzleTransaction,
  connection: DrizzleConnection = db
): Promise<BrowserAuthorityRead> {
  if (cookieHeader === null) return { kind: 'unbound' };
  const parsed = parseBrowserAuthorityCookies(cookieHeader, secure);
  if (parsed === null)
    return rejectBrowserAuthority({ kind: 'unavailable', reason: 'cookie_parse' });
  const { bindings, credentials } = parsed;
  // An authority cookie whose binding cookie is gone can never be selected again: signed out.
  if (bindings.size === 0) return { kind: 'unbound' };

  try {
    const query = (tx ?? connection)
      .select()
      .from(web_browser_authorities)
      .where(inArray(web_browser_authorities.binding_hash, [...bindings.keys()]));
    const authorities = await (tx
      ? query.orderBy(web_browser_authorities.binding_hash).for('update')
      : query.limit(bindings.size));
    const classified = classifySelectedAuthority(
      authorities.map(authority => ({ authority })),
      bindings,
      credentials
    );
    if (classified.kind === 'unavailable' || classified.kind === 'stale')
      return rejectBrowserAuthority(classified);
    if (classified.kind !== 'current') return classified;
    const { chosen, ...current } = classified;
    return { ...current, authority: chosen.authority };
  } catch {
    return rejectBrowserAuthority({ kind: 'unavailable', reason: 'database' });
  }
}

export async function endInitialBrowserSession(
  cookieHeader: string | null,
  secure: boolean,
  expected: BrowserAuthority,
  userId: string,
  pepper: string | null,
  revokeAll: boolean
): Promise<boolean> {
  const end = async (tx: DrizzleTransaction) => {
    // Publication takes the account lock before the authority lock. Recheck both
    // snapshots under those locks before rotating the account pepper.
    const [user] = await tx
      .select({ web_session_pepper: kilocode_users.web_session_pepper })
      .from(kilocode_users)
      .where(eq(kilocode_users.id, userId))
      .for('update');
    if (!user || !isWebSessionCurrent(pepper, user)) return false;
    const selected = await selectBrowserAuthority(cookieHeader, secure, tx);
    if (
      selected.kind !== 'initial' ||
      selected.authority.binding_hash !== expected.binding_hash ||
      selected.authority.generation !== expected.generation
    ) {
      return false;
    }
    const reservation = browserReservation(selected.authority);
    if (reservation.kind !== 'idle') {
      if (reservation.kind !== 'issue') return false;
      const [cleared] = await tx
        .update(web_browser_authorities)
        .set(idleReservation)
        .where(
          and(
            eq(web_browser_authorities.binding_hash, expected.binding_hash),
            eq(web_browser_authorities.generation, expected.generation),
            eq(web_browser_authorities.reservation_hash, reservation.hash),
            lte(web_browser_authorities.reservation_expires_at, sql`clock_timestamp()`)
          )
        )
        .returning({ generation: web_browser_authorities.generation });
      if (cleared === undefined) return false;
    }
    if (revokeAll) {
      await revokeWebSessions(userId, tx);
    }
    return true;
  };
  const ended = await db.transaction(end);
  if (ended && revokeAll) bumpBrowserSessionReadEpoch();
  return ended;
}

/** Answers false when the generation already holds its limit of live continuations for the kind. */
export async function storeBrowserContinuation(
  proof: string,
  authority: Pick<BrowserAuthority, 'binding_hash' | 'generation'>,
  init: Pick<BrowserContinuation, 'kind'> &
    Partial<Pick<BrowserContinuation, 'user_id' | 'captcha_guid' | 'facts'>>,
  lifetimeSeconds = PROOF_LIFETIME_SECONDS
): Promise<boolean> {
  // A subject-less `uts_start` needs no subject-availability read, so it locks the authority
  // first and then counts live `uts_start` rows and inserts in a second statement under the
  // same transaction (matching `sign_out` so READ COMMITTED sees concurrent starts).
  if (init.kind === 'uts_start' && init.user_id == null && init.captcha_guid == null) {
    const facts = init.facts == null ? null : JSON.stringify(init.facts);
    return db.transaction(async tx => {
      const locked = await tx.execute<{ binding_hash: string }>(sql`
        SELECT binding_hash, generation
        FROM web_browser_authorities
        WHERE binding_hash = ${authority.binding_hash}
          AND generation = ${authority.generation}::uuid
          AND binding_expires_at > now()
        FOR NO KEY UPDATE
      `);
      if (locked.rows.length === 0) {
        throw new Error('Browser continuation authority is no longer current');
      }
      const stored = await tx.execute<{ proof_hash: string }>(sql`
        WITH live AS (
          SELECT count(*)::int AS count
          FROM web_browser_continuations c
          WHERE c.binding_hash = ${authority.binding_hash}
            AND c.generation = ${authority.generation}::uuid
            AND c.kind = 'uts_start'
            AND c.expires_at > now()
        )
        INSERT INTO web_browser_continuations
          (proof_hash, binding_hash, generation, kind, user_id, captcha_guid, facts, expires_at)
        SELECT ${hash(proof)}, ${authority.binding_hash}, ${authority.generation}::uuid, 'uts_start',
          NULL, NULL, ${facts}::jsonb, ${deadline(lifetimeSeconds)}::timestamptz
        FROM live
        WHERE live.count < ${MAX_LIVE_UTS_START_CONTINUATIONS}
        RETURNING proof_hash
      `);
      return stored.rows.length > 0;
    });
  }
  // A `sign_out` preparation with a subject locks the user first (the account-deletion order)
  // and the authority second, then counts live receipts and inserts, all parameterized. The
  // live-receipt count and insert are a second statement because under READ COMMITTED one
  // statement's snapshot predates the authority lock wait and would miss a concurrent
  // preparation's committed receipt; the transaction holds both row locks across both.
  if (init.kind === 'sign_out' && init.user_id != null && init.captcha_guid == null) {
    const userId = init.user_id;
    const facts = init.facts == null ? null : JSON.stringify(init.facts);
    return db.transaction(async tx => {
      const {
        rows: [locked],
      } = await tx.execute<{ authorized: boolean }>(sql`
        WITH locked_user AS MATERIALIZED (
          SELECT id
          FROM kilocode_users
          WHERE id = ${userId}
            AND NOT COALESCE(${goneOrDeletingBlockedReasonSql(kilocode_users.blocked_reason)}, false)
          FOR SHARE
        ), locked_auth AS MATERIALIZED (
          SELECT a.binding_hash, a.generation
          FROM web_browser_authorities a
          WHERE a.binding_hash = ${authority.binding_hash}
            AND a.generation = ${authority.generation}::uuid
            AND a.binding_expires_at > now()
            AND EXISTS (SELECT 1 FROM locked_user)
          FOR NO KEY UPDATE OF a
        )
        SELECT EXISTS (SELECT 1 FROM locked_user)
          AND EXISTS (SELECT 1 FROM locked_auth) AS authorized
      `);
      if (locked?.authorized !== true) {
        throw new Error('Browser continuation authority is no longer current');
      }
      const stored = await tx.execute<{ proof_hash: string }>(sql`
        WITH live AS (
          SELECT count(*)::int AS count
          FROM web_browser_continuations c
          WHERE c.binding_hash = ${authority.binding_hash}
            AND c.generation = ${authority.generation}::uuid
            AND c.kind = 'sign_out'
            AND c.expires_at > now()
        )
        INSERT INTO web_browser_continuations
          (proof_hash, binding_hash, generation, kind, user_id, captcha_guid, facts, expires_at)
        SELECT ${hash(proof)}, ${authority.binding_hash}, ${authority.generation}::uuid, 'sign_out',
          ${userId}, NULL, ${facts}::jsonb, ${deadline(lifetimeSeconds)}::timestamptz
        FROM live
        WHERE live.count < ${MAX_LIVE_SIGN_OUT_CONTINUATIONS}
        RETURNING proof_hash
      `);
      return stored.rows.length > 0;
    });
  }
  return db.transaction(async tx => {
    if (
      !(await continuationSubjectsAvailable(tx, init.user_id, init.captcha_guid)) ||
      !(await lockContinuationAuthority(tx, authority))
    ) {
      throw new Error('Browser continuation authority is no longer current');
    }
    if (init.kind === 'sign_out' || init.kind === 'uts_start') {
      const maxLive =
        init.kind === 'sign_out'
          ? MAX_LIVE_SIGN_OUT_CONTINUATIONS
          : MAX_LIVE_UTS_START_CONTINUATIONS;
      // The generation lock above serializes this count with every concurrent prepare.
      const [live] = await tx
        .select({ count: sql<number>`count(*)::int` })
        .from(web_browser_continuations)
        .where(
          and(
            eq(web_browser_continuations.binding_hash, authority.binding_hash),
            eq(web_browser_continuations.generation, authority.generation),
            eq(web_browser_continuations.kind, init.kind),
            gt(web_browser_continuations.expires_at, sql`now()`)
          )
        );
      if ((live?.count ?? 0) >= maxLive) return false;
    }
    const common = {
      binding_hash: authority.binding_hash,
      generation: authority.generation,
      expires_at: deadline(lifetimeSeconds),
    };
    await tx
      .insert(web_browser_continuations)
      .values({ ...init, ...common, proof_hash: hash(proof) });
    return true;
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
  unboundSession?: VerifiedBrowserBindingSession & { family: BrowserAuthorityFamily };
}): Promise<{ name: string; value: string; expires: Date } | null> {
  const { intentId, userId, cookieHeader, secure, lifetimeSeconds, unboundSession } = input;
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
  if (
    selected.kind !== 'unbound' ||
    hasScopedBrowserAuthority(cookieHeader) ||
    unboundSession?.userId !== userId
  ) {
    throw new Error('ChatGPT connection needs a current browser binding');
  }

  const legacy =
    unboundSession.family === 'nextauth'
      ? { session: unboundSession, signingSecret: await readNextAuthSecret() }
      : undefined;
  const { authority, binding, expiry } = await db.transaction(async tx => {
    // Preserve bootstrap for an untagged UTS session without keying it as NextAuth.
    if (
      legacy === undefined &&
      !(await lockConnectUser(tx, userId, unboundSession.webSessionPepper, 'share'))
    ) {
      throw new Error('ChatGPT connection owner is no longer available');
    }
    const initial =
      legacy === undefined
        ? initialBrowserBinding(lifetimeSeconds)
        : await getOrCreateLegacyBrowserBinding(tx, legacy.session, legacy.signingSecret);
    if (legacy === undefined) await tx.insert(web_browser_authorities).values(initial.authority);
    await tx.insert(web_browser_continuations).values({
      proof_hash: hash(proof),
      binding_hash: initial.authority.binding_hash,
      generation: initial.authority.generation,
      kind: 'oauth_start',
      user_id: userId,
      expires_at: deadline(lifetimeSeconds),
    });
    return initial;
  });
  return {
    name: `${secure ? '__Host-' : ''}${bindingCookieName(authority.binding_hash, legacy !== undefined)}`,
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
  expected: Pick<BrowserAuthority, 'binding_hash' | 'generation'>
): Promise<boolean> {
  const [matched] = await connection
    .select({ generation: web_browser_authorities.generation })
    .from(web_browser_authorities)
    .where(
      and(
        eq(web_browser_authorities.binding_hash, expected.binding_hash),
        eq(web_browser_authorities.generation, expected.generation),
        gt(web_browser_authorities.binding_expires_at, sql`now()`)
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

/**
 * Deletes a single-use auxiliary continuation bound to an existing authority
 * generation without touching `web_browser_authorities` reservations (which
 * belong to the main continuation's claim).
 */
export async function deleteBrowserContinuation(
  proof: string,
  bindingHash: string,
  generation: string,
  kind: BrowserContinuation['kind']
): Promise<BrowserContinuation | undefined> {
  const [row] = await db
    .delete(web_browser_continuations)
    .where(
      and(
        eq(web_browser_continuations.proof_hash, hash(proof)),
        eq(web_browser_continuations.binding_hash, bindingHash),
        eq(web_browser_continuations.generation, generation),
        eq(web_browser_continuations.kind, kind),
        gt(web_browser_continuations.expires_at, sql`now()`)
      )
    )
    .returning();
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

/**
 * The sign-out this browser still owes before it may sign in again: an expired plain `end`, or an
 * expired `end_all` that already rotated the pepper and awaits UTS confirmation. Null otherwise.
 *
 * Together with `browserReservationIsLive`, this MUST stay the exact complement of the `'issue'`
 * case in `claimableReservationSql`: a sign-in claims a reservation iff it is neither live nor a
 * pending end. Only `/api/auth/uts/end` may settle a pending end, so a start that sends such a
 * browser to UTS instead would leave its callback refusing the claim on every attempt.
 */
export function pendingBrowserEnd(
  authority: BrowserAuthority,
  now = Date.now()
): 'end' | 'end_all' | null {
  const reservation = browserReservation(authority);
  if (reservation.kind === 'end' && reservation.expiresAt <= now) return 'end';
  if (
    reservation.kind === 'end_all' &&
    reservation.phase === 'retire' &&
    reservation.expiresAt <= now
  )
    return 'end_all';
  return null;
}

/**
 * The single reservation-claimability rule shared by the Drizzle query-builder paths and the raw
 * continuation-claim CTEs: an idle reservation, or an expired one the effective action may take
 * over. A sign-out everywhere that already rotated the pepper has not been confirmed by UTS, so
 * only another end-all may continue it; a plain end would erase it. Outside production Web has no
 * subject-end grant, so callers may opt out to let a this-browser sign-out finish. An expired
 * end-all that never rotated the pepper changed nothing; a sign-in may take it over, while a
 * rotated one stays reserved for its UTS confirmation.
 */
function claimableReservationSql(
  effectiveAction: SQL,
  protectRotatedEndAll: boolean,
  authority: SQL = sql`web_browser_authorities`
): SQL {
  const column = (name: string) => sql`${authority}.${sql.identifier(name)}`;
  return sql`(${column('reservation_hash')} IS NULL OR (
    ${column('reservation_expires_at')} <= now() AND (
      CASE ${effectiveAction}
        WHEN 'end' THEN ${
          protectRotatedEndAll ? sql`${column('reservation_rotated')} = ${false}` : sql`true`
        }
        WHEN 'end_all' THEN (${column('reservation_action')} = 'issue'
          OR ${column('reservation_action')} = 'end_all')
        WHEN 'issue' THEN (${column('reservation_action')} = 'issue'
          OR (${column('reservation_action')} = 'end_all' AND NOT ${column('reservation_rotated')}))
        ELSE false
      END
    )
  ))`;
}

function claimableReservation(action: BrowserAuthorityAction, protectRotatedEndAll = true): SQL {
  return claimableReservationSql(sql`${action}`, protectRotatedEndAll);
}

const idleReservation = {
  reservation_hash: null,
  reservation_action: null,
  reservation_rotated: false,
  reservation_expires_at: null,
};

export function isUtsRolloutRefusal(authority: BrowserAuthority): boolean {
  return authority.state === 'ended' && authority.last_end_hash === UTS_ROLLOUT_REFUSED;
}

export function isBrowserStartRecovery(authority: BrowserAuthority, family?: 'uts'): boolean {
  return (
    authority.state === 'ended' &&
    (authority.last_end_hash === UTS_BROWSER_START_RECOVERY ||
      (family === undefined && authority.last_end_hash === BROWSER_START_RECOVERY))
  );
}

/**
 * A same-origin start can reconcile a dead generation without issuing a new binding. A `current`
 * read is dead only once the caller has confirmed that the server answers its NextAuth session as
 * signed out (a rotated pepper, a removed account); only a NextAuth generation can end this way.
 */
export async function recoverBrowserAuthority(
  read: Extract<BrowserAuthorityRead, { kind: 'recoverable' | 'ended' | 'current' }>,
  cookieHeader: string | null,
  secure: boolean,
  startState?: string
): Promise<{ authority: BrowserAuthority; setCookies: readonly string[] } | undefined> {
  const { authority } = read;
  if (read.kind === 'ended' && (startState === undefined || !isBrowserStartRecovery(authority))) {
    return undefined;
  }
  const parsed = cookieHeader === null ? null : parseBrowserAuthorityCookies(cookieHeader, secure);
  if (!parsed?.bindings.has(authority.binding_hash)) return undefined;
  const credential = parsed.credentials.get(authority.generation);
  if (
    credential !== undefined &&
    (read.kind === 'ended' ||
      (read.kind === 'recoverable' && read.retirement === 'local') ||
      hash(credential) !== authority.credential_hash)
  ) {
    return undefined;
  }
  const recoveryMarker =
    authority.family === 'uts' || isBrowserStartRecovery(authority, 'uts')
      ? UTS_BROWSER_START_RECOVERY
      : BROWSER_START_RECOVERY;
  const recover = async (connection: DrizzleConnection) => {
    const [ended] = await connection
      .update(web_browser_authorities)
      .set({
        ...idleReservation,
        state: 'ended',
        generation: randomUUID(),
        family: null,
        user_id: null,
        credential_hash: null,
        ...(startState === undefined ? {} : { last_end_hash: recoveryMarker }),
      })
      .where(
        and(
          eq(web_browser_authorities.binding_hash, authority.binding_hash),
          eq(web_browser_authorities.generation, authority.generation),
          eq(web_browser_authorities.state, read.kind === 'ended' ? 'ended' : 'live'),
          gt(web_browser_authorities.binding_expires_at, sql`now()`),
          claimableReservation('end'),
          read.kind === 'ended'
            ? eq(web_browser_authorities.last_end_hash, recoveryMarker)
            : read.kind === 'recoverable' && read.retirement === 'expired'
              ? lte(web_browser_authorities.expires_at, sql`now()`)
              : eq(web_browser_authorities.family, 'nextauth')
        )
      )
      .returning();
    return ended;
  };
  const ended =
    startState === undefined
      ? await recover(db)
      : await db.transaction(async tx => {
          const next = await recover(tx);
          if (next === undefined) return undefined;
          await tx.insert(web_browser_continuations).values({
            proof_hash: hash(startState),
            binding_hash: next.binding_hash,
            generation: next.generation,
            kind: 'uts_start',
            expires_at: deadline(600),
          });
          return next;
        });
  if (ended === undefined) return undefined;
  bumpBrowserSessionReadEpoch();
  return {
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
  replaceOperation?: string,
  protectRotatedEndAll = true
): Promise<boolean> {
  const [reserved] = await connection
    .update(web_browser_authorities)
    .set({
      reservation_hash: hash(operation),
      reservation_action: action,
      // A new end-all that takes over an expired one which already rotated the pepper continues it.
      reservation_rotated:
        action === 'end_all'
          ? sql`(${web_browser_authorities.reservation_action} is not distinct from 'end_all' and ${web_browser_authorities.reservation_rotated})`
          : false,
      reservation_expires_at: expiresAt,
    })
    .where(
      and(
        eq(web_browser_authorities.binding_hash, binding),
        eq(web_browser_authorities.generation, generation),
        replaceOperation === undefined
          ? claimableReservation(action, protectRotatedEndAll)
          : or(
              claimableReservation(action, protectRotatedEndAll),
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

export type OpenAiConnectSessionProof = {
  webSessionPepper: string | null;
  verifiedExpiresAt?: string;
};

export async function consumeOpenAiConnectIntent(
  stateCorrelation: string,
  expected: BrowserAuthority,
  intentId: string,
  userId: string,
  session: OpenAiConnectSessionProof
): Promise<boolean> {
  return db
    .transaction(async tx => {
      // Match end-all and account deletion's user → authority lock order. For a legacy
      // session on an initial binding, the pepper is its persisted revocation fence.
      if (!(await lockConnectUser(tx, userId, session.webSessionPepper, 'share'))) return false;
      const [current] = await tx
        .select()
        .from(web_browser_authorities)
        .where(
          and(
            eq(web_browser_authorities.binding_hash, expected.binding_hash),
            eq(web_browser_authorities.generation, expected.generation)
          )
        )
        .for('no key update');
      if (current === undefined) return false;
      const now = Date.now();
      const reservation = browserReservation(current);
      const authorityMatchesSession =
        current.state === 'initial'
          ? current.family === null && current.user_id === null && current.credential_hash === null
          : current.state === 'live' &&
            current.user_id === userId &&
            current.family === expected.family &&
            current.credential_hash === expected.credential_hash;
      if (
        !(Math.min(Date.parse(current.binding_expires_at), Date.parse(current.expires_at)) > now) ||
        current.state !== expected.state ||
        !authorityMatchesSession ||
        (reservation.kind !== 'idle' &&
          (reservation.kind !== 'issue' || reservation.expiresAt > now))
      ) {
        return false;
      }
      const rows = await tx
        .delete(web_browser_continuations)
        .where(
          and(
            eq(web_browser_continuations.binding_hash, expected.binding_hash),
            eq(web_browser_continuations.generation, expected.generation),
            eq(web_browser_continuations.kind, 'oauth_start'),
            eq(web_browser_continuations.user_id, userId),
            gt(web_browser_continuations.expires_at, sql`clock_timestamp()`),
            // The initial binding's deadline is independent of the credential that signed in.
            current.state === 'initial'
              ? sql`${session.verifiedExpiresAt ?? null}::timestamptz > clock_timestamp()`
              : undefined,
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

/**
 * Consumes a claimed continuation kind and reserves its authority in one autocommit statement.
 * `locked_auth` locks the authority row `FOR NO KEY UPDATE` under the live-binding fence first;
 * `claimed` deletes the continuation `USING locked_auth` only when `fence` and the shared
 * claimability predicate allow it, so a failed claim deletes nothing; `updated` then writes the
 * reservation derived from `updateAction` `FROM claimed`.
 */
async function consumeContinuationCte(options: {
  proof: string;
  expected: BrowserAuthority;
  operation: string;
  kind: BrowserContinuation['kind'];
  protectRotatedEndAll: boolean;
  fence: SQL;
  claimAction: SQL;
  updateAction: SQL;
}): Promise<BrowserContinuation | undefined> {
  const {
    proof,
    expected,
    operation,
    kind,
    protectRotatedEndAll,
    fence,
    claimAction,
    updateAction,
  } = options;
  const result = await db.execute(sql`
    WITH locked_auth AS (
      SELECT a.binding_hash, a.generation, a.reservation_hash, a.reservation_action,
        a.reservation_rotated, a.reservation_expires_at
      FROM web_browser_authorities a
      WHERE a.binding_hash = ${expected.binding_hash}
        AND a.generation = ${expected.generation}::uuid
        AND a.binding_expires_at > now()
      FOR NO KEY UPDATE
    ), claimed AS (
      DELETE FROM web_browser_continuations c
      USING locked_auth a
      WHERE c.proof_hash = ${hash(proof)}
        AND c.binding_hash = a.binding_hash
        AND c.generation = a.generation
        AND c.kind = ${kind}
        AND c.expires_at > now()
        AND ${fence}
        AND ${claimableReservationSql(claimAction, protectRotatedEndAll, sql`a`)}
      RETURNING c.proof_hash, c.binding_hash, c.generation, c.kind, c.user_id,
        c.captcha_guid, c.facts, c.expires_at
    ), updated AS (
      UPDATE web_browser_authorities auth
      SET reservation_hash = ${hash(operation)},
        reservation_action = ${updateAction},
        reservation_rotated = CASE WHEN ${updateAction} = 'end_all'
          THEN (a.reservation_action IS NOT DISTINCT FROM 'end_all' AND a.reservation_rotated)
          ELSE false END,
        reservation_expires_at = claimed.expires_at
      FROM claimed, locked_auth a
      WHERE auth.binding_hash = a.binding_hash
        AND auth.generation = a.generation
        AND auth.binding_expires_at > now()
      RETURNING auth.generation
    )
    SELECT claimed.proof_hash, claimed.binding_hash, claimed.generation, claimed.kind,
      claimed.user_id, claimed.captcha_guid, claimed.facts, claimed.expires_at
    FROM claimed JOIN updated ON true
  `);
  const [claimed] = z.array(continuationRowSchema).parse(result.rows);
  return claimed;
}

export async function consumeBrowserContinuation(
  proof: string,
  expected: BrowserAuthority,
  kind: BrowserContinuation['kind'],
  action: BrowserAuthorityAction | null | 'sign_out_facts',
  operation:
    | string
    | { onClaim: (row: BrowserContinuation) => string | null }
    | { operation: string; facts: null; userId: string | null } = proof,
  replaceOperation?: string,
  protectRotatedEndAll = true
): Promise<BrowserContinuation | undefined> {
  if (action === 'sign_out_facts') {
    if (kind !== 'sign_out' || typeof operation !== 'string' || replaceOperation !== undefined) {
      throw new Error('sign_out_facts requires kind=sign_out with a string operation');
    }
    const userFence = expected.user_id !== null ? sql`c.user_id = ${expected.user_id}` : sql`true`;
    return consumeContinuationCte({
      proof,
      expected,
      operation,
      kind: 'sign_out',
      protectRotatedEndAll,
      fence: sql`${userFence} AND (c.facts #>> '{}') IN ('end', 'end_all')`,
      claimAction: sql`(c.facts #>> '{}')`,
      updateAction: sql`(claimed.facts #>> '{}')`,
    });
  }
  if (kind === 'uts_start' && action === 'issue' && replaceOperation === undefined) {
    const claim = (claimedOperation: string, fence: SQL) =>
      consumeContinuationCte({
        proof,
        expected,
        operation: claimedOperation,
        kind: 'uts_start',
        protectRotatedEndAll,
        fence,
        claimAction: sql`'issue'`,
        updateAction: sql`'issue'`,
      });
    if (typeof operation === 'string') {
      return claim(operation, sql`true`);
    }
    if (!('onClaim' in operation)) {
      return claim(
        operation.operation,
        operation.userId === null
          ? sql`c.facts IS NULL AND c.user_id IS NULL`
          : sql`c.facts IS NULL AND c.user_id = ${operation.userId}`
      );
    }
  }
  // Match deletion's user → authority → continuation lock order for owned conversions.
  return db
    .transaction(async tx => {
      // Lock the authority row first, then claim the continuation: the same authority →
      // continuation order the reserve-then-delete sequence held (a caller's user lock still
      // precedes both). One UPDATE then writes the reservation the two writes used to split.
      if (!(await lockContinuationAuthority(tx, expected))) return undefined;
      const claimable = and(
        eq(web_browser_continuations.proof_hash, hash(proof)),
        eq(web_browser_continuations.binding_hash, expected.binding_hash),
        eq(web_browser_continuations.generation, expected.generation),
        eq(web_browser_continuations.kind, kind),
        gt(web_browser_continuations.expires_at, sql`now()`),
        ...((kind === 'passkey_current' || kind === 'sign_out') && expected.user_id !== null
          ? [eq(web_browser_continuations.user_id, expected.user_id)]
          : [])
      );
      const [claimed] = await tx.delete(web_browser_continuations).where(claimable).returning();
      if (claimed === undefined) throw claimLost;
      // Select the final operation under the same lock; refusal rolls back the claim.
      let claimedOperation: string | null;
      if (typeof operation === 'string') {
        claimedOperation = operation;
      } else if ('onClaim' in operation) {
        claimedOperation = operation.onClaim(claimed);
      } else {
        claimedOperation =
          claimed.facts === null && claimed.user_id === operation.userId
            ? operation.operation
            : null;
      }
      if (claimedOperation === null) throw claimLost;
      const reservationClaimable = (reservationAction: BrowserAuthorityAction) =>
        replaceOperation === undefined
          ? claimableReservation(reservationAction, protectRotatedEndAll)
          : or(
              claimableReservation(reservationAction, protectRotatedEndAll),
              and(
                eq(web_browser_authorities.reservation_hash, hash(replaceOperation)),
                eq(web_browser_authorities.reservation_action, 'issue'),
                gt(web_browser_authorities.reservation_expires_at, sql`now()`)
              )
            );
      const bindingFence = and(
        eq(web_browser_authorities.binding_hash, expected.binding_hash),
        eq(web_browser_authorities.generation, expected.generation),
        gt(web_browser_authorities.binding_expires_at, sql`now()`)
      );
      if (action === null) {
        const [released] = await tx
          .update(web_browser_authorities)
          .set(idleReservation)
          .where(and(bindingFence, reservationClaimable('issue')))
          .returning({ generation: web_browser_authorities.generation });
        if (released === undefined) throw claimLost;
      } else {
        const [reserved] = await tx
          .update(web_browser_authorities)
          .set({
            reservation_hash: hash(claimedOperation),
            reservation_action: action,
            reservation_rotated:
              action === 'end_all'
                ? sql`(${web_browser_authorities.reservation_action} is not distinct from 'end_all' and ${web_browser_authorities.reservation_rotated})`
                : false,
            reservation_expires_at:
              kind === 'legacy_sign_in' ? deadline(ISSUE_LEASE_SECONDS) : claimed.expires_at,
            ...(kind === 'legacy_sign_in' &&
            replaceOperation !== undefined &&
            expected.family === 'uts'
              ? ({ state: 'ended', family: null, user_id: null, credential_hash: null } as const)
              : {}),
          })
          .where(and(bindingFence, reservationClaimable(action)))
          .returning({ generation: web_browser_authorities.generation });
        if (reserved === undefined) throw claimLost;
      }
      return claimed;
    })
    .then(claimed => {
      if (
        claimed !== undefined &&
        action !== null &&
        kind === 'legacy_sign_in' &&
        replaceOperation !== undefined &&
        expected.family === 'uts'
      ) {
        bumpBrowserSessionReadEpoch();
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

/**
 * Puts back the continuation a claim consumed when the caller could not publish its result. The
 * same browser retries the same callback with the transaction cookie it still holds, and the
 * row's own deadline bounds that retry; a successful publication never restores anything, so the
 * single-use claim still closes every replay after the sign-in commits. A row already restored or
 * claimed again is left alone.
 */
export async function restoreBrowserContinuation(
  continuation: BrowserContinuation,
  connection: DrizzleConnection = db
): Promise<void> {
  await connection.insert(web_browser_continuations).values(continuation).onConflictDoNothing();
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
    retirement?: BrowserSessionRetirement;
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
    if (observed === undefined) {
      // The credential cookie is gone but the binding and the authority row remain. The exchange
      // is the proof: publishing is safe only for the row's own account, never another subject.
      if (expected.user_id === null || expected.user_id !== publication.userId) return null;
    } else if (hash(observed) !== expected.credential_hash) {
      return null;
    }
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
        ...(expected.last_end_hash === ACCOUNT_DELETION_SETTLED ||
        isBrowserStartRecovery(expected) ||
        isUtsRolloutRefusal(expected)
          ? { last_end_hash: null }
          : {}),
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
    if (row !== undefined && publication.retirement !== undefined) {
      await storeBrowserSessionRetirement(tx, publication.retirement);
    }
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

/**
 * Expires authority cookies the request presented. Without `bindings`: every binding and every
 * generation the parser recognizes, for a `stale` read (no presented cookie can name a session)
 * and for an explicit browser reset, so the next request carries none. With `bindings`: only the
 * cookies of those binding hashes, in either name form.
 */
export function presentedBrowserAuthorityCookies(
  cookieHeader: string,
  secure: boolean,
  bindings?: ReadonlySet<string>
): string[] {
  const hostPrefix = secure ? '__Host-' : '';
  const bindingPrefix = `${hostPrefix}${BINDING_COOKIE_PREFIX}`;
  const sessionPrefix = `${hostPrefix}${SESSION_COOKIE_PREFIX}`;
  const expired: string[] = [];
  for (const pair of cookieHeader.split(';')) {
    const separator = pair.indexOf('=');
    if (separator === -1) continue;
    const name = pair.slice(0, separator).trim();
    if (bindings === undefined) {
      if (!name.startsWith(bindingPrefix) && !name.startsWith(sessionPrefix)) continue;
    } else {
      if (!name.startsWith(bindingPrefix)) continue;
      const binding = name.slice(bindingPrefix.length);
      const bindingHash = binding.endsWith(LEGACY_BOOTSTRAP_COOKIE_SUFFIX)
        ? binding.slice(0, -LEGACY_BOOTSTRAP_COOKIE_SUFFIX.length)
        : binding;
      if (!bindings.has(bindingHash)) continue;
    }
    expired.push(`${name}=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax${secure ? '; Secure' : ''}`);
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
  if (cookieHeader === null || selected.kind === 'unavailable' || selected.kind === 'initial') {
    return [];
  }
  // A stale browser holds no session in any presented cookie, so all of them may be cleared.
  if (selected.kind === 'stale') return presentedBrowserAuthorityCookies(cookieHeader, secure);
  const superseded = selected.kind === 'unbound' ? undefined : selected.superseded;
  if (superseded === undefined && !hasScopedBrowserAuthority(cookieHeader)) return [];
  const parsed = parseBrowserAuthorityCookies(cookieHeader, secure);
  if (parsed === null) return [];
  if (selected.kind === 'unbound') {
    return parsed.bindings.size === 0 ? observedPredecessors(parsed.credentials, secure) : [];
  }
  if (!parsed.bindings.has(selected.authority.binding_hash)) return [];
  // The ended bindings the read did not select carry no session: expire them beside it.
  const expired: string[] =
    superseded === undefined
      ? []
      : presentedBrowserAuthorityCookies(cookieHeader, secure, new Set(superseded));
  if (selected.kind === 'ended' && parsed.credentials.has(selected.authority.generation)) {
    return expired;
  }
  expired.push(...observedPredecessors(parsed.credentials, secure, selected.authority.generation));
  return expired;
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
  bumpBrowserSessionReadEpoch();
  return observedPredecessors(parsed.credentials, secure);
}

/** Rows one browser cleanup delete statement removes at most. */
const BROWSER_AUTHORITY_CLEANUP_BATCH_SIZE = 5_000;
/** Delete statements one browser table cleanup run issues at most. */
const BROWSER_AUTHORITY_CLEANUP_MAX_BATCHES = 10;

export async function cleanupExpiredBrowserAuthorityRows(now: Date): Promise<void> {
  const cutoff = now.toISOString();
  // An expired binding names no browser that could still continue its sign-out, so an expired
  // reservation of any kind goes with it, a rotated sign-out everywhere included.
  for (let batch = 0; batch < BROWSER_AUTHORITY_CLEANUP_MAX_BATCHES; batch += 1) {
    const result = await db.execute(sql`
      DELETE FROM ${web_browser_authorities}
      WHERE binding_hash IN (
        SELECT binding_hash FROM ${web_browser_authorities}
        WHERE (
          reservation_hash IS NULL
          OR reservation_expires_at <= now()
        )
        AND binding_expires_at < ${cutoff}::timestamptz
        ORDER BY binding_expires_at ASC
        LIMIT ${BROWSER_AUTHORITY_CLEANUP_BATCH_SIZE}
        FOR UPDATE SKIP LOCKED
      )
    `);
    const batchDeleted = result.rowCount ?? 0;
    if (batchDeleted < BROWSER_AUTHORITY_CLEANUP_BATCH_SIZE) break;
  }

  for (let batch = 0; batch < BROWSER_AUTHORITY_CLEANUP_MAX_BATCHES; batch += 1) {
    const result = await db.execute(sql`
      DELETE FROM ${web_browser_continuations}
      WHERE proof_hash IN (
        SELECT proof_hash FROM ${web_browser_continuations}
        WHERE expires_at < ${cutoff}::timestamptz
        ORDER BY expires_at ASC
        LIMIT ${BROWSER_AUTHORITY_CLEANUP_BATCH_SIZE}
        FOR UPDATE SKIP LOCKED
      )
    `);
    const batchDeleted = result.rowCount ?? 0;
    if (batchDeleted < BROWSER_AUTHORITY_CLEANUP_BATCH_SIZE) break;
  }
}

export async function deleteUserBrowserAuthorities(
  connection: DrizzleTransaction,
  userId: string
): Promise<void> {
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
      UUID.test(userId) ? sql`${web_browser_continuations.captcha_guid} = ${userId}` : undefined,
      retired.length === 0
        ? undefined
        : inArray(
            web_browser_continuations.binding_hash,
            retired.map(row => row.binding)
          )
    )
  );
}
