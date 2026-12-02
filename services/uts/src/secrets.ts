import {
  SecretUnavailableError,
  createWorkerSecrets,
  type BundleBinding,
  type Secrets,
  type SecretsExecutionContext,
} from '@kilocode/secrets-client';
import type { BundleResult } from '@kilocode/sts-contracts';
import { z } from 'zod';
import type { UtsConfig } from './env';

/**
 * Every runtime secret the sign-in, device grant, mail and attestation readers use, by its STS
 * bundle name (manager folder `/workloads/uts`, policy `services/sts/policy/uts.yaml`).
 * `UTS_HYPERDRIVE_SWITCH_TOKEN` is not here: only the rotation job reads it (src/rotation/secrets.ts).
 */
export const UTS_SECRET_NAMES = [
  'DEVICE_USER_CODE_KEY',
  'SIGNIN_EMAIL_HASH_KEY',
  'SIGNIN_GOOGLE_CLIENT_SECRET',
  'SIGNIN_OPENAI_CLIENT_SECRET',
  'SIGNIN_ANACONDA_CLIENT_SECRET',
  'SIGNIN_GITHUB_CLIENT_SECRET',
  'SIGNIN_GITLAB_CLIENT_SECRET',
  'SIGNIN_DISCORD_CLIENT_SECRET',
  'SIGNIN_LINKEDIN_CLIENT_SECRET',
  'SIGNIN_APPLE_PRIVATE_KEY',
  'SIGNIN_ANTHROPIC_ASSERTION_PRIVATE_KEY',
  'SIGNIN_WORKOS_API_KEY',
  'UTS_MAILGUN_SENDING_KEY',
  'UTS_TURNSTILE_SECRET_KEY',
  'ATTEST_PLAY_INTEGRITY_SERVICE_ACCOUNT_KEY',
  'UTS_RUNTIME_DELEGATION_PEPPER',
] as const;

export type UtsSecretName = (typeof UTS_SECRET_NAMES)[number];

const SECRET_NAMES: ReadonlySet<string> = new Set(UTS_SECRET_NAMES);

export function isUtsSecretName(name: string): name is UtsSecretName {
  return SECRET_NAMES.has(name);
}

/** The rotation job's one secret in the UTS bundle (src/rotation/secrets.ts). */
export const SWITCH_TOKEN_NAME = 'UTS_HYPERDRIVE_SWITCH_TOKEN';

/** The values the bundle holds; a name it holds no value for is absent. */
export type UtsSecretValues = Readonly<Partial<Record<UtsSecretName, string>>>;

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
  /**
   * The STS secrets broker, bound as caller `uts`. It delivers the UTS bundle: the runtime secrets
   * and the rotation job's switch token.
   */
  STS?: BundleBinding;
  /**
   * Development only: the local bundle as a JSON object of secret names to values, read in place
   * of an unbound `STS` (`bundleBinding`). Staging and production never read it.
   */
  UTS_LOCAL_SECRETS?: string;
};

/** One bundle client per binding, so one bundle per isolate across requests and the rotation job. */
const stsClients = new WeakMap<BundleBinding, Secrets>();

export function stsSecrets(binding: BundleBinding): Secrets {
  let client = stsClients.get(binding);
  if (client === undefined) {
    client = createWorkerSecrets(binding);
    stsClients.set(binding, client);
  }
  return client;
}

/** The names a local bundle may hold; any other name refuses it. */
const LocalSecretsSchema = z.partialRecord(
  z.enum([...UTS_SECRET_NAMES, SWITCH_TOKEN_NAME]),
  z.string().min(1)
);

/** One local stand-in binding per `UTS_LOCAL_SECRETS` value, so one bundle client per isolate. */
const localBindings = new Map<string, BundleBinding>();

/**
 * A stand-in for the STS binding that always answers the bundle `UTS_LOCAL_SECRETS` holds, so a
 * development run reads its secrets through the same bundle client as staging and production.
 * Unset reads as an empty bundle; a value that is not a JSON object of known names to non-empty
 * strings throws, naming the var.
 */
function localBinding(json: string): BundleBinding {
  let binding = localBindings.get(json);
  if (binding === undefined) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(json);
    } catch {
      // No cause: the parser's message quotes part of the input, which may be a secret value.
      throw new Error('UTS_LOCAL_SECRETS is not JSON');
    }
    const result = LocalSecretsSchema.safeParse(parsed);
    if (!result.success) {
      throw new Error(`UTS_LOCAL_SECRETS is invalid: ${z.prettifyError(result.error)}`);
    }
    const bundle: BundleResult = {
      status: 'ok',
      workload: 'uts',
      environment: 'staging',
      // A new version per value, so each local bundle logs its own `uts.secrets.read` line.
      etag: `"${crypto.randomUUID().replaceAll('-', '')}"`,
      stale: false,
      fetchedAt: new Date().toISOString(),
      secrets: Object.fromEntries(
        Object.entries(result.data).map(([name, value]) => [name, { value, version: 1 }])
      ),
      missing: [],
    };
    binding = { getBundle: async () => bundle };
    localBindings.set(json, binding);
  }
  return binding;
}

/**
 * The binding the UTS bundle comes from: `STS`, or in development without it the local bundle of
 * `UTS_LOCAL_SECRETS`. Undefined only when staging or production has no `STS` binding.
 */
export function bundleBinding(
  env: SecretsEnv,
  config: Pick<UtsConfig, 'environment'>
): BundleBinding | undefined {
  if (env.STS !== undefined || config.environment !== 'development') return env.STS;
  return localBinding(env.UTS_LOCAL_SECRETS ?? '{}');
}

/** The bundle version this isolate logged last; a new version or staleness logs again. */
let loggedBundle: string | null = null;

/**
 * One `uts.secrets.read` line per isolate, bundle version and staleness. Names only: `absent`
 * lists the names the bundle holds no value for, `empty` the names it holds an empty value for
 * (a manager placeholder); the readers treat both as unset.
 */
function logRead(fields: { stale: boolean; fetched_at: string }, values: UtsSecretValues): void {
  console.log(
    JSON.stringify({
      event: 'uts.secrets.read',
      source: 'sts',
      ...fields,
      absent: UTS_SECRET_NAMES.filter(name => values[name] === undefined),
      empty: UTS_SECRET_NAMES.filter(name => values[name]?.trim() === ''),
    })
  );
}

function logUnavailable(reason: string): void {
  console.error(JSON.stringify({ event: 'uts.secrets.unavailable', source: 'sts', reason }));
}

const NO_VALUES: UtsSecretValues = {};

async function bundleValues(
  client: Secrets,
  ctx: SecretsExecutionContext
): Promise<UtsSecretValues> {
  const values: Partial<Record<UtsSecretName, string>> = {};
  for (const name of UTS_SECRET_NAMES) {
    try {
      values[name] = await client.get(name, ctx);
    } catch (error) {
      // A name the policy does not grant or the manager holds no value for is an unset secret.
      const unset =
        error instanceof SecretUnavailableError &&
        (error.reason === 'missing' || error.reason === 'not_granted');
      if (!unset) throw error;
    }
  }
  return values;
}

/**
 * Reads every UTS secret from the UTS bundle. `ctx` belongs to the invocation doing the read: a
 * bundle revalidation it starts runs under that invocation's `waitUntil`. The client's rules hold:
 * one bundle per isolate, a background revalidation after 4 minutes, a wait for the bundle only on
 * a cold isolate or past the 5 minute cache life, and the held copy served for up to 24 hours while
 * STS fails.
 */
export async function readUtsSecrets(
  env: SecretsEnv,
  config: Pick<UtsConfig, 'environment'>,
  ctx: SecretsExecutionContext
): Promise<UtsSecrets> {
  const binding = bundleBinding(env, config);
  if (binding === undefined) {
    logUnavailable('not_bound');
    return { status: 'read', values: NO_VALUES };
  }
  const client = stsSecrets(binding);
  try {
    const snapshot = await client.snapshot(ctx);
    const values = await bundleValues(client, ctx);
    const version = `${snapshot.etag}|${String(snapshot.stale)}`;
    if (loggedBundle !== version) {
      loggedBundle = version;
      logRead({ stale: snapshot.stale, fetched_at: snapshot.fetchedAt }, values);
    }
    return { status: 'read', values, ...(snapshot.stale ? { stale: true } : {}) };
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
  return UTS_SECRET_NAMES.every(name => a.values[name] === b.values[name]);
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
