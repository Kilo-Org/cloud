import {
  browserSessionResponse,
  browserSessionSetup,
  existingBrowserSessionSetup,
  isAppOriginSubmission,
} from '@kilocode/web-shared/lib/uts-bff/browser-session';
import { isSecureBrowserAuthority } from '@kilocode/web-shared/lib/uts-bff/browser-session-config';
import {
  createBrowserBinding,
  hasBrowserBinding,
  readBrowserAuthority,
  recoverBrowserAuthority,
  staleBrowserAuthorityCookies,
} from '@kilocode/web-shared/lib/uts-bff/web-browser-authority';
import { captureException } from '@sentry/nextjs';
import { getPostgresErrorCode } from '@/lib/db-errors';
import { isUtsBrowserStartRateLimited } from '@/lib/auth/uts-browser-start-rate-limit';

const ROUTE = '/api/auth/uts/binding';
const ERROR_NAME_PATTERN = /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/;

type BindingOperation = 'read_authority' | 'recover_authority' | 'rate_limit' | 'create_binding';

function sanitizedErrorName(error: unknown): string {
  if (!(error instanceof Error)) return 'NonError';
  return ERROR_NAME_PATTERN.test(error.name) ? error.name : 'Error';
}

/** One structured line per unexpected binding exception: bounded operation and error metadata only. */
function reportBindingError(operation: BindingOperation, error: unknown): void {
  const errorCode = getPostgresErrorCode(error);
  const errorName = sanitizedErrorName(error);
  console.error(
    JSON.stringify({
      event: 'uts.binding.error',
      route: ROUTE,
      operation,
      errorName,
      ...(errorCode === null ? {} : { errorCode }),
    })
  );
  const reportedError = new Error('UTS browser binding request failed');
  reportedError.name = errorName;
  captureException(reportedError, {
    tags: {
      route: ROUTE,
      operation,
      errorName,
      ...(errorCode === null ? {} : { errorCode }),
    },
  });
}

export async function POST(request: Request): Promise<Response> {
  const cookieHeader = request.headers.get('cookie');
  const issuance = browserSessionSetup();
  const setup =
    issuance ?? (hasBrowserBinding(cookieHeader) ? existingBrowserSessionSetup() : null);
  if (setup === null) return browserSessionResponse({ status: 404 });
  if (!isAppOriginSubmission(setup, request) || request.headers.has('authorization')) {
    return browserSessionResponse({ status: 403 });
  }
  let setCookies: readonly string[] = [];
  let operation: BindingOperation = 'read_authority';
  try {
    const secure = isSecureBrowserAuthority(setup);
    const selected = await readBrowserAuthority(cookieHeader, secure);
    if (selected.kind === 'unavailable') return browserSessionResponse({ status: 503 });
    setCookies = staleBrowserAuthorityCookies(selected, cookieHeader, secure);
    if (issuance === null)
      return browserSessionResponse({ status: selected.kind === 'ended' ? 204 : 409, setCookies });
    if (selected.kind === 'missing_credential')
      return browserSessionResponse({ status: 409, setCookies });
    if (selected.kind === 'recoverable') {
      operation = 'recover_authority';
      const recovered = await recoverBrowserAuthority(selected, cookieHeader, secure);
      return recovered === undefined
        ? browserSessionResponse({ status: 503, setCookies })
        : browserSessionResponse({ status: 204, setCookies: recovered.setCookies });
    }
    if (selected.kind !== 'unbound' && selected.kind !== 'stale')
      return browserSessionResponse({ status: 204, setCookies });
    operation = 'rate_limit';
    if (await isUtsBrowserStartRateLimited(request)) {
      return browserSessionResponse({ status: 429, setCookies });
    }
    operation = 'create_binding';
    return browserSessionResponse({
      status: 204,
      setCookies: [...setCookies, await createBrowserBinding(secure)],
    });
  } catch (error) {
    reportBindingError(operation, error);
    return browserSessionResponse({ status: 503, setCookies });
  }
}
