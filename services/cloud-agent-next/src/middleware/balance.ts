import { createMiddleware } from 'hono/factory';
import type { Context, Next } from 'hono';
import { TRPCError } from '@trpc/server';
import {
  INTERNAL_CALLER_HEADER,
  INTERNAL_SERVICE_AUTHORIZATION_HEADER,
  callerLabel,
  observeInternalAuth,
} from '@kilocode/worker-utils/internal-auth-observation';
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
import {
  projectSessionAccessHttpError,
  requireCurrentSessionAccess,
  resolveCurrentSessionsAccess,
  withValidatedSessionAccessCache,
} from '../session-access.js';
import { canonicalOrganizationId, sameOrganizationId } from '../shared/organization-id.js';
import { requestContext } from '../request-context.js';
import { getWorkspaceStub } from '../control-plane/workspace/workspace-stub.js';
import {
  CLOUD_AGENT_PARENT_AUTHORITY_DENIED,
  workspaceSpawnContextSchema,
} from '../cloud-agent-authority.js';
import type { CloudAgentAuthority } from '@kilocode/worker-utils/cloud-agent-authority';
import {
  INTERNAL_PROCEDURES,
  SKIP_BALANCE_CHECK_HEADER,
  decideBalanceBypass,
  verifyServiceToken,
} from '../internal-service-auth.js';
import { kiloApiWriteSessionKey } from '../uts-write-procedures.js';
import { validateUtsPrepareAdmission, validateUtsWriteAdmission } from '../uts-write-admission.js';
import { SendMessageV2Input } from '../router/schemas.js';
import { effectiveHostedTenant } from '../hosted-tenant.js';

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

const MAX_CONCURRENT_CALL_VALIDATIONS = 4;
export const MAX_SESSION_ACCESS_PAGE_SIZE = 32;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Preparation only queues an initial turn when it initiates immediately. A
 * split preparation (no autoInitiate) and a workspace continuation create no
 * billable turn here, so they stay outside balance validation.
 */
function requiresPrepareSessionInitiationBalance(call: {
  procedure: string;
  input: unknown;
}): boolean {
  return (
    call.procedure === 'prepareSession' &&
    isRecord(call.input) &&
    call.input.autoInitiate === true &&
    call.input.workspaceContinuation !== true
  );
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
    const utsPrepareBearer = c.get('utsPrepareBearer');
    if (
      utsWriteBearer === undefined &&
      utsPrepareBearer === undefined &&
      !procedures.some(procedure => BALANCE_REQUIRED_MUTATIONS.has(procedure)) &&
      !procedures.includes('prepareSession')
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
      const requiresBalance = BALANCE_REQUIRED_MUTATIONS.has(call.procedure);
      let modelId: string | undefined;
      if (call.procedure === 'sendMessageV2') {
        const send = SendMessageV2Input.safeParse(call.input);
        if (!send.success)
          return buildTrpcErrorResponse(400, 'Invalid request body', call.procedure);
        // A slash command can select a different model from the request's model.
        if (!('payload' in send.data)) modelId = send.data.model;
      }

      const expectedOrganizationId = c.get('utsSessionReaderOrganizationId');
      const accessResultPromise = requireCurrentSessionAccess({
        env: c.env,
        kiloUserId: userId,
        cloudAgentSessionId: sessionId,
        expectedOrganizationId,
      }).then(
        access => ({ ok: true as const, access }),
        (error: unknown) => ({ ok: false as const, error })
      );
      const admissionParams = {
        env: c.env,
        bearer: utsWriteBearer,
        cloudAgentSessionId: sessionId,
        requiresBalance,
        modelId,
      };
      const runWriteAdmission = (organizationId: string | null) =>
        validateUtsWriteAdmission({
          ...admissionParams,
          organizationId,
        }).then(
          admission => admission,
          () => ({
            success: false as const,
            status: 503 as const,
            message: 'Cloud Agent write admission is unavailable',
          })
        );

      let access: AccessibleCloudAgentSession;
      if (expectedOrganizationId !== undefined) {
        const admissionResultPromise = runWriteAdmission(expectedOrganizationId);
        const [accessResult, admission] = await Promise.all([
          accessResultPromise,
          admissionResultPromise,
        ]);
        if (!accessResult.ok) {
          const response = projectSessionAccessHttpError(accessResult.error);
          return buildTrpcErrorResponse(response.status, await response.text(), call.procedure);
        }
        if (!admission.success) {
          return buildTrpcErrorResponse(admission.status, admission.message, call.procedure);
        }
        access = accessResult.access;
      } else {
        const accessResult = await accessResultPromise;
        if (!accessResult.ok) {
          const response = projectSessionAccessHttpError(accessResult.error);
          return buildTrpcErrorResponse(response.status, await response.text(), call.procedure);
        }
        access = accessResult.access;
        const admission = await runWriteAdmission(access.organizationId);
        if (!admission.success) {
          return buildTrpcErrorResponse(admission.status, admission.message, call.procedure);
        }
      }

      if (modelId !== undefined) c.set('utsAdmittedModelId', modelId);
      const validatedAccess: ValidatedSessionAccess = {
        kiloUserId: userId,
        cloudAgentSessionId: sessionId,
        ...access,
      };
      c.set('validatedSessionAccess', validatedAccess);
      await withValidatedSessionAccessCache([validatedAccess], () => next());
      return;
    }

    const cloudAgentAuthority = c.get('cloudAgentAuthority');
    if (utsPrepareBearer !== undefined) {
      const [call] = parsed.calls;
      if (
        cloudAgentAuthority === undefined &&
        call !== undefined &&
        parsed.calls.length === 1 &&
        requiresPrepareSessionInitiationBalance(call)
      ) {
        const organizationId = extractBalanceRequestScope(call.procedure, call.input).orgId;
        const expectedOrganizationId = c.get('utsSessionReaderOrganizationId');
        if (!sameOrganizationId(expectedOrganizationId, organizationId)) {
          return buildTrpcErrorResponse(
            403,
            'Organization does not match the credential',
            call.procedure
          );
        }
        // A slash command can select a different model from the request's model.
        const commandInitialPayload =
          isRecord(call.input) &&
          isRecord(call.input.initialPayload) &&
          call.input.initialPayload.type === 'command';
        const modelId =
          !commandInitialPayload && isRecord(call.input) && typeof call.input.model === 'string'
            ? call.input.model
            : undefined;
        const result = await validateUtsPrepareAdmission({
          env: c.env,
          bearer: utsPrepareBearer,
          organizationId: organizationId ?? null,
          requiresBalance: true,
          modelId,
        }).then(
          admission => admission,
          () => ({
            success: false as const,
            status: 503 as const,
            message: 'Cloud Agent write admission is unavailable',
          })
        );
        if (!result.success) {
          logger
            .withFields({ status: result.status, procedure: call.procedure })
            .warn('Pre-flight balance validation failed');
          return buildTrpcErrorResponse(result.status, result.message, call.procedure);
        }
      }
      await next();
      return;
    }

    const balanceCalls = parsed.calls.filter(
      call =>
        BALANCE_REQUIRED_MUTATIONS.has(call.procedure) ||
        (cloudAgentAuthority === undefined && requiresPrepareSessionInitiationBalance(call))
    );
    if (balanceCalls.length === 0) {
      await next();
      return;
    }
    // Procedures that own their own balance check are excluded from the
    // middleware charge but still count for authorization/classification.
    const billedCalls = balanceCalls.filter(
      call => !HANDLER_VALIDATED_BALANCE_MUTATIONS.has(call.procedure)
    );
    const procedureLabel = balanceCalls.map(call => call.procedure).join(',');
    const skipBalanceCheck = c.req.header(SKIP_BALANCE_CHECK_HEADER) === 'true';

    if (skipBalanceCheck) {
      // Preparation carries the prepare action beside the user credential, so its
      // free/BYOK balance skip needs that verified action before admission.
      let actionWorkload: string | undefined;
      if (
        !parsed.isBatch &&
        parsed.calls.length === 1 &&
        parsed.calls[0]?.procedure === 'prepareSession'
      ) {
        const actionCredential = c.req.header(INTERNAL_SERVICE_AUTHORIZATION_HEADER);
        if (actionCredential !== undefined) {
          const action = await verifyServiceToken(
            c.env,
            actionCredential,
            INTERNAL_PROCEDURES.prepareSession,
            requestContext(c)
          );
          if (action.ok) actionWorkload = action.workload;
        }
      }
      const bypass = await decideBalanceBypass({
        site: 'balance',
        procedure: parsed.isBatch ? undefined : parsed.calls[0]?.procedure,
        request: c.req.raw,
        env: c.env,
        executionCtx: requestContext(c),
        userId: c.get('userId'),
        authToken: c.get('authToken'),
        delegatedAuthority: c.get('cloudAgentAuthority') !== undefined,
        actionWorkload,
      });
      if (bypass.kind === 'legacy' && !bypass.admitted) {
        logger
          .withFields({ procedure: procedureLabel })
          .warn('Rejected client-supplied balance bypass header');
        return buildTrpcErrorResponse(400, 'Balance bypass is not supported', procedureLabel);
      }
      if (bypass.kind !== 'refused') {
        observeInternalAuth(
          'cloud-agent-next',
          'balance_bypass',
          bypass.kind === 'sts' ? 'sts' : 'legacy_shared_secret',
          callerLabel(
            bypass.kind === 'sts' ? bypass.workload : (c.req.header(INTERNAL_CALLER_HEADER) ?? null)
          )
        );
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
    const hostedTenant = c.get('hostedTenant');
    const tenant = effectiveHostedTenant({
      hostedTenant,
      legacyTokenOrganizationId: c.get('legacyTokenOrganizationId'),
    });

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

    const spawnContextCache = new Map<string, Promise<string>>();
    const parentTokenFor = (authority: CloudAgentAuthority): Promise<string> => {
      const key = JSON.stringify(authority);
      const cached = spawnContextCache.get(key);
      if (cached) return cached;
      const pending = (async () => {
        const context = await Promise.resolve(
          getWorkspaceStub(c.env, userId, authority.parentSessionId).getSpawnContext(authority)
        );
        return workspaceSpawnContextSchema.pick({ token: true }).parse(context).token;
      })();
      spawnContextCache.set(key, pending);
      return pending;
    };

    type SessionAccessResult =
      | {
          ok: true;
          access: AccessibleCloudAgentSession;
          cloudAgentSessionId: string;
        }
      | { ok: false; error: unknown };

    type BalanceOutcome =
      | { ok: true }
      | {
          ok: false;
          failure:
            | { kind: 'balance'; result: Extract<BalanceOnlyResult, { success: false }> }
            | { kind: 'throw'; error: unknown };
        };

    type CallFailure =
      | { kind: 'sessionAccess'; error: unknown }
      | { kind: 'parentToken'; error: unknown }
      | { kind: 'balance'; result: Extract<BalanceOnlyResult, { success: false }> }
      | { kind: 'throw'; error: unknown };

    type CallOutcome =
      | {
          ok: true;
          sessionAccess?: {
            cloudAgentSessionId: string;
            access: AccessibleCloudAgentSession;
          };
        }
      | { ok: false; failure: CallFailure };

    type PreparedCall = {
      call: { procedure: string; input: unknown };
      authority: CloudAgentAuthority | undefined;
      scope: ReturnType<typeof extractBalanceRequestScope>;
      sessionScoped: boolean;
    };

    const balanceFailureOf = (outcome: BalanceOutcome): CallFailure | undefined => {
      if (outcome.ok) return undefined;
      return outcome.failure.kind === 'balance'
        ? { kind: 'balance', result: outcome.failure.result }
        : { kind: 'throw', error: outcome.failure.error };
    };

    const checkBalance = async (
      token: string,
      orgId: string | undefined,
      tokenScope: 'user' | 'parent'
    ): Promise<BalanceOutcome> => {
      try {
        const result = await validateScope(token, orgId, tokenScope);
        if (result.success) return { ok: true };
        return { ok: false, failure: { kind: 'balance', result } };
      } catch (error) {
        return { ok: false, failure: { kind: 'throw', error } };
      }
    };

    // Keep absent, null, and organization-scoped expectations distinct while treating
    // organization IDs case-insensitively.
    const sessionScopeKey = (expectedOrganizationId: string | null | undefined): string =>
      expectedOrganizationId === undefined
        ? 'undefined'
        : expectedOrganizationId === null
          ? 'null'
          : `org:${canonicalOrganizationId(expectedOrganizationId)}`;

    const expectedOrganizationIdFor = (prepared: PreparedCall): string | null | undefined => {
      if (prepared.authority !== undefined) return prepared.authority.organizationId;
      if (tenant !== undefined) return tenant.organizationId;
      return prepared.scope.orgId;
    };

    type SessionAccessGroup = {
      expectedOrganizationId: string | null | undefined;
      sessionIds: string[];
      sessionIdSet: Set<string>;
      sessionPageIndex: Map<string, number>;
      pages?: Map<number, Promise<Map<string, AccessibleCloudAgentSession>>>;
    };

    const sessionAccessGroups = new Map<string, SessionAccessGroup>();
    const sessionAccessCache = new Map<string, Promise<SessionAccessResult>>();
    const startSessionAccess = (
      cloudAgentSessionId: string,
      scopeKey: string
    ): Promise<SessionAccessResult> => {
      const key = `${cloudAgentSessionId}\0${scopeKey}`;
      const cached = sessionAccessCache.get(key);
      if (cached) return cached;
      const group = sessionAccessGroups.get(scopeKey);
      if (group !== undefined && group.sessionIds.length >= 2) {
        const pageIndex = group.sessionPageIndex.get(cloudAgentSessionId) ?? 0;
        group.pages ??= new Map();
        let resolved = group.pages.get(pageIndex);
        if (resolved === undefined) {
          const start = pageIndex * MAX_SESSION_ACCESS_PAGE_SIZE;
          resolved = resolveCurrentSessionsAccess({
            env: c.env,
            kiloUserId: userId,
            cloudAgentSessionIds: group.sessionIds.slice(
              start,
              start + MAX_SESSION_ACCESS_PAGE_SIZE
            ),
            expectedOrganizationId: group.expectedOrganizationId,
          });
          group.pages.set(pageIndex, resolved);
        }
        const pending = resolved.then(
          sessions => {
            const access = sessions.get(cloudAgentSessionId);
            if (access === undefined) {
              return {
                ok: false as const,
                error: new TRPCError({ code: 'FORBIDDEN', message: 'Session access denied' }),
              };
            }
            return { ok: true as const, access, cloudAgentSessionId };
          },
          (error: unknown) => ({ ok: false as const, error })
        );
        sessionAccessCache.set(key, pending);
        return pending;
      }
      const pending = requireCurrentSessionAccess({
        env: c.env,
        kiloUserId: userId,
        cloudAgentSessionId,
        // A hosted CLI credential is bound to its verified personal tenant, so the session
        // must be personal before any balance lookup or queue admission.
        expectedOrganizationId: group?.expectedOrganizationId,
      }).then(
        access => ({ ok: true as const, access, cloudAgentSessionId }),
        (error: unknown) => ({ ok: false as const, error })
      );
      sessionAccessCache.set(key, pending);
      return pending;
    };

    const evaluateCall = (prepared: PreparedCall): Promise<CallOutcome> => {
      const { authority, scope, sessionScoped } = prepared;
      const accessPromise =
        sessionScoped && scope.sessionId
          ? startSessionAccess(
              scope.sessionId,
              sessionScopeKey(expectedOrganizationIdFor(prepared))
            )
          : undefined;

      if (authority !== undefined) {
        const parentPromise = parentTokenFor(authority).then(
          token =>
            checkBalance(token, authority.organizationId ?? undefined, 'parent').then(outcome => ({
              kind: 'balance' as const,
              outcome,
            })),
          (error: unknown) => ({ kind: 'tokenError' as const, error })
        );

        if (accessPromise === undefined) {
          return parentPromise.then((parent): CallOutcome => {
            if (parent.kind === 'tokenError') {
              return { ok: false, failure: { kind: 'parentToken', error: parent.error } };
            }
            const balanceFailure = balanceFailureOf(parent.outcome);
            return balanceFailure ? { ok: false, failure: balanceFailure } : { ok: true };
          });
        }

        return Promise.all([accessPromise, parentPromise]).then(([access, parent]): CallOutcome => {
          if (!access.ok) {
            return { ok: false, failure: { kind: 'sessionAccess', error: access.error } };
          }
          if (parent.kind === 'tokenError') {
            return { ok: false, failure: { kind: 'parentToken', error: parent.error } };
          }
          const balanceFailure = balanceFailureOf(parent.outcome);
          if (balanceFailure) return { ok: false, failure: balanceFailure };
          return {
            ok: true,
            sessionAccess: {
              cloudAgentSessionId: access.cloudAgentSessionId,
              access: access.access,
            },
          };
        });
      }

      if (accessPromise !== undefined) {
        if (tenant !== undefined) {
          const balancePromise = checkBalance(
            authToken,
            tenant.organizationId ?? undefined,
            'user'
          );
          return Promise.all([accessPromise, balancePromise]).then(
            ([access, balanceOutcome]): CallOutcome => {
              if (!access.ok) {
                return { ok: false, failure: { kind: 'sessionAccess', error: access.error } };
              }
              const balanceFailure = balanceFailureOf(balanceOutcome);
              if (balanceFailure) return { ok: false, failure: balanceFailure };
              return {
                ok: true,
                sessionAccess: {
                  cloudAgentSessionId: access.cloudAgentSessionId,
                  access: access.access,
                },
              };
            }
          );
        }
        return accessPromise.then(async (access): Promise<CallOutcome> => {
          if (!access.ok) {
            return { ok: false, failure: { kind: 'sessionAccess', error: access.error } };
          }
          const balanceOutcome = await checkBalance(
            authToken,
            access.access.organizationId ?? undefined,
            'user'
          );
          const balanceFailure = balanceFailureOf(balanceOutcome);
          if (balanceFailure) return { ok: false, failure: balanceFailure };
          return {
            ok: true,
            sessionAccess: {
              cloudAgentSessionId: access.cloudAgentSessionId,
              access: access.access,
            },
          };
        });
      }

      return checkBalance(
        authToken,
        tenant !== undefined ? (tenant.organizationId ?? undefined) : scope.orgId,
        'user'
      ).then((balanceOutcome): CallOutcome => {
        const balanceFailure = balanceFailureOf(balanceOutcome);
        return balanceFailure ? { ok: false, failure: balanceFailure } : { ok: true };
      });
    };

    // Validate every call synchronously before starting any database, Durable
    // Object, or balance I/O.
    const preparedCalls: PreparedCall[] = [];
    for (const call of billedCalls) {
      if (!isRecord(call.input)) {
        return buildTrpcErrorResponse(400, 'Invalid request body', call.procedure);
      }

      const authority =
        cloudAgentAuthority !== undefined && call.procedure === 'sendMessageV2'
          ? cloudAgentAuthority
          : undefined;
      if (authority !== undefined && userId !== authority.ownerId) {
        return buildTrpcErrorResponse(403, 'Cloud Agent parent binding mismatch', call.procedure);
      }

      const scope = extractBalanceRequestScope(call.procedure, call.input);
      const sessionScoped = SESSION_SCOPED_MUTATIONS.has(call.procedure);
      if (sessionScoped && !scope.sessionId) {
        return buildTrpcErrorResponse(400, 'Invalid request body', call.procedure);
      }
      if (tenant !== undefined && !sessionScoped && authority === undefined) {
        const requestedOrganizationId = scope.orgId ?? null;
        const boundOrganizationId =
          tenant.organizationId === null ? null : tenant.organizationId.toLowerCase();
        const matches =
          requestedOrganizationId === null
            ? boundOrganizationId === null
            : boundOrganizationId !== null &&
              requestedOrganizationId.toLowerCase() === boundOrganizationId;
        if (!matches) {
          return buildTrpcErrorResponse(
            403,
            'Credential is bound to another organization',
            call.procedure
          );
        }
      }
      preparedCalls.push({ call, authority, scope, sessionScoped });
      if (sessionScoped && scope.sessionId) {
        const expectedOrganizationId =
          authority !== undefined
            ? authority.organizationId
            : tenant !== undefined
              ? tenant.organizationId
              : scope.orgId;
        const scopeKey = sessionScopeKey(expectedOrganizationId);
        let group = sessionAccessGroups.get(scopeKey);
        if (group === undefined) {
          group = {
            expectedOrganizationId,
            sessionIds: [],
            sessionIdSet: new Set(),
            sessionPageIndex: new Map(),
          };
          sessionAccessGroups.set(scopeKey, group);
        }
        if (!group.sessionIdSet.has(scope.sessionId)) {
          const index = group.sessionIds.length;
          group.sessionIdSet.add(scope.sessionId);
          group.sessionIds.push(scope.sessionId);
          group.sessionPageIndex.set(
            scope.sessionId,
            Math.floor(index / MAX_SESSION_ACCESS_PAGE_SIZE)
          );
        }
      }
    }

    let validatedSessionAccess: ValidatedSessionAccess | undefined;
    let sessionAccessCount = 0;
    const validatedSessionAccessBySessionId = new Map<string, ValidatedSessionAccess>();

    const outcomes: Array<{ call: PreparedCall['call']; outcome: CallOutcome } | undefined> =
      Array.from({ length: preparedCalls.length }, () => undefined);
    let nextCallIndex = 0;
    let stopLaunching = false;
    const validateNextCalls = async (): Promise<void> => {
      while (!stopLaunching) {
        const index = nextCallIndex;
        nextCallIndex += 1;
        const prepared = preparedCalls[index];
        if (prepared === undefined) return;
        let outcome: CallOutcome;
        try {
          outcome = await evaluateCall(prepared);
        } catch (error) {
          outcome = { ok: false, failure: { kind: 'throw', error } };
        }
        outcomes[index] = { call: prepared.call, outcome };
        if (!outcome.ok) {
          stopLaunching = true;
          return;
        }
      }
    };
    const workerCount = Math.min(MAX_CONCURRENT_CALL_VALIDATIONS, preparedCalls.length);
    await Promise.all(Array.from({ length: workerCount }, () => validateNextCalls()));

    for (let index = 0; index < preparedCalls.length; index++) {
      const entry = outcomes[index];
      if (entry === undefined) break;
      const { call, outcome } = entry;
      if (outcome.ok) {
        if (outcome.sessionAccess) {
          sessionAccessCount += 1;
          validatedSessionAccess = {
            kiloUserId: userId,
            cloudAgentSessionId: outcome.sessionAccess.cloudAgentSessionId,
            ...outcome.sessionAccess.access,
          };
          validatedSessionAccessBySessionId.set(
            outcome.sessionAccess.cloudAgentSessionId,
            validatedSessionAccess
          );
        }
        continue;
      }

      const failure = outcome.failure;
      switch (failure.kind) {
        case 'sessionAccess': {
          if (hostedTenant !== undefined) {
            const refused =
              failure.error instanceof TRPCError && failure.error.code === 'FORBIDDEN';
            logger
              .withFields({
                event: refused
                  ? 'cloud_agent_next_hosted_cli_send_refused'
                  : 'cloud_agent_next_hosted_cli_send_failed',
                reason: refused ? 'session_access_denied' : 'session_access_unavailable',
              })
              .warn('Hosted CLI send was not admitted');
          }
          const response = projectSessionAccessHttpError(failure.error);
          return buildTrpcErrorResponse(response.status, await response.text(), call.procedure);
        }
        case 'parentToken': {
          const denied =
            failure.error instanceof Error &&
            failure.error.message.includes(CLOUD_AGENT_PARENT_AUTHORITY_DENIED);
          return buildTrpcErrorResponse(
            denied ? 403 : 503,
            denied
              ? 'Cloud Agent parent authorization unavailable'
              : 'Cloud Agent parent authorization is temporarily unavailable',
            call.procedure
          );
        }
        case 'balance':
          logger
            .withFields({ status: failure.result.status, procedure: call.procedure })
            .warn('Pre-flight balance validation failed');
          return buildTrpcErrorResponse(
            failure.result.status,
            failure.result.message,
            call.procedure
          );
        case 'throw':
          throw failure.error;
      }
    }

    // A batch can resolve several sessions; only a single non-batch call can
    // safely reuse one validated access record in the shared tRPC context.
    if (!parsed.isBatch && sessionAccessCount === 1 && validatedSessionAccess) {
      c.set('validatedSessionAccess', validatedSessionAccess);
    }

    await withValidatedSessionAccessCache([...validatedSessionAccessBySessionId.values()], () =>
      next()
    );
  }
);
