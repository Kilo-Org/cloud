import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  AE_PROXY_ALLOWLIST,
  GRAFANA_AUTH_PROXY_HEADER,
  GRAFANA_CONTAINER_ENV,
  GRAFANA_CONTAINER_PORT,
  GRAFANA_HTTP_ADDR,
  GRAFANA_HTTP_PORT,
  GRAFANA_PROXY_BIND_ADDR,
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

function resolveEnv(value: string | undefined): string | undefined {
  return value?.replace(/\$\{([A-Z0-9_]+)\}/g, (match, name: string) => {
    return GRAFANA_CONTAINER_ENV[name] ?? match;
  });
}

function renderNginxTemplate(template: string): string {
  return template.replace(/__([A-Z0-9_]+)__/g, (match, name: string) => {
    return GRAFANA_CONTAINER_ENV[name] ?? match;
  });
}

const grafanaIni = readFileSync(resolve(containerDir, 'grafana.ini'), 'utf8');
const config = parseIni(grafanaIni);
const nginxTemplate = readFileSync(resolve(containerDir, 'nginx.conf.template'), 'utf8');
const renderedNginx = renderNginxTemplate(nginxTemplate);
const entrypoint = readFileSync(resolve(containerDir, 'entrypoint.sh'), 'utf8');
const dockerfile = readFileSync(resolve(containerDir, 'Dockerfile'), 'utf8');

describe('container configuration contract', () => {
  it('maps every template and config environment reference to a canonical env entry', () => {
    const nginxPlaceholders = [
      ...new Set((nginxTemplate.match(/__[A-Z0-9_]+__/g) ?? []).map(token => token.slice(2, -2))),
    ].filter(name => name !== 'PROXY_SECRET');
    expect(nginxPlaceholders.length).toBeGreaterThan(0);
    for (const name of nginxPlaceholders) {
      expect(GRAFANA_CONTAINER_ENV).toHaveProperty(name);
    }

    const iniRefs = [
      ...new Set((grafanaIni.match(/\$\{([A-Z0-9_]+)\}/g) ?? []).map(token => token.slice(2, -1))),
    ].filter(name => name !== 'GF_SECURITY_SECRET_KEY');
    expect(iniRefs.length).toBeGreaterThan(0);
    for (const name of iniRefs) {
      expect(GRAFANA_CONTAINER_ENV).toHaveProperty(name);
    }

    const referenced = new Set([...nginxPlaceholders, ...iniRefs]);
    for (const name of Object.keys(GRAFANA_CONTAINER_ENV)) {
      expect(referenced.has(name)).toBe(true);
    }
  });

  it('requires every canonical env variable in the container entrypoint', () => {
    const required = new Set(entrypoint.match(/KILO_OPS_[A-Z0-9_]+/g) ?? []);
    expect([...required].sort()).toEqual(Object.keys(GRAFANA_CONTAINER_ENV).sort());
  });

  it('keeps the Dockerfile exposed port aligned with the canonical container port', () => {
    expect(dockerfile).toContain(`ARG GRAFANA_CONTAINER_PORT=${GRAFANA_CONTAINER_PORT}`);
    expect(dockerfile).toContain('EXPOSE ${GRAFANA_CONTAINER_PORT}');
  });
});

describe('grafana.ini', () => {
  it('trusts auth.proxy only from the local reverse proxy address', () => {
    const whitelist = list(resolveEnv(config['auth.proxy']?.whitelist));
    expect(whitelist).toEqual([`${GRAFANA_PROXY_BIND_ADDR}/32`]);
    expect(resolveEnv(config.server?.http_addr)).toBe(GRAFANA_HTTP_ADDR);
    expect(resolveEnv(config.server?.http_port)).toBe(String(GRAFANA_HTTP_PORT));
    expect(resolveEnv(config['auth.proxy']?.header_name)).toBe(GRAFANA_AUTH_PROXY_HEADER);
  });

  it('limits the datasource proxy to the internal Analytics Engine relay', () => {
    const whitelist = list(resolveEnv(config.security?.data_source_proxy_whitelist));
    expect(whitelist).toEqual([AE_PROXY_ALLOWLIST]);
  });
});

describe('container reverse proxy', () => {
  it('requires the shared header before forwarding to Grafana', () => {
    expect(renderedNginx).toMatch(new RegExp(`listen\\s+${GRAFANA_CONTAINER_PORT};`));
    expect(renderedNginx).toMatch(
      new RegExp(
        `proxy_pass\\s+http://${GRAFANA_HTTP_ADDR.replace(/\./g, '\\.')}:${GRAFANA_HTTP_PORT};`
      )
    );
    expect(renderedNginx).toMatch(
      new RegExp(`proxy_bind\\s+${GRAFANA_PROXY_BIND_ADDR.replace(/\./g, '\\.')};`)
    );
    expect(renderedNginx).toMatch(
      /if \(\$http_x_kilo_ops_proxy_secret != "__PROXY_SECRET__"\) \{\s*return 403;/
    );
    expect(renderedNginx).toMatch(/proxy_set_header X-Kilo-Ops-Proxy-Secret "";/);

    const guardIndex = renderedNginx.indexOf('!= "__PROXY_SECRET__"');
    expect(guardIndex).toBeGreaterThan(-1);
    expect(guardIndex).toBeLessThan(renderedNginx.indexOf('proxy_pass'));
  });

  it('derives the header from the Grafana secret when the container starts', () => {
    expect(entrypoint).toContain('if [ -z "${GF_SECURITY_SECRET_KEY:-}" ]; then');
    expect(entrypoint).toContain(
      `printf '%s' "kilo-ops-grafana-proxy:\${GF_SECURITY_SECRET_KEY}" | sha256sum`
    );
    expect(entrypoint).toContain(`sed -i "s/__PROXY_SECRET__/\${proxy_secret}/g" /tmp/nginx.conf`);
    expect(entrypoint).toContain('exec /run.sh');
  });
});
