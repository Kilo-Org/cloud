import assert from 'node:assert/strict';
import { test } from 'node:test';
import { syncEasSecrets } from './sync-eas-secrets.mjs';

const appId = '2cf05e39-90b5-48a5-a8a5-e0b3423cf3f4';
const env = {
  EXPO_TOKEN: 'test-expo-token',
  APPSFLYER_DEV_KEY: 'test-appsflyer-key',
  SENTRY_AUTH_TOKEN: 'test-sentry-token',
};
const appsFlyer = {
  id: 'existing-appsflyer',
  name: 'APPSFLYER_DEV_KEY',
  scope: 'SHARED',
  visibility: 'SENSITIVE',
  type: 'STRING',
  environments: ['PREVIEW', 'DEVELOPMENT', 'PRODUCTION'],
  value: env.APPSFLYER_DEV_KEY,
};
const sentry = {
  id: 'existing-sentry',
  name: 'SENTRY_AUTH_TOKEN',
  scope: 'PROJECT',
  visibility: 'SECRET',
  type: 'STRING',
  environments: ['preview', 'development', 'production'],
};

function standIn({ shared = [appsFlyer], project = [sentry], accountName = 'kilocode' } = {}) {
  const writes = [];
  const messages = [];
  const records = new Map([...shared, ...project].map(record => [record.id, { ...record }]));
  async function fetchImpl(url, request) {
    assert.equal(url, 'https://api.expo.dev/graphql');
    assert.equal(request.headers.Authorization, `Bearer ${env.EXPO_TOKEN}`);
    assert.equal(request.redirect, 'error');
    const { query, variables } = JSON.parse(request.body);
    if (query.includes('query KiloBuildSecrets')) {
      assert.equal(variables.appId, appId);
      assert.match(
        query,
        /environmentVariablesIncludingSensitive\(filterNames: \["APPSFLYER_DEV_KEY"\]\)/
      );
      assert.doesNotMatch(query.split('ownerAccount')[0], /\bvalue\b/);
      return Response.json({
        data: {
          app: {
            byId: {
              id: appId,
              environmentVariables: [...records.values()]
                .filter(item => item.scope === 'PROJECT')
                .map(({ value: _value, ...metadata }) => metadata),
              ownerAccount: {
                id: 'kilo-account',
                name: accountName,
                environmentVariablesIncludingSensitive: [...records.values()].filter(
                  item => item.scope === 'SHARED'
                ),
              },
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
    } else if (query.includes('result: createEnvironmentVariableForAccount')) {
      assert.match(query, /CreateSharedEnvironmentVariableInput!/);
      assert.equal(variables.accountId, 'kilo-account');
      result = { ...input, id: 'new-appsflyer', scope: 'SHARED' };
    } else {
      assert.match(query, /result: createEnvironmentVariableForApp/);
      assert.equal(variables.appId, appId);
      result = { ...input, id: 'new-sentry', scope: 'PROJECT' };
    }
    records.set(result.id, result);
    const { value: _value, ...metadata } = result;
    return Response.json({ data: { environmentVariable: { result: metadata } } });
  }
  return { writes, records, messages, options: { env, fetchImpl, log: text => messages.push(text) } };
}

test('plan verifies readable equality and unreadable record bindings without writing or revealing values', async () => {
  const { options, writes, messages } = standIn();
  assert.equal(await syncEasSecrets({ ...options, mode: 'plan', failOnDiff: true }), 0);
  assert.deepEqual(writes, []);
  assert.deepEqual(messages, [
    'APPSFLYER_DEV_KEY: present and matches',
    'SENTRY_AUTH_TOKEN: present (value unreadable)',
  ]);
});

test('plan reports both drift classes and returns the drift exit code when requested', async () => {
  const { options, writes, messages } = standIn({
    shared: [{ ...appsFlyer, value: 'old-sensitive-value' }],
    project: [],
  });
  assert.equal(await syncEasSecrets({ ...options, mode: 'plan', failOnDiff: true }), 2);
  assert.deepEqual(writes, []);
  assert.deepEqual(messages, [
    'APPSFLYER_DEV_KEY: present but differs',
    'SENTRY_AUTH_TOKEN: missing',
  ]);
});

test('apply creates both missing records in their distinct scopes and verifies subsequent plan', async () => {
  const { options, records, writes, messages } = standIn({ shared: [], project: [] });
  assert.equal(await syncEasSecrets({ ...options, mode: 'apply' }), 0);
  const environments = ['production', 'preview', 'development'];
  assert.deepEqual(records.get('new-appsflyer'), {
    ...appsFlyer,
    id: 'new-appsflyer',
    environments,
  });
  assert.deepEqual(records.get('new-sentry'), {
    ...sentry,
    id: 'new-sentry',
    environments,
    value: env.SENTRY_AUTH_TOKEN,
  });
  assert.deepEqual(messages, ['APPSFLYER_DEV_KEY: created', 'SENTRY_AUTH_TOKEN: created']);
  assert.equal(await syncEasSecrets({ ...options, mode: 'plan', failOnDiff: true }), 0);
  assert.equal(writes.length, 2);
});

test('apply updates both existing IDs, then skips a matching AppsFlyer key but reapplies unreadable Sentry', async () => {
  const { options, records, writes } = standIn({ shared: [{ ...appsFlyer, value: 'old' }] });
  await syncEasSecrets({ ...options, mode: 'apply' });
  await syncEasSecrets({ ...options, mode: 'apply' });
  assert.deepEqual(writes.map(({ input }) => [input.id, input.visibility]), [
    [appsFlyer.id, 'SENSITIVE'],
    [sentry.id, 'SECRET'],
    [sentry.id, 'SECRET'],
  ]);
  assert.equal(records.get(appsFlyer.id).value, env.APPSFLYER_DEV_KEY);
  assert.equal(records.get(sentry.id).value, env.SENTRY_AUTH_TOKEN);
});

test('invalid existing metadata fails preflight without writing either key', async () => {
  for (const project of [
    [{ ...sentry, visibility: 'PUBLIC' }],
    [{ ...sentry, environments: ['production'] }],
    [{ ...sentry, environments: null }],
    [{ ...sentry, type: 'FILE' }],
    [sentry, { ...sentry, id: 'duplicate' }],
  ]) {
    const { options, writes } = standIn({ shared: [], project });
    await assert.rejects(
      syncEasSecrets({ ...options, mode: 'apply' }),
      /unexpected or ambiguous EAS bindings/
    );
    assert.deepEqual(writes, []);
  }
  const { options, writes } = standIn({ shared: [], accountName: 'wrong-account' });
  await assert.rejects(
    syncEasSecrets({ ...options, mode: 'apply' }),
    /response could not be verified/
  );
  assert.deepEqual(writes, []);
});

test('plan cannot claim a value mismatch when Expo withholds the sensitive value', async () => {
  const { options, writes } = standIn({ shared: [{ ...appsFlyer, value: null }] });
  await assert.rejects(
    syncEasSecrets({ ...options, mode: 'plan' }),
    /Expo did not return its sensitive value/
  );
  assert.deepEqual(writes, []);
});

test('apply rejects a mutation acknowledgment for the wrong record', async () => {
  const { options, messages } = standIn({ project: [] });
  await assert.rejects(
    syncEasSecrets({
      ...options,
      mode: 'apply',
      fetchImpl: (url, request) =>
        JSON.parse(request.body).query.startsWith('mutation')
          ? Response.json({
              data: { environmentVariable: { result: { ...sentry, scope: 'SHARED' } } },
            })
          : options.fetchImpl(url, request),
    }),
    { message: 'SENTRY_AUTH_TOKEN: mutation acknowledgment could not be verified' }
  );
  assert.deepEqual(messages, ['APPSFLYER_DEV_KEY: unchanged']);
});

test('missing inputs prevent even reads and upstream failures cannot echo secrets', async () => {
  for (const key of Object.keys(env)) {
    await assert.rejects(
      syncEasSecrets({
        mode: 'plan',
        env: { ...env, [key]: '' },
        fetchImpl: () => assert.fail('Unexpected Expo request'),
      }),
      { message: `${key} is required` }
    );
  }
  const { options } = standIn({ shared: [], project: [] });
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
          JSON.parse(request.body).query.startsWith('mutation')
            ? failure()
            : options.fetchImpl(url, request),
      }),
      { message: `Expo EAS create APPSFLYER_DEV_KEY: ${expectedMessage}` }
    );
  }
});
