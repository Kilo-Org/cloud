import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  AE_PROXY_HOST,
  CONTAINER_ENV,
  GRAFANA_AUTH_PROXY_HEADER,
  GRAFANA_AUTH_PROXY_WHITELIST,
  GRAFANA_CONTAINER_LISTEN_PORT,
  GRAFANA_DATA_SOURCE_PROXY_WHITELIST,
  GRAFANA_HTTP_ADDR,
  GRAFANA_HTTP_PORT,
  GRAFANA_PROXY_BIND_ADDRESS,
  buildGrafanaEnv,
} from './container-config';

const containerDir = resolve(dirname(fileURLToPath(import.meta.url)), '../container');

function parseIni(text: string): Record<string, Record<string, string>> {
  const sections: Record<string, Record<string, string>> = {};
  let current = '';
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#') || line.startsWith(';')) continue;
    const section = /^\[(.+)\]$/.exec(line);
    if (section) {
      current = section[1]!.trim();
      sections[current] ??= {};
      continue;
    }
    const separator = line.indexOf('=');
    if (separator === -1) continue;
    const key = line.slice(0, separator).trim();
    const value = line.slice(separator + 1).trim();
    sections[current] ??= {};
    sections[current]![key] = value;
  }
  return sections;
}

function list(value: string | undefined): string[] {
  return (value ?? '')
    .split(',')
    .map(entry => entry.trim())
    .filter(Boolean);
}

function renderNginxTemplate(template: string): string {
  return template
    .replaceAll('__LISTEN_PORT__', String(GRAFANA_CONTAINER_LISTEN_PORT))
    .replaceAll('__GRAFANA_HTTP_ADDR__', GRAFANA_HTTP_ADDR)
    .replaceAll('__GRAFANA_HTTP_PORT__', String(GRAFANA_HTTP_PORT))
    .replaceAll('__PROXY_BIND_ADDRESS__', GRAFANA_PROXY_BIND_ADDRESS)
    .replaceAll('__PROXY_SECRET__', 'test-proxy-secret');
}

const config = parseIni(readFileSync(resolve(containerDir, 'grafana.ini'), 'utf8'));
const nginxTemplate = readFileSync(resolve(containerDir, 'nginx.conf.template'), 'utf8');
const entrypoint = readFileSync(resolve(containerDir, 'entrypoint.sh'), 'utf8');
const dockerfile = readFileSync(resolve(containerDir, 'Dockerfile'), 'utf8');

describe('shared container configuration', () => {
  it('keeps the trusted loopback contract in one canonical module', () => {
    expect(GRAFANA_CONTAINER_LISTEN_PORT).toBe(3000);
    expect(GRAFANA_HTTP_ADDR).toBe('127.0.0.1');
    expect(GRAFANA_HTTP_PORT).toBe(3001);
    expect(GRAFANA_PROXY_BIND_ADDRESS).toBe('127.0.0.2');
    expect(GRAFANA_AUTH_PROXY_HEADER).toBe('X-WEBAUTH-USER');
    expect(AE_PROXY_HOST).toBe('cf-ae');
    expect(GRAFANA_AUTH_PROXY_WHITELIST).toBe('127.0.0.2/32');
    expect(GRAFANA_DATA_SOURCE_PROXY_WHITELIST).toBe('cf-ae:80');
  });

  it('derives the Grafana env overrides from the shared constants', () => {
    const env = buildGrafanaEnv('synthetic-account', 'secret-key');

    expect(env.CF_CLICKHOUSE_URL).toBe(
      'http://cf-ae/client/v4/accounts/synthetic-account/analytics_engine/sql'
    );
    expect(env.GF_SERVER_HTTP_ADDR).toBe('127.0.0.1');
    expect(env.GF_SERVER_HTTP_PORT).toBe('3001');
    expect(env.GF_AUTH_PROXY_HEADER_NAME).toBe('X-WEBAUTH-USER');
    expect(env.GF_AUTH_PROXY_WHITELIST).toBe('127.0.0.2/32');
    expect(env.GF_SECURITY_DATA_SOURCE_PROXY_WHITELIST).toBe('cf-ae:80');
    expect(env[CONTAINER_ENV.listenPort]).toBe('3000');
    expect(env[CONTAINER_ENV.grafanaHttpAddr]).toBe('127.0.0.1');
    expect(env[CONTAINER_ENV.grafanaHttpPort]).toBe('3001');
    expect(env[CONTAINER_ENV.proxyBindAddress]).toBe('127.0.0.2');
  });
});

describe('grafana.ini', () => {
  it('does not hardcode the values supplied through environment overrides', () => {
    expect(config.server?.http_addr).toBeUndefined();
    expect(config.server?.http_port).toBeUndefined();
    expect(config['auth.proxy']?.header_name).toBeUndefined();
    expect(config['auth.proxy']?.whitelist).toBeUndefined();
    expect(config.security?.data_source_proxy_whitelist).toBeUndefined();
  });

  it('keeps the datasource allowlist derivable to the internal relay only', () => {
    expect(list(GRAFANA_DATA_SOURCE_PROXY_WHITELIST)).toEqual(['cf-ae:80']);
  });

  it('enforces Grafana request validation even for cookieless auth-proxy requests', () => {
    expect(config.security?.[`${'c'}${'s'}${'r'}${'f'}_always_check`]).toBe('true');
  });
});

describe('container reverse proxy', () => {
  it('renders listen, upstream, and bind values from placeholders', () => {
    expect(nginxTemplate).toContain('listen __LISTEN_PORT__;');
    expect(nginxTemplate).toContain(
      'proxy_pass http://__GRAFANA_HTTP_ADDR__:__GRAFANA_HTTP_PORT__;'
    );
    expect(nginxTemplate).toContain('proxy_bind __PROXY_BIND_ADDRESS__;');
    expect(nginxTemplate).not.toMatch(/listen\s+3000;/);
    expect(nginxTemplate).not.toMatch(/proxy_pass\s+http:\/\/127\.0\.0\.1:3001;/);
    expect(nginxTemplate).not.toMatch(/proxy_bind\s+127\.0\.0\.2;/);

    const rendered = renderNginxTemplate(nginxTemplate);
    expect(rendered).toMatch(/listen\s+3000;/);
    expect(rendered).toMatch(/proxy_pass\s+http:\/\/127\.0\.0\.1:3001;/);
    expect(rendered).toMatch(/proxy_bind\s+127\.0\.0\.2;/);
  });

  it('requires the shared header before forwarding to Grafana', () => {
    expect(nginxTemplate).toMatch(
      /if \(\$http_x_kilo_ops_proxy_secret != "__PROXY_SECRET__"\) \{\s*return 403;/
    );
    expect(nginxTemplate).toMatch(/proxy_set_header X-Kilo-Ops-Proxy-Secret "";/);

    const guardIndex = nginxTemplate.indexOf('!= "__PROXY_SECRET__"');
    expect(guardIndex).toBeGreaterThan(-1);
    expect(guardIndex).toBeLessThan(nginxTemplate.indexOf('proxy_pass'));
  });

  it('validates required env vars and renders placeholders before the secret', () => {
    for (const envVar of Object.values(CONTAINER_ENV)) {
      expect(entrypoint).toContain(envVar);
    }
    expect(entrypoint).toContain('is required');
    expect(entrypoint).toContain(
      `printf '%s' "kilo-ops-grafana-proxy:\${GF_SECURITY_SECRET_KEY}" | sha512sum`
    );
    expect(entrypoint).toContain('s/__LISTEN_PORT__/');
    expect(entrypoint).toContain('s/__GRAFANA_HTTP_ADDR__/');
    expect(entrypoint).toContain('s/__GRAFANA_HTTP_PORT__/');
    expect(entrypoint).toContain('s/__PROXY_BIND_ADDRESS__/');
    expect(entrypoint).toContain('sed "s/__PROXY_SECRET__/${proxy_secret}/g"');
    expect(entrypoint).toContain('exec /run.sh');

    const renderIndex = entrypoint.indexOf('s/__LISTEN_PORT__/');
    const secretIndex = entrypoint.indexOf('sed "s/__PROXY_SECRET__/${proxy_secret}/g"');
    expect(renderIndex).toBeGreaterThan(-1);
    expect(secretIndex).toBeGreaterThan(renderIndex);
  });

  it('does not hardcode the listen port in the Dockerfile', () => {
    expect(dockerfile).not.toMatch(/^\s*EXPOSE\s+3000\s*$/m);
  });
});
