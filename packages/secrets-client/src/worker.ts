import {
  brokerProofFromEnv,
  BundleResultSchema,
  parseWorkerEnvironment,
  requireWorkerEnvironment,
  StsTransportError,
  mintBrokerProof,
  parseRpcResult,
  validateBrokerProofOptions,
  WORKER_ENV_ERROR_MESSAGE,
  WORKER_POLICY_SECRETS,
  type BrokerProofEnv,
  type BrokerProofOptions,
  type BundleRequest,
  type BundleResult,
  type WorkerPolicySecretName,
  type WorkerPolicyWorkload,
} from '@kilocode/sts-contracts';
import { createSecrets } from './client';
import { SecretUnavailableError, type SecretUnavailableReason } from './errors';
import type { Secrets, SecretsExecutionContext } from './types';

export {
  brokerProofFromEnv,
  parseWorkerEnvironment,
  requireWorkerEnvironment,
  WORKER_ENV_ERROR_MESSAGE,
};
export type { BrokerProofEnv, BrokerProofOptions };

/**
 * The proof settings a Worker service reads from its deployment's environment selector. Only an
 * explicit `development` selector names the development STS environment; every other value,
 * absent included, names production.
 */
export function workerBrokerProofFromEnv(
  env: BrokerProofEnv,
  caller: string,
  selector: string | undefined
): BrokerProofOptions {
  return brokerProofFromEnv(env, caller, selector === 'development' ? 'development' : 'production');
}

/**
 * A Worker's broker proof builder bound to its caller name and environment selector. The
 * selector defaults to production for a Worker that always resolves the production environment.
 */
export function createWorkerBrokerProof<TEnv extends BrokerProofEnv>(
  caller: string,
  selector: (env: TEnv) => string | undefined = () => 'production'
): (env: TEnv) => BrokerProofOptions {
  return env => workerBrokerProofFromEnv(env, caller, selector(env));
}

/**
 * The per-workload broker caller proof every call carries toward STS. Malformed settings throw at
 * construction.
 */
export type WorkerSecretsOptions = { brokerProof: BrokerProofOptions };

/** Binding overrides for a workload's policy secrets; an omitted secret maps to its own name. */
export type WorkerSecretBindingsOverrides<W extends WorkerPolicyWorkload> = Partial<
  Record<WorkerPolicySecretName<W>, string>
>;

/** Options for building a Worker's canonical secret name -> deployment binding map. */
export type WorkerSecretBindingsOptions<
  W extends WorkerPolicyWorkload,
  TOverrides extends WorkerSecretBindingsOverrides<W> = WorkerSecretBindingsOverrides<W>,
  TLocal extends Record<string, string> = Record<never, string>,
> = {
  /** Binding overrides for policy-granted secrets. */
  bindings?: TOverrides;
  /** Non-production-only secrets the policy does not grant, with their deployment bindings. */
  localOnly?: TLocal;
};

/** The frozen binding map: policy secrets (identity or overridden) plus local-only entries. */
export type WorkerSecretBindings<
  W extends WorkerPolicyWorkload,
  TOverrides extends WorkerSecretBindingsOverrides<W>,
  TLocal extends Record<string, string>,
> = Readonly<
  {
    [K in Exclude<WorkerPolicySecretName<W>, keyof TLocal>]: K extends keyof TOverrides
      ? undefined extends TOverrides[K]
        ? Exclude<TOverrides[K], undefined> | K
        : TOverrides[K]
      : K;
  } & TLocal
>;

/**
 * Builds a frozen secret name -> deployment binding map from the compiled policy manifest for
 * `workload`. Every policy secret maps to its own name unless `options.bindings` overrides it;
 * `options.localOnly` merges in secrets read only by local profiles. The policy YAML files remain
 * the single source of truth.
 */
export function workerSecretBindings<
  W extends WorkerPolicyWorkload,
  const TOverrides extends WorkerSecretBindingsOverrides<W> = Record<never, string>,
  const TLocal extends Record<string, string> = Record<never, string>,
>(
  workload: W,
  options: WorkerSecretBindingsOptions<W, TOverrides, TLocal> = {}
): WorkerSecretBindings<W, TOverrides, TLocal> {
  const overrides = (options.bindings ?? {}) as Record<string, string>;
  const bindings: Record<string, string> = {};
  for (const name of WORKER_POLICY_SECRETS[workload]) {
    bindings[name] = overrides[name] ?? name;
  }
  for (const [name, binding] of Object.entries(
    (options.localOnly ?? {}) as Record<string, string>
  )) {
    bindings[name] = binding;
  }
  return Object.freeze(bindings) as WorkerSecretBindings<W, TOverrides, TLocal>;
}

/**
 * The STS entrypoint as a consumer's service binding exposes it. A Worker binds the class as
 * `{ binding: "STS", service: "sts", entrypoint: "SecretsBroker", props: { caller } }`.
 */
export type BundleBinding = {
  getBundle(request: BundleRequest, proof: string): Promise<BundleResult>;
};

/** One bundle client per binding, so one bundle per isolate across every request that reads it. */
const clients = new WeakMap<BundleBinding, Secrets>();
/** The proof settings each pooled client was built with, to refuse a mismatched second call. */
const proofByBinding = new WeakMap<BundleBinding, BrokerProofOptions>();

function sameBrokerProof(held: BrokerProofOptions | undefined, next: BrokerProofOptions): boolean {
  if (held === undefined) return false;
  return (
    held.key === next.key && held.caller === next.caller && held.environment === next.environment
  );
}

/** Reads the workload's whole bundle over the account-internal service binding. */
export function createWorkerSecrets(
  binding: BundleBinding,
  options: WorkerSecretsOptions
): Secrets {
  const brokerProof = validateBrokerProofOptions(options.brokerProof);
  return createSecrets(async request => {
    // A fresh proof per RPC call: it binds a 30-second bucket, so it is minted here, never cached.
    const raw = await binding.getBundle(request, await mintBrokerProof(brokerProof, 'getBundle'));
    // The binding answers raw data, so this boundary validates it once and disposes the RPC
    // result in the same step; the client then consumes the validated result without parsing
    // it a second time. A malformed answer (null included) is a contract breach here, never a
    // raw TypeError from reading its disposer.
    // https://developers.cloudflare.com/workers/runtime-apis/rpc/lifecycle/
    const parsed = parseRpcResult(
      raw,
      BundleResultSchema,
      'STS answered a result that does not match the bundle contract'
    );
    if (!parsed.ok) {
      throw new StsTransportError('malformed_response', parsed.message, { cause: parsed.error });
    }
    return { result: parsed.data };
  });
}

/** A Secrets Store binding, or the plain Worker secret, which arrives as its own string. */
export type LegacySecretValue = string | { get(): Promise<string> };

/** Where a Worker's secrets come from: its Secrets Store bindings, or the STS bundle. */
export type SecretsSource = 'secrets-store' | 'sts';

/** The selector variables a deployment carries; a Worker reads only the ones it binds. */
export type SecretsSourceEnv = {
  ENVIRONMENT?: string;
  WORKER_ENV?: string;
  SECRETS_SOURCE?: string;
};

function validSecretsSource(value: string | undefined): SecretsSource | undefined {
  return value === 'secrets-store' || value === 'sts' ? value : undefined;
}

/**
 * The source a deployment's selector variables fix, or `undefined` when they name no source.
 * Production always reads the bundle. `WORKER_ENV=development` reads the store when
 * `SECRETS_SOURCE` is absent and validates an explicit value, refusing anything but `sts` or
 * `secrets-store`; any other `WORKER_ENV` value refuses. `ENVIRONMENT=development` decides the
 * same way, and any other `ENVIRONMENT` value decides only through a valid selector. Callers
 * fail closed on `undefined`.
 */
export function secretsSource(env: SecretsSourceEnv): SecretsSource | undefined {
  if (env.WORKER_ENV !== undefined) {
    const workerEnv = parseWorkerEnvironment(env.WORKER_ENV);
    if (workerEnv === undefined) return undefined;
    if (workerEnv === 'production') return 'sts';
    return env.SECRETS_SOURCE === undefined
      ? 'secrets-store'
      : validSecretsSource(env.SECRETS_SOURCE);
  }
  if (env.ENVIRONMENT === 'production') return 'sts';
  if (env.ENVIRONMENT === 'development') {
    return env.SECRETS_SOURCE === undefined
      ? 'secrets-store'
      : validSecretsSource(env.SECRETS_SOURCE);
  }
  return validSecretsSource(env.SECRETS_SOURCE);
}

/**
 * Reads one legacy binding by name and returns it as stored, empty included, so every caller
 * keeps its own empty-value handling. A missing binding refuses the read.
 */
export async function readLegacyBinding<N extends string>(
  env: Readonly<Partial<Record<N, LegacySecretValue | undefined>>>,
  name: N
): Promise<string> {
  const value = env[name];
  if (value === undefined) {
    throw new Error(`${name} is not configured`);
  }
  return typeof value === 'string' ? value : value.get();
}

/** The once-per-isolate marker a Worker logs on its first non-empty STS value. */
export type StsSourceReadMarker = {
  record(value: string): void;
  resetForTest(): void;
};

/**
 * A module-scoped marker that calls `log` once, on the first non-empty STS value only. An empty
 * value never latches it, so a later non-empty read still logs; the writer receives no value.
 */
export function createStsSourceReadMarker(log: () => void): StsSourceReadMarker {
  let logged = false;
  return {
    record(value: string): void {
      if (logged || value === '') return;
      logged = true;
      log();
    },
    resetForTest(): void {
      logged = false;
    },
  };
}

/** The fixed labels a secret read refusal maps to; never error text or a secret value. */
export type SecretRefusalLabel =
  | 'unsupported_environment'
  | 'binding_missing'
  | SecretUnavailableReason
  | 'read_failed';

const REFUSAL_LABELS: Record<SecretUnavailableReason, SecretRefusalLabel> = {
  missing: 'missing',
  not_granted: 'not_granted',
  denied: 'denied',
  unavailable: 'unavailable',
};

/** The fixed label a secret read error maps to, `read_failed` when it carries no typed reason. */
export function mapSecretReadFailure(error: unknown): SecretRefusalLabel {
  return error instanceof SecretUnavailableError && Object.hasOwn(REFUSAL_LABELS, error.reason)
    ? REFUSAL_LABELS[error.reason]
    : 'read_failed';
}

/**
 * The fixed refusal label for a read under `source` and `hasBinding`: an unsupported environment
 * names no source, a selected source without its binding is `binding_missing`, otherwise the error
 * maps through `mapSecretReadFailure`.
 */
export function secretRefusalLabel(
  source: SecretsSource | undefined,
  hasBinding: boolean,
  error: unknown
): SecretRefusalLabel {
  if (source === undefined) return 'unsupported_environment';
  if (!hasBinding) return 'binding_missing';
  return mapSecretReadFailure(error);
}

/** The per-worker configuration a legacy-versus-STS secret reader fixes. */
export type WorkerSecretReaderOptions<
  TEnv extends { STS?: BundleBinding },
  TName extends string,
> = {
  source: (env: TEnv) => SecretsSource | undefined;
  unsupportedSourceMessage: string;
  /** The legacy binding name for a canonical secret name. */
  bindingName: (name: TName) => string;
  brokerProof: (env: TEnv) => BrokerProofOptions;
  /** Explicit error for an STS read without its binding; the STS client's message otherwise. */
  missingStsBindingMessage?: string;
  /** Custom legacy read; defaults to `readLegacyBinding` by `bindingName`. */
  readLegacy?: (env: TEnv, bindingName: string) => Promise<string>;
  /** Guard before an STS read (for example a name only the legacy source serves). */
  refuseSts?: (name: TName) => void;
  onStsValue?: (value: string) => void;
};

/**
 * Builds a Worker secret reader that selects the legacy binding or the STS bundle from `source`.
 * The caller's error messages, binding mapping and optional STS hooks keep each Worker's contract.
 */
export function createWorkerSecretReader<
  TEnv extends { STS?: BundleBinding },
  TName extends string,
>(
  options: WorkerSecretReaderOptions<TEnv, TName>
): (env: TEnv, name: TName, ctx?: SecretsExecutionContext) => Promise<string> {
  return async (env, name, ctx) => {
    const source = options.source(env);
    if (source === undefined) throw new Error(options.unsupportedSourceMessage);
    if (source === 'secrets-store') {
      const bindingName = options.bindingName(name);
      if (options.readLegacy !== undefined) return options.readLegacy(env, bindingName);
      return readLegacyBinding(
        env as unknown as Readonly<Partial<Record<string, LegacySecretValue | undefined>>>,
        bindingName
      );
    }
    options.refuseSts?.(name);
    const binding = env.STS;
    if (binding === undefined && options.missingStsBindingMessage !== undefined) {
      throw new Error(options.missingStsBindingMessage);
    }
    const value = await workerSecretsFor(binding, { brokerProof: options.brokerProof(env) }).get(
      name,
      ctx
    );
    options.onStsValue?.(value);
    return value;
  };
}

/**
 * The one client for `binding`, created on first use. A Worker without the binding cannot read
 * the bundle; that is a deploy error, not a retryable failure.
 */
export function workerSecretsFor(
  binding: BundleBinding | undefined,
  options: WorkerSecretsOptions
): Secrets {
  if (binding === undefined) {
    throw new Error('Cannot read secrets: the STS service binding is missing');
  }
  let client = clients.get(binding);
  if (client === undefined) {
    client = createWorkerSecrets(binding, options);
    clients.set(binding, client);
    proofByBinding.set(binding, options.brokerProof);
  } else if (!sameBrokerProof(proofByBinding.get(binding), options.brokerProof)) {
    throw new Error('workerSecretsFor called with mismatched broker proof options for one binding');
  }
  return client;
}
