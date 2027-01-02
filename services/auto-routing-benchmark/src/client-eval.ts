import {
  CUSTOM_ROUTER_ERROR_HTTP_STATUS,
  InternalClientEvalCaseRequestSchema,
  InternalClientEvalPlanRequestSchema,
  InternalClientEvalResultRequestSchema,
  customRouterEntryKey,
  taxonomyRouteKey,
  toCustomRouterEntryRef,
  type AutoRouter,
  type ClientEvalCaseResponse,
  type ClientEvalPair,
  type ClientEvalPlanItem,
  type ClientEvalPlanResponse,
  type ClientEvalResultResponse,
  type CustomRouterErrorCode,
  type CustomRouterErrorResponse,
  type InternalClientEvalCaseRequest,
  type InternalClientEvalPlanRequest,
  type InternalClientEvalResultRequest,
  type PolicySettingSource,
} from '@kilocode/auto-routing-contracts';
import {
  UsageRecordRequestSchema,
  toUsageRecordWireBody,
  type UsageRecordRequest,
} from '@kilocode/usage-contracts';
import type { LlmUsageWriteOutcome } from '@kilocode/worker-utils/usage-writer-client';
import type { Hono } from 'hono';
import type * as z from 'zod';
import { DECIDER_CLI_TIMEOUT_MS, deciderCliPrompt } from './cli-runner';
import {
  acknowledgeGraderUsageAndReleaseGrading,
  claimClientCaseGrading,
  clearPendingGraderUsage,
  clientCaseKey,
  clientCaseRan,
  clientPairKey,
  createClientProfile,
  deleteClientCaseUpload,
  deleteClientCaseUploadAndReleaseGradingLease,
  findClientProfileAndCase,
  getClientCase,
  groupClientProfilesByPair,
  isCurrentClientProfile,
  listClientCaseKeys,
  listOwnerClientProfilesWithRollups,
  releaseClientCaseGrading,
  releaseClientCaseGradingLease,
  saveClientCaseResult,
  type ClientProfileRow,
  type StoredClientCase,
} from './client-profiles';
import { getBenchmarkConfigPolicy } from './config';
import {
  newestReadyMeasurement,
  resolveCustomRouterEntries,
  type CatalogSource,
} from './custom-routers';
import { DECIDER_JUDGE_MAX_OUTPUT_LENGTH, createDeciderJudge } from './decider-judge';
import { formatError } from './error-log';
import { buildGraderUsage, writeGraderUsage } from './grader-usage';
import { gradeDeciderOutput, type DeciderJudge } from './grading';
import type { HonoEnv } from './hono-env';
import { createSystemOneClient } from './openrouter';
import { requestContext } from './secrets';
import type { SecretsExecutionContext } from '@kilocode/secrets-client';
import { currentProfileContextFromConfig } from './profiles';
import { GOVERNED_ROUTE_TABLE } from './auth';
import { CLIENT_EVAL_REVISION, clientEvalCasesForRouter } from './measurement-revision';

export class ClientEvalError extends Error {
  constructor(
    readonly code: CustomRouterErrorCode,
    message: string,
    readonly retryAt?: string
  ) {
    super(message);
    this.name = 'ClientEvalError';
  }
}

export type ClientEvalDeps = {
  source: CatalogSource;
  createJudge: () => Promise<DeciderJudge>;
  writeUsage: (usage: UsageRecordRequest) => Promise<LlmUsageWriteOutcome>;
  now?: () => Date;
};

function findCase(router: AutoRouter, caseId: string) {
  const benchCase = clientEvalCasesForRouter(router, CLIENT_EVAL_REVISION).find(
    c => c.id === caseId
  );
  if (!benchCase) {
    throw new ClientEvalError('invalid_request', `Unknown ${router} case: ${caseId}`);
  }
  return benchCase;
}

/** Every (entry, variant, case, rep) the owner's CLI has not uploaded under the current engine. */
export async function planClientEval(
  db: D1Database,
  config: PolicySettingSource,
  request: InternalClientEvalPlanRequest,
  source: CatalogSource
): Promise<ClientEvalPlanResponse> {
  const current = currentProfileContextFromConfig(config);
  const clientEval = new Set(request.clientEvalEntryKeys);
  const { resolved } = await resolveCustomRouterEntries(
    request.entries.filter(entry => clientEval.has(customRouterEntryKey(entry))),
    request.clientEvalEntryKeys,
    source,
    { db, router: request.baseRouter }
  );
  const profiles = groupClientProfilesByPair(
    await listOwnerClientProfilesWithRollups(db, request, request.baseRouter)
  );
  const pairs = resolved.flatMap(item =>
    item.measuredBy === 'client'
      ? item.variants
          .filter(variant => !item.linkedVariants?.has(variant))
          .map(variant => {
            const entry = toCustomRouterEntryRef(item.entry);
            return { entry, variant, rows: profiles.get(clientPairKey(entry, variant)) ?? [] };
          })
      : []
  );
  const currentProfileIds = new Map(
    pairs.flatMap(pair => {
      const row = pair.rows.find(r => isCurrentClientProfile(r, current));
      return row ? [[clientPairKey(pair.entry, pair.variant), row.id] as const] : [];
    })
  );
  const uploaded = await listClientCaseKeys(db, [...currentProfileIds.values()]);
  const cases = clientEvalCasesForRouter(request.baseRouter, CLIENT_EVAL_REVISION);
  const items: ClientEvalPlanItem[] = [];
  const staleEntries: ClientEvalPair[] = [];
  for (const { entry, variant, rows } of pairs) {
    const profileId = currentProfileIds.get(clientPairKey(entry, variant));
    const done = profileId ? uploaded.get(profileId) : undefined;
    for (let rep = 0; rep < current.repetitions; rep++) {
      for (const benchCase of cases) {
        if (!done?.has(clientCaseKey(benchCase.id, rep))) {
          items.push({ entry, variant, caseId: benchCase.id, rep });
        }
      }
    }
    const served = newestReadyMeasurement(
      rows,
      row => isCurrentClientProfile(row, current),
      row => row.updated_at,
      row => row.results >= cases.length * current.repetitions
    );
    if (served?.stale) staleEntries.push({ entry, variant });
  }
  return {
    baseRouter: request.baseRouter,
    engineIdentity: current.engineIdentity,
    repetitions: current.repetitions,
    items,
    staleEntries,
  };
}

/** The prompt exactly as the platform container sends it; golden answers stay here. */
export function clientEvalCase(request: InternalClientEvalCaseRequest): ClientEvalCaseResponse {
  return {
    caseId: request.caseId,
    baseRouter: request.baseRouter,
    prompt: deciderCliPrompt(findCase(request.baseRouter, request.caseId)),
    timeoutMs: DECIDER_CLI_TIMEOUT_MS,
  };
}

// D1 caps one value at 2 MB; three UTF-8 bytes per UTF-16 unit keeps the stored output well
// below it. The output is kept for diagnostics; grading uses the full upload.
const STORED_OUTPUT_MAX_LENGTH = 200_000;

/**
 * Grade one uploaded case with the platform graders and roll it into the owner's
 * client profile. The graded case is stored before judged grading is billed to the
 * paying owner, and removed again when billing fails, so a retry never bills twice for
 * one stored case. A case that already ran returns its stored score; one that did not
 * (nonzero exit, timeout, or empty output) is replaced by the new upload. Judged grading
 * happens under a per-case claim, so a parallel upload of the same case either reads the
 * winner's stored score or is told to retry instead of paying for a second grading.
 */
export async function gradeClientEvalResult(
  db: D1Database,
  config: PolicySettingSource,
  request: InternalClientEvalResultRequest,
  deps: ClientEvalDeps
): Promise<ClientEvalResultResponse> {
  const current = currentProfileContextFromConfig(config);
  if (request.engineIdentity !== current.engineIdentity) {
    throw new ClientEvalError(
      'stale_engine_identity',
      `The benchmark engine changed to ${current.engineIdentity}; request a new plan.`
    );
  }
  const benchCase = findCase(request.baseRouter, request.caseId);
  if (request.rep >= current.repetitions) {
    throw new ClientEvalError(
      'invalid_request',
      `rep must be below the base router's ${current.repetitions} repetitions`
    );
  }
  const entryKey = customRouterEntryKey(request.entry);
  const entry = request.entries.find(candidate => customRouterEntryKey(candidate) === entryKey);
  const identity = {
    ownerType: request.ownerType,
    ownerId: request.ownerId,
    router: request.baseRouter,
    entry: request.entry,
    variant: request.variant,
    engineIdentity: current.engineIdentity,
    repetitions: current.repetitions,
  };
  // The read-only profile/case lookup is independent of entry resolution, so start it
  // immediately. Swallow a rejection here so an invalid upload failing validation below
  // does not leave an unhandled rejection; the await below still observes the failure.
  const lookup = findClientProfileAndCase(db, identity, {
    caseId: request.caseId,
    rep: request.rep,
  });
  lookup.catch(() => {});
  const { resolved } = entry
    ? await resolveCustomRouterEntries([entry], request.clientEvalEntryKeys, deps.source, {
        db,
        router: request.baseRouter,
      })
    : { resolved: [] };
  const [item] = resolved;
  if (
    item?.measuredBy !== 'client' ||
    !item.variants.includes(request.variant) ||
    item.linkedVariants?.has(request.variant)
  ) {
    throw new ClientEvalError('invalid_request', `Unknown variant for ${entryKey}`);
  }

  const now = deps.now?.() ?? new Date();
  const nowIso = now.toISOString();
  const existing = await lookup;
  let profile: ClientProfileRow;
  let stored: StoredClientCase | null;
  if (existing) {
    profile = existing.profile;
    stored = existing.stored;
  } else {
    // Only a validated upload may create a profile. A concurrent insert is resolved by the
    // conflict-safe upsert, and the case is re-read because that upload may have stored it.
    profile = await createClientProfile(db, identity, nowIso);
    stored = await getClientCase(db, {
      profileId: profile.id,
      caseId: request.caseId,
      rep: request.rep,
    });
  }
  const caseKey = { profileId: profile.id, caseId: request.caseId, rep: request.rep };
  if (stored?.ran) {
    return settleStoredClientCase(db, caseKey, stored, deps);
  }

  const ran = clientCaseRan({
    exit_code: request.exitCode,
    timed_out: request.timedOut,
    output: request.output,
  });
  // Only a judged check pays for a grading call, so only it needs the claim.
  const gradingToken = ran && benchCase.check.kind === 'judged' ? crypto.randomUUID() : null;
  if (gradingToken !== null) {
    const claim = await claimClientCaseGrading(db, caseKey, gradingToken, nowIso, now.getTime());
    if (claim.status === 'exhausted') {
      throw new ClientEvalError(
        'quota_exceeded',
        `This case has reached its judged grading attempt limit; retry after ${claim.retryAt}.`,
        claim.retryAt
      );
    }
    if (claim.status === 'busy') {
      // Another upload holds the claim. If it already stored the case, its score settles this
      // one too; otherwise this upload must not start a second grading.
      const concurrent = await getClientCase(db, caseKey);
      if (concurrent?.ran) {
        return settleStoredClientCase(db, caseKey, concurrent, deps);
      }
      throw new ClientEvalError(
        'internal_error',
        'This case is already being graded; retry the upload.'
      );
    }
  }
  let completed = false;
  let claimSettled = false;
  try {
    if (gradingToken !== null) {
      // A grading that finished between the first read and the claim leaves a score to return.
      const claimed = await getClientCase(db, caseKey);
      if (claimed?.ran) {
        completed = true;
        return settleStoredClientCase(db, caseKey, claimed, deps);
      }
    }

    const grade = ran
      ? await gradeDeciderOutput(benchCase.check, {
          userPrompt: benchCase.userPrompt,
          output:
            benchCase.check.kind === 'judged'
              ? request.output.slice(0, DECIDER_JUDGE_MAX_OUTPUT_LENGTH)
              : request.output,
          judge: benchCase.check.kind === 'judged' ? await deps.createJudge() : null,
        })
      : { score: 0, costUsd: 0, graderError: null };
    if (grade.score === null) {
      throw new ClientEvalError('internal_error', 'The grader is unavailable; retry the upload.');
    }

    const usage =
      grade.costUsd > 0
        ? await buildGraderUsage(
            request.billing,
            [
              request.billing.userId,
              request.billing.organizationId,
              request.ownerType,
              request.ownerId,
              request.baseRouter,
              entryKey,
              request.variant,
              current.engineIdentity,
              current.repetitions,
              request.caseId,
              request.rep,
            ],
            grade.costUsd,
            nowIso
          ).catch(() => {
            throw graderUsageNotRecorded();
          })
        : null;
    const revision = await saveClientCaseResult(db, {
      profile_id: profile.id,
      case_id: request.caseId,
      rep: request.rep,
      route_key: taxonomyRouteKey(benchCase),
      output: request.output.slice(0, STORED_OUTPUT_MAX_LENGTH),
      cost_usd: request.costUsd,
      duration_ms: Math.round(request.durationMs),
      exit_code: request.exitCode,
      timed_out: request.timedOut,
      score: grade.score,
      grader_cost_usd: grade.costUsd,
      uploaded_at: nowIso,
      // Stored with the retired usage keys, so a rolled-back worker can still settle it.
      pending_grader_usage: usage === null ? null : JSON.stringify(toUsageRecordWireBody(usage)),
    });
    if (revision === null) {
      completed = true;
      return { score: (await getClientCase(db, caseKey))?.score ?? grade.score };
    }

    if (usage !== null) {
      if (!(await recordGraderUsage(deps, usage))) {
        if (gradingToken !== null) {
          try {
            await deleteClientCaseUploadAndReleaseGradingLease(
              db,
              { ...caseKey, revision },
              { key: caseKey, token: gradingToken }
            );
            claimSettled = true;
          } catch {
            // The combined cleanup failed; still remove the unbilled result and let the finally
            // block attempt the lease release separately.
            await deleteClientCaseUpload(db, { ...caseKey, revision });
          }
        } else {
          await deleteClientCaseUpload(db, { ...caseKey, revision });
        }
        throw graderUsageNotRecorded();
      }
      if (gradingToken !== null) {
        try {
          await acknowledgeGraderUsageAndReleaseGrading(
            db,
            { ...caseKey, revision },
            { key: caseKey, token: gradingToken }
          );
          claimSettled = true;
        } catch {
          // A claim-release failure must not undo a successful billed grading: acknowledge the
          // pending usage on its own and let the finally block retry the release best-effort.
          await clearPendingGraderUsage(db, { ...caseKey, revision });
        }
      } else {
        await clearPendingGraderUsage(db, { ...caseKey, revision });
      }
    }

    completed = true;
    return { score: grade.score };
  } finally {
    // A successful grading removes the claim; a failed or unbilled one only releases the active
    // lease so its attempt count survives the retry. A failed release leaves the claim to
    // expire, so it must not fail a finished grading.
    if (gradingToken !== null && !claimSettled) {
      const release = completed
        ? releaseClientCaseGrading(db, caseKey, gradingToken)
        : releaseClientCaseGradingLease(db, caseKey, gradingToken);
      await release.catch(() => {
        console.warn(
          JSON.stringify({
            event: 'client_eval_grading_claim_release_failed',
            profileId: profile.id,
            caseId: request.caseId,
            rep: request.rep,
          })
        );
      });
    }
  }
}

/** Return a stored case that ran, first resending any grader usage its upload still owes. */
async function settleStoredClientCase(
  db: D1Database,
  caseKey: { profileId: string; caseId: string; rep: number },
  stored: { score: number; revision: number; pendingGraderUsage: string | null },
  deps: ClientEvalDeps
): Promise<ClientEvalResultResponse> {
  if (stored.pendingGraderUsage !== null) {
    const storedKey = { ...caseKey, revision: stored.revision };
    let pending: unknown;
    try {
      pending = JSON.parse(stored.pendingGraderUsage);
    } catch {
      pending = null;
    }
    const usage = UsageRecordRequestSchema.safeParse(pending);
    if (!usage.success) {
      // An unreadable record cannot be billed; drop the result so a retry grades it again.
      console.error(
        JSON.stringify({
          event: 'client_eval_pending_usage_invalid',
          profileId: caseKey.profileId,
          caseId: caseKey.caseId,
          rep: caseKey.rep,
        })
      );
      await deleteClientCaseUpload(db, storedKey);
      throw graderUsageNotRecorded();
    }
    if (!(await recordGraderUsage(deps, usage.data))) throw graderUsageNotRecorded();
    await clearPendingGraderUsage(db, storedKey);
  }
  return { score: stored.score };
}

function recordGraderUsage(deps: ClientEvalDeps, usage: UsageRecordRequest): Promise<boolean> {
  return deps.writeUsage(usage).then(
    outcome => {
      if (outcome.kind !== 'unavailable') return true;
      console.error(
        JSON.stringify({
          event: 'client_eval_grader_usage_write_failed',
          usageId: usage.core.id,
          reason: outcome.reason,
          ...(outcome.status === undefined ? {} : { status: outcome.status }),
          ...(outcome.admissionReason === undefined
            ? {}
            : { admissionReason: outcome.admissionReason }),
        })
      );
      return false;
    },
    error => {
      console.error(
        JSON.stringify({
          event: 'client_eval_grader_usage_write_failed',
          usageId: usage.core.id,
          ...formatError(error),
        })
      );
      return false;
    }
  );
}

function graderUsageNotRecorded(): ClientEvalError {
  return new ClientEvalError('internal_error', 'Grader usage was not recorded; retry the upload.');
}

async function requireConfig(db: D1Database, router: AutoRouter): Promise<PolicySettingSource> {
  const config = await getBenchmarkConfigPolicy(db, router);
  if (!config) {
    throw new ClientEvalError(
      'custom_router_unavailable',
      `The ${router} base router has no benchmark configuration yet.`
    );
  }
  return config;
}

function errorBody(
  code: CustomRouterErrorCode,
  message: string,
  retryAt?: string
): CustomRouterErrorResponse {
  return { error: retryAt === undefined ? { code, message } : { code, message, retryAt } };
}

export function registerClientEvalRoutes(app: Hono<HonoEnv>): void {
  const route = <S extends z.ZodType, R>(
    { method, path }: { method: string; path: string },
    schema: S,
    handle: (env: Env, request: z.infer<S>, ctx?: SecretsExecutionContext) => Promise<R> | R
  ) =>
    app.on(method, path, async c => {
      const parsed = schema.safeParse(await c.req.json().catch(() => null));
      if (!parsed.success) {
        return c.json(errorBody('invalid_request', 'Invalid client eval request'), 400);
      }
      try {
        return c.json(await handle(c.env, parsed.data, requestContext(c)));
      } catch (error) {
        if (error instanceof ClientEvalError) {
          return c.json(
            errorBody(error.code, error.message, error.retryAt),
            CUSTOM_ROUTER_ERROR_HTTP_STATUS[error.code]
          );
        }
        console.error(JSON.stringify({ event: 'client_eval_failed', path, ...formatError(error) }));
        return c.json(errorBody('internal_error', 'Client eval request failed'), 500);
      }
    });

  route(
    GOVERNED_ROUTE_TABLE.clientEvalPlanPost,
    InternalClientEvalPlanRequestSchema,
    async (env, request) =>
      planClientEval(env.BENCH_DB, await requireConfig(env.BENCH_DB, request.baseRouter), request, {
        catalogEnv: env,
      })
  );
  route(
    GOVERNED_ROUTE_TABLE.clientEvalCasePost,
    InternalClientEvalCaseRequestSchema,
    (_env, request) => clientEvalCase(request)
  );
  route(
    GOVERNED_ROUTE_TABLE.clientEvalResultPost,
    InternalClientEvalResultRequestSchema,
    async (env, request, ctx) =>
      gradeClientEvalResult(
        env.BENCH_DB,
        await requireConfig(env.BENCH_DB, request.baseRouter),
        request,
        {
          source: { catalogEnv: env },
          createJudge: async () => createDeciderJudge(await createSystemOneClient(env, ctx)),
          writeUsage: usage => writeGraderUsage(env, usage, ctx),
        }
      )
  );
}
