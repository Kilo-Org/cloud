import { createHash, generateKeyPairSync } from 'node:crypto';
import path from 'node:path';

export type KFactoryViewerMode = 'enabled' | 'missing-stores';

export type KFactoryViewerPorts = {
  primary: number;
  blob: number;
};

export function kfactoryViewerMode(): KFactoryViewerMode {
  const raw = process.env.KFACTORY_VIEWER_MODE ?? 'enabled';
  if (raw !== 'enabled' && raw !== 'missing-stores') {
    throw new Error(
      `Unsupported KFACTORY_VIEWER_MODE "${raw}"; expected enabled or missing-stores`
    );
  }
  return raw;
}

export function kfactoryViewerPorts(): KFactoryViewerPorts {
  const primary = Number(process.env.KFACTORY_VIEWER_PORT ?? '3310');
  if (!Number.isInteger(primary) || primary < 1 || primary > 65535) {
    throw new Error('KFACTORY_VIEWER_PORT must be a valid TCP port');
  }
  const blob = Number(process.env.KFACTORY_VIEWER_BLOB_PORT ?? String(primary + 1));
  if (!Number.isInteger(blob) || blob < 1 || blob > 65535) {
    throw new Error('KFACTORY_VIEWER_BLOB_PORT must be a valid TCP port');
  }
  if (blob === primary) {
    throw new Error('KFACTORY_VIEWER_BLOB_PORT must differ from KFACTORY_VIEWER_PORT');
  }
  return { primary, blob };
}

export function kfactoryViewerBaseUrl(port: number): string {
  return `http://localhost:${port}`;
}

export function kfactoryViewerPrimaryBaseUrl(): string {
  return kfactoryViewerBaseUrl(kfactoryViewerPorts().primary);
}

export function kfactoryViewerBlobUrl(): string {
  return kfactoryViewerBaseUrl(kfactoryViewerPorts().blob);
}

/**
 * The generated `kilo-web` private JWK of this run. The Playwright config creates it for the app
 * server; workers inherit the environment, so the fake UTS verifies with the same key.
 */
export function kfactoryViewerUtsClientKey(): string {
  const existing = process.env.KFACTORY_VIEWER_UTS_CLIENT_KEY;
  if (existing) return existing;
  const { crv, kty, x, d } = generateKeyPairSync('ed25519').privateKey.export({ format: 'jwk' });
  const thumbprint = createHash('sha256')
    .update(JSON.stringify({ crv, kty, x }))
    .digest('base64url');
  const key = JSON.stringify({
    kty,
    crv,
    alg: 'EdDSA',
    use: 'sig',
    kid: `kilo-web-${thumbprint}`,
    x,
    d,
  });
  process.env.KFACTORY_VIEWER_UTS_CLIENT_KEY = key;
  return key;
}

export const kfactoryViewerBlobStoreId = 'store_kfactory_viewer_e2e';
export const kfactoryViewerTokenPath = path.resolve('test-results/kfactory-viewer/oidc-token');

function loopbackPostgresUrl(postgresUrl: string): URL {
  let url: URL;
  try {
    url = new URL(postgresUrl);
  } catch {
    throw new Error('KFactory viewer E2E requires a loopback PostgreSQL URL');
  }
  let hostname: string;
  try {
    hostname = decodeURIComponent(url.hostname).toLowerCase();
  } catch {
    throw new Error('KFactory viewer E2E requires a loopback PostgreSQL URL');
  }
  const hasEffectiveHostOverride = [...url.searchParams.keys()].some(key => {
    const normalized = key.toLowerCase();
    return normalized === 'host' || normalized === 'port';
  });
  if (!['localhost', '127.0.0.1', '[::1]'].includes(hostname) || hasEffectiveHostOverride) {
    throw new Error('KFactory viewer E2E requires a loopback PostgreSQL URL');
  }
  return url;
}

export function factoryDatabaseUrlFromPostgresUrl(postgresUrl: string): string {
  const url = loopbackPostgresUrl(postgresUrl);
  url.pathname = '/factory';
  return url.toString();
}

export function requiredPostgresUrl(): string {
  const value = process.env.POSTGRES_URL;
  if (!value) {
    throw new Error('POSTGRES_URL is required; run pnpm test:db before KFactory viewer E2E');
  }
  loopbackPostgresUrl(value);
  return value;
}
