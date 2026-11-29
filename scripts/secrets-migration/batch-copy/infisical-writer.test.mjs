import assert from 'node:assert/strict';
import test from 'node:test';

import { PROJECT_ID } from '../runtime-copy/src/core.mjs';
import {
  EXPORT_OUTCOMES,
  INFISICAL_ENVIRONMENT,
  createFolders,
  exportSecret,
  summarizeOutcomes,
} from './infisical-writer.mjs';

const PATH = '/migration-temp/workers/demo';
const TOKEN = 'writer-token';

/** An Infisical stand-in holding `{ "<path>/<name>": value }`; records every call. */
function fakeInfisical(stored = {}, { createStatus } = {}) {
  const calls = [];
  async function fetchImpl(url, init) {
    const { pathname, searchParams } = new URL(url);
    calls.push({ method: init.method, pathname, init });
    assert.equal(init.headers.authorization, `Bearer ${TOKEN}`);
    assert.equal(init.redirect, 'manual');
    const name = decodeURIComponent(pathname.split('/').at(-1));
    if (init.method === 'POST' && pathname.startsWith('/api/v4/secrets/')) {
      const body = JSON.parse(init.body);
      assert.deepEqual(Object.keys(body).sort(), [
        'environment',
        'projectId',
        'secretPath',
        'secretValue',
        'type',
      ]);
      assert.equal(body.projectId, PROJECT_ID);
      assert.equal(body.environment, INFISICAL_ENVIRONMENT);
      const key = `${body.secretPath}/${name}`;
      if (createStatus) return Response.json({ message: 'refused' }, { status: createStatus });
      if (Object.hasOwn(stored, key)) {
        return Response.json({ statusCode: 400, message: 'exists' }, { status: 400 });
      }
      stored[key] = body.secretValue;
      return Response.json({ secret: { secretKey: name, version: 1 } });
    }
    if (init.method === 'GET') {
      assert.equal(searchParams.get('viewSecretValue'), 'true');
      assert.equal(searchParams.get('expandSecretReferences'), 'false');
      assert.equal(searchParams.get('includeImports'), 'false');
      assert.equal(searchParams.get('environment'), INFISICAL_ENVIRONMENT);
      const key = `${searchParams.get('secretPath')}/${name}`;
      if (!Object.hasOwn(stored, key)) return Response.json({ message: 'nope' }, { status: 404 });
      return Response.json({ secret: { secretKey: name, secretValue: stored[key] } });
    }
    if (init.method === 'POST' && pathname === '/api/v2/folders') {
      const body = JSON.parse(init.body);
      const folder = `${body.path}/${body.name}`;
      if (stored[`folder:${folder}`]) return Response.json({ message: 'x' }, { status: 400 });
      stored[`folder:${folder}`] = true;
      return Response.json({ folder: { name: body.name } });
    }
    throw new Error(`unexpected ${init.method} ${pathname}`);
  }
  return { fetchImpl, calls, stored };
}

const noWait = async () => {};

const run = (fake, overrides = {}) =>
  exportSecret({
    name: 'API_KEY',
    secretPath: PATH,
    value: 'line one\nline two\n',
    accessToken: TOKEN,
    fetchImpl: fake.fetchImpl,
    sleep: noWait,
    ...overrides,
  });

/** Answers the first `failures` calls with `failure` (a Response factory or a thrown error). */
function flaky(fake, failures, failure) {
  let left = failures;
  return {
    ...fake,
    fetchImpl: async (url, init) => {
      if (left > 0) {
        left -= 1;
        fake.calls.push({ method: init.method, pathname: 'flaky', init });
        if (failure instanceof Error) throw failure;
        return failure();
      }
      return fake.fetchImpl(url, init);
    },
  };
}

test('creates a missing name and confirms it by readback', async () => {
  const fake = fakeInfisical();
  assert.equal(await run(fake), 'created_equal');
  assert.deepEqual(
    fake.calls.map(({ method }) => method),
    ['POST', 'GET']
  );
  assert.equal(fake.stored[`${PATH}/API_KEY`], 'line one\nline two\n');
});

test('never overwrites: an existing name is compared, not replaced', async () => {
  const equal = fakeInfisical({ [`${PATH}/API_KEY`]: 'line one\nline two\n' });
  assert.equal(await run(equal), 'exists_equal');
  const differs = fakeInfisical({ [`${PATH}/API_KEY`]: 'older' });
  assert.equal(await run(differs), 'exists_differs');
  assert.equal(differs.stored[`${PATH}/API_KEY`], 'older');
  assert.ok(differs.calls.every(({ method }) => method !== 'PATCH' && method !== 'DELETE'));
});

test('a create the readback cannot confirm fails', async () => {
  const fake = fakeInfisical();
  const original = fake.fetchImpl;
  fake.fetchImpl = async (url, init) => {
    const response = await original(url, init);
    if (init.method !== 'GET') return response;
    return Response.json({ secret: { secretKey: 'API_KEY', secretValue: 'mangled' } });
  };
  assert.equal(await run(fake), 'failed');
});

test('refusals, approvals and transport errors fail without throwing', async () => {
  assert.equal(await run(fakeInfisical({}, { createStatus: 403 })), 'failed');
  assert.equal(await run(fakeInfisical({}, { createStatus: 400 })), 'failed');
  const approval = { fetchImpl: async () => Response.json({ approval: { id: 'a' } }) };
  assert.equal(await run(approval), 'failed');
  let attempts = 0;
  const broken = {
    fetchImpl: async () => {
      attempts += 1;
      throw new Error('socket reset quoting line one');
    },
  };
  assert.equal(await run(broken), 'failed');
  assert.equal(attempts, 5);
});

test('waits out a 429 with Retry-After, then succeeds', async () => {
  const waits = [];
  const fake = flaky(fakeInfisical(), 1, () =>
    Response.json({ message: 'quota' }, { status: 429, headers: { 'retry-after': '3' } })
  );
  assert.equal(await run(fake, { sleep: async ms => waits.push(ms) }), 'created_equal');
  assert.deepEqual(waits, [3_000]);
  assert.deepEqual(
    fake.calls.map(({ method }) => method),
    ['POST', 'POST', 'GET']
  );
});

test('caps Retry-After at 60 s and backs off 1, 2, 4, 8 s with jitter otherwise', async () => {
  const capped = [];
  const slow = flaky(
    fakeInfisical(),
    1,
    () => new Response('', { status: 429, headers: { 'retry-after': '3600' } })
  );
  assert.equal(await run(slow, { sleep: async ms => capped.push(ms) }), 'created_equal');
  assert.deepEqual(capped, [60_000]);

  const waits = [];
  const down = flaky(fakeInfisical(), 10, () => new Response('', { status: 503 }));
  assert.equal(await run(down, { sleep: async ms => waits.push(ms) }), 'failed');
  assert.equal(waits.length, 4);
  [1_000, 2_000, 4_000, 8_000].forEach((base, i) => {
    assert.ok(waits[i] >= base * 0.75 && waits[i] <= base * 1.25, `wait ${i}: ${waits[i]}`);
  });
  // Five attempts at the create, none at the readback: nothing was confirmed.
  assert.equal(down.calls.length, 5);
});

test('a 429 without Retry-After backs off 5, 10, 20, 40 s with jitter, then fails', async () => {
  const waits = [];
  const limited = flaky(fakeInfisical(), 10, () => new Response('', { status: 429 }));
  assert.equal(await run(limited, { sleep: async ms => waits.push(ms) }), 'failed');
  assert.equal(limited.calls.length, 5);
  assert.equal(waits.length, 4);
  [5_000, 10_000, 20_000, 40_000].forEach((base, i) => {
    assert.ok(waits[i] >= base * 0.75 && waits[i] <= base * 1.25, `wait ${i}: ${waits[i]}`);
  });
});

test('a readback whose 200 body stalls or breaks is retried, not failed at once', async () => {
  const fake = fakeInfisical();
  let broken = 1;
  const waits = [];
  const stalling = {
    ...fake,
    fetchImpl: async (url, init) => {
      const response = await fake.fetchImpl(url, init);
      if (init.method === 'GET' && broken > 0) {
        broken -= 1;
        const body = new ReadableStream({
          start(controller) {
            controller.error(new DOMException('The operation timed out.', 'TimeoutError'));
          },
        });
        return new Response(body, { status: 200 });
      }
      return response;
    },
  };
  assert.equal(await run(stalling, { sleep: async ms => waits.push(ms) }), 'created_equal');
  assert.deepEqual(
    fake.calls.map(({ method }) => method),
    ['POST', 'GET', 'GET']
  );
  assert.equal(waits.length, 1);
  assert.ok(waits[0] >= 750 && waits[0] <= 1_250);

  // A body that never completes on any attempt ends as `failed` after five reads.
  let reads = 0;
  const dead = {
    fetchImpl: async (url, init) => {
      if (init.method === 'POST') return fake.fetchImpl(url, init);
      reads += 1;
      const body = new ReadableStream({
        start(controller) {
          controller.error(new Error('reset quoting a value'));
        },
      });
      return new Response(body, { status: 200 });
    },
  };
  assert.equal(await run(dead, { name: 'OTHER_KEY' }), 'failed');
  assert.equal(reads, 5);
});

test('a create retried after an ambiguous failure compares, never overwrites', async () => {
  // The first POST wrote the value but its reply was lost; the retry gets the duplicate 400.
  const fake = fakeInfisical();
  let first = true;
  const lost = {
    ...fake,
    fetchImpl: async (url, init) => {
      const response = await fake.fetchImpl(url, init);
      if (first && init.method === 'POST') {
        first = false;
        return new Response('', { status: 502 });
      }
      return response;
    },
  };
  assert.equal(await run(lost), 'exists_equal');
  assert.equal(fake.stored[`${PATH}/API_KEY`], 'line one\nline two\n');
  assert.ok(fake.calls.every(({ method }) => method === 'POST' || method === 'GET'));
});

test('values Infisical would not store faithfully are refused before any call', async () => {
  for (const value of ['', ' padded', 'trailing ', 'has ${REF} inside', 'x'.repeat(65_537)]) {
    const fake = fakeInfisical();
    assert.equal(await run(fake, { value }), 'failed');
    assert.equal(fake.calls.length, 0);
  }
  for (const overrides of [
    { name: 'bad-name' },
    { secretPath: '/elsewhere/demo' },
    { secretPath: '/migration-temp' },
    { accessToken: '' },
  ]) {
    const fake = fakeInfisical();
    assert.equal(await run(fake, overrides), 'failed');
    assert.equal(fake.calls.length, 0);
  }
});

test('creates folders parents first and tolerates existing ones', async () => {
  const fake = fakeInfisical({ 'folder:/migration-temp/workers': true });
  const results = await createFolders({
    paths: ['/migration-temp/workers/a', '/migration-temp/workers/b'],
    accessToken: TOKEN,
    fetchImpl: fake.fetchImpl,
  });
  assert.deepEqual(Object.fromEntries(results), {
    '/migration-temp/workers': 'present',
    '/migration-temp/workers/a': 'created',
    '/migration-temp/workers/b': 'created',
  });
  assert.equal(fake.calls.length, 3);
});

test('folder creation stops on a refusal and on paths outside the export root', async () => {
  const refused = { fetchImpl: async () => new Response('', { status: 403 }) };
  await assert.rejects(
    createFolders({ paths: ['/migration-temp/x'], accessToken: TOKEN, ...refused }),
    /refused \(HTTP 403\)/
  );
  for (const path of ['/other/x', '/migration-temp', '/migration-temp/../x']) {
    await assert.rejects(createFolders({ paths: [path], accessToken: TOKEN, ...refused }));
  }
  await assert.rejects(createFolders({ paths: ['/migration-temp/x'], accessToken: '' }));
});

test('folder creation retries quota and transient failures, then gives up', async () => {
  const fake = flaky(fakeInfisical(), 2, () => new Response('', { status: 429 }));
  const waits = [];
  const results = await createFolders({
    paths: ['/migration-temp/x'],
    accessToken: TOKEN,
    fetchImpl: fake.fetchImpl,
    sleep: async ms => waits.push(ms),
  });
  assert.deepEqual(Object.fromEntries(results), { '/migration-temp/x': 'created' });
  assert.equal(waits.length, 2);

  let attempts = 0;
  const down = async () => {
    attempts += 1;
    return new Response('', { status: 500 });
  };
  await assert.rejects(
    createFolders({
      paths: ['/migration-temp/x'],
      accessToken: TOKEN,
      fetchImpl: down,
      sleep: noWait,
    }),
    /refused \(HTTP 500\)/
  );
  assert.equal(attempts, 5);
  const offline = async () => {
    throw new Error('getaddrinfo quoting the token');
  };
  await assert.rejects(
    createFolders({
      paths: ['/migration-temp/x'],
      accessToken: TOKEN,
      fetchImpl: offline,
      sleep: noWait,
    }),
    error => /refused \(HTTP 0\)/.test(error.message) && !error.message.includes('token')
  );
});

test('summarizes names-only outcomes', () => {
  assert.deepEqual(EXPORT_OUTCOMES, ['created_equal', 'exists_equal', 'exists_differs', 'failed']);
  assert.deepEqual(summarizeOutcomes({ A: 'created_equal', B: 'exists_equal' }), {
    counts: { created_equal: 1, exists_equal: 1, exists_differs: 0, failed: 0 },
    complete: true,
  });
  assert.equal(summarizeOutcomes({ A: 'created_equal', B: 'exists_differs' }).complete, false);
  assert.equal(summarizeOutcomes({ A: 'unexpected' }).counts.failed, 1);
  assert.equal(summarizeOutcomes({}).complete, false);
});
