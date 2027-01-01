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

type DbscRequestSetup =
  | { ok: true; setup: BrowserSessionSetup }
  | { ok: false; response: Response };

/** Shared setup, origin-support, and origin-request gate for DBSC POST routes. */
export function requireDbscRequestSetup(request: Request): DbscRequestSetup {
  const setup = existingBrowserSessionSetup();
  if (setup === null || !dbscOriginSupported(setup.appOrigin)) {
    return { ok: false, response: browserSessionResponse({ status: 404 }) };
  }
  if (!isAppOriginRequest(setup, request, new URL(request.url))) {
    return {
      ok: false,
      response: browserSessionResponse({ status: 400, json: { error: 'invalid_request' } }),
    };
  }
  return { ok: true, setup };
}

/** Shared 200 session-instructions response with the bound DBSC cookie. */
export function dbscSessionResponse(input: {
  setup: BrowserSessionSetup;
  secret: string;
  sessionIdentifier: string;
  generation: string;
}): Response {
  return browserSessionResponse({
    status: 200,
    json: dbscSessionInstructions(input.setup.appOrigin, input.sessionIdentifier),
    setCookies: [dbscCookie(input.secret, input.setup.appOrigin, input.generation)],
  });
}
