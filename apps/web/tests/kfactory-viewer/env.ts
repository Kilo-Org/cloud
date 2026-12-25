import path from 'node:path';

const primaryPort = Number(process.env.KFACTORY_VIEWER_PORT ?? '3310');

export const kfactoryViewerPorts = {
  primary: primaryPort,
  disabled: primaryPort + 10,
  missingStores: primaryPort + 20,
  blob: Number(process.env.KFACTORY_VIEWER_BLOB_PORT ?? String(primaryPort + 1)),
} as const;

export function kfactoryViewerBaseUrl(port: number): string {
  return `http://localhost:${port}`;
}

export const kfactoryViewerBaseUrls = {
  primary: kfactoryViewerBaseUrl(kfactoryViewerPorts.primary),
  disabled: kfactoryViewerBaseUrl(kfactoryViewerPorts.disabled),
  missingStores: kfactoryViewerBaseUrl(kfactoryViewerPorts.missingStores),
} as const;

export const kfactoryViewerBlobUrl = `http://localhost:${kfactoryViewerPorts.blob}`;
export const kfactoryViewerBlobStoreId = 'store_kfactory_viewer_e2e';
export const kfactoryViewerTokenPath = path.resolve('test-results/kfactory-viewer/oidc-token');

export function factoryDatabaseUrlFromPostgresUrl(postgresUrl: string): string {
  const url = new URL(postgresUrl);
  url.pathname = '/factory';
  return url.toString();
}

export function requiredPostgresUrl(): string {
  const value = process.env.POSTGRES_URL;
  if (!value) {
    throw new Error('POSTGRES_URL is required; run pnpm test:db before KFactory viewer E2E');
  }
  return value;
}
