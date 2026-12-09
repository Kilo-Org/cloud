import * as z from 'zod';
import {
  ProductionTokenProfileSchema,
  type ProductionTokenProfile,
} from './production-token-profile';
import type { AutoRouter } from './router';

/**
 * Every policy setting an admin can see on the router Policy tab.
 *
 * `auto` settings may be overridden; the benchmark worker recomputes daily the
 * ones it can measure. `fixed` settings are read-only constants. The effective
 * value resolves override ?? computed ?? default.
 */
export const POLICY_SETTING_KEYS = [
  'minAccuracy',
  'accuracyNoiseBand',
  'accuracyShrinkK',
  'frontierMinAccuracyDelta',
  'productionTokenProfile',
  'switchHorizonTurns',
  'switchCostFactor',
  'bestAccuracySwitchThreshold',
  'lowConfidenceThreshold',
  'classifierRepetitions',
  'deciderRepetitions',
  'classifierMaxP95LatencyMs',
] as const;

export const PolicySettingKeySchema = z.enum(POLICY_SETTING_KEYS);
export type PolicySettingKey = (typeof POLICY_SETTING_KEYS)[number];

export const PolicySettingValueSchema = z.union([
  z.number(),
  ProductionTokenProfileSchema,
  z.null(),
]);
export type PolicySettingValue = number | ProductionTokenProfile | null;

export type PolicySettingMeta =
  | { kind: 'auto'; label: string }
  | { kind: 'fixed'; label: string; fixed: PolicySettingValue; reason: string }
  | {
      kind: 'fixed';
      label: string;
      fixedByRouter: Readonly<Record<AutoRouter, PolicySettingValue>>;
      reason: string;
    };

export const POLICY_SETTINGS = {
  minAccuracy: { kind: 'auto', label: 'Minimum accuracy' },
  accuracyNoiseBand: { kind: 'auto', label: 'Accuracy noise band' },
  accuracyShrinkK: { kind: 'auto', label: 'Accuracy shrink strength (k)' },
  frontierMinAccuracyDelta: {
    kind: 'fixed',
    label: 'Frontier minimum accuracy delta',
    fixed: 0,
    reason:
      'The frontier router computes its own minimum accuracy from the frontier pool, so no delta is added on top.',
  },
  productionTokenProfile: { kind: 'auto', label: 'Production token profile' },
  switchHorizonTurns: { kind: 'auto', label: 'Switch horizon (turns)' },
  switchCostFactor: {
    kind: 'fixed',
    label: 'Switch cost factor',
    fixed: 3,
    reason:
      'Session switching economics are not observable in the held-out single-request benchmark, so this stays a fixed serving constant.',
  },
  bestAccuracySwitchThreshold: {
    kind: 'fixed',
    label: 'Best accuracy switch threshold',
    fixed: 0.05,
    reason:
      'Session switching economics are not observable in the held-out single-request benchmark, so this stays a fixed serving constant.',
  },
  lowConfidenceThreshold: {
    kind: 'fixed',
    label: 'Low-confidence threshold',
    fixed: null,
    reason:
      'Benchmark cases record no classifier confidence, so there is no measured basis for a threshold; the low-confidence fallback stays off.',
  },
  classifierRepetitions: {
    kind: 'fixed',
    label: 'Classifier repetitions',
    fixed: 1,
    reason:
      'Repetitions change measurement noise, not the routing outcome the optimizer scores, so they stay at one.',
  },
  deciderRepetitions: {
    kind: 'fixed',
    label: 'Decider repetitions',
    fixedByRouter: { efficient: 3, frontier: 1 },
    reason:
      'With only a few dozen cases per route, one repetition lets measurement noise decide which candidates clear the accuracy floor, so the efficient router measures each case three times. The frontier router keeps one repetition, the count its current profiles were measured with.',
  },
  classifierMaxP95LatencyMs: {
    kind: 'fixed',
    label: 'Classifier max p95 latency (ms)',
    fixed: null,
    reason:
      'The classifier winner is chosen on accuracy and cost; a latency gate is an ops guard with no measured basis.',
  },
} as const satisfies Record<PolicySettingKey, PolicySettingMeta>;

export type PolicySettingKind = PolicySettingMeta['kind'];

/** The keys whose value is computed or overridden rather than fixed. */
type AutoPolicySettingKey = {
  [K in PolicySettingKey]: (typeof POLICY_SETTINGS)[K]['kind'] extends 'auto' ? K : never;
}[PolicySettingKey];

/** Smallest switch cost factor: below 1 a dearer fresh pick could win. */
export const SWITCH_COST_FACTOR_MIN = 1;

/**
 * The shape each setting's value must take. An override or computed value is
 * accepted only when it matches its own key's schema; it is never coerced.
 */
export const POLICY_SETTING_VALUE_SCHEMAS = {
  minAccuracy: z.number().min(0).max(1),
  accuracyNoiseBand: z.number().min(0).max(1),
  accuracyShrinkK: z.number().min(0),
  frontierMinAccuracyDelta: z.number().min(0).max(1),
  productionTokenProfile: ProductionTokenProfileSchema,
  switchHorizonTurns: z.number().int().positive(),
  switchCostFactor: z.number().min(SWITCH_COST_FACTOR_MIN).max(100),
  bestAccuracySwitchThreshold: z.number().min(0).max(1),
  lowConfidenceThreshold: z.number().min(0).max(1),
  classifierRepetitions: z.number().int().min(1).max(5),
  deciderRepetitions: z.number().int().min(1).max(5),
  classifierMaxP95LatencyMs: z.number().int().positive(),
} as const satisfies Record<PolicySettingKey, z.ZodType>;

/** Stored value a saved config uses for an auto setting the admin form leaves blank. */
export const POLICY_SETTING_VALUE_DEFAULTS = {
  accuracyNoiseBand: 0.05,
  productionTokenProfile: null,
  switchHorizonTurns: null,
} as const satisfies Partial<Record<AutoPolicySettingKey, PolicySettingValue>>;

/**
 * Defaults of auto settings that differ per router and have no stored config
 * column. Resolution reads them where it would read the stored value.
 *
 * `accuracyShrinkK` pools each pair's per-route accuracy toward its accuracy
 * over every route before ranking; 0 turns pooling off. Cross-validation
 * improved both routers: Frontier at k = 30 and Efficient at k = 15.
 */
export const POLICY_SETTING_ROUTER_DEFAULTS = {
  accuracyShrinkK: { efficient: 15, frontier: 30 },
} as const satisfies Partial<Record<PolicySettingKey, Record<AutoRouter, PolicySettingValue>>>;

type RouterDefaultPolicySettingKey = keyof typeof POLICY_SETTING_ROUTER_DEFAULTS;

const VALUE = POLICY_SETTING_VALUE_SCHEMAS;

function isAutoSetting(key: PolicySettingKey): key is AutoPolicySettingKey {
  return POLICY_SETTINGS[key].kind === 'auto';
}

function hasRouterDefault(key: PolicySettingKey): key is RouterDefaultPolicySettingKey {
  return Object.hasOwn(POLICY_SETTING_ROUTER_DEFAULTS, key);
}

/**
 * Overrides and computed records exist only for the auto settings; a fixed
 * setting is a read-only constant, so storing a value for it could never
 * change the effective value.
 */
const AUTO_POLICY_SETTING_KEYS = POLICY_SETTING_KEYS.filter(isAutoSetting);

function autoSettingShape<T>(
  value: (key: AutoPolicySettingKey) => T
): Record<AutoPolicySettingKey, T> {
  const shape = {} as Record<AutoPolicySettingKey, T>;
  for (const key of AUTO_POLICY_SETTING_KEYS) shape[key] = value(key);
  return shape;
}

/** Sparse admin overrides. A missing key (or an explicit null) means "no override". */
export const PolicySettingOverridesSchema = z.object(
  autoSettingShape(key => VALUE[key].nullable().optional())
);
export type PolicySettingOverrides = z.infer<typeof PolicySettingOverridesSchema>;

function computedRecordSchema<T extends z.ZodType>(value: T) {
  return z.object({
    value,
    computedAt: z.iso.datetime({ offset: true }),
    source: z.string().trim().min(1),
    evidence: z.string().trim().min(1),
  });
}

/** Display shape of one computed record, for the admin state response. */
export const PolicySettingComputedSchema = computedRecordSchema(PolicySettingValueSchema);
export type PolicySettingComputed = z.infer<typeof PolicySettingComputedSchema>;

export const PolicySettingComputedMapSchema = z.object(
  autoSettingShape(key => computedRecordSchema(VALUE[key]).optional())
);
export type PolicySettingComputedMap = z.infer<typeof PolicySettingComputedMapSchema>;

function validEntries(raw: object, shape: Record<string, z.ZodType>): Record<string, unknown> {
  const valid: Record<string, unknown> = {};
  for (const [key, schema] of Object.entries(shape)) {
    if (!(key in raw)) continue;
    const value: unknown = Reflect.get(raw, key);
    if (schema.safeParse(value).success) valid[key] = value;
  }
  return valid;
}

/** Stored overrides with every entry that fails its key's schema dropped. */
export function parseStoredPolicyOverrides(raw: unknown): PolicySettingOverrides | null {
  if (raw === null || typeof raw !== 'object') return null;
  return PolicySettingOverridesSchema.parse(validEntries(raw, PolicySettingOverridesSchema.shape));
}

/** Stored computed records with every entry that fails its key's schema dropped. */
export function parseStoredPolicyComputed(raw: unknown): PolicySettingComputedMap | null {
  if (raw === null || typeof raw !== 'object') return null;
  return PolicySettingComputedMapSchema.parse(
    validEntries(raw, PolicySettingComputedMapSchema.shape)
  );
}

export const PolicySettingStateSchema = z.object({
  kind: z.enum(['auto', 'fixed']),
  label: z.string(),
  effective: PolicySettingValueSchema,
  override: PolicySettingValueSchema.nullable(),
  computed: PolicySettingComputedSchema.nullable(),
  reason: z.string().nullable(),
});
export type PolicySettingState = z.infer<typeof PolicySettingStateSchema>;

export const PolicySettingsStateSchema = z.record(PolicySettingKeySchema, PolicySettingStateSchema);
export type PolicySettingsState = Record<PolicySettingKey, PolicySettingState>;

/**
 * The stored config values a policy setting falls back to when nothing is
 * computed. Only the auto settings are stored; a fixed setting has no stored
 * form, its served value is `POLICY_SETTINGS[key].fixed` (or its router's entry
 * in `fixedByRouter`).
 */
export type PolicySettingDefaults = {
  minAccuracy: number;
  accuracyNoiseBand: number;
  productionTokenProfile: ProductionTokenProfile | null;
  switchHorizonTurns: number | null;
};

/** Every effective policy value in its concrete type, auto and fixed. */
export type PolicySettingValues = PolicySettingDefaults & {
  accuracyShrinkK: number;
  frontierMinAccuracyDelta: number;
  switchCostFactor: number;
  bestAccuracySwitchThreshold: number;
  lowConfidenceThreshold: number | null;
  classifierRepetitions: number;
  deciderRepetitions: number;
  classifierMaxP95LatencyMs: number | null;
};

export type PolicySettingSource = PolicySettingDefaults & {
  router: AutoRouter;
  policyOverrides?: PolicySettingOverrides | null;
  policyComputed?: PolicySettingComputedMap | null;
};

function resolveValue(
  key: PolicySettingKey,
  config: PolicySettingSource,
  overrides: PolicySettingOverrides | null,
  computed: PolicySettingComputedMap | null
): PolicySettingValue {
  if (isAutoSetting(key)) {
    const fallback = hasRouterDefault(key)
      ? POLICY_SETTING_ROUTER_DEFAULTS[key][config.router]
      : config[key];
    return overrides?.[key] ?? computed?.[key]?.value ?? fallback;
  }
  const meta = POLICY_SETTINGS[key];
  return 'fixedByRouter' in meta ? meta.fixedByRouter[config.router] : meta.fixed;
}

export function resolvePolicySettings(config: PolicySettingSource): PolicySettingsState {
  const overrides = parseStoredPolicyOverrides(config.policyOverrides);
  const computed = parseStoredPolicyComputed(config.policyComputed);
  const states = {} as PolicySettingsState;
  for (const key of POLICY_SETTING_KEYS) {
    const meta: PolicySettingMeta = POLICY_SETTINGS[key];
    // A fixed setting ignores stored overrides and computed records, so its
    // state does not advertise values resolution never reads.
    const stored = isAutoSetting(key)
      ? { override: overrides?.[key] ?? null, computed: computed?.[key] ?? null }
      : { override: null, computed: null };
    states[key] = {
      kind: meta.kind,
      label: meta.label,
      effective: resolveValue(key, config, overrides, computed),
      ...stored,
      reason: meta.kind === 'fixed' ? meta.reason : null,
    };
  }
  return states;
}

/** Effective values in their concrete types, for read sites that build tables. */
export function resolveEffectivePolicy(config: PolicySettingSource): PolicySettingValues {
  const overrides = parseStoredPolicyOverrides(config.policyOverrides);
  const computed = parseStoredPolicyComputed(config.policyComputed);
  // Overrides and computed values passed their own key's schema above and the
  // defaults are typed per key. A fixed setting serves the constant authored for
  // its key, typed only as PolicySettingValue: a fixed null is legitimate even
  // where that key's override schema forbids null, so the cast below narrows it.
  const value = <K extends PolicySettingKey>(key: K) =>
    resolveValue(key, config, overrides, computed) as PolicySettingValues[K];
  return {
    minAccuracy: value('minAccuracy'),
    accuracyNoiseBand: value('accuracyNoiseBand'),
    accuracyShrinkK: value('accuracyShrinkK'),
    frontierMinAccuracyDelta: value('frontierMinAccuracyDelta'),
    productionTokenProfile: value('productionTokenProfile'),
    switchHorizonTurns: value('switchHorizonTurns'),
    switchCostFactor: value('switchCostFactor'),
    bestAccuracySwitchThreshold: value('bestAccuracySwitchThreshold'),
    lowConfidenceThreshold: value('lowConfidenceThreshold'),
    classifierRepetitions: value('classifierRepetitions'),
    deciderRepetitions: value('deciderRepetitions'),
    classifierMaxP95LatencyMs: value('classifierMaxP95LatencyMs'),
  } satisfies Record<PolicySettingKey, PolicySettingValue>;
}

/**
 * Production auto-request usage used to derive the token profile and the
 * switch horizon. Computed by the web app from Postgres `microdollar_usage`
 * and read by the benchmark worker's daily re-evaluation.
 */
export const ProductionAutoMetricsSchema = z.object({
  windowHours: z.number().int().positive(),
  sampleRequests: z.number().int().nonnegative(),
  uncachedInputTokens: z.number().nonnegative(),
  cachedInputTokens: z.number().nonnegative(),
  medianTurnsPerSession: z.number().positive().nullable(),
});
export type ProductionAutoMetrics = z.infer<typeof ProductionAutoMetricsSchema>;

export const ProductionAutoMetricsResponseSchema = z.object({
  metrics: ProductionAutoMetricsSchema.nullable(),
});
export type ProductionAutoMetricsResponse = z.infer<typeof ProductionAutoMetricsResponseSchema>;
