import 'server-only';

import type { User } from '@kilocode/db/schema';
import {
  hasUtsSessionCookie,
  utsBrowserSessionEnvironment,
} from '@kilocode/web-shared/lib/uts-bff/browser-session-config';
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
export type SignInEntry = { surface: 'uts'; internal: boolean } | { surface: 'nextauth' };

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

/** The §6 cohort decision for this browser. */
export function signInCohort(stage: BrowserSignInStage, input: StageInput): SignInCohortDecision {
  // A UTS session cookie outranks the stage: a rollback never forces a UTS browser onto NextAuth.
  if (hasUtsSessionCookie(input.cookieHeader)) {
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

/** Which page this browser gets. Undecided and refused both keep the NextAuth sign-in. */
export async function utsSignInEntry(
  cookieHeader: string | null,
  optIn: boolean,
  bucketHeader: string | null = null
): Promise<SignInEntry> {
  const cohort = signInCohort(await readBrowserSignInStage(), {
    cookieHeader,
    bucketHeader,
    optIn,
  });
  return cohort.kind === 'in'
    ? { surface: 'uts', internal: cohort.reason === 'internal' }
    : { surface: 'nextauth' };
}

/** Whether UTS owns this browser's sign-in now (cohort, complete, or holding a UTS cookie). */
export async function servesUtsBrowserSignIn(cookieHeader: string | null): Promise<boolean> {
  const stage = await readBrowserSignInStage();
  return signInCohort(stage, { cookieHeader, optIn: false }).kind === 'in';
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
 * Stage 0's internal tester (Igor D393): an allow-listed user id, or a primary email domain of
 * `kilocode.ai`. The primary domain is the stored `email_domain`; the column predates a backfill,
 * so a null falls back to the primary address `google_user_email`.
 */
export function accountIsInternalTester(
  user: Pick<User, 'id' | 'google_user_email' | 'email_domain'>,
  allowUserIds: ReadonlySet<string>
): boolean {
  if (allowUserIds.has(user.id)) return true;
  const domain = user.email_domain?.trim().toLowerCase() ?? domainOfEmail(user.google_user_email);
  return domain === INTERNAL_EMAIL_DOMAIN;
}

/**
 * Whether the current stage restricts a UTS session to internal testers. Read before loading the
 * account, so every other stage pays no extra account read at the callback.
 */
export async function stageRequiresInternalAccount(): Promise<boolean> {
  return (await readBrowserSignInStage()).kind === 'internal';
}

/**
 * Stage 0's read backstop: where the stage is `internal`, only an internal tester may hold a UTS
 * browser session. Every other stage admits any account UTS authenticated.
 */
export async function utsBrowserSessionServesAccount(
  user: Pick<User, 'id' | 'google_user_email' | 'email_domain'> | null
): Promise<boolean> {
  const stage = await readBrowserSignInStage();
  if (stage.kind !== 'internal') return true;
  return user !== null && accountIsInternalTester(user, await readInternalAllowUserIds());
}
