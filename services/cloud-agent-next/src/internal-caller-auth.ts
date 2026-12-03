import type { Context } from 'hono';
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
  INTERNAL_PROCEDURES,
  SKIP_BALANCE_CHECK_HEADER,
  credentialAcceptance,
} from './internal-service-auth.js';
import { logger } from './logger.js';
import { buildTrpcErrorResponse } from './trpc-error.js';

const CODE_REVIEW = 'kilo-code-review-worker';
const CodeReviewBindingProps = serviceBindingCallerSchema([CODE_REVIEW]);
const SecurityAgentBindingProps = serviceBindingCallerSchema(['security-auto-analysis']);

export function observeCodeReviewBinding(route: string): void {
  logger.withFields({ route, caller: CODE_REVIEW }).info('Internal binding caller admitted');
}

function attestSecurityAgentPrepare(
  c: Context<HonoContext>,
  procedures: string[],
  isBatch: boolean
): Response | undefined {
  const action = procedures.find(name => Object.hasOwn(INTERNAL_PROCEDURES, name));
  const headers = c.req.raw.headers;
  const hasServiceToken = headers.has(INTERNAL_SERVICE_AUTHORIZATION_HEADER);
  const hasBalanceBypass =
    headers.has(BALANCE_BYPASS_AUTHORIZATION_HEADER) ||
    headers.get(SKIP_BALANCE_CHECK_HEADER) === 'true';
  if (action === undefined && !hasServiceToken && !hasBalanceBypass) return;

  const reason = isBatch
    ? 'batch'
    : hasServiceToken
      ? 'service_token'
      : hasBalanceBypass
        ? 'balance_bypass'
        : action !== 'prepareSession' || procedures.length !== 1 || c.req.method !== 'POST'
          ? 'unsupported_action'
          : undefined;
  if (reason !== undefined) {
    logger
      .withFields({ event: 'security_agent_prepare_attestation_refused', reason })
      .warn('Security Agent prepare attestation refused');
    return buildTrpcErrorResponse(403, 'Security Agent prepare attestation refused', action);
  }

  c.set('securityAgentPrepareAttested', true);
}

export const internalCallerMiddleware = createMiddleware<HonoContext>(async (c, next) => {
  const mode = bindingCallerAcceptance(c.env.INTERNAL_API_CALLER_ACCEPT);
  const props = serviceBindingProps(c);
  const isSecurityAgent = SecurityAgentBindingProps.safeParse(props).success;
  const acceptance = credentialAcceptance(c.env.INTERNAL_CREDENTIAL_ACCEPT);
  if (!isSecurityAgent && (mode === 'legacy-only' || !acceptance?.legacy)) return next();

  const url = new URL(c.req.url);
  const isBatch = url.searchParams.get('batch') === '1';
  const procedures = extractProcedureNames(url.pathname, isBatch);
  if (procedures === null) return buildTrpcErrorResponse(400, 'Invalid request path');
  if (isSecurityAgent) {
    const refusal = attestSecurityAgentPrepare(c, procedures, isBatch);
    if (refusal !== undefined) return refusal;
    if (c.get('securityAgentPrepareAttested') && mode === null) {
      return buildTrpcErrorResponse(500, 'Server misconfigured', 'prepareSession');
    }
    // This attestation is not admission. tRPC still requires the shared key and customer token.
    return next();
  }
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
    if (mode === 'legacy-and-binding' || (acceptance?.sts && headers.has(tokenHeader)))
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
