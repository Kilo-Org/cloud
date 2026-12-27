import { MlDsa87PrivateJwkSchema } from '@kilocode/sts-contracts';
import { calculateJwkThumbprint, exportJWK, generateKeyPair } from 'jose';
export async function generateMlDsa87Key() {
  const pair = await generateKeyPair('ML-DSA-87', { extractable: true });
  const privateJwk = MlDsa87PrivateJwkSchema.parse(await exportJWK(pair.privateKey));
  const { kty, alg, pub } = privateJwk;
  return { privateJwk, thumbprint: await calculateJwkThumbprint({ kty, alg, pub }) };
}
