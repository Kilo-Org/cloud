// Runs .github/actions/sts-github-app-token/sts-github-app-token.sh with stand-in `curl` and
// `sleep` commands. Checks request encoding, token masking, output shape, retries, refusals,
// input validation, and that neither the OIDC token nor the installation token appears in argv.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

const actionPath = new URL('../.github/actions/sts-github-app-token/', import.meta.url).pathname;
const OIDC_TOKEN = ['stand-in-header', 'stand-in-payload', 'stand-in-signature'].join('.');
const APP_TOKEN = 'ghs_standInInstallationToken0123456789';
const EXPIRES_AT = '2026-12-04T13:00:00Z';

const STUB_CURL = `#!/usr/bin/env bash
dir="$STUB_DIR"
output="" headers="" bodyfile=""
printf '%s\\n' "$*" >>"$dir/argv.log"
while (($#)); do
  case $1 in
    --output) output=$2; shift ;;
    --dump-header) headers=$2; shift ;;
    --data-binary) bodyfile=\${2#@}; shift ;;
  esac
  shift
done
config=$(cat)
printf '%s\\n' "$config" >>"$dir/configs.log"
if [[ $config == *'/v1/ci/github-app-token"'* ]]; then
  n=$(($(cat "$dir/sts.count" 2>/dev/null || echo 0) + 1))
  echo "$n" >"$dir/sts.count"
  if [[ -n $bodyfile && -f $bodyfile ]]; then
    cp "$bodyfile" "$dir/request.$n.json"
  fi
  prefix="$dir/sts.$n"
  [[ -f $prefix.status ]] || prefix="$dir/sts"
else
  n=$(($(cat "$dir/oidc.count" 2>/dev/null || echo 0) + 1))
  echo "$n" >"$dir/oidc.count"
  prefix="$dir/oidc.$n"
  [[ -f $prefix.status ]] || prefix="$dir/oidc.1"
fi
if [[ -f $prefix.exit ]]; then exit "$(cat "$prefix.exit")"; fi
[[ -z $output ]] || cp "$prefix.body" "$output"
if [[ -n $headers ]]; then cp "$prefix.headers" "$headers" 2>/dev/null || : >"$headers"; fi
printf '%s' "$(cat "$prefix.status")"
`;

const STUB_SLEEP = `#!/usr/bin/env bash
printf '%s\\n' "$1" >>"$STUB_DIR/sleeps.log"
`;

function okAnswer(overrides = {}) {
  return {
    status: 'ok',
    token: APP_TOKEN,
    expiresAt: EXPIRES_AT,
    ...overrides,
  };
}

function run({
  sts = [{ status: 200, body: okAnswer() }],
  oidc = [{ status: 200, body: { value: OIDC_TOKEN } }],
  inputs = {},
  env = {},
} = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'sts-app-token-test-'));
  try {
    const stubs = join(dir, 'bin');
    spawnSync('mkdir', ['-p', stubs]);
    writeFileSync(join(stubs, 'curl'), STUB_CURL);
    writeFileSync(join(stubs, 'sleep'), STUB_SLEEP);
    chmodSync(join(stubs, 'curl'), 0o755);
    chmodSync(join(stubs, 'sleep'), 0o755);
    oidc.forEach((answer, index) => {
      const prefix = join(dir, `oidc.${index + 1}`);
      writeFileSync(`${prefix}.status`, String(answer.status ?? '000'));
      writeFileSync(
        `${prefix}.body`,
        typeof answer.body === 'string' ? answer.body : JSON.stringify(answer.body ?? {})
      );
      if (answer.exit !== undefined) writeFileSync(`${prefix}.exit`, String(answer.exit));
    });
    sts.forEach((answer, index) => {
      const prefix = join(dir, `sts.${index + 1}`);
      writeFileSync(`${prefix}.status`, String(answer.status ?? '000'));
      writeFileSync(
        `${prefix}.body`,
        typeof answer.body === 'string' ? answer.body : JSON.stringify(answer.body ?? {})
      );
      if (answer.headers !== undefined) writeFileSync(`${prefix}.headers`, answer.headers);
      if (answer.exit !== undefined) writeFileSync(`${prefix}.exit`, String(answer.exit));
    });
    const output = join(dir, 'github-output');
    writeFileSync(output, '');
    const result = spawnSync('bash', [join(actionPath, 'sts-github-app-token.sh')], {
      encoding: 'utf8',
      env: {
        PATH: `${stubs}:${process.env.PATH}`,
        STUB_DIR: dir,
        RUNNER_TEMP: dir,
        GITHUB_OUTPUT: output,
        GITHUB_ACTION_PATH: actionPath,
        ACTIONS_ID_TOKEN_REQUEST_URL: 'https://token.actions.example.test/token?api-version=2.0',
        ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'request-token-value',
        INPUT_REPOSITORIES: 'Kilo-Org/cloud',
        INPUT_PERMISSIONS: 'contents: read\npull_requests: write\n',
        INPUT_STS_URL: 'https://sts.kilo-sts.dev',
        ...inputs,
        ...env,
      },
    });
    const read = name => (existsSync(join(dir, name)) ? readFileSync(join(dir, name), 'utf8') : '');
    return {
      status: result.status,
      stdout: result.stdout,
      stderr: result.stderr,
      output: read('github-output'),
      argv: read('argv.log'),
      configs: read('configs.log'),
      request1: read('request.1.json'),
      sleeps: read('sleeps.log').split('\n').filter(Boolean),
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('mints a scoped token, masks both tokens, encodes the JSON body and hides secrets from argv', () => {
  const result = run({
    inputs: {
      INPUT_REPOSITORIES: 'Kilo-Org/cloud, Kilo-Org/kilocode\n',
      INPUT_PERMISSIONS: 'contents: write\n  pull_requests: write  \n\nworkflows: read',
    },
  });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.deepEqual(JSON.parse(result.request1), {
    repositories: ['Kilo-Org/cloud', 'Kilo-Org/kilocode'],
    permissions: { contents: 'write', pull_requests: 'write', workflows: 'read' },
  });
  assert.match(result.stdout, new RegExp(`::add-mask::${OIDC_TOKEN.replaceAll('.', '\\.')}`));
  assert.match(result.stdout, new RegExp(`::add-mask::${APP_TOKEN}`));
  assert.match(
    result.output,
    new RegExp(`token<<ghadelimiter_[0-9a-f]{32}\\n${APP_TOKEN}\\nghadelimiter_[0-9a-f]{32}\\n`)
  );
  assert.match(
    result.output,
    new RegExp(
      `expires-at<<ghadelimiter_[0-9a-f]{32}\\n${EXPIRES_AT}\\nghadelimiter_[0-9a-f]{32}\\n`
    )
  );
  assert.equal(result.argv.includes(OIDC_TOKEN), false, 'OIDC token must never appear in argv');
  assert.equal(result.argv.includes(APP_TOKEN), false, 'App token must never appear in argv');
  assert.equal(
    result.argv.includes('request-token-value'),
    false,
    'OIDC request bearer must never appear in argv'
  );
});

test('retries STS 503 with capped retryAfterSeconds and Retry-After header', () => {
  const result = run({
    sts: [
      { status: 503, body: { status: 'unavailable', retryAfterSeconds: 90 } },
      { status: 503, body: { status: 'unavailable' }, headers: 'Retry-After: 7\r\n' },
      { status: 200, body: okAnswer() },
    ],
  });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.deepEqual(result.sleeps, ['60', '7']);
  assert.match(result.output, new RegExp(APP_TOKEN));
});

test('retries a pre-operation 408 and succeeds on the next attempt', () => {
  const result = run({
    sts: [
      { status: 408, body: { error: 'request_timeout' } },
      { status: 200, body: okAnswer() },
    ],
  });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.deepEqual(result.sleeps, ['5']);
  assert.match(result.output, new RegExp(`token<<ghadelimiter_[0-9a-f]{32}\\n${APP_TOKEN}\\n`));
});

test('fails after three pre-operation 408s without writing outputs or masking a token', () => {
  const result = run({
    sts: [408, 408, 408].map(status => ({ status, body: { error: 'request_timeout' } })),
  });
  assert.equal(result.status, 1);
  assert.deepEqual(result.sleeps, ['5', '5']);
  assert.match(result.stdout, /request_timeout/);
  assert.match(result.stdout, /after 3 attempts/);
  assert.equal(result.output, '');
  assert.ok(!result.stdout.includes(APP_TOKEN), 'no installation token reached the log');
});

test('fails immediately on 403/429 refusals without printing arbitrary response text', () => {
  for (const [status, body, expected] of [
    [
      403,
      { status: 'denied', reason: 'request_exceeds_grant', leaked: 'secret-text' },
      'HTTP 403 (denied request_exceeds_grant)',
    ],
    [
      429,
      { status: 'limited', reason: 'run_limit', retryAfterSeconds: 300 },
      'HTTP 429 (limited run_limit)',
    ],
  ]) {
    const result = run({ sts: [{ status, body }] });
    assert.equal(result.status, 1);
    assert.deepEqual(result.sleeps, []);
    assert.equal(result.output, '');
    assert.match(result.stdout, /::error title=sts-github-app-token::/);
    assert.ok(result.stdout.includes(expected), result.stdout);
    assert.equal(result.stdout.includes('secret-text'), false);
  }
});

test('refuses unexpected response shapes and still masks any token field before failing', () => {
  const result = run({
    sts: [
      { status: 200, body: { status: 'ok', token: APP_TOKEN, expiresAt: EXPIRES_AT, extra: 1 } },
    ],
  });
  assert.equal(result.status, 1);
  assert.equal(result.output, '');
  assert.match(result.stdout, new RegExp(`::add-mask::${APP_TOKEN}`));
  assert.match(result.stdout, /expected shape/);
});

test('refuses untrusted STS origins and invalid repositories or permissions inputs', () => {
  for (const [label, inputs] of [
    ['untrusted sts-url', { INPUT_STS_URL: 'https://evil.example' }],
    ['bare repository name', { INPUT_REPOSITORIES: 'cloud' }],
    ['duplicate repository', { INPUT_REPOSITORIES: 'Kilo-Org/cloud, kilo-org/cloud' }],
    ['empty repositories', { INPUT_REPOSITORIES: '  \n ' }],
    ['metadata write', { INPUT_PERMISSIONS: 'metadata: write' }],
    ['invalid permission level', { INPUT_PERMISSIONS: 'contents: admin' }],
    ['duplicate permission', { INPUT_PERMISSIONS: 'contents: read\ncontents: write' }],
    ['empty permissions', { INPUT_PERMISSIONS: '' }],
  ]) {
    const result = run({ inputs });
    assert.equal(result.status, 1, label);
    assert.equal(result.output, '', label);
    assert.equal(result.argv, '', `${label} must fail before calling curl`);
  }
});
