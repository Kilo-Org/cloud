import 'server-only';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { and, eq, gt, inArray, isNull, lt, or, sql } from 'drizzle-orm';
import { web_browser_authorities, web_browser_continuations } from '@kilocode/db/schema';
import { db, type DrizzleConnection } from '@kilocode/web-shared/lib/drizzle';

const COOKIE_LIFETIME_SECONDS = 30 * 24 * 60 * 60;
const PROOF_LIFETIME_SECONDS = 120;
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

export type BrowserAuthority = typeof web_browser_authorities.$inferSelect;
export type BrowserContinuation = typeof web_browser_continuations.$inferSelect;
export type BrowserAuthorityAction = NonNullable<BrowserAuthority['reservation_action']>;
export type BrowserAuthorityFamily = NonNullable<BrowserAuthority['family']>;

export type BrowserAuthorityRead =
  | { kind: 'unbound' }
  | { kind: 'initial'; authority: BrowserAuthority }
  | { kind: 'ended'; authority: BrowserAuthority }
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

export async function createBrowserBinding(secure: boolean): Promise<string> {
  const binding = randomBytes(32).toString('base64url');
  const bindingHash = hash(binding);
  const expiry = new Date(
    (Math.floor(Date.now() / 1000) + INITIAL_BINDING_LIFETIME_SECONDS) * 1000
  );
  await db.insert(web_browser_authorities).values({
    binding_hash: bindingHash,
    generation: randomUUID(),
    state: 'initial',
    expires_at: expiry.toISOString(),
    binding_expires_at: expiry.toISOString(),
  });
  // An absolute deadline prevents late delivery from restarting an inert browser cookie's TTL.
  return bindingCookie(secure, bindingHash, binding, expiry);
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
    if (!Number.isFinite(expiry)) return { kind: 'unavailable' };
    if (authority.state === 'initial' && credentials.size !== 0) return { kind: 'unavailable' };
    if (expiry <= now || authority.state === 'ended') return { kind: 'ended', authority };
    if (authority.state === 'initial') return { kind: 'initial', authority };
    if (authority.state !== 'live') return { kind: 'unavailable' };

    const credential = credentials.get(authority.generation);
    if (credential === undefined) return { kind: 'ended', authority };
    if (hash(credential) !== authority.credential_hash) return { kind: 'unavailable' };
    return { kind: 'current', authority, credential };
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
  await db.insert(web_browser_continuations).values({
    ...init,
    proof_hash: hash(proof),
    binding_hash: authority.binding_hash,
    generation: authority.generation,
    expires_at: deadline(lifetimeSeconds),
  });
}

export async function replaceOAuthStartWithVerification(
  state: string,
  proof: string,
  expected: Pick<BrowserAuthority, 'binding_hash' | 'generation'>,
  facts: unknown,
  captchaGuid: string | null,
  userId: string | null
): Promise<boolean> {
  const [saved] = await db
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

export async function reserveBrowserAuthority(
  binding: string,
  generation: string,
  operation: string,
  action: BrowserAuthorityAction,
  connection: DrizzleConnection = db
): Promise<boolean> {
  const [reserved] = await connection
    .update(web_browser_authorities)
    .set({
      reservation_hash: hash(operation),
      reservation_action: action,
      reservation_rotated: false,
    })
    .where(
      and(
        eq(web_browser_authorities.binding_hash, binding),
        eq(web_browser_authorities.generation, generation),
        isNull(web_browser_authorities.reservation_hash),
        gt(web_browser_authorities.binding_expires_at, sql`now()`)
      )
    )
    .returning({ generation: web_browser_authorities.generation });
  return reserved !== undefined;
}

export async function consumeBrowserContinuation(
  proof: string,
  expected: BrowserAuthority,
  kind: BrowserContinuation['kind'],
  action: BrowserAuthorityAction | null
): Promise<BrowserContinuation | undefined> {
  return db.transaction(async tx => {
    if (
      !(await reserveBrowserAuthority(
        expected.binding_hash,
        expected.generation,
        proof,
        action ?? 'issue',
        tx
      ))
    ) {
      return undefined;
    }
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
    if (claimed === undefined || action === null) {
      await releaseBrowserAuthority(expected, proof, tx);
    } else {
      await tx
        .update(web_browser_authorities)
        .set({ reservation_expires_at: claimed.expires_at })
        .where(ownedReservation(expected, proof));
    }
    return claimed;
  });
}

export function ownsBrowserReservation(
  authority: BrowserAuthority,
  operation: string,
  action: BrowserAuthorityAction
): boolean {
  return authority.reservation_hash === hash(operation) && authority.reservation_action === action;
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
    .set({
      reservation_hash: null,
      reservation_action: null,
      reservation_rotated: false,
      reservation_expires_at: null,
    })
    .where(ownedReservation(expected, operation));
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
  const binding =
    firstPublication && cookieHeader !== null
      ? parseBrowserAuthorityCookies(cookieHeader, secure)?.bindings.get(expected.binding_hash)
      : undefined;
  if (firstPublication && binding === undefined) return null;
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
  const { generation } = publication;
  const [published] = await db
    .update(web_browser_authorities)
    .set({
      generation,
      family: publication.family,
      user_id: publication.userId,
      credential_hash: hash(publication.credential),
      state: 'live',
      expires_at: new Date(hardExpiry).toISOString(),
      ...(firstPublication ? { binding_expires_at: bindingExpiry.toISOString() } : {}),
      reservation_hash: null,
      reservation_action: null,
      reservation_rotated: false,
      reservation_expires_at: null,
    })
    .where(
      and(
        ownedReservation(expected, operation),
        eq(web_browser_authorities.reservation_action, 'issue'),
        gt(web_browser_authorities.binding_expires_at, sql`now()`)
      )
    )
    .returning({ generation: web_browser_authorities.generation });
  if (published === undefined) return null;
  const name = `${SESSION_COOKIE_PREFIX}${generation}`;
  const sessionCookie = browserCookie(
    secure,
    name,
    publication.credential,
    `Max-Age=${Math.floor((hardExpiry - now) / 1000)}`
  );
  return binding === undefined
    ? [sessionCookie]
    : [sessionCookie, bindingCookie(secure, expected.binding_hash, binding, bindingExpiry)];
}

export async function retireBrowserAuthority(
  expected: BrowserAuthority,
  operation: string,
  secure: boolean
): Promise<string | null> {
  const [retired] = await db
    .update(web_browser_authorities)
    .set({
      state: 'ended',
      generation: randomUUID(),
      family: null,
      user_id: null,
      credential_hash: null,
      expires_at: deadline(COOKIE_LIFETIME_SECONDS),
      reservation_hash: null,
      reservation_action: null,
      reservation_rotated: false,
      reservation_expires_at: null,
      last_end_hash: hash(operation),
    })
    .where(
      and(
        ownedReservation(expected, operation),
        or(
          eq(web_browser_authorities.reservation_action, 'end'),
          eq(web_browser_authorities.reservation_action, 'end_all')
        )
      )
    )
    .returning({ generation: web_browser_authorities.generation });
  return retired === undefined
    ? null
    : browserCookie(secure, `${SESSION_COOKIE_PREFIX}${expected.generation}`, '', 'Max-Age=0');
}

export async function cleanupExpiredBrowserAuthorityRows(now: Date): Promise<void> {
  const cutoff = now.toISOString();
  await db
    .delete(web_browser_continuations)
    .where(lt(web_browser_continuations.expires_at, cutoff));
  await db
    .delete(web_browser_authorities)
    .where(
      and(
        isNull(web_browser_authorities.reservation_hash),
        lt(web_browser_authorities.binding_expires_at, cutoff)
      )
    );
}

export async function deleteUserBrowserAuthorities(
  connection: DrizzleConnection,
  userId: string
): Promise<void> {
  await connection
    .delete(web_browser_continuations)
    .where(
      or(
        eq(web_browser_continuations.user_id, userId),
        sql`${web_browser_continuations.captcha_guid}::text = ${userId}`
      )
    );
  await connection
    .delete(web_browser_authorities)
    .where(eq(web_browser_authorities.user_id, userId));
}
