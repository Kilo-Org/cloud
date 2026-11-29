import assert from 'node:assert/strict';
import test from 'node:test';

import { PROJECT_ID } from '../runtime-copy/src/core.mjs';
import { copyReviewedRows } from './copy-reviewed-rows.mjs';
import { createInfisicalReviewedWriter } from './infisical-reviewed-create.mjs';
import { createManifest } from './manifest.mjs';

const scope = { runtime: 'workers', service: 'fixture-worker', environment: 'staging' };
const source = 'FIXTURE_ALPHA';
const secretPath = '/migration-temp/workers/fixture-worker';
const destination = `${secretPath}/${source}`;
const otherService = 'fixture-other';
const otherDestination = `/migration-temp/workers/${otherService}/${source}`;
const manifest = createManifest([
  { ...scope, source, destination },
  { ...scope, environment: 'production', source, destination },
  { ...scope, service: otherService, source, destination: otherDestination },
]);
const accessToken = 'synthetic-writer-token';
const value = 'synthetic café \u0000 "quote"\\\r\nreplacement \ufffd\n';
const request = { destination, environment: scope.environment, value };
const persisted = {
  secretKey: source,
  version: 1,
  type: 'shared',
  workspace: PROJECT_ID,
  environment: scope.environment,
  secretPath,
};
const duplicate = {
  statusCode: 400,
  error: 'BadRequest',
  message: `Secret '${source}' already exists in path '${secretPath}' of environment 'staging'`,
};

function standIn(respond, admittedScope = scope) {
  const calls = [];
  const write = createInfisicalReviewedWriter({
    manifest,
    scope: admittedScope,
    accessToken,
    fetchImpl: async (...args) => {
      calls.push(args);
      return respond(...args);
    },
  });
  return { write, calls };
}

test('the exact Create call yields a names-only receipt through the copier', async () => {
  const { write, calls } = standIn(() =>
    Response.json({ secret: { ...persisted, secretValue: value } })
  );
  assert.deepEqual(
    await copyReviewedRows({
      manifest,
      scope,
      readApprovedSource: name => {
        assert.equal(name, source);
        return value;
      },
      createAtApprovedDestination: write,
      isActive: () => true,
    }),
    { outcome: 'copied', names: [source] }
  );
  assert.equal(calls.length, 1);
  const [[url, init]] = calls;
  assert.equal(url, `https://eu.infisical.com/api/v4/secrets/${source}`);
  assert.equal(init.method, 'POST');
  assert.equal(init.redirect, 'manual');
  assert.ok(init.signal instanceof AbortSignal);
  assert.deepEqual(init.headers, {
    authorization: `Bearer ${accessToken}`,
    'content-type': 'application/json',
  });
  assert.deepEqual(JSON.parse(init.body), {
    projectId: PROJECT_ID,
    environment: 'staging',
    secretPath,
    secretValue: value,
    type: 'shared',
  });
});

test('rejects unapproved targets and request overrides before invoking Fetch', async () => {
  const admittedScope = { ...scope };
  const { write, calls } = standIn(() => Response.json({ secret: persisted }), admittedScope);
  admittedScope.environment = 'production';
  for (const invalid of [
    { environment: admittedScope.environment },
    { destination: otherDestination },
    { destination: `${secretPath}/FIXTURE_OTHER` },
    { destination: `${secretPath}/../fixture-other/${source}` },
    { destination: `/migration-temp-sibling/workers/fixture-worker/${source}` },
    { destination: `/workloads/fixture-worker/${source}` },
    { name: 'FIXTURE_OTHER' },
    { baseUrl: 'https://fixture.invalid' },
    { projectId: 'fixture-other-project' },
    { method: 'PATCH' },
    { secretPath: '/fixture-other' },
  ]) {
    assert.equal(await write({ ...request, ...invalid }), 'unconfirmed');
  }
  let getterReads = 0;
  assert.equal(
    await write({
      ...request,
      get value() {
        getterReads++;
        return value;
      },
    }),
    'unconfirmed'
  );
  assert.equal(getterReads, 0);
  assert.equal(calls.length, 0);
});

test('rejects values that cannot be sent losslessly without calling Fetch', async () => {
  const { write, calls } = standIn(() => Response.json({ secret: persisted }));
  for (const invalid of [
    '',
    ' leading space',
    'trailing CRLF\r\n',
    'extra trailing newline\n\n',
    'synthetic ${fixture.reference}',
    'unpaired surrogate \ud800',
    'é'.repeat(32_769),
  ]) {
    assert.equal(await write({ ...request, value: invalid }), 'unconfirmed');
  }
  assert.equal(calls.length, 0);
});

for (const [scenario, response, verdict] of [
  ['a confirmed create without an echo', () => Response.json({ secret: persisted }), 'created'],
  ['an exact duplicate refusal', () => Response.json(duplicate, { status: 400 }), 'conflict'],
  ['an unspecific 400', () => Response.json({ error: 'BadRequest' }, { status: 400 })],
  ['a generic conflict status', () => new Response(null, { status: 409 })],
  [
    'a duplicate refusal for the wrong scope',
    () =>
      Response.json(
        { ...duplicate, message: duplicate.message.replace('staging', 'production') },
        { status: 400 }
      ),
  ],
  ['a redirect', () => Response.redirect('https://fixture.invalid', 307)],
  ['a forbidden reply', () => Response.json({ secret: persisted }, { status: 403 })],
  [
    'a transport failure',
    () => {
      throw new Error('synthetic network error');
    },
  ],
  ['malformed JSON', () => new Response('{')],
  ['a malformed UTF-8 body', () => new Response(Uint8Array.of(0xff))],
  ['an approval request', () => Response.json({ approval: {} })],
  [
    'an approval mixed with a version 1 reply',
    () => Response.json({ secret: persisted, approval: {} }),
  ],
  ['the wrong name', () => Response.json({ secret: { ...persisted, secretKey: 'FIXTURE_OTHER' } })],
  ['the wrong version', () => Response.json({ secret: { ...persisted, version: 2 } })],
  [
    'the wrong environment',
    () => Response.json({ secret: { ...persisted, environment: 'production' } }),
  ],
  ['the wrong folder', () => Response.json({ secret: { ...persisted, secretPath: '/other' } })],
  [
    'the wrong project',
    () => Response.json({ secret: { ...persisted, workspace: 'fixture-other-project' } }),
  ],
  [
    'an unequal echo',
    () => Response.json({ secret: { ...persisted, secretValue: 'different fixture' } }),
  ],
  [
    'a malformed echo with the same encoded bytes',
    () =>
      Response.json({ secret: { ...persisted, secretValue: value.replace('\ufffd', '\ud800') } }),
  ],
  ['a non-string echo', () => Response.json({ secret: { ...persisted, secretValue: null } })],
]) {
  test(`attempts Create only once for ${scenario}`, async () => {
    const { write, calls } = standIn(response);
    assert.equal(await write(request), verdict ?? 'unconfirmed');
    assert.equal(calls.length, 1);
  });
}

test('cancels an oversized stream and wipes the response bytes it read', async () => {
  const firstChunk = new TextEncoder().encode(JSON.stringify({ secret: persisted }));
  const secondChunk = new Uint8Array(1_048_576).fill(32);
  let cancelled = false;
  const { write, calls } = standIn(
    () =>
      new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(firstChunk);
            controller.enqueue(secondChunk);
          },
          cancel() {
            cancelled = true;
          },
        })
      )
  );
  assert.equal(await write(request), 'unconfirmed');
  assert.equal(calls.length, 1);
  assert.equal(cancelled, true);
  assert.ok(firstChunk.every(byte => byte === 0));
  assert.ok(secondChunk.every(byte => byte === 0));
});

test('the fixed per-request deadline also covers response body reads without retry', async t => {
  const abort = new AbortController();
  const timeout = t.mock.method(AbortSignal, 'timeout', () => abort.signal);
  let readStarted = false;
  const { write, calls } = standIn(
    (_url, { signal }) =>
      new Response(
        new ReadableStream(
          {
            start(controller) {
              signal.addEventListener('abort', () => controller.error(signal.reason), {
                once: true,
              });
            },
            pull() {
              readStarted = true;
              abort.abort();
            },
          },
          { highWaterMark: 0 }
        )
      )
  );
  assert.equal(await write(request), 'unconfirmed');
  assert.equal(readStarted, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0][1].signal, abort.signal);
  assert.equal(timeout.mock.callCount(), 1);
  assert.deepEqual(timeout.mock.calls[0].arguments, [15_000]);
});
