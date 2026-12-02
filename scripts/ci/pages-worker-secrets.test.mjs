import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  SECRET_NAMES,
  collectSecrets,
  runBulk,
  verifyBulk,
  writeBulk,
} from './pages-worker-secrets.mjs';

const values = Object.fromEntries(SECRET_NAMES.map((name, index) => [name, `fake-${index}-value`]));

test('collectSecrets reads exactly the four names and never a value', () => {
  assert.deepEqual(collectSecrets(values), values);
  assert.deepEqual(Object.keys(collectSecrets({ ...values, OTHER: 'x' })), SECRET_NAMES);
});

test('collectSecrets names every missing or empty key and prints no value', () => {
  for (const name of SECRET_NAMES) {
    assert.throws(
      () => collectSecrets({ ...values, [name]: '' }),
      error => error.message === `missing or empty: ${name}`
    );
    const without = { ...values };
    delete without[name];
    assert.throws(() => collectSecrets(without), new RegExp(name));
  }
});

test('write then verify round-trips the bulk document', () => {
  const directory = mkdtempSync(join(tmpdir(), 'pages-secrets-test-'));
  try {
    const file = join(directory, 'bulk.json');
    writeBulk(values, file);
    assert.equal(statSync(file).mode & 0o777, 0o600);
    assert.deepEqual(verifyBulk(values, file), SECRET_NAMES);
    writeFileSync(file, JSON.stringify({ ...values, PAGES_SLACK_BOT_TOKEN: 'tampered' }));
    assert.throws(() => verifyBulk(values, file), /does not match for PAGES_SLACK_BOT_TOKEN/);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('runBulk gives Wrangler a 0600 file and no secret in its environment', () => {
  let captured;
  const names = runBulk(values, {
    cwd: '/tmp',
    spawnImpl: (command, args, options) => {
      const file = args.at(-1);
      captured = {
        command,
        args,
        env: options.env,
        mode: statSync(file).mode & 0o777,
        stored: JSON.parse(readFileSync(file, 'utf8')),
      };
      return { status: 0 };
    },
  });
  assert.deepEqual(names, SECRET_NAMES);
  assert.equal(captured.command, '/tmp/node_modules/.bin/wrangler');
  assert.deepEqual(captured.args.slice(0, 2), ['secret', 'bulk']);
  assert.equal(captured.mode, 0o600);
  assert.deepEqual(captured.stored, values);
  for (const name of SECRET_NAMES) assert.equal(captured.env[name], undefined);
});
