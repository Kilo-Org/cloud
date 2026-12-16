export { SecretsBroker } from './broker';
export { BundleDO } from './dos/BundleDO';
export { DbMigrationLeaseDO } from './dos/DbMigrationLeaseDO';
export { DenialDO } from './dos/DenialDO';
export { DeployTokenDO } from './dos/DeployTokenDO';
export { GithubAppTokenDO } from './dos/GithubAppTokenDO';
export { RefresherDO } from './dos/RefresherDO';
export { SignerDO } from './dos/SignerDO';
export { TokenKeySetDO } from './dos/TokenKeySetDO';
export { TokenSignerDO } from './dos/TokenSignerDO';
export { SecretCrudDO } from './dos/SecretCrudDO';

import { mintDoCapability } from './dos/capability-auth';
import { getRefresherStub } from './dos/stubs';
import { readConfig, type Env } from './env';
import { handleRequest } from './http';

/**
 * The cron confirms the refresher's alarm loop, so bundles are refreshed (and a deploy's policy
 * change recorded) without waiting for the first read. The call is idempotent.
 */
async function scheduled(_controller: ScheduledController, env: Env): Promise<void> {
  const config = readConfig(env);
  await getRefresherStub(env, config).ensureStarted(
    await mintDoCapability(env, 'RefresherDO', 'ensureStarted', config.environment)
  );
}

export default {
  fetch: handleRequest,
  scheduled,
} satisfies ExportedHandler<Env>;
