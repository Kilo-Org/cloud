import 'server-only';
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import * as z from 'zod';
import {
  cookieValues,
  utsBrowserSessionEnvironment,
} from '@kilocode/web-shared/lib/uts-bff/browser-session-config';

/**
 * D136 cohort routing for fresh browser sign-ins (design 5.5, rollout I1a).
 *
 * `UTS_BROWSER_SESSION_COHORT` widens which new sign-ins the app starts through the UTS browser
 * BFF instead of the legacy NextAuth form: `staff` first, then `canary` (10% of browsers), then
 * `all`. It is off unless set, and only takes effect where `UTS_BROWSER_SESSIONS` already serves
 * browser sessions, so a deployment that has not enabled UTS is unchanged byte for byte.
 *
 * The assignment is a stable, server-assigned random browser id in an HTTP-only cookie, never a
 * query parameter or a typed email. Staff eligibility is a verified identity fact the caller
 * resolves through the existing trust boundary (a server-bound browser authority, then the staff
 * policy); this module never derives it from a request value.
 *
 * Once chosen, an attempt keeps its route: the legacy attempt stores the pinned route in its
 * continuation, and a UTS launch carries a short-lived server-signed proof that names the browser
 * id, the intended subject and the exact return path. Freezing (setting the stage back to `off`)
 * only stops new launches; it never re-decides or interrupts an attempt that already started.
 */

export type BrowserSessionCohortStage = 'off' | 'staff' | 'canary' | 'all';
export type BrowserSessionCohortRoute = 'uts' | 'legacy';

const COHORT_COOKIE = 'kilo-web-cohort';
const LAUNCH_COOKIE = 'kilo-web-cohort-start';
const COHORT_ID_PATTERN = /^[A-Za-z0-9_-]{43}$/;
const CANARY_PERCENT = 10;
const COHORT_LIFETIME_SECONDS = 180 * 24 * 60 * 60;
const LAUNCH_LIFETIME_SECONDS = 600;
const LAUNCH_VERSION = 1;
const LAUNCH_LABEL = `kilo-web cohort launch v${LAUNCH_VERSION}.`;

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

export function browserCohortCookieName(secure: boolean): string {
  return `${secure ? '__Host-' : ''}${COHORT_COOKIE}`;
}

export function browserCohortLaunchCookieName(secure: boolean): string {
  return `${secure ? '__Host-' : ''}${LAUNCH_COOKIE}`;
}

/** The browser's stable cohort id, or null when this request carries none. */
export function readBrowserCohortId(cookieHeader: string | null, secure: boolean): string | null {
  const [id, duplicate] = cookieValues(cookieHeader, browserCohortCookieName(secure));
  return id !== undefined && duplicate === undefined && COHORT_ID_PATTERN.test(id) ? id : null;
}

/** Stable bucket 0–99 for a browser id; the same id always lands in the same bucket. */
export function browserCohortBucket(id: string): number {
  return createHash('sha256')
    .update(`kilo-web browser cohort v1:${id}`)
    .digest()
    .readUInt32BE(0) % 100;
}

function cohortCookie(secure: boolean, id: string): string {
  return `${browserCohortCookieName(secure)}=${id}; Path=/; Max-Age=${COHORT_LIFETIME_SECONDS}; HttpOnly; SameSite=Lax${secure ? '; Secure' : ''}`;
}

export type BrowserCohortAssignment = {
  cohort: BrowserSessionCohortRoute;
  /** The browser's stable id, when the stage assigned one. */
  id: string | null;
  /** Set only when this request assigned the browser's stable id. */
  setCookie?: string;
};

/**
 * Choose the route for one fresh sign-in, before any new issuance. `staff` is a verified identity
 * fact, and `holder` marks a browser that already holds an admitted UTS session or a recovery, which
 * always keeps UTS even while new assignments are frozen.
 */
export function assignBrowserSessionCohort(input: {
  stage: BrowserSessionCohortStage;
  secure: boolean;
  cookieHeader: string | null;
  staff: boolean;
  holder: boolean;
}): BrowserCohortAssignment {
  if (input.stage === 'off') return { cohort: 'legacy', id: null };
  const existing = readBrowserCohortId(input.cookieHeader, input.secure);
  const id = existing ?? randomBytes(32).toString('base64url');
  const assignment = (cohort: BrowserSessionCohortRoute): BrowserCohortAssignment => ({
    cohort,
    id,
    ...(existing === null ? { setCookie: cohortCookie(input.secure, id) } : {}),
  });
  if (input.holder || input.staff || input.stage === 'all') return assignment('uts');
  if (input.stage === 'canary' && browserCohortBucket(id) < CANARY_PERCENT) {
    return assignment('uts');
  }
  return assignment('legacy');
}

const launchSchema = z.strictObject({
  v: z.literal(LAUNCH_VERSION),
  /** Expiry, whole seconds since the epoch. */
  e: z.number().int().positive(),
  /** The browser's stable cohort id: the proof is useless in another browser. */
  i: z.string().regex(COHORT_ID_PATTERN),
  /** The intended subject, when the launch is a verified staff browser. */
  s: z.uuid().nullable(),
  /** The return path this launch was chosen for. */
  p: z.string().min(1),
});

export type BrowserCohortLaunch = {
  cohortId: string;
  subject: string | null;
  returnPath: string;
};

function launchSignature(secret: string, body: string): string {
  return createHmac('sha256', secret).update(`${LAUNCH_LABEL}${body}`).digest('base64url');
}

/**
 * The launch proof cookie that `/api/auth/uts/start` requires while a stage is on. It binds the
 * browser id, the intended subject and the exact return path, and expires in ten minutes.
 */
export function mintBrowserCohortLaunch(input: {
  secure: boolean;
  secret: string;
  cohortId: string;
  subject: string | null;
  returnPath: string;
  now?: number;
}): string {
  const body = Buffer.from(
    JSON.stringify({
      v: LAUNCH_VERSION,
      e: Math.floor((input.now ?? Date.now()) / 1000) + LAUNCH_LIFETIME_SECONDS,
      i: input.cohortId,
      s: input.subject,
      p: input.returnPath,
    } satisfies z.infer<typeof launchSchema>)
  ).toString('base64url');
  const value = `${body}.${launchSignature(input.secret, body)}`;
  return `${browserCohortLaunchCookieName(input.secure)}=${value}; Path=/; Max-Age=${LAUNCH_LIFETIME_SECONDS}; HttpOnly; SameSite=Lax${input.secure ? '; Secure' : ''}`;
}

/** A verified launch proof from the request, or null when it is missing, forged or expired. */
export function readBrowserCohortLaunch(input: {
  secure: boolean;
  secret: string;
  cookieHeader: string | null;
  now?: number;
}): BrowserCohortLaunch | null {
  const [value, duplicate] = cookieValues(
    input.cookieHeader,
    browserCohortLaunchCookieName(input.secure)
  );
  if (value === undefined || duplicate !== undefined) return null;
  const [body, signature] = value.split('.');
  if (body === undefined || signature === undefined) return null;
  const expected = Buffer.from(launchSignature(input.secret, body));
  const carried = Buffer.from(signature);
  if (carried.length !== expected.length || !timingSafeEqual(carried, expected)) return null;
  let payload: unknown;
  try {
    payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
  const parsed = launchSchema.safeParse(payload);
  if (!parsed.success || parsed.data.e * 1000 <= (input.now ?? Date.now())) return null;
  return {
    cohortId: parsed.data.i,
    subject: parsed.data.s,
    returnPath: parsed.data.p,
  };
}
