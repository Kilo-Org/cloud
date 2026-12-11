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
    // Local origin ignores prod KILO_READ_TOKEN and uses KILO_READ_LOCAL_TOKEN / isolated file.
    assert.equal(
      resolveToken({
        service: 'db',
        origin: 'http://127.0.0.1:8828',
        env: { KILO_READ_TOKEN: 'prod-secret' },
      }),
      ''
    );
    assert.equal(
      resolveToken({
        service: 'db',
        origin: 'http://127.0.0.1:8828',
        env: { KILO_READ_TOKEN: 'prod-secret', KILO_READ_LOCAL_TOKEN: 'local-secret' },
      }),
      'local-secret'
    );
    assert.throws(() => saveToken(prodTok, { service: '../evil' }));
    saveToken(localTok, { service: 'db', origin: 'http://127.0.0.1:8828' });
    assert.equal(
      resolveToken({ service: 'db', origin: 'http://127.0.0.1:8828', env: {} }),
      localTok
    );
    // Reject loose permissions on read
    chmodSync(saved, 0o644);
    assert.throws(() => resolveToken({ service: 'db', env: {} }));
    // Reject symlink target without mutating target directory mode
    chmodSync(dir, 0o755);
    const symDir = mkdtempSync(join(tmpdir(), 'kilo-read-sym-'));
    process.env.XDG_CONFIG_HOME = symDir;
    const target = join(symDir, 'kilo-read');
    symlinkSync(dir, target);
    assert.throws(() => saveToken(prodTok, { service: 'db' }));
    assert.equal(statSync(dir).mode & 0o777, 0o755);
    rmSync(symDir, { recursive: true, force: true });
  } finally {
    if (prevXdg === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = prevXdg;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('formatCsv neutralizes formula injection while preserving negative numbers, and formatTable strips ANSI escapes and newlines', () => {
  const cols = [{ name: 'id' }, { name: 'note' }];
  const rows = [
    [1, 'hello, "world"'],
    [-42, null],
    [3, '=CMD("calc")'],
    [4, '\u001b[31mred\u001b[0m\nline2'],
  ];
  const csv = formatCsv(cols, rows);
  assert.ok(csv.includes('1,"hello, ""world"""'));
  assert.ok(csv.includes('-42,'));
  assert.ok(csv.includes('3,"\'=CMD(""calc"")"'));
  const tbl = formatTable(cols, rows);
  assert.match(tbl, /id\s+\| note/);
  assert.match(tbl, /-42\s+\| NULL/);
  assert.ok(!tbl.includes('\u001b'));
  assert.ok(tbl.includes('red line2'));
});
