import {
  browserSessionResponse,
  existingBrowserSessionSetup,
  isAppOriginRequest,
} from '@kilocode/web-shared/lib/uts-bff/browser-session';
import {
  DBSC_CHALLENGE_HEADER,
  DBSC_REFRESH_PATH,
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
import { captureException } from '@sentry/nextjs';

const ROUTE = DBSC_REFRESH_PATH;
const ERROR_NAME_PATTERN = /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/;

type RefreshOperation =
  | 'read_secret'
  | 'open_session'
  | 'mint_challenge'
  | 'verify_proof'
  | 'verify_challenge'
  | 'check_session'
  | 'issue_cookie';

function sanitizedErrorName(error: unknown): string {
  if (!(error instanceof Error)) return 'NonError';
  return ERROR_NAME_PATTERN.test(error.name) ? error.name : 'Error';
}

function extractStackFrames(error: Error): string[] {
  const originalStack = error.stack;
  if (typeof originalStack !== 'string') return [];

  // V8 stack strings start with `Name: message` (or just `Name` when the
  // message is empty). The message may contain newlines and even lines shaped
  // like stack frames, so strip the known header verbatim before parsing
  // frames instead of matching frame-like lines anywhere in the stack.
  const headers: string[] = [];
  if (error.name) {
    headers.push(error.message ? `${error.name}: ${error.message}` : error.name);
    if (!error.message) headers.push(`${error.name}: `);
  }
  if (error.message) headers.push(error.message);

  const header = headers.find(candidate => originalStack.startsWith(candidate));
  if (!header) return [];

  const remainder = originalStack.slice(header.length);
  if (!remainder.startsWith('\n')) return [];

  return remainder
    .split('\n')
    .slice(1)
    .filter(line => /^\s+at\s/.test(line));
}

function buildSanitizedRefreshError(error: unknown, errorName: string): Error {
  const sanitizedError = new Error('DBSC refresh failed');
  sanitizedError.name = errorName;
  const header = `${errorName}: ${sanitizedError.message}`;
  const frameLines =
    error instanceof Error && typeof error.stack === 'string' ? extractStackFrames(error) : [];
  sanitizedError.stack = frameLines.length > 0 ? `${header}\n${frameLines.join('\n')}` : header;
  return sanitizedError;
}

/** One structured line per unexpected refresh exception: bounded operation and error name only. */
function reportRefreshError(operation: RefreshOperation, error: unknown): void {
  const errorName = sanitizedErrorName(error);
  console.error(
    JSON.stringify({
      event: 'uts.dbsc.refresh.error',
      route: ROUTE,
      operation,
      errorName,
    })
  );
  captureException(buildSanitizedRefreshError(error, errorName), {
    tags: { route: ROUTE, operation },
  });
}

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
  let operation: RefreshOperation = 'read_secret';
  try {
    const secret = await readNextAuthSecret();
    operation = 'open_session';
    const bound = openDbscSessionIdentifier(secret, setup.appOrigin, sessionIdentifier);
    if (bound === null || !request.headers.has('cookie')) return terminate();
    const scope = dbscRefreshScope(setup.appOrigin, sessionIdentifier);
    const challenge = () => {
      const response = browserSessionResponse({ status: 403 });
      operation = 'mint_challenge';
      response.headers.set(
        DBSC_CHALLENGE_HEADER,
        dbscChallengeHeader(mintDbscChallenge(secret, scope), sessionIdentifier)
      );
      return response;
    };
    operation = 'verify_proof';
    const header = request.headers.get(DBSC_RESPONSE_HEADER);
    if (header === null) return challenge();
    const proof = readDbscHeaderString(header);
    const verified =
      proof === null ? null : verifyDbscRefreshProof(proof, bound.publicKey, scope.audience);
    if (verified === null) {
      return browserSessionResponse({ status: 400, json: { error: 'invalid_proof' } });
    }
    // An expired or foreign challenge is not a forgery: ask again rather than end the session.
    operation = 'verify_challenge';
    if (!verifyDbscChallenge(secret, verified.challenge, scope)) return challenge();
    operation = 'check_session';
    const session = await checkScopedUtsBrowserSession(request.headers.get('cookie'));
    if (session.status === 'unavailable') {
      return browserSessionResponse({
        status: 503,
        json: { error: 'session_check_unavailable' },
        retryAfterSeconds: session.retryAfterSeconds,
      });
    }
    if (session.status !== 'active' || session.generation !== bound.generation) return terminate();
    operation = 'issue_cookie';
    return browserSessionResponse({
      status: 200,
      json: dbscSessionInstructions(setup.appOrigin, sessionIdentifier),
      setCookies: [dbscCookie(secret, setup.appOrigin, session.generation)],
    });
  } catch (error) {
    reportRefreshError(operation, error);
    return browserSessionResponse({ status: 503, json: { error: 'unavailable' } });
  }
}
