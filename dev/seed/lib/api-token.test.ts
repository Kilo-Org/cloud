import assert from 'node:assert/strict';
import test from 'node:test';

import { DEFAULT_UTS_SCOPE, parseApiTokenArgs } from '../app/api-token';
import { LOCAL_UTS_SCOPES } from './local-user-token';

test('the command defaults to the session write scope', () => {
  assert.deepEqual(parseApiTokenArgs(['ada@example.com']), {
    email: 'ada@example.com',
    scope: DEFAULT_UTS_SCOPE,
  });
  assert.equal(DEFAULT_UTS_SCOPE, 'session-ingest:sessions.write');
});

test('the command accepts every registered seed scope', () => {
  for (const scope of LOCAL_UTS_SCOPES) {
    assert.equal(parseApiTokenArgs(['ada@example.com', `--scope=${scope}`]).scope, scope);
  }
});

test('the command refuses a scope the shared helper cannot mint', () => {
  assert.throws(
    () => parseApiTokenArgs(['ada@example.com', '--scope=kilo-api:profile.read']),
    /--scope must be one of/
  );
});

test('the command no longer accepts the legacy lifetime or admin flags', () => {
  assert.throws(
    () => parseApiTokenArgs(['ada@example.com', '--expires-days=7']),
    /Unknown argument: --expires-days=7/
  );
  assert.throws(
    () => parseApiTokenArgs(['ada@example.com', '--admin']),
    /Unknown argument: --admin/
  );
});
