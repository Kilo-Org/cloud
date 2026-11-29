import assert from 'node:assert/strict';
import test from 'node:test';

import { readProductionNames, selectExportNames } from './vercel-export-names.mjs';
import { runNamesStep } from './vercel-export-names-step.mjs';

const PROJECT_ID = 'prj_fixture';
const TOKEN = 'fixture-vercel-token';
const PRODUCTION = ['production'];

function row(key, overrides = {}) {
  return { key, type: 'encrypted', target: PRODUCTION, ...overrides };
}

test('every production row is a source except a control or token-service name', () => {
  const { outcome, names, sharedNames } = selectExportNames({
    projectRows: [
      row('STRIPE_SECRET_KEY', { type: 'sensitive' }),
      row('DATABASE_URL', { target: ['production', 'preview'] }),
      // A plain production setting under a platform-looking prefix is still configuration.
      row('NX_TASK_TARGET_PROJECT', { type: 'plain' }),
      row('TURBO_CACHE_DIR', { type: 'plain' }),
      row('VERCEL_REGION_OVERRIDE', { type: 'plain' }),
      row('lower_case_name', { type: 'plain' }),
      row('STEP1_WRITER_TOKEN'),
      row('STEP1_EXPORT_RUN'),
      row('STEP1_EXPORT_NAMES'),
      row('STEP1_SHARED_NAMES'),
      row('STS_ACCOUNT_KEY'),
      row('UTS_SERVICE_TOKEN'),
      row('PREVIEW_ONLY', { target: ['preview'] }),
      row('DEVELOPMENT_ONLY', { target: ['development'] }),
    ],
    sharedRows: [],
  });

  assert.equal(outcome, 'ok');
  assert.deepEqual(names, [
    'DATABASE_URL',
    'NX_TASK_TARGET_PROJECT',
    'STRIPE_SECRET_KEY',
    'TURBO_CACHE_DIR',
    'VERCEL_REGION_OVERRIDE',
    'lower_case_name',
  ]);
  assert.deepEqual(sharedNames, []);
});

test('a shared variable is copied once and reported as shared', () => {
  const { outcome, names, sharedNames } = selectExportNames({
    projectRows: [row('DATABASE_URL')],
    sharedRows: [row('SHARED_API_KEY'), row('DATABASE_URL'), row('STS_SHARED')],
  });

  assert.equal(outcome, 'ok');
  // A project row wins over a shared row of the same name; STS_ stays excluded on both sides.
  assert.deepEqual(names, ['DATABASE_URL', 'SHARED_API_KEY']);
  assert.deepEqual(sharedNames, ['SHARED_API_KEY']);
});

test('a malformed row fails the run instead of shrinking the copy', () => {
  for (const [sharedRows, field] of [
    [[], 'row'],
    [[], 'key'],
    [[], 'target'],
  ]) {
    const projectRows =
      field === 'row'
        ? [row('DATABASE_URL'), null]
        : field === 'key'
          ? [row('DATABASE_URL'), { type: 'plain', target: PRODUCTION }]
          : [row('DATABASE_URL'), { key: 'BROKEN', type: 'plain' }];
    assert.deepEqual(selectExportNames({ projectRows, sharedRows }), {
      outcome: 'malformed_row',
      field,
    });
  }
  assert.deepEqual(selectExportNames({ projectRows: [row('A')], sharedRows: [{ key: '' }] }), {
    outcome: 'malformed_row',
    field: 'key',
  });
  assert.deepEqual(selectExportNames({ projectRows: 'nope', sharedRows: [] }), {
    outcome: 'invalid_input',
  });
});

test('the reads name the project and ask for metadata only', async () => {
  const calls = [];
  const result = await readProductionNames({
    projectId: PROJECT_ID,
    teamId: 'team_fixture',
    token: TOKEN,
    fetchImpl: async (url, init) => {
      calls.push({ url, headers: init.headers });
      if (url.includes('/v9/projects/')) {
        return new Response(JSON.stringify({ envs: [row('DATABASE_URL')] }), { status: 200 });
      }
      return new Response(JSON.stringify({ envs: [row('SHARED_API_KEY')] }), { status: 200 });
    },
  });

  assert.equal(result.outcome, 'ok');
  assert.deepEqual(result.names, ['DATABASE_URL', 'SHARED_API_KEY']);
  assert.deepEqual(result.sharedNames, ['SHARED_API_KEY']);

  const project = new URL(calls[0].url);
  assert.equal(
    project.origin + project.pathname,
    `https://api.vercel.com/v9/projects/${PROJECT_ID}/env`
  );
  assert.equal(project.searchParams.get('teamId'), 'team_fixture');
  // Values are never requested: the list is metadata only.
  assert.equal(project.searchParams.get('decrypt'), 'false');
  assert.deepEqual(calls[0].headers, { authorization: `Bearer ${TOKEN}` });

  const shared = new URL(calls[1].url);
  assert.equal(shared.origin + shared.pathname, 'https://api.vercel.com/v1/env');
  assert.equal(shared.searchParams.get('teamId'), 'team_fixture');
  assert.equal(shared.searchParams.get('projectId'), PROJECT_ID);
});

test('an unreadable project or shared list fails instead of exporting a shorter copy', async () => {
  const replies = [
    async () => new Response('{}', { status: 403 }),
    async () => new Response(JSON.stringify({ envs: 'not-a-list' }), { status: 200 }),
    async () => new Response('{}', { status: 200 }),
  ];
  for (const reply of replies) {
    const result = await readProductionNames({
      projectId: PROJECT_ID,
      token: TOKEN,
      fetchImpl: async () => reply(),
    });
    assert.equal(result.outcome, 'unreadable');
    assert.equal(result.names, undefined);
  }

  // The project list reads; the shared list does not.
  let call = 0;
  const sharedFails = await readProductionNames({
    projectId: PROJECT_ID,
    token: TOKEN,
    fetchImpl: async () => {
      call += 1;
      if (call === 1)
        return new Response(JSON.stringify({ envs: [row('DATABASE_URL')] }), { status: 200 });
      return new Response('{}', { status: 404 });
    },
  });
  assert.deepEqual(sharedFails, { outcome: 'unreadable', status: 404 });

  const thrown = await readProductionNames({
    projectId: PROJECT_ID,
    token: TOKEN,
    fetchImpl: async () => {
      throw new Error('network down');
    },
  });
  assert.deepEqual(thrown, { outcome: 'unreadable' });
});

test('a missing project id or token is refused without a request', async () => {
  for (const args of [
    { token: TOKEN },
    { projectId: PROJECT_ID },
    { projectId: '', token: TOKEN },
    { projectId: PROJECT_ID, token: '' },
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

test('the step publishes both lists to the job environment', async () => {
  const published = [];
  const lines = [];
  const env = {
    VERCEL_PROJECT_ID: PROJECT_ID,
    VERCEL_ORG_ID: 'team_fixture',
    VERCEL_TOKEN: TOKEN,
  };
  const fetchImpl = async url =>
    new Response(
      JSON.stringify(
        url.includes('/v9/projects/')
          ? { envs: [row('DATABASE_URL'), row('STS_SKIP')] }
          : { envs: [row('SHARED_API_KEY')] }
      ),
      { status: 200 }
    );

  const code = await runNamesStep({
    project: 'kilocode-app',
    env,
    fetchImpl,
    write: line => lines.push(line),
    publish: (key, value) => published.push([key, value]),
  });

  assert.equal(code, 0);
  assert.deepEqual(published, [
    ['STEP1_EXPORT_NAMES', 'DATABASE_URL,SHARED_API_KEY'],
    ['STEP1_SHARED_NAMES', 'SHARED_API_KEY'],
  ]);
  assert.deepEqual(lines, ['names\tkilocode-app\t2\tshared=1']);
});

test('the step fails when the inventory is empty, malformed or unreadable', async () => {
  const published = [];
  const write = () => {};
  const failing = [
    [
      async () => new Response(JSON.stringify({ envs: [row('STS_A')] }), { status: 200 }),
      async () => new Response(JSON.stringify({ envs: [] }), { status: 200 }),
    ],
    [
      async () => new Response(JSON.stringify({ envs: [null] }), { status: 200 }),
      async () => new Response(JSON.stringify({ envs: [] }), { status: 200 }),
    ],
    [
      async () => new Response('{}', { status: 500 }),
      async () => new Response(JSON.stringify({ envs: [] }), { status: 200 }),
    ],
  ];
  for (const [projectReply, sharedReply] of failing) {
    const code = await runNamesStep({
      project: 'kilocode-app',
      env: { VERCEL_PROJECT_ID: PROJECT_ID, VERCEL_TOKEN: TOKEN },
      fetchImpl: async url => (url.includes('/v9/projects/') ? projectReply() : sharedReply()),
      write,
      publish: (key, value) => published.push([key, value]),
    });
    assert.equal(code, 1);
  }
  assert.deepEqual(published, []);
});
