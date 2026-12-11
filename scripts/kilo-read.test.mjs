import assert from 'node:assert/strict';
import {
  chmodSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  COMMANDS,
  formatCsv,
  formatTable,
  main,
  parseCliArgs,
  resolveToken,
  saveToken,
  tokenEnvVars,
  validateOrigin,
} from './kilo-read.mjs';

const tokenFor = (service, fill = 'A') => `kilo_irp_${service}_${fill.repeat(43)}`;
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
  assert.deepEqual(parsed.opts.positional, ['SELECT $1::int AS n']);
  assert.equal(parsed.opts.service, undefined);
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
    const overrideTok = tokenFor('db', 'C');
    assert.equal(
      resolveToken({ service: 'db', env: { KILO_READ_TOKEN: overrideTok } }),
      overrideTok
    );
    // The per-service variable wins over the legacy db variable.
    assert.equal(
      resolveToken({
        service: 'db',
        env: { KILO_READ_DB_TOKEN: prodTok, KILO_READ_TOKEN: overrideTok },
      }),
      prodTok
    );
    // Local origin ignores prod KILO_READ_TOKEN and uses KILO_READ_LOCAL_TOKEN / isolated file.
    assert.equal(
      resolveToken({
        service: 'db',
        origin: 'http://127.0.0.1:8828',
        env: { KILO_READ_TOKEN: overrideTok },
      }),
      ''
    );
    assert.equal(
      resolveToken({
        service: 'db',
        origin: 'http://127.0.0.1:8828',
        env: { KILO_READ_TOKEN: overrideTok, KILO_READ_LOCAL_TOKEN: localTok },
      }),
      localTok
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

test('tokenEnvVars names a per-service variable and keeps the legacy one for db only', () => {
  assert.deepEqual(tokenEnvVars('db'), ['KILO_READ_DB_TOKEN', 'KILO_READ_TOKEN']);
  assert.deepEqual(tokenEnvVars('db', 'local'), [
    'KILO_READ_LOCAL_DB_TOKEN',
    'KILO_READ_LOCAL_TOKEN',
  ]);
  assert.deepEqual(tokenEnvVars('analytics-engine'), ['KILO_READ_ANALYTICS_ENGINE_TOKEN']);
  assert.deepEqual(tokenEnvVars('axiom', 'local'), ['KILO_READ_LOCAL_AXIOM_TOKEN']);
  assert.throws(() => tokenEnvVars('posthog'), /Unsupported service/);
});

test('refuses a token of another service from env, file, or login', () => {
  const dir = mkdtempSync(join(tmpdir(), 'kilo-read-cross-'));
  const prevXdg = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = dir;
  try {
    const dbTok = tokenFor('db');
    const axiomTok = tokenFor('axiom');
    // A db token in the axiom variable, or in the legacy variable, never reaches an axiom call.
    assert.throws(
      () => resolveToken({ service: 'axiom', env: { KILO_READ_AXIOM_TOKEN: dbTok } }),
      /KILO_READ_AXIOM_TOKEN holds a "db" token, but this command needs a "axiom" token/
    );
    assert.equal(resolveToken({ service: 'axiom', env: { KILO_READ_TOKEN: dbTok } }), '');
    // An axiom token exported as the legacy db variable is refused for db.
    assert.throws(
      () => resolveToken({ service: 'db', env: { KILO_READ_TOKEN: axiomTok } }),
      /holds a "axiom" token, but this command needs a "db" token/
    );
    // Malformed values are refused rather than sent.
    assert.throws(
      () => resolveToken({ service: 'db', env: { KILO_READ_TOKEN: 'kilo_irp_db_short' } }),
      /does not hold a valid kilo_irp_db_<token> token/
    );
    // Login refuses to store a db token as the axiom token.
    assert.throws(() => saveToken(dbTok, { service: 'axiom' }), /holds a "db" token/);
    const saved = saveToken(axiomTok, { service: 'axiom' });
    assert.equal(resolveToken({ service: 'axiom', env: {} }), axiomTok);
    // A stored file that was swapped to another service's token is refused on read.
    writeFileSync(saved, `${dbTok}\n`, { mode: 0o600 });
    assert.throws(() => resolveToken({ service: 'axiom', env: {} }), /holds a "db" token/);
  } finally {
    if (prevXdg === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = prevXdg;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('main dispatches data commands through COMMANDS with their own service and timeout', async () => {
  assert.equal(COMMANDS.sql.service, 'db');
  assert.equal(COMMANDS.explain.service, 'db');
  assert.equal(COMMANDS.sql.clientTimeoutMs({ timeoutMs: 5_000 }), 35_000);
  assert.equal(COMMANDS.sql.clientTimeoutMs({}), 45_000);

  const prevToken = process.env.KILO_READ_TOKEN;
  process.env.KILO_READ_TOKEN = tokenFor('db');
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    return new Response(JSON.stringify({ status: 'ok', plan: [{ Plan: {} }], durationMs: 1 }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  };
  const writes = [];
  const stdout = { write: chunk => writes.push(String(chunk)) };
  try {
    await main(['explain', 'SELECT 1'], fetchImpl, stdout);
    await assert.rejects(
      main(['sql', 'SELECT 1', '--service', 'axiom'], fetchImpl, stdout),
      /queries the "db" service/
    );
    await assert.rejects(main(['nope'], fetchImpl, stdout), /Unknown command "nope"/);
  } finally {
    if (prevToken === undefined) delete process.env.KILO_READ_TOKEN;
    else process.env.KILO_READ_TOKEN = prevToken;
  }
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://internal-read-proxy.kiloapps.io/v1/db/explain');
  assert.equal(calls[0].init.headers.authorization, `Bearer ${tokenFor('db')}`);
  assert.deepEqual(JSON.parse(calls[0].init.body), { sql: 'SELECT 1' });
  assert.match(writes.join(''), /"Plan"/);
});

test('main strips terminal escapes from a server error detail', async () => {
  const prevToken = process.env.KILO_READ_TOKEN;
  process.env.KILO_READ_TOKEN = tokenFor('db');
  const fetchImpl = async () =>
    new Response(
      JSON.stringify({ status: 'query_error', message: '\u001b]0;pwned\u0007bad\u001b[31m sql' }),
      { status: 400, headers: { 'content-type': 'application/json' } }
    );
  try {
    await assert.rejects(main(['sql', 'SELECT 1'], fetchImpl, { write: () => true }), error => {
      assert.ok(error instanceof Error);
      assert.equal(error.message, 'Request failed (400): bad sql');
      return true;
    });
  } finally {
    if (prevToken === undefined) delete process.env.KILO_READ_TOKEN;
    else process.env.KILO_READ_TOKEN = prevToken;
  }
});

test('formatCsv strips terminal escapes when sanitize is true and preserves bytes when false, and sql validates truncation counters', async () => {
  const osc52 = '\u001b]52;c;cHduZWQ=\u0007ok';
  const ttyCsv = formatCsv([{ name: 'v' }], [[osc52]], { sanitize: true });
  const pipeCsv = formatCsv([{ name: 'v' }], [[osc52]], { sanitize: false });
  assert.ok(!ttyCsv.includes('\u001b'));
  assert.ok(pipeCsv.includes('\u001b'));

  const prevToken = process.env.KILO_READ_TOKEN;
  process.env.KILO_READ_TOKEN = tokenFor('db');
  const stderrWrites = [];
  const origErr = process.stderr.write.bind(process.stderr);
  process.stderr.write = chunk => {
    stderrWrites.push(String(chunk));
    return true;
  };
  try {
    const fetchImpl = async () =>
      new Response(
        JSON.stringify({
          status: 'ok',
          columns: [{ name: 'v' }],
          rows: [[osc52]],
          truncated: true,
          rowCount: '\u001b[2J',
          durationMs: 12,
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    const outChunks = [];
    await main(['sql', 'SELECT 1', '--csv'], fetchImpl, {
      isTTY: true,
      write: chunk => {
        outChunks.push(String(chunk));
        return true;
      },
    });
    assert.ok(!outChunks.join('').includes('\u001b'));
    assert.equal(stderrWrites.join(''), '');

    const prevAxiomToken = process.env.KILO_READ_AXIOM_TOKEN;
    process.env.KILO_READ_AXIOM_TOKEN = tokenFor('axiom');
    try {
      const axiomOut = [];
      await main(['apl', "['kilo-audit'] | take 1", '--csv'], fetchImpl, {
        isTTY: true,
        write: chunk => {
          axiomOut.push(String(chunk));
          return true;
        },
      });
      assert.ok(!axiomOut.join('').includes('\u001b'));
    } finally {
      if (prevAxiomToken === undefined) delete process.env.KILO_READ_AXIOM_TOKEN;
      else process.env.KILO_READ_AXIOM_TOKEN = prevAxiomToken;
    }
  } finally {
    process.stderr.write = origErr;
    if (prevToken === undefined) delete process.env.KILO_READ_TOKEN;
    else process.env.KILO_READ_TOKEN = prevToken;
  }
});
