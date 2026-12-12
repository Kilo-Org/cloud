import assert from 'node:assert/strict';
import { test } from 'node:test';

import { assertLocalStackDatabase } from './local-database.js';

void test('accepts a loopback database on this worktree stack port', () => {
  for (const url of [
    'postgres://localhost:6732/postgres',
    'postgres://127.0.0.1:6732/postgres',
    'postgres://[::1]:6732/postgres',
  ]) {
    assert.equal(assertLocalStackDatabase(url, 6732), url);
  }
});

void test('accepts the default port when the URL omits it and the stack uses 5432', () => {
  const url = 'postgres://localhost/postgres';
  assert.equal(assertLocalStackDatabase(url, 5432), url);
});

void test('accepts an empty path when it resolves to the postgres database', () => {
  const url = 'postgres://postgres@localhost:6732';
  assert.equal(assertLocalStackDatabase(url, 6732), url);
});

void test('refuses a port that belongs to another stack', () => {
  assert.throws(
    () => assertLocalStackDatabase('postgres://localhost:5432/postgres', 6732),
    /targets port 5432, but this worktree's stack reports Postgres on port 6732/
  );
});

void test('refuses another database on the same stack port', () => {
  assert.throws(
    () => assertLocalStackDatabase('postgres://localhost:6732/other', 6732),
    /must name the "postgres" database/
  );
});

void test('refuses a database that is not loopback without repeating its host', () => {
  assert.throws(
    () => assertLocalStackDatabase('postgres://example.com:6732/postgres', 6732),
    error => {
      assert.match(
        String((error as Error).message),
        /Refusing to use a database that is not loopback/
      );
      assert.doesNotMatch(String((error as Error).message), /example\.com/);
      return true;
    }
  );
});

void test('refuses a missing or invalid URL', () => {
  assert.throws(() => assertLocalStackDatabase(undefined, 6732), /POSTGRES_URL is not set/);
  assert.throws(() => assertLocalStackDatabase('', 6732), /POSTGRES_URL is not set/);
  assert.throws(() => assertLocalStackDatabase('not a url', 6732), /not a valid URL/);
});
