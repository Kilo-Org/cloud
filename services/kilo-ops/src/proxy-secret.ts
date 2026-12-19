const PROXY_SECRET_DOMAIN = 'kilo-ops-grafana-proxy:';

export const GRAFANA_PROXY_SECRET_HEADER = 'X-Kilo-Ops-Proxy-Secret';

/** Derives the header value the container proxy checks, matching entrypoint.sh. */
export async function deriveGrafanaProxySecret(secret: string): Promise<string> {
  const input = new TextEncoder().encode(`${PROXY_SECRET_DOMAIN}${secret}`);
  const digest = await crypto.subtle.digest('SHA-256', input);
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
}

/** Returns a copy of the request with the proxy header set to the derived value. */
export function withGrafanaProxySecret(request: Request, secret: string): Request {
  const headers = new Headers(request.headers);
  headers.set(GRAFANA_PROXY_SECRET_HEADER, secret);
  return new Request(request, { headers });
}
