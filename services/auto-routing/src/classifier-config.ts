import { formatError, ttlCached } from '@kilocode/worker-utils';
import {
  CLASSIFIER_MODEL_CONFIG_KEY,
  CLASSIFIER_WINNER_KV_KEY,
  ClassifierWinnerSchema,
  ConsumerRoutingTableSchema,
  type ClassifierWinner,
  type RoutingTable,
} from '@kilocode/auto-routing-contracts';
import { DEFAULT_CLASSIFIER_MODEL } from '@kilocode/auto-routing-contracts/classifier';
import type { SecretsExecutionContext } from '@kilocode/secrets-client';
import { kvReadThrough } from './kv-read-through';
import { fetchClassifierWinnerFromOrigin, type BenchmarkEnv } from './benchmark-origin';

export { CLASSIFIER_MODEL_CONFIG_KEY };
export const REGIONAL_CLASSIFIER_MODEL_CONFIG_KEY = 'regional_classifier_model';
export const DECISION_LOG_SAMPLE_RATE_CONFIG_KEY = 'decision_log_sample_rate';
export const MANUAL_SAMPLE_RATE_CONFIG_KEY = 'manual_sample_rate';
export const SHADOW_ROUTING_TABLE_CONFIG_KEY = 'shadow_routing_table_v1';

// Successful decisions are high volume (~30/s) and only needed for latency
// and cache hit-rate percentiles, so they are sampled by default. The rate
// is a KV value so it can be changed without a redeploy; fallbacks and
// errors are always logged.
export const DEFAULT_DECISION_LOG_SAMPLE_RATE = 0.01;

// The manual rate is a kill switch and throttle, not a sampling plan: manual
// labeling is planned to classify every manual turn (rate 1) once activated,
// because the per-turn classifier cost is low. Operators lower the KV value
// to throttle it or set it to 0 to stop it without a redeploy.
// Fallbacks: a missing KV value uses this default, so activation runs at 100%
// without extra KV setup. A present but malformed value (blank, non-decimal),
// an out-of-range value, or a failed KV read fails closed to
// MANUAL_RATE_FAIL_CLOSED, so a broken config never turns classification on.
export const DEFAULT_MANUAL_SAMPLE_RATE = 1;
export const MANUAL_RATE_FAIL_CLOSED = 0;
// UC1 and consent must be agreed before a later change can enable manual labeling.
// Until then nothing classifies, whatever the default or the KV rate.
export const MANUAL_LABELING_ENABLED = false;

// KV propagation for config writes already takes up to 60s, so a 60s
// isolate-local cache adds no meaningful staleness while removing a KV
// read from every classification.
const CONFIG_CACHE_TTL_MS = 60_000;

// A retired classifier model (HTTP 404) is skipped for this long after the
// first failure so every request does not pay a doomed upstream call before
// falling back to the default model.
const CLASSIFIER_MODEL_UNAVAILABLE_TTL_MS = 10 * 60_000;
const unavailableClassifierModels = new Map<string, number>();

export function markClassifierModelUnavailable(model: string): void {
  if (model === DEFAULT_CLASSIFIER_MODEL) return;
  const now = Date.now();
  for (const [key, expiresAt] of unavailableClassifierModels) {
    if (now >= expiresAt) unavailableClassifierModels.delete(key);
  }
  unavailableClassifierModels.set(model, now + CLASSIFIER_MODEL_UNAVAILABLE_TTL_MS);
}

export function isClassifierModelUnavailable(model: string): boolean {
  const expiresAt = unavailableClassifierModels.get(model);
  if (expiresAt === undefined) return false;
  if (Date.now() >= expiresAt) {
    unavailableClassifierModels.delete(model);
    return false;
  }
  return true;
}

type ClassifierConfigEnv = Pick<Env, 'AUTO_ROUTING_CONFIG'> & BenchmarkEnv;

export type ClassifierModelInfo = {
  // Effective model used by /decide: override ?? benchmark winner ?? default.
  model: string;
  override: string | null;
  benchmarkWinner: string | null;
};

function parseClassifierWinner(raw: string): ClassifierWinner | null {
  try {
    const parsed = ClassifierWinnerSchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

/**
 * The loader's input: the env and the invocation that triggered the load, so a benchmark-origin
 * read it makes runs its token renewal under that invocation's `waitUntil`.
 */
type ClassifierModelLoad = { env: ClassifierConfigEnv; ctx?: SecretsExecutionContext };

const classifierModelCache = ttlCached(
  CONFIG_CACHE_TTL_MS,
  async ({ env, ctx }: ClassifierModelLoad) => {
    const [configuredModel, winnerResult] = await Promise.all([
      env.AUTO_ROUTING_CONFIG.get(CLASSIFIER_MODEL_CONFIG_KEY),
      kvReadThrough<ClassifierWinner>({
        kv: env.AUTO_ROUTING_CONFIG,
        key: CLASSIFIER_WINNER_KV_KEY,
        ttlSeconds: 3600,
        fetchOrigin: () => fetchClassifierWinnerFromOrigin(env, ctx),
        waitUntil: ctx ? promise => ctx.waitUntil(promise) : undefined,
        parse: parseClassifierWinner,
      }).catch((error: unknown) => {
        // A benchmark-origin failure must not reject the whole load: that would
        // discard a healthy admin override and fail closed to the default.
        console.warn(
          JSON.stringify({
            event: 'auto_routing_config_read_failed',
            key: CLASSIFIER_WINNER_KV_KEY,
            ...formatError(error),
          })
        );
        return null;
      }),
    ]);
    const override = configuredModel?.trim() || null;
    const benchmarkWinner = winnerResult?.value.model ?? null;
    return {
      model: override ?? benchmarkWinner ?? DEFAULT_CLASSIFIER_MODEL,
      override,
      benchmarkWinner,
    } satisfies ClassifierModelInfo;
  }
);

const regionalClassifierModelCache = ttlCached(
  CONFIG_CACHE_TTL_MS,
  async (env: Pick<Env, 'AUTO_ROUTING_CONFIG'>) =>
    (await env.AUTO_ROUTING_CONFIG.get(REGIONAL_CLASSIFIER_MODEL_CONFIG_KEY))?.trim() || null
);

const decisionLogSampleRateCache = ttlCached(
  CONFIG_CACHE_TTL_MS,
  async (env: ClassifierConfigEnv) => {
    const configuredRate = await env.AUTO_ROUTING_CONFIG.get(DECISION_LOG_SAMPLE_RATE_CONFIG_KEY);
    const parsedRate = Number(configuredRate?.trim());
    return configuredRate !== null &&
      Number.isFinite(parsedRate) &&
      parsedRate >= 0 &&
      parsedRate <= 1
      ? parsedRate
      : DEFAULT_DECISION_LOG_SAMPLE_RATE;
  }
);

const manualSampleRateCache = ttlCached(CONFIG_CACHE_TTL_MS, async (env: ClassifierConfigEnv) => {
  const rawRate = await env.AUTO_ROUTING_CONFIG.get(MANUAL_SAMPLE_RATE_CONFIG_KEY);
  if (rawRate === null) {
    return DEFAULT_MANUAL_SAMPLE_RATE;
  }
  const configuredRate = rawRate.trim();
  if (!/^(?:\d+(?:\.\d*)?|\.\d+)$/.test(configuredRate)) {
    return MANUAL_RATE_FAIL_CLOSED;
  }
  const rate = Number(configuredRate);
  return Number.isFinite(rate) && rate >= 0 && rate <= 1 ? rate : MANUAL_RATE_FAIL_CLOSED;
});

const shadowRoutingTableCache = ttlCached(
  CONFIG_CACHE_TTL_MS,
  async (env: Pick<Env, 'AUTO_ROUTING_CONFIG'>): Promise<RoutingTable | null> => {
    const raw = await env.AUTO_ROUTING_CONFIG.get(SHADOW_ROUTING_TABLE_CONFIG_KEY);
    if (raw === null) return null;
    try {
      const parsed = ConsumerRoutingTableSchema.safeParse(JSON.parse(raw));
      return parsed.success ? parsed.data : null;
    } catch (error) {
      console.warn(
        JSON.stringify({
          event: 'auto_routing_config_read_failed',
          key: SHADOW_ROUTING_TABLE_CONFIG_KEY,
          ...formatError(error),
        })
      );
      return null;
    }
  }
);

export function getShadowRoutingTable(
  env: Pick<Env, 'AUTO_ROUTING_CONFIG'>
): Promise<RoutingTable | null> {
  return shadowRoutingTableCache.get(env).catch(failClosed(SHADOW_ROUTING_TABLE_CONFIG_KEY, null));
}

export function clearClassifierConfigCache(): void {
  unavailableClassifierModels.clear();
  classifierModelCache.clear();
  regionalClassifierModelCache.clear();
  decisionLogSampleRateCache.clear();
  manualSampleRateCache.clear();
  shadowRoutingTableCache.clear();
}

// Config reads run before the guarded decision path. A transient KV failure
// must not turn a best-effort background classification into an HTTP 500, so
// reads fail closed to the documented default (logged for visibility). The
// rejected load is not cached — ttlCached caches only resolved values — so
// the next request retries KV.
function failClosed<T>(key: string, fallback: T): (error: unknown) => T {
  return error => {
    console.warn(
      JSON.stringify({ event: 'auto_routing_config_read_failed', key, ...formatError(error) })
    );
    return fallback;
  };
}

const DEFAULT_CLASSIFIER_MODEL_INFO: ClassifierModelInfo = {
  model: DEFAULT_CLASSIFIER_MODEL,
  override: null,
  benchmarkWinner: null,
};

async function loadClassifierModelInfo(
  env: ClassifierConfigEnv,
  ctx?: SecretsExecutionContext
): Promise<ClassifierModelInfo> {
  return classifierModelCache
    .get({ env, ctx })
    .catch(failClosed(CLASSIFIER_MODEL_CONFIG_KEY, DEFAULT_CLASSIFIER_MODEL_INFO));
}

/** `ctx` is the invocation reading the model; see `ClassifierModelLoad`. */
export async function getClassifierModelInfo(
  env: ClassifierConfigEnv,
  ctx?: SecretsExecutionContext
): Promise<ClassifierModelInfo> {
  const info = await loadClassifierModelInfo(env, ctx);
  if (info.model === DEFAULT_CLASSIFIER_MODEL || !isClassifierModelUnavailable(info.model)) {
    return info;
  }
  return { ...info, model: DEFAULT_CLASSIFIER_MODEL };
}

/** The configured OpenRouter model before the unavailable-model cooldown substitution. */
export async function getConfiguredClassifierModel(
  env: ClassifierConfigEnv,
  ctx?: SecretsExecutionContext
): Promise<string> {
  return (await loadClassifierModelInfo(env, ctx)).model;
}

export async function getClassifierModel(
  env: ClassifierConfigEnv,
  ctx?: SecretsExecutionContext
): Promise<string> {
  return (await getClassifierModelInfo(env, ctx)).model;
}

/**
 * The classifier for organizations whose inference region does not serve the configured one, or
 * null while none is set.
 */
export function getRegionalClassifierModel(
  env: Pick<Env, 'AUTO_ROUTING_CONFIG'>
): Promise<string | null> {
  return regionalClassifierModelCache
    .get(env)
    .catch(failClosed(REGIONAL_CLASSIFIER_MODEL_CONFIG_KEY, null));
}

export async function setRegionalClassifierModel(
  env: Pick<Env, 'AUTO_ROUTING_CONFIG'>,
  model: string | null
): Promise<void> {
  await (model === null
    ? env.AUTO_ROUTING_CONFIG.delete(REGIONAL_CLASSIFIER_MODEL_CONFIG_KEY)
    : env.AUTO_ROUTING_CONFIG.put(REGIONAL_CLASSIFIER_MODEL_CONFIG_KEY, model));
  regionalClassifierModelCache.clear();
}

export function getDecisionLogSampleRate(env: ClassifierConfigEnv): Promise<number> {
  return decisionLogSampleRateCache
    .get(env)
    .catch(failClosed(DECISION_LOG_SAMPLE_RATE_CONFIG_KEY, DEFAULT_DECISION_LOG_SAMPLE_RATE));
}

export function getManualSampleRate(env: ClassifierConfigEnv): Promise<number> {
  return manualSampleRateCache
    .get(env)
    .catch(failClosed(MANUAL_SAMPLE_RATE_CONFIG_KEY, MANUAL_RATE_FAIL_CLOSED));
}

// model: null clears the admin override so the benchmark winner (or the
// built-in default) takes effect.
export async function setClassifierModel(
  env: ClassifierConfigEnv,
  model: string | null,
  ctx?: SecretsExecutionContext
): Promise<ClassifierModelInfo | null> {
  if (model === null) {
    await env.AUTO_ROUTING_CONFIG.delete(CLASSIFIER_MODEL_CONFIG_KEY);
    classifierModelCache.clear();
    return getClassifierModelInfo(env, ctx);
  }
  const trimmedModel = model.trim();
  if (trimmedModel.length === 0) {
    return null;
  }
  await env.AUTO_ROUTING_CONFIG.put(CLASSIFIER_MODEL_CONFIG_KEY, trimmedModel);
  unavailableClassifierModels.delete(trimmedModel);
  classifierModelCache.clear();
  return getClassifierModelInfo(env, ctx);
}
