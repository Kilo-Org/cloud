import { RefresherDO } from '../../src/dos/RefresherDO';
import { bundleObjectName } from '../../src/dos/stubs';
import type { Env } from '../../src/env';
import { compatPolicies, type LegacyBundleReceiverDO } from './legacy-bundle';

export { default } from '../../src/index';
export * from '../../src/index';
export { LegacyBundleReceiverDO } from './legacy-bundle';

export class CompatRefresherDO extends RefresherDO {
  static override readonly policies = compatPolicies;

  readonly #legacyBundles: DurableObjectNamespace<LegacyBundleReceiverDO>;

  constructor(
    ctx: DurableObjectState,
    env: Env & { LEGACY_PUSH_BUNDLE_DO: DurableObjectNamespace<LegacyBundleReceiverDO> }
  ) {
    super(ctx, env);
    this.#legacyBundles = env.LEGACY_PUSH_BUNDLE_DO;
  }

  // Exercise the pinned receiver without routing the production V2 sender through it.
  async pushLegacyBundle(workload: string): Promise<void> {
    const result = await this.buildBundle(workload);
    if (result.status !== 'built') throw new Error(`expected built, got ${result.status}`);
    const name = bundleObjectName(this.env.STS_ENVIRONMENT, result.bundle.workload);
    await this.#legacyBundles.getByName(name).putBundle(result.bundle);
  }
}
