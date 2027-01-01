/* eslint-disable import/no-nodejs-modules -- Runs the resolver as a real process to observe its command line contract. */
import { spawnSync } from 'node:child_process';
import type * as NodeFs from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { resolveE2ePorts } from './resolve-e2e-ports.mjs';

const SCRIPT_PATH = join(dirname(fileURLToPath(import.meta.url)), 'resolve-e2e-ports.mjs');

const devStatus = (services: { name: string; port: unknown }[], portOffset = 0): unknown => ({
  portOffset,
  services: services.map(service => ({ group: 'app', status: 'up', ...service })),
  session: 'kilo-dev-test',
});

const runScript = (input: string) =>
  spawnSync(process.execPath, [SCRIPT_PATH], { encoding: 'utf8', input });

describe('e2e port resolution', () => {
  it('uses every port the dev stack reports', () => {
    expect(
      resolveE2ePorts(
        devStatus(
          [
            { name: 'nextjs', port: 3100 },
            { name: 'cloud-agent-next', port: 8894 },
            { name: 'cloudflare-session-ingest', port: 8900 },
            { name: 'uts', port: 8800 },
            { name: 'ai-gateway', port: 3110 },
          ],
          100
        ),
        {}
      )
    ).toStrictEqual({
      LOCAL_BACKEND_ORIGIN: 'http://localhost:3100',
      UTS_ISSUER: 'http://localhost:8800',
      VITE_CLOUD_AGENT_WS_URL: 'ws://localhost:8894',
      VITE_KILO_API_BASE_URL: 'http://localhost:3100',
      VITE_KILO_GATEWAY_URL: 'http://localhost:3110',
      VITE_SESSION_INGEST_WS_URL: 'ws://localhost:8900',
      VITE_UTS_ISSUER: 'http://localhost:8800',
    });
  });

  it('falls back to offset defaults for values that are not usable ports', () => {
    expect(
      resolveE2ePorts(
        devStatus(
          [
            { name: 'nextjs', port: '3000 && echo injected' },
            { name: 'cloud-agent-next', port: 70_000 },
            { name: 'cloudflare-session-ingest', port: -1 },
            { name: 'uts', port: '8800; rm -rf /' },
          ],
          100
        ),
        {}
      )
    ).toStrictEqual({
      LOCAL_BACKEND_ORIGIN: 'http://localhost:3100',
      UTS_ISSUER: 'http://localhost:8900',
      VITE_CLOUD_AGENT_WS_URL: 'ws://localhost:8894',
      VITE_KILO_API_BASE_URL: 'http://localhost:3100',
      VITE_KILO_GATEWAY_URL: 'http://localhost:3110',
      VITE_SESSION_INGEST_WS_URL: 'ws://localhost:8921',
      VITE_UTS_ISSUER: 'http://localhost:8900',
    });
  });

  it('falls back to defaults when the stack reports no services', () => {
    expect(
      resolveE2ePorts({ portOffset: 0, services: [], session: 'kilo-dev-test' }, {})
    ).toStrictEqual({
      LOCAL_BACKEND_ORIGIN: 'http://localhost:3000',
      UTS_ISSUER: 'http://localhost:8800',
      VITE_CLOUD_AGENT_WS_URL: 'ws://localhost:8794',
      VITE_KILO_API_BASE_URL: 'http://localhost:3000',
      VITE_KILO_GATEWAY_URL: 'http://localhost:3010',
      VITE_SESSION_INGEST_WS_URL: 'ws://localhost:8821',
      VITE_UTS_ISSUER: 'http://localhost:8800',
    });
  });

  it('derives fallback ports from canonical configs and shared base ports', async () => {
    const configPorts = new Map([
      ['services/cloud-agent-next/wrangler.jsonc', 18794],
      ['services/session-ingest/wrangler.jsonc', 18821],
      ['services/uts/wrangler.dev.jsonc', 18800],
    ]);
    const suffixFor = (path: unknown) =>
      [...configPorts.keys()].find(suffix => String(path).endsWith(suffix));

    vi.resetModules();
    vi.doMock('node:fs', async importOriginal => {
      const actual = await importOriginal<typeof NodeFs>();
      return {
        ...actual,
        existsSync: (path: unknown) =>
          suffixFor(path) !== undefined ? true : actual.existsSync(path as string),
        readFileSync: (path: unknown, ...rest: unknown[]) => {
          const suffix = suffixFor(path);
          if (suffix === undefined) {
            return (actual.readFileSync as (...args: unknown[]) => unknown)(path, ...rest);
          }
          return `/* block */ { "name": "not // a comment", // line
            "dev": { "port": ${configPorts.get(suffix)}, }, } // trailing`;
        },
      };
    });
    vi.doMock(fileURLToPath(new URL('../../web/ai-gateway-rewrites.mjs', import.meta.url)), () => ({
      LOCAL_WEB_BASE_PORT: 13000,
      LOCAL_AI_GATEWAY_BASE_PORT: 13010,
    }));

    try {
      const { resolveE2ePorts: derivePorts } = await import('./resolve-e2e-ports.mjs');
      const resolved = derivePorts({ portOffset: 0, services: [] }, {});
      const endpoints = Object.fromEntries(
        Object.entries(resolved).map(([key, value]) => {
          const url = new URL(value);
          return [key, `${url.protocol}//:${url.port}`];
        })
      );
      expect(endpoints).toStrictEqual({
        LOCAL_BACKEND_ORIGIN: 'http://:13000',
        UTS_ISSUER: 'http://:18800',
        VITE_CLOUD_AGENT_WS_URL: 'ws://:18794',
        VITE_KILO_API_BASE_URL: 'http://:13000',
        VITE_KILO_GATEWAY_URL: 'http://:13010',
        VITE_SESSION_INGEST_WS_URL: 'ws://:18821',
        VITE_UTS_ISSUER: 'http://:18800',
      });
    } finally {
      vi.doUnmock('node:fs');
      vi.doUnmock(fileURLToPath(new URL('../../web/ai-gateway-rewrites.mjs', import.meta.url)));
      vi.resetModules();
    }
  });

  it('leaves variables that are already set alone', () => {
    expect(
      resolveE2ePorts(devStatus([{ name: 'nextjs', port: 3100 }]), {
        UTS_ISSUER: 'http://localhost:9999',
        VITE_CLOUD_AGENT_WS_URL: 'wss://example.test',
        VITE_KILO_API_BASE_URL: 'https://example.test',
        VITE_UTS_ISSUER: 'http://localhost:9999',
      })
    ).toStrictEqual({
      VITE_KILO_GATEWAY_URL: 'http://localhost:3010',
      VITE_SESSION_INGEST_WS_URL: 'ws://localhost:8821',
    });
  });
});

describe('resolve-e2e-ports command line', () => {
  it('prints quoted exports without repeating a rejected value', () => {
    const result = runScript(
      JSON.stringify(
        devStatus([
          { name: 'nextjs', port: '3000; touch /tmp/should-not-run' },
          { name: 'cloud-agent-next', port: 8894 },
          { name: 'cloudflare-session-ingest', port: 8900 },
        ])
      )
    );

    expect(result.status).toBe(0);
    expect(result.stdout).toBe(
      "export VITE_KILO_API_BASE_URL='http://localhost:3000' LOCAL_BACKEND_ORIGIN='http://localhost:3000' VITE_KILO_GATEWAY_URL='http://localhost:3010' VITE_UTS_ISSUER='http://localhost:8800' UTS_ISSUER='http://localhost:8800' VITE_CLOUD_AGENT_WS_URL='ws://localhost:8894' VITE_SESSION_INGEST_WS_URL='ws://localhost:8900'\n"
    );
    expect(result.stderr).toContain('nextjs reported no usable port');
    expect(result.stdout).not.toContain('should-not-run');
    expect(result.stderr).not.toContain('should-not-run');
  });

  it('fails with a clear message when dev:status prints no JSON', () => {
    const result = runScript('No dev session running\n');

    expect(result.status).toBe(1);
    expect(result.stdout).toBe('');
    expect(result.stderr).toContain('did not print JSON');
  });
});
