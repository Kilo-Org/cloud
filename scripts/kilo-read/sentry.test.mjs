import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { main, saveToken } from '../kilo-read.mjs';

const ORIGIN = 'https://internal-read-proxy.kiloapps.io';
const TOKEN = ['kilo_irp', 'sentry', 'S'.repeat(43)].join('_');
const DB_TOKEN = ['kilo_irp', 'db', 'D'.repeat(43)].join('_');
const EVENT_ID = 'e7'.repeat(16);

function proxy(response) {
  const requests = [];
  const output = [];
  return {
    requests,
    output,
    run: (...args) =>
      main(
        ['sentry', '--origin', ORIGIN, ...args],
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

test('all Sentry operations send only the Sentry token and their own parsed payload', async t => {
  setEnv(t, 'KILO_READ_SENTRY_TOKEN', TOKEN);
  setEnv(t, 'KILO_READ_TOKEN', DB_TOKEN);
  const response = { status: 'ok', nextCursor: null, durationMs: 1 };
  const cli = proxy(response);
  const cases = [
    [['projects', '--cursor', '0:10:0'], 'projects/list', { cursor: '0:10:0' }],
    [
      [
        'issues',
        '--project',
        'kilocode-web',
        '--query',
        '--json',
        '--sort',
        'freq',
        '--period',
        '7d',
        '--cursor',
        '0:7:0',
        '--limit',
        '15',
      ],
      'issues/list',
      {
        project: 'kilocode-web',
        query: '--json',
        sort: 'freq',
        statsPeriod: '7d',
        cursor: '0:7:0',
        limit: 15,
      },
    ],
    [['issue', '00032'], 'issues/get', { issueId: '00032' }],
    [['issue', 'WEB-1'], 'issues/get', { shortId: 'WEB-1' }],
    [['issue', '-WEB-1'], 'issues/get', { shortId: '-WEB-1' }],
    [['issues', '--query', '-is:resolved'], 'issues/list', { query: '-is:resolved' }],
    [
      ['events', '32', '--cursor', '0:7:0', '--limit', '2'],
      'issues/events',
      { issueId: '32', cursor: '0:7:0', limit: 2 },
    ],
    [['event', EVENT_ID, '--project', 'web'], 'events/get', { project: 'web', eventId: EVENT_ID }],
  ];
  for (const [args] of cases) await cli.run(...args, '--json');
  assert.deepEqual(
    cli.requests,
    cases.map(([, path, payload]) => ({
      url: `${ORIGIN}/v1/sentry/${path}`,
      token: `Bearer ${TOKEN}`,
      payload,
    }))
  );
  assert.deepEqual(
    cli.output.map(text => JSON.parse(text)),
    cases.map(() => response)
  );
});

test('Sentry honors the end-of-options separator before a short ID', async t => {
  setEnv(t, 'KILO_READ_SENTRY_TOKEN', TOKEN);
  const cli = proxy({ status: 'ok' });
  await cli.run('--json', 'issue', '--', '-WEB-1');
  await assert.rejects(cli.run('issue', '--', '-WEB-1', '--json'), /requires exactly one/);
  assert.deepEqual(
    cli.requests.map(request => request.payload),
    [{ shortId: '-WEB-1' }]
  );
});

test('Sentry table output sanitizes project names and shows a next-page cursor with the saved token', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'kilo-read-sentry-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  setEnv(t, 'XDG_CONFIG_HOME', directory);
  setEnv(t, 'KILO_READ_SENTRY_TOKEN', undefined);
  assert.equal(
    saveToken(TOKEN, { service: 'sentry' }).file,
    join(directory, 'kilo-read', 'token-sentry')
  );
  const cli = proxy({
    status: 'ok',
    nextCursor: '0:15:0',
    projects: [
      { id: '1', slug: 'web', name: '\u001b[31mWeb\u001b[0m\nApp', platform: 'javascript' },
    ],
  });
  await cli.run('projects', '--table');
  assert.equal(cli.requests[0].token, `Bearer ${TOKEN}`);
  assert.match(cli.output.join(''), /Web App/);
  assert.match(cli.output.join(''), /Next page: --cursor 0:15:0/);
  assert.equal(cli.output.join('').includes('\u001b'), false);
});

test('Sentry suppresses oversized cursor components in table output', async t => {
  setEnv(t, 'KILO_READ_SENTRY_TOKEN', TOKEN);
  const cli = proxy({ status: 'ok', nextCursor: `0:${'9'.repeat(21)}:0`, projects: [] });
  await cli.run('projects', '--table');
  assert.doesNotMatch(cli.output.join(''), /--cursor/);
});

test('Sentry refuses missing IDs, mismatched flags, and unsafe service overrides before fetching', async t => {
  setEnv(t, 'KILO_READ_SENTRY_TOKEN', TOKEN);
  const cli = proxy({ status: 'ok' });
  await assert.rejects(cli.run('event', EVENT_ID), /requires --project/);
  await assert.rejects(cli.run('events'), /requires exactly one/);
  await assert.rejects(cli.run('issues', '--limit', '1.5'), /integer from 1 to 100/);
  await assert.rejects(cli.run('projects', '--query', 'x'), /Unknown option/);
  await assert.rejects(
    cli.run('issues', '--project', 'web', '--project', 'api'),
    /Duplicate option: --project/
  );
  await assert.rejects(cli.run('projects', '--cursor'), /requires a value/);
  await assert.rejects(cli.run('projects', '--service', 'db'), /queries the "sentry" service/);
  for (const flag of ['--file', '-f', '--max-rows', '--timeout-ms', '--param', '-p']) {
    await assert.rejects(cli.run('issues', flag, 'filters.txt'), /Unknown option/);
  }
  assert.equal(cli.requests.length, 0);
});

test('Sentry accepts a negative short ID followed by --json', async t => {
  setEnv(t, 'KILO_READ_SENTRY_TOKEN', TOKEN);
  const cli = proxy({ status: 'ok' });
  await cli.run('issue', '-WEB-1', '--json');
  assert.deepEqual(
    cli.requests.map(request => request.payload),
    [{ shortId: '-WEB-1' }]
  );
});

test('Sentry --file exits nonzero without fetching', () => {
  const script = fileURLToPath(new URL('../kilo-read.mjs', import.meta.url));
  const blockFetch = 'globalThis.fetch = () => { throw new Error("unexpected fetch"); };';
  const result = spawnSync(
    process.execPath,
    [
      '--import',
      `data:text/javascript,${encodeURIComponent(blockFetch)}`,
      script,
      'sentry',
      'issues',
      '--file',
      'filters.txt',
      '--origin',
      ORIGIN,
    ],
    { encoding: 'utf8', env: { ...process.env, KILO_READ_SENTRY_TOKEN: TOKEN } }
  );
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Unknown option: --file/);
});
