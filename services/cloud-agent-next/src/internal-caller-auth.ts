import { createMiddleware } from 'hono/factory';
import {
  BALANCE_BYPASS_AUTHORIZATION_HEADER,
  INTERNAL_SERVICE_AUTHORIZATION_HEADER,
} from '@kilocode/worker-utils/internal-auth-observation';
import {
  bindingCallerAcceptance,
  serviceBindingCallerSchema,
  serviceBindingProps,
} from '@kilocode/worker-utils/service-binding-caller';
import { extractProcedureNames } from './balance-validation.js';
import type { HonoContext } from './hono-context.js';
import {
  INTERNAL_API_KEY_HEADER,
  SKIP_BALANCE_CHECK_HEADER,
  credentialAcceptance,
} from './internal-service-auth.js';
import { logger } from './logger.js';
import { buildTrpcErrorResponse } from './trpc-error.js';

const CODE_REVIEW = 'kilo-code-review-worker';
const CodeReviewBindingProps = serviceBindingCallerSchema([CODE_REVIEW]);

export function observeCodeReviewBinding(route: string): void {
  logger.withFields({ route, caller: CODE_REVIEW }).info('Internal binding caller admitted');
}

// This is the only native caller gate. Header credentials are decided separately by the
// existing action and balance guards, and only if no binding credential was offered.
export const internalCallerMiddleware = createMiddleware<HonoContext>(async (c, next) => {
  const mode = bindingCallerAcceptance(c.env.INTERNAL_API_CALLER_ACCEPT);
  if (mode === 'legacy-only') return next();
  const acceptance = credentialAcceptance(c.env.INTERNAL_CREDENTIAL_ACCEPT);
  if (!acceptance?.legacy) return next(); // Preserve disabled and STS-only.

  const url = new URL(c.req.url);
  const procedures = extractProcedureNames(url.pathname, url.searchParams.get('batch') === '1');
  if (procedures === null) return buildTrpcErrorResponse(400, 'Invalid request path');
  const action = procedures.find(name => name === 'prepareSession' || name === 'updateSession');
  const bypass =
    c.req.header(SKIP_BALANCE_CHECK_HEADER) === 'true'
      ? procedures.find(
          name => name === 'initiateFromKilocodeSessionV2' || name === 'sendMessageV2'
        )
      : undefined;
  const procedure = action ?? bypass;
  if (procedure === undefined) return next();
  if (mode === null) return buildTrpcErrorResponse(500, 'Server misconfigured', procedure);

  const props = serviceBindingProps(c);
  // Unpropped bindings and public HTTP have no caller props; Workers can supply an empty object.
  const noProps =
    props === undefined ||
    (typeof props === 'object' &&
      props !== null &&
      !Array.isArray(props) &&
      Object.keys(props).length === 0);
  const headers = c.req.raw.headers;
  const tokenHeader =
    action === undefined
      ? BALANCE_BYPASS_AUTHORIZATION_HEADER
      : INTERNAL_SERVICE_AUTHORIZATION_HEADER;
  if (noProps) {
    // With binding-only, a separately configured STS path can still make its own decision.
    if (mode === 'legacy-and-binding' || (acceptance.sts && headers.has(tokenHeader)))
      return next();
  } else if (CodeReviewBindingProps.safeParse(props).success) {
    if (
      procedures.length !== 1 ||
      headers.has(INTERNAL_API_KEY_HEADER) ||
      headers.has(INTERNAL_SERVICE_AUTHORIZATION_HEADER) ||
      headers.has(BALANCE_BYPASS_AUTHORIZATION_HEADER)
    ) {
      return buildTrpcErrorResponse(
        400,
        'Send one service credential for one procedure',
        procedure
      );
    }
    if (action === undefined) c.set('codeReviewBindingBypass', true);
    else c.set('codeReviewBindingAction', action);
    return next();
  }
  return action === undefined
    ? buildTrpcErrorResponse(400, 'Balance bypass is not supported', procedure)
    : buildTrpcErrorResponse(401, 'Internal binding caller refused', procedure);
});
