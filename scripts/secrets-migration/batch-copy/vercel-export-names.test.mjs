import assert from 'node:assert/strict';
import test from 'node:test';

import { readProductionNames, selectExportNames } from './vercel-export-names.mjs';

const PRODUCTION = ['production'];
const TOKEN = 'fixture-vercel-token';

function row(key, overrides = {}) {
  return { key, type: 'encrypted', target: PRODUCTION, ...overrides };
}

test('every production name is a source except a system, control or token-service name', () => {
  const rows = [
    row('STRIPE_SECRET_KEY', { type: 'sensitive' }),
    row('DATABASE_URL', { target: ['production', 'preview'] }),
    row('VERCEL_GIT_COMMIT_SHA', { type: 'system' }),
    row('VERCEL_PROJECT_PRODUCTION_URL'),
    row('NEXT_PUBLIC_VERCEL_ENV', { type: 'plain' }),
    row('NX_TASK_TARGET_PROJECT'),
    row('STEP1_WRITER_TOKEN'),
    row('STEP1_EXPORT_RUN'),
    row('STEP1_EXPORT_NAMES'),
    row('STS_ACCOUNT_KEY'),
    row('UTS_SERVICE_TOKEN'),
    row('PREVIEW_ONLY', { target: ['preview'] }),
    row('DEVELOPMENT_ONLY', { target: ['development'] }),
    { target: PRODUCTION },
  ];

  const { names, excluded } = selectExportNames(rows);

  assert.deepEqual(names, ['DATABASE_URL', 'STRIPE_SECRET_KEY']);
  const reasons = Object.fromEntries(excluded.map(entry => [entry.name, entry.reason]));
  assert.equal(reasons.VERCEL_GIT_COMMIT_SHA, 'system');
  assert.equal(reasons.VERCEL_PROJECT_PRODUCTION_URL, 'system');
  assert.equal(reasons.NEXT_PUBLIC_VERCEL_ENV, 'system');
  assert.equal(reasons.NX_TASK_TARGET_PROJECT, 'system');
  assert.equal(reasons.STEP1_WRITER_TOKEN, 'control');
  assert.equal(reasons.STEP1_EXPORT_RUN, 'control');
  assert.equal(reasons.STEP1_EXPORT_NAMES, 'control');
  assert.equal(reasons.STS_ACCOUNT_KEY, 'token_service');
  assert.equal(reasons.UTS_SERVICE_TOKEN, 'token_service');
  assert.equal(reasons.PREVIEW_ONLY, 'not_production');
  assert.equal(reasons.DEVELOPMENT_ONLY, 'not_production');
  assert.equal(reasons[''], 'unreadable');
});

test('the control names the export deployment carries are never a source', () => {
  const { names, excluded } = selectExportNames([
    row('STEP1_WRITER_TOKEN'),
    row('STEP1_EXPORT_RUN'),
    row('STEP1_EXPORT_NAMES'),
  ]);
  assert.deepEqual(names, []);
  assert.deepEqual(
    excluded.map(entry => entry.reason),
    ['control', 'control', 'control']
  );
});

test('malformed rows are excluded, never a source and never a throw', () => {
  const malformed = [null, undefined, 'x', 1, { key: 7 }];
  const { names, excluded } = selectExportNames(malformed);
  assert.deepEqual(names, []);
  assert.deepEqual(
    excluded.map(entry => entry.reason),
    malformed.map(() => 'unreadable')
  );
  assert.deepEqual(selectExportNames(undefined), { names: [], excluded: [] });
});

test('the API read names the project, sends the token, and asks for metadata only', async () => {
  const calls = [];
  const result = await readProductionNames({
    projectId: 'prj_fixture',
    teamId: 'team_fixture',
    token: TOKEN,
    fetchImpl: async (url, init) => {
      calls.push({ url, headers: init.headers });
      return new Response(
        JSON.stringify({
          envs: [row('DATABASE_URL'), row('VERCEL_GIT_COMMIT_SHA', { type: 'system' })],
        }),
        { status: 200 }
      );
    },
  });

  assert.equal(result.outcome, 'ok');
  assert.deepEqual(result.names, ['DATABASE_URL']);
  assert.deepEqual(result.excluded, [{ name: 'VERCEL_GIT_COMMIT_SHA', reason: 'system' }]);
  const url = new URL(calls[0].url);
  assert.equal(url.origin + url.pathname, 'https://api.vercel.com/v9/projects/prj_fixture/env');
  assert.equal(url.searchParams.get('teamId'), 'team_fixture');
  // Values are never requested: the list is metadata only.
  assert.equal(url.searchParams.get('decrypt'), 'false');
  assert.deepEqual(calls[0].headers, { authorization: `Bearer ${TOKEN}` });
});

test('an unreadable project fails the step instead of exporting a shorter list', async () => {
  for (const [status, body] of [
    [403, {}],
    [500, {}],
    [200, { envs: 'not-a-list' }],
    [200, {}],
  ]) {
    const result = await readProductionNames({
      projectId: 'prj_fixture',
      token: 'fixture-vercel-token',
      fetchImpl: async () => new Response(JSON.stringify(body), { status }),
    });
    assert.equal(result.outcome, 'unreadable', `${status} ${JSON.stringify(body)}`);
    assert.equal(result.names, undefined);
  }

  const thrown = await readProductionNames({
    projectId: 'prj_fixture',
    token: 'fixture-vercel-token',
    fetchImpl: async () => {
      throw new Error('network down');
    },
  });
  assert.deepEqual(thrown, { outcome: 'unreadable' });
});

test('a missing project id or token is refused without a request', async () => {
  for (const args of [
    { token: 'fixture-vercel-token' },
    { projectId: 'prj_fixture' },
    { projectId: '', token: 'fixture-vercel-token' },
    { projectId: 'prj_fixture', token: '' },
  ]) {
    const result = await readProductionNames({
      ...args,
      fetchImpl: async () => {
        throw new Error('must not be called');
      },
    });
    assert.deepEqual(result, { outcome: 'invalid_input' });
  }
});
