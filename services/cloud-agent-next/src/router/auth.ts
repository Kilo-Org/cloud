import { resolveSecret } from '../auth.js';
import { verifyKiloTokenForPolicy } from '@kilocode/worker-utils/kilo-token-policy';
import { initTRPC, TRPCError } from '@trpc/server';
import {
  INTERNAL_CALLER_HEADER,
  INTERNAL_SERVICE_AUTHORIZATION_HEADER,
  callerLabel,
  observeInternalAuth,
} from '@kilocode/worker-utils/internal-auth-observation';
import { internalCredentialAcceptance } from '@kilocode/worker-utils/internal-service-receiver';
import type { TRPCContext } from '../types.js';
import { projectTrpcErrorData } from '../trpc-error.js';
import { validateScopedWorkerPreparation } from '../cloud-agent-authority.js';
import { PERSONAL_ENVIRONMENT_BUILD_READ_PROCEDURES } from '../environment-build/personal-read.js';
import { assertCloudAgentManagementRequest } from '../cloud-agent-child-management.js';
import {
  INTERNAL_API_KEY_HEADER,
  INTERNAL_PROCEDURES,
  checkInternalApiKey,
  logMisconfigured,
  logStsRefusal,
  serviceTokenRefusalCause,
  verifyServiceToken,
} from '../internal-service-auth.js';
import { botGrantDenied } from '../bot-work-grant.js';
import { kiloApiWriteSessionKey } from '../uts-write-procedures.js';
import { validatePersonalRuntimeControl } from '../personal-runtime-control.js';

export const t = initTRPC.context<TRPCContext>().create({
  errorFormatter({ shape, error }) {
    return {
      ...shape,
      data: projectTrpcErrorData(shape.data, shape.message, error.cause),
    };
  },
});

export const router = t.router;
export const publicProcedure = t.procedure.use(opts => {
  if (opts.ctx.cloudAgentAuthority) {
    throw new TRPCError({
      code: 'FORBIDDEN',
      message: 'Cloud Agent authority only permits preparation',
    });
  }
  return opts.next();
});

const utsCustomerIdentities = {
  getPreparationAttempts: 'utsSessionReaderUserId',
  getSandboxSelectionOptions: 'utsAllocationOffersUserId',
  getPreviewOptions: 'utsSessionReaderUserId',
  deleteWorktree: 'utsSoleWorktreeDeleteUserId',
  deleteSession: 'utsSessionDeleteUserId',
  deleteHostedWorkspaceSession: 'utsHostedWorkspaceDeleteUserId',
} as const;
type UtsCustomerPath = keyof typeof utsCustomerIdentities | 'environment-build';

/** The read procedures the middleware admits under `sessions.read` for a forwarded UTS grant. */
const KILO_API_READ_PROCEDURES: Readonly<Record<string, true>> = {
  getSession: true,
  getSandboxStatus: true,
  getWorktreeChanges: true,
  getWorktreeFile: true,
  listPreviewServices: true,
  getWorkspaceSnapshotRecovery: true,
};

function utsIdentityFor(path: string, customerPath?: string): boolean {
  return (
    customerPath === path ||
    kiloApiWriteSessionKey(path) !== undefined ||
    KILO_API_READ_PROCEDURES[path] === true
  );
}

function customerProcedure(utsPath?: UtsCustomerPath) {
  return t.procedure.use(async ({ ctx, next, path, getRawInput }) => {
    if (ctx.botWorkGrant && path === 'initiateFromKilocodeSessionV2') return next({ ctx });
    if (ctx.personalRuntimeControl) {
      const validatedSessionAccess = await validatePersonalRuntimeControl(
        ctx.env,
        ctx.personalRuntimeControl,
        path,
        await getRawInput()
      );
      return next({ ctx: { ...ctx, validatedSessionAccess } });
    }
    if (
      (path === 'getAnalysisCreditAdmission' && ctx.botWorkGrant?.platform === 'security-agent') ||
      (path === 'getSessionHealth' && ctx.botWorkGrant?.platform === 'code-review')
    )
      return next({ ctx });
    if (ctx.cloudAgentAuthority) {
      throw new TRPCError({
        code: 'FORBIDDEN',
        message: 'Cloud Agent authority only permits preparation',
      });
    }
    const scopedUserId =
      utsPath === 'environment-build'
        ? PERSONAL_ENVIRONMENT_BUILD_READ_PROCEDURES[path] === true
          ? ctx.utsEnvironmentBuildReadUserId
          : undefined
        : utsPath !== undefined && path === utsPath
          ? ctx[utsCustomerIdentities[utsPath]]
          : utsIdentityFor(path, utsPath)
            ? ctx.utsSessionReaderUserId
            : undefined;
    if (scopedUserId === undefined && (!ctx.userId || !ctx.authToken)) {
      throw new TRPCError({
        code: 'UNAUTHORIZED',
        message: 'Authentication required',
      });
    }
    return next({ ctx });
  });
}

export const protectedProcedure = customerProcedure();
export const cloudAgentPreparationReadProcedure = customerProcedure('getPreparationAttempts');
export const personalEnvironmentBuildReadProcedure = customerProcedure('environment-build');
export const cloudAgentSoleWorktreeDeleteProcedure = customerProcedure('deleteWorktree');
export const cloudAgentPersonalSessionDeleteProcedure = customerProcedure('deleteSession');
export const cloudAgentHostedWorkspaceDeleteProcedure = customerProcedure(
  'deleteHostedWorkspaceSession'
);
export const cloudAgentAllocationOffersReadProcedure = customerProcedure(
  'getSandboxSelectionOptions'
);
export const cloudAgentPreviewOptionsReadProcedure = customerProcedure('getPreviewOptions');

/**
 * Protected procedure that additionally accepts a Cloud Agent parent authority
 * for a management path. The authority is validated against the raw input, the
 * current canonical parent authorization, and the target child's lineage before
 * the handler runs.
 */
function managedProcedure(
  utsPath?: 'getSession' | 'getPendingInteractions' | 'getMessageResult' | 'getSessionMessagesPage'
) {
  return t.procedure.use(async ({ ctx, next, path, getRawInput }) => {
    if (ctx.botWorkGrant && path === 'sendMessageV2') return next({ ctx });
    if (ctx.personalRuntimeControl) {
      const validatedSessionAccess = await validatePersonalRuntimeControl(
        ctx.env,
        ctx.personalRuntimeControl,
        path,
        await getRawInput()
      );
      return next({ ctx: { ...ctx, validatedSessionAccess } });
    }
    if (ctx.cloudAgentAuthority) {
      await assertCloudAgentManagementRequest({
        env: ctx.env,
        authority: ctx.cloudAgentAuthority,
        userId: ctx.userId,
        authToken: ctx.authToken,
        path,
        rawInput: await getRawInput(),
      });
    } else if (
      // The browser worktree-chat admission is this call's only credential: it was verified for
      // exactly `createWorktreeChat`, so no reusable bearer is required beside it.
      !(
        path === 'createWorktreeChat' &&
        ctx.worktreeChatAdmission !== undefined &&
        ctx.worktreeChatAdmission.userId === ctx.userId
      ) &&
      !(utsIdentityFor(path, utsPath) && ctx.utsSessionReaderUserId) &&
      (!ctx.userId || !ctx.authToken)
    ) {
      throw new TRPCError({
        code: 'UNAUTHORIZED',
        message: 'Authentication required',
      });
    }
    return next({ ctx });
  });
}

export const cloudAgentManagedProcedure = managedProcedure();
export const cloudAgentSessionReadProcedure = managedProcedure('getSession');
export const cloudAgentMessageResultReadProcedure = managedProcedure('getMessageResult');
export const cloudAgentPendingInteractionsReadProcedure =
  managedProcedure('getPendingInteractions');
export const cloudAgentSessionHistoryHydrateProcedure = managedProcedure('getSessionMessagesPage');

export const cloudAgentAuthorityProcedure = t.procedure.use(
  async ({ ctx, next, path, getRawInput }) => {
    if (!ctx.cloudAgentAuthority) {
      throw new TRPCError({
        code: 'FORBIDDEN',
        message: 'Cloud Agent authority required',
      });
    }
    await assertCloudAgentManagementRequest({
      env: ctx.env,
      authority: ctx.cloudAgentAuthority,
      userId: ctx.userId,
      authToken: ctx.authToken,
      path,
      rawInput: await getRawInput(),
    });
    return next({ ctx });
  }
);

type InternalAdmission = { method: 'legacy_shared_secret' } | { method: 'sts'; workload: string };

const STS_REFUSAL_CODES: Readonly<Record<number, TRPCError['code']>> = {
  403: 'FORBIDDEN',
  500: 'INTERNAL_SERVER_ERROR',
  503: 'SERVICE_UNAVAILABLE',
};

/**
 * Decide the service header under `INTERNAL_CREDENTIAL_ACCEPT`. An STS token must carry this
 * procedure's scope; an STS refusal is final. The user always comes from `Authorization` alone.
 */
async function admitInternalCredential(ctx: TRPCContext, path: string): Promise<InternalAdmission> {
  const acceptance = internalCredentialAcceptance(ctx.env.INTERNAL_CREDENTIAL_ACCEPT, {
    production: ctx.env.ENVIRONMENT === 'production',
  });
  if (acceptance === null) {
    logMisconfigured('accept_mode');
    throw new TRPCError({ code: 'INTERNAL_SERVER_ERROR', message: 'Server misconfigured' });
  }
  const headers = ctx.request.headers;
  const credential = acceptance.sts ? headers.get(INTERNAL_SERVICE_AUTHORIZATION_HEADER) : null;
  if (credential === null && acceptance.legacy) {
    const key = await checkInternalApiKey(
      headers.get(INTERNAL_API_KEY_HEADER),
      ctx.env,
      ctx.executionCtx
    );
    if (key === 'unconfigured') {
      throw new TRPCError({
        code: 'INTERNAL_SERVER_ERROR',
        message: 'Internal API secret not configured',
      });
    }
    if (key === 'mismatch') {
      throw new TRPCError({
        code: 'UNAUTHORIZED',
        message: 'Invalid or missing internal API key',
      });
    }
    return { method: 'legacy_shared_secret' };
  }
  if (!acceptance.sts) {
    throw new TRPCError({ code: 'UNAUTHORIZED', message: 'Invalid or missing internal API key' });
  }
  if (credential !== null && headers.has(INTERNAL_API_KEY_HEADER)) {
    // Two credentials: answer neither, so no request is decided by the weaker one.
    logStsRefusal(path, 400, 'mixed_credentials');
    throw new TRPCError({ code: 'BAD_REQUEST', message: 'Send one service credential' });
  }
  const contract = Object.hasOwn(INTERNAL_PROCEDURES, path)
    ? INTERNAL_PROCEDURES[path as keyof typeof INTERNAL_PROCEDURES]
    : undefined;
  if (contract === undefined) {
    logStsRefusal(path, 403, 'procedure_not_registered');
    throw new TRPCError({ code: 'FORBIDDEN', message: 'Service token refused' });
  }
  const verdict = await verifyServiceToken(ctx.env, credential, contract, ctx.executionCtx);
  if (!verdict.ok) {
    logStsRefusal(path, verdict.status, verdict.reason);
    throw new TRPCError({
      code: STS_REFUSAL_CODES[verdict.status] ?? 'UNAUTHORIZED',
      message: 'Service token refused',
      cause: serviceTokenRefusalCause(verdict.response),
    });
  }
  return { method: 'sts', workload: verdict.workload };
}

// Internal service credential + customer token middleware (prepareSession, updateSession,
// cleanupSession)
export const internalApiProtectedProcedure = t.procedure.use(
  async ({ ctx, next, path, getRawInput }) => {
    const admission = await admitInternalCredential(ctx, path);
    if (ctx.botWorkGrant) {
      const { binding, platform } = ctx.botWorkGrant;
      if ('scope' in binding) {
        const workload =
          platform === 'security-agent'
            ? 'security-auto-analysis'
            : platform === 'webhook'
              ? 'cloudflare-webhook-agent-ingest'
              : 'kilo-code-review-worker';
        if (
          admission.method !== 'sts' ||
          admission.workload !== workload ||
          (path !== 'prepareSession' && (platform !== 'code-review' || path !== 'updateSession'))
        )
          throw botGrantDenied();
        observeInternalAuth('cloud-agent-next', path, 'sts', callerLabel(workload));
        return next({ ctx: { ...ctx, internalServiceWorkload: workload } });
      }
      if (path !== 'prepareSession' || admission.method !== 'sts' || admission.workload !== 'web')
        throw botGrantDenied();
      observeInternalAuth('cloud-agent-next', path, 'sts', callerLabel(admission.workload));
      return next({ ctx: { ...ctx, internalServiceWorkload: admission.workload } });
    }
    // Security Auto Analysis and Webhook Agent Ingest still send the STS + legacy control bearer
    // pair until they migrate to UTS work grants, so both admissions stay valid here.
    // Preparation may carry the caller's verified UTS write grant instead of a Kilo token; the
    // grant is never ctx.authToken, so code that verifies a Kilo credential cannot receive it.
    if (!ctx.userId || (!ctx.authToken && ctx.utsPrepareBearer === undefined)) {
      throw new TRPCError({
        code: 'UNAUTHORIZED',
        message: 'Invalid customer token',
      });
    }

    if (ctx.cloudAgentAuthority) {
      try {
        if (path !== 'prepareSession' || ctx.cloudAgentAuthority.ownerId !== ctx.userId)
          throw new Error();
        validateScopedWorkerPreparation(ctx.cloudAgentAuthority, await getRawInput());
      } catch {
        throw new TRPCError({
          code: 'FORBIDDEN',
          message: 'Cloud Agent preparation exceeds its authority',
        });
      }
    }

    // Every credential passed. Legacy observations use the header label; STS uses its workload.
    if (admission.method === 'legacy_shared_secret') {
      observeInternalAuth(
        'cloud-agent-next',
        path,
        'legacy_shared_secret',
        callerLabel(ctx.request.headers.get(INTERNAL_CALLER_HEADER) ?? null)
      );
      return next({ ctx });
    }
    observeInternalAuth('cloud-agent-next', path, 'sts', callerLabel(admission.workload));
    return next({ ctx: { ...ctx, internalServiceWorkload: admission.workload } });
  }
);

/** A normal runtime token must never acquire trusted repository management authority. */
export const repositoryAccessProcedure = protectedProcedure.use(async ({ ctx, next }) => {
  try {
    const secret = await resolveSecret(ctx.env.NEXTAUTH_SECRET);
    if (!secret) throw new Error('Control authorization unavailable');
    const auth = await verifyKiloTokenForPolicy(ctx.authToken, secret, {
      audience: 'cloud-agent-next',
      mode: 'required',
    });
    const claims = auth.claims;
    if (
      claims.kiloUserId !== ctx.userId ||
      claims.cloudAgentControlScope !== 'repository-access' ||
      claims.runtimeAdmission?.source !== 'user' ||
      claims.runtimeAdmission.authorizationUserId !== ctx.userId ||
      claims.runtimeAuthorization ||
      claims.cloudAgentAuthority ||
      !['human-api', 'device-access'].includes(claims.tokenPurpose ?? '') ||
      claims.credentialExchange !== false ||
      claims.aud !== 'cloud-agent-next'
    )
      throw new Error('Invalid control authority');
  } catch {
    throw new TRPCError({
      code: 'FORBIDDEN',
      message: 'Trusted repository access control required',
    });
  }
  return next({ ctx });
});
