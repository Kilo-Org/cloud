import { retryable } from 'cloudflare:durable-objects';
import { DurableObject } from 'cloudflare:workers';
import type { Env } from '../env';

/** The old registry's last archived sequence seeds the read-only hole check. */
export class RegistryDO extends DurableObject<Env> {
  static {
    /* oxlint-disable typescript/unbound-method -- Cloudflare needs the original prototype functions; a bound copy loses the mark. */
    retryable(this.prototype.legacyFloor);
    /* oxlint-enable typescript/unbound-method */
  }

  async legacyFloor(stream: string): Promise<number> {
    return (await this.ctx.storage.get<{ seq: number }>(`head:${stream}`))?.seq ?? 0;
  }
}

export function getRegistryDOStub(env: Pick<Env, 'AUDIT_REGISTRY'>): DurableObjectStub<RegistryDO> {
  return env.AUDIT_REGISTRY.getByName('registry');
}
