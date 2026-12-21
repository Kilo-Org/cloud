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

/**
 * The DBSC registration endpoint the sign-in callback names. The browser posts a proof signed by
 * its new session key over the callback's challenge. Only the exact UTS generation the callback
 * published gets the key bound to it, the short-lived bound cookie and the
 * session instructions. Any refusal only leaves the browser without DBSC: its session cookie is
 * never touched here.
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
    const secret = await readNextAuthSecret();
    const scope = dbscRegistrationScope(setup.appOrigin, session.generation);
    if (!verifyDbscChallenge(secret, verified.challenge, scope)) {
      return browserSessionResponse({ status: 400, json: { error: 'invalid_challenge' } });
    }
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
  } catch {
    return browserSessionResponse({ status: 503, json: { error: 'unavailable' } });
  }
}
