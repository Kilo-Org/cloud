import { z } from 'zod';

/**
 * STS-delivered settings (decision M340): every STS-related switch is a non-secret setting in the
 * manager at `/workloads/<workload>/settings/<NAME>`, delivered in the workload's bundle to a client
 * that asks for it (`BundleRequest.settings`). One name means one meaning in every runtime.
 *
 * A reader never reads a setting directly; it calls `readSwitch` (`@kilocode/worker-utils` or
 * `@kilocode/web-shared`), which applies `resolveSwitch` below:
 * - `delivered`: the bundle's value;
 * - `absent` (the bundle loaded and holds no such setting): the switch's environment variable read
 *   exactly as its parser did before settings existed (`env` below), else the default;
 * - `unavailable` (no usable bundle): `onUnavailable`. `env` (sources only) reads the environment
 *   variable as for `absent`; `refuse` (senders and receivers) throws `SwitchUnavailableError`, so a
 *   delivered `sts` or `sts-only` never silently returns to a shared secret.
 */

export const SETTING_KINDS = ['source', 'sender', 'receiver'] as const;
export type SettingKind = (typeof SETTING_KINDS)[number];

/** What a reader does when no bundle is usable. */
export type SettingOnUnavailable = 'env' | 'refuse';

/** A setting value is a short enum string. */
export const SETTING_VALUE_MAX_LENGTH = 64;

/** A client that asks for settings revalidates its bundle this often (others keep 240 s). */
export const BUNDLE_SETTINGS_REVALIDATE_AFTER_SECONDS = 90;

/** Audit event types the refresher emits for settings (design section 8.3). */
export const STS_SETTING_CHANGED_EVENT = 'ai.kilo.sts.setting.changed';
export const STS_SETTING_REFUSED_EVENT = 'ai.kilo.sts.setting.refused';

/** Why STS dropped a manager settings entry from every delivery. */
export const SETTING_REFUSAL_REASONS = ['unknown_name', 'not_in_policy', 'invalid_value'] as const;
export type SettingRefusalReason = (typeof SETTING_REFUSAL_REASONS)[number];

/**
 * How the switch's environment variable read before settings existed, for the `absent` state:
 * - `name`: the variable;
 * - `empty`: whether `''` reads as unset or as an invalid value;
 * - `unset`: the registry default, or another switch read in its place (a route override that
 *   falls through to its Worker-wide switch);
 * - `invalid`: a value outside `values` either refuses (the parser sent or admitted nothing, or
 *   threw) or reads as one fixed value.
 */
type EnvRule<V extends string> = {
  name: string;
  empty: 'unset' | 'invalid';
  unset: { kind: 'default' } | { kind: 'fallback'; name: string };
  invalid: { kind: 'refuse' } | { kind: 'value'; value: V };
};

export type SettingSpec<V extends string = string> = {
  values: readonly [V, ...V[]];
  default: V;
  kind: SettingKind;
  onUnavailable: SettingOnUnavailable;
  env: EnvRule<V>;
};

/** Keeps each entry's literal values and checks that its default and env values are among them. */
function defineSetting<const V extends string>(spec: SettingSpec<V>): SettingSpec<V> {
  return spec;
}

const LEGACY_OR_STS = ['legacy', 'sts'] as const;
const LEGACY_DUAL_STS = ['legacy', 'dual', 'sts'] as const;
const CREDENTIAL_ACCEPT = ['disabled', 'legacy-only', 'legacy-and-sts', 'sts-only'] as const;

/** `legacy | sts`, unset or empty `legacy`, any other value sends nothing (`senderAuth`). */
function sender(name: string) {
  return defineSetting({
    values: LEGACY_OR_STS,
    default: 'legacy',
    kind: 'sender',
    onUnavailable: 'refuse',
    env: { name, empty: 'unset', unset: { kind: 'default' }, invalid: { kind: 'refuse' } },
  });
}

/** A receiver's closed accept set; unset or empty `legacy-only`, any other value refuses. */
function credentialAccept(name: string) {
  return defineSetting({
    values: CREDENTIAL_ACCEPT,
    default: 'legacy-only',
    kind: 'receiver',
    onUnavailable: 'refuse',
    env: { name, empty: 'unset', unset: { kind: 'default' }, invalid: { kind: 'refuse' } },
  });
}

/** Every registered name. A switch on main but not listed here is added with its reader PR. */
export const SETTING_NAMES = [
  'SECRETS_SOURCE',
  'VERCEL_SECRETS_SOURCE',
  'SECRETS_COMPARE_ENABLED',
  'SESSION_INGEST_SENDER_AUTH',
  'CODE_REVIEW_WORKER_SENDER_AUTH',
  'O11Y_API_METRICS_SENDER_AUTH',
  'O11Y_ALERTING_SENDER_AUTH',
  'WEB_INTERNAL_SENDER_AUTH',
  'SECURE_PROXY_SENDER_AUTH',
  'GLANCEABLE_SNAPSHOT_SENDER_AUTH',
  'BYOC_LOOKUP_SENDER_AUTH',
  'PR_REFRESH_SENDER_AUTH',
  'WEB_INTERNAL_AUTH',
  'USAGE_WRITER_AUTH',
  'USAGE_PUBLISHER_AUTH',
  'BOUNCER_CLIENT_AUTH',
  'USAGE_RECORD_AUTH',
  'ADMIN_CREDENTIAL_ACCEPT',
  'API_METRICS_CREDENTIAL_ACCEPT',
  'INTERNAL_CREDENTIAL_ACCEPT',
  'KILO_AI_GATEWAY_SECURE_PROXY_CREDENTIAL_ACCEPT',
  'STS_AUTH',
] as const;

export type SettingName = (typeof SETTING_NAMES)[number];

export const SETTINGS = {
  // Workers: `env.SECRETS_SOURCE ?? 'secrets-store'`; empty or another value refuses every read.
  SECRETS_SOURCE: defineSetting({
    values: ['secrets-store', 'sts'],
    default: 'secrets-store',
    kind: 'source',
    onUnavailable: 'env',
    env: {
      name: 'SECRETS_SOURCE',
      empty: 'invalid',
      unset: { kind: 'default' },
      invalid: { kind: 'refuse' },
    },
  }),
  // Vercel (`web`, `ai-gateway`): `SECRETS_SOURCE`, `env | sts`; empty or another value throws.
  VERCEL_SECRETS_SOURCE: defineSetting({
    values: ['env', 'sts'],
    default: 'env',
    kind: 'source',
    onUnavailable: 'env',
    env: {
      name: 'SECRETS_SOURCE',
      empty: 'invalid',
      unset: { kind: 'default' },
      invalid: { kind: 'refuse' },
    },
  }),
  // On only when exactly `'true'`; every other value, empty included, is off.
  SECRETS_COMPARE_ENABLED: defineSetting({
    values: ['false', 'true'],
    default: 'false',
    kind: 'source',
    onUnavailable: 'env',
    env: {
      name: 'SECRETS_COMPARE_ENABLED',
      empty: 'invalid',
      unset: { kind: 'default' },
      invalid: { kind: 'value', value: 'false' },
    },
  }),
  SESSION_INGEST_SENDER_AUTH: sender('SESSION_INGEST_SENDER_AUTH'),
  CODE_REVIEW_WORKER_SENDER_AUTH: sender('CODE_REVIEW_WORKER_SENDER_AUTH'),
  O11Y_API_METRICS_SENDER_AUTH: sender('O11Y_API_METRICS_SENDER_AUTH'),
  O11Y_ALERTING_SENDER_AUTH: sender('O11Y_ALERTING_SENDER_AUTH'),
  WEB_INTERNAL_SENDER_AUTH: sender('WEB_INTERNAL_SENDER_AUTH'),
  SECURE_PROXY_SENDER_AUTH: sender('SECURE_PROXY_SENDER_AUTH'),
  GLANCEABLE_SNAPSHOT_SENDER_AUTH: sender('GLANCEABLE_SNAPSHOT_SENDER_AUTH'),
  BYOC_LOOKUP_SENDER_AUTH: sender('BYOC_LOOKUP_SENDER_AUTH'),
  PR_REFRESH_SENDER_AUTH: sender('PR_REFRESH_SENDER_AUTH'),
  WEB_INTERNAL_AUTH: sender('WEB_INTERNAL_AUTH'),
  // `writerAuthMode` and `usagePublisherAuth`: unset or `legacy` is legacy; empty sends nothing.
  USAGE_WRITER_AUTH: defineSetting({
    ...sender('USAGE_WRITER_AUTH'),
    env: {
      name: 'USAGE_WRITER_AUTH',
      empty: 'invalid',
      unset: { kind: 'default' },
      invalid: { kind: 'refuse' },
    },
  }),
  USAGE_PUBLISHER_AUTH: defineSetting({
    ...sender('USAGE_PUBLISHER_AUTH'),
    env: {
      name: 'USAGE_PUBLISHER_AUTH',
      empty: 'invalid',
      unset: { kind: 'default' },
      invalid: { kind: 'refuse' },
    },
  }),
  // `bouncerClientAuthMode`: another value sends the legacy key alone (and counts a config miss).
  BOUNCER_CLIENT_AUTH: defineSetting({
    values: LEGACY_DUAL_STS,
    default: 'legacy',
    kind: 'sender',
    onUnavailable: 'refuse',
    env: {
      name: 'BOUNCER_CLIENT_AUTH',
      empty: 'unset',
      unset: { kind: 'default' },
      invalid: { kind: 'value', value: 'legacy' },
    },
  }),
  // `usageRecordAuthMode` (apps/web): unset or empty `legacy`; another value refuses.
  USAGE_RECORD_AUTH: defineSetting({
    values: LEGACY_DUAL_STS,
    default: 'legacy',
    kind: 'receiver',
    onUnavailable: 'refuse',
    env: {
      name: 'USAGE_RECORD_AUTH',
      empty: 'unset',
      unset: { kind: 'default' },
      invalid: { kind: 'refuse' },
    },
  }),
  ADMIN_CREDENTIAL_ACCEPT: credentialAccept('ADMIN_CREDENTIAL_ACCEPT'),
  // o11y's API-metrics write: unset or empty follows `ADMIN_CREDENTIAL_ACCEPT`.
  API_METRICS_CREDENTIAL_ACCEPT: defineSetting({
    ...credentialAccept('API_METRICS_CREDENTIAL_ACCEPT'),
    env: {
      name: 'API_METRICS_CREDENTIAL_ACCEPT',
      empty: 'unset',
      unset: { kind: 'fallback', name: 'ADMIN_CREDENTIAL_ACCEPT' },
      invalid: { kind: 'refuse' },
    },
  }),
  INTERNAL_CREDENTIAL_ACCEPT: credentialAccept('INTERNAL_CREDENTIAL_ACCEPT'),
  KILO_AI_GATEWAY_SECURE_PROXY_CREDENTIAL_ACCEPT: credentialAccept(
    'KILO_AI_GATEWAY_SECURE_PROXY_CREDENTIAL_ACCEPT'
  ),
  // Bouncer (Kilo-Org/bouncer `src/api-auth.ts`): unset or any other value runs as `legacy`.
  STS_AUTH: defineSetting({
    values: ['legacy', 'shadow', 'dual', 'sts'],
    default: 'legacy',
    kind: 'receiver',
    onUnavailable: 'refuse',
    env: {
      name: 'STS_AUTH',
      empty: 'invalid',
      unset: { kind: 'default' },
      invalid: { kind: 'value', value: 'legacy' },
    },
  }),
} as const satisfies Record<SettingName, SettingSpec>;

export type SettingValue<N extends SettingName> = (typeof SETTINGS)[N]['values'][number];

/** A registered name; policies list only these, so STS loads no policy with any other. */
export const SettingNameSchema = z.enum(SETTING_NAMES);

export function isSettingName(value: string): value is SettingName {
  return SettingNameSchema.safeParse(value).success;
}

/** True when `value` is one of the values `name` takes. */
export function isSettingValue<N extends SettingName>(
  name: N,
  value: string
): value is SettingValue<N> {
  const values: readonly string[] = SETTINGS[name].values;
  return values.includes(value);
}

/** The values one setting takes, as a schema. */
export function settingValueSchema<N extends SettingName>(name: N) {
  return z.custom<SettingValue<N>>(
    value => typeof value === 'string' && isSettingValue(name, value),
    { message: `not a value of ${name}` }
  );
}

/**
 * A setting name on the wire. The response accepts any well-formed name, so a client built before
 * a name was registered still parses the bundle; `setting()` checks the name and value it reads.
 */
export const SettingKeySchema = z.string().regex(/^[A-Z][A-Z0-9_]{0,63}$/);

/**
 * One setting the workload's policy lists. `unavailable`: STS holds an entry for it but no value it
 * may deliver (refused in the manager, unreadable in storage, or not confirmed for the stored
 * bundle), so a sender or receiver must refuse rather than fall back. A listed setting the manager
 * does not hold is left out of the map (`absent`).
 */
export const BundleSettingSchema = z.discriminatedUnion('state', [
  z.strictObject({
    state: z.literal('delivered'),
    value: z.string().min(1).max(SETTING_VALUE_MAX_LENGTH),
    version: z.number().int().nonnegative(),
  }),
  z.strictObject({ state: z.literal('unavailable') }),
]);
export type BundleSetting = z.infer<typeof BundleSettingSchema>;

/** What a client's `setting()` answers (design section 6). */
export type SettingRead<N extends SettingName> =
  | { state: 'delivered'; value: SettingValue<N>; version: number }
  | { state: 'absent' }
  | { state: 'unavailable' };

/**
 * `unavailable`: no usable bundle, under `refuse` (retryable: the caller answers a retryable failure
 * until a bundle loads). `invalid_env`: the bundle holds no such setting and the environment
 * variable holds a value the switch's parser refused before settings existed (not retryable: a
 * configuration error, answered as the reader answered it before).
 */
export type SwitchRefusal = 'unavailable' | 'invalid_env';

export class SwitchUnavailableError extends Error {
  readonly setting: SettingName;
  readonly reason: SwitchRefusal;
  readonly retryable: boolean;

  constructor(setting: SettingName, reason: SwitchRefusal) {
    super(
      reason === 'unavailable'
        ? `Switch ${setting} has no usable STS bundle; the call is refused until one loads`
        : `Switch ${setting} is not delivered and its environment variable holds an invalid value`
    );
    this.name = 'SwitchUnavailableError';
    this.setting = setting;
    this.reason = reason;
    this.retryable = reason === 'unavailable';
  }
}

/** The state a reader fell back from, logged once per isolate, name and state. */
export type SwitchFallbackState = 'absent' | 'unavailable';

export type SwitchSources = {
  /** The client's answer for one setting (`Secrets.setting`). */
  setting: <N extends SettingName>(name: N) => Promise<SettingRead<N>>;
  /** One environment variable as the deployment holds it. */
  env: (variable: string) => string | undefined;
  /** Called on every fallback; the readers log the first per name and state. */
  onFallback: (name: SettingName, state: SwitchFallbackState) => void;
};

type EnvDecision =
  | { kind: 'value'; value: string }
  | { kind: 'refuse' }
  | { kind: 'fallback'; name: string };

function envDecision(spec: SettingSpec, raw: string | undefined): EnvDecision {
  const rule = spec.env;
  if (raw === undefined || (raw === '' && rule.empty === 'unset')) {
    return rule.unset.kind === 'default'
      ? { kind: 'value', value: spec.default }
      : { kind: 'fallback', name: rule.unset.name };
  }
  if (spec.values.some(value => value === raw)) return { kind: 'value', value: raw };
  return rule.invalid.kind === 'refuse'
    ? { kind: 'refuse' }
    : { kind: 'value', value: rule.invalid.value };
}

async function switchFromEnv<N extends SettingName>(
  name: N,
  sources: SwitchSources
): Promise<SettingValue<N>> {
  const spec: SettingSpec = SETTINGS[name];
  const decision = envDecision(spec, sources.env(spec.env.name));
  let value: string;
  switch (decision.kind) {
    case 'refuse':
      throw new SwitchUnavailableError(name, 'invalid_env');
    case 'value':
      value = decision.value;
      break;
    case 'fallback': {
      if (!isSettingName(decision.name)) {
        throw new Error(`Switch ${name} falls back to unregistered ${decision.name}`);
      }
      value = await resolveSwitch(decision.name, sources);
      break;
    }
  }
  if (!isSettingValue(name, value)) {
    throw new Error(`Switch ${name} resolved to a value outside its registry entry`);
  }
  return value;
}

/** One switch, by the rules above (design section 6). */
export async function resolveSwitch<N extends SettingName>(
  name: N,
  sources: SwitchSources
): Promise<SettingValue<N>> {
  const read = await sources.setting(name);
  switch (read.state) {
    case 'delivered':
      return read.value;
    case 'absent':
      sources.onFallback(name, 'absent');
      return await switchFromEnv(name, sources);
    case 'unavailable':
      sources.onFallback(name, 'unavailable');
      if (SETTINGS[name].onUnavailable === 'env') return await switchFromEnv(name, sources);
      throw new SwitchUnavailableError(name, 'unavailable');
  }
}

/**
 * The `switch_fallback` marker: one log line per isolate, name and state, so a proof can see that a
 * reader fell back without a line per request. Each reader module holds one.
 */
export function switchFallbackMarker(
  log: (fields: {
    marker: 'switch_fallback';
    setting: SettingName;
    state: SwitchFallbackState;
  }) => void
): (name: SettingName, state: SwitchFallbackState) => void {
  const seen = new Set<string>();
  return (name, state) => {
    const key = `${name}:${state}`;
    if (seen.has(key)) return;
    seen.add(key);
    log({ marker: 'switch_fallback', setting: name, state });
  };
}
