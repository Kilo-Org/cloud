import {
  SecretUnavailableError,
  workerSecretsFor,
  type BundleBinding,
  type SecretsExecutionContext,
} from '@kilocode/secrets-client';
import { brokerProofFromEnv, type BundleResult, type OkBundle } from '@kilocode/sts-contracts';
import { z } from 'zod';
import type { UtsConfig } from './env';
import { UTS_SECRET_NAMES, type UtsSecretName } from './secret-names';

export { UTS_SECRET_NAMES, type UtsSecretName };

const SECRET_NAMES: ReadonlySet<string> = new Set(UTS_SECRET_NAMES);

export function isUtsSecretName(name: string): name is UtsSecretName {
  return SECRET_NAMES.has(name);
}

/**
 * Names only the development local bundle (`UTS_LOCAL_SECRETS`) carries: the Play Integrity
 * service account key of the local stand-in. No STS policy grants them, so production never
 * requests or reads them; production Play Integrity uses the `PLAY_INTEGRITY_GCP` binding.
 */
export const DEV_ONLY_UTS_SECRET_NAMES = ['ATTEST_PLAY_INTEGRITY_SERVICE_ACCOUNT_KEY'] as const;
export type DevOnlyUtsSecretName = (typeof DEV_ONLY_UTS_SECRET_NAMES)[number];

/** Every name the development local bundle can hold. */
const LOCAL_SECRET_NAMES = [...UTS_SECRET_NAMES, ...DEV_ONLY_UTS_SECRET_NAMES] as const;
type BundleSecretName = (typeof LOCAL_SECRET_NAMES)[number];

/** The values the bundle holds; a name it holds no value for is absent. */
export type UtsSecretValues = Readonly<Partial<Record<BundleSecretName, string>>>;

/**
 * What the readers get. `read`: the bundle answered; a name it holds no value for is absent, and
 * the method that needs it is `off` or `misconfigured`. STS refusing the `uts` workload, or a
 * missing `STS` binding, reads as no values at all: a deploy or policy error that no retry fixes.
 * `unavailable`: STS gave no usable bundle (no copy yet, or the held copy is past the 24 hour stale
 * limit); the methods that need a secret answer 503 and a retry may succeed. No reader ever falls
 * back to the legacy Worker secrets, which stay set until they are deleted.
 */
export type UtsSecrets =
  | { status: 'read'; values: UtsSecretValues; stale?: true }
  | { status: 'unavailable' };

export type SecretsEnv = {
  /** The STS secrets broker for the `uts` runtime bundle. */
  STS?: BundleBinding;
  /**
   * This Worker's per-workload `SecretsBroker` caller HMAC key (caller `uts`), held as its own
   * Worker secret. Required when calling the broker.
   */
  STS_BROKER_CALLER_HMAC_KEY?: string;
  /**
   * The DO RPC HMAC keys (`src/dos/rpc-auth.ts`) as plain Worker secrets. A valid direct value
   * wins over the STS bundle and needs no bundle read; a malformed direct value fails closed.
   * Absent until provisioned with `wrangler secret put`; the bundle then stays the source.
   */
  UTS_DO_RPC_HMAC_KEY?: string;
  UTS_DO_RPC_HMAC_KEY_PREVIOUS?: string;
  /**
   * Development only: the local bundle as a JSON object of secret names to values, read in place
   * of an unbound `STS` (`bundleBinding`). Production never reads it.
   */
  UTS_LOCAL_SECRETS?: string;
};

/** The bundle client other UTS modules read through; one per binding, shared with every reader. */
export { workerSecretsFor as stsSecrets };

/** A development-only stand-in with a separate namespace for each workload's fixture. */
export function localSecretBundle(setting: string, workload: string, names: readonly string[]) {
  const schema = z.partialRecord(z.enum(names), z.string().min(1));
  const bindings = new Map<string, BundleBinding>();
  return (json: string): BundleBinding => {
    const held = bindings.get(json);
    if (held !== undefined) return held;
    let parsed: unknown;
    try {
      parsed = JSON.parse(json);
    } catch {
      // The parser's message can quote a secret value.
      throw new Error(`${setting} is not JSON`);
    }
    const result = schema.safeParse(parsed);
    if (!result.success) {
      throw new Error(`${setting} is invalid: ${z.prettifyError(result.error)}`);
    }
    const secrets: OkBundle['secrets'] = {};
    for (const [name, value] of Object.entries(result.data)) {
      if (value !== undefined) secrets[name] = { value, version: 1 };
    }
    const bundle: BundleResult = {
      status: 'ok',
      workload,
      environment: 'development',
      etag: `"${crypto.randomUUID().replaceAll('-', '')}"`,
      stale: false,
      fetchedAt: new Date().toISOString(),
      secrets,
      missing: [],
    };
    const binding: BundleBinding = { getBundle: async () => bundle };
    bindings.set(json, binding);
    return binding;
  };
}

const localBinding = localSecretBundle('UTS_LOCAL_SECRETS', 'uts', LOCAL_SECRET_NAMES);

/**
 * The binding the UTS bundle comes from and the names read from it: `STS` with the policy names,
 * or in development without it the local bundle of `UTS_LOCAL_SECRETS` with the development-only
 * names too. Undefined only when production has no `STS` binding.
 */
function bundleSource(
  env: SecretsEnv,
  config: Pick<UtsConfig, 'environment'>
): { binding: BundleBinding; names: readonly BundleSecretName[] } | undefined {
  if (env.STS !== undefined) return { binding: env.STS, names: UTS_SECRET_NAMES };
  if (config.environment !== 'development') return undefined;
  return { binding: localBinding(env.UTS_LOCAL_SECRETS ?? '{}'), names: LOCAL_SECRET_NAMES };
}

/** The bundle version this isolate logged last; a new version or staleness logs again. */
let loggedBundle: string | null = null;

/**
 * One `uts.secrets.read` line per isolate, bundle version and staleness. Names only: `absent`
 * lists the names the bundle holds no value for, `empty` the names it holds an empty value for
 * (a manager placeholder); the readers treat both as unset.
 */
function logRead(
  fields: { stale: boolean; fetched_at: string },
  names: readonly BundleSecretName[],
  values: UtsSecretValues
): void {
  console.log(
    JSON.stringify({
      event: 'uts.secrets.read',
      source: 'sts',
      ...fields,
      absent: names.filter(name => values[name] === undefined),
      empty: names.filter(name => values[name]?.trim() === ''),
    })
  );
}

function logUnavailable(reason: string): void {
  console.error(JSON.stringify({ event: 'uts.secrets.unavailable', source: 'sts', reason }));
}

const NO_VALUES: UtsSecretValues = {};

/** Selects the requested names from the values of one bundle version. */
function utsValues(
  names: readonly BundleSecretName[],
  values: Readonly<Partial<Record<string, string>>>
): UtsSecretValues {
  const selected: Partial<Record<BundleSecretName, string>> = {};
  for (const name of names) {
    if (Object.hasOwn(values, name)) selected[name] = values[name];
  }
  return selected;
}

/**
 * Reads every UTS secret from the UTS bundle. `ctx` belongs to the invocation doing the read: a
 * bundle revalidation it starts runs under that invocation's `waitUntil`. The client's rules hold:
 * one bundle per isolate, a background revalidation after 4 minutes, a wait for the bundle only on
 * a cold isolate or past the 5 minute cache life, and the held copy served for up to 24 hours while
 * STS fails. Metadata and values come from one bundle version, so a revalidation between them
 * cannot mix two versions.
 */
export async function readUtsSecrets(
  env: SecretsEnv,
  config: Pick<UtsConfig, 'environment'>,
  ctx: SecretsExecutionContext
): Promise<UtsSecrets> {
  const source = bundleSource(env, config);
  if (source === undefined) {
    logUnavailable('not_bound');
    return { status: 'read', values: NO_VALUES };
  }
  const client = workerSecretsFor(source.binding, {
    brokerProof: brokerProofFromEnv(env, 'uts', config.environment),
  });
  try {
    const read = await client.getMany(source.names, ctx);
    const values = utsValues(source.names, read.values);
    const version = `${read.etag}|${String(read.stale)}`;
    if (loggedBundle !== version) {
      loggedBundle = version;
      logRead({ stale: read.stale, fetched_at: read.fetchedAt }, source.names, values);
    }
    return { status: 'read', values, ...(read.stale ? { stale: true } : {}) };
  } catch (error) {
    if (!(error instanceof SecretUnavailableError)) throw error;
    logUnavailable(error.reason);
    return error.retryable ? { status: 'unavailable' } : { status: 'read', values: NO_VALUES };
  }
}

/** True when both reads hold the same values, so a reader parsed from one fits the other. */
export function sameSecrets(a: UtsSecrets, b: UtsSecrets): boolean {
  if (a.status === 'unavailable' || b.status === 'unavailable') return a.status === b.status;
  if (a.values === b.values) return true;
  return LOCAL_SECRET_NAMES.every(name => a.values[name] === b.values[name]);
}

/**
 * The secrets of one request, read on first use and shared by every later use in that request, so
 * a route that needs no secret never waits for STS.
 */
export function requestSecrets(
  env: SecretsEnv,
  config: Pick<UtsConfig, 'environment'>,
  ctx: SecretsExecutionContext
): () => Promise<UtsSecrets> {
  let read: Promise<UtsSecrets> | null = null;
  return () => {
    read ??= readUtsSecrets(env, config, ctx);
    return read;
  };
}
