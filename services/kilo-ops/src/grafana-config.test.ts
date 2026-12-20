import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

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
  it('requires the shared header before forwarding to Grafana', () => {
    expect(nginxTemplate).toMatch(/listen\s+3000;/);
    expect(nginxTemplate).toMatch(/proxy_pass\s+http:\/\/127\.0\.0\.1:3001;/);
    expect(nginxTemplate).toMatch(/proxy_bind\s+127\.0\.0\.2;/);
    expect(nginxTemplate).toMatch(
      /if \(\$http___PROXY_HEADER_VAR__ != "__PROXY_SECRET__"\) \{\s*return 403;/
    );
    expect(nginxTemplate).toMatch(/proxy_set_header __PROXY_HEADER_NAME__ "";/);

    const guardIndex = nginxTemplate.indexOf('!= "__PROXY_SECRET__"');
    expect(guardIndex).toBeGreaterThan(-1);
    expect(guardIndex).toBeLessThan(nginxTemplate.indexOf('proxy_pass'));
  });

  it('renders the proxy secret and header from the Worker-injected environment', () => {
    expect(entrypoint).toContain('if [ -z "${GRAFANA_PROXY_SECRET:-}" ]; then');
    expect(entrypoint).toContain('if [ -z "${GRAFANA_PROXY_SECRET_HEADER:-}" ]; then');
    expect(entrypoint).not.toContain('sha256sum');
    expect(entrypoint).toContain("tr '[:upper:]-' '[:lower:]_'");
    expect(entrypoint).toContain('s/__PROXY_SECRET__/${GRAFANA_PROXY_SECRET}/g');
    expect(entrypoint).toContain('s/__PROXY_HEADER_VAR__/${proxy_header_var}/g');
    expect(entrypoint).toContain('s/__PROXY_HEADER_NAME__/${GRAFANA_PROXY_SECRET_HEADER}/g');
    expect(entrypoint).toContain('exec /run.sh');
  });
});
