import {
  AutoRouterSchema,
  AutoRoutingClassifierModelResponseSchema,
  AutoRoutingModeResponseSchema,
  AutoRoutingModeSchema,
  ClientEvalCaseRequestSchema,
  ClientEvalCaseResponseSchema,
  ClientEvalPlanRequestSchema,
  ClientEvalPlanResponseSchema,
  ClientEvalResultResponseSchema,
  ClientEvalResultUploadSchema,
  CreateCustomRouterRequestSchema,
  CustomRouterClientEntryIdSchema,
  CustomRouterDecideRequestSchema,
  CustomRouterDecideResponseSchema,
  CustomRouterListResponseSchema,
  CustomRouterResponseSchema,
  OwnerTypeSchema,
  PlatformMeasurementsResponseSchema,
  RegisterClientEntryRequestSchema,
  UpdateCustomRouterRequestSchema,
  parseCustomRouterModelId,
  type AutoRoutingModeResponse,
  type OwnerType,
} from '@kilocode/auto-routing-contracts';
import {
  ORGANIZATION_BILLING_ROLES,
  canManageOrganizationBilling,
  canonicalOrganizationIdSchema,
  normalizeOrganizationId,
} from '@kilocode/app-shared/organizations';
import {
  addAdminAuditMetadata,
  adminActionContextFromHeaders,
  runElevatedOrganizationWrite,
} from '@kilocode/web-shared/lib/admin/admin-action-audit';
import {
  getAutoRoutingClassifierModel,
  getAutoRoutingMode,
  updateAutoRoutingMode,
} from '@kilocode/web-shared/lib/ai-gateway/auto-routing-admin-client';
import { getOrganizationClassifierBlock } from '@kilocode/web-shared/lib/ai-gateway/auto-routing-classifier-policy';
import { requireActiveSubscriptionOrTrial } from '@kilocode/web-shared/lib/organizations/trial-middleware';
import {
  baseProcedure,
  createTRPCRouter,
  type TRPCContext,
} from '@kilocode/web-shared/lib/trpc/init';
import {
  assertSignedOrganizationScope,
  ensureOrganizationAccess,
} from '@kilocode/web-shared/routers/organizations/utils';
import {
  KILO_API_UTS_SCOPES,
  KILO_CLI_CLIENT_ID,
  KILO_WEB_CLIENT_ID,
} from '@kilocode/uts-contracts';
import { extractBearerToken } from '@kilocode/worker-utils/extract-bearer-token';
import { TRPCError } from '@trpc/server';
import * as z from 'zod';
import { generateApiToken, TOKEN_EXPIRY } from '@/lib/auth/kilo-token-signing';
import {
  enforceLegacyHumanBearerOrganizationSso,
  isLegacyHumanBearerCredential,
} from '@/lib/organizations/organization-sso-admission';
import {
  customRouterDecideWithWorker,
  customRouterEvalCaseWithWorker,
  customRouterEvalPlanWithWorker,
  customRouterEvalResultWithWorker,
  type CustomRouterCliCaller,
} from '@/lib/auto-routing-custom-router-cli-client';
import {
  CustomRouterApiError,
  CustomRouterStaffRefusal,
  createCustomRouterCore,
  deleteCustomRouterCore,
  getCustomRouterCore,
  listCustomRoutersCore,
  platformMeasurements,
  registerClientEntryCore,
  removeClientEntryCore,
  updateCustomRouterCore,
  type CustomRouterRequestContext,
} from '@/lib/auto-routing-custom-routers';

const OrganizationIdInput = z.object({ organizationId: canonicalOrganizationIdSchema.optional() });

const RouterParamInput = OrganizationIdInput.extend({
  scope: OwnerTypeSchema,
  slug: z.string(),
});

const ListCustomRoutersInput = OrganizationIdInput;
const GetCustomRouterInput = RouterParamInput;
const DeleteCustomRouterInput = RouterParamInput;
const CreateCustomRouterInput = RouterParamInput.extend({
  name: z.string(),
  baseRouter: AutoRouterSchema,
  mode: AutoRoutingModeSchema,
  entries: z.unknown(),
  defaultEntryKey: z.string(),
});
const UpdateCustomRouterInput = RouterParamInput.extend({
  name: z.string().optional(),
  baseRouter: AutoRouterSchema.optional(),
  mode: AutoRoutingModeSchema.optional(),
  entries: z.unknown().optional(),
  defaultEntryKey: z.string().optional(),
});
const RegisterClientEntryInput = RouterParamInput.extend({ entry: z.unknown() });
const RemoveClientEntryInput = RouterParamInput.extend({
  provider: z.string(),
  model: z.string(),
});
const GetPlatformMeasurementsInput = OrganizationIdInput.extend({
  router: AutoRouterSchema,
});
const GetModeInput = OrganizationIdInput;
const ClassifierBlockSchema = z.discriminatedUnion('reason', [
  z.object({ reason: z.literal('inference_region') }),
  z.object({ reason: z.literal('openrouter_disabled') }),
  z.object({ reason: z.literal('classifier_unavailable'), model: z.string() }),
  z.object({ reason: z.literal('model_access'), model: z.string() }),
]);
const SetModeInput = OrganizationIdInput.extend({ mode: AutoRoutingModeSchema.nullable() });
const CustomRouterDecideInput = OrganizationIdInput.extend(CustomRouterDecideRequestSchema.shape);
const CustomRouterEvalPlanInput = OrganizationIdInput.extend(ClientEvalPlanRequestSchema.shape);
const CustomRouterEvalCaseInput = OrganizationIdInput.extend(ClientEvalCaseRequestSchema.shape);
const CustomRouterEvalResultInput = OrganizationIdInput.extend(ClientEvalResultUploadSchema.shape);

function parseContractInput<T>(schema: z.ZodType<T>, value: unknown): T {
  const parsed = schema.safeParse(value);
  if (parsed.success) return parsed.data;
  const issue = parsed.error.issues[0];
  const path = issue?.path.join('.');
  const message = issue ? (path ? `${path}: ${issue.message}` : issue.message) : 'Invalid request';
  throw new TRPCError({ code: 'BAD_REQUEST', message });
}

type ModeOwner = { ownerType: OwnerType; ownerId: string };

function requestHeaders(ctx: TRPCContext): Headers {
  return ctx.headersList ?? new Headers();
}

function assertScopeMatchesOrganization(
  scope: OwnerType,
  organizationId: string | undefined
): void {
  if (scope === 'org' && organizationId === undefined) {
    throw new TRPCError({
      code: 'BAD_REQUEST',
      message: 'organizationId is required for organization scope',
    });
  }
  if (scope === 'user' && organizationId !== undefined) {
    throw new TRPCError({
      code: 'BAD_REQUEST',
      message: 'organizationId is not allowed for user scope',
    });
  }
}

/**
 * A personal router model may run in an organization context: the Worker keeps the
 * personal router owner and applies the organization's policy and payer. Only an
 * organization-scoped model requires an organization context.
 */
function assertModelScopeAllowsOrganization(
  scope: OwnerType,
  organizationId: string | undefined
): void {
  if (scope === 'org' && organizationId === undefined) {
    throw new TRPCError({
      code: 'BAD_REQUEST',
      message: 'organizationId is required for organization scope',
    });
  }
}

function customRouterError(error: unknown): never {
  if (error instanceof CustomRouterApiError) {
    const codes: Record<CustomRouterApiError['code'], TRPCError['code']> = {
      unauthorized: 'UNAUTHORIZED',
      forbidden: 'FORBIDDEN',
      router_not_found: 'NOT_FOUND',
      invalid_request: 'BAD_REQUEST',
      insufficient_balance: 'PRECONDITION_FAILED',
      quota_exceeded: 'TOO_MANY_REQUESTS',
      custom_router_unavailable: 'PRECONDITION_FAILED',
      stale_engine_identity: 'CONFLICT',
      internal_error: 'INTERNAL_SERVER_ERROR',
    };
    throw new TRPCError({ code: codes[error.code], message: error.message });
  }
  if (error instanceof CustomRouterStaffRefusal) {
    throw new TRPCError({ code: 'FORBIDDEN', message: 'Staff admission refused' });
  }
  throw error;
}

async function runCustomRouter<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    return customRouterError(error);
  }
}

async function resolveCustomRouterContext(
  ctx: TRPCContext,
  organizationId: string | undefined,
  access: 'read' | 'write'
): Promise<CustomRouterRequestContext> {
  const canonicalOrganizationId =
    organizationId === undefined ? undefined : normalizeOrganizationId(organizationId);
  assertSignedOrganizationScope(ctx, canonicalOrganizationId);
  let organization: CustomRouterRequestContext['organization'] = null;
  if (canonicalOrganizationId !== undefined) {
    const role =
      access === 'write'
        ? await ensureOrganizationAccess(ctx, canonicalOrganizationId, ORGANIZATION_BILLING_ROLES)
        : await ensureOrganizationAccess(ctx, canonicalOrganizationId);
    if (isLegacyHumanBearerCredential(ctx)) {
      await enforceLegacyHumanBearerOrganizationSso(canonicalOrganizationId);
    }
    organization = {
      id: canonicalOrganizationId,
      canEdit: access === 'write' || canManageOrganizationBilling(role),
      access: ctx,
    };
  }
  const signedOrganizationId = ctx.signedOrganizationId ?? ctx.utsSignedOrganizationId;
  const verifiedOrganizationId =
    signedOrganizationId === undefined ? null : normalizeOrganizationId(signedOrganizationId);
  return {
    user: ctx.user,
    organization,
    headers: requestHeaders(ctx),
    bearerFamily: ctx.userBearerFamily === 'uts' ? 'uts' : 'legacy',
    verifiedOrganizationId,
  };
}

async function resolveCustomRouterCliCaller(
  ctx: TRPCContext,
  organizationId: string | undefined,
  access: 'read' | 'write'
): Promise<CustomRouterCliCaller> {
  const authorization = requestHeaders(ctx).get('authorization');
  if (extractBearerToken(authorization) === null) {
    throw new TRPCError({ code: 'UNAUTHORIZED', message: 'Authentication required' });
  }
  const canonicalOrganizationId =
    organizationId === undefined ? undefined : normalizeOrganizationId(organizationId);
  assertSignedOrganizationScope(ctx, canonicalOrganizationId);
  if (canonicalOrganizationId !== undefined) {
    if (access === 'write') {
      await ensureOrganizationAccess(ctx, canonicalOrganizationId, ORGANIZATION_BILLING_ROLES);
    } else {
      await ensureOrganizationAccess(ctx, canonicalOrganizationId);
    }
    if (isLegacyHumanBearerCredential(ctx)) {
      await enforceLegacyHumanBearerOrganizationSso(canonicalOrganizationId);
    }
  }
  // The Worker custom-router routes accept only a Worker UTS scope or a legacy Kilo
  // token carrying the user's pepper; a web tRPC UTS or MCP token (`kilo-api`
  // audience) is refused there. Mint a short-lived user token server-side instead
  // of forwarding the caller's web credential.
  const token = await generateApiToken(ctx.user, undefined, {
    expiresIn: TOKEN_EXPIRY.fiveMinutes,
  });
  return { authorization: `Bearer ${token}`, organizationId: canonicalOrganizationId ?? null };
}

async function resolveModeOwner(
  ctx: TRPCContext,
  organizationId: string | undefined,
  access: 'read' | 'write'
): Promise<ModeOwner> {
  const canonicalOrganizationId =
    organizationId === undefined ? undefined : normalizeOrganizationId(organizationId);
  assertSignedOrganizationScope(ctx, canonicalOrganizationId);
  if (canonicalOrganizationId === undefined) {
    return { ownerType: 'user', ownerId: ctx.user.id };
  }
  if (access === 'write') {
    await ensureOrganizationAccess(ctx, canonicalOrganizationId, ORGANIZATION_BILLING_ROLES);
  } else {
    await ensureOrganizationAccess(ctx, canonicalOrganizationId);
  }
  if (isLegacyHumanBearerCredential(ctx)) {
    await enforceLegacyHumanBearerOrganizationSso(canonicalOrganizationId);
  }
  return { ownerType: 'org', ownerId: canonicalOrganizationId };
}

function modeResult(result: { status: number; body: unknown }): AutoRoutingModeResponse {
  if (result.status >= 400) {
    const message =
      typeof result.body === 'object' &&
      result.body !== null &&
      'error' in result.body &&
      typeof result.body.error === 'string'
        ? result.body.error
        : 'Auto-routing mode request failed';
    const code: TRPCError['code'] =
      result.status === 400
        ? 'BAD_REQUEST'
        : result.status === 401
          ? 'UNAUTHORIZED'
          : result.status === 402
            ? 'PRECONDITION_FAILED'
            : result.status === 403
              ? 'FORBIDDEN'
              : result.status === 404
                ? 'NOT_FOUND'
                : result.status === 429
                  ? 'TOO_MANY_REQUESTS'
                  : result.status === 503
                    ? 'SERVICE_UNAVAILABLE'
                    : result.status === 504
                      ? 'TIMEOUT'
                      : 'INTERNAL_SERVER_ERROR';
    throw new TRPCError({ code, message });
  }
  return AutoRoutingModeResponseSchema.parse(result.body);
}

export const autoRoutingRouter = createTRPCRouter({
  listCustomRouters: baseProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.autoRoutingRead, utsOrganizationBound: true })
    .input(ListCustomRoutersInput)
    .output(CustomRouterListResponseSchema)
    .query(async ({ ctx, input }) => {
      const context = await resolveCustomRouterContext(ctx, input.organizationId, 'read');
      return runCustomRouter(() => listCustomRoutersCore(context));
    }),

  getCustomRouter: baseProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.autoRoutingRead, utsOrganizationBound: true })
    .input(GetCustomRouterInput)
    .output(CustomRouterResponseSchema)
    .query(async ({ ctx, input }) => {
      assertScopeMatchesOrganization(input.scope, input.organizationId);
      const context = await resolveCustomRouterContext(ctx, input.organizationId, 'read');
      return runCustomRouter(() =>
        getCustomRouterCore(context, { scope: input.scope, slug: input.slug })
      );
    }),

  createCustomRouter: baseProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.autoRoutingWrite, utsOrganizationBound: true })
    .input(CreateCustomRouterInput)
    .output(CustomRouterResponseSchema)
    .mutation(async ({ ctx, input }) => {
      assertScopeMatchesOrganization(input.scope, input.organizationId);
      const context = await resolveCustomRouterContext(ctx, input.organizationId, 'write');
      const createInput = parseContractInput(CreateCustomRouterRequestSchema, input);
      return runCustomRouter(() => createCustomRouterCore(context, createInput));
    }),

  updateCustomRouter: baseProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.autoRoutingWrite, utsOrganizationBound: true })
    .input(UpdateCustomRouterInput)
    .output(CustomRouterResponseSchema)
    .mutation(async ({ ctx, input }) => {
      assertScopeMatchesOrganization(input.scope, input.organizationId);
      const context = await resolveCustomRouterContext(ctx, input.organizationId, 'write');
      const update = parseContractInput(UpdateCustomRouterRequestSchema, input);
      return runCustomRouter(() =>
        updateCustomRouterCore(context, { scope: input.scope, slug: input.slug }, update)
      );
    }),

  // Deleting a pool stays available to MCP callers: it mirrors the REST route,
  // enforces the same owner/editor membership and audit path, pauses any live
  // benchmark before removing the row, and has no in-app-only consent step.
  deleteCustomRouter: baseProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.autoRoutingWrite, utsOrganizationBound: true })
    .input(DeleteCustomRouterInput)
    .output(z.void())
    .mutation(async ({ ctx, input }) => {
      assertScopeMatchesOrganization(input.scope, input.organizationId);
      const context = await resolveCustomRouterContext(ctx, input.organizationId, 'write');
      return runCustomRouter(() =>
        deleteCustomRouterCore(context, { scope: input.scope, slug: input.slug })
      );
    }),

  registerClientEntry: baseProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.autoRoutingWrite, utsOrganizationBound: true })
    .input(RegisterClientEntryInput)
    .output(CustomRouterResponseSchema)
    .mutation(async ({ ctx, input }) => {
      assertScopeMatchesOrganization(input.scope, input.organizationId);
      const context = await resolveCustomRouterContext(ctx, input.organizationId, 'write');
      const parsed = parseContractInput(RegisterClientEntryRequestSchema, input);
      return runCustomRouter(() =>
        registerClientEntryCore(context, { scope: input.scope, slug: input.slug }, parsed)
      );
    }),

  removeClientEntry: baseProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.autoRoutingWrite, utsOrganizationBound: true })
    .input(RemoveClientEntryInput)
    .output(CustomRouterResponseSchema)
    .mutation(async ({ ctx, input }) => {
      assertScopeMatchesOrganization(input.scope, input.organizationId);
      const context = await resolveCustomRouterContext(ctx, input.organizationId, 'write');
      const parsed = parseContractInput(CustomRouterClientEntryIdSchema, {
        provider: input.provider,
        model: input.model,
      });
      return runCustomRouter(() =>
        removeClientEntryCore(context, { scope: input.scope, slug: input.slug }, parsed)
      );
    }),

  getMode: baseProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.autoRoutingRead, utsOrganizationBound: true })
    .input(GetModeInput)
    .output(AutoRoutingModeResponseSchema)
    .query(async ({ ctx, input }) => {
      const owner = await resolveModeOwner(ctx, input.organizationId, 'read');
      return modeResult(await getAutoRoutingMode(owner));
    }),

  /** Why the organization's settings keep Auto from classifying requests, or null. */
  getClassifierBlock: baseProcedure
    .input(z.object({ organizationId: canonicalOrganizationIdSchema }))
    .output(ClassifierBlockSchema.nullable())
    .query(async ({ ctx, input }) => {
      const { ownerId } = await resolveModeOwner(ctx, input.organizationId, 'read');
      const classifier = AutoRoutingClassifierModelResponseSchema.safeParse(
        (await getAutoRoutingClassifierModel()).body
      );
      if (!classifier.success) {
        throw new TRPCError({
          code: 'SERVICE_UNAVAILABLE',
          message: 'Auto-routing classifier is unavailable',
        });
      }
      return await getOrganizationClassifierBlock(ownerId, classifier.data);
    }),

  setMode: baseProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.autoRoutingWrite, utsOrganizationBound: true })
    .input(SetModeInput)
    .output(AutoRoutingModeResponseSchema)
    .mutation(async ({ ctx, input }) => {
      const owner = await resolveModeOwner(ctx, input.organizationId, 'write');
      const write = async () => {
        addAdminAuditMetadata({ mode: input.mode });
        return modeResult(await updateAutoRoutingMode({ ...owner, mode: input.mode }));
      };
      if (owner.ownerType === 'user') return write();
      await requireActiveSubscriptionOrTrial(owner.ownerId);
      return runElevatedOrganizationWrite(
        adminActionContextFromHeaders(ctx.user, requestHeaders(ctx)),
        {
          organizationId: owner.ownerId,
          requiredRoles: ORGANIZATION_BILLING_ROLES,
          action: 'organization.auto_routing_mode.set',
          message: 'Set the auto-routing mode',
        },
        write
      );
    }),

  /**
   * Decide which custom-router entry a chat request should use through the Worker.
   * Withheld from the MCP catalog: the classifier call spends the caller's credits
   * without an in-app cost confirmation.
   */
  customRouterDecide: baseProcedure
    .meta({
      uts: KILO_API_UTS_SCOPES.autoRoutingWrite,
      // Billable Worker execution, not a settings write: the four execution proxies stay
      // CLI/BFF-only even though the write scope also admits mobile for router settings.
      utsClients: [KILO_CLI_CLIENT_ID, KILO_WEB_CLIENT_ID],
      utsOrganizationBound: true,
      mcpExcluded: true,
    })
    .input(CustomRouterDecideInput)
    .output(CustomRouterDecideResponseSchema)
    .mutation(async ({ ctx, input }) => {
      const { organizationId, ...request } = parseContractInput(CustomRouterDecideInput, input);
      const reference = parseCustomRouterModelId(request.model);
      if (reference === null) {
        throw new TRPCError({ code: 'BAD_REQUEST', message: 'Not a custom router model ID' });
      }
      assertModelScopeAllowsOrganization(reference.scope, organizationId);
      const caller = await resolveCustomRouterCliCaller(ctx, organizationId, 'read');
      return customRouterDecideWithWorker(request, caller);
    }),

  /** Load the client-eval execution plan for a custom router through the Worker. */
  customRouterEvalPlan: baseProcedure
    .meta({
      uts: KILO_API_UTS_SCOPES.autoRoutingWrite,
      utsClients: [KILO_CLI_CLIENT_ID, KILO_WEB_CLIENT_ID],
      utsOrganizationBound: true,
    })
    .input(CustomRouterEvalPlanInput)
    .output(ClientEvalPlanResponseSchema)
    .mutation(async ({ ctx, input }) => {
      const { organizationId, ...request } = parseContractInput(CustomRouterEvalPlanInput, input);
      const caller = await resolveCustomRouterCliCaller(ctx, organizationId, 'write');
      return customRouterEvalPlanWithWorker(request, caller);
    }),

  /** Load one client-eval case prompt and timeout for a custom router through the Worker. */
  customRouterEvalCase: baseProcedure
    .meta({
      uts: KILO_API_UTS_SCOPES.autoRoutingWrite,
      utsClients: [KILO_CLI_CLIENT_ID, KILO_WEB_CLIENT_ID],
      utsOrganizationBound: true,
    })
    .input(CustomRouterEvalCaseInput)
    .output(ClientEvalCaseResponseSchema)
    .mutation(async ({ ctx, input }) => {
      const { organizationId, ...request } = parseContractInput(CustomRouterEvalCaseInput, input);
      const caller = await resolveCustomRouterCliCaller(ctx, organizationId, 'write');
      return customRouterEvalCaseWithWorker(request, caller);
    }),

  /**
   * Upload one client-eval result for a custom router and return its score through the Worker.
   * Withheld from the MCP catalog: judged grading charges the router owner without an in-app
   * cost confirmation.
   */
  customRouterEvalResult: baseProcedure
    .meta({
      uts: KILO_API_UTS_SCOPES.autoRoutingWrite,
      utsClients: [KILO_CLI_CLIENT_ID, KILO_WEB_CLIENT_ID],
      utsOrganizationBound: true,
      mcpExcluded: true,
    })
    .input(CustomRouterEvalResultInput)
    .output(ClientEvalResultResponseSchema)
    .mutation(async ({ ctx, input }) => {
      const { organizationId, ...request } = parseContractInput(CustomRouterEvalResultInput, input);
      const caller = await resolveCustomRouterCliCaller(ctx, organizationId, 'write');
      return customRouterEvalResultWithWorker(request, caller);
    }),

  getPlatformMeasurements: baseProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.autoRoutingRead, utsOrganizationBound: true })
    .input(GetPlatformMeasurementsInput)
    .output(PlatformMeasurementsResponseSchema)
    .query(async ({ ctx, input }) => {
      await resolveCustomRouterContext(ctx, input.organizationId, 'read');
      return runCustomRouter(() => platformMeasurements(input.router));
    }),
});
