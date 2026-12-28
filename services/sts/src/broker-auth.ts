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

let warnedInvalidConfig = false;
const warnedMalformedWorkloads = new Set<string>();
let cachedRawKeys: string | undefined;
let cachedConfig: BrokerCallerConfig | undefined;
let pendingRawKeys: string | undefined;
let pendingConfig: Promise<BrokerCallerConfig> | undefined;

function clearCachedConfig(): void {
  if (
    cachedRawKeys !== undefined ||
    cachedConfig !== undefined ||
    pendingRawKeys !== undefined ||
    pendingConfig !== undefined
  ) {
    cachedRawKeys = undefined;
    cachedConfig = undefined;
    pendingRawKeys = undefined;
    pendingConfig = undefined;
    warnedInvalidConfig = false;
    warnedMalformedWorkloads.clear();
  }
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

function brokerCallerConfig(rawKeys: string): BrokerCallerConfig | Promise<BrokerCallerConfig> {
  if (cachedRawKeys === rawKeys && cachedConfig !== undefined) {
    return cachedConfig;
  }
  if (pendingRawKeys === rawKeys && pendingConfig !== undefined) {
    return pendingConfig;
  }
  const pending = parseBrokerCallerConfig(rawKeys);
  pendingRawKeys = rawKeys;
  pendingConfig = pending;
  void pending.then(
    config => {
      if (pendingConfig !== pending) return;
      pendingRawKeys = undefined;
      pendingConfig = undefined;
      cachedRawKeys = rawKeys;
      cachedConfig = config;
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
      if (pendingConfig !== pending) return;
      pendingRawKeys = undefined;
      pendingConfig = undefined;
      if (cachedRawKeys === rawKeys) {
        cachedRawKeys = undefined;
        cachedConfig = undefined;
      }
    }
  );
  return pending;
}

/**
 * Verifies the proof before any caller policy, signer, bundle or ledger hop. `args` are the RPC
 * arguments before the proof, as received: a v3 proof binds them.
 */
export async function verifyBrokerCaller(
  env: Pick<Env, 'STS_BROKER_CALLER_HMAC_KEYS'>,
  config: Pick<StsConfig, 'environment'>,
  method: BrokerMethod,
  caller: string,
  presented: unknown,
  nowMs: number = Date.now(),
  args?: readonly unknown[]
): Promise<BrokerCallerVerdict> {
  const { environment } = config;
  const rawKeys = env.STS_BROKER_CALLER_HMAC_KEYS;
  if (rawKeys === undefined) {
    clearCachedConfig();
    logInvalidConfig();
    return { mode: 'refused', reason: 'config_invalid' };
  }
  const configOrPending = brokerCallerConfig(rawKeys);
  const parsed = configOrPending instanceof Promise ? await configOrPending : configOrPending;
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
      nowMs,
      args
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
