import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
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
import { fileURLToPath } from 'node:url';
import {
  COMMANDS,
  SUPPORTED_SERVICES,
  TOKEN_PATTERN,
  formatCsv,
  formatTable,
  main,
  parseCliArgs,
  readQueryText,
  resolveToken,
  saveToken,
  tokenEnvVars,
  validateOrigin,
  warnTokenEnvShadow,
  writeTabularResult,
} from './kilo-read.mjs';

const tokenFor = (service, fill = 'A') => `kilo_irp_${service}_${fill.repeat(43)}`;

test('CLI service names and token pattern mirror the STS contracts', () => {
  const contract = readFileSync(
    new URL('../packages/sts-contracts/src/internal-read-proxy.ts', import.meta.url),
    'utf8'
  );
  const knownServices = /INTERNAL_READ_PROXY_KNOWN_SERVICES = \[([^\]]+)\]/.exec(contract)?.[1];
  assert.ok(knownServices);
  const services = [...knownServices.matchAll(/'([^']+)'/g)].map(([, service]) => service);
  assert.deepEqual(SUPPORTED_SERVICES, services);

  const pattern = /INTERNAL_READ_PROXY_TOKEN_PATTERN = new RegExp\(\s*`([^`]+)`/.exec(
    contract
  )?.[1];
  assert.ok(pattern);
  assert.equal(
    TOKEN_PATTERN.source,
    new RegExp(
      pattern.replace("${INTERNAL_READ_PROXY_KNOWN_SERVICES.join('|')}", services.join('|'))
    ).source
  );
});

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

test('parseCliArgs accepts negative --param values, -p negatives, and SQL starting with a -- comment', () => {
  assert.deepEqual(parseCliArgs(['sql', 'SELECT $1::int AS n', '--param', '-1']).opts.params, [
    '-1',
  ]);
  assert.deepEqual(parseCliArgs(['sql', 'SELECT $1::int AS n', '-p', '-1']).opts.params, ['-1']);
  assert.deepEqual(parseCliArgs(['explain', 'SELECT $1', '--param', '-1']).opts.params, ['-1']);
  assert.deepEqual(parseCliArgs(['explain', 'SELECT $1', '-p', '-1']).opts.params, ['-1']);
  const commented = '-- recent users\nSELECT 1';
  assert.deepEqual(parseCliArgs(['sql', commented]).opts.positional, [commented]);
  assert.throws(
    () => parseCliArgs(['sql', 'SELECT 1', '--max-rows', '1', '--max-rows', '2']),
    /Duplicate option: --max-rows/
  );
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
    const { file: saved, service } = saveToken(prodTok, { service: 'db' });
    assert.equal(service, 'db');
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
    // Saved credentials are keyed by canonical origin: another loopback port gets nothing.
    assert.equal(resolveToken({ service: 'db', origin: 'http://127.0.0.1:9999', env: {} }), '');
    assert.equal(resolveToken({ service: 'db', origin: 'http://localhost:8828', env: {} }), '');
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
  // Every text field is quoted, headers included, so alternate delimiters cannot split cells.
  assert.ok(csv.startsWith('"id","note"\n'));
  assert.ok(csv.includes('1,"hello, ""world"""'));
  assert.ok(csv.includes('-42,'));
  assert.ok(csv.includes('3,"\'=CMD(""calc"")"'));
  const tbl = formatTable(cols, rows);
  assert.match(tbl, /id\s+\| note/);
  assert.match(tbl, /-42\s+\| NULL/);
  assert.ok(!tbl.includes('\u001b'));
  assert.ok(tbl.includes('red line2'));
});

test('writeTabularResult escapes C1 and bidi controls in TTY JSON without changing decoded values', () => {
  const body = {
    columns: [{ name: 'note' }],
    rows: [['a' + String.fromCharCode(0x85) + 'b' + String.fromCharCode(0x202e) + 'c']],
    truncated: false,
    rowCount: 1,
    durationMs: 1,
  };
  let ttyText = '';
  writeTabularResult(body, { format: 'json' }, { isTTY: true, write: s => (ttyText += s) });
  assert.ok(ttyText.includes('\\u0085'));
  assert.ok(ttyText.includes('\\u202e'));
  assert.deepEqual(JSON.parse(ttyText), body);
  let pipeText = '';
  writeTabularResult(body, { format: 'json' }, { isTTY: false, write: s => (pipeText += s) });
  assert.deepEqual(JSON.parse(pipeText), body);
});

test('tokenEnvVars names a per-service variable and keeps the legacy one for db only', () => {
  assert.deepEqual(tokenEnvVars('db'), ['KILO_READ_DB_TOKEN', 'KILO_READ_TOKEN']);
  assert.deepEqual(tokenEnvVars('db', 'local'), [
    'KILO_READ_LOCAL_DB_TOKEN',
    'KILO_READ_LOCAL_TOKEN',
  ]);
  assert.deepEqual(tokenEnvVars('analytics-engine'), ['KILO_READ_ANALYTICS_ENGINE_TOKEN']);
  assert.deepEqual(tokenEnvVars('axiom', 'local'), ['KILO_READ_LOCAL_AXIOM_TOKEN']);
  assert.deepEqual(tokenEnvVars('posthog'), ['KILO_READ_POSTHOG_TOKEN']);
  assert.deepEqual(tokenEnvVars('posthog', 'local'), ['KILO_READ_LOCAL_POSTHOG_TOKEN']);
  assert.throws(() => tokenEnvVars('unknown'), /Unsupported service/);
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
    const { file: saved } = saveToken(axiomTok, { service: 'axiom' });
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

test('main rejects an oversized proxy response without parsing it whole', async () => {
  const prevToken = process.env.KILO_READ_TOKEN;
  process.env.KILO_READ_TOKEN = tokenFor('db');
  const fetchImpl = async () =>
    new Response(
      JSON.stringify({
        status: 'ok',
        columns: [{ name: 'v' }],
        rows: [['x'.repeat(5 * 1024 * 1024)]],
        rowCount: 1,
        durationMs: 1,
      }),
      { status: 200, headers: { 'content-type': 'application/json' } }
    );
  try {
    await assert.rejects(main(['sql', 'SELECT 1'], fetchImpl, { write: () => true }), {
      message: 'Request failed (200): invalid_response',
    });
  } finally {
    if (prevToken === undefined) delete process.env.KILO_READ_TOKEN;
    else process.env.KILO_READ_TOKEN = prevToken;
  }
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

test('main reports validated retry delays and handles non-object error bodies', async () => {
  const prevToken = process.env.KILO_READ_TOKEN;
  process.env.KILO_READ_TOKEN = tokenFor('db');
  try {
    for (const [status, body, retryAfter, message] of [
      [
        429,
        { status: 'rate_limited', retryAfterSeconds: 12 },
        '99',
        'rate_limited (retry after 12s)',
      ],
      [
        503,
        { reason: 'unavailable', retryAfterSeconds: -2 },
        '45',
        'unavailable (retry after 45s)',
      ],
      [503, null, '0', 'HTTP 503'],
      [429, 'not an error object', '1.5', 'HTTP 429'],
    ]) {
      const fetchImpl = async () =>
        Response.json(body, { status, headers: { 'Retry-After': retryAfter } });
      await assert.rejects(main(['sql', 'SELECT 1'], fetchImpl, { write: () => true }), {
        message: `Request failed (${status}): ${message}`,
      });
    }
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

test('parseCliArgs rejects missing flag values before any token lookup', () => {
  for (const argv of [
    ['sql', 'SELECT 1', '--origin'],
    ['sql', 'SELECT 1', '--service'],
    ['sql', 'SELECT 1', '--max-rows'],
    ['sql', 'SELECT 1', '--timeout-ms'],
    ['sql', 'SELECT 1', '--param'],
    ['sql', 'SELECT 1', '--file'],
    ['apl', 'x', '--since'],
    ['apl', 'x', '--start'],
    ['apl', 'x', '--end'],
    ['login', '--service'],
    ['login', '--origin'],
    ['r2', 'ls', 'bucket', '--limit'],
    ['sentry', 'issues', '--limit'],
  ]) {
    assert.throws(() => parseCliArgs(argv), /requires a value/, argv.join(' '));
  }
});

test('parseCliArgs rejects non-integer and out-of-range integer flags', () => {
  for (const argv of [
    ['sql', 'SELECT 1', '--max-rows', 'abc'],
    ['sql', 'SELECT 1', '--max-rows', '1.5'],
    ['sql', 'SELECT 1', '--max-rows', '0'],
    ['sql', 'SELECT 1', '--max-rows', '1001'],
    ['sql', 'SELECT 1', '--timeout-ms', 'abc'],
    ['sql', 'SELECT 1', '--timeout-ms', '999'],
    ['sql', 'SELECT 1', '--timeout-ms', '30001'],
    ['apl', 'x', '--max-rows', '0'],
    ['ae', 'x', '--timeout-ms', '1.5'],
    ['sentry', 'issues', '--limit', '0'],
    ['sentry', 'issues', '--limit', '101'],
    ['sentry', 'issues', '--limit', '1.5'],
    ['r2', 'ls', 'bucket', '--limit', 'abc'],
  ]) {
    assert.throws(() => parseCliArgs(argv), /must be an integer/, argv.join(' '));
  }
});

test('parseCliArgs rejects unsupported flags and distinguishes an explicit empty --param', () => {
  assert.throws(() => parseCliArgs(['apl', 'x', '--param', '1']), /Unknown option: --param/);
  assert.throws(() => parseCliArgs(['apl', 'x', '--param', '']), /Unknown option: --param/);
  assert.throws(() => parseCliArgs(['ae', 'x', '--param', '1']), /Unknown option: --param/);
  assert.throws(() => parseCliArgs(['sql', 'x', '--bogus']), /Unknown option: --bogus/);
  assert.throws(
    () => parseCliArgs(['sql', 'SELECT 1', '--constructor=x']),
    /Unknown option: --constructor/
  );
  assert.throws(
    () => parseCliArgs(['sql', 'SELECT 1', '--toString', 'x']),
    /Unknown option: --toString/
  );
  assert.deepEqual(parseCliArgs(['sql', '--trace=recent\nSELECT 1']).opts.positional, [
    '--trace=recent\nSELECT 1',
  ]);
  assert.deepEqual(parseCliArgs(['sql', 'SELECT $1', '--param=line1\nline2']).opts.params, [
    'line1\nline2',
  ]);
  assert.deepEqual(parseCliArgs(['sql', 'SELECT $1::int AS n', '--param', '']).opts.params, ['']);
  assert.equal(parseCliArgs(['explain', 'SELECT 1', '--json']).opts.format, 'json');
  assert.equal(parseCliArgs(['r2', 'ls', 'bucket', '--json']).opts.format, 'json');
});

test('saveToken infers the service from the token prefix and rejects unrecognized tokens', () => {
  const dir = mkdtempSync(join(tmpdir(), 'kilo-read-infer-'));
  const prevXdg = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = dir;
  try {
    const axiomTok = tokenFor('axiom');
    assert.deepEqual(saveToken(axiomTok), {
      file: join(dir, 'kilo-read', 'token-axiom'),
      service: 'axiom',
    });
    assert.equal(resolveToken({ service: 'axiom', env: {} }), axiomTok);
    assert.throws(() => saveToken('not-a-token'), /kilo_irp_<service>/);
    assert.throws(() => saveToken(tokenFor('db'), { service: 'axiom' }), /holds a "db" token/);
  } finally {
    if (prevXdg === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = prevXdg;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('warnTokenEnvShadow names only the overriding variable, never its value', () => {
  const writes = [];
  const stderr = { write: chunk => writes.push(String(chunk)) };
  const shadow = tokenFor('axiom', 'Z');
  warnTokenEnvShadow('axiom', 'prod', { KILO_READ_AXIOM_TOKEN: shadow }, stderr);
  assert.equal(
    writes.join(''),
    'Note: KILO_READ_AXIOM_TOKEN is set and currently overrides the saved token file until unset.\n'
  );
  assert.ok(!writes.join('').includes(shadow));
  warnTokenEnvShadow('axiom', 'prod', {}, stderr);
  assert.equal(writes.length, 1);
  warnTokenEnvShadow('db', 'prod', { KILO_READ_TOKEN: tokenFor('db', 'Z') }, stderr);
  assert.match(writes[1], /^Note: KILO_READ_TOKEN is set/);
  assert.ok(!writes[1].includes(tokenFor('db', 'Z')));
});

test('writeTabularResult writes json, csv, and table with TTY sanitize and a validated truncated notice', () => {
  const body = {
    columns: [{ name: 'v' }],
    rows: [['\u001b[31mred\u001b[0m']],
    truncated: true,
    rowCount: 1,
    durationMs: 2,
  };
  const stderrWrites = [];
  const origErr = process.stderr.write.bind(process.stderr);
  process.stderr.write = chunk => {
    stderrWrites.push(String(chunk));
    return true;
  };
  try {
    const json = [];
    writeTabularResult(body, { format: 'json' }, { write: chunk => json.push(String(chunk)) });
    assert.deepEqual(JSON.parse(json.join('')), body);
    const csv = [];
    writeTabularResult(
      body,
      { format: 'csv' },
      {
        isTTY: true,
        write: chunk => csv.push(String(chunk)),
      }
    );
    assert.ok(!csv.join('').includes('\u001b'));
    assert.ok(csv.join('').includes('red'));
    const table = [];
    writeTabularResult(body, { format: 'table' }, { write: chunk => table.push(String(chunk)) });
    assert.match(table.join(''), /red/);
    assert.equal(stderrWrites.join(''), '(truncated at 1 rows; 2ms)\n'.repeat(3));
    writeTabularResult(
      { ...body, rowCount: '\u001b[2J' },
      { format: 'table' },
      { write: () => true }
    );
    assert.equal(stderrWrites.join(''), '(truncated at 1 rows; 2ms)\n'.repeat(3));
  } finally {
    process.stderr.write = origErr;
  }
});

test('login auto-detects the service and warns about a shadowing env var without printing its value', () => {
  const dir = mkdtempSync(join(tmpdir(), 'kilo-read-login-'));
  const script = fileURLToPath(new URL('./kilo-read.mjs', import.meta.url));
  try {
    const env = { ...process.env, XDG_CONFIG_HOME: dir };
    for (const key of Object.keys(env)) {
      if (key.startsWith('KILO_READ')) delete env[key];
    }
    const axiomTok = tokenFor('axiom');
    const shadowTok = tokenFor('axiom', 'Z');
    const saved = spawnSync(process.execPath, [script, 'login'], {
      encoding: 'utf8',
      env: { ...env, KILO_READ_AXIOM_TOKEN: shadowTok },
      input: `${axiomTok}\n`,
    });
    assert.equal(saved.status, 0, saved.stderr);
    assert.match(saved.stderr, /Saved axiom token/);
    assert.match(saved.stderr, /Note: KILO_READ_AXIOM_TOKEN is set/);
    assert.ok(!saved.stderr.includes(shadowTok));
    assert.ok(!saved.stderr.includes(axiomTok));
    assert.equal(readFileSync(join(dir, 'kilo-read', 'token-axiom'), 'utf8').trim(), axiomTok);
    const mismatched = spawnSync(process.execPath, [script, 'login', '--service', 'db'], {
      encoding: 'utf8',
      env,
      input: `${axiomTok}\n`,
    });
    assert.equal(mismatched.status, 1);
    assert.match(mismatched.stderr, /holds a "axiom" token, but this command needs a "db" token/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('main missing-token error suggests node scripts/kilo-read.mjs login', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'kilo-read-missing-'));
  const previous = {
    XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
    KILO_READ_DB_TOKEN: process.env.KILO_READ_DB_TOKEN,
    KILO_READ_TOKEN: process.env.KILO_READ_TOKEN,
  };
  process.env.XDG_CONFIG_HOME = dir;
  delete process.env.KILO_READ_DB_TOKEN;
  delete process.env.KILO_READ_TOKEN;
  try {
    await assert.rejects(
      main(
        ['sql', 'SELECT 1', '--origin', 'https://internal-read-proxy.kiloapps.io'],
        () => assert.fail('unexpected fetch'),
        { write: () => true }
      ),
      /node scripts\/kilo-read\.mjs login --service db/
    );
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(dir, { recursive: true, force: true });
  }
});

test('readQueryText accepts a query file at the 64 KiB limit and rejects a larger one', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'kilo-read-bound-'));
  try {
    const atLimit = join(dir, 'at-limit.sql');
    writeFileSync(atLimit, `SELECT ${'x'.repeat(64 * 1024 - 'SELECT '.length)}`);
    assert.equal(
      (await readQueryText({ positional: [], file: atLimit }, 'usage')).length,
      64 * 1024
    );
    // Leading and trailing whitespace beyond 64 KiB must not reject a small trimmed query.
    const padded = join(dir, 'padded.sql');
    writeFileSync(padded, `${'\n'.repeat(70 * 1024)}SELECT 1${'\n'.repeat(70 * 1024)}`);
    assert.equal(await readQueryText({ positional: [], file: padded }, 'usage'), 'SELECT 1');
    // Internal whitespace exceeding 64 KiB between non-whitespace tokens must still be rejected.
    const internalOver = join(dir, 'internal-over.sql');
    writeFileSync(internalOver, `SELECT${' '.repeat(70 * 1024)}1`);
    await assert.rejects(
      readQueryText({ positional: [], file: internalOver }, 'usage'),
      /Input file exceeds the 65536-byte limit/
    );
    const overLimit = join(dir, 'over-limit.sql');
    writeFileSync(overLimit, 'x'.repeat(64 * 1024 + 1));
    await assert.rejects(
      readQueryText({ positional: [], file: overLimit }, 'usage'),
      /Input file exceeds the 65536-byte limit/
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('main rejects piped stdin over the 64 KiB limit before any request', () => {
  const script = fileURLToPath(new URL('./kilo-read.mjs', import.meta.url));
  const result = spawnSync(process.execPath, [script, 'sql'], {
    encoding: 'utf8',
    env: { ...process.env, KILO_READ_TOKEN: tokenFor('db') },
    input: 'x'.repeat(64 * 1024 + 1),
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Input exceeds the 65536-byte limit/);
});
