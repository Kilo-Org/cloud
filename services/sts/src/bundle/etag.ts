import { base64url } from 'jose';
import type { BundleSecrets, BundleSettings } from '../types';

/**
 * The bundle ETag is an HMAC-SHA256, under a key only the bundle object holds, over the workload
 * policy hash, every secret's manager id, version and value, the missing names, and every delivered
 * setting's name, manager id, version and value. It changes whenever anything a caller would
 * receive changes, including a value replaced under the same version or a settings-only change, and
 * it reveals nothing about the values to anyone without the key. A bundle without settings hashes
 * the material of the release before settings, so its ETag is unchanged.
 */
export async function computeBundleEtag(
  etagKey: string,
  policyHash: string,
  secrets: BundleSecrets,
  missing: readonly string[],
  settings: BundleSettings = {}
): Promise<string> {
  const entries = Object.keys(secrets)
    .sort()
    .map(name => {
      const secret = secrets[name];
      return [name, secret.id, secret.version, secret.value];
    });
  const settingEntries = Object.entries(settings)
    .sort(([left], [right]) => (left < right ? -1 : 1))
    .flatMap(([name, setting]) =>
      setting === undefined ? [] : [[name, setting.id, setting.version, setting.value]]
    );
  const material = JSON.stringify(
    settingEntries.length === 0
      ? [policyHash, entries, [...missing].sort()]
      : [policyHash, entries, [...missing].sort(), settingEntries]
  );
  const key = await crypto.subtle.importKey(
    'raw',
    base64url.decode(etagKey),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const mac = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(material));
  return `"${base64url.encode(new Uint8Array(mac))}"`;
}
