import { env as runtimeEnv } from 'cloudflare:workers';
import { readConfig, type Env, type StsConfig } from '../../src/env';

/** Test-side binding of the runtime env to this worker's hand-written Env (same pattern as session-sync). */
export const env = runtimeEnv as Env & {
  // The sender sees the same binding type while different receiver versions are deployed.
  LEGACY_PUSH_BUNDLE_DO: Env['STS_BUNDLE_DO'];
};

export const config: StsConfig = readConfig(env);
