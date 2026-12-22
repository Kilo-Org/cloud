import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import test from 'node:test';
// Load the service first to exercise both sides of CLI module initialization.
import './analytics-engine.mjs';
import { main, saveToken } from '../kilo-read.mjs';

const TOKEN_ENV = 'KILO_READ_ANALYTICS_ENGINE_TOKEN';
const TOKEN = ['kilo', 'irp', 'analytics-engine', 'A'.repeat(43)].join('_');
const ORIGIN = 'https://internal-read-proxy.kiloapps.io';
const RESULT = {
  status: 'ok',
  columns: [
    { name: 'n', type: 'UInt64' },
    { name: 'note', type: 'String' },
  ],
  rows: [[3, '=unsafe']],
  rowCount: 1,
  truncated: false,
  durationMs: 1,
};

function setEnv(t, name, value) {
  const previous = process.env[name];
  t.after(() => {
    if (previous === undefined) delete process.env[name];
    else process.env[name] = previous;
  });
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

test('ae sends the Analytics Engine bearer and optional limits to its SQL endpoint', async t => {
  setEnv(t, TOKEN_ENV, TOKEN);
  const sql = 'SELECT count() FROM o11y_api_metrics';
  const writes = [];
  await main(
    ['ae', sql, '--origin', ORIGIN, '--max-rows', '7', '--timeout-ms', '2300', '--json'],
    async (url, init) => {
      assert.equal(url, `${ORIGIN}/v1/analytics-engine/sql`);
      assert.equal(init.headers.authorization, `Bearer ${TOKEN}`);
      assert.equal(init.method, 'POST');
      assert.deepEqual(JSON.parse(init.body), { sql, maxRows: 7, timeoutMs: 2_300 });
      return Response.json(RESULT);
    },
    { write: text => writes.push(text) }
  );
  assert.deepEqual(JSON.parse(writes.join('')), RESULT);
});

test('ae uses its saved token and the shared safe CSV and table formatters', async t => {
  const configDir = mkdtempSync(join(tmpdir(), 'kilo-read-ae-'));
  t.after(() => rmSync(configDir, { recursive: true, force: true }));
  setEnv(t, TOKEN_ENV, undefined);
  setEnv(t, 'XDG_CONFIG_HOME', configDir);
  assert.equal(
    basename(saveToken(TOKEN, { service: 'analytics-engine' }).file),
    'token-analytics-engine'
  );
  const fetchImpl = async (_url, init) => {
    assert.equal(init.headers.authorization, `Bearer ${TOKEN}`);
    assert.deepEqual(JSON.parse(init.body), { sql: 'SHOW TABLES' });
    return Response.json(RESULT);
  };
  const csv = [];
  await main(['ae', 'SHOW TABLES', '--origin', ORIGIN, '--csv'], fetchImpl, {
    write: text => csv.push(text),
  });
  assert.equal(csv.join(''), '"n","note"\n3,"\'=unsafe"\n');
  const table = [];
  await main(['ae', 'SHOW TABLES', '--origin', ORIGIN, '--table'], fetchImpl, {
    write: text => table.push(text),
  });
  assert.match(table.join(''), /n\s+\| note[\s\S]*3\s+\| =unsafe/);
});

test('ae refuses an out-of-range limit and another service token before requesting anything', async t => {
  setEnv(t, TOKEN_ENV, TOKEN);
  const noFetch = () => assert.fail('invalid input reached the network');
  await assert.rejects(
    main(['ae', 'SHOW TABLES', '--origin', ORIGIN, '--max-rows', '1001'], noFetch),
    /--max-rows must be an integer from 1 to 1000/
  );
  process.env[TOKEN_ENV] = ['kilo', 'irp', 'db', 'B'.repeat(43)].join('_');
  await assert.rejects(
    main(['ae', 'SHOW TABLES', '--origin', ORIGIN], noFetch),
    /holds a "db" token, but this command needs a "analytics-engine" token/
  );
  await assert.rejects(
    main(['ae', 'SHOW TABLES', '--origin', ORIGIN, '--param', '1'], noFetch),
    /Unknown option: --param/
  );
  await assert.rejects(
    main(['ae', 'SHOW TABLES', '--origin', ORIGIN, '--max-rows', '1', '--max-rows', '2'], noFetch),
    /Duplicate option: --max-rows/
  );
});
