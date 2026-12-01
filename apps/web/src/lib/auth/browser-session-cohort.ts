import 'server-only';
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import * as z from 'zod';
import { readServerSecret } from '@kilocode/web-shared/lib/server-secret';
import {
  cookieValues,
  utsBrowserSessionEnvironment,
} from '@kilocode/web-shared/lib/uts-bff/browser-session-config';
import { findUserById } from '@kilocode/web-shared/lib/user/find-user-by-id';
import { getRedisClient } from '@kilocode/web-shared/lib/redis';

/**
 * D136 cohort routing for fresh browser sign-ins (design 5.5, rollout I1a).
 *
 * `UTS_BROWSER_SESSION_COHORT` widens which new sign-ins the app starts through the UTS browser
 * BFF instead of the legacy NextAuth form: `staff` first, then `canary` (10% of browsers), then
 * `all`. It is off unless set, and only takes effect where `UTS_BROWSER_SESSIONS` already serves
 * browser sessions, so a deployment that has not enabled UTS is unchanged.
 *
 * The assignment is a stable random browser id, signed with the Web-only cohort key and kept in an
 * HTTP-only cookie; a client cannot invent an id or pick its bucket. Staff eligibility is a verified
 * identity fact the caller resolves through the existing trust boundary (a server-bound browser
 * authority, then the staff policy); this module never derives it from a request value.
 *
 * Every chosen launch is one attempt: its proof cookie is named by a random attempt id and the
 * proof binds the browser id, the selected provider, the intended subject and the exact return
 * path. The expected subject is also kept per transaction state so a resumed or retried callback
 * still checks it. Freezing (setting the stage back to `off`) only stops new launches; it never
 * re-decides or interrupts an attempt that already started.
 */

/** The Web-only key for cohort assignment and launch proofs; never the NextAuth token secret. */
export const BROWSER_COHORT_SECRET = 'UTS_BROWSER_COHORT_KEY';

export type BrowserSessionCohortStage = 'off' | 'staff' | 'canary' | 'all';
export type BrowserSessionCohortRoute = 'uts' | 'legacy';

const COHORT_COOKIE = 'kilo-web-cohort';
const LAUNCH_COOKIE = 'kilo-web-cohort-start';
const SUBJECT_COOKIE = 'kilo-web-cohort-subject';
const TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;
const CANARY_PERCENT = 10;
const COHORT_LIFETIME_SECONDS = 180 * 24 * 60 * 60;
const ATTEMPT_LIFETIME_SECONDS = 600;
const LAUNCH_VERSION = 1;
const LAUNCH_LABEL = `kilo-web cohort launch v${LAUNCH_VERSION}.`;
const COHORT_LABEL = 'kilo-web browser cohort v1:';
const SUBJECT_LABEL = 'kilo-web cohort subject v1:';

/**
 * The cohort signing key, or null when the deployment has not provisioned it. Callers fail closed
 * while a stage is on: no assignment, no launch and no legacy pin without a verified key.
 */
export async function browserSessionCohortSecret(): Promise<string | null> {
  try {
    const secret = await readServerSecret(BROWSER_COHORT_SECRET);
    return /\S/.test(secret) ? secret : null;
  } catch {
    return null;
  }
}

/**
 * The rollout stage this deployment serves. Unset, unknown and malformed values are `off`, and a
 * deployment without UTS browser sessions never serves a stage at all.
 */
export function browserSessionCohortStage(
  runtime: Readonly<Record<string, string | undefined>> = process.env
): BrowserSessionCohortStage {
  if (utsBrowserSessionEnvironment(runtime) === null) return 'off';
  const value = runtime.UTS_BROWSER_SESSION_COHORT;
  return value === 'staff' || value === 'canary' || value === 'all' ? value : 'off';
}

function hostCookie(secure: boolean, name: string): string {
  return `${secure ? '__Host-' : ''}${name}`;
}

function signature(secret: string, label: string, value: string): string {
  return createHmac('sha256', secret).update(`${label}${value}`).digest('base64url');
}

function sameSignature(carried: string, expected: string): boolean {
  const left = Buffer.from(carried);
  const right = Buffer.from(expected);
  return left.length === right.length && timingSafeEqual(left, right);
}

function cookieValue(cookieHeader: string | null, name: string): string | null {
  const [value, duplicate] = cookieValues(cookieHeader, name);
  return value !== undefined && duplicate === undefined ? value : null;
}

export function browserCohortCookieName(secure: boolean): string {
  return hostCookie(secure, COHORT_COOKIE);
}

export function browserCohortLaunchCookieName(secure: boolean, attempt: string): string {
  return hostCookie(secure, `${LAUNCH_COOKIE}-${attempt}`);
}

export function browserCohortSubjectCookieName(secure: boolean, state: string): string {
  return hostCookie(secure, `${SUBJECT_COOKIE}-${state}`);
}

/** A random, attempt-specific id: two tabs never share a launch proof cookie name. */
export function browserCohortAttemptId(): string {
  return randomBytes(32).toString('base64url');
}

/** The browser's stable cohort id, verified against the cohort key, or null. */
export function readBrowserCohortId(
  cookieHeader: string | null,
  secure: boolean,
  secret: string
): string | null {
  const value = cookieValue(cookieHeader, browserCohortCookieName(secure));
  if (value === null) return null;
  const [id, carried] = value.split('.');
  if (id === undefined || carried === undefined || !TOKEN_PATTERN.test(id)) return null;
  return sameSignature(carried, signature(secret, COHORT_LABEL, id)) ? id : null;
}

/** Stable bucket 0–99 for a browser id; the same id always lands in the same bucket. */
export function browserCohortBucket(id: string): number {
  return (
    createHash('sha256')
      .update(`kilo-web browser cohort bucket v1:${id}`)
      .digest()
      .readUInt32BE(0) % 100
  );
}

function cohortCookie(secure: boolean, secret: string, id: string): string {
  return `${browserCohortCookieName(secure)}=${id}.${signature(secret, COHORT_LABEL, id)}; Path=/; Max-Age=${COHORT_LIFETIME_SECONDS}; HttpOnly; SameSite=Lax${secure ? '; Secure' : ''}`;
}

export type BrowserCohortAssignment = {
  cohort: BrowserSessionCohortRoute;
  /** The browser's stable, server-signed id, when the stage assigned one. */
  id: string | null;
  /** Set only when this request assigned the browser's stable id. */
  setCookie?: string;
};

function decideCohort(
  stage: BrowserSessionCohortStage,
  bucket: number,
  staff: boolean,
  holder: boolean
): BrowserSessionCohortRoute {
  if (holder || staff || stage === 'all') return 'uts';
  if (stage === 'canary' && bucket < CANARY_PERCENT) return 'uts';
  return 'legacy';
}

/**
 * The route this browser's already established assignment selects, without assigning anything. A
 * page that shows a setup call to action reads this, so a browser with no established id is never
 * given a fresh random draw on each render; only `all` (and a verified staff browser or an admitted
 * holder) selects UTS without one.
 */
export function evaluateBrowserSessionCohort(input: {
  stage: BrowserSessionCohortStage;
  secure: boolean;
  cookieHeader: string | null;
  secret: string;
  staff: boolean;
  holder: boolean;
}): BrowserCohortAssignment {
  if (input.stage === 'off') return { cohort: 'legacy', id: null };
  const id = readBrowserCohortId(input.cookieHeader, input.secure, input.secret);
  if (id === null) {
    return {
      cohort: decideCohort(input.stage, 100, input.staff, input.holder),
      id: null,
    };
  }
  return {
    cohort: decideCohort(input.stage, browserCohortBucket(id), input.staff, input.holder),
    id,
  };
}

/**
 * Choose the route for one fresh sign-in, before any new issuance, and keep the browser's stable id
 * (assigning one on the first eligible request). `staff` is a verified identity fact, and `holder`
 * marks a browser that already holds an admitted UTS session or a recovery, which always keeps UTS
 * even while new assignments are frozen.
 */
export function assignBrowserSessionCohort(input: {
  stage: BrowserSessionCohortStage;
  secure: boolean;
  cookieHeader: string | null;
  secret: string;
  staff: boolean;
  holder: boolean;
}): BrowserCohortAssignment {
  if (input.stage === 'off') return { cohort: 'legacy', id: null };
  const existing = readBrowserCohortId(input.cookieHeader, input.secure, input.secret);
  if (existing !== null) return evaluateBrowserSessionCohort(input);
  const id = randomBytes(32).toString('base64url');
  return {
    cohort: decideCohort(input.stage, browserCohortBucket(id), input.staff, input.holder),
    id,
    setCookie: cohortCookie(input.secure, input.secret, id),
  };
}

const launchSchema = z.strictObject({
  v: z.literal(LAUNCH_VERSION),
  /** Expiry, whole seconds since the epoch. */
  e: z.number().int().positive(),
  /** The attempt id, also the cookie name suffix. */
  a: z.string().regex(TOKEN_PATTERN),
  /** The browser's stable cohort id: the proof is useless in another browser. */
  i: z.string().regex(TOKEN_PATTERN),
  /** The intended subject, when the launch is a verified staff browser. */
  s: z.uuid().nullable(),
  /** The provider the visitor selected, when an OAuth form chose it. */
  p: z.string().nullable(),
  /** The return path this launch was chosen for. */
  r: z.string().min(1),
});

export type BrowserCohortLaunch = {
  attempt: string;
  cohortId: string;
  subject: string | null;
  provider: string | null;
  returnPath: string;
};

function signedJson(secret: string, label: string, payload: unknown): string {
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return `${body}.${signature(secret, label, body)}`;
}

function readSignedJson(secret: string, label: string, value: string): unknown {
  const [body, carried] = value.split('.');
  if (body === undefined || carried === undefined) return null;
  if (!sameSignature(carried, signature(secret, label, body))) return null;
  try {
    return JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
}

/**
 * The launch proof cookie `/api/auth/uts/start` requires while a stage is on, named for this
 * attempt. It binds the browser id, the selected provider, the intended subject and the exact
 * return path, and expires in ten minutes.
 */
export function mintBrowserCohortLaunch(input: {
  secure: boolean;
  secret: string;
  attempt: string;
  cohortId: string;
  subject: string | null;
  provider: string | null;
  returnPath: string;
  now?: number;
}): string {
  const value = signedJson(input.secret, LAUNCH_LABEL, {
    v: LAUNCH_VERSION,
    e: Math.floor((input.now ?? Date.now()) / 1000) + ATTEMPT_LIFETIME_SECONDS,
    a: input.attempt,
    i: input.cohortId,
    s: input.subject,
    p: input.provider,
    r: input.returnPath,
  } satisfies z.infer<typeof launchSchema>);
  return `${browserCohortLaunchCookieName(input.secure, input.attempt)}=${value}; Path=/; Max-Age=${ATTEMPT_LIFETIME_SECONDS}; HttpOnly; SameSite=Lax${input.secure ? '; Secure' : ''}`;
}

/** A verified launch proof for one attempt from the request, or null. */
export function readBrowserCohortLaunch(input: {
  secure: boolean;
  secret: string;
  cookieHeader: string | null;
  attempt: string;
  now?: number;
}): BrowserCohortLaunch | null {
  const name = browserCohortLaunchCookieName(input.secure, input.attempt);
  const value = cookieValue(input.cookieHeader, name);
  if (value === null) return null;
  const parsed = launchSchema.safeParse(readSignedJson(input.secret, LAUNCH_LABEL, value));
  if (
    !parsed.success ||
    parsed.data.e * 1000 <= (input.now ?? Date.now()) ||
    parsed.data.a !== input.attempt
  ) {
    return null;
  }
  return {
    attempt: parsed.data.a,
    cohortId: parsed.data.i,
    subject: parsed.data.s,
    provider: parsed.data.p,
    returnPath: parsed.data.r,
  };
}

const subjectSchema = z.strictObject({
  v: z.literal(LAUNCH_VERSION),
  e: z.number().int().positive(),
  st: z.string().regex(TOKEN_PATTERN),
  s: z.uuid(),
});

/**
 * The expected subject of a fresh launch, kept per transaction state: a resumed or retried
 * callback still sees it after its continued attempt was consumed. Signed, so the browser cannot
 * substitute another account.
 */
export function cohortSubjectCookie(input: {
  secure: boolean;
  secret: string;
  state: string;
  subject: string;
  now?: number;
}): string {
  const value = signedJson(input.secret, SUBJECT_LABEL, {
    v: LAUNCH_VERSION,
    e: Math.floor((input.now ?? Date.now()) / 1000) + ATTEMPT_LIFETIME_SECONDS,
    st: input.state,
    s: input.subject,
  } satisfies z.infer<typeof subjectSchema>);
  return `${browserCohortSubjectCookieName(input.secure, input.state)}=${value}; Path=/; Max-Age=${ATTEMPT_LIFETIME_SECONDS}; HttpOnly; SameSite=Lax${input.secure ? '; Secure' : ''}`;
}

export function readBrowserCohortSubject(input: {
  secure: boolean;
  secret: string;
  cookieHeader: string | null;
  state: string;
  now?: number;
}): string | null {
  const value = cookieValue(
    input.cookieHeader,
    browserCohortSubjectCookieName(input.secure, input.state)
  );
  if (value === null) return null;
  const parsed = subjectSchema.safeParse(readSignedJson(input.secret, SUBJECT_LABEL, value));
  if (
    !parsed.success ||
    parsed.data.e * 1000 <= (input.now ?? Date.now()) ||
    parsed.data.st !== input.state
  ) {
    return null;
  }
  return parsed.data.s;
}

/** Expire a transaction's expected-subject cookie once its callback has an answer. */
export function clearedBrowserCohortSubject(secure: boolean, state: string): string {
  return `${browserCohortSubjectCookieName(secure, state)}=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax${secure ? '; Secure' : ''}`;
}

const SUBJECT_BINDING_PREFIX = 'kilo-web:cohort-subject:';

/**
 * The launched subject kept server-side for one transaction, so a resumed or retried callback sees
 * it after its continued attempt was consumed and regardless of any browser cookie. It expires with
 * the transaction and is never read from a client value.
 */
export async function storeBrowserCohortSubjectBinding(
  state: string,
  subject: string
): Promise<void> {
  try {
    const redis = await getRedisClient();
    await redis.set(`${SUBJECT_BINDING_PREFIX}${state}`, subject, {
      ex: ATTEMPT_LIFETIME_SECONDS,
    });
  } catch {
    // The signed cookie and the continued attempt still carry the binding.
  }
}

export async function readBrowserCohortSubjectBinding(state: string): Promise<string | null> {
  try {
    const redis = await getRedisClient();
    const value = await redis.get<string>(`${SUBJECT_BINDING_PREFIX}${state}`);
    return typeof value === 'string' && value.length > 0 && value.length <= 512 ? value : null;
  } catch {
    return null;
  }
}

export async function clearBrowserCohortSubjectBinding(state: string): Promise<void> {
  try {
    const redis = await getRedisClient();
    await redis.del(`${SUBJECT_BINDING_PREFIX}${state}`);
  } catch {
    // Expiry bounds a failed cleanup.
  }
}

/**
 * The subject of a browser whose server-bound identity is staff, or null. The id comes from the
 * server-bound browser authority and the existing staff policy, so a typed email or a query value
 * can never grant the cohort.
 */
export async function browserSessionStaffSubject(userId: string | null): Promise<string | null> {
  if (userId === null) return null;
  try {
    const user = await findUserById(userId);
    return user?.is_admin === true ? user.id : null;
  } catch {
    return null;
  }
}
