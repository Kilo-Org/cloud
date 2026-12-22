const PROXY_SECRET_DOMAIN = 'kilo-ops-grafana-proxy:';
const PROXY_SECRET_FINGERPRINT_DOMAIN = 'kilo-ops-grafana-proxy-fingerprint:';
const PROXY_SECRET_DERIVATION_VERSION = 1;

export const GRAFANA_PROXY_SECRET_HEADER = 'X-Kilo-Ops-Proxy-Secret';

/** Nginx `$http_*` variable that exposes the canonical proxy-secret header. */
export const GRAFANA_PROXY_SECRET_NGINX_VAR = `$http_${GRAFANA_PROXY_SECRET_HEADER.toLowerCase().replace(/-/g, '_')}`;

export type GrafanaProxySecretContract = {
  version: number;
  derivationDomain: string;
  headerName: string;
  nginxVar: string;
};

const GRAFANA_PROXY_SECRET_CONTRACT: Readonly<GrafanaProxySecretContract> = {
  version: PROXY_SECRET_DERIVATION_VERSION,
  derivationDomain: PROXY_SECRET_DOMAIN,
  headerName: GRAFANA_PROXY_SECRET_HEADER,
  nginxVar: GRAFANA_PROXY_SECRET_NGINX_VAR,
};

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
 * Stable fingerprint for a container's start contract, persisted in Durable Object storage so a
 * fresh instance can tell which secret and proxy-header contract the still-running container was
 * started with. The header name, nginx variable, and derivation version are part of the
 * fingerprint so any contract change forces a restart instead of serving mismatched headers.
 */
export async function fingerprintGrafanaProxySecret(
  secret: string,
  contract: Readonly<GrafanaProxySecretContract> = GRAFANA_PROXY_SECRET_CONTRACT
): Promise<string> {
  const descriptor = JSON.stringify([
    contract.version,
    contract.derivationDomain,
    contract.headerName,
    contract.nginxVar,
    secret,
  ]);
  return sha512Hex(`${PROXY_SECRET_FINGERPRINT_DOMAIN}${descriptor}`);
}

/** Returns a copy of the request with the proxy header set to the derived value. */
export function withGrafanaProxySecret(request: Request, secret: string): Request {
  const headers = new Headers(request.headers);
  headers.set(GRAFANA_PROXY_SECRET_HEADER, secret);
  return new Request(request, { headers });
}
