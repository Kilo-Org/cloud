const PROXY_SECRET_DOMAIN = 'kilo-ops-grafana-proxy:';
const PROXY_SECRET_FINGERPRINT_DOMAIN = 'kilo-ops-grafana-proxy-fingerprint:';

export const GRAFANA_PROXY_SECRET_HEADER = 'X-Kilo-Ops-Proxy-Secret';

/** Nginx `$http_*` variable that exposes the canonical proxy-secret header. */
export const GRAFANA_PROXY_SECRET_NGINX_VAR = `$http_${GRAFANA_PROXY_SECRET_HEADER.toLowerCase().replace(/-/g, '_')}`;

export const GRAFANA_PROXY_SECRET_ENV = 'KILO_OPS_PROXY_SECRET';
export const GRAFANA_PROXY_SECRET_HEADER_ENV = 'KILO_OPS_PROXY_SECRET_HEADER';
export const GRAFANA_PROXY_SECRET_NGINX_VAR_ENV = 'KILO_OPS_PROXY_SECRET_NGINX_VAR';

async function sha512Hex(value: string): Promise<string> {
  const input = new TextEncoder().encode(value);
  const digest = await crypto.subtle.digest('SHA-512', input);
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
}

/** Derives the header value the container proxy checks. */
export async function deriveGrafanaProxySecret(secret: string): Promise<string> {
  return sha512Hex(`${PROXY_SECRET_DOMAIN}${secret}`);
}

/**
 * Stable fingerprint for a container's start secret, persisted in Durable Object storage so a
 * fresh instance can tell which secret the still-running container was started with.
 */
export async function fingerprintGrafanaProxySecret(secret: string): Promise<string> {
  return sha512Hex(`${PROXY_SECRET_FINGERPRINT_DOMAIN}${secret}`);
}

/** Returns a copy of the request with the proxy header set to the derived value. */
export function withGrafanaProxySecret(request: Request, secret: string): Request {
  const headers = new Headers(request.headers);
  headers.set(GRAFANA_PROXY_SECRET_HEADER, secret);
  return new Request(request, { headers });
}
