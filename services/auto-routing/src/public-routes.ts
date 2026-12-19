import {
  AUTO_DECISION_TTL_MS,
  ClientEvalCaseRequestSchema,
  ClientEvalPlanRequestSchema,
  ClientEvalResultUploadSchema,
  CUSTOM_ROUTER_EVAL_CASE_PATH,
  CUSTOM_ROUTER_EVAL_PLAN_PATH,
  CUSTOM_ROUTER_EVAL_RESULT_PATH,
  CustomRouterAdminDecideRequestSchema,
  CustomRouterAdminEvalCaseRequestSchema,
  CustomRouterAdminEvalPlanRequestSchema,
  CustomRouterAdminEvalResultRequestSchema,
  CustomRouterDecideRequestSchema,
  customRouterEntryKey,
  InternalClientEvalCaseRequestSchema,
  InternalClientEvalPlanRequestSchema,
  InternalClientEvalResultRequestSchema,
  detectRequiredInputModalities,
  estimateRoutingTokens,
  isVirtualAutoModelId,
  normalizeClassifierInput,
  parseCustomRouterModelId,
  poolAliasTargets,
  signAutoDecision,
  type ClientEvalCaseRequest,
  type ClientEvalPlanRequest,
  type ClientEvalResultUpload,
  type CustomRouterDecideRequest,
  type CustomRouterDecideResponse,
  type CustomRouterDefinition,
  type MirrorPayload,
} from '@kilocode/auto-routing-contracts';
import type { OrganizationRole } from '@kilocode/db';
import { formatError } from '@kilocode/worker-utils';
import { canSpendPaidUsage } from '@kilocode/worker-utils/account-access';
import { readBoundedStream } from '@kilocode/worker-utils/bounded-stream-reader';
import type { Context, Handler } from 'hono';
import type * as z from 'zod';
import { customRouterBenchmarkContext, forwardClientEval } from './benchmark-origin';
import { readAutoRoutingSecret, requestContext } from './secrets';
import {
  authenticateCaller,
  CustomRouterError,
  customRouterErrorResponse,
  DEPENDENCY_RETRY_AFTER_SECONDS,
  loadPayerBalanceUsd,
  loadOrganizationBalanceUsd,
  loadVerifiedCaller,
  type Caller,
} from './caller-auth';
import {
  customRouterDecision,
  customRouterOwner,
  customRouterTarget,
  customRouting,
  publicCustomRouterDecision,
} from './custom-router-decision';
import {
  findConfiguredUnavailableModelIds,
  findServingCustomRouter,
  findCustomRouterById,
  type CustomRouterOwner,
  type ServingCustomRouter,
} from './custom-router-store';
import { runDecision } from './decide';
import type { HonoEnv } from './hono-env';
import { deniedOrganizationModelIds } from './organization-policy';

function publicHandler(handle: (c: Context<HonoEnv>) => Promise<Response>): Handler<HonoEnv> {
  return async c => {
    try {
      return await handle(c);
    } catch (error) {
      if (error instanceof CustomRouterError) return customRouterErrorResponse(error);
      console.error(
        JSON.stringify({
          event: 'auto_routing_public_route_failed',
          path: c.req.path,
          ...formatError(error),
        })
      );
      return customRouterErrorResponse(new CustomRouterError('internal_error', 'Internal error'));
    }
  };
}

// A decide request carries the whole conversation, inline images included. The limit matches
// the largest request an upstream model provider accepts (Anthropic Messages, 32 MB).
const MAX_DECIDE_REQUEST_BODY_BYTES = 32 * 1000 * 1000;
// An eval plan or case request carries a router ID and a case ID, nothing else.
const MAX_EVAL_PLAN_OR_CASE_REQUEST_BODY_BYTES = 16 * 1000;
// A result upload carries one client output, which the contract caps at 1,000,000 characters.
// JSON escaping costs at most six bytes per character, so a larger body cannot parse into
// that schema.
const MAX_EVAL_RESULT_REQUEST_BODY_BYTES = 8 * 1000 * 1000;
// The admin proxy adds a verified-caller envelope; allow for it without changing the public caps.
const MAX_ADMIN_CALLER_ENVELOPE_BYTES = 4 * 1000;

async function readJson(
  c: Context<HonoEnv>,
  maxBytes: number
): Promise<{ byteLength: number; json: unknown }> {
  const body = c.req.raw.body;
  const read = body
    ? await readBoundedStream(body as ReadableStream<Uint8Array>, maxBytes)
    : { ok: true as const, bytes: new Uint8Array() };
  if (!read.ok) throw new CustomRouterError('invalid_request', 'Request body is too large');
  try {
    return {
      byteLength: read.bytes.byteLength,
      json: JSON.parse(new TextDecoder().decode(read.bytes)),
    };
  } catch {
    throw new CustomRouterError('invalid_request', 'Invalid JSON body');
  }
}

function parseBody<T extends z.ZodType>(schema: T, json: unknown): z.infer<T> {
  const parsed = schema.safeParse(json);
  if (!parsed.success) {
    throw new CustomRouterError(
      'invalid_request',
      parsed.error.issues[0]?.message ?? 'Invalid request body'
    );
  }
  return parsed.data;
}

function requirePaidUsageBalance(balanceUsd: number): void {
  if (!canSpendPaidUsage(balanceUsd)) {
    throw new CustomRouterError('insufficient_balance', 'Insufficient balance');
  }
}

// Public routes admit a caller only when the caller's payer balance can fund paid usage.
async function requireCallerPaidUsageBalance(caller: Caller): Promise<void> {
  requirePaidUsageBalance(await loadPayerBalanceUsd(caller));
}

// An eval is paid by the router owner: the caller's own balance for a personal router, or the
// organization balance for an organization router. Either payer admits the request here;
// loadEditableRouter applies the exact owner rule afterwards.
async function requireEvalPayerPaidUsageBalance(caller: Caller): Promise<void> {
  if (canSpendPaidUsage(caller.userBalanceMicrodollars / 1_000_000)) return;
  if (
    caller.organizationId !== null &&
    canSpendPaidUsage(await loadOrganizationBalanceUsd(caller.db, caller.organizationId))
  ) {
    return;
  }
  throw new CustomRouterError('insufficient_balance', 'Insufficient balance');
}

/**
 * The pool a CLI decision must route from, with the stored alias targets from the same snapshot.
 * A pool holding a `~` alias can be repinned by an alias promotion that writes PostgreSQL without
 * touching this isolate's definition cache or Hyperdrive's query cache, so such a pool is re-read
 * on the database clock before any policy or ranking runs; a row that read no longer finds is a
 * revoked pool and stays a `router_not_found`. A failed read is retryable and never falls back to
 * the stale definition.
 */
async function loadServingRouter(
  env: Env,
  owner: CustomRouterOwner,
  slug: string
): Promise<ServingCustomRouter | null> {
  try {
    return await findServingCustomRouter(env, owner, slug);
  } catch (error) {
    console.error(
      JSON.stringify({
        event: 'auto_routing_custom_router_fresh_read_failed',
        ownerType: owner.type,
        slug,
        ...formatError(error),
      })
    );
    throw new CustomRouterError(
      'internal_error',
      'Custom router definition is temporarily unavailable',
      DEPENDENCY_RETRY_AFTER_SECONDS
    );
  }
}

async function decideForCaller(
  c: Context<HonoEnv>,
  caller: Caller,
  request: CustomRouterDecideRequest,
  byteLength: number
): Promise<CustomRouterDecideResponse> {
  const reference = parseCustomRouterModelId(request.model);
  if (!reference) throw new CustomRouterError('invalid_request', 'Not a custom router model ID');
  const owner = customRouterOwner(reference, caller);
  const serving = owner ? await loadServingRouter(c.env, owner, reference.slug) : null;
  if (!serving) throw new CustomRouterError('router_not_found', 'Custom router not found');
  const router = serving.router;
  // The organization model policy filters gateway entries for any router used in that
  // organization's context, including a member's personal router. A gateway entry dispatches the
  // target the entry would actually run, so the policy names every candidate that can run: the
  // pool model, the saved pin, and the alias's stored target from this same snapshot. Those three
  // are the only ids a pool entry can dispatch, and `poolAliasTargets` keeps the map to this
  // router's own alias entries with concrete targets, so it can never widen the pool.
  const aliasTargets = poolAliasTargets(router, serving.aliasTargets);
  const gatewayModelIds = [
    ...new Set(
      router.entries.flatMap(entry => {
        if (entry.kind !== 'gateway') return [];
        const target = aliasTargets.get(entry.model);
        return [
          entry.model,
          ...(target === undefined ? [] : [target]),
          ...(entry.servingPin ? [entry.servingPin.model] : []),
        ];
      })
    ),
  ];
  let policyDeniedModelIds: string[] | null;
  if (caller.organizationId === null) {
    if (gatewayModelIds.length === 0) {
      policyDeniedModelIds = [];
    } else {
      // Personal CLI decisions do not call the gateway (no org policy and no worker-side
      // catalog-mode provider catalog); gateway redemption still resolves catalog-mode bespoke
      // entries and blocks unavailable targets before inference.
      const unavailable = new Set(await findConfiguredUnavailableModelIds(c.env));
      policyDeniedModelIds = gatewayModelIds.filter(id => unavailable.has(id));
    }
  } else {
    policyDeniedModelIds = await deniedOrganizationModelIds(
      c.env,
      {
        userId: caller.userId,
        organizationId: caller.organizationId,
        modelIds: gatewayModelIds,
      },
      requestContext(c)
    );
  }
  // An unreadable policy admits no gateway entry. The listed client entries can still serve;
  // without one the request is retryable, not a permanently unavailable router.
  if (
    policyDeniedModelIds === null &&
    !router.entries.some(
      entry =>
        entry.kind === 'client' &&
        request.clientEntries.some(
          listed => listed.provider === entry.provider && listed.model === entry.model
        )
    )
  ) {
    throw new CustomRouterError(
      'internal_error',
      'Organization model policy is temporarily unavailable',
      DEPENDENCY_RETRY_AFTER_SECONDS
    );
  }
  const deniedModelIds = policyDeniedModelIds ?? gatewayModelIds;

  const body = { model: request.model, messages: request.messages, tools: request.tools };
  const input = normalizeClassifierInput('chat_completions', body);
  if (!input) throw new CustomRouterError('invalid_request', 'Messages cannot be classified');
  const requiredInputModalities = detectRequiredInputModalities(body);
  const promptTokensEstimate = estimateRoutingTokens(body);
  const payload: MirrorPayload = {
    input,
    router: router.baseRouter,
    ...(deniedModelIds.length > 0 ? { routingPolicy: { deniedModelIds } } : {}),
    ...(requiredInputModalities.length > 0 || promptTokensEstimate > 0
      ? {
          constraints: {
            ...(requiredInputModalities.length > 0 ? { requiredInputModalities } : {}),
            ...(promptTokensEstimate > 0 ? { promptTokensEstimate } : {}),
          },
        }
      : {}),
    userId: caller.userId,
    organizationId: caller.organizationId,
    sessionId: request.sessionId,
    machineId: request.machineId ?? null,
    clientRequestId: request.clientRequestId ?? null,
    mode: request.mode ?? null,
    userAgent: c.req.header('user-agent') ?? null,
    bodyBytes: byteLength,
    customRouter: reference,
    clientEntries: request.clientEntries,
  };
  const routing = customRouting(
    router,
    request.clientEntries,
    new Set(deniedModelIds),
    aliasTargets
  );
  const run = await runDecision(
    c,
    payload,
    customRouterTarget(
      c.env,
      promise => c.executionCtx.waitUntil(promise),
      routing,
      undefined,
      requestContext(c)
    )
  );
  const decision = publicCustomRouterDecision(customRouterDecision(routing, run));
  // The verifier re-reads this pool on the primary and compares the signed dispatch with the
  // saved entry. A gateway dispatch signs the entry it names; a retirement fallback is only
  // meaningful with the saved pin it was proven against, so an unproven marker is never signed.
  const entryKey = customRouterEntryKey(decision.entry);
  const savedEntry = router.entries.find(entry => customRouterEntryKey(entry) === entryKey);
  const savedPinModel = savedEntry?.kind === 'gateway' ? savedEntry.servingPin?.model : undefined;
  const entryModel =
    decision.entry.kind === 'gateway' && !isVirtualAutoModelId(decision.entry.model)
      ? decision.entry.model
      : undefined;
  // The alias's stored target from the same snapshot as the pool. The verifier substitutes it for
  // the bare alias, so a move between this signature and redemption cannot redirect the dispatch.
  const fallbackTarget =
    entryModel !== undefined ? serving.aliasTargets.get(entryModel) : undefined;
  // A retirement fallback is redeemable only with the stored target it was proven against. Without
  // one — no stored target, an unreadable alias config, a target equal to the pin (the alias never
  // moved), or a different entry — the request is retried rather than answered with a bare alias
  // the gateway must refuse.
  if (
    decision.servingFallback === true &&
    (entryModel === undefined ||
      savedPinModel === undefined ||
      fallbackTarget === undefined ||
      fallbackTarget === savedPinModel ||
      decision.model !== entryModel)
  ) {
    console.warn(
      JSON.stringify({
        event: 'auto_routing_custom_router_fallback_unprovable',
        customRouterId: router.id,
        entryModel: entryModel ?? null,
        servingPinModel: savedPinModel ?? null,
        storedTarget: fallbackTarget ?? null,
      })
    );
    throw new CustomRouterError(
      'internal_error',
      'Custom router alias target is temporarily unavailable',
      DEPENDENCY_RETRY_AFTER_SECONDS
    );
  }
  const decisionId = await signAutoDecision(
    {
      userId: caller.userId,
      organizationId: caller.organizationId,
      routerModelId: request.model,
      model: decision.model,
      variant: decision.variant,
      expiresAt: Date.now() + AUTO_DECISION_TTL_MS,
      ...(entryModel !== undefined ? { entryModel } : {}),
      ...(decision.servingFallback === true &&
      savedPinModel !== undefined &&
      fallbackTarget !== undefined
        ? {
            servingFallback: true as const,
            servingPinModel: savedPinModel,
            servingFallbackTarget: fallbackTarget,
          }
        : {}),
    },
    await readAutoRoutingSecret(c.env, 'AUTO_ROUTING_DECISION_SECRET', requestContext(c))
  );
  return { decision, decisionId } satisfies CustomRouterDecideResponse;
}

export const publicDecideHandler = publicHandler(async c => {
  const caller = await authenticateCaller(c.env, c.req.raw.headers, 'decide', requestContext(c));
  if (caller instanceof Response) return caller;
  await requireCallerPaidUsageBalance(caller);
  const { byteLength, json } = await readJson(c, MAX_DECIDE_REQUEST_BODY_BYTES);
  const request = parseBody(CustomRouterDecideRequestSchema, json);
  return c.json(await decideForCaller(c, caller, request, byteLength));
});

const ORGANIZATION_ROUTER_EDITOR_ROLES: ReadonlySet<OrganizationRole> = new Set([
  'owner',
  'admin',
  'billing_manager',
]);

// Only router editors run evals: the owning user, or an organization owner, admin, or billing
// manager acting in that organization's context. The router owner pays for grading.
async function loadEditableRouter(
  env: Env,
  caller: Caller,
  routerId: string
): Promise<CustomRouterDefinition> {
  const router = await findCustomRouterById(env, routerId);
  const ownerContext = router?.ownerType === 'org' ? caller.organizationId : caller.userId;
  if (!router || router.ownerId !== ownerContext) {
    throw new CustomRouterError('router_not_found', 'Custom router not found');
  }
  if (
    router.ownerType === 'org' &&
    (caller.organizationRole === null ||
      !ORGANIZATION_ROUTER_EDITOR_ROLES.has(caller.organizationRole))
  ) {
    throw new CustomRouterError('forbidden', 'Only router editors can run evals');
  }
  requirePaidUsageBalance(
    router.ownerType === 'org'
      ? await loadOrganizationBalanceUsd(caller.db, router.ownerId)
      : caller.userBalanceMicrodollars / 1_000_000
  );
  return router;
}

async function executeEvalPlan(
  c: Context<HonoEnv>,
  caller: Caller,
  request: ClientEvalPlanRequest
): Promise<Response> {
  const router = await loadEditableRouter(c.env, caller, request.routerId);
  return forwardClientEval(
    c.env,
    CUSTOM_ROUTER_EVAL_PLAN_PATH,
    parseBody(InternalClientEvalPlanRequestSchema, {
      ...request,
      ...customRouterBenchmarkContext(router),
    }),
    requestContext(c)
  );
}

async function executeEvalCase(
  c: Context<HonoEnv>,
  caller: Caller,
  request: ClientEvalCaseRequest
): Promise<Response> {
  const router = await loadEditableRouter(c.env, caller, request.routerId);
  return forwardClientEval(
    c.env,
    CUSTOM_ROUTER_EVAL_CASE_PATH,
    parseBody(InternalClientEvalCaseRequestSchema, { ...request, baseRouter: router.baseRouter }),
    requestContext(c)
  );
}

async function executeEvalResult(
  c: Context<HonoEnv>,
  caller: Caller,
  upload: ClientEvalResultUpload
): Promise<Response> {
  const router = await loadEditableRouter(c.env, caller, upload.routerId);
  return forwardClientEval(
    c.env,
    CUSTOM_ROUTER_EVAL_RESULT_PATH,
    parseBody(InternalClientEvalResultRequestSchema, {
      ...upload,
      ...customRouterBenchmarkContext(router),
      billing: {
        userId: caller.userId,
        organizationId: router.ownerType === 'org' ? router.ownerId : null,
      },
    }),
    requestContext(c)
  );
}

export const evalPlanHandler = publicHandler(async c => {
  const caller = await authenticateCaller(c.env, c.req.raw.headers, 'evalPlan', requestContext(c));
  if (caller instanceof Response) return caller;
  await requireEvalPayerPaidUsageBalance(caller);
  const request = parseBody(
    ClientEvalPlanRequestSchema,
    (await readJson(c, MAX_EVAL_PLAN_OR_CASE_REQUEST_BODY_BYTES)).json
  );
  return executeEvalPlan(c, caller, request);
});

export const evalCaseHandler = publicHandler(async c => {
  const caller = await authenticateCaller(c.env, c.req.raw.headers, 'evalCase', requestContext(c));
  if (caller instanceof Response) return caller;
  await requireEvalPayerPaidUsageBalance(caller);
  const request = parseBody(
    ClientEvalCaseRequestSchema,
    (await readJson(c, MAX_EVAL_PLAN_OR_CASE_REQUEST_BODY_BYTES)).json
  );
  return executeEvalCase(c, caller, request);
});

export const evalResultHandler = publicHandler(async c => {
  const caller = await authenticateCaller(
    c.env,
    c.req.raw.headers,
    'evalResult',
    requestContext(c)
  );
  if (caller instanceof Response) return caller;
  await requireEvalPayerPaidUsageBalance(caller);
  const upload = parseBody(
    ClientEvalResultUploadSchema,
    (await readJson(c, MAX_EVAL_RESULT_REQUEST_BODY_BYTES)).json
  );
  return executeEvalResult(c, caller, upload);
});

export const adminDecideHandler = publicHandler(async c => {
  const { byteLength, json } = await readJson(
    c,
    MAX_DECIDE_REQUEST_BODY_BYTES + MAX_ADMIN_CALLER_ENVELOPE_BYTES
  );
  const { caller: identity, ...request } = parseBody(CustomRouterAdminDecideRequestSchema, json);
  const caller = await loadVerifiedCaller(c.env, identity);
  await requireCallerPaidUsageBalance(caller);
  return c.json(await decideForCaller(c, caller, request, byteLength));
});

export const adminEvalPlanHandler = publicHandler(async c => {
  const request = parseBody(
    CustomRouterAdminEvalPlanRequestSchema,
    (await readJson(c, MAX_EVAL_PLAN_OR_CASE_REQUEST_BODY_BYTES + MAX_ADMIN_CALLER_ENVELOPE_BYTES))
      .json
  );
  const { caller: identity, ...rest } = request;
  const caller = await loadVerifiedCaller(c.env, identity);
  await requireEvalPayerPaidUsageBalance(caller);
  return executeEvalPlan(c, caller, rest);
});

export const adminEvalCaseHandler = publicHandler(async c => {
  const request = parseBody(
    CustomRouterAdminEvalCaseRequestSchema,
    (await readJson(c, MAX_EVAL_PLAN_OR_CASE_REQUEST_BODY_BYTES + MAX_ADMIN_CALLER_ENVELOPE_BYTES))
      .json
  );
  const { caller: identity, ...rest } = request;
  const caller = await loadVerifiedCaller(c.env, identity);
  await requireEvalPayerPaidUsageBalance(caller);
  return executeEvalCase(c, caller, rest);
});

export const adminEvalResultHandler = publicHandler(async c => {
  const request = parseBody(
    CustomRouterAdminEvalResultRequestSchema,
    (await readJson(c, MAX_EVAL_RESULT_REQUEST_BODY_BYTES + MAX_ADMIN_CALLER_ENVELOPE_BYTES)).json
  );
  const { caller: identity, ...upload } = request;
  const caller = await loadVerifiedCaller(c.env, identity);
  await requireEvalPayerPaidUsageBalance(caller);
  return executeEvalResult(c, caller, upload);
});
