import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import {
  MAX_RELEASE_BYTES,
  verifyProxyReleaseDigests,
} from '../../../../sandbox-egress/src/proxy-release.ts';
import { release, requireRelease } from './rollout.mjs';

// The release job checks out only this directory, sandbox-egress's release contract, and the
// sandbox-egress package manifest, so it cannot import packages/worker-utils at runtime.
const AWS_STACK_PROXY_RELEASE_HEALTH_AUDIENCE = 'byoc-proxy-health';
const AWS_STACK_PROXY_RELEASE_HEALTH_PATH = '/internal/aws-stack-proxy/health';

// Never propagate provider output, arguments or customer identifiers into Actions logs.
function aws(args, credentials = {}) {
  const result = spawnSync('aws', [...args, '--output', 'json', '--no-cli-pager'], {
    env: { ...process.env, ...credentials, AWS_MAX_ATTEMPTS: '1' },
    encoding: 'utf8',
    timeout: 20000,
  });
  requireRelease(result.status === 0, 'AWS operation failed');
  return JSON.parse(result.stdout || '{}');
}

const env = process.env;
const dir = mkdtempSync(join(tmpdir(), 'proxy-'));
const file = join(dir, 'body');
const artifact = sha => 'proxy/' + sha + '/stack-proxy.mjs';
const journal = ['--bucket', env.STATE_BUCKET, '--key', 'production.json'];
let etag;
const sessions = new Map();

function parameter(target, args) {
  const { account, region, installation } = target;
  if (!sessions.has(installation)) {
    const { Credentials: c } = aws([
      'sts',
      'assume-role',
      '--role-arn',
      'arn:aws:iam::' + account + ':role/byoc-proxy-production-' + installation,
      '--role-session-name',
      'proxy-release',
      '--duration-seconds',
      '3600',
    ]);
    sessions.set(installation, {
      AWS_ACCESS_KEY_ID: c.AccessKeyId,
      AWS_SECRET_ACCESS_KEY: c.SecretAccessKey,
      AWS_SESSION_TOKEN: c.SessionToken,
    });
  }
  return aws(
    ['ssm', ...args, '--region', region, '--name', '/kilo/' + installation + '/proxy-release'],
    sessions.get(installation)
  );
}

let token;
let expires = 0;
async function json(url, options) {
  const response = await fetch(url, {
    ...options,
    redirect: 'error',
    signal: AbortSignal.timeout(8000),
  });
  requireRelease(response.ok, 'request failed');
  return response.json();
}

const io = {
  keys: JSON.parse(readFileSync(new URL('./release-keys.json', import.meta.url))),
  now: Date.now,
  sleep,
  baselineOrigin: env.BASELINE_ORIGIN,
  url: sha => 'https://' + env.RELEASE_BUCKET + '.s3.us-east-1.amazonaws.com/' + artifact(sha),
  sign: payload =>
    aws([
      'kms',
      'sign',
      '--key-id',
      env.SIGNING_KEY,
      '--message-type',
      'RAW',
      '--signing-algorithm',
      'ED25519_SHA_512',
      '--message',
      payload.toString('base64'),
      '--cli-binary-format',
      'base64',
    ]).Signature,
  async upload(sha, bytes) {
    writeFileSync(file, bytes);
    try {
      aws([
        's3api',
        'put-object',
        '--bucket',
        env.RELEASE_BUCKET,
        '--key',
        artifact(sha),
        '--body',
        file,
        '--if-none-match',
        '*',
      ]);
    } catch {
      // An existing object or a lost response is acceptable only after public digest verification below.
    }
  },
  async downloadArtifact(url) {
    const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(15000) });
    requireRelease(
      response.ok && Number(response.headers.get('content-length')) <= MAX_RELEASE_BYTES,
      'artifact mismatch'
    );
    return Buffer.from(await response.arrayBuffer());
  },
  load() {
    const result = aws(['s3api', 'get-object', ...journal, file]);
    etag = result.ETag;
    requireRelease(
      etag && result.VersionId && result.VersionId !== 'null',
      'journal requires versioning'
    );
    return JSON.parse(readFileSync(file));
  },
  save(state) {
    writeFileSync(file, JSON.stringify(state));
    const result = aws(['s3api', 'put-object', ...journal, '--body', file, '--if-match', etag]);
    etag = result.ETag;
    requireRelease(etag && result.VersionId && result.VersionId !== 'null', 'journal write failed');
  },
  read: target => parameter(target, ['get-parameter']).Parameter.Value,
  write: (target, raw) =>
    parameter(target, ['put-parameter', '--type', 'String', '--overwrite', '--value', raw]),
  async health({ installation, account, region }) {
    if (Date.now() >= expires) {
      const url = new URL(env.ACTIONS_ID_TOKEN_REQUEST_URL);
      url.searchParams.set('audience', AWS_STACK_PROXY_RELEASE_HEALTH_AUDIENCE);
      token = (
        await json(url, {
          headers: { Authorization: 'Bearer ' + env.ACTIONS_ID_TOKEN_REQUEST_TOKEN },
        })
      ).value;
      expires = Date.now() + 120000;
    }
    const url = new URL(AWS_STACK_PROXY_RELEASE_HEALTH_PATH, env.WORKER_ORIGIN);
    requireRelease(url.protocol === 'https:', 'HTTPS required');
    return json(url, {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ installation, account, region }),
    });
  },
};

try {
  const oidc = new URL(env.ACTIONS_ID_TOKEN_REQUEST_URL);
  oidc.searchParams.set('audience', 'sts.amazonaws.com');
  const identity = await json(oidc, {
    headers: { Authorization: 'Bearer ' + env.ACTIONS_ID_TOKEN_REQUEST_TOKEN },
  });
  writeFileSync(file, identity.value, { mode: 0o600 });
  const { Credentials: role } = aws([
    'sts',
    'assume-role-with-web-identity',
    '--role-arn',
    env.ROLE,
    '--role-session-name',
    'proxy-release',
    '--web-identity-token',
    'file://' + file,
    '--duration-seconds',
    '3600',
  ]);
  Object.assign(env, {
    AWS_ACCESS_KEY_ID: role.AccessKeyId,
    AWS_SECRET_ACCESS_KEY: role.SecretAccessKey,
    AWS_SESSION_TOKEN: role.SessionToken,
  });
  let request;
  if (process.argv[2] === 'promote') {
    const bytes = readFileSync(env.BUNDLE);
    requireRelease(env.SHA512, 'missing SHA-512 digest');
    verifyProxyReleaseDigests(bytes, { sha256: env.DIGEST, sha512: env.SHA512 });
    request = {
      bytes,
      protocol: Number(env.PROTOCOL),
      keyId: env.KEY_ID,
      run: Number(env.GITHUB_RUN_NUMBER),
      targets: JSON.parse(env.TARGETS),
    };
  } else requireRelease(process.argv[2] === 'recover', 'unknown operation');
  await release(io, request);
} catch {
  console.error(JSON.stringify({ code: io.failureCode ?? 'proxy_setup_failed' }));
  process.exitCode = 1;
} finally {
  rmSync(dir, { recursive: true, force: true });
}
