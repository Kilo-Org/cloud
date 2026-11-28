import { createMiddleware } from 'hono/factory';
import type { Context, Next } from 'hono';
import { bindingCallerAcceptance } from '@kilocode/worker-utils/service-binding-caller';
import {
  internalCallerAdmission,
  observeInternalCallerAdmission,
} from '../internal-caller-auth.js';
import type { HonoContext } from '../hono-context.js';
import type { ValidatedSessionAccess } from '../types.js';
import { logger } from '../logger.js';
import { buildTrpcErrorResponse } from '../trpc-error.js';
import {
  validateBalanceOnly,
  extractProcedureName,
  extractProcedureNames,
  extractBalanceRequestScope,
  readTrpcCalls,
  BALANCE_REQUIRED_MUTATIONS,
  type BalanceOnlyResult,
} from '../balance-validation.js';
import { projectSessionAccessHttpError, requireCurrentSessionAccess } from '../session-access.js';
import { requestContext } from '../request-context.js';
import { getWorkspaceStub } from '../control-plane/workspace/workspace-stub.js';
import { withDORetry } from '../utils/do-retry.js';
import {
  CLOUD_AGENT_PARENT_AUTHORITY_DENIED,
  workspaceSpawnContextSchema,
} from '../cloud-agent-authority.js';

const SKIP_BALANCE_CHECK_HEADER = 'x-skip-balance-check';
const INTERNAL_API_PROCEDURES = new Set(['prepareSession', 'updateSession', 'cleanupSession']);

export const internalCallerMiddleware = createMiddleware<HonoContext>(async (c, next) => {
  if (bindingCallerAcceptance(c.env.INTERNAL_API_CALLER_ACCEPT) === 'legacy-only') {
    return next();
  }
  const url = new URL(c.req.url);
  const procedures = extractProcedureNames(url.pathname, url.searchParams.get('batch') === '1');
  if (procedures === null) return buildTrpcErrorResponse(400, 'Invalid request path');

  const internalProcedure = procedures.find(procedure => INTERNAL_API_PROCEDURES.has(procedure));
  const bypassProcedure =
    c.req.header(SKIP_BALANCE_CHECK_HEADER) === 'true'
      ? procedures.find(procedure => BALANCE_REQUIRED_MUTATIONS.has(procedure))
      : undefined;
  if (internalProcedure === undefined && bypassProcedure === undefined) return next();

  const admission = await internalCallerAdmission(c.env, c.req.raw, requestContext(c));
  if (admission.kind === 'legacy' || admission.kind === 'binding') {
    c.set('internalCaller', admission);
    return next();
  }
  if (bypassProcedure !== undefined) {
    logger
      .withFields({ procedure: bypassProcedure })
      .warn('Rejected client-supplied balance bypass header');
    return buildTrpcErrorResponse(400, 'Balance bypass is not supported', bypassProcedure);
  }
  return admission.kind === 'misconfigured'
    ? buildTrpcErrorResponse(500, 'Internal API secret not configured', internalProcedure)
    : buildTrpcErrorResponse(401, 'Invalid or missing internal API key', internalProcedure);
});

const SESSION_SCOPED_MUTATIONS = new Set([
  'sendMessageV2',
  'initiateFromKilocodeSessionV2',
  'send',
]);

/**
 * Balance-required mutations whose billing is deferred to the handler. The
 * procedure stays in `BALANCE_REQUIRED_MUTATIONS` so the classification, auth
 * and skip-header rejection still run; only the personal-scope charge is
 * skipped. `continueHostedWorkspace` derives its payer (organization or
 * personal) from its source sessions after authorizing them, which the
 * middleware cannot see.
 */
const HANDLER_VALIDATED_BALANCE_MUTATIONS = new Set(['continueHostedWorkspace']);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Middleware that validates user balance for mutations that require it.
 * Must run after authMiddleware since it relies on userId/authToken being set.
 *
 * Balance is enforced per tRPC call, not per HTTP request. A batch can contain
 * several procedures with different organization or personal scopes, and each
 * input must be checked against the scope it will actually use.
 *
 * The client-supplied skip header is honored only for authenticated internal callers. Public
 * requests carrying it are rejected instead of selecting a cheaper balance scope.
 */
export const balanceMiddleware = createMiddleware<HonoContext>(
  async (c: Context<HonoContext>, next: Next) => {
    const url = new URL(c.req.url);
    const isBatch = url.searchParams.get('batch') === '1';
    const procedures = extractProcedureNames(url.pathname, isBatch);

    if (procedures === null) {
      return buildTrpcErrorResponse(
        400,
        'Invalid request path',
        extractProcedureName(url.pathname) ?? undefined
      );
    }

    if (!procedures.some(procedure => BALANCE_REQUIRED_MUTATIONS.has(procedure))) {
      await next();
      return;
    }

    const parsed = await readTrpcCalls(c.req.raw, url);
    if (!parsed.success) {
      return buildTrpcErrorResponse(
        400,
        parsed.message,
        extractProcedureName(url.pathname) ?? undefined
      );
    }

    const balanceCalls = parsed.calls.filter(call =>
      BALANCE_REQUIRED_MUTATIONS.has(call.procedure)
    );
    // Procedures that own their own balance check are excluded from the
    // middleware charge but still count for authorization/classification.
    const billedCalls = balanceCalls.filter(
      call => !HANDLER_VALIDATED_BALANCE_MUTATIONS.has(call.procedure)
    );
    const procedureLabel = balanceCalls.map(call => call.procedure).join(',');
    const skipBalanceCheck = c.req.header(SKIP_BALANCE_CHECK_HEADER) === 'true';

    if (skipBalanceCheck) {
      const admission =
        c.get('internalCaller') ??
        (await internalCallerAdmission(c.env, c.req.raw, requestContext(c)));
      if (admission.kind !== 'legacy' && admission.kind !== 'binding') {
        logger
          .withFields({ procedure: procedureLabel })
          .warn('Rejected client-supplied balance bypass header');
        return buildTrpcErrorResponse(400, 'Balance bypass is not supported', procedureLabel);
      }
      observeInternalCallerAdmission('balance_bypass', admission);

      logger
        .withFields({ procedure: procedureLabel })
        .info('Skipping balance check per internal request');
      await next();
      return;
    }

    // Auth already validated by authMiddleware, reuse userId/token from context.
    const userId = c.get('userId');
    const authToken = c.get('authToken');
    if (!authToken || !userId) {
      return buildTrpcErrorResponse(401, 'Missing auth token', procedureLabel);
    }
    const cloudAgentAuthority = c.get('cloudAgentAuthority');

    const validationCache = new Map<string, Promise<BalanceOnlyResult>>();
    const validateScope = (
      token: string,
      orgId: string | undefined,
      tokenScope: 'user' | 'parent'
    ): Promise<BalanceOnlyResult> => {
      const key = `${tokenScope}:${orgId ?? ''}`;
      const cached = validationCache.get(key);
      if (cached) return cached;
      const pending = validateBalanceOnly(token, orgId, c.env, requestContext(c));
      validationCache.set(key, pending);
      return pending;
    };

    let validatedSessionAccess: ValidatedSessionAccess | undefined;
    let sessionAccessCount = 0;

    for (const call of billedCalls) {
      if (!isRecord(call.input)) {
        return buildTrpcErrorResponse(400, 'Invalid request body', call.procedure);
      }

      const authority =
        cloudAgentAuthority !== undefined && call.procedure === 'sendMessageV2'
          ? cloudAgentAuthority
          : undefined;
      const scopedFollowUp = authority !== undefined;
      if (authority !== undefined && userId !== authority.ownerId) {
        return buildTrpcErrorResponse(403, 'Cloud Agent parent binding mismatch', call.procedure);
      }

      const scope = extractBalanceRequestScope(call.procedure, call.input);
      let orgId = scope.orgId;

      if (SESSION_SCOPED_MUTATIONS.has(call.procedure)) {
        if (!scope.sessionId) {
          return buildTrpcErrorResponse(400, 'Invalid request body', call.procedure);
        }

        try {
          const access = await requireCurrentSessionAccess({
            env: c.env,
            kiloUserId: userId,
            cloudAgentSessionId: scope.sessionId,
            expectedOrganizationId: authority === undefined ? orgId : authority.organizationId,
          });
          sessionAccessCount += 1;
          validatedSessionAccess = {
            kiloUserId: userId,
            cloudAgentSessionId: scope.sessionId,
            ...access,
          };
          orgId = access.organizationId ?? undefined;
        } catch (error) {
          const response = projectSessionAccessHttpError(error);
          return buildTrpcErrorResponse(response.status, await response.text(), call.procedure);
        }
      }

      let token = authToken;
      if (authority !== undefined) {
        try {
          token = workspaceSpawnContextSchema.pick({ token: true }).parse(
            await withDORetry(
              () => getWorkspaceStub(c.env, userId, authority.parentSessionId),
              stub => stub.getSpawnContext(authority),
              'getSpawnContext'
            )
          ).token;
        } catch (error) {
          const denied =
            error instanceof Error && error.message.includes(CLOUD_AGENT_PARENT_AUTHORITY_DENIED);
          return buildTrpcErrorResponse(
            denied ? 403 : 503,
            denied
              ? 'Cloud Agent parent authorization unavailable'
              : 'Cloud Agent parent authorization is temporarily unavailable',
            call.procedure
          );
        }
        orgId = authority.organizationId ?? undefined;
      }

      const validationResult = await validateScope(
        token,
        orgId,
        scopedFollowUp ? 'parent' : 'user'
      );
      if (!validationResult.success) {
        logger
          .withFields({ status: validationResult.status, procedure: call.procedure })
          .warn('Pre-flight balance validation failed');

        return buildTrpcErrorResponse(
          validationResult.status,
          validationResult.message,
          call.procedure
        );
      }
    }

    // A batch can resolve several sessions; only a single non-batch call can
    // safely reuse one validated access record in the shared tRPC context.
    if (!parsed.isBatch && sessionAccessCount === 1 && validatedSessionAccess) {
      c.set('validatedSessionAccess', validatedSessionAccess);
    }

    await next();
  }
);
