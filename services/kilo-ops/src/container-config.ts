import { GRAFANA_PROXY_SECRET_HEADER } from './proxy-secret';

// Single source of truth for the Grafana container network/auth contract.
// The Worker passes these values to the container, Grafana consumes the GF_*
// overrides, and the entrypoint renders the nginx placeholders from the
// KILO_OPS_* values. Container config files must not hardcode these literals.

export const GRAFANA_CONTAINER_LISTEN_PORT = 3000;
export const GRAFANA_HTTP_ADDR = '127.0.0.1';
export const GRAFANA_HTTP_PORT = 3001;
export const GRAFANA_PROXY_BIND_ADDRESS = '127.0.0.2';
export const GRAFANA_AUTH_PROXY_HEADER = 'X-WEBAUTH-USER';

// Hostname the Grafana datasource uses. Requests to this host are caught by
// the outbound handler and forwarded to the real Cloudflare AE SQL API from
// the Worker runtime (the container cannot reach api.cloudflare.com itself).
export const AE_PROXY_HOST = 'cf-ae';

export const GRAFANA_AUTH_PROXY_WHITELIST = `${GRAFANA_PROXY_BIND_ADDRESS}/32`;
export const GRAFANA_DATA_SOURCE_PROXY_WHITELIST = `${AE_PROXY_HOST}:80`;

export const CONTAINER_ENV = {
  listenPort: 'KILO_OPS_LISTEN_PORT',
  grafanaHttpAddr: 'KILO_OPS_GRAFANA_HTTP_ADDR',
  grafanaHttpPort: 'KILO_OPS_GRAFANA_HTTP_PORT',
  proxyBindAddress: 'KILO_OPS_PROXY_BIND_ADDRESS',
  proxySecret: 'KILO_OPS_PROXY_SECRET',
  proxySecretHeader: 'KILO_OPS_PROXY_SECRET_HEADER',
} as const;

export function buildGrafanaEnv(
  accountId: string,
  secretKey: string,
  proxySecret: string
): Record<string, string> {
  return {
    // Datasource URL points at the fake internal host; outbound handler
    // proxies to the real Cloudflare AE SQL API and injects the token.
    CF_CLICKHOUSE_URL: `http://${AE_PROXY_HOST}/client/v4/accounts/${accountId}/analytics_engine/sql`,
    CF_ACCOUNT_ID: accountId,
    GF_SECURITY_SECRET_KEY: secretKey,
    GF_SERVER_HTTP_ADDR: GRAFANA_HTTP_ADDR,
    GF_SERVER_HTTP_PORT: String(GRAFANA_HTTP_PORT),
    GF_AUTH_PROXY_HEADER_NAME: GRAFANA_AUTH_PROXY_HEADER,
    GF_AUTH_PROXY_WHITELIST: GRAFANA_AUTH_PROXY_WHITELIST,
    GF_SECURITY_DATA_SOURCE_PROXY_WHITELIST: GRAFANA_DATA_SOURCE_PROXY_WHITELIST,
    [CONTAINER_ENV.listenPort]: String(GRAFANA_CONTAINER_LISTEN_PORT),
    [CONTAINER_ENV.grafanaHttpAddr]: GRAFANA_HTTP_ADDR,
    [CONTAINER_ENV.grafanaHttpPort]: String(GRAFANA_HTTP_PORT),
    [CONTAINER_ENV.proxyBindAddress]: GRAFANA_PROXY_BIND_ADDRESS,
    [CONTAINER_ENV.proxySecret]: proxySecret,
    [CONTAINER_ENV.proxySecretHeader]: GRAFANA_PROXY_SECRET_HEADER,
  };
}
