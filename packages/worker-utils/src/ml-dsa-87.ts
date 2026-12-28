import { MlDsa87PrivateJwkSchema, type MlDsa87PrivateJwk } from '@kilocode/sts-contracts';
import { calculateJwkThumbprint, exportJWK, generateKeyPair } from 'jose';

/** A fresh ML-DSA-87 key and its RFC 7638 thumbprint, the `kid` source for shared signing keys. */
export type GeneratedMlDsa87Key = {
  privateJwk: MlDsa87PrivateJwk;
  thumbprint: string;
};

/**
 * Step 2b CNSA 2.0 keygen: generate an `ML-DSA-87` (`AKP`, RFC 9964) key and its RFC 7638
 * thumbprint over `{ kty, alg, pub }`, shared by STS and UTS token and feed key rotation.
 */
export async function generateMlDsa87Key(): Promise<GeneratedMlDsa87Key> {
  const pair = await generateKeyPair('ML-DSA-87', { extractable: true });
  const privateJwk = MlDsa87PrivateJwkSchema.parse(await exportJWK(pair.privateKey));
  const thumbprint = await calculateJwkThumbprint({
    kty: 'AKP',
    alg: 'ML-DSA-87',
    pub: privateJwk.pub,
  });
  return { privateJwk, thumbprint };
}
