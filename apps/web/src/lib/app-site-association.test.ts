import { existsSync, readFileSync } from 'fs';
import { join } from 'path';

import {
  ANDROID_PACKAGE_NAME,
  ANDROID_PLAY_INTEGRITY_CERT_FINGERPRINTS,
  ANDROID_RELEASE_CERT_FINGERPRINTS,
  IOS_APP_ID,
  IOS_BUNDLE_ID,
  IOS_TEAM_ID,
  aasaComponents,
  androidAssetLinksDocument,
  appleAppSiteAssociationDocument,
  androidPlayIntegrityCertDigestsBase64Url,
  androidReleaseWebAuthnOrigins,
} from '@kilocode/app-shared/universal-links';
import type { AasaComponent } from '@kilocode/app-shared/universal-links';
import { load as loadYaml } from 'js-yaml';
import { GET, HEAD } from '@/app/.well-known/apple-app-site-association/route';
import {
  GET as GET_ASSET_LINKS,
  HEAD as HEAD_ASSET_LINKS,
} from '@/app/.well-known/assetlinks.json/route';

const repoRoot = join(__dirname, '../../../..');

type EnvManifest = {
  vars: Record<string, { production?: unknown }>;
};

function readEnvManifest(path: string): EnvManifest {
  return loadYaml(readFileSync(join(repoRoot, path), 'utf8')) as EnvManifest;
}

describe('apple-app-site-association', () => {
  type AssociationDocument = {
    applinks: {
      details: Array<{
        appIDs: string[];
        components: AasaComponent[];
      }>;
    };
    webcredentials?: {
      apps: string[];
    };
  };

  async function fetchAssociation() {
    const response = GET();
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('application/json');
    return {
      response,
      parsed: (await response.json()) as AssociationDocument,
    };
  }

  it('serves JSON with a single applinks.details entry', async () => {
    const { parsed } = await fetchAssociation();
    expect(parsed.applinks.details).toHaveLength(1);
  });

  it('targets the Kilo iOS app ID', async () => {
    const { parsed } = await fetchAssociation();
    expect(parsed.applinks.details[0]?.appIDs).toEqual([IOS_APP_ID]);
  });

  it('matches appleAppSiteAssociationDocument() from app-shared', async () => {
    const { parsed } = await fetchAssociation();
    expect(parsed).toEqual(appleAppSiteAssociationDocument());
  });

  it('serves whatever appleAppSiteAssociationDocument() returns', () => {
    const sentinel = {
      applinks: {
        details: [{ appIDs: ['TEAM.com.example.sentinel'], components: [] }],
      },
      webcredentials: { apps: ['TEAM.com.example.sentinel'] },
    };
    let routeGet!: () => Response;
    jest.isolateModules(() => {
      jest.doMock('@kilocode/app-shared/universal-links', () => ({
        appleAppSiteAssociationDocument: () => sentinel,
      }));
      const routeModule = jest.requireActual(
        '@/app/.well-known/apple-app-site-association/route'
      ) as { GET: () => Response };
      routeGet = routeModule.GET;
    });
    jest.dontMock('@kilocode/app-shared/universal-links');
    const response = routeGet();
    expect(response.status).toBe(200);
    return expect(response.json()).resolves.toEqual(sentinel);
  });

  it('components match aasaComponents() from app-shared', async () => {
    const { parsed } = await fetchAssociation();
    expect(parsed.applinks.details[0]?.components).toEqual(aasaComponents());
  });

  it('declares webcredentials for the Kilo iOS app ID', async () => {
    const { parsed } = await fetchAssociation();
    expect(parsed.webcredentials?.apps).toEqual([IOS_APP_ID]);
  });

  it('answers HEAD with the same headers and an empty body', async () => {
    const response = HEAD();
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('application/json');
    expect(await response.text()).toBe('');
  });
});

describe('assetlinks.json', () => {
  type AssetLinkDocument = Array<{
    relation: string[];
    target: {
      namespace: string;
      package_name: string;
      sha256_cert_fingerprints: string[];
    };
  }>;

  async function fetchAssetLinks() {
    const response = GET_ASSET_LINKS();
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('application/json');
    expect(response.headers.get('cache-control')).toBe('public, max-age=3600');
    return {
      response,
      parsed: (await response.json()) as AssetLinkDocument,
    };
  }

  it('is a single-entry Digital Asset Links array', async () => {
    const { parsed } = await fetchAssetLinks();
    expect(parsed).toHaveLength(1);
  });

  it('delegates handle_all_urls and passkey get_login_creds to the Android app package', async () => {
    const { parsed } = await fetchAssetLinks();
    const entry = parsed[0];
    expect(entry?.relation).toContain('delegate_permission/common.handle_all_urls');
    expect(entry?.relation).toContain('delegate_permission/common.get_login_creds');
    expect(entry?.target.namespace).toBe('android_app');
    expect(entry?.target.package_name).toBe(ANDROID_PACKAGE_NAME);
  });

  it('lists the upload and Play app signing certificate fingerprints', async () => {
    const { parsed } = await fetchAssetLinks();
    expect(parsed[0]?.target.sha256_cert_fingerprints).toEqual([
      ...ANDROID_RELEASE_CERT_FINGERPRINTS,
    ]);
  });

  it('matches androidAssetLinksDocument() from app-shared', async () => {
    const { parsed } = await fetchAssetLinks();
    expect(parsed).toEqual(androidAssetLinksDocument());
  });

  it('answers HEAD with the same headers and an empty body', () => {
    const response = HEAD_ASSET_LINKS();
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('application/json');
    expect(response.headers.get('cache-control')).toBe('public, max-age=3600');
  });

  it('does not ship a static assetlinks.json copy', () => {
    expect(existsSync(join(repoRoot, 'apps/web/public/.well-known/assetlinks.json'))).toBe(false);
  });
});

describe('deployment iOS identity parity', () => {
  it('keeps Vercel env manifest team and bundle IDs in sync', () => {
    const vercel = readEnvManifest('config/env/vercel.yaml');
    expect(vercel.vars.APPLE_TEAM_ID?.production).toBe(IOS_TEAM_ID);
    expect(vercel.vars.APPLE_APP_BUNDLE_ID?.production).toBe(IOS_BUNDLE_ID);
  });

  it('keeps Worker env manifest team and bundle IDs in sync', () => {
    const workers = readEnvManifest('config/env/workers.yaml');
    expect(workers.vars.APNS_TEAM_ID?.production).toBe(IOS_TEAM_ID);
    expect(workers.vars.APNS_TOPIC?.production).toBe(IOS_BUNDLE_ID);
    expect(workers.vars.ATTEST_APPLE_TEAM_ID?.production).toBe(IOS_TEAM_ID);
    expect(workers.vars.ATTEST_APPLE_BUNDLE_ID?.production).toBe(IOS_BUNDLE_ID);
    expect(workers.vars.SIGNIN_APPLE_TEAM_ID?.production).toBe(IOS_TEAM_ID);
  });

  it('keeps the mobile iOS app contract bundle identifier in sync', () => {
    const contract = JSON.parse(
      readFileSync(join(repoRoot, 'apps/mobile/plugins/ios-app-contract.json'), 'utf8')
    ) as { bundleIdentifier: string };
    expect(contract.bundleIdentifier).toBe(IOS_BUNDLE_ID);
  });
});

describe('deployment Android identity parity', () => {
  it('keeps Vercel env manifest package name and Play Integrity digests in sync', () => {
    const vercel = readEnvManifest('config/env/vercel.yaml');
    expect(vercel.vars.GOOGLE_PLAY_INTEGRITY_PACKAGE_NAME?.production).toBe(ANDROID_PACKAGE_NAME);
    expect(vercel.vars.GOOGLE_PLAY_INTEGRITY_CERT_DIGESTS?.production).toBe(
      androidPlayIntegrityCertDigestsBase64Url().join(',')
    );
  });

  it('keeps Worker env manifest package name, cert digests, and WebAuthn origins in sync', () => {
    const workers = readEnvManifest('config/env/workers.yaml');
    expect(workers.vars.ATTEST_PLAY_INTEGRITY_PACKAGE_NAME?.production).toBe(ANDROID_PACKAGE_NAME);
    expect(workers.vars.ATTEST_PLAY_INTEGRITY_CERT_DIGESTS?.production).toBe(
      ANDROID_PLAY_INTEGRITY_CERT_FINGERPRINTS.join(',')
    );
    expect(workers.vars.WEBAUTHN_ANDROID_ORIGINS?.production).toBe(
      androidReleaseWebAuthnOrigins().join(',')
    );
  });
});
