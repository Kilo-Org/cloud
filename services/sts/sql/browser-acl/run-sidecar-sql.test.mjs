import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { executeFile, parseSidecarUrl, runFiles } from './run-sidecar-sql.mjs';

async function executeScript(source, options = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'browser-acl-sidecar-test-'));
  try {
    const scriptPath = join(dir, 'script.sql');
    writeFileSync(scriptPath, source);
    const queries = [];
    const client = {
      query(sql) {
        queries.push(sql);
        return options.query ? options.query(sql) : { rows: [], fields: [] };
      },
    };
    const vars = options.vars ?? new Map();
    await executeFile(client, scriptPath, vars);
    return { queries, vars };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('parseSidecarUrl rejects query parameters and returns connection fields only', () => {
  assert.throws(
    () =>
      parseSidecarUrl(
        'postgresql://postgres:secret@localhost:5432/postgres?host=203.0.113.9&user=attacker'
      ),
    /must not include query parameters/
  );
  assert.deepEqual(parseSidecarUrl('postgresql://postgres:secret@127.0.0.1:55451/postgres'), {
    host: '127.0.0.1',
    port: 55451,
    user: 'postgres',
    password: 'secret',
    database: 'postgres',
  });
});

test('\\gset sets a variable used by \\if', async () => {
  const { queries } = await executeScript(
    "SELECT true AS marker \\gset\n\\if :marker\nSELECT 'included';\n\\endif\n",
    {
      query: sql =>
        sql.includes('AS marker')
          ? { rows: [{ marker: true }], fields: [{ name: 'marker' }] }
          : { rows: [], fields: [] },
    }
  );
  assert.ok(queries.some(sql => sql.includes("SELECT 'included'")));
});

test('\\else and \\elif inside a false \\if branch fail closed', async () => {
  await assert.rejects(
    executeScript("\\if false\nSELECT 'first';\n\\else\nSELECT 'else-branch';\n\\endif\n"),
    /unsupported psql meta-command \\else/
  );
  await assert.rejects(
    executeScript("\\if false\nSELECT 'first';\n\\elif true\nSELECT 'elif-branch';\n\\endif\n"),
    /unsupported psql meta-command \\elif/
  );
});

test('unterminated block comments fail instead of dropping trailing SQL', async () => {
  await assert.rejects(executeScript('SELECT 1;\n/* unterminated'), /unterminated \/\* comment/);
});

test('\\gset rejects zero or multiple result rows', async () => {
  await assert.rejects(
    executeScript('SELECT n FROM values_table \\gset\n', {
      query: () => ({ rows: [{ n: '1' }, { n: '2' }], fields: [{ name: 'n' }] }),
    }),
    /more than one row returned for \\gset/
  );
  await assert.rejects(
    executeScript('SELECT n FROM values_table \\gset\n', {
      query: () => ({ rows: [], fields: [{ name: 'n' }] }),
    }),
    /returned no rows/
  );
});

test('runFiles opens a fresh client and variable map per file', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'browser-acl-sidecar-files-'));
  try {
    const first = join(dir, 'first.sql');
    const second = join(dir, 'second.sql');
    writeFileSync(first, 'SELECT true AS marker \\gset\n');
    writeFileSync(second, "\\if :marker\nSELECT 'leaked';\n\\endif\nSELECT 'second';\n");
    const clients = [];
    class FakeClient {
      constructor(options) {
        this.options = options;
        this.queries = [];
        this.ended = false;
        clients.push(this);
      }
      connect() {
        return Promise.resolve();
      }
      query(sql) {
        this.queries.push(sql);
        if (sql.includes('server_version_num')) {
          return { rows: [{ version: '160000' }], fields: [{ name: 'version' }] };
        }
        if (sql.includes('SELECT true AS marker')) {
          return { rows: [{ marker: true }], fields: [{ name: 'marker' }] };
        }
        return { rows: [], fields: [] };
      }
      end() {
        this.ended = true;
        return Promise.resolve();
      }
    }
    const config = {
      host: '127.0.0.1',
      port: 55451,
      user: 'postgres',
      password: 'secret',
      database: 'postgres',
    };
    await runFiles({ Client: FakeClient, config, files: [first, second] });
    assert.equal(clients.length, 2);
    for (const client of clients) {
      assert.deepEqual(client.options, config);
      assert.equal(Object.hasOwn(client.options, 'connectionString'), false);
      assert.equal(client.ended, true);
    }
    assert.ok(clients[0].queries.some(sql => sql.includes('SELECT true AS marker')));
    assert.ok(clients[1].queries.some(sql => sql.includes("SELECT 'second'")));
    assert.equal(
      clients[1].queries.some(sql => sql.includes("SELECT 'leaked'")),
      false,
      '\\gset variables must not cross file sessions'
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
