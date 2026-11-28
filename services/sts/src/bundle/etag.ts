import type { BundleSetting } from '@kilocode/sts-contracts';
import { base64url } from 'jose';
import type { BundleSecrets, BundleSettings } from '../types';

/** One setting's part of the ETag material: its name first, then what identifies its answer. */
export type SettingMaterial = readonly [string, ...Array<string | number>];

/** The material of settings as the refresher stored them: name, manager id, version, state, value. */
export function storedSettingsMaterial(settings: BundleSettings): SettingMaterial[] {
  return Object.entries(settings).flatMap(([name, setting]): SettingMaterial[] => {
    if (setting === undefined) return [];
    switch (setting.state) {
      case 'delivered':
        return [[name, setting.id, setting.version, setting.state, setting.value]];
      case 'refused':
        return [[name, setting.id, setting.version, setting.state]];
      case 'absent':
      case 'unavailable':
        return [[name, setting.state]];
    }
  });
}

/** The material of settings as one read serves them, for a copy cut down to another policy. */
export function servedSettingsMaterial(
  served: Partial<Record<string, BundleSetting>>
): SettingMaterial[] {
  return Object.entries(served).flatMap(([name, setting]): SettingMaterial[] => {
    if (setting === undefined) return [];
    return setting.state === 'delivered'
      ? [[name, setting.state, setting.version, setting.value]]
      : [[name, setting.state]];
  });
}

/**
 * The bundle ETag is an HMAC-SHA256, under a key only the bundle object holds, over the workload
 * policy hash, every secret's manager id, version and value, the missing names, and, for a policy
 * that lists settings, every setting's material (an empty list included, so a bundle whose
 * settings are confirmed none never shares an ETag with one whose settings are unknown). It changes
 * whenever anything a caller would receive changes, including a value replaced under the same
 * version or a settings-only change, and it reveals nothing about the values to anyone without
 * the key. A bundle without settings hashes the material of the release before settings.
 */
export async function computeBundleEtag(
  etagKey: string,
  policyHash: string,
  secrets: BundleSecrets,
  missing: readonly string[],
  settings?: readonly SettingMaterial[]
): Promise<string> {
  const entries = Object.keys(secrets)
    .sort()
    .map(name => {
      const secret = secrets[name];
      return [name, secret.id, secret.version, secret.value];
    });
  const material = JSON.stringify(
    settings === undefined
      ? [policyHash, entries, [...missing].sort()]
      : [
          policyHash,
          entries,
          [...missing].sort(),
          [...settings].sort(([left], [right]) => (left < right ? -1 : 1)),
        ]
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
