import {
  BrokerCallerKeySchema,
  WorkloadNameSchema,
  verifyBrokerCallerProof,
  type BrokerMethod,
  type StsEnvironment,
} from '@kilocode/sts-contracts';
import { z } from 'zod';
import type { StsConfig } from './env';

/**
 * Per-workload `SecretsBroker` caller authentication at the STS receiver (T6-C2).
 *
 * `props.caller` alone is deploy-level trust, so a broker RPC can carry an HMAC proof
 * (`@kilocode/sts-contracts` `broker-auth.ts`) keyed by a per-workload secret. STS holds every
 * workload's key in its own Worker secret `STS_BROKER_CALLER_HMAC_KEYS` — JSON
 * `{"<workload>": "<key>" | ["<current>", "<previous>"]}` (the previous key verifies only,
 * during a rotation) — never an Infisical bundle value, so no workload can read another's key
 * from its bundle.
 *
 * Rollout stays zero-downtime in every mixed state:
 * - Nothing configured (no key map, no mode, no enforce list): every call answers
 *   `legacy/unconfigured`, so deploying this code before any secret exists changes nothing. A
 *   call that already carries a proof (caller-first rollout) also runs, logged
 *   `legacy/unconfigured_with_token`, so provisioning a caller key before the STS map can
 *   never break that caller.
 * - Unparseable top-level JSON, a non-object map, an invalid `STS_BROKER_CALLER_AUTH_MODE`, or
 *   any workload name in the key map or the enforce list that `WorkloadNameSchema` refuses
 *   fails closed for every workload (`malformed`): a mistyped secret must never silently
 *   disable the check the operator meant to turn on (a typo'd enforce entry that simply never
 *   matched a caller would leave that soak dual-accepting forever).
 * - A configured map that holds no entry for this caller, while the caller is not enforced:
 *   the caller is unconfigured from its own point of view, so an absent proof answers
 *   `legacy/absent` and a presented one `legacy/unconfigured_with_token` — a caller-first
 *   rollout stays safe in any order for every workload, not only before the first canary's
 *   key lands in the map. Present-but-invalid still refuses once the caller holds a key.
 * - One workload's malformed entry (bad key shape or length) refuses only that workload: a
 *   typo on one canary must not knock out unrelated production workloads whose keys are fine.
 * - Configured, proof present but invalid: always `refused`, even during dual-accept.
 * - Configured, proof absent: `legacy/absent` under `dual-accept` (the default), `refused`
 *   under `enforce` or when the caller is named in `STS_BROKER_CALLER_ENFORCE_WORKLOADS`
 *   (the incremental per-workload soak). Naming a workload there without a valid key refuses
 *   it fail-closed.
 *
 * Logs carry only `{ event, caller, method, environment }` (plus a fixed `reason` on the
 * legacy path): never a proof, never a key.
 */

export type BrokerCallerEnv = {
  STS_BROKER_CALLER_HMAC_KEYS?: string;
  STS_BROKER_CALLER_AUTH_MODE?: string;
  STS_BROKER_CALLER_ENFORCE_WORKLOADS?: string;
};

export type BrokerCallerVerdict =
  | { mode: 'verified' }
  | { mode: 'legacy'; reason: 'unconfigured' | 'unconfigured_with_token' | 'absent' }
  | { mode: 'refused' };

export type BrokerCallerConfig =
  | { kind: 'unconfigured' }
  | { kind: 'malformed' }
  | {
      kind: 'configured';
      keys: ReadonlyMap<string, readonly string[]>;
      malformedWorkloads: ReadonlySet<string>;
      mode: 'dual-accept' | 'enforce';
      enforceWorkloads: ReadonlySet<string>;
    };

const CallerKeysSchema = z.union([
  BrokerCallerKeySchema.transform(key => [key] as readonly string[]),
  z.array(BrokerCallerKeySchema).min(1).max(2),
]);

let warnedMalformedConfig = false;
const warnedMalformedWorkloads = new Set<string>();

function logMalformedConfig(): void {
  if (!warnedMalformedConfig) {
    warnedMalformedConfig = true;
    console.error('sts: broker caller keys or mode are set but unusable; refusing every call', {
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

/**
 * The broker caller-auth configuration one env carries. Top-level breakage (unparseable JSON,
 * a non-object map, an invalid mode) is `malformed` for every workload; one workload's bad
 * entry lands in `malformedWorkloads` and refuses only that workload.
 */
export function brokerCallerConfig(env: BrokerCallerEnv): BrokerCallerConfig {
  const rawMode = env.STS_BROKER_CALLER_AUTH_MODE;
  if (
    rawMode !== undefined &&
    rawMode !== '' &&
    rawMode !== 'dual-accept' &&
    rawMode !== 'enforce'
  ) {
    return { kind: 'malformed' };
  }
  const mode = rawMode === 'enforce' ? 'enforce' : 'dual-accept';
  const enforceWorkloads = new Set(
    (env.STS_BROKER_CALLER_ENFORCE_WORKLOADS ?? '')
      .split(',')
      .map(workload => workload.trim())
      .filter(workload => workload.length > 0)
  );
  for (const workload of enforceWorkloads) {
    if (!WorkloadNameSchema.safeParse(workload).success) return { kind: 'malformed' };
  }
  const rawKeys = env.STS_BROKER_CALLER_HMAC_KEYS;
  if (
    (rawKeys === undefined || rawKeys === '') &&
    (rawMode === undefined || rawMode === '') &&
    enforceWorkloads.size === 0
  ) {
    return { kind: 'unconfigured' };
  }
  const keys = new Map<string, readonly string[]>();
  const malformedWorkloads = new Set<string>();
  if (rawKeys !== undefined && rawKeys !== '') {
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawKeys);
    } catch {
      return { kind: 'malformed' };
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      return { kind: 'malformed' };
    }
    for (const [workload, value] of Object.entries(parsed)) {
      if (!WorkloadNameSchema.safeParse(workload).success) return { kind: 'malformed' };
      const entry = CallerKeysSchema.safeParse(value);
      if (!entry.success) {
        malformedWorkloads.add(workload);
        continue;
      }
      keys.set(workload, entry.data);
    }
  }
  return { kind: 'configured', keys, malformedWorkloads, mode, enforceWorkloads };
}

/**
 * Verifies one broker RPC's presented caller proof against the caller's configured keys.
 * Runs after `props.caller` parses and before any policy, signer or ledger hop.
 */
export async function verifyBrokerCaller(
  env: BrokerCallerEnv,
  config: Pick<StsConfig, 'environment'>,
  method: BrokerMethod,
  caller: string,
  presented: unknown,
  nowMs: number = Date.now()
): Promise<BrokerCallerVerdict> {
  const environment = config.environment;
  const parsed = brokerCallerConfig(env);
  if (parsed.kind === 'malformed') {
    logMalformedConfig();
    return { mode: 'refused' };
  }
  if (parsed.kind === 'unconfigured') {
    if (presented !== undefined) {
      console.warn(
        'sts: broker call carried a caller proof but no caller keys are configured yet',
        {
          event: 'sts.broker.caller_legacy',
          caller,
          method,
          environment,
          reason: 'unconfigured_with_token',
        }
      );
      return { mode: 'legacy', reason: 'unconfigured_with_token' };
    }
    return { mode: 'legacy', reason: 'unconfigured' };
  }
  if (parsed.malformedWorkloads.has(caller)) {
    logMalformedWorkload(caller, method, environment);
    return { mode: 'refused' };
  }
  const enforced = parsed.mode === 'enforce' || parsed.enforceWorkloads.has(caller);
  const keys = parsed.keys.get(caller);
  if (presented === undefined) {
    if (enforced) {
      console.warn('sts: broker caller proof refused (no proof while enforcing)', {
        event: 'sts.broker.caller_refused',
        caller,
        method,
        environment,
      });
      return { mode: 'refused' };
    }
    console.warn('sts: broker call without a caller proof (dual-accept legacy call)', {
      event: 'sts.broker.caller_legacy',
      caller,
      method,
      environment,
      reason: 'absent',
    });
    return { mode: 'legacy', reason: 'absent' };
  }
  if (keys === undefined && !enforced) {
    // The map is configured for other workloads but holds no entry for this caller yet: the
    // caller-first rollout case after the first canary. Dual-accept it exactly like the fully
    // unconfigured case instead of refusing a proof STS cannot check yet.
    console.warn(
      'sts: broker call carried a caller proof but no caller key is configured for it yet',
      {
        event: 'sts.broker.caller_legacy',
        caller,
        method,
        environment,
        reason: 'unconfigured_with_token',
      }
    );
    return { mode: 'legacy', reason: 'unconfigured_with_token' };
  }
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
  console.warn('sts: broker caller proof refused', {
    event: 'sts.broker.caller_refused',
    caller,
    method,
    environment,
  });
  return { mode: 'refused' };
}
