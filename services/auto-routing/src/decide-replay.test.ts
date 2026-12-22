import { spawnSync } from 'node:child_process';
import { fileURLToPath, URL } from 'node:url';
import { expect, test } from 'vitest';
import { CLASSIFIER_CASES } from '../../auto-routing-benchmark/src/datasets/classifier-cases';
import { chatBody, decidePayload } from '../scripts/decide-replay';

const replay = fileURLToPath(new URL('../scripts/decide-replay.ts', import.meta.url));
const fetchProbe = `data:text/javascript,${encodeURIComponent(`
  globalThis.fetch = async (target, init) => {
    console.log('fetch attempted:', target);
    console.log('fetch body:', init?.body);
    return new Response(null, { status: 401 });
  };
`)}`;

function runReplay(url?: string, env: Record<string, string> = {}) {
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
      env: {
        O11Y_CF_ACCOUNT_ID: process.env.O11Y_CF_ACCOUNT_ID ?? '',
        KILO_WEB_API_BASE_URL: 'http://127.0.0.1:3000',
        KILO_AI_GATEWAY_BASE_URL: 'http://127.0.0.1:3010',
        AUTO_ROUTING_DECIDE_STS_TOKEN: 'synthetic-replay-token',
        ...env,
      } as unknown as NodeJS.ProcessEnv,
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

test('sends the classifier case requested model in the replay payload', () => {
  const fixture = CLASSIFIER_CASES[0];
  const result = runReplay();
  const bodyLine = result.stdout.split('\n').find(line => line.startsWith('fetch body: '));
  expect(bodyLine).toBeDefined();
  const payload = JSON.parse(bodyLine!.slice('fetch body: '.length));
  expect(payload.input.requestedModel).toBe(fixture.input.requestedModel);
  expect(payload.input.systemPromptPrefix).toBe(fixture.input.systemPromptPrefix);
  expect(payload.input.userPromptPrefix).toBe(fixture.input.userPromptPrefix);
});

test('forwards a distinct requested model from the classifier case', () => {
  const fixture = CLASSIFIER_CASES[0];
  const distinctCase = {
    ...fixture,
    input: { ...fixture.input, requestedModel: 'kilo-auto/frontier' },
  };
  const body = chatBody(distinctCase);
  expect(body.model).toBe('kilo-auto/frontier');
  const payload = decidePayload(body, {
    userId: 'fixture-user',
    sessionId: 'fixture-session',
    machineId: 'fixture-machine',
  });
  expect(payload.input.requestedModel).toBe('kilo-auto/frontier');
});
