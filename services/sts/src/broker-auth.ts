import {
  BrokerCallerKeySchema,
  WorkloadNameSchema,
  verifyBrokerCallerProof,
  type BrokerMethod,
  type StsEnvironment,
} from '@kilocode/sts-contracts';
import { z } from 'zod';
import type { Env, StsConfig } from './env';

type BrokerCallerConfig =
  | { kind: 'malformed' }
  | {
      kind: 'configured';
      keys: ReadonlyMap<string, readonly string[]>;
      malformedWorkloads: ReadonlySet<string>;
    };

type BrokerCallerVerdict = { mode: 'verified' } | { mode: 'local' } | { mode: 'refused' };

const CallerKeysSchema = z.union([
  BrokerCallerKeySchema.transform(key => [key]),
  z.array(BrokerCallerKeySchema).min(1).max(2),
]);

let warnedInvalidConfig = false;
const warnedMalformedWorkloads = new Set<string>();
let cachedRawKeys: string | undefined;
let cachedConfig: BrokerCallerConfig | undefined;

function logInvalidConfig(): void {
  if (!warnedInvalidConfig) {
    warnedInvalidConfig = true;
    console.error('sts: broker caller keys are missing or unusable; refusing every call', {
      event: 'sts.broker.caller_key_invalid',
    });
  }
}

function logMalformedWorkload(
  caller: string,
  method: BrokerMethod,
  environment: StsEnvironment
): void {
  if (!warnedMalformedWorkloads.has(caller)) {
    warnedMalformedWorkloads.add(caller);
    console.error('sts: broker caller key entry is malformed; refusing that workload', {
      event: 'sts.broker.caller_key_invalid',
      caller,
      method,
      environment,
    });
  }
}

function parseBrokerCallerConfig(rawKeys: string): BrokerCallerConfig {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawKeys);
  } catch {
    return { kind: 'malformed' };
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return { kind: 'malformed' };
  }
  const keys = new Map<string, readonly string[]>();
  const malformedWorkloads = new Set<string>();
  for (const [workload, value] of Object.entries(parsed)) {
    if (!WorkloadNameSchema.safeParse(workload).success) return { kind: 'malformed' };
    const entry = CallerKeysSchema.safeParse(value);
    if (!entry.success) {
      malformedWorkloads.add(workload);
      continue;
    }
    keys.set(workload, entry.data);
  }
  return { kind: 'configured', keys, malformedWorkloads };
}

function brokerCallerConfig(rawKeys: string): BrokerCallerConfig {
  if (cachedRawKeys === rawKeys && cachedConfig !== undefined) {
    return cachedConfig;
  }
  const config = parseBrokerCallerConfig(rawKeys);
  cachedRawKeys = rawKeys;
  cachedConfig = config;
  warnedInvalidConfig = false;
  warnedMalformedWorkloads.clear();
  return config;
}

/** Verifies the proof before any caller policy, signer, bundle or ledger hop. */
export async function verifyBrokerCaller(
  env: Pick<Env, 'STS_BROKER_CALLER_HMAC_KEYS'>,
  config: Pick<StsConfig, 'environment' | 'issuer'>,
  method: BrokerMethod,
  caller: string,
  presented: unknown,
  nowMs: number = Date.now()
): Promise<BrokerCallerVerdict> {
  const { environment, issuer } = config;
  const rawKeys = env.STS_BROKER_CALLER_HMAC_KEYS;
  if (rawKeys === undefined) {
    if (environment === 'development') {
      const origin = issuer.replace(/\/+$/, '');
      if (
        origin === 'https://sts.sts-test.invalid' ||
        /^http:\/\/(?:localhost|127\.0\.0\.1)(?::\d+)?$/.test(origin)
      ) {
        return { mode: 'local' };
      }
    }
    logInvalidConfig();
    return { mode: 'refused' };
  }
  const parsed = brokerCallerConfig(rawKeys);
  if (parsed.kind === 'malformed') {
    logInvalidConfig();
    return { mode: 'refused' };
  }
  if (parsed.malformedWorkloads.has(caller)) {
    logMalformedWorkload(caller, method, environment);
    return { mode: 'refused' };
  }
  const keys = parsed.keys.get(caller);
  if (
    keys !== undefined &&
    (await verifyBrokerCallerProof(keys, method, environment, caller, presented, nowMs))
  ) {
    console.info('sts: broker caller proof verified', {
      event: 'sts.broker.caller_verified',
      caller,
      method,
      environment,
    });
    return { mode: 'verified' };
  }
  const reason =
    keys === undefined
      ? 'caller_unconfigured'
      : presented === undefined
        ? 'missing_proof'
        : 'invalid_proof';
  console.warn('sts: broker caller proof refused', {
    event: 'sts.broker.caller_refused',
    caller,
    method,
    environment,
    reason,
  });
  return { mode: 'refused' };
}
