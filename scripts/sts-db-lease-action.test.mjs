// Tests .github/actions/sts-db-lease/sts-db-lease.sh with stand-in curl and sleep binaries.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

const actionPath = new URL('../.github/actions/sts-db-lease/', import.meta.url).pathname;
const OIDC_TOKEN = ['stand-in-header', 'stand-in-payload', 'stand-in-signature'].join('.');
const LEASE_ID = '11111111-2222-4333-8444-555555555555';
const ROLE_NAME = 'kilo_mig_987654321_abc123def456';
const RO_ROLE_NAME = 'kilo_ro_987654321_abc123def456';
const OP_ROLE_NAME = 'kilo_op_987654321_abc123def456';
const LEASE_PW = randomBytes(18).toString('base64url');
const CONN_URL = `postgresql://${ROLE_NAME}:${LEASE_PW}@aws-0-eu-central-1.pooler.supabase.com:5432/postgres?sslmode=verify-full`;
const RO_URL = `postgresql://${RO_ROLE_NAME}:${LEASE_PW}@db.nfgbhsncmleckmvzblyn.supabase.co:5432/postgres?sslmode=verify-full`;

const STUB_CURL = `#!/usr/bin/env bash
dir="$STUB_DIR"
output=""
config_file=""
data_file=""
printf '%s\\n' "$*" >>"$dir/argv.log"
while (($#)); do
  case $1 in
    --output) output=$2; shift ;;
    --config) config_file=$2; shift ;;
    --data-binary) data_file=\${2#@}; shift ;;
  esac
  shift
done
if [[ $config_file == "-" ]]; then
  config=$(cat)
else
  config=$(cat "$config_file")
fi
printf '%s\\n' "$config" >>"$dir/configs.log"
if [[ -f $dir/oidc.advance && -f $dir/date.epoch && $config != *'/v1/ci/db-migration-lease'* ]]; then
  now=$(cat "$dir/date.epoch")
  echo $((now + $(cat "$dir/oidc.advance"))) >"$dir/date.epoch"
fi
if [[ -n $data_file && -f $data_file ]]; then
  cat "$data_file" >>"$dir/bodies.log"
  printf '\\n' >>"$dir/bodies.log"
fi
if [[ $config == *'/v1/ci/db-migration-lease'* ]]; then
  n=$(($(cat "$dir/sts.count" 2>/dev/null || echo 0) + 1))
  echo "$n" >"$dir/sts.count"
  prefix="$dir/sts.$n"
  [[ -f $prefix.status ]] || prefix="$dir/sts"
else
  prefix="$dir/oidc"
fi
if [[ -f $prefix.exit ]]; then exit "$(cat "$prefix.exit")"; fi
[[ -z $output ]] || cp "$prefix.body" "$output"
printf '%s' "$(cat "$prefix.status")"
`;

const STUB_SLEEP = `#!/usr/bin/env bash
printf '%s\\n' "$1" >>"$STUB_DIR/sleeps.log"
`;

const STUB_DATE = `#!/usr/bin/env bash
if [[ -f "$STUB_DIR/date.epoch" ]]; then
  now=$(cat "$STUB_DIR/date.epoch")
  step=$(cat "$STUB_DIR/date.step" 2>/dev/null || echo 0)
  echo $((now + step)) >"$STUB_DIR/date.epoch"
  echo "$now"
  exit 0
fi
exec /bin/date "$@"
`;

function runAction({ sts = [], inputs = {}, dateEpoch, dateStep = 0, oidcAdvance } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'sts-db-lease-test-'));
  try {
    const stubs = join(dir, 'bin');
    spawnSync('mkdir', ['-p', stubs]);
    writeFileSync(join(stubs, 'curl'), STUB_CURL);
    writeFileSync(join(stubs, 'sleep'), STUB_SLEEP);
    writeFileSync(join(stubs, 'date'), STUB_DATE);
    chmodSync(join(stubs, 'curl'), 0o755);
    chmodSync(join(stubs, 'sleep'), 0o755);
    chmodSync(join(stubs, 'date'), 0o755);
    if (dateEpoch !== undefined) {
      writeFileSync(join(dir, 'date.epoch'), String(dateEpoch));
      writeFileSync(join(dir, 'date.step'), String(dateStep));
    }
    if (oidcAdvance !== undefined) {
      writeFileSync(join(dir, 'oidc.advance'), String(oidcAdvance));
    }
    writeFileSync(join(dir, 'oidc.status'), '200');
    writeFileSync(join(dir, 'oidc.body'), JSON.stringify({ value: OIDC_TOKEN }));
    sts.forEach((answer, index) => {
      const prefix = join(dir, `sts.${index + 1}`);
      writeFileSync(`${prefix}.status`, String(answer.status ?? '000'));
      writeFileSync(`${prefix}.body`, answer.raw ?? JSON.stringify(answer.body ?? {}));
      if (answer.exit !== undefined) writeFileSync(`${prefix}.exit`, String(answer.exit));
    });
    const output = join(dir, 'github-output');
    writeFileSync(output, '');
    const result = spawnSync('bash', [join(actionPath, 'sts-db-lease.sh')], {
      encoding: 'utf8',
      env: {
        PATH: `${stubs}:${process.env.PATH}`,
        STUB_DIR: dir,
        RUNNER_TEMP: dir,
        GITHUB_OUTPUT: output,
        GITHUB_ACTION_PATH: actionPath,
        ACTIONS_ID_TOKEN_REQUEST_URL: 'https://token.actions.example.test/token?api-version=2.0',
        ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'request-token-value',
        INPUT_MODE: 'issue',
        INPUT_TARGET: 'app',
        INPUT_STS_URL: 'https://sts.kilo-sts.dev',
        INPUT_FAIL_ON_UNCONFIRMED_REVOKE: 'false',
        ...inputs,
      },
    });
    const read = name => (existsSync(join(dir, name)) ? readFileSync(join(dir, name), 'utf8') : '');
    return {
      status: result.status,
      stdout: result.stdout,
      stderr: result.stderr,
      output: read('github-output'),
      argv: read('argv.log'),
      bodies: read('bodies.log'),
      sleeps: read('sleeps.log'),
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('issues a lease, masks URL and password, and writes outputs without leaking secrets to argv', () => {
  const res = runAction({
    sts: [
      {
        status: 200,
        body: {
          status: 'ok',
          leaseId: LEASE_ID,
          target: 'app',
          roleName: ROLE_NAME,
          connectionUrl: CONN_URL,
          expiresAt: '2026-12-05T12:15:00.000Z',
          ttlSeconds: 900,
        },
      },
    ],
  });
  assert.equal(res.status, 0, res.stdout + res.stderr);
  assert.ok(res.stdout.includes(`::add-mask::${OIDC_TOKEN}`));
  assert.ok(res.stdout.includes(`::add-mask::${CONN_URL}`));
  assert.ok(res.stdout.includes(`::add-mask::${LEASE_PW}`));
  assert.ok(res.output.includes(`DATABASE_URL=${CONN_URL}\n`));
  assert.ok(res.output.includes(`LEASE_ID=${LEASE_ID}\n`));
  assert.ok(res.output.includes(`ROLE_NAME=${ROLE_NAME}\n`));
  assert.ok(res.output.includes('TTL_SECONDS=900\n'));
  assert.ok(res.output.includes('STATEMENT_TIMEOUT_MS=\n'));
  assert.ok(!res.argv.includes(OIDC_TOKEN), 'OIDC token must never appear in curl argv');
  assert.ok(!res.argv.includes(LEASE_PW), 'lease password must never appear in argv');
  assert.deepEqual(JSON.parse(res.bodies.trim()), { target: 'app' });
});

test('issues an app-readonly lease with a statement timeout and masks its operator URL', () => {
  const connUrl = `postgresql://${RO_ROLE_NAME}:${LEASE_PW}@db.nfgbhsncmleckmvzblyn.supabase.co:5432/postgres?sslmode=verify-full`;
  const res = runAction({
    sts: [
      {
        status: 200,
        body: {
          status: 'ok',
          leaseId: LEASE_ID,
          target: 'app-readonly',
          roleName: RO_ROLE_NAME,
          connectionUrl: connUrl,
          expiresAt: '2026-12-05T12:15:00.000Z',
          ttlSeconds: 1800,
          statementTimeoutMs: 120000,
        },
      },
    ],
    inputs: {
      INPUT_TARGET: 'app-readonly',
      INPUT_STATEMENT_TIMEOUT_MS: '120000',
      INPUT_TTL_SECONDS: '1800',
    },
  });
  assert.equal(res.status, 0, res.stdout + res.stderr);
  assert.ok(res.stdout.includes(`::add-mask::${connUrl}`));
  assert.ok(res.output.includes(`ROLE_NAME=${RO_ROLE_NAME}\n`));
  assert.ok(res.output.includes('TTL_SECONDS=1800\n'));
  assert.ok(res.output.includes('STATEMENT_TIMEOUT_MS=120000\n'));
  assert.deepEqual(JSON.parse(res.bodies.trim()), {
    target: 'app-readonly',
    ttlSeconds: 1800,
    statementTimeoutMs: 120000,
  });
});

test('sends an explicit operator statement timeout and exports the returned value', () => {
  const connUrl = `postgresql://${OP_ROLE_NAME}:${LEASE_PW}@db.nfgbhsncmleckmvzblyn.supabase.co:5432/postgres?sslmode=verify-full`;
  const res = runAction({
    sts: [
      {
        status: 200,
        body: {
          status: 'ok',
          leaseId: LEASE_ID,
          target: 'app-dml',
          roleName: OP_ROLE_NAME,
          connectionUrl: connUrl,
          expiresAt: '2026-12-05T12:15:00.000Z',
          ttlSeconds: 900,
          statementTimeoutMs: 90000,
        },
      },
    ],
    inputs: { INPUT_TARGET: 'app-dml', INPUT_STATEMENT_TIMEOUT_MS: '90000' },
  });
  assert.equal(res.status, 0, res.stdout + res.stderr);
  assert.deepEqual(JSON.parse(res.bodies.trim()), {
    target: 'app-dml',
    statementTimeoutMs: 90000,
  });
  assert.ok(res.output.includes('STATEMENT_TIMEOUT_MS=90000\n'));
});

test('accepts a policy-clamped operator timeout and exports the clamped value', () => {
  const res = runAction({
    sts: [
      {
        status: 200,
        body: {
          status: 'ok',
          leaseId: LEASE_ID,
          target: 'app-readonly',
          roleName: RO_ROLE_NAME,
          connectionUrl: RO_URL,
          expiresAt: '2026-12-05T12:15:00.000Z',
          ttlSeconds: 1800,
          statementTimeoutMs: 300000,
        },
      },
    ],
    inputs: {
      INPUT_TARGET: 'app-readonly',
      INPUT_STATEMENT_TIMEOUT_MS: '1800000',
      INPUT_TTL_SECONDS: '1800',
    },
  });
  assert.equal(res.status, 0, res.stdout + res.stderr);
  assert.deepEqual(JSON.parse(res.bodies.trim()), {
    target: 'app-readonly',
    ttlSeconds: 1800,
    statementTimeoutMs: 1800000,
  });
  assert.ok(res.output.includes('STATEMENT_TIMEOUT_MS=300000\n'));
});

test('accepts the STS policy default when the operator timeout input is omitted', () => {
  const res = runAction({
    sts: [
      {
        status: 200,
        body: {
          status: 'ok',
          leaseId: LEASE_ID,
          target: 'app-readonly',
          roleName: RO_ROLE_NAME,
          connectionUrl: RO_URL,
          expiresAt: '2026-12-05T12:15:00.000Z',
          ttlSeconds: 1800,
          statementTimeoutMs: 120000,
        },
      },
    ],
    inputs: { INPUT_TARGET: 'app-readonly', INPUT_TTL_SECONDS: '1800' },
  });
  assert.equal(res.status, 0, res.stdout + res.stderr);
  assert.deepEqual(JSON.parse(res.bodies.trim()), {
    target: 'app-readonly',
    ttlSeconds: 1800,
  });
  assert.ok(res.output.includes('STATEMENT_TIMEOUT_MS=120000\n'));
});

test('rejects an operator timeout above the request and an out-of-range returned timeout', () => {
  const aboveRequest = runAction({
    sts: [
      {
        status: 200,
        body: {
          status: 'ok',
          leaseId: LEASE_ID,
          target: 'app-readonly',
          roleName: RO_ROLE_NAME,
          connectionUrl: RO_URL,
          expiresAt: '2026-12-05T12:15:00.000Z',
          ttlSeconds: 1800,
          statementTimeoutMs: 120001,
        },
      },
    ],
    inputs: { INPUT_TARGET: 'app-readonly', INPUT_STATEMENT_TIMEOUT_MS: '120000' },
  });
  assert.equal(aboveRequest.status, 1);
  assert.match(aboveRequest.stdout, /unexpected DB migration lease payload/);
  assert.equal(aboveRequest.output, '');

  for (const returned of [4999, 1800001, 120000.5]) {
    const res = runAction({
      sts: [
        {
          status: 200,
          body: {
            status: 'ok',
            leaseId: LEASE_ID,
            target: 'app-dml',
            roleName: OP_ROLE_NAME,
            connectionUrl: `postgresql://${OP_ROLE_NAME}:${LEASE_PW}@db.nfgbhsncmleckmvzblyn.supabase.co:5432/postgres`,
            expiresAt: '2026-12-05T12:15:00.000Z',
            ttlSeconds: 900,
            statementTimeoutMs: returned,
          },
        },
      ],
      inputs: { INPUT_TARGET: 'app-dml' },
    });
    assert.equal(res.status, 1, String(returned));
    assert.match(res.stdout, /unexpected DB migration lease payload/);
  }
});

test('refuses an operator lease whose role prefix does not match the target', () => {
  const connUrl = `postgresql://${ROLE_NAME}:${LEASE_PW}@db.nfgbhsncmleckmvzblyn.supabase.co:5432/postgres?sslmode=verify-full`;
  const res = runAction({
    sts: [
      {
        status: 200,
        body: {
          status: 'ok',
          leaseId: LEASE_ID,
          target: 'app-readonly',
          roleName: ROLE_NAME,
          connectionUrl: connUrl,
          expiresAt: '2026-12-05T12:15:00.000Z',
          ttlSeconds: 1800,
          statementTimeoutMs: 120000,
        },
      },
    ],
    inputs: {
      INPUT_TARGET: 'app-readonly',
      INPUT_STATEMENT_TIMEOUT_MS: '120000',
    },
  });
  assert.equal(res.status, 1);
  assert.match(res.stdout, /unexpected DB migration lease payload/);
  assert.equal(res.output, '');
});

test('rejects an out-of-range statement timeout before requesting an OIDC token', () => {
  for (const timeout of ['4999', '1800001', '12ms']) {
    const res = runAction({
      inputs: { INPUT_TARGET: 'app-dml', INPUT_STATEMENT_TIMEOUT_MS: timeout },
    });
    assert.equal(res.status, 1, timeout);
    assert.match(res.stdout, /statement-timeout-ms/);
    assert.equal(res.argv, '', timeout);
  }
});

test('rejects a multiline roleName, a mismatched URL user, and a timeout/target mismatch', () => {
  const multiline = runAction({
    sts: [
      {
        status: 200,
        body: {
          status: 'ok',
          leaseId: LEASE_ID,
          target: 'app',
          roleName: `${ROLE_NAME}\n`,
          connectionUrl: CONN_URL,
          expiresAt: '2026-12-05T12:15:00.000Z',
          ttlSeconds: 900,
        },
      },
    ],
  });
  assert.equal(multiline.status, 1);
  assert.match(multiline.stdout, /unexpected DB migration lease payload/);

  const urlUser = runAction({
    sts: [
      {
        status: 200,
        body: {
          status: 'ok',
          leaseId: LEASE_ID,
          target: 'app',
          roleName: ROLE_NAME,
          connectionUrl: CONN_URL.replace(ROLE_NAME, 'kilo_mig_999999999_ab12cd34ef56'),
          expiresAt: '2026-12-05T12:15:00.000Z',
          ttlSeconds: 900,
        },
      },
    ],
  });
  assert.equal(urlUser.status, 1);
  assert.match(urlUser.stdout, /unexpected DB migration lease payload/);

  const missingTimeout = runAction({
    sts: [
      {
        status: 200,
        body: {
          status: 'ok',
          leaseId: LEASE_ID,
          target: 'app-readonly',
          roleName: RO_ROLE_NAME,
          connectionUrl: RO_URL,
          expiresAt: '2026-12-05T12:15:00.000Z',
          ttlSeconds: 1800,
        },
      },
    ],
    inputs: { INPUT_TARGET: 'app-readonly', INPUT_STATEMENT_TIMEOUT_MS: '120000' },
  });
  assert.equal(missingTimeout.status, 1);

  const unexpectedTimeout = runAction({
    sts: [
      {
        status: 200,
        body: {
          status: 'ok',
          leaseId: LEASE_ID,
          target: 'app',
          roleName: ROLE_NAME,
          connectionUrl: CONN_URL,
          expiresAt: '2026-12-05T12:15:00.000Z',
          ttlSeconds: 900,
          statementTimeoutMs: 120000,
        },
      },
    ],
  });
  assert.equal(unexpectedTimeout.status, 1);
});

test('retries transient 503 using retryAfterSeconds and succeeds on the second attempt', () => {
  const res = runAction({
    sts: [
      { status: 503, body: { status: 'unavailable', retryAfterSeconds: 7 } },
      {
        status: 200,
        body: {
          status: 'ok',
          leaseId: LEASE_ID,
          target: 'uts',
          roleName: ROLE_NAME,
          connectionUrl: CONN_URL,
          expiresAt: '2026-12-05T12:15:00.000Z',
          ttlSeconds: 900,
        },
      },
    ],
    inputs: { INPUT_TARGET: 'uts' },
  });
  assert.equal(res.status, 0);
  assert.equal(res.sleeps.trim(), '7');
});

test('bounds a strict revoke inside max-total-seconds and confirms on the third attempt', () => {
  const res = runAction({
    sts: [
      { status: 503, body: { status: 'unavailable', retryAfterSeconds: 60 } },
      { status: 503, body: { status: 'unavailable', retryAfterSeconds: 60 } },
      { status: 200, body: { status: 'revoked', leaseId: LEASE_ID } },
    ],
    inputs: {
      INPUT_MODE: 'revoke',
      INPUT_LEASE_ID: LEASE_ID,
      INPUT_FAIL_ON_UNCONFIRMED_REVOKE: 'true',
      INPUT_MAX_TOTAL_SECONDS: '120',
    },
    dateEpoch: 1_000_000_000,
    dateStep: 1,
  });
  assert.equal(res.status, 0, res.stdout + res.stderr);
  // retryAfterSeconds 60 is clamped to 20 so three attempts and two sleeps fit in 120s.
  assert.equal(res.sleeps.trim(), '20\n20');
  assert.ok(res.stdout.includes(`revoked lease ${LEASE_ID}`));
});

test('stops retrying when the max-total-seconds budget is exhausted', () => {
  const res = runAction({
    sts: [{ status: 503, body: { status: 'unavailable', retryAfterSeconds: 60 } }],
    inputs: {
      INPUT_MODE: 'revoke',
      INPUT_LEASE_ID: LEASE_ID,
      INPUT_FAIL_ON_UNCONFIRMED_REVOKE: 'true',
      INPUT_MAX_TOTAL_SECONDS: '120',
    },
    dateEpoch: 1_000_000_000,
    dateStep: 70,
  });
  assert.equal(res.status, 1);
  assert.equal(res.sleeps, '');
  assert.match(res.stdout, /budget is exhausted/);
  assert.ok(!res.stdout.includes(`revoked lease ${LEASE_ID}`));
});

test('caps the OIDC and STS calls at 15s and the budget left after OIDC', () => {
  const res = runAction({
    sts: [{ status: 200, body: { status: 'revoked', leaseId: LEASE_ID } }],
    inputs: {
      INPUT_MODE: 'revoke',
      INPUT_LEASE_ID: LEASE_ID,
      INPUT_FAIL_ON_UNCONFIRMED_REVOKE: 'true',
      INPUT_MAX_TOTAL_SECONDS: '25',
    },
    dateEpoch: 1_000_000_000,
    oidcAdvance: 15,
  });
  assert.equal(res.status, 0, res.stdout + res.stderr);
  const curlLines = res.argv.trim().split('\n');
  const oidcLine = curlLines.find(line => line.includes('--config -'));
  const stsLine = curlLines.find(line => line.includes('--request POST'));
  assert.ok(oidcLine, 'the OIDC call must run');
  assert.ok(stsLine, 'the STS call must run');
  assert.ok(oidcLine.includes('--max-time 15'), oidcLine);
  assert.ok(stsLine.includes('--max-time 10'), stsLine);
});

test('never starts the STS call when OIDC exhausts the max-total-seconds budget', () => {
  const res = runAction({
    sts: [{ status: 200, body: { status: 'revoked', leaseId: LEASE_ID } }],
    inputs: {
      INPUT_MODE: 'revoke',
      INPUT_LEASE_ID: LEASE_ID,
      INPUT_FAIL_ON_UNCONFIRMED_REVOKE: 'true',
      INPUT_MAX_TOTAL_SECONDS: '25',
    },
    dateEpoch: 1_000_000_000,
    oidcAdvance: 30,
  });
  assert.equal(res.status, 1);
  assert.match(res.stdout, /budget is exhausted/);
  assert.ok(!res.argv.includes('--request POST'), res.argv);
  assert.equal(res.bodies, '');
});

test('keeps the 30s call cap when max-total-seconds is not set', () => {
  const res = runAction({ sts: [{ status: 200, body: leaseBody() }] });
  assert.equal(res.status, 0, res.stdout + res.stderr);
  const curlLines = res.argv.trim().split('\n');
  const oidcLine = curlLines.find(line => line.includes('--config -'));
  const stsLine = curlLines.find(line => line.includes('--request POST'));
  assert.ok(oidcLine.includes('--max-time 30'), oidcLine);
  assert.ok(stsLine.includes('--max-time 30'), stsLine);
});

test('rejects an out-of-range max-total-seconds before requesting an OIDC token', () => {
  for (const value of ['14', '301', 'abc', '120s']) {
    const res = runAction({
      inputs: {
        INPUT_MODE: 'revoke',
        INPUT_LEASE_ID: LEASE_ID,
        INPUT_MAX_TOTAL_SECONDS: value,
      },
    });
    assert.equal(res.status, 1, value);
    assert.match(res.stdout, /max-total-seconds/);
    assert.equal(res.argv, '', value);
  }
});

test('fails immediately on 403 refusal without retrying', () => {
  const res = runAction({
    sts: [{ status: 403, body: { status: 'denied', reason: 'grant_not_allowed' } }],
  });
  assert.equal(res.status, 1);
  assert.equal(res.sleeps, '');
  assert.match(res.stdout, /grant_not_allowed/);
});

test('fails immediately on 429 run_limit, failure_limit, and long rate_limited without retrying', () => {
  const runLimited = runAction({
    sts: [
      { status: 429, body: { status: 'limited', reason: 'run_limit', retryAfterSeconds: 3590 } },
    ],
  });
  assert.equal(runLimited.status, 1);
  assert.equal(runLimited.sleeps, '');
  assert.match(runLimited.stdout, /run_limit/);
  assert.match(runLimited.stdout, /retryAfterSeconds=3590/);

  const failureLimited = runAction({
    sts: [
      {
        status: 429,
        body: { status: 'limited', reason: 'failure_limit', retryAfterSeconds: 1800 },
      },
    ],
  });
  assert.equal(failureLimited.status, 1);
  assert.equal(failureLimited.sleeps, '');
  assert.match(failureLimited.stdout, /failure_limit/);
  assert.match(failureLimited.stdout, /retryAfterSeconds=1800/);

  const longRateLimited = runAction({
    sts: [
      { status: 429, body: { status: 'limited', reason: 'rate_limited', retryAfterSeconds: 1800 } },
    ],
  });
  assert.equal(longRateLimited.status, 1);
  assert.equal(longRateLimited.sleeps, '');
  assert.match(longRateLimited.stdout, /rate_limited/);
  assert.match(longRateLimited.stdout, /retryAfterSeconds=1800/);
});

test('retries 429 active_limit and short rate_limited (<= 60s) and succeeds on the next attempt', () => {
  const okBody = {
    status: 'ok',
    leaseId: LEASE_ID,
    target: 'app',
    roleName: ROLE_NAME,
    connectionUrl: CONN_URL,
    expiresAt: '2026-12-05T12:15:00.000Z',
    ttlSeconds: 900,
  };
  const activeLimited = runAction({
    sts: [
      { status: 429, body: { status: 'limited', reason: 'active_limit', retryAfterSeconds: 800 } },
      { status: 200, body: okBody },
    ],
  });
  assert.equal(activeLimited.status, 0);
  assert.equal(activeLimited.sleeps.trim(), '60');

  const shortRateLimited = runAction({
    sts: [
      { status: 429, body: { status: 'limited', reason: 'rate_limited', retryAfterSeconds: 9 } },
      { status: 200, body: okBody },
    ],
  });
  assert.equal(shortRateLimited.status, 0);
  assert.equal(shortRateLimited.sleeps.trim(), '9');
});

test('revokes an issued lease and exits 0 when lease-id is empty', () => {
  const noop = runAction({ inputs: { INPUT_MODE: 'revoke', INPUT_LEASE_ID: '' } });
  assert.equal(noop.status, 0);
  assert.equal(noop.bodies, '');

  const revoked = runAction({
    sts: [{ status: 200, body: { status: 'revoked', leaseId: LEASE_ID } }],
    inputs: { INPUT_MODE: 'revoke', INPUT_LEASE_ID: LEASE_ID },
  });
  assert.equal(revoked.status, 0, revoked.stdout + revoked.stderr);
  assert.deepEqual(JSON.parse(revoked.bodies.trim()), { leaseId: LEASE_ID });
});

test('refuses an issue answer for another target and writes no outputs', () => {
  const res = runAction({
    sts: [
      {
        status: 200,
        body: {
          status: 'ok',
          leaseId: LEASE_ID,
          target: 'uts',
          roleName: ROLE_NAME,
          connectionUrl: CONN_URL,
          expiresAt: '2026-12-05T12:15:00.000Z',
          ttlSeconds: 900,
        },
      },
    ],
  });
  assert.equal(res.status, 1);
  assert.match(res.stdout, /unexpected DB migration lease payload/);
  assert.equal(res.output, '');
});

test('refuses a successful answer that is not exactly one JSON object', () => {
  const res = runAction({
    sts: [
      {
        status: 200,
        raw: '{}\n{}\n',
      },
    ],
  });
  assert.equal(res.status, 1);
  assert.match(res.stdout, /not one JSON object/);
  assert.equal(res.output, '');
});

test('treats an unconfirmed revoke answer as cleanup, never as revoked', () => {
  const otherLease = '99999999-8888-4777-8666-555555555555';
  for (const [body, raw] of [
    [{ status: 'revoked', leaseId: otherLease }, undefined],
    [{ status: 'ok', leaseId: LEASE_ID }, undefined],
    [undefined, '{}\n{}\n'],
  ]) {
    const res = runAction({
      sts: [raw === undefined ? { status: 200, body } : { status: 200, raw }],
      inputs: { INPUT_MODE: 'revoke', INPUT_LEASE_ID: LEASE_ID },
    });
    assert.equal(res.status, 0, res.stdout + res.stderr);
    assert.match(res.stdout, /expiry alarm will drop the role/);
    assert.ok(!res.stdout.includes(`revoked lease ${LEASE_ID}`));
  }

  const strict = runAction({
    sts: [{ status: 200, body: { status: 'ok', leaseId: LEASE_ID } }],
    inputs: {
      INPUT_MODE: 'revoke',
      INPUT_LEASE_ID: LEASE_ID,
      INPUT_FAIL_ON_UNCONFIRMED_REVOKE: 'true',
    },
  });
  assert.equal(strict.status, 1);
  assert.match(strict.stdout, /::error title=sts-db-lease::/);
});

test('refuses an unknown sts-url origin before requesting an OIDC token', () => {
  const res = runAction({ inputs: { INPUT_STS_URL: 'https://evil.example.com' } });
  assert.equal(res.status, 1);
  assert.equal(res.argv, '');
});

/** A well-formed issue answer; `overrides` spoils one field per validation case. */
function leaseBody(overrides = {}) {
  return {
    status: 'ok',
    leaseId: LEASE_ID,
    target: 'app',
    roleName: ROLE_NAME,
    connectionUrl: CONN_URL,
    expiresAt: '2026-12-05T12:15:00.000Z',
    ttlSeconds: 900,
    ...overrides,
  };
}

test('retries a pre-operation 408 and succeeds on the next attempt', () => {
  const res = runAction({
    sts: [
      { status: 408, body: { error: 'request_timeout' } },
      { status: 200, body: leaseBody() },
    ],
  });
  assert.equal(res.status, 0, res.stdout + res.stderr);
  assert.equal(res.sleeps.trim(), '5');
  assert.ok(res.output.includes(`LEASE_ID=${LEASE_ID}\n`));
});

test('fails after three pre-operation 408s without writing outputs', () => {
  const res = runAction({
    sts: [408, 408, 408].map(status => ({ status, body: { error: 'request_timeout' } })),
  });
  assert.equal(res.status, 1);
  assert.equal(res.sleeps.trim(), '5\n5');
  assert.match(res.stdout, /request_timeout/);
  assert.match(res.stdout, /failed after 3 attempts/);
  assert.equal(res.output, '');
});

test('refuses a lease answer whose fields cannot be written safely', () => {
  for (const [name, body] of [
    // 36 characters of hyphens passed the old shape test but is not a revocable lease id.
    ['leaseId', leaseBody({ leaseId: '-'.repeat(36) })],
    // A newline in the expiry would inject a second GITHUB_OUTPUT line.
    ['expiresAt', leaseBody({ expiresAt: '2026-12-05T12:15:00.000Z\nROLE_NAME=evil' })],
    // A missing password segment has nothing to mask and is not a usable URL.
    [
      'connectionUrl',
      leaseBody({
        connectionUrl: `postgresql://${ROLE_NAME}:@aws-0-eu-central-1.pooler.supabase.com:5432/postgres`,
      }),
    ],
  ]) {
    const res = runAction({ sts: [{ status: 200, body }] });
    assert.equal(res.status, 1, `${name}: ${res.stdout}${res.stderr}`);
    assert.match(res.stdout, /unexpected DB migration lease payload/);
    assert.equal(res.output, '', `${name} wrote outputs`);
  }
});
