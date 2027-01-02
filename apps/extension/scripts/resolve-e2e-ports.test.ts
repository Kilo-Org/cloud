/* eslint-disable import/no-nodejs-modules -- Runs the resolver as a real process to observe its command line contract. */
import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { resolveE2ePorts } from './resolve-e2e-ports.mjs';

const SCRIPT_PATH = join(dirname(fileURLToPath(import.meta.url)), 'resolve-e2e-ports.mjs');

const DEFAULT_PORTS = {
  'ai-gateway': 3010,
  'cloud-agent-next': 8794,
  'cloudflare-session-ingest': 8821,
  nextjs: 3000,
  uts: 8800,
};

const devStatus = (
  services: { name: string; port: unknown }[],
  portOffset = 0,
  defaultPorts: Record<string, unknown> = DEFAULT_PORTS
): unknown => ({
  defaultPorts,
  portOffset,
  services: services.map(service => ({ group: 'app', status: 'up', ...service })),
  session: 'kilo-dev-test',
});

const runScript = (input: string) =>
  spawnSync(process.execPath, [SCRIPT_PATH], { encoding: 'utf8', input });

const localHost = ['local', 'host'].join('');
const localUrl = (port: number, scheme = 'http') => `${scheme}://${localHost}:${port}`;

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

  it('falls back to defaultPorts for values that are not usable ports', () => {
    expect(
      resolveE2ePorts(
        devStatus(
          [
            { name: 'nextjs', port: '3000 && echo injected' },
            { name: 'cloud-agent-next', port: 70_000 },
            { name: 'cloudflare-session-ingest', port: -1 },
            { name: 'uts', port: '8800; rm -rf /' },
          ],
          100,
          {
            'ai-gateway': 4110,
            'cloud-agent-next': 7894,
            'cloudflare-session-ingest': 7921,
            nextjs: 4100,
            uts: 7900,
          }
        ),
        {}
      )
    ).toStrictEqual({
      LOCAL_BACKEND_ORIGIN: localUrl(4100),
      UTS_ISSUER: localUrl(7900),
      VITE_CLOUD_AGENT_WS_URL: localUrl(7894, 'ws'),
      VITE_KILO_API_BASE_URL: localUrl(4100),
      VITE_KILO_GATEWAY_URL: localUrl(4110),
      VITE_SESSION_INGEST_WS_URL: localUrl(7921, 'ws'),
      VITE_UTS_ISSUER: localUrl(7900),
    });
  });

  it('falls back to defaultPorts when the stack reports no services', () => {
    expect(
      resolveE2ePorts(
        {
          defaultPorts: {
            'ai-gateway': 4010,
            'cloud-agent-next': 6894,
            'cloudflare-session-ingest': 6921,
            nextjs: 4000,
            uts: 6900,
          },
          portOffset: 0,
          services: [],
          session: 'kilo-dev-test',
        },
        {}
      )
    ).toStrictEqual({
      LOCAL_BACKEND_ORIGIN: localUrl(4000),
      UTS_ISSUER: localUrl(6900),
      VITE_CLOUD_AGENT_WS_URL: localUrl(6894, 'ws'),
      VITE_KILO_API_BASE_URL: localUrl(4000),
      VITE_KILO_GATEWAY_URL: localUrl(4010),
      VITE_SESSION_INGEST_WS_URL: localUrl(6921, 'ws'),
      VITE_UTS_ISSUER: localUrl(6900),
    });
  });

  it('throws when neither services nor defaultPorts supplies a required port', () => {
    expect(() => resolveE2ePorts({ defaultPorts: {}, services: [], session: 's' }, {})).toThrow(
      /no usable port for nextjs/
    );
    expect(() =>
      resolveE2ePorts(
        devStatus([{ name: 'nextjs', port: 3100 }], 0, { 'ai-gateway': 0, nextjs: 3100 }),
        {}
      )
    ).toThrow(/no usable port for ai-gateway/);
  });

  it('falls back to offset defaults when dev:status omits defaultPorts', () => {
    expect(
      resolveE2ePorts({ portOffset: 100, services: [], session: 'kilo-dev-test' }, {})
    ).toStrictEqual({
      LOCAL_BACKEND_ORIGIN: localUrl(3100),
      UTS_ISSUER: localUrl(8900),
      VITE_CLOUD_AGENT_WS_URL: localUrl(8894, 'ws'),
      VITE_KILO_API_BASE_URL: localUrl(3100),
      VITE_KILO_GATEWAY_URL: localUrl(3110),
      VITE_SESSION_INGEST_WS_URL: localUrl(8921, 'ws'),
      VITE_UTS_ISSUER: localUrl(8900),
    });
  });

  it('leaves variables that are already set alone', () => {
    expect(
      resolveE2ePorts(
        {
          defaultPorts: { 'ai-gateway': 3010, 'cloudflare-session-ingest': 8821 },
          portOffset: 0,
          services: [],
          session: 'kilo-dev-test',
        },
        {
          UTS_ISSUER: 'https://example.test/uts',
          VITE_CLOUD_AGENT_WS_URL: 'wss://example.test',
          VITE_KILO_API_BASE_URL: 'https://example.test',
          VITE_UTS_ISSUER: 'https://example.test/uts',
        }
      )
    ).toStrictEqual({
      VITE_KILO_GATEWAY_URL: localUrl(3010),
      VITE_SESSION_INGEST_WS_URL: localUrl(8821, 'ws'),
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
