import { createMiddleware } from 'hono/factory';
import type { Context, Next } from 'hono';
import { TRPCError } from '@trpc/server';
import {
  INTERNAL_CALLER_HEADER,
  callerLabel,
  observeInternalAuth,
} from '@kilocode/worker-utils/internal-auth-observation';
import { observeCodeReviewBinding } from '../internal-caller-auth.js';
import type { HonoContext } from '../hono-context.js';
import type { ValidatedSessionAccess } from '../types.js';
import type { AccessibleCloudAgentSession } from '@kilocode/worker-utils/cloud-agent-session-access';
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
import { SKIP_BALANCE_CHECK_HEADER, decideBalanceBypass } from '../internal-service-auth.js';
import { kiloApiWriteSessionKey } from '../uts-write-procedures.js';
import { validateUtsWriteAdmission } from '../uts-write-admission.js';
import { SendMessageV2Input } from '../router/schemas.js';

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
 * A bypass needs an internal credential: the legacy key by default, a dedicated STS
 * balance token, or native Code Review admission for its two billed mutations. An
 * STS refusal runs the normal checks, not the weaker credential path.
 */
export const balanceMiddleware = createMiddleware<HonoContext>(
  async (c: Context<HonoContext>, next: Next) => {
    // The bot handlers check the live grant and exact payer with Web before admission.
    if (c.get('botWorkGrant')) return next();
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

    const utsWriteBearer = c.get('utsWriteBearer');
    if (
      utsWriteBearer === undefined &&
      !procedures.some(procedure => BALANCE_REQUIRED_MUTATIONS.has(procedure))
    ) {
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

    if (utsWriteBearer !== undefined) {
      const [call] = parsed.calls;
      const key = call && kiloApiWriteSessionKey(call.procedure);
      const sessionId = key && isRecord(call.input) ? call.input[key] : undefined;
      if (!call || parsed.calls.length !== 1 || typeof sessionId !== 'string') {
        return buildTrpcErrorResponse(400, 'Invalid request body', procedures[0]);
      }
      const userId = c.get('utsSessionReaderUserId');
      if (userId === undefined) {
        return buildTrpcErrorResponse(401, 'Authentication required', call.procedure);
      }
      let access: AccessibleCloudAgentSession;
      try {
        access = await requireCurrentSessionAccess({
          env: c.env,
          kiloUserId: userId,
          cloudAgentSessionId: sessionId,
          expectedOrganizationId: c.get('utsSessionReaderOrganizationId'),
        });
      } catch (error) {
        const response = projectSessionAccessHttpError(error);
        return buildTrpcErrorResponse(response.status, await response.text(), call.procedure);
      }
      const requiresBalance = BALANCE_REQUIRED_MUTATIONS.has(call.procedure);
      let modelId: string | undefined;
      if (call.procedure === 'sendMessageV2') {
        const send = SendMessageV2Input.safeParse(call.input);
        if (!send.success)
          return buildTrpcErrorResponse(400, 'Invalid request body', call.procedure);
        // A slash command can select a different model from the request's model.
        if (!('payload' in send.data)) modelId = send.data.model;
      }
      const admission = await validateUtsWriteAdmission({
        env: c.env,
        bearer: utsWriteBearer,
        cloudAgentSessionId: sessionId,
        organizationId: access.organizationId,
        requiresBalance,
        modelId,
      });
      if (!admission.success) {
        return buildTrpcErrorResponse(admission.status, admission.message, call.procedure);
      }
      if (modelId !== undefined) c.set('utsAdmittedModelId', modelId);
      c.set('validatedSessionAccess', {
        kiloUserId: userId,
        cloudAgentSessionId: sessionId,
        ...access,
      });
      await next();
      return;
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
      const binding = c.get('codeReviewBindingBypass') === true;
      const bypass = binding
        ? null
        : await decideBalanceBypass({
            site: 'balance',
            procedure: parsed.isBatch ? undefined : parsed.calls[0]?.procedure,
            request: c.req.raw,
            env: c.env,
            executionCtx: requestContext(c),
            userId: c.get('userId'),
            authToken: c.get('authToken'),
            delegatedAuthority: c.get('cloudAgentAuthority') !== undefined,
          });
      if (bypass?.kind === 'legacy' && !bypass.admitted) {
        logger
          .withFields({ procedure: procedureLabel })
          .warn('Rejected client-supplied balance bypass header');
        return buildTrpcErrorResponse(400, 'Balance bypass is not supported', procedureLabel);
      }
      // A binding bypass without an action never overrides delegated parent billing.
      const bindingBypass =
        binding &&
        c.get('userId') &&
        c.get('authToken') &&
        c.get('cloudAgentAuthority') === undefined;
      if (bindingBypass || (bypass !== null && bypass.kind !== 'refused')) {
        if (bypass === null) {
          observeCodeReviewBinding('balance_bypass');
        } else {
          observeInternalAuth(
            'cloud-agent-next',
            'balance_bypass',
            bypass.kind === 'sts' ? 'sts' : 'legacy_shared_secret',
            callerLabel(
              bypass.kind === 'sts'
                ? bypass.workload
                : (c.req.header(INTERNAL_CALLER_HEADER) ?? null)
            )
          );
        }
        logger
          .withFields({ procedure: procedureLabel })
          .info('Skipping balance check per internal request');
        await next();
        return;
      }
      // An STS refusal (logged with its fixed reason) falls through to the normal checks.
    }

    // Auth already validated by authMiddleware, reuse userId/token from context.
    const userId = c.get('userId');
    const authToken = c.get('authToken');
    if (!authToken || !userId) {
      return buildTrpcErrorResponse(401, 'Missing auth token', procedureLabel);
    }
    const cloudAgentAuthority = c.get('cloudAgentAuthority');
    const hostedTenant = c.get('hostedTenant');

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
            // A hosted CLI credential is bound to its verified personal tenant, so the session
            // must be personal before any balance lookup or queue admission.
            expectedOrganizationId:
              authority !== undefined
                ? authority.organizationId
                : hostedTenant !== undefined
                  ? hostedTenant.organizationId
                  : orgId,
          });
          sessionAccessCount += 1;
          validatedSessionAccess = {
            kiloUserId: userId,
            cloudAgentSessionId: scope.sessionId,
            ...access,
          };
          orgId = access.organizationId ?? undefined;
        } catch (error) {
          if (hostedTenant !== undefined) {
            const refused = error instanceof TRPCError && error.code === 'FORBIDDEN';
            logger
              .withFields({
                event: refused
                  ? 'cloud_agent_next_hosted_cli_send_refused'
                  : 'cloud_agent_next_hosted_cli_send_failed',
                reason: refused ? 'session_access_denied' : 'session_access_unavailable',
              })
              .warn('Hosted CLI send was not admitted');
          }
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
