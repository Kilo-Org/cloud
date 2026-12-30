import 'server-only';
import { LOCAL_STS_ISSUER, STS_UTS_SIGNUP_JA4_WRITE } from '@kilocode/sts-contracts';
import {
  UTS_AUTHORIZE_PATH,
  UTS_SIGNUP_JA4_DIGEST_RE,
  UTS_SIGNUP_JA4_PATH,
  UtsSignupJa4RequestSchema,
  kiloWebSignupJa4Callback,
  signupJa4TransactionOf,
  type UtsEnvironment,
} from '@kilocode/uts-contracts';
import { stsServiceTokenWithin } from '@kilocode/web-shared/lib/sts-service-tokens';
import { utsBrowserSessionServingEnvironment } from './browser-session-config';

/**
 * Registration of the browser's Vercel JA4 fingerprint for one `kilo-web` authorization
 * transaction, before the BFF redirects the browser to UTS (`POST /internal/signup-ja4`).
 *
 * This is a best-effort signal copy, never authority: the digest comes only from the admitted
 * browser request's `x-vercel-ja4-digest` header, is bound by UTS to the exact `state` and
 * `code_challenge` of the server-built authorize URL, and every failure (an ineligible
 * deployment, a malformed header or URL, an STS or UTS error, a timeout) is a silent
 * no-op that leaves the browser redirect and its cookies exactly as built. The digest, the
 * transaction values and the bearer token are never logged.
 */

/**
 * One short deadline covering the STS mint and the UTS POST together. Time spent waiting for
 * authority-write admission is idle and does not consume this budget.
 */
const SIGNUP_JA4_DEADLINE_MS = 700;

/** The deployment facts the registration needs; the browser-session setup carries exactly these. */
export type SignupJa4Setup = {
  environment: UtsEnvironment;
  /** The environment's UTS issuer origin (no path), as `UTS_ENDPOINTS[environment].issuer`. */
  issuer: string;
  /** The one `kilo-web` redirect URI UTS registers for this environment. */
  redirectUri: string;
};

export type SignupJa4Mint = (
  request: typeof STS_UTS_SIGNUP_JA4_WRITE,
  options: { timeoutMs: number; signal: AbortSignal }
) => Promise<string>;

export type SignupJa4Dependencies = {
  runtime?: Readonly<Record<string, string | undefined>>;
  mint?: SignupJa4Mint;
  fetchImpl?: typeof fetch;
  /** Test seam for the shared deadline; deployed callers keep the one short default. */
  deadlineMs?: number;
  /**
   * Decides whether the caller's transaction write was admitted. The STS mint may start while
   * the write is pending, but the UTS registration POST never runs unless this resolves `true`;
   * a refusal aborts the mint and settles this call without waiting for the deadline.
   */
  admitted?: Promise<boolean>;
};

/**
 * The canonical JA4 of the admitted browser request: its one `x-vercel-ja4-digest` header,
 * trimmed and lowercased. A missing, duplicated (comma-joined) or malformed value answers null;
 * the header is the only source ever read.
 */
function requestJa4(request: Request): string | null {
  const raw = request.headers.get('x-vercel-ja4-digest');
  if (raw === null || raw.includes(',')) return null;
  const ja4 = raw.trim().toLowerCase();
  return UTS_SIGNUP_JA4_DIGEST_RE.test(ja4) ? ja4 : null;
}

/**
 * Registers `ja4` for the transaction named by the server-built authorize `location`, or returns
 * null when the location is not exactly this deployment's `kilo-web` authorize request: the
 * configured issuer origin and `/authorize` path, the `kilo-web` client, the exact configured
 * callback, S256, and single well-formed `state` and `code_challenge` values.
 */
function signupJa4Body(
  setup: SignupJa4Setup,
  location: string | URL,
  ja4: string
): { origin: string; body: string } | null {
  let authorize: URL;
  let issuer: URL;
  try {
    authorize = new URL(location);
    issuer = new URL(setup.issuer);
  } catch {
    return null;
  }
  if (authorize.username !== '' || authorize.password !== '' || authorize.hash !== '') return null;
  if (authorize.origin !== issuer.origin) return null;
  const issuerPath = issuer.pathname.replace(/\/+$/, '');
  if (authorize.pathname !== `${issuerPath}${UTS_AUTHORIZE_PATH}`) return null;
  const registeredCallback = kiloWebSignupJa4Callback(setup.environment);
  if (registeredCallback === undefined || setup.redirectUri !== registeredCallback) return null;
  const transaction = signupJa4TransactionOf(authorize.searchParams, setup.redirectUri);
  if (transaction === null) return null;
  const parsed = UtsSignupJa4RequestSchema.safeParse({
    state: transaction.state,
    code_challenge: transaction.codeChallenge,
    ja4,
  });
  return parsed.success ? { origin: authorize.origin, body: JSON.stringify(parsed.data) } : null;
}

/**
 * Forwards the admitted request's JA4 for the transaction in `location` to UTS, fail-open: it
 * never throws and never answers past the one short deadline, so a failure cannot delay or alter
 * the browser redirect the caller is about to return. Callers without an `admitted` gate invoke
 * it only on the final redirect to UTS, never on a speculative, binding-bootstrap, signed-in or
 * fallback answer. A caller overlapping it with the authority write must pass the write's
 * admission outcome as `admitted`; only then may it start the mint early, and the UTS POST still
 * waits for admission so a refused or failed write registers no unbound transaction.
 */
export async function registerSignupJa4(
  request: Request,
  location: string | URL,
  setup: SignupJa4Setup,
  dependencies: SignupJa4Dependencies = {}
): Promise<void> {
  const runtime = dependencies.runtime ?? process.env;
  // Only production and local development serve `kilo-web`. The setup must match the runtime.
  if (utsBrowserSessionServingEnvironment(runtime) !== setup.environment) return;
  const ja4 = requestJa4(request);
  if (ja4 === null) return;
  const target = signupJa4Body(setup, location, ja4);
  if (target === null) return;

  const deadlineMs = dependencies.deadlineMs ?? SIGNUP_JA4_DEADLINE_MS;
  const mint: SignupJa4Mint =
    dependencies.mint ??
    ((tokenRequest, options) =>
      stsServiceTokenWithin(
        // Development mints only from the loopback `sts-local` issuer, and its UTS destination
        // is the loopback development issuer: a missing `sts-local` fails open below.
        setup.environment === 'development' ? LOCAL_STS_ISSUER : setup.environment,
        tokenRequest,
        options
      ));
  const fetchImpl = dependencies.fetchImpl ?? fetch;
  const controller = new AbortController();
  const { promise: expired, reject: rejectExpired } = Promise.withResolvers<never>();
  expired.catch(() => undefined);
  const { promise: refused, reject: rejectRefused } = Promise.withResolvers<never>();
  refused.catch(() => undefined);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const armDeadline = (remainingMs: number) => {
    timer = setTimeout(
      () => {
        controller.abort();
        rejectExpired(new Error('signup-ja4 deadline'));
      },
      Math.max(0, remainingMs)
    );
  };
  const admitted = dependencies.admitted;
  let admittedOutcome: boolean | undefined;
  const admission = admitted?.then(
    result => {
      admittedOutcome = result;
      if (!result) {
        controller.abort();
        rejectRefused(new Error('signup-ja4 not admitted'));
      }
    },
    () => {
      admittedOutcome = false;
      controller.abort();
      rejectRefused(new Error('signup-ja4 admission failed'));
    }
  );
  try {
    const startedAt = Date.now();
    armDeadline(deadlineMs);
    const token = await Promise.race([
      mint(STS_UTS_SIGNUP_JA4_WRITE, {
        timeoutMs: deadlineMs,
        signal: controller.signal,
      }),
      expired,
      refused,
    ]);
    clearTimeout(timer);
    timer = undefined;
    const mintElapsedMs = Date.now() - startedAt;
    if (token === '' || controller.signal.aborted) return;
    if (admission !== undefined) {
      // Waiting for the authority write is idle time, not part of the deadline budget.
      await Promise.race([admission, refused]);
      if (admittedOutcome !== true || controller.signal.aborted) return;
    }
    const remainingMs = deadlineMs - mintElapsedMs;
    if (remainingMs <= 0) return;
    armDeadline(remainingMs);
    const response = await Promise.race([
      fetchImpl(`${target.origin}${UTS_SIGNUP_JA4_PATH}`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: target.body,
        redirect: 'error',
        signal: controller.signal,
      }),
      expired,
      refused,
    ]);
    // The status is the whole answer this caller needs; a refusal is dropped like every other
    // failure. Cancel the body so its connection frees without waiting on it.
    void response.body?.cancel().catch(() => undefined);
  } catch {
    // Fail open: STS, UTS, network and deadline failures never reach the browser redirect.
  } finally {
    clearTimeout(timer);
  }
}
