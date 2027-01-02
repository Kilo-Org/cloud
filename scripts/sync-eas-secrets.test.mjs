import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { syncEasSecrets } from './sync-eas-secrets.mjs';

const appId = JSON.parse(
  readFileSync(new URL('../apps/mobile/eas-project.json', import.meta.url), 'utf8')
).projectId.join('-');
const env = { EXPO_TOKEN: 'test-expo-token', SENTRY_AUTH_TOKEN: 'test-sentry-token' };
const sentry = {
  id: 'existing-sentry',
  name: 'SENTRY_AUTH_TOKEN',
  scope: 'PROJECT',
  visibility: 'SECRET',
  type: 'STRING',
  environments: ['PRODUCTION'],
};

function standIn({ project = [sentry], accountName = 'kilocode' } = {}) {
  const writes = [];
  const messages = [];
  const records = new Map(project.map(record => [record.id, { ...record }]));
  async function fetchImpl(url, request) {
    assert.equal(url, 'https://api.expo.dev/graphql');
    assert.equal(request.headers.Authorization, `Bearer ${env.EXPO_TOKEN}`);
    assert.equal(request.redirect, 'error');
    const { query, variables } = JSON.parse(request.body);
    if (query.startsWith('\nquery')) {
      assert.equal(variables.appId, appId);
      assert.doesNotMatch(query, /\bvalue\b/);
      return Response.json({
        data: {
          app: {
            byId: {
              id: appId,
              environmentVariables: [...records.values()].map(({ value: _value, ...meta }) => meta),
              ownerAccount: { name: accountName },
            },
          },
        },
      });
    }

    const input = variables.input;
    writes.push(variables);
    let result;
    if (query.includes('result: updateEnvironmentVariable')) {
      const existing = records.get(input.id);
      assert.ok(existing);
      assert.equal(input.visibility, existing.visibility);
      result = { ...existing, value: input.value };
    } else {
      assert.match(query, /result: createEnvironmentVariableForApp/);
      assert.equal(variables.appId, appId);
      result = { ...input, id: 'new-sentry', scope: 'PROJECT' };
    }
    records.set(result.id, result);
    const { value: _value, ...metadata } = result;
    return Response.json({ data: { environmentVariable: { result: metadata } } });
  }
  return {
    writes,
    records,
    messages,
    options: { env, fetchImpl, log: text => messages.push(text) },
  };
}

test('plan verifies unreadable record bindings without the Sentry token or any writes', async () => {
  const { options, writes, messages } = standIn();
  assert.equal(
    await syncEasSecrets({
      ...options,
      env: { EXPO_TOKEN: env.EXPO_TOKEN },
      mode: 'plan',
      failOnDiff: true,
    }),
    0
  );
  assert.deepEqual(writes, []);
  assert.deepEqual(messages, ['SENTRY_AUTH_TOKEN: present (value unreadable)']);
});

test('plan reports a missing project secret even if a same-named shared record exists', async () => {
  const { options, writes, messages } = standIn({ project: [{ ...sentry, scope: 'SHARED' }] });
  assert.equal(await syncEasSecrets({ ...options, mode: 'plan', failOnDiff: true }), 2);
  assert.deepEqual(writes, []);
  assert.deepEqual(messages, ['SENTRY_AUTH_TOKEN: missing']);
});

test('apply creates a production-only secret without updating a preview-only record', async () => {
  const preview = { ...sentry, id: 'preview-sentry', environments: ['preview'] };
  const { options, records, writes, messages } = standIn({ project: [preview] });
  assert.equal(await syncEasSecrets({ ...options, mode: 'apply' }), 0);
  assert.deepEqual(records.get('new-sentry'), {
    ...sentry,
    id: 'new-sentry',
    environments: ['production'],
    value: env.SENTRY_AUTH_TOKEN,
  });
  assert.deepEqual(records.get(preview.id), preview);
  assert.deepEqual(messages, ['SENTRY_AUTH_TOKEN: created']);
  assert.equal(await syncEasSecrets({ ...options, mode: 'plan', failOnDiff: true }), 0);
  assert.equal(writes.length, 1);
});

test('apply updates an existing ID in place, pinning visibility and production environments with trimmed creds', async () => {
  const { options, records, writes } = standIn();
  await syncEasSecrets({
    ...options,
    mode: 'apply',
    env: {
      EXPO_TOKEN: `  ${env.EXPO_TOKEN}\n`,
      SENTRY_AUTH_TOKEN: ` ${env.SENTRY_AUTH_TOKEN} `,
    },
  });
  assert.deepEqual(writes, [
    {
      input: {
        id: sentry.id,
        visibility: 'SECRET',
        environments: ['production'],
        value: env.SENTRY_AUTH_TOKEN,
      },
    },
  ]);
  assert.equal(records.get(sentry.id).value, env.SENTRY_AUTH_TOKEN);
});

test('invalid existing metadata fails preflight without writing', async () => {
  for (const project of [
    [{ ...sentry, visibility: 'PUBLIC' }],
    [{ ...sentry, environments: ['production', 'preview', 'development'] }],
    [{ ...sentry, environments: null }],
    [{ ...sentry, type: 'FILE' }],
    [sentry, { ...sentry, id: 'duplicate' }],
  ]) {
    const { options, writes } = standIn({ project });
    await assert.rejects(
      syncEasSecrets({ ...options, mode: 'apply' }),
      /unexpected or ambiguous EAS bindings/
    );
    assert.deepEqual(writes, []);
  }
  const { options, writes } = standIn({ accountName: 'wrong-account' });
  await assert.rejects(
    syncEasSecrets({ ...options, mode: 'apply' }),
    /response could not be verified/
  );
  assert.deepEqual(writes, []);
});

test('apply rejects a mutation acknowledgment for the wrong record', async () => {
  const { options, messages } = standIn();
  await assert.rejects(
    syncEasSecrets({
      ...options,
      mode: 'apply',
      fetchImpl: (url, request) =>
        JSON.parse(request.body).query.startsWith('\nmutation')
          ? Response.json({ data: { environmentVariable: { result: { ...sentry, id: 'wrong' } } } })
          : options.fetchImpl(url, request),
    }),
    { message: 'SENTRY_AUTH_TOKEN: mutation acknowledgment could not be verified' }
  );
  assert.deepEqual(messages, []);
});

test('missing mode-specific credentials prevent even reads', async () => {
  for (const [mode, provided, missingKey] of [
    ['plan', {}, 'EXPO_TOKEN'],
    ['apply', { EXPO_TOKEN: env.EXPO_TOKEN }, 'SENTRY_AUTH_TOKEN'],
  ]) {
    await assert.rejects(
      syncEasSecrets({
        mode,
        env: provided,
        fetchImpl: () => assert.fail('Unexpected Expo request'),
      }),
      { message: `${missingKey} is required` }
    );
  }
});

test('upstream failures cannot echo secrets', async () => {
  const { options } = standIn({ project: [] });
  const echo = Object.values(env).join(' ');
  for (const [failure, expectedMessage] of [
    [() => Response.json({ errors: [{ message: echo }] }), 'response could not be verified'],
    [() => new Response(echo, { status: 500 }), 'HTTP 500'],
    [() => new Response(echo), 'invalid JSON'],
    [
      () => {
        throw new Error(echo);
      },
      'request failed',
    ],
  ]) {
    await assert.rejects(
      syncEasSecrets({
        ...options,
        mode: 'apply',
        fetchImpl: (url, request) =>
          JSON.parse(request.body).query.startsWith('\nmutation')
            ? failure()
            : options.fetchImpl(url, request),
      }),
      { message: `Expo EAS create SENTRY_AUTH_TOKEN: ${expectedMessage}` }
    );
  }
});
