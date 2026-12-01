import { RefresherDO } from '../../src/dos/RefresherDO';
import type { Env } from '../../src/env';
import { compatPolicies } from './legacy-bundle';

export { default } from '../../src/index';
export * from '../../src/index';
export { LegacyBundleReceiverDO } from './legacy-bundle';

export class CompatRefresherDO extends RefresherDO {
  static override readonly policies = compatPolicies;

  constructor(ctx: DurableObjectState, env: Env & { LEGACY_PUSH_BUNDLE_DO: Env['STS_BUNDLE_DO'] }) {
    super(ctx, { ...env, STS_BUNDLE_DO: env.LEGACY_PUSH_BUNDLE_DO });
  }
}
