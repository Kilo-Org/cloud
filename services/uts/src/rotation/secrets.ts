import type { Env, UtsConfig } from '../env';
import { SWITCH_TOKEN_NAME, bundleBinding, stsSecrets } from '../secrets';

/**
 * The rotation job's one secret in the UTS STS bundle (manager folder `/workloads/uts`):
 * `UTS_HYPERDRIVE_SWITCH_TOKEN`, a Cloudflare API token of a dedicated account member with
 * Hyperdrive edit rights only (design 5.2). The login seeds are not here: the job reads them from
 * `/db-switch/uts` through the manager client (decision Q88).
 *
 * The switch token; throws when the bundle cannot serve it. The bundle client is the isolate's one
 * client for the binding, which the runtime secrets share (src/secrets.ts); development reads it
 * from the local bundle in `UTS_LOCAL_SECRETS`.
 */
export async function switchToken(env: Env, config: UtsConfig): Promise<string> {
  const binding = bundleBinding(env, config);
  if (binding === undefined) throw new Error('STS is not bound');
  return await stsSecrets(binding).get(SWITCH_TOKEN_NAME);
}
