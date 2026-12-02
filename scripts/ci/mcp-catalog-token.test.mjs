import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const sender = fileURLToPath(new URL('./mcp-catalog-token.sh', import.meta.url));
const fixture = String.raw`
const assert = require('node:assert/strict');
const { appendFileSync, readFileSync } = require('node:fs');
const args = process.argv.slice(2);
const url = args.at(-1);
const fault = process.env.FAULT;
const header = readFileSync(0, 'utf8');
const mode = process.env.MCP_CATALOG_MINT_AUTH;
assert.equal(args[0], '-q');
assert.equal(args[args.indexOf('--proto') + 1], '=https');
assert.equal(args[args.indexOf('-H') + 1], '@-');
assert.ok(!args.includes('--location') && !args.includes('-L'));

const issuer = 'https://sts.kiloapps.io';
const grant = { audience: 'web', scope: 'web:mcp-catalog-token.mint' };
function record(stage, bearer) {
  appendFileSync(process.env.CALLS, stage + '\n');
  assert.ok(header === 'Authorization: Bearer ' + bearer + '\n');
  assert.ok(!args.some(arg => arg.includes(bearer)));
}
function answer(body, status = 200) {
  process.stdout.write(JSON.stringify(body) + '\n' + status);
}
if (url === 'https://oidc.example.test/issuer') {
  record('oidc', 'fixture-oidc-request');
  assert.ok(args.includes('-G'));
  assert.ok(args.includes('audience=' + issuer));
  if (fault === 'oidc-down') process.exit(22);
  process.stdout.write(JSON.stringify({
    value: fault === 'invalid-oidc-output' ? 'injected\nfixture.oidc.signature' : 'fixture.oidc.signature',
  }));
} else if (url === issuer + '/v1/token') {
  record('sts', 'fixture.oidc.signature');
  assert.deepEqual(JSON.parse(args[args.indexOf('--data') + 1]), { tokens: [grant] });
  if (fault === 'sts-down') answer({ token: 'never-log-response' }, 503);
  else if (fault === 'denied') answer({ status: 'ok', tokens: [{ status: 'denied', ...grant }] });
  else answer({ status: 'ok', tokens: [{
    status: 'issued', ...grant, token: 'fixture.sts.signature',
    ...(fault === 'wrong-scope' ? { scope: 'web:sts.canary' } : {}),
  }] });
} else if (url === 'https://app.kilo.ai/api/internal/mcp-catalog/token') {
  record('web', mode === 'legacy' ? 'fixture-legacy-key' : 'fixture.sts.signature');
  assert.equal(args[args.indexOf('--data') + 1], '{}');
  if (fault === 'web-denied') answer({ token: 'never-log-response' }, 401);
  else answer({
    token: fault === 'invalid-web-output' ? 'injected=1\nfixture.kilo.signature' : 'fixture.kilo.signature',
    organizationId: '00000000-0000-4000-8000-000000000001',
  });
} else {
  process.exit(1);
}
`;

for (const [mode, fault, calls] of [
  ['legacy', '', ['web']],
  ['service-token', '', ['oidc', 'sts', 'web']],
  ['service-token', 'oidc-down', ['oidc']],
  ['service-token', 'invalid-oidc-output', ['oidc']],
  ['service-token', 'sts-down', ['oidc', 'sts']],
  ['service-token', 'denied', ['oidc', 'sts']],
  ['service-token', 'wrong-scope', ['oidc', 'sts']],
  ['service-token', 'web-denied', ['oidc', 'sts', 'web']],
  ['service-token', 'invalid-web-output', ['oidc', 'sts', 'web']],
  ['Service-Token', 'invalid-selector', []],
]) {
  test(`catalog mint ${mode}: ${fault || 'success'}`, () => {
    const directory = mkdtempSync(join(tmpdir(), 'catalog-mint-'));
    try {
      const output = join(directory, 'output');
      const trace = join(directory, 'calls');
      writeFileSync(output, '');
      writeFileSync(trace, '');
      writeFileSync(join(directory, 'curl'), `#!${process.execPath}\n${fixture}`, { mode: 0o700 });
      const result = spawnSync('bash', [sender], {
        encoding: 'utf8',
        env: {
          PATH: `${directory}:${process.env.PATH}`,
          GITHUB_OUTPUT: output,
          CALLS: trace,
          FAULT: fault,
          MCP_CATALOG_MINT_AUTH: mode,
          MCP_CATALOG_TOKEN_SECRET: 'fixture-legacy-key',
          ACTIONS_ID_TOKEN_REQUEST_URL: 'https://oidc.example.test/issuer',
          ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'fixture-oidc-request',
        },
      });
      assert.equal(result.status, fault ? 1 : 0);
      assert.equal(readFileSync(trace, 'utf8'), calls.map(stage => `${stage}\n`).join(''));
      assert.ok(
        !/never-log-response|fixture-legacy-key|fixture-oidc-request|injected/.test(result.stderr)
      );
      assert.ok(result.stdout.split('\n').every(line => !line || line.startsWith('::add-mask::')));
      assert.equal(
        readFileSync(output, 'utf8'),
        fault
          ? ''
          : 'token=fixture.kilo.signature\norganization_id=00000000-0000-4000-8000-000000000001\n'
      );
      assert.equal(result.stdout.includes('::add-mask::fixture.kilo.signature'), !fault);
    } finally {
      rmSync(directory, { recursive: true });
    }
  });
}
