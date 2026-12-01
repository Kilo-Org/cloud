import { env as runtimeEnv } from 'cloudflare:workers';
import { readConfig, type Env, type StsConfig } from '../../src/env';
import type { LegacyBundleReceiverDO } from '../fixtures/legacy-bundle';

/** Test-side binding of the runtime env to this worker's hand-written Env (same pattern as session-sync). */
export const env = runtimeEnv as Env & {
  LEGACY_PUSH_BUNDLE_DO: DurableObjectNamespace<LegacyBundleReceiverDO>;
  COMPAT_REFRESHER_DO: Env['STS_REFRESHER_DO'];
};

export const config: StsConfig = readConfig(env);
