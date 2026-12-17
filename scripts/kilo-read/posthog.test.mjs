import assert from 'node:assert/strict';
import test from 'node:test';
import { main } from '../kilo-read.mjs';

const ORIGIN = 'https://internal-read-proxy.kiloapps.io';
const TOKEN = ['kilo_irp', 'posthog', 'P'.repeat(43)].join('_');
const SENTRY_TOKEN = ['kilo_irp', 'sentry', 'S'.repeat(43)].join('_');

function proxy(response) {
  const requests = [];
  const output = [];
  return {
    requests,
    output,
    run: (...args) =>
      main(
        ['posthog', '--origin', ORIGIN, ...args],
        async (url, init) => {
          requests.push({ url, token: init.headers.authorization, payload: JSON.parse(init.body) });
          return Response.json(response);
        },
        { write: text => output.push(text) }
      ),
  };
}

function setEnv(testContext, key, value) {
  const previous = process.env[key];
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
  testContext.after(() => {
    if (previous === undefined) delete process.env[key];
    else process.env[key] = previous;
  });
}

test('all PostHog operations send only the PostHog token and their own parsed payload', async t => {
  setEnv(t, 'KILO_READ_POSTHOG_TOKEN', TOKEN);
  setEnv(t, 'KILO_READ_SENTRY_TOKEN', SENTRY_TOKEN);
  const response = { status: 'ok', durationMs: 1 };
  const cli = proxy(response);
  const cases = [
    [
      ['flags', '--active', 'STALE', '--search', 'beta', '--limit', '20', '--offset', '40'],
      'flags/list',
      { active: 'STALE', search: 'beta', limit: 20, offset: 40 },
    ],
    [['flag', '42'], 'flags/get', { flagId: 42 }],
    [['status', '42'], 'flags/status', { flagId: 42 }],
    [['dependents', '42'], 'flags/dependents', { flagId: 42 }],
    [['scheduled-changes', '42'], 'flags/scheduled-changes', { flagId: 42 }],
  ];
  for (const [args] of cases) await cli.run(...args, '--json');
  assert.deepEqual(
    cli.requests,
    cases.map(([, path, payload]) => ({
      url: `${ORIGIN}/v1/posthog/${path}`,
      token: `Bearer ${TOKEN}`,
      payload,
    }))
  );
});

test('PostHog rejects invalid arguments before any request', async t => {
  setEnv(t, 'KILO_READ_POSTHOG_TOKEN', TOKEN);
  const cli = proxy({ status: 'ok' });
  await assert.rejects(cli.run('flags', '--active', 'yes'), /--active must be one of/);
  await assert.rejects(cli.run('flag', '42', '--search', 'x'), /Unknown option for posthog flag/);
  await assert.rejects(cli.run('flag'), /requires exactly one <flag-id>/);
  await assert.rejects(cli.run('flag', '0'), {
    message: /^<flag-id> must be an integer from 1 to 2147483647\.$/,
  });
  await assert.rejects(cli.run('nope'), /Specify a PostHog subcommand/);
  assert.deepEqual(cli.requests, []);
});

test('PostHog table output lists flags and the next page offset', async t => {
  setEnv(t, 'KILO_READ_POSTHOG_TOKEN', TOKEN);
  const cli = proxy({
    status: 'ok',
    durationMs: 1,
    count: 3,
    nextOffset: 2,
    flags: [
      { id: 1, key: 'beta-ui', active: true, status: 'STALE' },
      { id: 2, key: 'new-billing', active: false, status: 'ACTIVE' },
    ],
  });
  await cli.run('flags', '--limit', '2', '--table');
  const text = cli.output.join('');
  assert.match(text, /beta-ui/);
  assert.match(text, /new-billing/);
  assert.ok(text.includes('Next page: --limit 2 --offset 2\n'));
});

test('PostHog next-page hint repeats the active filters with shell-safe quoting', async t => {
  setEnv(t, 'KILO_READ_POSTHOG_TOKEN', TOKEN);
  const cli = proxy({ status: 'ok', durationMs: 1, count: 30, nextOffset: 20, flags: [] });
  await cli.run(
    'flags',
    '--active',
    'STALE',
    '--search',
    "it's beta; rm",
    '--limit',
    '10',
    '--offset',
    '10',
    '--table'
  );
  assert.ok(
    cli.output
      .join('')
      .includes("Next page: --active STALE --search 'it'\\''s beta; rm' --limit 10 --offset 20\n")
  );
});
