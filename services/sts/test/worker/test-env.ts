import { env as runtimeEnv } from 'cloudflare:workers';
import {
  mintBrokerCallerProof,
  type BrokerMethod,
  type StsEnvironment,
} from '@kilocode/sts-contracts';
import { readConfig, type Env, type StsConfig } from '../../src/env';
import {
  mintPolicyIdentityDigest,
  policyIdentityDigest,
  type PolicyIndex,
} from '../../src/policy/load';

/** Test-side binding of the runtime env to this worker's hand-written Env (same pattern as session-sync). */
export const env = runtimeEnv as Env;

export const config: StsConfig = readConfig(env);

function fixtureBrokerKey(caller: string): string {
  return `synthetic-worker-fixture-broker-key-${caller}`;
}

export function fixtureBrokerEnv(...callers: string[]): Env {
  return Object.assign(Object.defineProperties({}, Object.getOwnPropertyDescriptors(env)), {
    STS_BROKER_CALLER_HMAC_KEYS: JSON.stringify(
      Object.fromEntries(callers.map(caller => [caller, fixtureBrokerKey(caller)]))
    ),
  }) as Env;
}

export function fixtureBrokerProof(method: BrokerMethod, caller: string): Promise<string> {
  return mintBrokerCallerProof(fixtureBrokerKey(caller), method, config.environment, caller);
}

export const workerBindingDigest = 'dPSU8TqrsXLGF9PaN3Fm9K1zg2lvv6KItREa0srv78o';

export function fixtureIdentityDigest(
  index: PolicyIndex,
  environment: StsEnvironment,
  workload: string
): Promise<string> {
  const policy = index.get(environment, workload);
  if (policy === null) throw new Error(`No fixture policy for ${environment}/${workload}`);
  return mintPolicyIdentityDigest(policy);
}

export function fixtureSweepIdentityDigest(
  index: PolicyIndex,
  environment: StsEnvironment,
  workload: string
): Promise<string> {
  const policy = index.get(environment, workload);
  if (policy === null) throw new Error(`No fixture policy for ${environment}/${workload}`);
  return policyIdentityDigest(policy);
}
