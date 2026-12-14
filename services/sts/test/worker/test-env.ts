import { env as runtimeEnv } from 'cloudflare:workers';
import type { StsEnvironment } from '@kilocode/sts-contracts';
import { readConfig, type Env, type StsConfig } from '../../src/env';
import { policyIdentityDigest, type PolicyIndex } from '../../src/policy/load';

/** Test-side binding of the runtime env to this worker's hand-written Env (same pattern as session-sync). */
export const env = runtimeEnv as Env;

export const config: StsConfig = readConfig(env);
export const workerBindingDigest = 'dPSU8TqrsXLGF9PaN3Fm9K1zg2lvv6KItREa0srv78o';

export function fixtureIdentityDigest(
  index: PolicyIndex,
  environment: StsEnvironment,
  workload: string
): Promise<string> {
  const policy = index.get(environment, workload);
  if (policy === null) throw new Error(`No fixture policy for ${environment}/${workload}`);
  return policyIdentityDigest(policy);
}
