import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { availableParallelism, tmpdir } from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { describe, test as nodeTest } from 'node:test';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const pending = [];
const test = (name, fn) => pending.push([name, fn]);

// Ported from Kilo-Org/bouncer scripts/sts-deploy-token.test.mjs; the cloud script also takes
// STS_ENVIRONMENT, which picks the STS (audience and host).
const SCRIPT = path.join(import.meta.dirname, 'ci', 'sts-deploy-token.sh');
const CATALOG_AI_SCRIPT = path.join(import.meta.dirname, 'ci', 'check-catalog-workers-ai.sh');
const AUDIENCE = 'https://sts.kilo-sts.dev';
const MINT_PATH = '/v1/ci/cloudflare-deploy-token';
const REVOKE_PATH = '/v1/ci/cloudflare-deploy-token/revoke';
const ACCOUNT_ID = 'e115e769bcdd4c3d66af59d3332cb394';
const VERIFY_PATH = `/accounts/${ACCOUNT_ID}/tokens/verify`;
const CATALOG_AI_PATH = `/accounts/${ACCOUNT_ID}/ai/run/@cf/baai/bge-base-en-v1.5`;
const REQUEST_TOKEN = 'request-bearer-7f3a';
const OIDC_TOKEN = 'oidc.jwt-91c2';
const TOKEN = 'cfat_SECRETdeploy0123';
const CATALOG_AI_ENV = {
  CATALOG_WORKERS_AI_TEST: '1',
  CLOUDFLARE_ACCOUNT_ID: ACCOUNT_ID,
  CLOUDFLARE_API_TOKEN: TOKEN,
};
const TOKEN_ID = '0123456789abcdef0123456789abcdef';
const ACTIVE = { result: { id: TOKEN_ID, status: 'active' }, success: true };
const ISSUED = {
  expiresAt: '2026-11-27T12:00:00.000Z',
  permissionSet: 'cloud-workers-deploy',
  status: 'ok',
  token: TOKEN,
  tokenId: TOKEN_ID,
  ttlSeconds: 3600,
};
const REAL_CURL = execFileSync('bash', ['-c', 'command -v curl'], { encoding: 'utf8' }).trim();
// Logs each argument on its own line, then runs the real curl, or with CURL_SHIM_FAKE=1 answers
// the OIDC request itself and fails every other call as unreachable (exit 7) without sending it.
const CURL_SHIM = `#!/bin/sh
printf '%s\\n' "$@" '@@end@@' >>"$CURL_SHIM_LOG"
if [ "$CURL_SHIM_FAKE" != 1 ]; then exec "$CURL_SHIM_REAL" "$@"; fi
cat >/dev/null
case "$*" in *audience=*) printf '{"value":"%s"}\n200' "$CURL_SHIM_OIDC"; exit 0 ;; esac
exit 7
`;

/**
 * A stand-in for GitHub, STS and Cloudflare. Each answer is `{ status, body }`, or a function
 * that returns it. A string body is sent as is. The stub records every request.
 */
async function stub(answers) {
  const requests = [];
  const server = createServer((request, response) => {
    let body = '';
    request.setEncoding('utf8');
    request.on('data', chunk => {
      body += chunk;
    });
    request.on('end', async () => {
      const url = new URL(request.url, 'http://stub');
      requests.push({
        authorization: request.headers.authorization,
        body,
        contentType: request.headers['content-type'],
        method: request.method,
        path: url.pathname,
        query: Object.fromEntries(url.searchParams),
      });
      const route = answers[url.pathname];
      const answer = (typeof route === 'function' ? await route() : route) ?? {
        body: '',
        status: 404,
      };
      response.writeHead(answer.status, { 'content-type': 'application/json' });
      response.end(typeof answer.body === 'string' ? answer.body : JSON.stringify(answer.body));
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return { requests, server, url: `http://127.0.0.1:${server.address().port}` };
}

function stsAnswers(route, status, body) {
  return {
    '/oidc': { body: { value: OIDC_TOKEN }, status: 200 },
    [route]: { body, status },
    [VERIFY_PATH]: { body: ACTIVE, status: 200 },
  };
}

/**
 * Runs the script with only PATH and `env`, leaving out undefined values; a non-zero exit is
 * returned, not thrown.
 */
async function run(args, env) {
  const defined = Object.fromEntries(
    Object.entries(env).filter(([, value]) => value !== undefined)
  );
  try {
    const { stderr, stdout } = await execFileAsync('bash', args, { env: defined });
    return { code: 0, stderr, stdout };
  } catch (error) {
    return { code: error.code, stderr: error.stderr, stdout: error.stdout };
  }
}

/**
 * Runs the script against a stub in test mode (STS_DEPLOY_TOKEN_TEST=1, STS_URL at the stub).
 * `output: "file"` gives it a fresh GITHUB_OUTPUT file; any other value points GITHUB_OUTPUT at a
 * directory, so every write to it fails. `shim` puts the logging curl first on PATH: "real" runs
 * the real curl, "fake" sends nothing. `curlArgs` lists each curl call's arguments.
 */
async function runAgainst(
  answers,
  args,
  { env = {}, output = 'file', script = SCRIPT, shim, fastClock = false } = {}
) {
  const { requests, server, url } = await stub(answers);
  const dir = mkdtempSync(path.join(tmpdir(), 'sts-deploy-token-'));
  const outputPath = path.join(dir, 'output');
  const curlLog = path.join(dir, 'curl.log');
  const bashEnv = fastClock ? path.join(dir, 'fast-clock.sh') : undefined;
  const clock = path.join(dir, 'clock');
  if (bashEnv) {
    // Unsetting Bash's special SECONDS makes only simulated sleeps advance the clock.
    const freeze = fastClock === 'manual' ? 'unset SECONDS; SECONDS=0\n' : '';
    writeFileSync(clock, '0');
    writeFileSync(
      bashEnv,
      `${freeze}sleep() { SECONDS=$((SECONDS + $1)); echo "$SECONDS" > "$CLOCK_FILE"; }\n`
    );
  }
  if (output === 'file') {
    writeFileSync(outputPath, '');
  }
  if (shim) {
    writeFileSync(path.join(dir, 'curl'), CURL_SHIM);
    chmodSync(path.join(dir, 'curl'), 0o755);
    writeFileSync(curlLog, '');
  }
  try {
    const result = await run([script, ...args], {
      ACTIONS_ID_TOKEN_REQUEST_TOKEN: REQUEST_TOKEN,
      ACTIONS_ID_TOKEN_REQUEST_URL: `${url}/oidc?api-version=2.0`,
      BASH_ENV: bashEnv,
      CLOCK_FILE: clock,
      CLOUDFLARE_API_URL: url,
      CURL_SHIM_FAKE: shim === 'fake' ? '1' : undefined,
      CURL_SHIM_LOG: curlLog,
      CURL_SHIM_OIDC: OIDC_TOKEN,
      CURL_SHIM_REAL: REAL_CURL,
      GITHUB_OUTPUT: output === 'file' ? outputPath : dir,
      PATH: shim ? `${dir}:${process.env.PATH}` : process.env.PATH,
      STS_DEPLOY_TOKEN_TEST: '1',
      STS_ENVIRONMENT: 'production',
      STS_URL: url,
      ...env,
    });
    const written = output === 'file' ? readFileSync(outputPath, 'utf8') : '';
    const curlArgs = shim
      ? readFileSync(curlLog, 'utf8')
          .split('@@end@@\n')
          .filter(Boolean)
          .map(call => call.split('\n').filter(Boolean))
      : [];
    const elapsed = bashEnv ? Number(readFileSync(clock, 'utf8')) : undefined;
    return { ...result, curlArgs, elapsed, requests, written };
  } finally {
    server.close();
    rmSync(dir, { force: true, recursive: true });
  }
}

/** No secret appears in the log except in its own `::add-mask::` line. */
function assertNoLeak({ stderr, stdout }, secrets = [TOKEN, OIDC_TOKEN, REQUEST_TOKEN]) {
  for (const secret of secrets) {
    assert.ok(!stderr.includes(secret), `stderr holds ${secret}`);
    for (const line of stdout.split('\n')) {
      if (line.includes(secret)) {
        assert.equal(line, `::add-mask::${secret}`);
      }
    }
  }
}

function errorLine(stdout) {
  return stdout.split('\n').find(line => line.startsWith('::error::'));
}

test('mint masks the token first, then writes the id and the token', async () => {
  const result = await runAgainst(stsAnswers(MINT_PATH, 200, ISSUED), ['mint']);
  assert.equal(result.code, 0, result.stdout);
  assert.deepEqual(result.stdout.split('\n'), [
    `::add-mask::${OIDC_TOKEN}`,
    `::add-mask::${TOKEN}`,
    `STS issued deploy token ${TOKEN_ID}`,
    '',
  ]);
  assert.equal(result.written, `token_id=${TOKEN_ID}\ntoken=${TOKEN}\n`);
  assertNoLeak(result);
  const [oidc, mint, verify] = result.requests;
  assert.deepEqual(oidc, {
    authorization: `Bearer ${REQUEST_TOKEN}`,
    body: '',
    contentType: undefined,
    method: 'GET',
    path: '/oidc',
    query: { 'api-version': '2.0', audience: AUDIENCE },
  });
  assert.deepEqual(mint, {
    authorization: `Bearer ${OIDC_TOKEN}`,
    body: '{}',
    contentType: 'application/json',
    method: 'POST',
    path: MINT_PATH,
    query: {},
  });
  assert.deepEqual(verify, {
    authorization: `Bearer ${TOKEN}`,
    body: '',
    contentType: undefined,
    method: 'GET',
    path: VERIFY_PATH,
    query: {},
  });
  assert.equal(result.requests.length, 3);
});

test('mint names the Worker in the body when STS_DEPLOY_SCRIPT is set', async () => {
  const result = await runAgainst(stsAnswers(MINT_PATH, 200, ISSUED), ['mint'], {
    env: { STS_DEPLOY_SCRIPT: 'bouncer-watch' },
  });
  assert.equal(result.code, 0, result.stdout);
  assert.equal(result.written, `token_id=${TOKEN_ID}\ntoken=${TOKEN}\n`);
  assert.deepEqual(
    result.requests.map(request => request.body),
    ['', '{"script":"bouncer-watch"}', '']
  );
  assertNoLeak(result);
});

test('mint names a Worker whose name carries an underscore', async () => {
  const result = await runAgainst(stsAnswers(MINT_PATH, 200, ISSUED), ['mint'], {
    env: { STS_DEPLOY_SCRIPT: 'worker_v2' },
  });
  assert.equal(result.code, 0, result.stdout);
  assert.deepEqual(
    result.requests.map(request => request.body),
    ['', '{"script":"worker_v2"}', '']
  );
  assertNoLeak(result);
});

test('mint refuses an invalid STS_DEPLOY_SCRIPT before any request', async () => {
  for (const script of ['Bouncer', 'bouncer watch', '-bouncer', 'a'.repeat(64), 'bouncer/']) {
    const result = await runAgainst(stsAnswers(MINT_PATH, 200, ISSUED), ['mint'], {
      env: { STS_DEPLOY_SCRIPT: script },
    });
    assert.equal(result.code, 1, script);
    assert.match(errorLine(result.stdout), /STS_DEPLOY_SCRIPT must be a Worker name/, script);
    assert.deepEqual(result.requests, [], script);
  }
});

test('mint retries verification without minting another token', async () => {
  const answers = stsAnswers(MINT_PATH, 200, ISSUED);
  let polls = 0;
  answers[VERIFY_PATH] = () =>
    ++polls === 1
      ? { body: { success: false, errors: [{ code: 1000 }] }, status: 401 }
      : { body: ACTIVE, status: 200 };
  const result = await runAgainst(answers, ['mint']);
  assert.equal(result.code, 0, result.stdout);
  assert.equal(result.written, `token_id=${TOKEN_ID}\ntoken=${TOKEN}\n`);
  assert.deepEqual(
    result.requests.map(request => request.path),
    ['/oidc', MINT_PATH, VERIFY_PATH, VERIFY_PATH]
  );
  assertNoLeak(result);
});

test('verification succeeds after more than 30 seconds without a second mint', async () => {
  const answers = stsAnswers(MINT_PATH, 200, ISSUED);
  let polls = 0;
  answers[VERIFY_PATH] = () =>
    ++polls <= 31 ? { body: { success: false }, status: 401 } : { body: ACTIVE, status: 200 };
  const result = await runAgainst(answers, ['mint'], { fastClock: 'manual' });
  assert.equal(result.code, 0);
  assert.equal(result.elapsed, 32);
  assert.equal(result.requests.filter(request => request.path === MINT_PATH).length, 1);
  assert.equal(result.written, `token_id=${TOKEN_ID}\ntoken=${TOKEN}\n`);
  assertNoLeak(result);
});

test('persistent verification 401 stops at the deadline and leaves one ID to revoke', async () => {
  const answers = stsAnswers(MINT_PATH, 200, ISSUED);
  answers[VERIFY_PATH] = { body: { message: TOKEN }, status: 401 };
  const result = await runAgainst(answers, ['mint'], { fastClock: 'manual', shim: 'real' });
  assert.equal(result.code, 1);
  assert.equal(result.elapsed, 90);
  assert.equal(
    errorLine(result.stdout),
    `::error::Cloudflare did not verify deploy token ${TOKEN_ID} as active within 90s (last HTTP status: 401)`
  );
  const last = result.curlArgs.at(-1);
  assert.equal(last[last.indexOf('--max-time') + 1], '4');
  assert.equal(result.written, `token_id=${TOKEN_ID}\n`);
  assertNoLeak(result);

  // The workflow runs revoke separately, even when mint exits nonzero.
  const id = result.written.trim().split('=')[1];
  const revoke = await runAgainst(
    stsAnswers(REVOKE_PATH, 200, { status: 'revoked', tokenId: id }),
    ['revoke', id]
  );
  assert.equal(revoke.code, 0);
  assert.deepEqual(
    [...result.requests, ...revoke.requests]
      .map(request => request.path)
      .filter(route => route !== VERIFY_PATH),
    ['/oidc', MINT_PATH, '/oidc', REVOKE_PATH]
  );
  assert.equal(revoke.requests.at(-1).body, JSON.stringify({ tokenId: TOKEN_ID }));
  assertNoLeak(revoke);
});

test('verification rejects an active bearer with the wrong ID', async () => {
  const answers = stsAnswers(MINT_PATH, 200, ISSUED);
  answers[VERIFY_PATH] = {
    body: { success: true, result: { id: 'f'.repeat(32), status: 'active' } },
    status: 200,
  };
  const result = await runAgainst(answers, ['mint'], {
    env: { STS_DEPLOY_TOKEN_TEST_VERIFY_TIMEOUT: '2' },
    fastClock: 'manual',
  });
  assert.equal(result.code, 1);
  assert.equal(result.elapsed, 2);
  assert.equal(result.written, `token_id=${TOKEN_ID}\n`);
  assertNoLeak(result);
});

test('mint refuses an unverified token but still exposes its ID for revocation', async () => {
  const answers = stsAnswers(MINT_PATH, 200, ISSUED);
  answers[VERIFY_PATH] = {
    body: { ...ACTIVE, result: { id: TOKEN_ID, status: 'disabled' } },
    status: 200,
  };
  const result = await runAgainst(answers, ['mint'], {
    env: { STS_DEPLOY_TOKEN_TEST_VERIFY_TIMEOUT: '2' },
  });
  assert.equal(result.code, 1);
  assert.equal(
    errorLine(result.stdout),
    `::error::Cloudflare did not verify deploy token ${TOKEN_ID} as active within 2s (last HTTP status: 200)`
  );
  assert.equal(result.written, `token_id=${TOKEN_ID}\n`);
  assert.deepEqual(
    result.requests.slice(0, 3).map(request => request.path),
    ['/oidc', MINT_PATH, VERIFY_PATH]
  );
  assertNoLeak(result);
});

test('the catalog waits for the Workers AI endpoint to recognize its token', async () => {
  let polls = 0;
  const result = await runAgainst(
    {
      [CATALOG_AI_PATH]: () =>
        ++polls === 1
          ? { body: { errors: [{ code: 10000, message: TOKEN }] }, status: 401 }
          : { body: { success: true }, status: 200 },
    },
    [],
    { env: CATALOG_AI_ENV, script: CATALOG_AI_SCRIPT, shim: 'real' }
  );
  assert.equal(result.code, 0, result.stdout);
  assert.match(
    result.stdout,
    /Workers AI inference not ready \(HTTP 401, Cloudflare error codes: 10000, \d+s elapsed\)/
  );
  assert.match(
    result.stdout,
    /Workers AI inference succeeded \(HTTP 200, Cloudflare error codes: none, \d+s elapsed\)/
  );
  assert.equal(polls, 2);
  for (const request of result.requests) {
    assert.deepEqual(request, {
      authorization: `Bearer ${TOKEN}`,
      body: '{"text":["ready"]}',
      contentType: 'application/json',
      method: 'POST',
      path: CATALOG_AI_PATH,
      query: {},
    });
  }
  for (const call of result.curlArgs) {
    assert.equal(call[0], '-q');
    assert.ok(!call.some(arg => arg.includes(TOKEN)));
  }
  assertNoLeak(result);
});

test('the catalog reports only the status, elapsed time and code if Workers AI never accepts', async () => {
  const result = await runAgainst(
    { [CATALOG_AI_PATH]: { body: { errors: [{ code: 10000, message: TOKEN }] }, status: 401 } },
    [],
    {
      env: { ...CATALOG_AI_ENV, CATALOG_WORKERS_AI_TEST_TIMEOUT: '2' },
      script: CATALOG_AI_SCRIPT,
    }
  );
  assert.equal(result.code, 1);
  assert.match(errorLine(result.stdout), /HTTP 401, Cloudflare error codes: 10000, \d+s elapsed/);
  assertNoLeak(result);
});

test('the catalog does not retry other Workers AI errors', async () => {
  const result = await runAgainst(
    { [CATALOG_AI_PATH]: { body: { errors: [{ code: 10001, message: TOKEN }] }, status: 403 } },
    [],
    { env: CATALOG_AI_ENV, script: CATALOG_AI_SCRIPT }
  );
  assert.equal(result.code, 1);
  assert.equal(result.requests.length, 1);
  assert.match(errorLine(result.stdout), /HTTP 403, Cloudflare error codes: 10001, \d+s elapsed/);
  assertNoLeak(result);
});

test('mint masks the token before it writes any step output', async () => {
  const result = await runAgainst(stsAnswers(MINT_PATH, 200, ISSUED), ['mint'], {
    output: 'unwritable',
  });
  assert.notEqual(result.code, 0);
  assert.ok(result.stdout.split('\n').includes(`::add-mask::${TOKEN}`), result.stdout);
  assertNoLeak(result);
});

test("no bearer or token ever appears in curl's arguments", async () => {
  const mint = await runAgainst(stsAnswers(MINT_PATH, 200, ISSUED), ['mint'], { shim: 'real' });
  assert.equal(mint.code, 0, mint.stdout);
  const revokeAnswers = stsAnswers(REVOKE_PATH, 200, { status: 'revoked', tokenId: TOKEN_ID });
  const revoke = await runAgainst(revokeAnswers, ['revoke', TOKEN_ID], { shim: 'real' });
  assert.equal(revoke.code, 0, revoke.stdout);
  const calls = [...mint.curlArgs, ...revoke.curlArgs];
  assert.equal(calls.length, 5);
  for (const call of calls) {
    assert.equal(call[0], '-q', 'runner curl config is disabled');
    for (const secret of [TOKEN, OIDC_TOKEN, REQUEST_TOKEN]) {
      assert.ok(!call.some(arg => arg.includes(secret)), `${secret} in ${call.join(' ')}`);
    }
    // The headers come from stdin, and plain HTTP is allowed only in test mode.
    assert.equal(call[call.indexOf('-H') + 1], '@-');
    assert.equal(call[call.indexOf('--proto') + 1], '=http,https');
  }
});

test('outside test mode every request goes over HTTPS to STS and STS_URL is ignored', async () => {
  const result = await runAgainst(stsAnswers(MINT_PATH, 200, ISSUED), ['mint'], {
    env: { STS_DEPLOY_TOKEN_TEST: undefined },
    shim: 'fake',
  });
  assert.equal(result.code, 1);
  assert.equal(errorLine(result.stdout), '::error::STS is unreachable (curl exit 7)');
  assert.deepEqual(result.requests, []);
  const [oidc, mint] = result.curlArgs;
  assert.equal(oidc[oidc.indexOf('--proto') + 1], '=https');
  assert.equal(mint[mint.indexOf('--proto') + 1], '=https');
  assert.equal(mint.at(-1), `${AUDIENCE}${MINT_PATH}`);
});

test('test mode is refused inside GitHub Actions and calls nothing', async () => {
  const result = await runAgainst(stsAnswers(MINT_PATH, 200, ISSUED), ['mint'], {
    env: { GITHUB_ACTIONS: 'true' },
  });
  assert.equal(result.code, 1);
  assert.equal(errorLine(result.stdout), '::error::STS_DEPLOY_TOKEN_TEST is for local tests only');
  assert.deepEqual(result.requests, []);
});

for (const value of [undefined, '', 'Production', 'staging', 'development']) {
  test(`STS_ENVIRONMENT ${JSON.stringify(value)} is refused before any call`, async () => {
    const result = await runAgainst(stsAnswers(MINT_PATH, 200, ISSUED), ['mint'], {
      env: { STS_ENVIRONMENT: value },
    });
    assert.equal(result.code, 1);
    assert.equal(errorLine(result.stdout), '::error::STS_ENVIRONMENT must be production');
    assert.deepEqual(result.requests, []);
  });
}

const REFUSALS = [
  {
    body: { reason: 'identity_rejected', status: 'denied' },
    detail: 'HTTP 401: denied, identity_rejected',
    status: 401,
  },
  {
    body: { reason: 'rate_limited', retryAfterSeconds: 1200, status: 'limited' },
    detail: 'HTTP 429: limited, rate_limited, retry after 1200 s',
    status: 429,
  },
  {
    body: { retryAfterSeconds: 30, status: 'unavailable' },
    detail: 'HTTP 503: unavailable, retry after 30 s',
    status: 503,
  },
  { body: { status: 'invalid_request' }, detail: 'HTTP 400: invalid_request', status: 400 },
];

for (const { body, detail, status } of REFUSALS) {
  test(`mint fails with the refusal ${body.status}`, async () => {
    const result = await runAgainst(stsAnswers(MINT_PATH, status, body), ['mint']);
    assert.equal(result.code, 1);
    assert.equal(errorLine(result.stdout), `::error::STS issued no deploy token (${detail})`);
    assert.equal(result.written, '');
    assertNoLeak(result);
  });
}

function rateLimited(retryAfterSeconds) {
  return { reason: 'rate_limited', retryAfterSeconds, status: 'limited' };
}

test('mint waits out a rate-limit refusal once, then mints again', async () => {
  const answers = stsAnswers(MINT_PATH, 200, ISSUED);
  let attempts = 0;
  answers[MINT_PATH] = () =>
    ++attempts === 1 ? { body: rateLimited(300), status: 429 } : { body: ISSUED, status: 200 };
  const result = await runAgainst(answers, ['mint'], { fastClock: true });
  assert.equal(result.code, 0, result.stdout);
  assert.equal(attempts, 2);
  assert.match(result.stdout, /rate is limited; waiting 305 s, then retrying once/);
  assert.deepEqual(
    result.requests.map(request => request.path),
    ['/oidc', MINT_PATH, '/oidc', MINT_PATH, VERIFY_PATH]
  );
  assert.equal(result.written, `token_id=${TOKEN_ID}\ntoken=${TOKEN}\n`);
  assertNoLeak(result);
});

test('mint fails at once on a rate-limit refusal longer than the retry limit', async () => {
  const result = await runAgainst(stsAnswers(MINT_PATH, 429, rateLimited(301)), ['mint'], {
    fastClock: true,
  });
  assert.equal(result.code, 1);
  assert.equal(
    errorLine(result.stdout),
    '::error::STS issued no deploy token (HTTP 429: limited, rate_limited, retry after 301 s)'
  );
  assert.doesNotMatch(result.stdout, /retrying once/);
  assert.deepEqual(
    result.requests.map(request => request.path),
    ['/oidc', MINT_PATH]
  );
  assert.equal(result.written, '');
  assertNoLeak(result);
});

test('mint fails when the single retry is rate limited again', async () => {
  const result = await runAgainst(stsAnswers(MINT_PATH, 429, rateLimited(300)), ['mint'], {
    fastClock: true,
  });
  assert.equal(result.code, 1);
  assert.equal(
    errorLine(result.stdout),
    '::error::STS issued no deploy token (HTTP 429: limited, rate_limited, retry after 300 s)'
  );
  assert.equal(result.stdout.match(/retrying once/g)?.length, 1);
  assert.deepEqual(
    result.requests.map(request => request.path),
    ['/oidc', MINT_PATH, '/oidc', MINT_PATH]
  );
  assert.equal(result.written, '');
  assertNoLeak(result);
});

test('mint honors an explicit bounded rate-limit retry ceiling and refuses out-of-range values', async () => {
  const answers = stsAnswers(MINT_PATH, 200, ISSUED);
  let attempts = 0;
  answers[MINT_PATH] = () =>
    ++attempts === 1 ? { body: rateLimited(420), status: 429 } : { body: ISSUED, status: 200 };
  const ok = await runAgainst(answers, ['mint'], {
    env: { STS_DEPLOY_TOKEN_RATE_LIMIT_RETRY_SECONDS: '420' },
    fastClock: true,
  });
  assert.equal(ok.code, 0, ok.stdout);
  assert.equal(attempts, 2);
  assert.match(ok.stdout, /rate is limited; waiting 425 s, then retrying once/);

  const over = await runAgainst(stsAnswers(MINT_PATH, 429, rateLimited(421)), ['mint'], {
    env: { STS_DEPLOY_TOKEN_RATE_LIMIT_RETRY_SECONDS: '420' },
    fastClock: true,
  });
  assert.equal(over.code, 1);
  assert.deepEqual(
    over.requests.map(request => request.path),
    ['/oidc', MINT_PATH]
  );

  for (const bad of ['', '-1', '421', '18446744073709551616', 'abc']) {
    const invalid = await runAgainst(stsAnswers(MINT_PATH, 200, ISSUED), ['mint'], {
      env: { STS_DEPLOY_TOKEN_RATE_LIMIT_RETRY_SECONDS: bad },
    });
    assert.equal(invalid.code, 1, bad);
    assert.equal(
      errorLine(invalid.stdout),
      '::error::STS_DEPLOY_TOKEN_RATE_LIMIT_RETRY_SECONDS must be an integer in 0..420'
    );
    assert.deepEqual(invalid.requests, []);
  }
});

test('mint retries only a rate-limited answer', async () => {
  for (const { body, detail } of [
    {
      body: { reason: 'account_limit', retryAfterSeconds: 30, status: 'limited' },
      detail: 'HTTP 429: limited, account_limit, retry after 30 s',
    },
    { body: rateLimited(0), detail: 'HTTP 429: limited, rate_limited, retry after 0 s' },
    {
      body: { retryAfterSeconds: 30, status: 'limited' },
      detail: 'HTTP 429: limited, retry after 30 s',
    },
  ]) {
    const result = await runAgainst(stsAnswers(MINT_PATH, 429, body), ['mint'], {
      fastClock: true,
    });
    assert.equal(result.code, 1, detail);
    assert.equal(errorLine(result.stdout), `::error::STS issued no deploy token (${detail})`);
    assert.doesNotMatch(result.stdout, /retrying once/);
    assert.deepEqual(
      result.requests.map(request => request.path),
      ['/oidc', MINT_PATH]
    );
    assert.equal(result.written, '');
    assertNoLeak(result);
  }
});

function unavailable(retryAfterSeconds) {
  return { retryAfterSeconds, status: 'unavailable' };
}

test('mint never retries an ambiguous 503 unavailable refusal or a rate-limit answer carrying credentials', async () => {
  for (const { status, body, detail } of [
    {
      status: 503,
      body: unavailable(30),
      detail: 'HTTP 503: unavailable, retry after 30 s',
    },
    {
      status: 503,
      body: { ...unavailable(30), token: TOKEN, tokenId: TOKEN_ID },
      detail: 'HTTP 503: unavailable, retry after 30 s',
    },
    {
      status: 429,
      body: { ...rateLimited(30), token: TOKEN },
      detail: 'HTTP 429: limited, rate_limited, retry after 30 s',
    },
    {
      status: 429,
      body: { ...rateLimited(30), tokenId: TOKEN_ID },
      detail: 'HTTP 429: limited, rate_limited, retry after 30 s',
    },
  ]) {
    const result = await runAgainst(stsAnswers(MINT_PATH, status, body), ['mint'], {
      fastClock: true,
    });
    assert.equal(result.code, 1, detail);
    assert.equal(errorLine(result.stdout), `::error::STS issued no deploy token (${detail})`);
    assert.doesNotMatch(result.stdout, /retrying once/);
    assert.deepEqual(
      result.requests.map(request => request.path),
      ['/oidc', MINT_PATH]
    );
    assert.equal(result.written, '');
    if (body.token) {
      assert.ok(
        result.stdout.includes(`::add-mask::${TOKEN}\n`),
        'token on refusal must be masked'
      );
    } else {
      assertNoLeak(result);
    }
  }
});

const ACTIVE_SLOT_REFUSAL = {
  reason: 'too_many_active',
  retryAfterSeconds: 2969,
  status: 'limited',
};
const WAIT_FOR_SLOT = {
  env: { STS_DEPLOY_TOKEN_WAIT_FOR_ACTIVE_SLOT: '1' },
  fastClock: true,
};

test('the opted-in publisher retries an active-slot refusal with fresh OIDC, then verifies one token', async () => {
  const answers = stsAnswers(MINT_PATH, 200, ISSUED);
  let attempts = 0;
  answers[MINT_PATH] = () =>
    ++attempts === 1 ? { body: ACTIVE_SLOT_REFUSAL, status: 429 } : { body: ISSUED, status: 200 };
  const result = await runAgainst(answers, ['mint'], WAIT_FOR_SLOT);
  assert.equal(result.code, 0, result.stdout);
  assert.match(result.stdout, /checking again in 30 s/);
  assert.deepEqual(
    result.requests.map(request => request.path),
    ['/oidc', MINT_PATH, '/oidc', MINT_PATH, VERIFY_PATH]
  );
  assert.equal(result.written, `token_id=${TOKEN_ID}\ntoken=${TOKEN}\n`);
  assertNoLeak(result);
});

test('the opted-in publisher reserves enough time for both calls and counts elapsed OIDC time', async () => {
  const answers = stsAnswers(MINT_PATH, 429, ACTIVE_SLOT_REFUSAL);
  let exchanges = 0;
  answers['/oidc'] = async () => {
    if (++exchanges === 17) {
      const { promise, resolve } = Promise.withResolvers();
      setTimeout(resolve, 1200);
      await promise;
    }
    return { body: { value: OIDC_TOKEN }, status: 200 };
  };
  const result = await runAgainst(answers, ['mint'], { ...WAIT_FOR_SLOT, shim: 'real' });
  assert.equal(result.code, 1);
  const mints = result.requests.filter(request => request.path === MINT_PATH).length;
  assert.equal(mints, 17);
  assert.equal(exchanges, 17);
  assert.equal(result.requests.length, 2 * mints);
  assert.deepEqual(
    result.curlArgs.map(args => args[args.indexOf('--max-time') + 1]),
    Array.from({ length: 17 }, () => ['30', '60']).flat()
  );
  assert.equal(result.written, '');
  assert.match(errorLine(result.stdout), /HTTP 429: limited, too_many_active, retry after 2969 s/);
  assertNoLeak(result);
});

test('mint does not retry without opt-in or on other failures', async () => {
  for (const { body, status, options } of [
    { body: ACTIVE_SLOT_REFUSAL, status: 429, options: { fastClock: true } },
    { body: { ...ACTIVE_SLOT_REFUSAL, token: TOKEN }, status: 429, options: WAIT_FOR_SLOT },
    {
      body: { ...ACTIVE_SLOT_REFUSAL, retryAfterSeconds: null },
      status: 429,
      options: WAIT_FOR_SLOT,
    },
    ...REFUSALS.map(({ body, status }) => ({ body, status, options: WAIT_FOR_SLOT })),
  ]) {
    const result = await runAgainst(stsAnswers(MINT_PATH, status, body), ['mint'], options);
    assert.equal(result.code, 1);
    assert.deepEqual(
      result.requests.map(request => request.path),
      ['/oidc', MINT_PATH]
    );
    assert.equal(result.written, '');
    assertNoLeak(result);
  }
});

// `masked`: the answer holds a usable one-line token, which is masked before the refusal.
const MALFORMED = [
  {
    body: { ...ISSUED, tokenId: `${TOKEN}0123` },
    masked: true,
    name: 'a token id that is not 32 hex',
  },
  {
    body: { ...ISSUED, tokenId: `${TOKEN_ID}\n` },
    masked: true,
    name: 'a token id with a final newline',
  },
  {
    body: { ...ISSUED, tokenId: TOKEN_ID.toUpperCase() },
    masked: true,
    name: 'an upper-case token id',
  },
  { body: { ...ISSUED, tokenId: undefined }, masked: true, name: 'no token id' },
  { body: { ...ISSUED, token: '' }, name: 'an empty token', revocable: true },
  {
    body: { ...ISSUED, token: `${TOKEN}\ntoken_id=${TOKEN_ID}` },
    name: 'a two-line token',
    revocable: true,
  },
  {
    body: { ...ISSUED, token: `${TOKEN}\n` },
    name: 'a token with a final newline',
    revocable: true,
  },
  { body: { ...ISSUED, token: `${TOKEN} x` }, name: 'a token with a space', revocable: true },
  { body: { ...ISSUED, token: 42 }, name: 'a token that is not a string', revocable: true },
  {
    body: { ...ISSUED, status: 'issued' },
    detail: 'issued',
    masked: true,
    name: 'another status',
  },
  { body: `token=${TOKEN}`, name: 'a body that is not JSON' },
  { body: [ISSUED], name: 'an array' },
  { body: '', name: 'an empty body' },
  { body: ISSUED, masked: true, name: 'an ok answer with HTTP 201', status: 201 },
  {
    body: { reason: TOKEN, status: 'denied' },
    detail: 'denied',
    name: 'a reason that is not a word',
  },
];

for (const {
  body,
  detail = 'malformed answer',
  masked = false,
  name,
  revocable = false,
  status = 200,
} of MALFORMED) {
  test(`mint refuses ${name} and never prints the token`, async () => {
    const result = await runAgainst(stsAnswers(MINT_PATH, status, body), ['mint']);
    assert.equal(result.code, 1);
    assert.equal(
      errorLine(result.stdout),
      `::error::STS issued no deploy token (HTTP ${status}: ${detail})`
    );
    const lines = result.stdout.split('\n');
    assert.equal(lines.includes(`::add-mask::${TOKEN}`), masked, result.stdout);
    if (masked) {
      assert.ok(lines.indexOf(`::add-mask::${TOKEN}`) < lines.indexOf(errorLine(result.stdout)));
    } else {
      assert.ok(!result.stdout.includes(TOKEN), result.stdout);
    }
    assert.equal(result.written, revocable ? `token_id=${TOKEN_ID}\n` : '');
    assertNoLeak(result);
  });
}

test('mint fails when STS is unreachable', async () => {
  // Port 1 is outside the ephemeral range so concurrent listen(0) stubs cannot claim it.
  const result = await runAgainst(stsAnswers(MINT_PATH, 200, ISSUED), ['mint'], {
    env: { STS_URL: 'http://127.0.0.1:1' },
  });
  assert.equal(result.code, 1);
  assert.equal(errorLine(result.stdout), '::error::STS is unreachable (curl exit 7)');
  assert.equal(result.written, '');
  assertNoLeak(result);
});

for (const missing of ['ACTIONS_ID_TOKEN_REQUEST_TOKEN', 'ACTIONS_ID_TOKEN_REQUEST_URL']) {
  test(`mint fails without ${missing} and calls nothing`, async () => {
    const result = await runAgainst(stsAnswers(MINT_PATH, 200, ISSUED), ['mint'], {
      env: { [missing]: undefined },
    });
    assert.equal(result.code, 1);
    assert.equal(
      errorLine(result.stdout),
      '::error::No GitHub OIDC token: the job needs permissions: id-token: write'
    );
    assert.deepEqual(result.requests, []);
  });
}

test('mint fails when GitHub refuses the OIDC token', async () => {
  const answers = { '/oidc': { body: { message: 'denied' }, status: 403 } };
  const result = await runAgainst(answers, ['mint']);
  assert.equal(result.code, 1);
  assert.equal(errorLine(result.stdout), '::error::GitHub did not issue an OIDC token');
  assert.deepEqual(
    result.requests.map(request => request.path),
    ['/oidc']
  );
});

test('mint retries transient 503 GitHub OIDC failure and succeeds on second attempt', async () => {
  let oidcCalls = 0;
  const answers = {
    ...stsAnswers(MINT_PATH, 200, ISSUED),
    '/oidc': () => {
      oidcCalls++;
      return oidcCalls === 1
        ? { body: { message: 'temporarily unavailable' }, status: 503 }
        : { body: { value: OIDC_TOKEN }, status: 200 };
    },
  };
  const result = await runAgainst(answers, ['mint'], {
    env: { STS_DEPLOY_TOKEN_TEST_OIDC_RETRY_DELAY: '0' },
  });
  assert.equal(result.code, 0, result.stderr + result.stdout);
  assert.deepEqual(
    result.requests.map(request => request.path),
    ['/oidc', '/oidc', MINT_PATH, VERIFY_PATH]
  );
});

test('mint stops after 3 attempts on persistent 503 GitHub OIDC failures', async () => {
  const answers = { '/oidc': { body: { message: 'unavailable' }, status: 503 } };
  const result = await runAgainst(answers, ['mint'], {
    env: { STS_DEPLOY_TOKEN_TEST_OIDC_RETRY_DELAY: '0' },
  });
  assert.equal(result.code, 1);
  assert.equal(errorLine(result.stdout), '::error::GitHub did not issue an OIDC token');
  assert.deepEqual(
    result.requests.map(request => request.path),
    ['/oidc', '/oidc', '/oidc']
  );
});

const BAD_OIDC = [
  { body: {}, name: 'no value' },
  { body: { value: 42 }, name: 'a value that is not a string' },
  { body: { value: '' }, name: 'an empty value' },
  { body: { value: `${OIDC_TOKEN}\nx` }, name: 'a two-line value' },
  { body: { value: `${OIDC_TOKEN}\n` }, name: 'a value with a final newline' },
  { body: 'not json', name: 'a body that is not JSON' },
];

for (const { body, name } of BAD_OIDC) {
  test(`mint stops when GitHub answers 200 with ${name}`, async () => {
    const answers = { ...stsAnswers(MINT_PATH, 200, ISSUED), '/oidc': { body, status: 200 } };
    const result = await runAgainst(answers, ['mint']);
    assert.equal(result.code, 1);
    assert.equal(errorLine(result.stdout), '::error::GitHub answered without an OIDC token');
    assert.deepEqual(
      result.requests.map(request => request.path),
      ['/oidc']
    );
    assertNoLeak(result);
  });
}

// jq reads a stream: each answer must be exactly one JSON value, or two concatenated objects would
// each pass the checks and print two values (a second, unmasked token and extra output lines).
const SECOND_TOKEN = 'cfat_SECONDinjected456';
const SECOND_ID = 'f'.repeat(32);

function concatenated(...values) {
  return values.map(value => JSON.stringify(value)).join('\n');
}

const CONCATENATED_MINTS = [
  {
    body: concatenated(ISSUED, { ...ISSUED, token: SECOND_TOKEN, tokenId: SECOND_ID }),
    name: 'a second token',
  },
  {
    body: concatenated(ISSUED, { status: 'ok', tokenId: `${SECOND_ID}\ntoken=${SECOND_TOKEN}` }),
    name: 'a second token id that injects an output line',
  },
  { body: concatenated(ISSUED, ISSUED), name: 'the same answer twice' },
];

for (const { body, name } of CONCATENATED_MINTS) {
  test(`mint refuses two concatenated answers with ${name}, unmasked and unwritten`, async () => {
    const result = await runAgainst(stsAnswers(MINT_PATH, 200, body), ['mint']);
    assert.equal(result.code, 1);
    assert.equal(
      errorLine(result.stdout),
      '::error::STS issued no deploy token (HTTP 200: malformed answer)'
    );
    for (const secret of [TOKEN, SECOND_TOKEN]) {
      assert.ok(!result.stdout.includes(secret), result.stdout);
      assert.ok(!result.stderr.includes(secret), result.stderr);
    }
    assert.equal(result.written, '');
  });
}

test('revoke refuses two concatenated answers', async () => {
  const body = concatenated(
    { status: 'revoked', tokenId: TOKEN_ID },
    { status: 'revoked', tokenId: TOKEN_ID }
  );
  const result = await runAgainst(stsAnswers(REVOKE_PATH, 200, body), ['revoke', TOKEN_ID]);
  assert.equal(result.code, 1);
  assert.equal(
    errorLine(result.stdout),
    `::error::STS did not revoke deploy token ${TOKEN_ID} (HTTP 200: malformed answer)`
  );
});

test('mint stops when GitHub answers two concatenated OIDC objects, masking neither', async () => {
  const body = concatenated({ value: OIDC_TOKEN }, { value: `${OIDC_TOKEN}.second` });
  const answers = { ...stsAnswers(MINT_PATH, 200, ISSUED), '/oidc': { body, status: 200 } };
  const result = await runAgainst(answers, ['mint']);
  assert.equal(result.code, 1);
  assert.equal(errorLine(result.stdout), '::error::GitHub answered without an OIDC token');
  assert.ok(!result.stdout.includes(OIDC_TOKEN), result.stdout);
  assert.ok(!result.stderr.includes(OIDC_TOKEN), result.stderr);
  assert.deepEqual(
    result.requests.map(request => request.path),
    ['/oidc']
  );
  assert.equal(result.written, '');
});

test('revoke sends the id with a fresh OIDC token', async () => {
  const answers = stsAnswers(REVOKE_PATH, 200, { status: 'revoked', tokenId: TOKEN_ID });
  const result = await runAgainst(answers, ['revoke', TOKEN_ID]);
  assert.equal(result.code, 0, result.stdout);
  assert.equal(result.stdout.split('\n').at(-2), `STS revoked deploy token ${TOKEN_ID}`);
  const [oidc, revoke] = result.requests;
  assert.equal(oidc.query.audience, AUDIENCE);
  assert.deepEqual(revoke, {
    authorization: `Bearer ${OIDC_TOKEN}`,
    body: JSON.stringify({ tokenId: TOKEN_ID }),
    contentType: 'application/json',
    method: 'POST',
    path: REVOKE_PATH,
    query: {},
  });
  assertNoLeak(result);
});

const REVOKE_FAILURES = [
  { body: { status: 'not_found' }, detail: 'HTTP 404: not_found', status: 404 },
  {
    body: { reason: 'identity_rejected', status: 'denied' },
    detail: 'HTTP 401: denied, identity_rejected',
    status: 401,
  },
  {
    body: { retryAfterSeconds: 61, status: 'unavailable' },
    detail: 'HTTP 503: unavailable, retry after 61 s',
    status: 503,
  },
  {
    body: { status: 'revoked', tokenId: 'f'.repeat(32) },
    detail: 'HTTP 200: malformed answer',
    status: 200,
  },
];

for (const { body, detail, status } of REVOKE_FAILURES) {
  test(`revoke fails on ${detail}`, async () => {
    const result = await runAgainst(stsAnswers(REVOKE_PATH, status, body), ['revoke', TOKEN_ID]);
    assert.equal(result.code, 1);
    assert.equal(
      errorLine(result.stdout),
      `::error::STS did not revoke deploy token ${TOKEN_ID} (${detail})`
    );
  });
}

test('revoke retries transient 503 unavailable up to twice with fresh OIDC and succeeds', async () => {
  const answers = stsAnswers(REVOKE_PATH, 200, { status: 'revoked', tokenId: TOKEN_ID });
  let attempts = 0;
  answers[REVOKE_PATH] = () =>
    ++attempts < 3
      ? { body: unavailable(30), status: 503 }
      : { body: { status: 'revoked', tokenId: TOKEN_ID }, status: 200 };
  const result = await runAgainst(answers, ['revoke', TOKEN_ID], { fastClock: true });
  assert.equal(result.code, 0, result.stdout);
  assert.equal(attempts, 3);
  assert.match(result.stdout, /revoke is unavailable; waiting 32 s, then retrying \(1\/2\)/);
  assert.match(result.stdout, /revoke is unavailable; waiting 32 s, then retrying \(2\/2\)/);
  assert.deepEqual(
    result.requests.map(request => request.path),
    ['/oidc', REVOKE_PATH, '/oidc', REVOKE_PATH, '/oidc', REVOKE_PATH]
  );
  assertNoLeak(result);
});

test('revoke fails after exhausting 503 unavailable retries', async () => {
  const result = await runAgainst(
    stsAnswers(REVOKE_PATH, 503, unavailable(30)),
    ['revoke', TOKEN_ID],
    { fastClock: true }
  );
  assert.equal(result.code, 1);
  assert.equal(
    errorLine(result.stdout),
    `::error::STS did not revoke deploy token ${TOKEN_ID} (HTTP 503: unavailable, retry after 30 s)`
  );
  assert.deepEqual(
    result.requests.map(request => request.path),
    ['/oidc', REVOKE_PATH, '/oidc', REVOKE_PATH, '/oidc', REVOKE_PATH]
  );
  assertNoLeak(result);
});

test('revoke fails at once on 503 unavailable outside the retry window or carrying credentials', async () => {
  for (const { body, detail } of [
    { body: unavailable(61), detail: 'HTTP 503: unavailable, retry after 61 s' },
    { body: unavailable(0), detail: 'HTTP 503: unavailable, retry after 0 s' },
    { body: { status: 'unavailable' }, detail: 'HTTP 503: unavailable' },
    {
      body: { ...unavailable(30), tokenId: TOKEN_ID },
      detail: 'HTTP 503: unavailable, retry after 30 s',
    },
    {
      body: { ...unavailable(30), token: TOKEN },
      detail: 'HTTP 503: unavailable, retry after 30 s',
    },
  ]) {
    const result = await runAgainst(stsAnswers(REVOKE_PATH, 503, body), ['revoke', TOKEN_ID], {
      fastClock: true,
    });
    assert.equal(result.code, 1, detail);
    assert.equal(
      errorLine(result.stdout),
      `::error::STS did not revoke deploy token ${TOKEN_ID} (${detail})`
    );
    assert.deepEqual(
      result.requests.map(request => request.path),
      ['/oidc', REVOKE_PATH]
    );
    assertNoLeak(result);
  }
});

const INVALID_IDS = [
  '',
  'abc',
  TOKEN_ID.toUpperCase(),
  `${TOKEN_ID}0`,
  `${TOKEN_ID}\n`,
  `${TOKEN_ID}","x":"`,
];

for (const id of INVALID_IDS) {
  test(`revoke refuses the id ${JSON.stringify(id)} locally`, async () => {
    const answers = stsAnswers(REVOKE_PATH, 200, { status: 'revoked', tokenId: TOKEN_ID });
    const result = await runAgainst(answers, ['revoke', id]);
    assert.equal(result.code, 1);
    assert.equal(errorLine(result.stdout), '::error::Not a deploy token id; nothing was sent');
    assert.deepEqual(result.requests, []);
  });
}

for (const args of [[], ['mint', 'extra'], ['revoke'], ['revoke', TOKEN_ID, 'extra'], ['rotate']]) {
  test(`refuses the arguments ${JSON.stringify(args)}`, async () => {
    const result = await runAgainst({}, args);
    assert.equal(result.code, 1);
    assert.match(errorLine(result.stdout), /^::error::Usage: /u);
    assert.deepEqual(result.requests, []);
  });
}

describe('sts deploy token', { concurrency: Math.min(availableParallelism(), 6) }, () => {
  for (const [name, fn] of pending) nodeTest(name, fn);
});
