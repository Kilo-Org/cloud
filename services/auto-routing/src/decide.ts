import {
  ClassifierOutputSchema,
  AutoRoutingPreviewRequestSchema,
  CLASSIFIER_NOT_ALLOWED_ERROR,
  benchmarkPairKey,
  isVirtualAutoModelId,
  MirrorPayloadSchema,
  DEFAULT_AUTO_ROUTER,
  poolAliasTargets,
  resolveVariantIdentity,
  taxonomyRouteKey,
  type AutoRoutingDecision,
  type AutoRoutingDecisionResponse,
  type AutoRoutingLabelSource,
  type AutoRoutingMode,
  type AutoRoutingPreviewComparisonContext,
  type BenchmarkPair,
  type CustomRouterDefinition,
  type CustomRouterReference,
  type DecisionTimingPhase,
  type MirrorPayload,
  type NormalizedClassifierInput,
  type RoutingConstraints,
  type RoutingTable,
} from '@kilocode/auto-routing-contracts';
import { formatError } from '@kilocode/worker-utils';
import type { Context, Handler } from 'hono';
import { CustomRouterError, customRouterErrorResponse } from './caller-auth';
import {
  customRouterDecision,
  customRouterOwner,
  customRouterTarget,
  customRouting,
} from './custom-router-decision';
import { findCustomRouter, type CustomRouterOwner } from './custom-router-store';
import { classifierErrorStatus, writeClassifierMetricsDataPoint } from './classifier-analytics';
import type { ClassifierAnalyticsStatus } from './classifier-analytics';
import { getDecisionLogSampleRate, getShadowRoutingTable } from './classifier-config';
import type { ClassifierOutput } from '@kilocode/auto-routing-contracts/classifier';
import {
  computeContentHashes,
  deriveConversationKey,
  hashIdentifierForTelemetry,
} from './conversation-identity';
import type { ContentHashes } from './conversation-identity';
import {
  getHotCachedClassification,
  readConversationState,
  putCachedClassification,
  putConversationState,
  putStickyDecision,
} from './decision-cache';
import type { ConversationState, StickyDecision } from './decision-cache';
import type { DecisionScope } from './decision-cache-scope';
import {
  computeDecision,
  computeShadowDecision,
  isLowConfidence,
  pairOf,
  type DecisionIncumbent,
  type DecisionSelection,
  type ShadowDecision,
} from './decision-engine';
import { classifyUnderPolicy, getClassifierModelUnderPolicy } from './classifier-policy';
import { ClassifierRunError } from './model-classifier';
import type { ClassifierRunResult } from './model-classifier';
import { requestContext } from './secrets';
import { getRoutingTable } from './routing-table';
import { resolveAutoRoutingMode, type AutoRoutingModeSource } from './routing-mode';
import type { HonoEnv } from './hono-env';
import { getModelCapabilities } from './model-capabilities';
import type { ModelCapabilities, ModelCapabilitiesMap } from './model-capabilities';
import {
  buildClassifierUsageWire,
  recordClassifierUsage,
  type ClassifierCallKind,
  type ClassifierUsageIdentity,
  type ClassifierUsageWire,
} from './classifier-usage';
import { withRoutingRecord } from './routing-record';

function stickyToIncumbent(sticky: StickyDecision | null): DecisionIncumbent | null {
  if (!sticky) return null;
  return { model: sticky.model, variant: sticky.variant ?? null };
}

function classificationFromRouteKey(routeKey: string): ClassifierOutput | null {
  const [taskType, subtaskType, extra] = routeKey.split('/');
  if (extra !== undefined) return null;
  const parsed = ClassifierOutputSchema.safeParse({
    taskType,
    subtaskType,
    contextComplexity: 'medium',
    reasoningComplexity: 'medium',
    riskLevel: 'low',
    executionMode: 'answer_only',
    requiresTools: false,
    confidence: 0,
  });
  return parsed.success ? parsed.data : null;
}

// Sticky identity for a decision, including legacy effort-only decisions (whose
// variant resolves from reasoningEffort). During a rolling deploy an old worker
// still running the previous release sees those decisions as variant: null, so
// it misses the sticky_immediate fast path, re-classifies once, and rewrites the
// sticky entry with variant: null; this transient classifier churn self-heals
// once the rollout finishes.
function decisionVariant(decision: AutoRoutingDecision): string | null {
  return resolveVariantIdentity(decision);
}

// Isolate-scoped request counter, used to correlate latency with isolate
// warm-up in logs.
let isolateRequestSeq = 0;

// The gateway aborts /decide at 5 s; leave margin for network RTT.
const DECIDE_CLASSIFIER_BUDGET_MS = 4_200;

function classifierBudgetMs(startedAt: number): number {
  return Math.floor(Math.max(500, DECIDE_CLASSIFIER_BUDGET_MS - (performance.now() - startedAt)));
}

// A cold Durable Object read can take over a second and almost always returns
// nothing, so classification starts without it once this elapses.
const COLD_CACHE_READ_BUDGET_MS = 500;

async function readConversationStateWithinBudget(
  cacheReadSettled: Promise<ConversationState | undefined>,
  executionCtx: Context<HonoEnv>['executionCtx'],
  remainingMs: number
): Promise<ConversationState> {
  const waitMs = Math.floor(remainingMs);
  if (waitMs <= 0) {
    executionCtx.waitUntil(cacheReadSettled);
    return { classification: null, sticky: null };
  }
  const timedOut = Promise.withResolvers<'timeout'>();
  const timer = setTimeout(() => timedOut.resolve('timeout'), waitMs);
  try {
    const result = await Promise.race([cacheReadSettled, timedOut.promise]);
    if (result === 'timeout') {
      executionCtx.waitUntil(cacheReadSettled);
      return { classification: null, sticky: null };
    }
    return result ?? { classification: null, sticky: null };
  } finally {
    clearTimeout(timer);
  }
}

function decisionResponse(
  classification: ClassifierOutput,
  normalized: NormalizedClassifierInput,
  decision: AutoRoutingDecision | null
): AutoRoutingDecisionResponse {
  return {
    cost: 0,
    decision,
    classifierResult: { classification, normalized },
  };
}

function emptyDecisionResponse(): AutoRoutingDecisionResponse {
  return {
    cost: 0,
    decision: null,
    classifierResult: null,
  };
}

function getClassifierFailureMetadata(error: unknown): {
  cost?: number | null;
  inferenceProvider?: string;
  classifierModel?: string;
  failureStage?: string;
  schemaIssueSummary?: string[];
} {
  if (error instanceof ClassifierRunError) {
    return {
      cost: error.cost,
      inferenceProvider: error.inferenceProvider,
      classifierModel: error.classifierModel,
      failureStage: error.failureStage,
      schemaIssueSummary: error.schemaIssueSummary,
    };
  }
  return {};
}

function getClassifierFailureReason(error: unknown): string {
  if (error instanceof ClassifierRunError) {
    return 'classifier_run_error';
  }
  return 'unexpected_error';
}

// Per-request fields shared by every metrics write and log line for the
// decision: the validated payload plus everything derived from it once.
export type DecisionTimings = {
  [K in DecisionTimingPhase]: K extends 'prepMs' | 'totalMs' ? number : number | null;
};

type DecisionContext = {
  payload: MirrorPayload;
  scope: DecisionScope;
  hashes: ContentHashes;
  conversationKey: string;
  // One-way hash of the user id: anonymous ids embed the client IP, so logs
  // get a stable correlator instead of the raw value.
  userIdHash: string;
  reqSeq: number;
  colo: string | null;
  successSampleRate: number;
  timings: DecisionTimings;
};

type ClassifierOutcome =
  | {
      kind: 'model';
      classifier: ClassifierRunResult;
      usageIdentity: ClassifierUsageIdentity;
    }
  | { kind: 'policy_denied'; classifierModel: string }
  | { kind: 'error'; error: unknown };

type ClassificationRun = {
  promise: Promise<ClassifierOutcome>;
  outcome: ClassifierOutcome | null;
};

type DecisionOutcome =
  | { kind: 'cache_hit'; classifierModel: string; classification: ClassifierOutput }
  | ClassifierOutcome;

type PreparedClassification = {
  ctx: DecisionContext;
  sticky: StickyDecision | null;
  speculative: ClassificationRun | null;
  pendingCacheRead: Promise<ConversationState | undefined> | null;
  outcome:
    | DecisionOutcome
    | {
        kind: 'sticky_immediate';
        classifierModel: string;
        decision: AutoRoutingDecision;
        selection: DecisionSelection | null;
      };
};

function classifierOutcomeCost(outcome: ClassifierOutcome): number {
  switch (outcome.kind) {
    case 'model':
      return outcome.classifier.cost ?? 0;
    case 'policy_denied':
      return 0;
    case 'error':
      return getClassifierFailureMetadata(outcome.error).cost ?? 0;
  }
}

type DecisionSummary = {
  status: ClassifierAnalyticsStatus;
  classifierModel: string | null;
  classification?: ClassifierOutput;
  cost: number | null;
  cacheHit: boolean;
  // Outcome-specific log fields (failure diagnostics).
  details: Record<string, unknown>;
};

function summarizeOutcome(outcome: DecisionOutcome): DecisionSummary {
  switch (outcome.kind) {
    case 'cache_hit':
      return {
        status: 'classified',
        classifierModel: outcome.classifierModel,
        classification: outcome.classification,
        cost: 0,
        cacheHit: true,
        details: {},
      };
    case 'model': {
      const { classifier } = outcome;
      return {
        status: 'classified',
        classifierModel: classifier.classifierModel,
        classification: classifier.classification,
        cost: classifier.cost,
        cacheHit: false,
        details: {},
      };
    }
    case 'policy_denied':
      // Working as configured, so it must not count as a classifier error.
      return {
        status: 'policy_denied',
        classifierModel: outcome.classifierModel,
        cost: null,
        cacheHit: false,
        details: {},
      };
    case 'error': {
      const metadata = getClassifierFailureMetadata(outcome.error);
      return {
        status: classifierErrorStatus(outcome.error),
        classifierModel: metadata.classifierModel ?? null,
        cost: metadata.cost ?? null,
        cacheHit: false,
        details: {
          reason: getClassifierFailureReason(outcome.error),
          ...(metadata.failureStage ? { classifierFailureStage: metadata.failureStage } : {}),
          ...(metadata.schemaIssueSummary?.length
            ? { classifierSchemaIssueSummary: metadata.schemaIssueSummary }
            : {}),
          ...formatError(outcome.error),
        },
      };
    }
  }
}

function recordDecision(
  env: Env,
  ctx: DecisionContext,
  durationMs: number,
  outcome: DecisionOutcome,
  autoRoutingMode: string,
  decision: AutoRoutingDecision | null = null,
  incumbent: StickyDecision | null = null,
  classification: 'sync' | 'speculative' | 'cache' | 'background' = outcome.kind === 'cache_hit'
    ? 'cache'
    : 'sync',
  lowConfidence = false,
  speculativeCost?: number,
  shadow: ShadowDecision | null = null
): void {
  const summary = summarizeOutcome(outcome);
  if (speculativeCost !== undefined) summary.cost = speculativeCost;
  summary.details.timings = { ...ctx.timings, totalMs: durationMs };

  writeClassifierMetricsDataPoint(env, {
    source: 'decision',
    status: summary.status,
    classifierModel: summary.classifierModel,
    requestedModel: ctx.payload.input.requestedModel,
    classification: summary.classification,
    classifierCostCredits: summary.cost,
    classifierDurationMs: durationMs,
    cacheHit: summary.cacheHit,
  });

  const incumbentModel = incumbent?.model ?? null;
  const decidedVariant = decision ? resolveVariantIdentity(decision) : null;
  const switched =
    decision !== null &&
    incumbentModel !== null &&
    (decision.model !== incumbentModel ||
      (incumbent?.variant != null && decidedVariant !== incumbent.variant));
  const routeKey = summary.classification ? taxonomyRouteKey(summary.classification) : null;
  // Null when there is no incumbent route to compare against (no incumbent,
  // a pre-routeKey cache entry, or no classification this request).
  const routeChanged =
    routeKey !== null && incumbent?.routeKey != null ? routeKey !== incumbent.routeKey : null;

  // A policy denial repeats on every request of the organization, so it is sampled like a success.
  const isFailure = summary.status !== 'classified' && summary.status !== 'policy_denied';
  const paidSpeculation =
    (classification === 'speculative' || speculativeCost !== undefined) && (summary.cost ?? 0) > 0;
  const alwaysLog = isFailure || switched || paidSpeculation;
  if (!alwaysLog && Math.random() >= ctx.successSampleRate) {
    return;
  }
  const log = isFailure ? console.warn : console.log;
  log(
    JSON.stringify({
      event: 'auto_routing_decision',
      status: summary.status,
      cacheHit: summary.cacheHit,
      classifierModel: summary.classifierModel,
      classifierRegion: ctx.payload.regionalClassifiers?.region ?? null,
      requestedModel: ctx.payload.input.requestedModel,
      apiKind: ctx.payload.input.apiKind,
      sessionId: ctx.payload.sessionId,
      hashExact: ctx.hashes.exact,
      hashLoose: ctx.hashes.loose,
      reqSeq: ctx.reqSeq,
      colo: ctx.colo,
      router: ctx.payload.router ?? DEFAULT_AUTO_ROUTER,
      scope: ctx.scope,
      classifierDurationMs: Math.round(durationMs),
      classifierCostCredits: summary.cost,
      messageCount: ctx.payload.input.messageCount,
      bodyBytes: ctx.payload.bodyBytes,
      taskType: summary.classification?.taskType ?? null,
      subtaskType: summary.classification?.subtaskType ?? null,
      confidence: summary.classification?.confidence ?? null,
      userIdHash: ctx.userIdHash,
      isAnonymousUser: ctx.payload.userId.startsWith('anon:'),
      clientRequestId: ctx.payload.clientRequestId,
      hasMachineId: ctx.payload.machineId !== null,
      mode: ctx.payload.mode,
      autoRoutingMode,
      uaPrefix: ctx.payload.userAgent?.slice(0, 40) ?? null,
      decidedModel: decision?.model ?? null,
      decidedVariant,
      decidedTaskType: decision?.taskType ?? null,
      decidedSubtaskType: decision?.subtaskType ?? null,
      decisionSource: decision?.source ?? null,
      classification,
      ...(lowConfidence && decision ? { lowConfidence: true } : {}),
      sticky: decision?.sticky ?? null,
      incumbentModel,
      switched,
      switchReason: decision?.switchReason ?? null,
      routeChanged,
      contextTokens: ctx.payload.constraints?.promptTokensEstimate ?? null,
      // False when this line bypassed the success sample rate (switch,
      // retry, failure); downstream rate math must only scale sampled rows.
      sampled: !alwaysLog,
      ...summary.details,
      ...shadow,
    })
  );
}

export type RoutingPrerequisites = {
  routingMode: AutoRoutingMode;
  // Where routingMode came from; reported only for Auto Efficient and Frontier.
  routingModeSource?: AutoRoutingModeSource;
  capabilities: ModelCapabilitiesMap;
  routingTable: RoutingTable | null;
  shadowRoutingTable: RoutingTable | null;
  // Custom routers fail closed on candidates without an active capability row.
  customTable: boolean;
};

export type DecisionTarget = {
  scope: DecisionScope;
  // Billed as the classifier usage's requested model.
  requestedModel: string;
  deniedModelIds: ReadonlySet<string>;
  loadRouting: (timings: DecisionTimings) => Promise<RoutingPrerequisites>;
};

export type DecisionRun = {
  response: AutoRoutingDecisionResponse;
  routingTable: RoutingTable | null;
  capabilities: ModelCapabilitiesMap;
  constraints: RoutingConstraints | undefined;
};

type PlatformRoutingPayload = Pick<
  MirrorPayload,
  'router' | 'userId' | 'organizationId' | 'constraints'
>;

async function loadPlatformRouting(
  c: Context<HonoEnv>,
  payload: PlatformRoutingPayload,
  timings?: DecisionTimings
): Promise<RoutingPrerequisites> {
  const router = payload.router ?? DEFAULT_AUTO_ROUTER;
  // Start one routing-table read for the whole request and share it with the
  // capability lookup, so a cold or expired table is fetched, parsed, and
  // validated once rather than once per consumer.
  const routingTablePromise = getRoutingTable(c.env, router, requestContext(c));
  const [configuredMode, [routingTable, shadowRoutingTable], capabilities] = await Promise.all([
    resolveAutoRoutingMode(c.env, payload),
    (async () => {
      const startedAt = performance.now();
      const tables = await Promise.all([
        routingTablePromise,
        router === 'efficient' && timings ? getShadowRoutingTable(c.env) : null,
      ]);
      if (timings) timings.tableMs = performance.now() - startedAt;
      return tables;
    })(),
    payload.constraints === undefined
      ? new Map<string, ModelCapabilities>()
      : (async () => {
          const startedAt = performance.now();
          try {
            return await getModelCapabilities(c.env, {
              router,
              routingTable: routingTablePromise,
              waitUntil: promise => c.executionCtx.waitUntil(promise),
            });
          } catch {
            // Platform auto-routing treats an unavailable capability lookup as no capability data,
            // preserving its existing fail-closed modality fallback.
            return new Map<string, ModelCapabilities>();
          } finally {
            if (timings) timings.capabilitiesMs = performance.now() - startedAt;
          }
        })(),
  ]);
  return {
    routingMode: configuredMode.mode,
    routingModeSource: configuredMode.source,
    capabilities,
    routingTable,
    shadowRoutingTable,
    customTable: false,
  };
}

function platformTarget(c: Context<HonoEnv>, payload: MirrorPayload): DecisionTarget {
  return {
    scope: payload.router ?? DEFAULT_AUTO_ROUTER,
    requestedModel: payload.input.requestedModel,
    deniedModelIds: new Set(payload.routingPolicy?.deniedModelIds ?? []),
    loadRouting: timings => loadPlatformRouting(c, payload, timings),
  };
}

async function classifyAndRecordUsage(
  c: Context<HonoEnv>,
  payload: MirrorPayload,
  identity: ClassifierUsageIdentity,
  usageCreatedAt: string,
  maxTotalMs?: number,
  deferUsage = false
): Promise<ClassifierRunResult | null> {
  try {
    const classifier = await classifyUnderPolicy(
      c.env,
      payload.input,
      identity.classifierModel,
      c.executionCtx,
      payload,
      maxTotalMs
    );
    if (!classifier) return null;
    if (!deferUsage) {
      c.executionCtx.waitUntil(
        recordClassifierUsage(
          c.env,
          payload,
          identity,
          classifier.cost,
          usageCreatedAt,
          classifier.inferenceProvider
        )
      );
    }
    return classifier;
  } catch (error) {
    const { cost, inferenceProvider } = getClassifierFailureMetadata(error);
    c.executionCtx.waitUntil(
      recordClassifierUsage(c.env, payload, identity, cost, usageCreatedAt, inferenceProvider)
    );
    throw error;
  }
}

export async function runDecision(
  c: Context<HonoEnv>,
  payload: MirrorPayload,
  target: DecisionTarget
): Promise<DecisionRun> {
  const generation = Date.now();
  const requestStart = `${generation}:${performance.now()}`;
  const usageCreatedAt = new Date(generation).toISOString();
  const { scope, deniedModelIds } = target;
  const startedAt = performance.now();
  const timings: DecisionTimings = {
    capabilitiesMs: null,
    tableMs: null,
    prepMs: 0,
    cacheReadMs: null,
    classifierMs: null,
    totalMs: 0,
  };
  const hasConstraints = payload.constraints !== undefined;
  const constraints: RoutingConstraints | undefined = payload.constraints;

  const routingPrerequisites = target.loadRouting(timings);
  const classifyAndBill = async (
    ctx: DecisionContext,
    classifierModel: string,
    kind: ClassifierCallKind
  ): Promise<{
    classifier: ClassifierRunResult;
    usageIdentity: ClassifierUsageIdentity;
  } | null> => {
    const identity = {
      scope,
      conversationKey: ctx.conversationKey,
      classifierModel,
      contentHash: ctx.hashes.exact,
      kind,
      requestStart,
      requestedModel: target.requestedModel,
    };
    const classifier = await classifyAndRecordUsage(
      c,
      payload,
      identity,
      usageCreatedAt,
      kind === 'background' ? undefined : classifierBudgetMs(startedAt),
      true
    );
    return classifier ? { classifier, usageIdentity: identity } : null;
  };
  const deferredUsageRecorded = new WeakSet<ClassifierOutcome>();
  const recordDeferredUsage = (classifierOutcome: ClassifierOutcome): Promise<void> | null => {
    if (classifierOutcome.kind !== 'model' || deferredUsageRecorded.has(classifierOutcome)) {
      return null;
    }
    deferredUsageRecorded.add(classifierOutcome);
    return recordClassifierUsage(
      c.env,
      payload,
      classifierOutcome.usageIdentity,
      classifierOutcome.classifier.cost,
      usageCreatedAt,
      classifierOutcome.classifier.inferenceProvider
    );
  };
  // Records usage for a classifier call whose owning decision path was abandoned before its
  // post-dispatch handler could run. In-flight speculative calls are recorded when they settle.
  const recordAbandonedUsage = (
    outcome: PreparedClassification['outcome'] | null,
    speculative: ClassificationRun | null
  ): Promise<void> => {
    const pending: Promise<unknown>[] = [];
    if (outcome?.kind === 'model') {
      const deferred = recordDeferredUsage(outcome);
      if (deferred) pending.push(deferred);
    }
    if (speculative) {
      pending.push(
        speculative.promise.then(
          result => recordDeferredUsage(result) ?? undefined,
          () => undefined
        )
      );
    }
    return Promise.all(pending).then(() => undefined);
  };

  let speculativeForDecision: ClassificationRun | null = null;
  const preparedClassification = (async (): Promise<PreparedClassification> => {
    const prepStartedAt = performance.now();
    const [hashes, userIdHash, classifierModel, successSampleRate] = await Promise.all([
      computeContentHashes(payload.input),
      hashIdentifierForTelemetry(payload.userId),
      getClassifierModelUnderPolicy(c.env, payload, requestContext(c)),
      getDecisionLogSampleRate(c.env),
    ]);
    timings.prepMs = performance.now() - prepStartedAt;
    const ctx: DecisionContext = {
      payload,
      scope,
      hashes,
      conversationKey: deriveConversationKey(payload, hashes),
      userIdHash,
      reqSeq: isolateRequestSeq++,
      colo: (c.req.raw.cf?.colo as string | undefined) ?? null,
      successSampleRate,
      timings,
    };
    const runClassifier = async (kind: ClassifierCallKind): Promise<ClassifierOutcome> => {
      const classifierStartedAt = performance.now();
      try {
        const classified = await classifyAndBill(ctx, classifierModel, kind);
        return classified
          ? {
              kind: 'model',
              classifier: classified.classifier,
              usageIdentity: classified.usageIdentity,
            }
          : { kind: 'policy_denied', classifierModel };
      } catch (error) {
        return { kind: 'error', error };
      } finally {
        timings.classifierMs = performance.now() - classifierStartedAt;
      }
    };
    const speculative: ClassificationRun | null =
      (payload.input.messageCount === null || payload.input.messageCount <= 2) &&
      !getHotCachedClassification(hashes.exact, classifierModel, scope)
        ? { promise: runClassifier('speculative'), outcome: null }
        : null;
    speculativeForDecision = speculative;
    if (speculative) {
      speculative.promise = speculative.promise.then(outcome => {
        speculative.outcome = outcome;
        return outcome;
      });
      c.executionCtx.waitUntil(speculative.promise);
    }
    const cacheReadStartedAt = performance.now();
    let cacheReadDone = false;
    const cacheReadSettled = readConversationState(
      c.env,
      ctx.conversationKey,
      hashes.exact,
      classifierModel,
      scope
    ).then(
      state => {
        cacheReadDone = true;
        timings.cacheReadMs = performance.now() - cacheReadStartedAt;
        return state;
      },
      () => {
        cacheReadDone = true;
        return undefined;
      }
    );
    const canRaceColdCacheRead =
      payload.sessionId == null &&
      payload.machineId == null &&
      payload.input.apiKind !== 'responses' &&
      payload.input.latestUserPromptPrefix === null &&
      (payload.input.messageCount === 1 ||
        (payload.input.messageCount === 2 &&
          payload.input.apiKind === 'chat_completions' &&
          payload.input.systemPromptPrefix !== null));
    if (speculative && canRaceColdCacheRead) {
      // A cold DO read costs more than the classifier on new sessions and
      // almost always returns nothing. Restricting the shortcut to untracked
      // content-keyed single-turn requests and racing against both the
      // classifier and routing prerequisites keeps cache_hit / sticky_immediate
      // whenever the DO settles before routing is ready. A speculative error
      // still waits below, so a cached result or sticky incumbent can rescue it.
      const readyToDecide = Promise.all([speculative.promise, routingPrerequisites]).then(
        ([outcome]) => ({ kind: 'speculative' as const, outcome })
      );
      const first = await Promise.race([
        cacheReadSettled.then(state => ({ kind: 'cache' as const, state })),
        readyToDecide,
      ]);
      if (first.kind === 'speculative' && first.outcome.kind === 'model') {
        c.executionCtx.waitUntil(cacheReadSettled);
        return {
          ctx,
          sticky: null,
          speculative,
          pendingCacheRead: cacheReadSettled,
          outcome: first.outcome,
        };
      }
    }
    const cacheState = cacheReadDone
      ? await cacheReadSettled
      : await readConversationStateWithinBudget(
          cacheReadSettled,
          c.executionCtx,
          COLD_CACHE_READ_BUDGET_MS - (performance.now() - cacheReadStartedAt)
        );
    const { classification: cached, sticky } = cacheState ?? {
      classification: null,
      sticky: null,
    };
    timings.cacheReadMs ??= performance.now() - cacheReadStartedAt;
    if (cached) {
      return {
        ctx,
        sticky,
        speculative,
        pendingCacheRead: null,
        outcome: { kind: 'cache_hit', classifierModel, classification: cached },
      };
    }
    if (sticky?.routeKey != null) {
      const classification = classificationFromRouteKey(sticky.routeKey);
      if (classification) {
        const routing = await routingPrerequisites;
        let selection: DecisionSelection | null = null;
        const decision = computeDecision(
          classification,
          routing.routingTable,
          stickyToIncumbent(sticky),
          deniedModelIds,
          routing.routingMode,
          {
            preserveIncumbentVariant: true,
            constraints,
            contextTokens: payload.constraints?.promptTokensEstimate,
            capabilityMap: hasConstraints || routing.customTable ? routing.capabilities : undefined,
            failClosedOnInactive: routing.customTable,
            onSelection: run => {
              selection = run;
            },
          }
        );
        if (
          decision?.model === sticky.model &&
          (sticky.variant === null || decisionVariant(decision) === sticky.variant)
        ) {
          return {
            ctx,
            sticky,
            speculative,
            pendingCacheRead: null,
            outcome: { kind: 'sticky_immediate', classifierModel, decision, selection },
          };
        }
      }
    }

    const outcome = await (speculative?.promise ?? runClassifier('sync'));
    return { ctx, sticky, speculative, pendingCacheRead: null, outcome };
  })();
  // Keep an in-flight paid call alive if the caller disconnects before its response.
  c.executionCtx.waitUntil(
    preparedClassification.then(
      () => undefined,
      () => undefined
    )
  );

  const [routing, prepared] = await Promise.all([
    routingPrerequisites,
    preparedClassification,
  ]).catch(error => {
    // Routing or preparation failed after a paid classifier call started. Record any deferred
    // usage the abandoned decision can no longer persist through its normal handlers.
    c.executionCtx.waitUntil(
      preparedClassification.then(
        resolved => recordAbandonedUsage(resolved.outcome, resolved.speculative),
        () => recordAbandonedUsage(null, speculativeForDecision)
      )
    );
    throw error;
  });
  const {
    routingMode,
    routingModeSource,
    capabilities,
    routingTable,
    shadowRoutingTable,
    customTable,
  } = routing;
  const { ctx, sticky, speculative, pendingCacheRead, outcome } = prepared;
  const incumbent = stickyToIncumbent(sticky);
  // Only Auto Efficient and Frontier decisions carry the routing record.
  const reported = (
    decision: AutoRoutingDecision | null,
    labelSource: AutoRoutingLabelSource,
    selection: DecisionSelection | null
  ) =>
    customTable || routingModeSource === undefined
      ? decision
      : withRoutingRecord(
          decision,
          labelSource,
          incumbent,
          { mode: routingMode, source: routingModeSource },
          selection
        );
  let selection: DecisionSelection | null = null;
  const captureSelection = (run: DecisionSelection) => {
    selection = run;
  };
  const decisionOptions = {
    constraints: payload.constraints,
    contextTokens: payload.constraints?.promptTokensEstimate,
    capabilityMap: hasConstraints || customTable ? capabilities : undefined,
    failClosedOnInactive: customTable,
  };
  if (outcome.kind === 'sticky_immediate') {
    const responseDecision = reported(outcome.decision, 'sticky', outcome.selection);
    const responseDurationMs = performance.now() - startedAt;
    const backgroundCtx = { ...ctx, timings: { ...timings, totalMs: responseDurationMs } };
    c.executionCtx.waitUntil(
      (async () => {
        const classifierStartedAt = performance.now();
        let classified: {
          classifier: ClassifierRunResult;
          usageIdentity: ClassifierUsageIdentity;
        } | null = null;
        let usageHandled = false;
        try {
          const speculativeOutcome = speculative ? await speculative.promise : null;
          if (speculativeOutcome?.kind === 'error') throw speculativeOutcome.error;
          classified = speculativeOutcome
            ? speculativeOutcome.kind === 'model'
              ? {
                  classifier: speculativeOutcome.classifier,
                  usageIdentity: speculativeOutcome.usageIdentity,
                }
              : null
            : await classifyAndBill(ctx, outcome.classifierModel, 'background');
          if (!classified) {
            backgroundCtx.timings.classifierMs = timings.classifierMs;
            recordDecision(
              c.env,
              backgroundCtx,
              responseDurationMs,
              { kind: 'policy_denied', classifierModel: outcome.classifierModel },
              routingMode,
              outcome.decision,
              sticky,
              'background',
              false,
              0
            );
            return;
          }
          const { classifier } = classified;
          backgroundCtx.timings.classifierMs = speculative
            ? timings.classifierMs
            : performance.now() - classifierStartedAt;
          const decision = computeDecision(
            classifier.classification,
            routingTable,
            incumbent,
            deniedModelIds,
            routingMode,
            { ...decisionOptions, confidence: classifier.classification.confidence }
          );
          let usage: ClassifierUsageWire | undefined;
          try {
            usage =
              (await buildClassifierUsageWire(
                payload,
                classified.usageIdentity,
                classifier.cost,
                usageCreatedAt,
                classifier.inferenceProvider
              )) ?? undefined;
          } catch {
            // Keep the cache write independent of usage construction; retry usage separately.
            const deferred = recordDeferredUsage({
              kind: 'model',
              classifier,
              usageIdentity: classified.usageIdentity,
            });
            if (deferred) c.executionCtx.waitUntil(deferred);
            usageHandled = true;
          }
          const stickyDecision = decision
            ? {
                model: decision.model,
                variant: decisionVariant(decision),
                routeKey: taxonomyRouteKey(classifier.classification),
              }
            : null;
          usageHandled = true;
          await putConversationState(
            c.env,
            ctx.conversationKey,
            ctx.hashes.exact,
            classifier.classifierModel,
            classifier.classification,
            stickyDecision,
            generation,
            scope,
            usage
          );
          recordDecision(
            c.env,
            backgroundCtx,
            responseDurationMs,
            { kind: 'model', classifier, usageIdentity: classified.usageIdentity },
            routingMode,
            decision,
            sticky,
            'background',
            isLowConfidence(routingTable, classifier.classification.confidence),
            speculative ? (classifier.cost ?? 0) : undefined,
            shadowRoutingTable === null
              ? null
              : computeShadowDecision(
                  decision,
                  classifier.classification,
                  shadowRoutingTable,
                  incumbent,
                  deniedModelIds,
                  routingMode,
                  { ...decisionOptions, confidence: classifier.classification.confidence }
                )
          );
        } catch (error) {
          if (!usageHandled && classified) {
            const deferred = recordDeferredUsage({
              kind: 'model',
              classifier: classified.classifier,
              usageIdentity: classified.usageIdentity,
            });
            if (deferred) c.executionCtx.waitUntil(deferred);
          }
          if (speculative) {
            backgroundCtx.timings.classifierMs = timings.classifierMs;
            recordDecision(
              c.env,
              backgroundCtx,
              responseDurationMs,
              { kind: 'error', error },
              routingMode,
              outcome.decision,
              sticky,
              'background',
              false,
              getClassifierFailureMetadata(error).cost ?? 0
            );
          }
          console.warn(
            JSON.stringify({
              event: 'auto_routing_background_classify_failed',
              hashExact: ctx.hashes.exact,
              classifierModel: outcome.classifierModel,
              ...formatError(error),
            })
          );
        }
      })()
    );
    return {
      response: { cost: 0, decision: responseDecision, classifierResult: null },
      routingTable,
      capabilities,
      constraints,
    };
  }
  if (outcome.kind === 'cache_hit') {
    const cached = outcome.classification;
    let decision: AutoRoutingDecision | null;
    let shadow: ShadowDecision | null;
    try {
      decision = computeDecision(cached, routingTable, incumbent, deniedModelIds, routingMode, {
        ...decisionOptions,
        confidence: cached.confidence,
        onSelection: captureSelection,
      });
      if (decision) {
        // Always send the sticky write: the DO advances its stored generation even when the
        // value is unchanged, fencing out older requests that settle later.
        c.executionCtx.waitUntil(
          putStickyDecision(
            c.env,
            ctx.conversationKey,
            decision.model,
            decisionVariant(decision),
            taxonomyRouteKey(cached),
            generation,
            scope
          )
        );
      }
      shadow =
        shadowRoutingTable === null
          ? null
          : computeShadowDecision(
              decision,
              cached,
              shadowRoutingTable,
              incumbent,
              deniedModelIds,
              routingMode,
              { ...decisionOptions, confidence: cached.confidence }
            );
    } catch (error) {
      if (speculative) c.executionCtx.waitUntil(recordAbandonedUsage(null, speculative));
      throw error;
    }
    const responseDurationMs = performance.now() - startedAt;
    if (speculative && !speculative.outcome) {
      c.executionCtx.waitUntil(
        speculative.promise.then(async result => {
          const deferredUsage = recordDeferredUsage(result);
          recordDecision(
            c.env,
            ctx,
            responseDurationMs,
            outcome,
            routingMode,
            decision,
            sticky,
            'cache',
            isLowConfidence(routingTable, cached.confidence),
            classifierOutcomeCost(result),
            shadow
          );
          await deferredUsage;
        })
      );
    } else {
      if (speculative?.outcome) {
        const deferredUsage = recordDeferredUsage(speculative.outcome);
        if (deferredUsage) c.executionCtx.waitUntil(deferredUsage);
      }
      recordDecision(
        c.env,
        ctx,
        responseDurationMs,
        outcome,
        routingMode,
        decision,
        sticky,
        'cache',
        isLowConfidence(routingTable, cached.confidence),
        speculative?.outcome ? classifierOutcomeCost(speculative.outcome) : undefined,
        shadow
      );
    }
    return {
      response: decisionResponse(cached, payload.input, reported(decision, 'cached', selection)),
      routingTable,
      capabilities,
      constraints,
    };
  }

  if (outcome.kind === 'policy_denied') {
    recordDecision(
      c.env,
      ctx,
      performance.now() - startedAt,
      outcome,
      routingMode,
      null,
      sticky,
      speculative ? 'speculative' : 'sync'
    );
    return { response: emptyDecisionResponse(), routingTable, capabilities, constraints };
  }
  let usageHandled = false;
  try {
    if (outcome.kind === 'error') throw outcome.error;
    const classifier = outcome.classifier;
    const usageIdentity = outcome.usageIdentity;
    const decision = computeDecision(
      classifier.classification,
      routingTable,
      incumbent,
      deniedModelIds,
      routingMode,
      {
        ...decisionOptions,
        confidence: classifier.classification.confidence,
        onSelection: captureSelection,
      }
    );
    if (pendingCacheRead !== null) {
      const deferredUsage = recordDeferredUsage(outcome);
      usageHandled = true;
      if (deferredUsage) c.executionCtx.waitUntil(deferredUsage);
      c.executionCtx.waitUntil(
        putCachedClassification(
          c.env,
          ctx.conversationKey,
          ctx.hashes.exact,
          classifier.classifierModel,
          classifier.classification,
          scope
        )
      );
      if (decision) {
        const model = decision.model;
        const variant = decisionVariant(decision);
        const routeKey = taxonomyRouteKey(classifier.classification);
        c.executionCtx.waitUntil(
          pendingCacheRead.then(lateState => {
            if (lateState?.sticky != null) return;
            return putStickyDecision(
              c.env,
              ctx.conversationKey,
              model,
              variant,
              routeKey,
              generation,
              scope
            );
          })
        );
      }
    } else {
      const stickyDecision = decision
        ? {
            model: decision.model,
            variant: decisionVariant(decision),
            routeKey: taxonomyRouteKey(classifier.classification),
          }
        : null;
      usageHandled = true;
      c.executionCtx.waitUntil(
        (async () => {
          let usage: ClassifierUsageWire | undefined;
          try {
            usage =
              (await buildClassifierUsageWire(
                payload,
                usageIdentity,
                classifier.cost,
                usageCreatedAt,
                classifier.inferenceProvider
              )) ?? undefined;
          } catch {
            // Keep the cache write independent of usage construction; retry usage separately.
            const deferred = recordDeferredUsage({ kind: 'model', classifier, usageIdentity });
            if (deferred) c.executionCtx.waitUntil(deferred);
          }
          await putConversationState(
            c.env,
            ctx.conversationKey,
            ctx.hashes.exact,
            classifier.classifierModel,
            classifier.classification,
            stickyDecision,
            generation,
            scope,
            usage
          );
        })()
      );
    }
    recordDecision(
      c.env,
      ctx,
      performance.now() - startedAt,
      { kind: 'model', classifier, usageIdentity },
      routingMode,
      decision,
      sticky,
      speculative ? 'speculative' : 'sync',
      isLowConfidence(routingTable, classifier.classification.confidence),
      undefined,
      shadowRoutingTable === null
        ? null
        : computeShadowDecision(
            decision,
            classifier.classification,
            shadowRoutingTable,
            incumbent,
            deniedModelIds,
            routingMode,
            { ...decisionOptions, confidence: classifier.classification.confidence }
          )
    );
    return {
      response: decisionResponse(
        classifier.classification,
        payload.input,
        reported(decision, 'fresh', selection)
      ),
      routingTable,
      capabilities,
      constraints,
    };
  } catch (error) {
    if (outcome.kind === 'model' && !usageHandled) {
      const deferredUsage = recordDeferredUsage(outcome);
      if (deferredUsage) c.executionCtx.waitUntil(deferredUsage);
    }
    recordDecision(
      c.env,
      ctx,
      performance.now() - startedAt,
      { kind: 'error', error },
      routingMode,
      null,
      sticky,
      speculative ? 'speculative' : 'sync'
    );
    return { response: emptyDecisionResponse(), routingTable, capabilities, constraints };
  }
}

/**
 * A pool definition an authenticated caller supplied is usable only when it is the exact saved
 * pool this request names: same owner, same slug, and the same base router when the caller states
 * one. Anything else is refused as `router_not_found`, so a forged or stale definition can never
 * choose what the request routes to.
 */
function providedCustomRouterDefinition(
  payload: MirrorPayload,
  owner: CustomRouterOwner,
  reference: CustomRouterReference
): CustomRouterDefinition {
  const router = payload.customRouterDefinition;
  if (
    !router ||
    router.ownerType !== owner.type ||
    router.ownerId !== owner.id ||
    router.slug !== reference.slug ||
    (payload.router !== undefined && router.baseRouter !== payload.router)
  ) {
    throw new CustomRouterError('router_not_found', 'Custom router not found');
  }
  return router;
}

async function decideCustomRouter(
  c: Context<HonoEnv>,
  payload: MirrorPayload,
  reference: CustomRouterReference
): Promise<Response> {
  try {
    const owner = customRouterOwner(reference, payload);
    if (!owner) throw new CustomRouterError('router_not_found', 'Custom router not found');
    const router = payload.customRouterDefinition
      ? providedCustomRouterDefinition(payload, owner, reference)
      : await findCustomRouter(c.env, owner, reference.slug);
    if (!router) throw new CustomRouterError('router_not_found', 'Custom router not found');
    const routing = customRouting(
      router,
      payload.clientEntries ?? [],
      new Set(payload.routingPolicy?.deniedModelIds ?? []),
      // Narrowed to this definition's own alias entries, so the caller's map can never name a
      // model the pool would not dispatch. A gateway that sends nothing keeps today's decision.
      poolAliasTargets(router, new Map(Object.entries(payload.customRouterAliasTargets ?? {})))
    );
    const run = await runDecision(
      c,
      payload,
      customRouterTarget(
        c.env,
        promise => c.executionCtx.waitUntil(promise),
        routing,
        payload.input.requestedModel,
        requestContext(c)
      )
    );
    return c.json({ ...run.response, decision: customRouterDecision(routing, run) });
  } catch (error) {
    if (error instanceof CustomRouterError) return customRouterErrorResponse(error);
    throw error;
  }
}

export const decideHandler: Handler<HonoEnv> = async c => {
  let rawBody: unknown;
  try {
    rawBody = await c.req.json();
  } catch {
    writeClassifierMetricsDataPoint(c.env, { source: 'decision', status: 'invalid_json' });
    return c.json({ error: 'Invalid JSON body' }, 400);
  }

  const parsed = MirrorPayloadSchema.safeParse(rawBody);
  if (!parsed.success) {
    writeClassifierMetricsDataPoint(c.env, { source: 'decision', status: 'invalid_envelope' });
    return c.json({ error: 'Invalid classifier payload' }, 400);
  }
  const payload = parsed.data;
  if (payload.customRouter) return decideCustomRouter(c, payload, payload.customRouter);
  const { response } = await runDecision(c, payload, platformTarget(c, payload));
  return c.json(response);
};

function previewEligibleCandidates({ candidates, freshPick }: DecisionSelection): BenchmarkPair[] {
  const pairs = candidates.map(({ model, variant }) => ({ model, variant }));
  if (pairs.some(pair => pair.model === freshPick.model && pair.variant === freshPick.variant)) {
    return pairs;
  }
  // Modes such as best_accuracy can pick outside the engine's bounded reporting prefix.
  return [...pairs.slice(0, -1), freshPick];
}

type PreviewMeasurement = AutoRoutingPreviewComparisonContext['eligibleCandidates'][number];

/** Look up pairs on the draft route; a pair measured more than once has no single measurement. */
function previewMeasurements(
  table: RoutingTable,
  classification: ClassifierOutput
): (pair: BenchmarkPair) => PreviewMeasurement {
  type Numbers = Pick<PreviewMeasurement, 'accuracy' | 'avgCostUsd' | 'benchmarkRuns'>;
  const measured = new Map<string, Numbers | null>();
  for (const candidate of table.routes[taxonomyRouteKey(classification)] ?? []) {
    const key = benchmarkPairKey(pairOf(candidate));
    measured.set(
      key,
      measured.has(key)
        ? null
        : {
            accuracy: candidate.accuracy,
            avgCostUsd: candidate.avgCostUsd,
            benchmarkRuns: candidate.cases ?? null,
          }
    );
  }
  return ({ model, variant }) => ({
    model,
    variant,
    ...(measured.get(benchmarkPairKey({ model, variant })) ?? {
      accuracy: null,
      avgCostUsd: null,
      benchmarkRuns: null,
    }),
  });
}

export const draftPreviewHandler: Handler<HonoEnv> = async c => {
  c.header('Cache-Control', 'no-store');
  let rawBody: unknown;
  try {
    rawBody = await c.req.json();
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    return c.json({ error: 'Invalid JSON body' }, 400);
  }

  const parsed = AutoRoutingPreviewRequestSchema.safeParse(rawBody);
  if (!parsed.success) return c.json({ error: 'Invalid preview payload' }, 400);

  const startedAt = performance.now();
  const payload = {
    ...parsed.data,
    sessionId: null,
    machineId: null,
    clientRequestId: null,
    mode: null,
    userAgent: null,
    bodyBytes: 0,
  };
  const routing = await loadPlatformRouting(c, payload);
  if (!routing.routingTable) return c.json({ error: 'Routing preview unavailable' }, 503);

  try {
    const classifierModel = await getClassifierModelUnderPolicy(c.env, payload, requestContext(c));
    // Keep the accounting retry queue separate from every live conversation's state.
    const now = Date.now();
    const requestId = crypto.randomUUID();
    const classificationWork = classifyAndRecordUsage(
      c,
      payload,
      {
        scope: payload.router,
        conversationKey: `preview:${payload.userId}`,
        classifierModel,
        contentHash: requestId,
        requestStart: `${now}:${requestId}`,
        kind: 'preview',
        requestedModel: payload.input.requestedModel,
        bouncerSpendWatch: payload.bouncerSpendWatch,
      },
      new Date(now).toISOString(),
      classifierBudgetMs(startedAt)
    );
    c.executionCtx.waitUntil(
      classificationWork.then(
        () => undefined,
        () => undefined
      )
    );
    const classifier = await classificationWork;
    if (!classifier) return c.json({ error: CLASSIFIER_NOT_ALLOWED_ERROR }, 403);
    const { classification } = classifier;
    const { taskType, subtaskType, confidence, ...classifierAttributes } = classification;
    let eligibleCandidates: BenchmarkPair[] = [];
    let predictedVariant: string | null = null;
    const deniedModelIds = new Set(payload.routingPolicy?.deniedModelIds);
    const decision = computeDecision(
      classification,
      routing.routingTable,
      null,
      deniedModelIds,
      routing.routingMode,
      {
        confidence,
        constraints: payload.constraints,
        capabilityMap: routing.capabilities,
        onSelection: selection => {
          eligibleCandidates = previewEligibleCandidates(selection);
          predictedVariant = selection.freshPick.variant;
        },
      }
    );
    const measure = previewMeasurements(routing.routingTable, classification);
    const current =
      payload.currentModel &&
      !deniedModelIds.has(payload.currentModel.model) &&
      !isVirtualAutoModelId(payload.currentModel.model)
        ? measure(payload.currentModel)
        : null;
    const comparisonContext: AutoRoutingPreviewComparisonContext = {
      tableVersion: routing.routingTable.version,
      tableGeneratedAt: routing.routingTable.generatedAt,
      minAccuracy: routing.routingTable.minAccuracy,
      eligibleCandidates: eligibleCandidates.map(measure),
      currentModel: current?.accuracy != null ? current : null,
    };
    return c.json({
      model: decision?.model ?? null,
      predictedVariant,
      taskType,
      subtaskType,
      classifierAttributes,
      comparisonContext,
    });
  } catch (error) {
    console.warn('auto_routing_preview_failed', { reason: classifierErrorStatus(error) });
    return c.json({ error: 'Routing preview unavailable' }, 503);
  }
};
