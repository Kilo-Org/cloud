import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  LATENCY_INGEST_DEVELOPMENT_ORIGIN,
  LATENCY_INGEST_DEVELOPMENT_PORT,
  LATENCY_INGEST_LOCAL_SERVICE_NAME,
  LATENCY_INGEST_PRODUCTION_HOST,
  LATENCY_INGEST_PRODUCTION_ORIGIN,
  LATENCY_INGEST_SERVICE_NAME,
} from '@kilocode/worker-uts-auth';
import { describe, expect, it } from 'vitest';

function read(relativePath: string): string {
  return readFileSync(fileURLToPath(new URL(relativePath, import.meta.url).href), 'utf8');
}

/** wrangler.jsonc is JSON with comments; strip only full-line comments and trailing commas. */
function parseWrangler(source: string): {
  name: string;
  dev: { port: number };
  routes: { pattern: string }[];
  services: { binding: string; props?: { caller?: string } }[];
  env: {
    local: {
      name: string;
      services: { binding: string; props?: { caller?: string } }[];
    };
  };
} {
  const withoutComments = source.replace(/^\s*\/\/.*$/gm, '');
  return JSON.parse(withoutComments.replace(/,\s*([}\]])/g, '$1'));
}

function parseEnv(source: string): Record<string, string> {
  const entries: Record<string, string> = {};
  for (const rawLine of source.split('\n')) {
    const match = /^([A-Z0-9_]+)=(.*)$/.exec(rawLine.trim());
    const name = match?.[1];
    const value = match?.[2];
    if (name !== undefined && value !== undefined) entries[name] = value;
  }
  return entries;
}

function readLocalMobileUrl(source: string, key: string): string | undefined {
  const lines = source.split('\n');
  const start = lines.findIndex(line => line === `  ${key}:`);
  if (start === -1) return undefined;
  for (const line of lines.slice(start + 1)) {
    if (!line.startsWith('    ')) break;
    const match = /^ {4}dev:\s*(\S+)\s*$/.exec(line);
    if (match?.[1] !== undefined) return match[1];
  }
  return undefined;
}

describe('latency-ingest shared contract', () => {
  it('matches the wrangler deployment identity, route, port, and bindings', () => {
    const wrangler = parseWrangler(read('../wrangler.jsonc'));

    expect(wrangler.name).toBe(LATENCY_INGEST_SERVICE_NAME);
    expect(wrangler.dev.port).toBe(LATENCY_INGEST_DEVELOPMENT_PORT);
    expect(wrangler.routes[0]?.pattern).toBe(new URL(LATENCY_INGEST_PRODUCTION_ORIGIN).hostname);
    expect(wrangler.routes[0]?.pattern).toBe(LATENCY_INGEST_PRODUCTION_HOST);
    expect(wrangler.services.find(service => service.binding === 'STS')?.props?.caller).toBe(
      LATENCY_INGEST_SERVICE_NAME
    );
    expect(wrangler.services.find(service => service.binding === 'UTS_FEED')?.props?.caller).toBe(
      LATENCY_INGEST_SERVICE_NAME
    );

    const local = wrangler.env.local;
    expect(local.name).toBe(LATENCY_INGEST_LOCAL_SERVICE_NAME);
    expect(local.services.find(service => service.binding === 'UTS_FEED')?.props?.caller).toBe(
      LATENCY_INGEST_LOCAL_SERVICE_NAME
    );
  });

  it('matches the STS policy workload', () => {
    const policy = read('../../../services/sts/policy/latency-ingest.yaml');
    const match = /^workload:\s*(\S+)\s*$/m.exec(policy);

    expect(match?.[1]).toBe(LATENCY_INGEST_SERVICE_NAME);
  });

  it('matches the local mobile environment templates', () => {
    const mobileExample = parseEnv(read('../../../apps/mobile/.env.local.example'));
    expect(mobileExample.LATENCY_INGEST_URL).toBe(LATENCY_INGEST_DEVELOPMENT_ORIGIN);

    const localConfig = read('../../../config/env/local.yaml');
    expect(readLocalMobileUrl(localConfig, 'LOCAL_MOBILE_LATENCY_INGEST_URL')).toBe(
      LATENCY_INGEST_DEVELOPMENT_ORIGIN
    );
  });
});
