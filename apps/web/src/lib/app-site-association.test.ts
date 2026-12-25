import { readFileSync } from 'fs';
import { join } from 'path';

import {
  ANDROID_APP_PACKAGE_NAME,
  ANDROID_ASSET_LINKS,
  ANDROID_PLAY_SIGNING_CERT_DIGEST,
  ANDROID_PLAY_SIGNING_CERT_FINGERPRINT,
  ANDROID_UPLOAD_CERT_DIGEST,
  ANDROID_UPLOAD_CERT_FINGERPRINT,
  aasaComponents,
  fingerprintToAndroidOrigin,
} from '@kilocode/app-shared/universal-links';
import { load } from 'js-yaml';

const wellKnownDir = join(__dirname, '../../public/.well-known');
const repoRoot = join(__dirname, '../../../..');

type EnvManifest = {
  vars: Record<string, { production?: string }>;
};

function readEnvManifest(path: string): EnvManifest {
  return load(readFileSync(join(repoRoot, path), 'utf8')) as EnvManifest;
}

describe('apple-app-site-association', () => {
  const raw = readFileSync(join(wellKnownDir, 'apple-app-site-association'), 'utf8');
  const parsed = JSON.parse(raw) as {
    applinks: {
      details: Array<{
        appIDs: string[];
        components: ReturnType<typeof aasaComponents>;
      }>;
    };
    webcredentials?: {
      apps: string[];
    };
  };

  it('parses as JSON with a single applinks.details entry', () => {
    expect(parsed.applinks.details).toHaveLength(1);
  });

  it('targets the Kilo iOS app ID', () => {
    expect(parsed.applinks.details[0]?.appIDs).toEqual(['X96D76J65Z.com.kilocode.kiloapp']);
  });

  it('components match aasaComponents() from app-shared', () => {
    expect(parsed.applinks.details[0]?.components).toEqual(aasaComponents());
  });

  it('declares webcredentials for the Kilo iOS app ID', () => {
    expect(parsed.webcredentials?.apps).toEqual(['X96D76J65Z.com.kilocode.kiloapp']);
  });
});

describe('assetlinks.json', () => {
  const raw = readFileSync(join(wellKnownDir, 'assetlinks.json'), 'utf8');
  const parsed = JSON.parse(raw) as Array<{
    relation: string[];
    target: {
      namespace: string;
      package_name: string;
      sha256_cert_fingerprints: string[];
    };
  }>;

  it('is a single-entry Digital Asset Links array', () => {
    expect(parsed).toHaveLength(1);
  });

  it('delegates handle_all_urls and passkey get_login_creds to the Android app package', () => {
    const entry = parsed[0];
    expect(entry?.relation).toContain('delegate_permission/common.handle_all_urls');
    expect(entry?.relation).toContain('delegate_permission/common.get_login_creds');
    expect(entry?.target.namespace).toBe('android_app');
    expect(entry?.target.package_name).toBe('com.kilocode.kiloapp');
  });

  it('deep-equals ANDROID_ASSET_LINKS from app-shared', () => {
    expect(parsed).toEqual(ANDROID_ASSET_LINKS);
  });
});

describe('Android identity deployment manifests', () => {
  it('matches the Play Integrity package name and certificate digests in config/env/vercel.yaml', () => {
    const { vars } = readEnvManifest('config/env/vercel.yaml');
    expect(vars.GOOGLE_PLAY_INTEGRITY_PACKAGE_NAME?.production).toBe(ANDROID_APP_PACKAGE_NAME);
    expect(vars.GOOGLE_PLAY_INTEGRITY_CERT_DIGESTS?.production).toBe(
      `${ANDROID_PLAY_SIGNING_CERT_DIGEST},${ANDROID_UPLOAD_CERT_DIGEST}`
    );
  });

  it('matches the package, attestation fingerprint and passkey origins in config/env/workers.yaml', () => {
    const { vars } = readEnvManifest('config/env/workers.yaml');
    expect(vars.ATTEST_PLAY_INTEGRITY_PACKAGE_NAME?.production).toBe(ANDROID_APP_PACKAGE_NAME);
    expect(vars.ATTEST_PLAY_INTEGRITY_CERT_DIGESTS?.production).toBe(
      ANDROID_PLAY_SIGNING_CERT_FINGERPRINT
    );
    expect(vars.WEBAUTHN_ANDROID_ORIGINS?.production).toBe(
      [
        fingerprintToAndroidOrigin(ANDROID_UPLOAD_CERT_FINGERPRINT),
        fingerprintToAndroidOrigin(ANDROID_PLAY_SIGNING_CERT_FINGERPRINT),
      ].join(',')
    );
  });
});
