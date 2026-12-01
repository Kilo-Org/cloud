import { DurableObject } from 'cloudflare:workers';
import { WorkloadBundleSchema, type PutBundleResult, type WorkloadBundle } from '../../src/types';

export { default } from '../../src/index';
export * from '../../src/index';

export class LegacyBundleReceiverDO extends DurableObject {
  async putBundle(raw: WorkloadBundle): Promise<PutBundleResult> {
    this.ctx.storage.kv.put('bundle', WorkloadBundleSchema.parse(raw));
    return { status: 'stored', changed: true, etag: 'legacy-fixture' };
  }
}
