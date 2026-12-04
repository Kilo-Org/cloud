import 'server-only';

import type { User } from '@kilocode/db/schema';
import {
  hasScopedUtsBrowserCookie,
  hasUtsSessionCookie,
  utsBrowserSessionEnvironment,
} from '@kilocode/web-shared/lib/uts-bff/browser-session-config';
import {
  readBrowserAuthority,
  type BrowserAuthorityRead,
} from '@kilocode/web-shared/lib/uts-bff/web-browser-authority';
import {
  browserSessionSetup,
  readBrowserSession,
} from '@kilocode/web-shared/lib/uts-bff/browser-session';
import {
  isInSignInCohort,
  readSignInBucket,
} from '@kilocode/web-shared/lib/uts-bff/browser-signin-bucket';
import {
  readFeatureFlagPayload,
  readFeatureFlagValue,
} from '@kilocode/web-shared/lib/posthog-feature-flags';

/**
 * The UTS browser sign-in ramp (design: uts-ramp-design §1-§6).
 *
 * `UTS_BROWSER_SESSIONS=on` still decides whether this deployment *can* serve UTS browser
 * sessions; it no longer decides whether this browser uses them. One PostHog flag's variant is
 * the stage, and a per-browser bucket decides the percentage stages. A browser that already
 * carries a UTS session cookie always stays UTS, so a rollback to `off` never signs one out.
 */
export const BROWSER_SIGN_IN_FLAG = 'uts-browser-sign-in';

export const INTERNAL_EMAIL_DOMAIN = 'kilocode.ai';

export type BrowserSignInStage =
  | { kind: 'off' }
  | { kind: 'internal' }
  | { kind: 'percent'; percent: number }
  | { kind: 'complete' }
  /** The flag answered a value that is not a stage (a renamed variant, a boolean). */
  | { kind: 'invalid' };

/**
 * What a browser's sign-in entry asks for. One union, so a caller can never hold two contradictory
 * answers about the same browser.
 */
export type SignInEntry =
  | { surface: 'uts'; internal: boolean; alreadySignedIn: boolean }
  | { surface: 'nextauth' };

/** The cohort decision of §6, kept separate from the deployment stage so metrics can count it. */
export type SignInCohortDecision =
  | { kind: 'in'; reason: 'cohort' | 'complete' | 'uts-cookie' | 'internal' }
  | { kind: 'out'; reason: 'no-bucket' | 'out-of-cohort' | 'ramp-off' }
  | { kind: 'undecided'; reason: 'ramp-invalid' };

type StageInput = {
  cookieHeader: string | null;
  bucketHeader?: string | null;
  /** The browser asked for UTS on the sign-in page (`?uts=1`). */
  optIn: boolean;
};

function parseStage(value: string | boolean | undefined): BrowserSignInStage {
  if (value === undefined || value === 'off') return { kind: 'off' };
  if (value === 'internal') return { kind: 'internal' };
  if (typeof value === 'string' && /^(?:0|[1-9][0-9]{0,2})$/.test(value)) {
    const percent = Number(value);
    if (percent === 0) return { kind: 'off' };
    if (percent === 100) return { kind: 'complete' };
    if (percent < 100) return { kind: 'percent', percent };
  }
  return { kind: 'invalid' };
}

/**
 * The stage this deployment serves now. Any deployment without the capability env is `off` and
 * never reads PostHog. Local development and the test suite are deterministic (`internal` /
 * `complete`), because PostHog is a no-op outside production; production reads the flag, and an
 * absent flag or a failed read answers `off` so the rollout fails toward the old sign-in.
 *
 * `test` resolves to `complete` so the suite exercises the cutover path; the ramp's own tests set
 * `NODE_ENV=production` and mock the flag reader.
 */
export async function readBrowserSignInStage(): Promise<BrowserSignInStage> {
  if (utsBrowserSessionEnvironment() === null) return { kind: 'off' };
  if (process.env.NODE_ENV === 'test') return { kind: 'complete' };
  if (process.env.NODE_ENV === 'development') return { kind: 'internal' };
  return parseStage(await readFeatureFlagValue(BROWSER_SIGN_IN_FLAG));
}

/**
 * The §6 cohort decision for this browser. `utsBrowser` is the server-verified answer to "does
 * this browser hold an established UTS browser session or a scoped UTS authority?"; the cookie
 * name alone is shared with the legacy NextAuth publication, so it is never the decision.
 */
export function signInCohort(
  stage: BrowserSignInStage,
  input: StageInput,
  utsBrowser: boolean
): SignInCohortDecision {
  // A verified UTS browser outranks the stage: a rollback never forces it onto NextAuth.
  if (utsBrowser) {
    return { kind: 'in', reason: 'uts-cookie' };
  }
  switch (stage.kind) {
    case 'complete':
      return { kind: 'in', reason: 'complete' };
    case 'percent': {
      const bucket = readSignInBucket(input.cookieHeader, input.bucketHeader ?? null);
      if (bucket === null) return { kind: 'out', reason: 'no-bucket' };
      return isInSignInCohort(bucket, stage.percent)
        ? { kind: 'in', reason: 'cohort' }
        : { kind: 'out', reason: 'out-of-cohort' };
    }
    case 'internal':
      return input.optIn ? { kind: 'in', reason: 'internal' } : { kind: 'out', reason: 'ramp-off' };
    case 'invalid':
      return { kind: 'undecided', reason: 'ramp-invalid' };
    case 'off':
      return { kind: 'out', reason: 'ramp-off' };
  }
}

/**
 * Whether the scoped authority cookie resolves to the UTS family on the server. The cookie name
 * (`kilo-web-authority-*`) is shared with the legacy NextAuth publication, so the family of the
 * verified, current authority decides. An unavailable or unbound read is not UTS (fail toward the
 * legacy path).
 */
async function verifiedScopedUtsBrowser(cookieHeader: string | null): Promise<boolean> {
  if (!hasScopedUtsBrowserCookie(cookieHeader)) return false;
  const environment = utsBrowserSessionEnvironment();
  if (environment === null) return false;
  const selected: BrowserAuthorityRead = await readBrowserAuthority(
    cookieHeader,
    environment !== 'development'
  );
  switch (selected.kind) {
    case 'current':
    case 'recoverable':
    case 'missing_credential':
    case 'ended':
      return selected.authority.family === 'uts';
    case 'unbound':
    case 'initial':
    case 'unavailable':
      return false;
  }
}

/**
 * Whether a bare `kilo-web-session` cookie names an existing UTS session. Presence alone is not a
 * binding: the same server read the app uses must find the handle. An active session or an ended
 * one with a well-formed handle (the row exists, UTS answers `invalid_session`) is bound; an
 * absent, malformed or unavailable read is not.
 */
async function bareUtsSessionExists(cookieHeader: string | null): Promise<boolean> {
  const setup = browserSessionSetup();
  if (setup === null) return false;
  const read = await readBrowserSession(setup, cookieHeader);
  return read.status === 'active' || (read.status === 'ended' && read.wellFormedHandle);
}

/**
 * What an ordinary (non-reauth) start may do with the browser's UTS session: `live` means the
 * session is real and the app should be shown instead of a new flow; `unavailable` means the read
 * failed and the start must not mint a transaction (a retry page, no cookie writes); `start`
 * covers an unbound browser and a bound-but-dead handle (rotating a dead handle is harmless).
 */
export type UtsStartLiveness = 'start' | 'live' | 'unavailable';

export async function utsStartLiveness(cookieHeader: string | null): Promise<UtsStartLiveness> {
  const environment = utsBrowserSessionEnvironment();
  if (environment === null) return 'start';
  const setup = browserSessionSetup();
  if (setup === null) return 'start';
  const secure = environment !== 'development';
  if (hasScopedUtsBrowserCookie(cookieHeader)) {
    const selected = await readBrowserAuthority(cookieHeader, secure);
    if (selected.kind === 'unavailable') return 'unavailable';
    if (
      selected.kind === 'unbound' ||
      selected.kind === 'initial' ||
      selected.kind === 'recoverable'
    )
      return 'start';
    if (selected.authority.family !== 'uts') return 'start';
    if (selected.kind === 'missing_credential' || selected.kind === 'ended') return 'start';
    const read = await readBrowserSession(
      setup,
      `${setup.cookies.session}=${selected.credential}`
    );
    if (read.status === 'active') return 'live';
    if (read.status === 'ended') return 'start';
    return 'unavailable';
  }
  if (hasUtsSessionCookie(cookieHeader)) {
    const read = await readBrowserSession(setup, cookieHeader);
    if (read.status === 'active') return 'live';
    if (read.status === 'ended' || read.status === 'absent') return 'start';
    return 'unavailable';
  }
  return 'start';
}

/**
 * Whether the browser is bound to the UTS family: a scoped authority whose verified family is
 * `uts` (live, ended, expired or missing credential), or a bare session cookie that resolves to a
 * real UTS handle. The scoped cookie name is shared with legacy NextAuth publications, so only the
 * read family can decide; a dummy bare cookie resolves to nothing and is unbound.
 */
export async function hasVerifiedUtsBrowser(cookieHeader: string | null): Promise<boolean> {
  if (await verifiedScopedUtsBrowser(cookieHeader)) return true;
  return hasUtsSessionCookie(cookieHeader) && (await bareUtsSessionExists(cookieHeader));
}

/**
 * Whether a new UTS start may be minted: the ramp decision, or a browser already bound to the UTS
 * family (live, ended, expired or missing credential). A legacy NextAuth scoped marker is not
 * bound. Binding a dead handle is harmless: the exchange replaces it, and refusals still happen
 * before the exchange.
 */
export async function startIsAdmitted(
  stage: BrowserSignInStage,
  input: StageInput
): Promise<boolean> {
  // Only the UTS-browser precedence is suppressed; the bucket is still this browser's.
  const bucket = readSignInBucket(input.cookieHeader, input.bucketHeader ?? null);
  const decision = signInCohort(
    stage,
    {
      cookieHeader: null,
      bucketHeader: bucket === null ? null : String(bucket),
      optIn: input.optIn,
    },
    false
  );
  return decision.kind === 'in' || (await hasVerifiedUtsBrowser(input.cookieHeader));
}

/** Which page this browser gets. Undecided and refused both keep the NextAuth sign-in. */
export async function utsSignInEntry(
  cookieHeader: string | null,
  optIn: boolean,
  bucketHeader: string | null = null
): Promise<SignInEntry> {
  const utsBrowser = await hasVerifiedUtsBrowser(cookieHeader);
  const cohort = signInCohort(
    await readBrowserSignInStage(),
    { cookieHeader, bucketHeader, optIn },
    utsBrowser
  );
  return cohort.kind === 'in'
    ? {
        surface: 'uts',
        internal: cohort.reason === 'internal',
        alreadySignedIn: cohort.reason === 'uts-cookie' && !optIn,
      }
    : { surface: 'nextauth' };
}

/** Whether UTS owns this browser's sign-in now (cohort, complete, or a verified UTS browser). */
export async function servesUtsBrowserSignIn(cookieHeader: string | null): Promise<boolean> {
  const [stage, utsBrowser] = await Promise.all([
    readBrowserSignInStage(),
    hasVerifiedUtsBrowser(cookieHeader),
  ]);
  return signInCohort(stage, { cookieHeader, optIn: false }, utsBrowser).kind === 'in';
}

/** Whether this browser's NextAuth session cookie is the retired browser credential. */
export async function nextAuthCookieIsRetired(cookieHeader: string | null): Promise<boolean> {
  return servesUtsBrowserSignIn(cookieHeader);
}

const ALLOW_LIST_MAX = 1_000;

/** The flag payload's allow-list, bounded and validated once; an invalid payload is empty. */
export function parseAllowUserIds(payload: unknown): ReadonlySet<string> {
  if (typeof payload !== 'object' || payload === null || !('allowUserIds' in payload)) {
    return new Set();
  }
  const ids = payload.allowUserIds;
  if (!Array.isArray(ids)) return new Set();
  const allowed = new Set<string>();
  for (const id of ids.slice(0, ALLOW_LIST_MAX)) {
    if (typeof id === 'string' && id.length > 0 && id.length <= 128) allowed.add(id);
  }
  return allowed;
}

async function readInternalAllowUserIds(): Promise<ReadonlySet<string>> {
  return parseAllowUserIds(await readFeatureFlagPayload(BROWSER_SIGN_IN_FLAG));
}

function domainOfEmail(email: string): string | null {
  const at = email.lastIndexOf('@');
  if (at === -1 || at === email.length - 1) return null;
  return (
    email
      .slice(at + 1)
      .trim()
      .toLowerCase() || null
  );
}

/**
 * Stage 0's internal tester (Igor D393): an allow-listed user id, or the verified primary email
 * address's exact domain `kilocode.ai` (no subdomains). `google_user_email` is the verified
 * primary address; the registrable `email_domain` column is not used.
 */
export function accountIsInternalTester(
  user: Pick<User, 'id' | 'google_user_email'>,
  allowUserIds: ReadonlySet<string>
): boolean {
  return (
    allowUserIds.has(user.id) || domainOfEmail(user.google_user_email) === INTERNAL_EMAIL_DOMAIN
  );
}

/** Whether this account is an internal tester (the exact primary domain or the allow-list). */
export async function internalAccountEligible(
  user: Pick<User, 'id' | 'google_user_email'> | null
): Promise<boolean> {
  return user !== null && accountIsInternalTester(user, await readInternalAllowUserIds());
}

/**
 * The read backstop: where the stage is `internal`, only an internal tester may hold a UTS browser
 * session. Every other stage admits any account UTS authenticated (a rollback never signs out a
 * UTS browser). The caller reads the stage once and passes it in.
 */
export async function utsBrowserSessionServesAccount(
  stage: BrowserSignInStage,
  user: Pick<User, 'id' | 'google_user_email'> | null
): Promise<boolean> {
  if (stage.kind !== 'internal') return true;
  return internalAccountEligible(user);
}

/**
 * Whether the callback may publish a new UTS session for this account. Every callback that reaches
 * publication was started for a browser the ramp or its UTS binding admitted, so a rollback never
 * discards a valid flow; `internal` still requires the internal tester. The legacy NextAuth family
 * never reaches here.
 */
export async function utsCallbackMayPublish(
  stage: BrowserSignInStage,
  user: Pick<User, 'id' | 'google_user_email'> | null
): Promise<boolean> {
  if (stage.kind !== 'internal') return true;
  return internalAccountEligible(user);
}

/**
 * Whether the stage publishes a new UTS session for this account, ignoring reauth. `off` and an
 * invalid stage publish nothing; `internal` publishes only for an internal tester; the percentage
 * stages and `complete` publish for the account UTS authenticated.
 */
export async function utsPublicationAdmitsAccount(
  stage: BrowserSignInStage,
  user: Pick<User, 'id' | 'google_user_email'> | null
): Promise<boolean> {
  if (stage.kind === 'off' || stage.kind === 'invalid') return false;
  if (stage.kind !== 'internal') return true;
  return internalAccountEligible(user);
}
