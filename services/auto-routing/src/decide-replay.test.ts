import { spawnSync } from 'node:child_process';
import { fileURLToPath, URL } from 'node:url';
import { expect, test } from 'vitest';

const replay = fileURLToPath(new URL('../scripts/decide-replay.ts', import.meta.url));
const fetchProbe = `data:text/javascript,${encodeURIComponent(`
  globalThis.fetch = async (target) => {
    console.log('fetch attempted:', target);
    return new Response(null, { status: 401 });
  };
`)}`;

function runReplay(url?: string, env: Record<string, string> = {}) {
  const childEnv: Record<string, string | undefined> = {
    O11Y_CF_ACCOUNT_ID: process.env.O11Y_CF_ACCOUNT_ID,
    KILO_WEB_API_BASE_URL: 'http://127.0.0.1:3000',
    KILO_AI_GATEWAY_BASE_URL: 'http://127.0.0.1:3010',
    AUTO_ROUTING_DECIDE_STS_TOKEN: 'synthetic-replay-token',
    ...env,
  };
  return spawnSync(
    process.execPath,
    [
      '--import',
      'tsx',
      '--import',
      fetchProbe,
      replay,
      '--user-id',
      'fixture-user',
      '--sessions',
      '1',
      ...(url === undefined ? [] : ['--url', url]),
    ],
    {
      cwd: fileURLToPath(new URL('..', import.meta.url)),
      // Wrangler's ambient ProcessEnv describes the Worker, not this isolated Node child.
      env: childEnv as NodeJS.ProcessEnv,
      encoding: 'utf8',
      timeout: 5000,
    }
  );
}

test('refuses localhost before attempting to send the replay bearer', () => {
  const result = runReplay('http://localhost:8810');
  expect(result.status).toBe(1);
  expect(result.stderr).toContain('a numeric loopback origin');
  expect(result.stdout).not.toContain('fetch attempted:');
});

test.each(['NODE_USE_ENV_PROXY', 'HTTP_PROXY', 'https_proxy', 'ALL_PROXY'])(
  'refuses a numeric loopback target with %s set before making a request',
  name => {
    const result = runReplay('http://[::1]:8810', { [name]: '' });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(
      'Loopback replay requires proxy environment variables to be unset'
    );
    expect(result.stdout).not.toContain('fetch attempted:');
  }
);

test('uses numeric loopback by default without proxy settings', () => {
  const result = runReplay();
  expect(result.stdout).toContain('fetch attempted: http://127.0.0.1:8810/decide');
  expect(result.status).toBe(1);
  expect(result.stderr).toContain('HTTP 401');
});
