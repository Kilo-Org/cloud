// Single source of truth for the Grafana container's network layout, auth-proxy
// trust boundary, and internal Analytics Engine relay. The Worker supplies
// GRAFANA_CONTAINER_ENV to the container through GrafanaContainer.envVars; the
// nginx template and grafana.ini reference the same environment variable names
// (__NAME__ placeholders in nginx, ${NAME} in Grafana's config), and
// entrypoint.sh fails fast when any required variable is missing.
export const GRAFANA_CONTAINER_PORT = 3000;
export const GRAFANA_HTTP_ADDR = '127.0.0.1';
export const GRAFANA_HTTP_PORT = 3001;
export const GRAFANA_PROXY_BIND_ADDR = '127.0.0.2';
export const GRAFANA_AUTH_PROXY_HEADER = 'X-WEBAUTH-USER';
export const AE_PROXY_HOST = 'cf-ae';
export const AE_PROXY_ALLOWLIST = `${AE_PROXY_HOST}:80`;

export const GRAFANA_CONTAINER_ENV: Readonly<Record<string, string>> = {
  KILO_OPS_CONTAINER_PORT: String(GRAFANA_CONTAINER_PORT),
  KILO_OPS_GRAFANA_HTTP_ADDR: GRAFANA_HTTP_ADDR,
  KILO_OPS_GRAFANA_HTTP_PORT: String(GRAFANA_HTTP_PORT),
  KILO_OPS_GRAFANA_PROXY_BIND_ADDR: GRAFANA_PROXY_BIND_ADDR,
  KILO_OPS_GRAFANA_AUTH_PROXY_HEADER: GRAFANA_AUTH_PROXY_HEADER,
  KILO_OPS_AE_PROXY_ALLOWLIST: AE_PROXY_ALLOWLIST,
};
