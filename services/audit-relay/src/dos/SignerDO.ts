import { retryable } from 'cloudflare:durable-objects';
import { DurableObject } from 'cloudflare:workers';
import { z } from 'zod';
import type { Env } from '../env';
import { auditSignerNs } from '../env';

const PublicKey = z.strictObject({
  kty: z.literal('OKP'),
  crv: z.literal('Ed25519'),
  x: z.string().min(1),
  kid: z.string().min(1),
  use: z.literal('sig'),
  alg: z.literal('EdDSA'),
});

export type CheckpointPublicKey = z.infer<typeof PublicKey>;

/** Archived legacy checkpoints stay readable; this object cannot create a key or sign. */
export class SignerDO extends DurableObject<Env> {
  static {
    /* oxlint-disable typescript/unbound-method -- Cloudflare needs the original prototype functions; a bound copy loses the mark. */
    retryable(this.prototype.publicKeys);
    /* oxlint-enable typescript/unbound-method */
  }

  async publicKeys(): Promise<CheckpointPublicKey[]> {
    const stored = await this.ctx.storage.get<{ publicKey: unknown }>('checkpoint_signing_key');
    return stored === undefined ? [] : [PublicKey.parse(stored.publicKey)];
  }
}

export function getSignerDOStub(
  env: Pick<Env, 'AUDIT_SIGNER' | 'AUDIT_DO_JURISDICTION'>
): DurableObjectStub<SignerDO> {
  return auditSignerNs(env).getByName('checkpoint-signer');
}
