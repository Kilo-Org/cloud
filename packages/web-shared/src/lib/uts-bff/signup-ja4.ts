import 'server-only';
import { LOCAL_STS_ISSUER, STS_UTS_SIGNUP_JA4_WRITE } from '@kilocode/sts-contracts';
import {
  KILO_WEB_CLIENT_ID,
  UTS_AUTHORIZE_PATH,
  UTS_SIGNUP_JA4_DIGEST_RE,
  UTS_SIGNUP_JA4_PATH,
  UTS_SIGNUP_JA4_TRANSACTION_VALUE_RE,
  UtsSignupJa4RequestSchema,
  firstPartyClient,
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
 * `code_challenge` of the server-built authorize URL, and every failure (selector off, an
 * ineligible deployment, a malformed header or URL, an STS or UTS error, a timeout) is a silent
 * no-op that leaves the browser redirect and its cookies exactly as built. The digest, the
 * transaction values and the bearer token are never logged.
 */

/** One short deadline covering the STS mint and the UTS POST together. */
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
};

/** `UTS_SIGNUP_JA4_FORWARDING=on` selects the forwarding; every other value keeps it off. */
export function utsSignupJa4ForwardingEnabled(
  runtime: Readonly<Record<string, string | undefined>> = process.env
): boolean {
  return runtime.UTS_SIGNUP_JA4_FORWARDING === 'on';
}

/** The one value of a query parameter; absent and repeated are both null. */
function single(params: URLSearchParams, name: string): string | null {
  const values = params.getAll(name);
  return values.length === 1 ? values[0] : null;
}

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
  const webClient = firstPartyClient(KILO_WEB_CLIENT_ID);
  const registeredCallback =
    webClient?.kind === 'confidential_web' &&
    webClient.redirectUris[setup.environment].length === 1
      ? webClient.redirectUris[setup.environment][0]
      : undefined;
  if (registeredCallback === undefined || setup.redirectUri !== registeredCallback) return null;
  const params = authorize.searchParams;
  if (single(params, 'client_id') !== KILO_WEB_CLIENT_ID) return null;
  if (single(params, 'redirect_uri') !== setup.redirectUri) return null;
  if (single(params, 'code_challenge_method') !== 'S256') return null;
  const state = single(params, 'state');
  const codeChallenge = single(params, 'code_challenge');
  if (
    state === null ||
    codeChallenge === null ||
    !UTS_SIGNUP_JA4_TRANSACTION_VALUE_RE.test(state) ||
    !UTS_SIGNUP_JA4_TRANSACTION_VALUE_RE.test(codeChallenge)
  ) {
    return null;
  }
  const parsed = UtsSignupJa4RequestSchema.safeParse({
    state,
    code_challenge: codeChallenge,
    ja4,
  });
  return parsed.success ? { origin: authorize.origin, body: JSON.stringify(parsed.data) } : null;
}

/**
 * Forwards the admitted request's JA4 for the transaction in `location` to UTS, fail-open: it
 * never throws and never answers past the one short deadline, so a failure cannot delay or alter
 * the browser redirect the caller is about to return. Callers invoke it only on the final
 * redirect to UTS, never on a speculative, binding-bootstrap, signed-in or fallback answer.
 */
export async function registerSignupJa4(
  request: Request,
  location: string | URL,
  setup: SignupJa4Setup,
  dependencies: SignupJa4Dependencies = {}
): Promise<void> {
  const runtime = dependencies.runtime ?? process.env;
  if (!utsSignupJa4ForwardingEnabled(runtime)) return;
  // The exact production deployment, the custom `staging` environment, or a local/test process
  // outside Vercel (the deployments that serve `kilo-web`); an ordinary preview never forwards.
  // The setup this call was built from must name that same serving environment.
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
  const timer = setTimeout(() => {
    controller.abort();
    rejectExpired(new Error('signup-ja4 deadline'));
  }, deadlineMs);
  try {
    const startedAt = Date.now();
    const token = await Promise.race([
      mint(STS_UTS_SIGNUP_JA4_WRITE, {
        timeoutMs: Math.max(0, deadlineMs - (Date.now() - startedAt)),
        signal: controller.signal,
      }),
      expired,
    ]);
    if (token === '' || controller.signal.aborted) return;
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
