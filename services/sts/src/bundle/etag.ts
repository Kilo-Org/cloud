import { base64url } from 'jose';
import type { BundleSecrets } from '../types';

const encoder = new TextEncoder();

export async function importEtagKey(etagKey: string): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    'raw',
    base64url.decode(etagKey),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
}

/**
 * The bundle ETag is an HMAC-SHA256, under a key only the bundle object holds, over the workload
 * policy hash, every secret's manager id, version and value, and the missing names. It changes
 * whenever anything a caller would receive changes, including a value replaced under the same
 * version, and it reveals nothing about the values to anyone without the key.
 * Delivery provenance also participates, so a change of source is saved with the bundle.
 */
export async function computeBundleEtagWithKey(
  cryptoKey: CryptoKey,
  policyHash: string,
  secrets: BundleSecrets,
  missing: readonly string[]
): Promise<string> {
  const entries = Object.keys(secrets)
    .sort()
    .map(name => {
      const secret = secrets[name];
      const entry = [
        name,
        secret.id,
        secret.version,
        secret.value,
        secret.source,
        secret.sharedTarget,
      ];
      if (secret.aliasTarget !== undefined) entry.push(secret.aliasTarget);
      return entry;
    });
  const material = JSON.stringify([policyHash, entries, [...missing].sort()]);
  const mac = await crypto.subtle.sign('HMAC', cryptoKey, encoder.encode(material));
  return `"${base64url.encode(new Uint8Array(mac))}"`;
}

export async function computeBundleEtag(
  etagKey: string,
  policyHash: string,
  secrets: BundleSecrets,
  missing: readonly string[]
): Promise<string> {
  return computeBundleEtagWithKey(await importEtagKey(etagKey), policyHash, secrets, missing);
}
