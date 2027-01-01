/* eslint-disable import/no-nodejs-modules -- Runs the resolver as a real process to observe its command line contract. */
import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { resolveE2ePorts } from './resolve-e2e-ports.mjs';

const SCRIPT_PATH = join(dirname(fileURLToPath(import.meta.url)), 'resolve-e2e-ports.mjs');

const BASE_DEFAULT_PORTS = {
  'ai-gateway': 3010,
  'cloud-agent-next': 8794,
  'cloudflare-session-ingest': 8821,
  nextjs: 3000,
  uts: 8800,
};

const devStatus = (
  services: { name: string; port: unknown }[],
  portOffset = 0,
  defaultPorts: Record<string, unknown> = Object.fromEntries(
    Object.entries(BASE_DEFAULT_PORTS).map(([name, port]) => [name, port + portOffset] as const)
  )
): unknown => ({
  portOffset,
  defaultPorts,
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
    expect(resolveE2ePorts(devStatus([], 0), {})).toStrictEqual({
      LOCAL_BACKEND_ORIGIN: 'http://localhost:3000',
      UTS_ISSUER: 'http://localhost:8800',
      VITE_CLOUD_AGENT_WS_URL: 'ws://localhost:8794',
      VITE_KILO_API_BASE_URL: 'http://localhost:3000',
      VITE_KILO_GATEWAY_URL: 'http://localhost:3010',
      VITE_SESSION_INGEST_WS_URL: 'ws://localhost:8821',
      VITE_UTS_ISSUER: 'http://localhost:8800',
    });
  });

  it('uses non-default fallback ports from payload.defaultPorts', () => {
    const vars = resolveE2ePorts(devStatus([], 0, { ...BASE_DEFAULT_PORTS, uts: 8999 }), {});
    expect(new URL(vars['UTS_ISSUER']!).port).toBe('8999');
    expect(new URL(vars['VITE_UTS_ISSUER']!).port).toBe('8999');
    expect(new URL(vars['LOCAL_BACKEND_ORIGIN']!).port).toBe('3000');
  });

  it('throws naming the service when neither a reported port nor a default is usable', () => {
    expect(() => resolveE2ePorts(devStatus([], 0, {}), {})).toThrow(/nextjs/);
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

  it('fails without printing exports when no port or default is available', () => {
    const result = runScript(JSON.stringify(devStatus([], 0, {})));

    expect(result.status).toBe(1);
    expect(result.stdout).toBe('');
    expect(result.stderr).toContain('nextjs');
  });
});
