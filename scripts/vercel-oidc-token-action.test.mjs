// Runs .github/actions/vercel-oidc-token/vercel-oidc-token.sh with a stand-in `curl` command. The
// stand-in answers the GitHub OIDC request and the Vercel exchange from files, records its argv and
// its stdin config, and copies the content of any `name@file` request field to a separate log so a
// test can prove the subject token never reaches argv.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

const actionPath = new URL('../.github/actions/vercel-oidc-token/', import.meta.url).pathname;
// A JWT-shaped stand-in: three base64url segments.
const OIDC_TOKEN = ['stand-in-header', 'stand-in-payload', 'stand-in-signature'].join('.');
const ACCESS_TOKEN = 'vercel-access-token-0123456789';
const POLICY_ID = 'pol_3fbd6516-2427-4c5e-ba46-e43664562c71';

const STUB_CURL = `#!/usr/bin/env bash
dir="$STUB_DIR"
output=""
printf '%s\\n' "$*" >>"$dir/argv.log"
args=("$@")
for ((i = 0; i < \${#args[@]}; i++)); do
  case \${args[i]} in
    --output) output=\${args[i + 1]} ;;
    --data-urlencode)
      value=\${args[i + 1]}
      case $value in
        subject_token@*) cat "\${value#subject_token@}" >"$dir/subject.log" ;;
      esac
      ;;
  esac
done
if [[ " $* " == *' --config - '* ]]; then
  cat >"$dir/config.log"
  prefix="$dir/oidc"
else
  prefix="$dir/exchange"
fi
if [[ -f $prefix.exit ]]; then exit "$(cat "$prefix.exit")"; fi
[[ -z $output ]] || cp "$prefix.body" "$output"
printf '%s' "$(cat "$prefix.status")"
`;

function run({ oidc, exchange, inputs = {} } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'vercel-oidc-token-test-'));
  try {
    const stubs = join(dir, 'bin');
    spawnSync('mkdir', ['-p', stubs]);
    writeFileSync(join(stubs, 'curl'), STUB_CURL);
    chmodSync(join(stubs, 'curl'), 0o755);
    const answer = (prefix, value = {}) => {
      writeFileSync(`${prefix}.status`, String(value.status ?? 200));
      writeFileSync(`${prefix}.body`, JSON.stringify(value.body ?? {}));
      if (value.exit !== undefined) writeFileSync(`${prefix}.exit`, String(value.exit));
    };
    answer(join(dir, 'oidc'), { body: { value: OIDC_TOKEN }, ...oidc });
    answer(join(dir, 'exchange'), { body: { access_token: ACCESS_TOKEN }, ...exchange });
    const output = join(dir, 'github-output');
    writeFileSync(output, '');
    const condition = join(dir, 'github-env');
    writeFileSync(condition, '');
    const result = spawnSync('bash', [join(actionPath, 'vercel-oidc-token.sh')], {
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
      config: read('config.log'),
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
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

test('requests the policy audience and performs the RFC 8693 exchange', () => {
  const result = run();
  assert.equal(result.status, 0, result.stdout);
  assert.match(
    result.config,
    /^header = "Authorization: Bearer request-token-value"\nurl = "https:\/\/token\.actions\.example\.test\/token\?api-version=2\.0&audience=https%3A%2F%2Fgithub\.com%2FKilo-Org"\n$/
  );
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
  // The exchange is a form POST to the token endpoint with no Authorization
  // header; the only bearer header is the one GitHub issues the OIDC token for.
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
    exchange: { status: 401, body: { error: 'invalid_grant', echo: OIDC_TOKEN } },
  });
  assert.notEqual(result.status, 0);
  assert.equal(result.output, '');
  assert.match(result.stdout, /Vercel token exchange returned HTTP 401/);
  assert.doesNotMatch(result.stdout, new RegExp(OIDC_TOKEN.replace(/\./g, '\\.')));
  assert.doesNotMatch(result.stdout, /invalid_grant|echo/);
});

test('fails closed when the exchange returns no access token', () => {
  const result = run({ exchange: { body: { token_type: 'Bearer' } } });
  assert.notEqual(result.status, 0);
  assert.equal(result.output, '');
  assert.match(result.stdout, /Vercel token exchange returned no access token/);
  assert.doesNotMatch(result.stdout, new RegExp(OIDC_TOKEN.replace(/\./g, '\\.')));
});

test('fails closed when the GitHub OIDC response holds no token', () => {
  const result = run({ oidc: { body: { value: 'not-a-jwt' } } });
  assert.notEqual(result.status, 0);
  assert.equal(result.output, '');
  assert.match(result.stdout, /GitHub OIDC response holds no token/);
  assert.equal(result.argv.includes('api.vercel.com'), false, 'no exchange without a token');
});

test('fails closed when the OIDC request cannot reach GitHub', () => {
  const result = run({ oidc: { exit: 7 } });
  assert.notEqual(result.status, 0);
  assert.match(result.stdout, /GitHub OIDC token request failed \(curl exit 7\)/);
  assert.equal(result.output, '');
});
