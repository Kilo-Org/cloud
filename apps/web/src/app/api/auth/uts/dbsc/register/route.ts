import {
  browserSessionResponse,
  existingBrowserSessionSetup,
  isAppOriginRequest,
} from '@kilocode/web-shared/lib/uts-bff/browser-session';
import {
  DBSC_REGISTER_PATH,
  DBSC_RESPONSE_HEADER,
  dbscCookie,
  dbscOriginSupported,
  dbscRegistrationScope,
  dbscSessionInstructions,
  mintDbscSessionIdentifier,
  readDbscHeaderString,
  verifyDbscChallenge,
  verifyDbscRegistrationProof,
} from '@kilocode/web-shared/lib/uts-bff/dbsc';
import { readNextAuthSecret } from '@kilocode/web-shared/lib/tokens';
import { checkScopedUtsBrowserSession } from '@kilocode/web-shared/lib/user/server';
import { captureException } from '@sentry/nextjs';

const ROUTE = DBSC_REGISTER_PATH;
const ERROR_NAME_PATTERN = /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/;

type RegisterOperation = 'check_session' | 'read_secret' | 'verify_challenge' | 'mint_session';

function sanitizedErrorName(error: unknown): string {
  if (!(error instanceof Error)) return 'NonError';
  return ERROR_NAME_PATTERN.test(error.name) ? error.name : 'Error';
}

/** One structured line per unexpected register exception: bounded operation and error name only. */
function reportRegisterError(operation: RegisterOperation, error: unknown): void {
  const errorName = sanitizedErrorName(error);
  console.error(
    JSON.stringify({
      event: 'uts.dbsc.register.error',
      route: ROUTE,
      operation,
      errorName,
    })
  );
  const sanitizedError = new Error(`DBSC register failed during ${operation} (${errorName})`);
  sanitizedError.name = errorName;
  captureException(sanitizedError, { tags: { route: ROUTE, operation } });
}

/**
 * The browser posts a proof signed by its new key over the sign-in challenge offered on the
 * same-origin session check. Only the UTS generation the callback published gets the key
 * bound to it, the short-lived bound cookie and the session instructions. A refusal leaves
 * the browser without DBSC but never touches the session cookie.
 */
export async function POST(request: Request): Promise<Response> {
  const setup = existingBrowserSessionSetup();
  if (setup === null || !dbscOriginSupported(setup.appOrigin)) {
    return browserSessionResponse({ status: 404 });
  }
  if (!isAppOriginRequest(setup, request, new URL(request.url))) {
    return browserSessionResponse({ status: 400, json: { error: 'invalid_request' } });
  }
  const cookieHeader = request.headers.get('cookie');
  if (cookieHeader === null) return browserSessionResponse({ status: 401 });
  const proof = readDbscHeaderString(request.headers.get(DBSC_RESPONSE_HEADER));
  const audience = `${setup.appOrigin}${DBSC_REGISTER_PATH}`;
  const verified = proof === null ? null : verifyDbscRegistrationProof(proof, audience);
  if (verified === null) {
    return browserSessionResponse({ status: 400, json: { error: 'invalid_proof' } });
  }
  let operation: RegisterOperation = 'check_session';
  try {
    const session = await checkScopedUtsBrowserSession(cookieHeader);
    if (session.status === 'unavailable') {
      return browserSessionResponse({
        status: 503,
        json: { error: 'session_check_unavailable' },
        retryAfterSeconds: session.retryAfterSeconds,
      });
    }
    if (session.status === 'inactive') {
      return browserSessionResponse({ status: 401, json: { error: 'unauthenticated' } });
    }
    operation = 'read_secret';
    const secret = await readNextAuthSecret();
    operation = 'verify_challenge';
    const scope = dbscRegistrationScope(setup.appOrigin, session.generation);
    if (!verifyDbscChallenge(secret, verified.challenge, scope)) {
      return browserSessionResponse({ status: 400, json: { error: 'invalid_challenge' } });
    }
    operation = 'mint_session';
    const sessionIdentifier = mintDbscSessionIdentifier(
      secret,
      setup.appOrigin,
      verified.publicKey,
      session.generation
    );
    return browserSessionResponse({
      status: 200,
      json: dbscSessionInstructions(setup.appOrigin, sessionIdentifier),
      setCookies: [dbscCookie(secret, setup.appOrigin, session.generation)],
    });
  } catch (error) {
    reportRegisterError(operation, error);
    return browserSessionResponse({ status: 503, json: { error: 'unavailable' } });
  }
}
