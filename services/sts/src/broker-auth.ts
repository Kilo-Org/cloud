import {
  BrokerCallerKeySchema,
  WorkloadNameSchema,
  importBrokerCallerKey,
  matchBrokerCallerProofWithKeys,
  type BrokerCallerKeySlot,
  type BrokerCallerSigningKeys,
  type BrokerMethod,
  type StsEnvironment,
} from '@kilocode/sts-contracts';
import { z } from 'zod';
import type { Env, StsConfig } from './env';

type BrokerCallerConfig =
  | { kind: 'malformed' }
  | {
      kind: 'configured';
      keys: ReadonlyMap<string, readonly BrokerCallerSigningKeys[]>;
      malformedWorkloads: ReadonlySet<string>;
    };

export type BrokerCallerRefusedReason =
  | 'caller_unconfigured'
  | 'missing_proof'
  | 'invalid_proof'
  | 'config_invalid';

type BrokerCallerVerdict =
  | { mode: 'verified'; keySlot: BrokerCallerKeySlot }
  | { mode: 'refused'; reason: BrokerCallerRefusedReason };

const CallerKeysSchema = z.union([
  BrokerCallerKeySchema.transform(key => [key]),
  z.array(BrokerCallerKeySchema).min(1).max(2),
]);

const TEXT_ENCODER = new TextEncoder();

let warnedInvalidConfig = false;
const warnedMalformedWorkloads = new Set<string>();
let cacheGeneration = 0;
let cachedConfigDigest: string | undefined;
let cachedConfig: Promise<BrokerCallerConfig> | undefined;
const pendingByDigest = new Map<string, Promise<BrokerCallerConfig>>();

function clearCachedConfig(): void {
  cacheGeneration += 1;
  if (cachedConfigDigest !== undefined || cachedConfig !== undefined) {
    cachedConfigDigest = undefined;
    cachedConfig = undefined;
    warnedInvalidConfig = false;
    warnedMalformedWorkloads.clear();
  }
}

async function digestRawKeys(rawKeys: string): Promise<string> {
  const digest = new Uint8Array(
    await crypto.subtle.digest('SHA-256', TEXT_ENCODER.encode(rawKeys))
  );
  let hex = '';
  for (const byte of digest) {
    hex += byte.toString(16).padStart(2, '0');
  }
  return hex;
}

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

async function parseBrokerCallerConfig(rawKeys: string): Promise<BrokerCallerConfig> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawKeys);
  } catch {
    return { kind: 'malformed' };
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return { kind: 'malformed' };
  }
  const rawEntries: Array<{ workload: string; secrets: readonly string[] }> = [];
  const malformedWorkloads = new Set<string>();
  for (const [workload, value] of Object.entries(parsed)) {
    if (!WorkloadNameSchema.safeParse(workload).success) return { kind: 'malformed' };
    const entry = CallerKeysSchema.safeParse(value);
    if (!entry.success) {
      malformedWorkloads.add(workload);
    } else {
      rawEntries.push({ workload, secrets: entry.data });
    }
  }
  const keys = new Map<string, readonly BrokerCallerSigningKeys[]>();
  await Promise.all(
    rawEntries.map(async ({ workload, secrets }) => {
      const imported = await Promise.all(secrets.map(importBrokerCallerKey));
      keys.set(workload, imported);
    })
  );
  return { kind: 'configured', keys, malformedWorkloads };
}

async function brokerCallerConfig(rawKeys: string): Promise<BrokerCallerConfig> {
  const generation = cacheGeneration;
  const digest = await digestRawKeys(rawKeys);
  if (cachedConfigDigest === digest && cachedConfig !== undefined) {
    return cachedConfig;
  }
  let pending = pendingByDigest.get(digest);
  if (pending === undefined) {
    pending = parseBrokerCallerConfig(rawKeys);
    pendingByDigest.set(digest, pending);
    const clearPending = () => {
      if (pendingByDigest.get(digest) === pending) {
        pendingByDigest.delete(digest);
      }
    };
    void pending.then(clearPending, clearPending);
  }
  if (generation === cacheGeneration) {
    cacheGeneration += 1;
    cachedConfigDigest = digest;
    cachedConfig = pending;
    void pending.then(
      config => {
        if (cachedConfig !== pending) return;
        if (config.kind === 'configured') {
          warnedInvalidConfig = false;
          for (const workload of warnedMalformedWorkloads) {
            if (!config.malformedWorkloads.has(workload)) {
              warnedMalformedWorkloads.delete(workload);
            }
          }
        }
      },
      () => {
        if (cachedConfig === pending) {
          cachedConfigDigest = undefined;
          cachedConfig = undefined;
        }
      }
    );
  }
  return pending;
}

/** Verifies the proof before any caller policy, signer, bundle or ledger hop. */
export async function verifyBrokerCaller(
  env: Pick<Env, 'STS_BROKER_CALLER_HMAC_KEYS'>,
  config: Pick<StsConfig, 'environment'>,
  method: BrokerMethod,
  caller: string,
  presented: unknown,
  nowMs: number = Date.now()
): Promise<BrokerCallerVerdict> {
  const { environment } = config;
  const rawKeys = env.STS_BROKER_CALLER_HMAC_KEYS;
  if (rawKeys === undefined) {
    clearCachedConfig();
    logInvalidConfig();
    return { mode: 'refused', reason: 'config_invalid' };
  }
  const parsed = await brokerCallerConfig(rawKeys);
  if (parsed.kind === 'malformed') {
    logInvalidConfig();
    return { mode: 'refused', reason: 'config_invalid' };
  }
  if (parsed.malformedWorkloads.has(caller)) {
    logMalformedWorkload(caller, method, environment);
    return { mode: 'refused', reason: 'config_invalid' };
  }
  const keys = parsed.keys.get(caller);
  if (keys !== undefined) {
    const keySlot = await matchBrokerCallerProofWithKeys(
      keys,
      method,
      environment,
      caller,
      presented,
      nowMs
    );
    if (keySlot !== null) {
      console.info('sts: broker caller proof verified', {
        event: 'sts.broker.caller_verified',
        caller,
        method,
        environment,
        keySlot,
      });
      return { mode: 'verified', keySlot };
    }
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
  return { mode: 'refused', reason };
}
