import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  GRAFANA_PROXY_SECRET_ENV,
  GRAFANA_PROXY_SECRET_HEADER,
  GRAFANA_PROXY_SECRET_HEADER_ENV,
  GRAFANA_PROXY_SECRET_NGINX_VAR,
  GRAFANA_PROXY_SECRET_NGINX_VAR_ENV,
} from './proxy-secret';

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

const config = parseIni(readFileSync(resolve(containerDir, 'grafana.ini'), 'utf8'));
const nginxTemplate = readFileSync(resolve(containerDir, 'nginx.conf.template'), 'utf8');
const entrypoint = readFileSync(resolve(containerDir, 'entrypoint.sh'), 'utf8');

describe('grafana.ini', () => {
  it('trusts auth.proxy only from the local reverse proxy address', () => {
    const whitelist = list(config['auth.proxy']?.whitelist);
    expect(whitelist).toEqual(['127.0.0.2/32']);
    expect(config.server?.http_addr).toBe('127.0.0.1');
    expect(config.server?.http_port).toBe('3001');
  });

  it('limits the datasource proxy to the internal Analytics Engine relay', () => {
    const whitelist = list(config.security?.data_source_proxy_whitelist);
    expect(whitelist).toEqual(['cf-ae:80']);
  });
});

describe('container reverse proxy', () => {
  it('requires the injected shared header before forwarding to Grafana', () => {
    expect(nginxTemplate).toMatch(/listen\s+3000;/);
    expect(nginxTemplate).toMatch(/proxy_pass\s+http:\/\/127\.0\.0\.1:3001;/);
    expect(nginxTemplate).toMatch(/proxy_bind\s+127\.0\.0\.2;/);
    expect(nginxTemplate).toContain(
      'if (__PROXY_NGINX_VAR__ != "__PROXY_SECRET__") {\n        return 403;'
    );
    expect(nginxTemplate).toContain('proxy_set_header __PROXY_HEADER__ "";');

    const guardIndex = nginxTemplate.indexOf('!= "__PROXY_SECRET__"');
    expect(guardIndex).toBeGreaterThan(-1);
    expect(guardIndex).toBeLessThan(nginxTemplate.indexOf('proxy_pass'));
  });

  it('validates and substitutes the Worker-injected proxy contract on container start', () => {
    expect(entrypoint).toContain('if [ -z "${GF_SECURITY_SECRET_KEY:-}" ]; then');
    expect(entrypoint).toContain(`\${${GRAFANA_PROXY_SECRET_ENV}:-}`);
    expect(entrypoint).toContain(`\${${GRAFANA_PROXY_SECRET_HEADER_ENV}:-}`);
    expect(entrypoint).toContain(`\${${GRAFANA_PROXY_SECRET_NGINX_VAR_ENV}:-}`);
    expect(entrypoint).not.toContain('sha512sum');
    expect(entrypoint).toContain('s/__PROXY_SECRET__/${proxy_secret}/g');
    expect(entrypoint).toContain('s/__PROXY_HEADER__/${proxy_header}/g');
    expect(entrypoint).toContain('s/__PROXY_NGINX_VAR__/${proxy_nginx_var}/g');
    expect(entrypoint).toContain('nginx -t -c /tmp/nginx.conf');
    expect(entrypoint).toContain('exec /run.sh');
  });

  it('uses the canonical header contract from proxy-secret.ts', () => {
    expect(GRAFANA_PROXY_SECRET_HEADER).toBe('X-Kilo-Ops-Proxy-Secret');
    expect(GRAFANA_PROXY_SECRET_NGINX_VAR).toBe('$http_x_kilo_ops_proxy_secret');
  });
});
