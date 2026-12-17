// Runs .github/actions/vercel-oidc-token/vercel-oidc-token.sh with a stand-in `curl` command. The
// stand-in answers the GitHub OIDC request and the Vercel exchange from files, records its argv,
// the header file and the content of any `name@file` request field, so a test can prove neither
// token reaches argv. `raw` writes bytes verbatim, which lets a test answer with a body no JSON
// parser accepts.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

const actionPath = new URL('../.github/actions/vercel-oidc-token/', import.meta.url).pathname;
// A JWT-shaped stand-in: three base64url segments.
const OIDC_TOKEN = ['stand-in-header', 'stand-in-payload', 'stand-in-signature'].join('.');
const ACCESS_TOKEN = 'vca_vercel-access-token-0123456789';
const POLICY_ID = 'pol_3fbd6516-2427-4c5e-ba46-e43664562c71';
// A value that must never be printed, whatever the response shape.
const MARKER = 'response-body-marker-0123456789';

const STUB_CURL = `#!/usr/bin/env bash
dir="$STUB_DIR"
output=""
printf '%s\\n' "$*" >>"$dir/argv.log"
args=("$@")
for ((i = 0; i < \${#args[@]}; i++)); do
  case \${args[i]} in
    --output) output=\${args[i + 1]} ;;
    -H)
      header=\${args[i + 1]}
      case $header in
        @*) cat "\${header#@}" >"$dir/headers.log" ;;
      esac
      ;;
    --data-urlencode)
      value=\${args[i + 1]}
      case $value in
        subject_token@*) cat "\${value#subject_token@}" >"$dir/subject.log" ;;
      esac
      ;;
  esac
done
case "$*" in
  *api.vercel.com/login/oauth/token*) prefix="$dir/exchange" ;;
  *) prefix="$dir/oidc" ;;
esac
count_file="$prefix.count"
n=1
if [[ -f $count_file ]]; then n=$(( $(cat "$count_file") + 1 )); fi
printf '%s' "$n" >"$count_file"
if [[ -f "$prefix.$n.exit" ]]; then exit "$(cat "$prefix.$n.exit")"; fi
if [[ -f "$prefix.$n.status" ]]; then
  [[ -z $output ]] || cp "$prefix.$n.body" "$output"
  printf '%s' "$(cat "$prefix.$n.status")"
  exit 0
fi
if [[ -f $prefix.exit ]]; then exit "$(cat "$prefix.exit")"; fi
[[ -z $output ]] || cp "$prefix.body" "$output"
printf '%s' "$(cat "$prefix.status")"
`;

function run({ oidc, exchange, inputs = {}, trace = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'vercel-oidc-token-test-'));
  try {
    const stubs = join(dir, 'bin');
    spawnSync('mkdir', ['-p', stubs]);
    writeFileSync(join(stubs, 'curl'), STUB_CURL);
    chmodSync(join(stubs, 'curl'), 0o755);
    const writeStep = (base, value = {}) => {
      writeFileSync(`${base}.status`, String(value.status ?? 200));
      writeFileSync(`${base}.body`, value.raw ?? JSON.stringify(value.body ?? {}));
      if (value.exit !== undefined) writeFileSync(`${base}.exit`, String(value.exit));
    };
    const answer = (prefix, value = {}) => {
      if (Array.isArray(value)) {
        value.forEach((step, idx) => writeStep(`${prefix}.${idx + 1}`, step));
        writeStep(prefix, value[value.length - 1] ?? {});
      } else {
        writeStep(prefix, value);
      }
    };
    answer(
      join(dir, 'oidc'),
      Array.isArray(oidc) ? oidc : { body: { value: OIDC_TOKEN }, ...oidc }
    );
    answer(
      join(dir, 'exchange'),
      Array.isArray(exchange)
        ? exchange
        : {
            body: { access_token: ACCESS_TOKEN, token_type: 'Bearer' },
            ...exchange,
          }
    );
    const output = join(dir, 'github-output');
    writeFileSync(output, '');
    const condition = join(dir, 'github-env');
    writeFileSync(condition, '');
    const script = join(actionPath, 'vercel-oidc-token.sh');
    const result = spawnSync('bash', trace ? ['-x', script] : [script], {
      encoding: 'utf8',
      env: {
        PATH: `${stubs}:${process.env.PATH}`,
        STUB_DIR: dir,
        RUNNER_TEMP: dir,
        GITHUB_OUTPUT: output,
        GITHUB_ENV: condition,
        ACTIONS_ID_TOKEN_REQUEST_URL: 'https://token.actions.example.test/token?api-version=2.0',
        ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'request-token-value',
        INPUT_POLICY_ID: POLICY_ID,
        INPUT_TEAM_ID: 'team_ItxRShuUkJaEd9GmXMEEgunb',
        INPUT_AUDIENCE: 'https://github.com/Kilo-Org',
        VERCEL_OIDC_TOKEN_TEST: '1',
        VERCEL_OIDC_TOKEN_TEST_RETRY_DELAY: '0',
        ...inputs,
      },
    });
    const read = name => (existsSync(join(dir, name)) ? readFileSync(join(dir, name), 'utf8') : '');
    return {
      status: result.status,
      stdout: result.stdout,
      stderr: result.stderr,
      output: read('github-output'),
      githubEnv: read('github-env'),
      argv: read('argv.log'),
      subject: read('subject.log'),
      headers: read('headers.log'),
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function assertNoLeak(result, secrets = [OIDC_TOKEN, ACCESS_TOKEN, MARKER]) {
  for (const stream of [result.stdout, result.stderr]) {
    for (const secret of secrets) {
      assert.equal(stream.includes(secret), false, `a response secret reached the log`);
    }
  }
}

test('masks the exchanged token and sets it as the only output', () => {
  const result = run();
  assert.equal(result.status, 0, result.stdout);
  // The only thing on stdout is the mask command: no other line carries the token.
  assert.equal(result.stdout, `::add-mask::${ACCESS_TOKEN}\n`);
  assert.match(
    result.output,
    new RegExp(`^token<<(ghadelimiter_[0-9a-f]{32})\\n${ACCESS_TOKEN}\\n\\1\\n$`)
  );
  assert.equal(result.githubEnv, '', 'nothing is written to GITHUB_ENV');
});

test('masks before it writes the output', () => {
  // The trace names the commands in execution order: the mask command runs, then the output
  // write. A write that came first would publish a value no mask covers yet.
  const result = run({ trace: true });
  assert.equal(result.status, 0, result.stderr);
  const mask = result.stderr.indexOf('::add-mask::');
  const write = result.stderr.indexOf('token<<');
  assert.ok(mask >= 0, 'the trace shows the mask command');
  assert.ok(write >= 0, 'the trace shows the output write');
  assert.ok(mask < write, 'the mask command runs before the output write');
});

test('requests the policy audience and performs the RFC 8693 exchange', () => {
  const result = run();
  assert.equal(result.status, 0, result.stdout);
  // The request token rides in a header file, never in argv.
  assert.equal(result.headers, 'Authorization: Bearer request-token-value\n');
  assert.doesNotMatch(result.argv, /request-token-value/);
  // curl encodes the whole audience; a hand-encoded value would not match a custom audience.
  assert.match(result.argv, /-G\b/);
  assert.match(result.argv, /--data-urlencode audience=https:\/\/github\.com\/Kilo-Org\b/);
  assert.doesNotMatch(result.argv, /audience=https%3A/);
  for (const field of [
    'grant_type=urn:ietf:params:oauth:grant-type:token-exchange',
    'client_id=cl_HYyOPBNtFMfHhaUn9L4QPfTZz6TP47bp',
    'subject_token_type=urn:ietf:params:oauth:token-type:id_token',
    'requested_token_type=urn:ietf:params:oauth:token-type:access_token',
    'team_id_or_slug=team_ItxRShuUkJaEd9GmXMEEgunb',
    `policy_id=${POLICY_ID}`,
  ]) {
    assert.ok(result.argv.includes(field), `the exchange sends ${field}`);
  }
  assert.match(result.argv, /--url https:\/\/api\.vercel\.com\/login\/oauth\/token/);
  // The exchange is a form POST to the token endpoint with no Authorization header.
  const exchangeLine = result.argv
    .split('\n')
    .find(line => line.includes('https://api.vercel.com/login/oauth/token'));
  assert.ok(exchangeLine, 'the exchange reaches the documented token endpoint');
  assert.doesNotMatch(exchangeLine, /Authorization|--get|--head|-G\b/);
  // The subject token reaches curl as a file, never as an argv element.
  assert.match(result.argv, /--data-urlencode subject_token@\S+/);
  assert.doesNotMatch(result.argv, new RegExp(OIDC_TOKEN.replace(/\./g, '\\.')));
  assert.equal(result.subject, OIDC_TOKEN, 'the full subject token is the request field');
});

test('accepts a lowercase bearer token type', () => {
  const result = run({
    exchange: { body: { access_token: ACCESS_TOKEN, token_type: 'bearer' } },
  });
  assert.equal(result.status, 0, result.stdout);
  assert.equal(result.stdout, `::add-mask::${ACCESS_TOKEN}\n`);
});

test('requires a Bearer token_type', () => {
  for (const body of [
    { access_token: ACCESS_TOKEN },
    { access_token: ACCESS_TOKEN, token_type: 'mac' },
    { access_token: ACCESS_TOKEN, token_type: 42 },
  ]) {
    const result = run({ exchange: { body } });
    assert.notEqual(result.status, 0);
    assert.equal(result.output, '');
    assert.match(result.stdout, /returned no Bearer token_type/);
    assertNoLeak(result);
  }
});

test('rejects a token that masking cannot preserve', () => {
  for (const token of ['vca_good%0Abad', 'vca_good\nbad', 'vca good']) {
    const result = run({ exchange: { body: { access_token: token, token_type: 'Bearer' } } });
    assert.notEqual(result.status, 0);
    assert.equal(result.output, '');
    assert.match(result.stdout, /returned no usable access token/);
    assertNoLeak(result, [OIDC_TOKEN, MARKER]);
  }
});

test('rejects a terminal newline in the access token', () => {
  // `$` matches before a trailing newline; only an absolute end rejects it, so
  // the masked value and the written value cannot disagree.
  const result = run({
    exchange: { body: { access_token: `${ACCESS_TOKEN}\n`, token_type: 'Bearer' } },
  });
  assert.notEqual(result.status, 0);
  assert.equal(result.output, '');
  assert.match(result.stdout, /returned no usable access token/);
  assertNoLeak(result);
});

test('rejects a terminal newline in the GitHub OIDC token', () => {
  const result = run({ oidc: { body: { value: `${OIDC_TOKEN}\n` } } });
  assert.notEqual(result.status, 0);
  assert.equal(result.output, '');
  assert.match(result.stdout, /GitHub OIDC response holds no token/);
  assertNoLeak(result);
});

test('refuses a response that is not exactly one JSON object', () => {
  for (const raw of [
    `{"access_token":"${MARKER}"`,
    `{"access_token":"${MARKER}","token_type":"Bearer"}{"access_token":"${MARKER}"}`,
    `[]`,
    '',
  ]) {
    const result = run({ exchange: { raw } });
    assert.notEqual(result.status, 0);
    assert.equal(result.output, '');
    assert.match(result.stdout, /did not return one JSON object/);
    assertNoLeak(result);
  }
});

test('refuses a malformed GitHub OIDC body without printing it', () => {
  for (const raw of [`<html>${MARKER}</html>`, `{"value":`, `{"value":[]}`]) {
    const result = run({ oidc: { raw } });
    assert.notEqual(result.status, 0);
    assert.equal(result.output, '');
    assert.match(result.stdout, /GitHub OIDC response holds no token/);
    assertNoLeak(result, [OIDC_TOKEN, MARKER]);
  }
});

test('refuses to exchange without the GitHub OIDC token source', () => {
  for (const inputs of [
    { ACTIONS_ID_TOKEN_REQUEST_TOKEN: '' },
    { ACTIONS_ID_TOKEN_REQUEST_URL: '' },
  ]) {
    const result = run({ inputs });
    assert.notEqual(result.status, 0);
    assert.equal(result.output, '');
    assert.match(result.stdout, /no GitHub OIDC token available/);
    assert.equal(result.argv, '', 'no request is made without an identity to exchange');
  }
});

test('refuses a malformed policy id before any request', () => {
  const result = run({ inputs: { INPUT_POLICY_ID: 'pol_x' } });
  assert.notEqual(result.status, 0);
  assert.match(result.stdout, /input policy-id is not a Vercel OIDC policy id/);
  assert.equal(result.argv, '');
});

test('reports the exchange status only, never the response or the subject token', () => {
  const result = run({
    exchange: { status: 401, body: { error: 'invalid_grant', echo: MARKER } },
  });
  assert.notEqual(result.status, 0);
  assert.equal(result.output, '');
  assert.match(result.stdout, /Vercel token exchange returned HTTP 401/);
  assert.doesNotMatch(result.stdout, /invalid_grant|echo/);
  assertNoLeak(result);
});

test('fails closed when the GitHub OIDC request cannot reach GitHub', () => {
  const result = run({ oidc: { exit: 7 } });
  assert.notEqual(result.status, 0);
  assert.match(result.stdout, /GitHub OIDC token request failed \(curl exit 7\)/);
  assert.equal(result.output, '');
  assert.equal(result.argv.trim().split('\n').length, 3);
  assertNoLeak(result);
});

test('retries transient HTTP 500 on Vercel token exchange and succeeds', () => {
  const result = run({
    exchange: [
      { status: 500, body: { error: 'internal', echo: MARKER } },
      { status: 200, body: { access_token: ACCESS_TOKEN, token_type: 'Bearer' } },
    ],
  });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal(result.stdout, `::add-mask::${ACCESS_TOKEN}\n`);
  assert.equal(result.argv.trim().split('\n').length, 3);
  assert.match(
    result.stderr,
    /Vercel token exchange returned HTTP 500 \(attempt 1 of 3\); retrying/
  );
  assertNoLeak(result, [OIDC_TOKEN, MARKER]);
});

test('fails fast on deterministic 401 from Vercel token exchange without retrying', () => {
  const result = run({
    exchange: { status: 401, body: { error: 'invalid_grant', echo: MARKER } },
  });
  assert.notEqual(result.status, 0);
  assert.equal(result.argv.trim().split('\n').length, 2);
  assertNoLeak(result);
});
