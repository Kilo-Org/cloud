import {
  browserSessionResponse,
  existingBrowserSessionSetup,
  isAppOriginRequest,
  type BrowserSessionSetup,
} from '@kilocode/web-shared/lib/uts-bff/browser-session';
import {
  dbscCookie,
  dbscOriginSupported,
  dbscSessionInstructions,
} from '@kilocode/web-shared/lib/uts-bff/dbsc';

export function resolveDbscRequestSetup(
  request: Request
): { setup: BrowserSessionSetup } | { response: Response } {
  const setup = existingBrowserSessionSetup();
  if (setup === null || !dbscOriginSupported(setup.appOrigin)) {
    return { response: browserSessionResponse({ status: 404 }) };
  }
  if (!isAppOriginRequest(setup, request, new URL(request.url))) {
    return {
      response: browserSessionResponse({ status: 400, json: { error: 'invalid_request' } }),
    };
  }
  return { setup };
}

export function dbscSessionUnavailableResponse(retryAfterSeconds: number | null): Response {
  return browserSessionResponse({
    status: 503,
    json: { error: 'session_check_unavailable' },
    retryAfterSeconds,
  });
}

export function dbscBoundSessionResponse(
  appOrigin: string,
  secret: string,
  sessionIdentifier: string,
  generation: string
): Response {
  return browserSessionResponse({
    status: 200,
    json: dbscSessionInstructions(appOrigin, sessionIdentifier),
    setCookies: [dbscCookie(secret, appOrigin, generation)],
  });
}
