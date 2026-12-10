import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  formatCsv,
  formatTable,
  parseCliArgs,
  resolveToken,
  saveToken,
  validateOrigin,
} from './kilo-read.mjs';
test('parseCliArgs parses sql, params, formats, and limits', () => {
  const parsed = parseCliArgs([
    'sql',
    'SELECT $1::int AS n',
    '--param',
    '42',
    '--json',
    '--max-rows',
    '25',
    '--timeout-ms',
    '5000',
  ]);
  assert.equal(parsed.command, 'sql');
  assert.deepEqual(parsed.opts.sqlParts, ['SELECT $1::int AS n']);
  assert.deepEqual(parsed.opts.params, ['42']);
  assert.equal(parsed.opts.format, 'json');
  assert.equal(parsed.opts.maxRows, 25);
  assert.equal(parsed.opts.timeoutMs, 5000);
});

test('validateOrigin allows prod HTTPS and loopback HTTP, rejects untrusted hosts', () => {
  assert.equal(validateOrigin('https://internal-read-proxy.kiloapps.io').scope, 'prod');
  assert.equal(validateOrigin('http://127.0.0.1:8828').scope, 'local');
  assert.throws(() => validateOrigin('https://evil.example.com'));
  assert.throws(() => validateOrigin('http://internal-read-proxy.kiloapps.io'));
});

test('saveToken validates format, writes atomic mode 0600, isolates prod/local, rejects symlinks and loose perms', () => {
  const dir = mkdtempSync(join(tmpdir(), 'kilo-read-test-'));
  const prevXdg = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = dir;
  try {
    assert.throws(() => saveToken('not-a-valid-token'));
    const prodTok = `kilo_irp_db_${'A'.repeat(43)}`;
    const localTok = `kilo_irp_db_${'B'.repeat(43)}`;
    const saved = saveToken(prodTok, { service: 'db' });
    assert.equal(readFileSync(saved, 'utf8').trim(), prodTok);
    assert.equal(statSync(saved).mode & 0o777, 0o600);
    assert.equal(resolveToken({ service: 'db', env: {} }), prodTok);
    assert.equal(resolveToken({ service: 'db', env: { KILO_READ_TOKEN: 'override' } }), 'override');
    // Local origin uses isolated token file (prod token is never sent to loopback).
    assert.equal(resolveToken({ service: 'db', origin: 'http://127.0.0.1:8828', env: {} }), '');
    saveToken(localTok, { service: 'db', origin: 'http://127.0.0.1:8828' });
    assert.equal(
      resolveToken({ service: 'db', origin: 'http://127.0.0.1:8828', env: {} }),
      localTok
    );
    // Reject loose permissions on read
    chmodSync(saved, 0o644);
    assert.throws(() => resolveToken({ service: 'db', env: {} }));
    // Reject symlink target
    const symDir = mkdtempSync(join(tmpdir(), 'kilo-read-sym-'));
    process.env.XDG_CONFIG_HOME = symDir;
    const target = join(symDir, 'kilo-read');
    symlinkSync(dir, target);
    assert.throws(() => saveToken(prodTok, { service: 'db' }));
    rmSync(symDir, { recursive: true, force: true });
  } finally {
    if (prevXdg === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = prevXdg;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('formatCsv and formatTable render nulls, quotes, and objects safely', () => {
  const cols = [{ name: 'id' }, { name: 'note' }];
  const rows = [
    [1, 'hello, "world"'],
    [2, null],
  ];
  assert.equal(formatCsv(cols, rows), 'id,note\n1,"hello, ""world"""\n2,');
  const tbl = formatTable(cols, rows);
  assert.match(tbl, /id\s+\| note/);
  assert.match(tbl, /2\s+\| NULL/);
});
