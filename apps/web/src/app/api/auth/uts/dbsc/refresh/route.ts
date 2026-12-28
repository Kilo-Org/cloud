import {
  browserSessionResponse,
  existingBrowserSessionSetup,
  isAppOriginRequest,
} from '@kilocode/web-shared/lib/uts-bff/browser-session';
import {
  DBSC_CHALLENGE_HEADER,
  DBSC_RESPONSE_HEADER,
  DBSC_SESSION_ID_HEADER,
  dbscChallengeHeader,
  dbscCookie,
  dbscOriginSupported,
  dbscRefreshScope,
  dbscSessionInstructions,
  dbscTermination,
  mintDbscChallenge,
  openDbscSessionIdentifier,
  readDbscHeaderString,
  verifyDbscChallenge,
  verifyDbscRefreshProof,
} from '@kilocode/web-shared/lib/uts-bff/dbsc';
import { readNextAuthSecret } from '@kilocode/web-shared/lib/tokens';
import { checkScopedUtsBrowserSession } from '@kilocode/web-shared/lib/user/server';

/**
 * The DBSC refresh endpoint. Without a proof over a live challenge it answers 403 with a fresh
 * `Secure-Session-Challenge`, before any session read. A proof signed by the session's bound key
 * then renews the bound cookie while the scoped UTS session it was bound to is still the one this
 * browser holds; once that session ended or was replaced, `continue: false` ends the DBSC session.
 * A session that could not be checked answers 503, which the browser skips without ending
 * anything: the bound cookie never decides sign-in, so no outcome here signs anyone out.
 */
export async function POST(request: Request): Promise<Response> {
  const setup = existingBrowserSessionSetup();
  if (setup === null || !dbscOriginSupported(setup.appOrigin)) {
    return browserSessionResponse({ status: 404 });
  }
  if (!isAppOriginRequest(setup, request, new URL(request.url))) {
    return browserSessionResponse({ status: 400, json: { error: 'invalid_request' } });
  }
  const sessionIdentifier = readDbscHeaderString(request.headers.get(DBSC_SESSION_ID_HEADER));
  if (sessionIdentifier === null) {
    return browserSessionResponse({ status: 400, json: { error: 'invalid_request' } });
  }
  const terminate = () =>
    browserSessionResponse({ status: 200, json: dbscTermination(sessionIdentifier) });
  try {
    const secret = await readNextAuthSecret();
    const bound = openDbscSessionIdentifier(secret, setup.appOrigin, sessionIdentifier);
    if (bound === null || !request.headers.has('cookie')) return terminate();
    const scope = dbscRefreshScope(setup.appOrigin, sessionIdentifier);
    const challenge = () => {
      const response = browserSessionResponse({ status: 403 });
      response.headers.set(
        DBSC_CHALLENGE_HEADER,
        dbscChallengeHeader(mintDbscChallenge(secret, scope), sessionIdentifier)
      );
      return response;
    };
    const header = request.headers.get(DBSC_RESPONSE_HEADER);
    if (header === null) return challenge();
    const proof = readDbscHeaderString(header);
    const verified =
      proof === null ? null : verifyDbscRefreshProof(proof, bound.publicKey, scope.audience);
    if (verified === null) {
      return browserSessionResponse({ status: 400, json: { error: 'invalid_proof' } });
    }
    // An expired or foreign challenge is not a forgery: ask again rather than end the session.
    if (!verifyDbscChallenge(secret, verified.challenge, scope)) return challenge();
    const session = await checkScopedUtsBrowserSession(request.headers.get('cookie'));
    if (session.status === 'unavailable') {
      return browserSessionResponse({
        status: 503,
        json: { error: 'session_check_unavailable' },
        retryAfterSeconds: session.retryAfterSeconds,
      });
    }
    if (session.status !== 'active' || session.generation !== bound.generation) return terminate();
    return browserSessionResponse({
      status: 200,
      json: dbscSessionInstructions(setup.appOrigin, sessionIdentifier),
      setCookies: [dbscCookie(secret, setup.appOrigin, session.generation)],
    });
  } catch {
    return browserSessionResponse({ status: 503, json: { error: 'unavailable' } });
  }
}
