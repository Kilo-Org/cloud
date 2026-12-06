import 'server-only';
import * as z from 'zod';
import { STS_MODEL_EVAL_INGEST_INTERNAL_CALL } from '@kilocode/sts-contracts';
import { MODEL_EVAL_INGEST_URL } from '@kilocode/web-shared/lib/config.server';
import {
  resolveServiceSenderAuth,
  serviceSenderHeaders,
} from '@kilocode/web-shared/lib/service-sender-auth';
import {
  CONTROL_PLANE_UPSTREAM_BUDGET_MS,
  fetchWithinBudget,
  readJsonWithinBudget,
  withinBudget,
} from '@/lib/bounded-service-fetch';

const ModelEvalSyncResultSchema = z.object({
  success: z.literal(true),
  inserted: z.number().int().nonnegative(),
  alreadyHad: z.number().int().nonnegative(),
  cacheRecomputes: z.number().int().nonnegative(),
  fetched: z.number().int().nonnegative(),
});
const ModelEvalSyncErrorSchema = z.object({ error: z.string().optional() });

export type ModelEvalSyncResult = z.infer<typeof ModelEvalSyncResultSchema>;

type ModelEvalSyncRequest = {
  promotionName?: string;
};

/** The Worker's production origin (`services/model-eval-ingest/wrangler.jsonc`). */
const MODEL_EVAL_INGEST_PRODUCTION_ORIGIN = 'https://model-eval-ingest.engineering-e11.workers.dev';

/**
 * The Worker's `/internal/sync` route admits only an STS `model-eval-ingest:internal.call`
 * token, so this sender always resolves `sts`: production mints from production STS for its own
 * origin only, and a local development run mints from the loopback STS to the loopback Worker. A
 * staging or preview deployment has no STS environment and refuses, as it has no receiver.
 */
const modelEvalIngestSender = resolveServiceSenderAuth({
  auth: 'sts',
  url: MODEL_EVAL_INGEST_URL,
  productionOrigin: MODEL_EVAL_INGEST_PRODUCTION_ORIGIN,
  runtime: process.env,
});

/** The validated origin in production, the configured URL elsewhere (local development only). */
const modelEvalIngestBaseUrl =
  modelEvalIngestSender.kind === 'sts' && modelEvalIngestSender.environment === 'production'
    ? MODEL_EVAL_INGEST_PRODUCTION_ORIGIN
    : MODEL_EVAL_INGEST_URL;

export async function syncModelEvalPromotions(
  request: ModelEvalSyncRequest = {}
): Promise<ModelEvalSyncResult> {
  if (!MODEL_EVAL_INGEST_URL) {
    throw new Error('MODEL_EVAL_INGEST_URL is not configured');
  }

  // One internal-service budget covers the credential, the request and its body: a cold mint and a
  // stalled body share it instead of adding up.
  const startedAt = Date.now();
  // Throws before anything is sent for a refused switch, or no token within the budget: a cold
  // mint never holds the admin request open.
  const credential = await withinBudget(
    serviceSenderHeaders({
      sender: modelEvalIngestSender,
      variable: 'model eval ingest sender',
      label: 'model eval ingest client',
      request: STS_MODEL_EVAL_INGEST_INTERNAL_CALL,
      // Unreachable: an `admitSts`-only receiver has no legacy arm.
      legacyHeaders: async () => ({}),
    }),
    CONTROL_PLANE_UPSTREAM_BUDGET_MS
  );
  const response = await fetchWithinBudget(
    `${modelEvalIngestBaseUrl}/internal/sync`,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...credential,
      },
      body: JSON.stringify(request),
      // An STS token is for this origin only; a redirect never carries it on.
      redirect: 'error',
    },
    { budgetMs: Math.max(0, CONTROL_PLANE_UPSTREAM_BUDGET_MS - (Date.now() - startedAt)) }
  );
  const body: unknown = await readJsonWithinBudget(
    response,
    Math.max(0, CONTROL_PLANE_UPSTREAM_BUDGET_MS - (Date.now() - startedAt)),
    CONTROL_PLANE_UPSTREAM_BUDGET_MS
  );

  if (!response.ok) {
    const errorBody = ModelEvalSyncErrorSchema.safeParse(body);
    throw new Error(
      errorBody.success && errorBody.data.error ? errorBody.data.error : `HTTP ${response.status}`
    );
  }

  return ModelEvalSyncResultSchema.parse(body);
}
