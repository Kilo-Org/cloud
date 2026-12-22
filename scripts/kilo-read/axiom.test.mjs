import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { main, saveToken } from '../kilo-read.mjs';

const ORIGIN = 'https://internal-read-proxy.kiloapps.io';
const APL = "['vercel'] | project message";
const TOKEN = `kilo_irp_axiom_${'A'.repeat(43)}`;
const RESULT = {
  status: 'ok',
  columns: [{ name: 'message', type: 'string' }],
  rows: [['hello, "there"']],
  rowCount: 1,
  truncated: false,
  isPartial: false,
  isEstimate: false,
  durationMs: 1,
};

function isolateTokens(t, token) {
  const dir = mkdtempSync(join(tmpdir(), 'kilo-read-axiom-'));
  const overrides = {
    XDG_CONFIG_HOME: dir,
    KILO_READ_ORIGIN: ORIGIN,
    KILO_READ_AXIOM_TOKEN: token,
    KILO_READ_TOKEN: `kilo_irp_db_${'B'.repeat(43)}`,
  };
  const previous = Object.keys(overrides).map(key => [key, process.env[key]]);
  t.after(() => {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(dir, { recursive: true, force: true });
  });
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}

test('apl uses the Axiom env token, defaults to a one-hour window, and emits JSON', async t => {
  isolateTokens(t, TOKEN);
  let output = '';
  let called = false;
  const before = Date.now();
  await main(
    ['apl', APL, '--max-rows', '25', '--timeout-ms', '4000', '--json'],
    async (url, init) => {
      called = true;
      assert.equal(url, `${ORIGIN}/v1/axiom/apl`);
      assert.equal(init.headers.authorization, `Bearer ${TOKEN}`);
      const { startTime, endTime, ...payload } = JSON.parse(init.body);
      assert.deepEqual(payload, { apl: APL, maxRows: 25, timeoutMs: 4000 });
      assert.equal(Date.parse(endTime) - Date.parse(startTime), 60 * 60 * 1000);
      assert.ok(Date.parse(endTime) >= before && Date.parse(endTime) <= Date.now());
      return Response.json(RESULT);
    },
    {
      write: text => {
        output += text;
      },
    }
  );
  assert.ok(called);
  assert.deepEqual(JSON.parse(output), RESULT);
});

test('apl uses the saved Axiom token and formats CSV for an explicit UTC window', async t => {
  isolateTokens(t, undefined);
  saveToken(TOKEN, { service: 'axiom', origin: ORIGIN });
  const startTime = '2025-01-02T03:04:05.123456Z';
  const endTime = '2025-01-03T03:04:05.000Z';
  let output = '';
  await main(
    ['apl', APL, '--start', startTime, '--end', endTime, '--csv'],
    async (_url, init) => {
      assert.equal(init.headers.authorization, `Bearer ${TOKEN}`);
      assert.deepEqual(JSON.parse(init.body), { apl: APL, startTime, endTime });
      return Response.json(RESULT);
    },
    {
      write: text => {
        output += text;
      },
    }
  );
  assert.equal(output, '"message"\n"hello, ""there"""\n');
});

test('apl accepts the seven-day preset and renders a table', async t => {
  isolateTokens(t, TOKEN);
  let output = '';
  await main(
    ['apl', APL, '--since', '7d', '--table'],
    async (_url, init) => {
      const { startTime, endTime } = JSON.parse(init.body);
      assert.equal(Date.parse(endTime) - Date.parse(startTime), 7 * 24 * 60 * 60 * 1000);
      return Response.json(RESULT);
    },
    {
      write: text => {
        output += text;
      },
    }
  );
  assert.match(output, /message.*\n-+\nhello, "there"\n/);
});

test('apl reports estimates on stderr without changing CSV output', async t => {
  isolateTokens(t, TOKEN);
  const stderr = t.mock.method(process.stderr, 'write', () => true);
  let output = '';
  await main(['apl', APL, '--csv'], async () => Response.json({ ...RESULT, isEstimate: true }), {
    write: text => {
      output += text;
    },
  });
  assert.equal(output, '"message"\n"hello, ""there"""\n');
  assert.deepEqual(
    stderr.mock.calls.map(call => call.arguments[0]),
    ['(Axiom returned estimated results)\n']
  );
});

test('apl does not interpolate non-numeric response diagnostics into stderr', async t => {
  isolateTokens(t, TOKEN);
  const stderr = t.mock.method(process.stderr, 'write', () => true);
  const output = { write: () => undefined };
  await main(
    ['apl', APL],
    async () =>
      Response.json({
        ...RESULT,
        truncated: true,
        rowCount: '\x1b[2J',
        durationMs: '\x1b[H',
        isPartial: 'false',
      }),
    output
  );
  assert.deepEqual(
    stderr.mock.calls.map(call => call.arguments[0]),
    ['(Axiom returned truncated results)\n']
  );
});

test('apl refuses ambiguous ranges, invalid limits, and another service before sending a request', async t => {
  isolateTokens(t, TOKEN);
  for (const [opts, expected] of [
    [['--start', '2025-01-01T00:00:00Z'], /both --start and --end/],
    [['--since', '24h', '--end', '2025-01-01T00:00:00Z'], /either --since or both/],
    [['--since', '2h'], /must be 1h, 24h, or 7d/],
    [['--since'], /requires a value/],
    [
      ['--start', '2026-02-31T00:00:00Z', '--end', '2026-03-05T00:00:00Z'],
      /must be increasing UTC ISO timestamps/,
    ],
    [
      ['--start', '2026-02-28T00:00:00Z', '--end', '2026-02-31T00:00:00Z'],
      /must be increasing UTC ISO timestamps/,
    ],
    [['--max-rows', '0'], /must be an integer from 1 to 1000/],
    [['--max-rows', 'abc'], /must be an integer from 1 to 1000/],
    [['--timeout-ms', '30001'], /must be an integer from 1000 to 30000/],
    [['--param', '1'], /Unknown option: --param/],
    [['--param', ''], /Unknown option: --param/],
    [['--max-rows', '1', '--max-rows', '2'], /Duplicate option: --max-rows/],
    [['--service', 'db'], /queries the "axiom" service/],
  ]) {
    await assert.rejects(
      main(['apl', APL, ...opts], () => assert.fail('unexpected fetch')),
      expected
    );
  }
});
