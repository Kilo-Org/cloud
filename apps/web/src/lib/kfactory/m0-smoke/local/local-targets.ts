export class LocalTargetError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LocalTargetError';
  }
}

export type LocalTargets = {
  apiBaseUrl: string;
  blobUrl: string;
};

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);

function parseLoopbackOrigin(name: string, raw: string | undefined): URL {
  if (!raw || raw.trim().length === 0) {
    throw new LocalTargetError(`${name} must be set explicitly for local KFactory E2E`);
  }
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new LocalTargetError(`${name} must be a valid absolute URL`);
  }
  if (url.protocol !== 'http:') {
    throw new LocalTargetError(`${name} must use http on a loopback target`);
  }
  if (url.username || url.password) {
    throw new LocalTargetError(`${name} must not embed credentials`);
  }
  if (url.search || url.hash) {
    throw new LocalTargetError(`${name} must not include a query string or fragment`);
  }
  if (url.pathname !== '/') {
    throw new LocalTargetError(`${name} must be an origin without a path`);
  }
  const hostname = url.hostname.toLowerCase();
  if (!LOOPBACK_HOSTS.has(hostname)) {
    throw new LocalTargetError(`${name} must target loopback (localhost, 127.0.0.1 or ::1)`);
  }
  return url;
}

export function assertLocalOnlyTargets(
  targets: { apiBaseUrl?: string | undefined; blobUrl?: string | undefined },
  env: Record<string, string | undefined> = process.env
): LocalTargets {
  if (env.VERCEL_ENV?.trim() === 'production' || env.VERCEL?.trim() === '1') {
    throw new LocalTargetError('Local KFactory E2E refuses to run in a Vercel environment');
  }
  if (env.KFACTORY_VIEWER_MODE === 'production') {
    throw new LocalTargetError('Local KFactory E2E refuses a production mode');
  }
  const api = parseLoopbackOrigin('Local KFactory API base URL', targets.apiBaseUrl);
  const blob = parseLoopbackOrigin('Local Blob storage URL', targets.blobUrl);
  if (api.origin === blob.origin) {
    throw new LocalTargetError('Local KFactory API and Blob storage must use distinct origins');
  }
  return { apiBaseUrl: api.origin, blobUrl: blob.origin };
}
