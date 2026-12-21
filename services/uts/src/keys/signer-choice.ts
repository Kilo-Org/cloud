import { createHash } from 'node:crypto';
import { UTS_SIGNER_COUNT } from '@kilocode/uts-contracts';

/**
 * The signer object a grant's tokens are signed in (design 5.7): the first 4 bytes of the grant
 * id's SHA-256, modulo 16. 2^32 is a multiple of 16, so every signer gets the same share. The
 * digest is synchronous, so a mint never awaits a hash.
 */
export function signerForGrant(grantId: string): number {
  return createHash('sha256').update(grantId).digest().readUInt32BE(0) % UTS_SIGNER_COUNT;
}
