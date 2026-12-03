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

/** A shared-store row: the project link is an array, as the API documents it. */
function sharedRow(key, overrides = {}) {
  return { ...row(key), projectId: [PROJECT_ID], ...overrides };
}

function sharedPage(data, next = null) {
  return { data, pagination: { count: data.length, next, prev: null } };
}

function json(body) {
  return new Response(JSON.stringify(body), { status: 200 });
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
    sharedRows: [
      sharedRow('SHARED_API_KEY'),
      sharedRow('DATABASE_URL'),
      sharedRow('STS_SHARED'),
      sharedRow('SHARED_PREVIEW_ONLY', { target: ['preview'] }),
    ],
  });

  assert.equal(outcome, 'ok');
  // A project row wins over a shared row of the same name; STS_ stays excluded on both sides.
  assert.deepEqual(names, ['DATABASE_URL', 'SHARED_API_KEY']);
  assert.deepEqual(sharedNames, ['SHARED_API_KEY']);
});

test('a malformed row fails the run instead of shrinking the copy', () => {
  for (const [projectRows, sharedRows, field] of [
    [[row('A'), null], [], 'row'],
    [[row('A'), { type: 'plain', target: PRODUCTION }], [], 'key'],
    [[row('A'), { key: 'BROKEN', type: 'plain' }], [], 'target'],
    [[row('A')], [sharedRow('B', { key: '' })], 'key'],
  ]) {
    assert.deepEqual(selectExportNames({ projectRows, sharedRows }), {
      outcome: 'malformed_row',
      field,
    });
  }
  assert.deepEqual(selectExportNames({ projectRows: 'nope', sharedRows: [] }), {
    outcome: 'invalid_input',
  });
});

test('the project list is metadata only and the shared store follows its pagination', async () => {
  const calls = [];
  const result = await readProductionNames({
    projectId: PROJECT_ID,
    teamId: 'team_fixture',
    token: TOKEN,
    fetchImpl: async (url, init) => {
      calls.push({ url, headers: init.headers });
      if (url.includes('/v9/projects/')) return json({ envs: [row('DATABASE_URL')] });
      // The documented shared-store shape: `data` rows, an array `projectId`, and pagination.
      const page = new URL(url).searchParams.get('until');
      if (page === null) {
        return json(
          sharedPage(
            [
              sharedRow('SHARED_API_KEY'),
              sharedRow('OTHER_PROJECT_KEY', { projectId: ['prj_other'] }),
            ],
            '1540095775951'
          )
        );
      }
      assert.equal(page, '1540095775951');
      return json(sharedPage([sharedRow('SECOND_PAGE_KEY')]));
    },
  });

  assert.equal(result.outcome, 'ok');
  assert.deepEqual(result.names, ['DATABASE_URL', 'SECOND_PAGE_KEY', 'SHARED_API_KEY']);
  assert.deepEqual(result.sharedNames, ['SECOND_PAGE_KEY', 'SHARED_API_KEY']);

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
  assert.equal(shared.searchParams.get('until'), null);
  assert.equal(shared.searchParams.get('next'), null);
  // The second page is requested from the token the first page returned, as `until`.
  const second = new URL(calls[2].url);
  assert.equal(second.searchParams.get('until'), '1540095775951');
  assert.equal(second.searchParams.get('next'), null);
  assert.equal(calls.length, 3);
});

test('only an explicit null ends the pages; a missing pagination or next key fails', async () => {
  const projectReply = () => json({ envs: [row('DATABASE_URL')] });
  const run = async sharedReply => {
    let calls = 0;
    const result = await readProductionNames({
      projectId: PROJECT_ID,
      token: TOKEN,
      fetchImpl: async url => {
        calls += 1;
        return url.includes('/v9/projects/') ? projectReply() : sharedReply;
      },
    });
    return { result, calls };
  };

  // An explicit null is the end of the list: one shared request, no `until` on it.
  const ended = await run(json(sharedPage([sharedRow('SHARED_API_KEY')], null)));
  assert.equal(ended.result.outcome, 'ok');
  assert.deepEqual(ended.result.sharedNames, ['SHARED_API_KEY']);
  assert.equal(ended.calls, 2);

  // A page without the `next` key cannot say whether the list ended.
  const noNext = await run(
    json({ data: [sharedRow('SHARED_API_KEY')], pagination: { count: 1, prev: null } })
  );
  assert.deepEqual(noNext.result, { outcome: 'malformed_row', field: 'pagination' });
  assert.equal(noNext.calls, 2);

  // A page without a pagination object cannot either.
  const noPagination = await run(json({ data: [sharedRow('SHARED_API_KEY')] }));
  assert.deepEqual(noPagination.result, { outcome: 'malformed_row', field: 'pagination' });
  assert.equal(noPagination.calls, 2);

  // A non-null, non-token `next` is not a usable page pointer.
  const badNext = await run(
    json({ data: [sharedRow('SHARED_API_KEY')], pagination: { count: 1, next: {}, prev: null } })
  );
  assert.deepEqual(badNext.result, { outcome: 'malformed_row', field: 'pagination.next' });
});

test('a shared store that cannot be read or does not advance fails the step', async () => {
  const projectReply = () => json({ envs: [row('DATABASE_URL')] });
  const sharedReplies = [
    // A refusal, a body without `data`, and a row whose project link is not an array.
    async () => new Response('{}', { status: 404 }),
    async () => json({}),
    async () => json({ data: 'not-a-list', pagination: { next: null } }),
    async () => json({ data: [{ key: 'A', target: PRODUCTION }], pagination: { next: null } }),
    // A pagination that repeats its own token never terminates.
    async () => json(sharedPage([sharedRow('A')], 'same')),
  ];
  for (const sharedReply of sharedReplies) {
    let call = 0;
    const result = await readProductionNames({
      projectId: PROJECT_ID,
      token: TOKEN,
      fetchImpl: async url => {
        call += 1;
        return url.includes('/v9/projects/') ? projectReply() : sharedReply();
      },
    });
    assert.notEqual(result.outcome, 'ok');
  }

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
    url.includes('/v9/projects/')
      ? json({ envs: [row('DATABASE_URL'), row('STS_SKIP')] })
      : json(sharedPage([sharedRow('SHARED_API_KEY')]));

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
    [() => json({ envs: [row('STS_A')] }), () => json(sharedPage([]))],
    [() => json({ envs: [null] }), () => json(sharedPage([]))],
    [() => new Response('{}', { status: 500 }), () => json(sharedPage([]))],
    [() => json({ envs: [row('A')] }), () => new Response('{}', { status: 500 })],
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
