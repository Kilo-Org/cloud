import { generateKeyPairSync, sign as nodeSign, type KeyObject } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  buildGitCommitSshSigPreimage,
  sshEd25519PublicKeyFromSpkiDer,
} from '@kilocode/encryption/ssh-signing';
import {
  createGitHubCommitSignerFromEnv,
  KmsCommitSigningError,
} from './github-commit-signing-kms.js';
import { testSts } from './sts-test-fixture';

const ACCOUNT = '111122223333';
const KEY_ARN = `arn:aws:kms:us-east-1:${ACCOUNT}:key/11111111-2222-4333-8444-555555555555`;
const ROLE_ARN = `arn:aws:iam::${ACCOUNT}:role/kilo-test-signing-signer`;
const CREDENTIALS = JSON.stringify({
  accessKeyId: 'TESTACCESSKEY000002',
  secretAccessKey: 'synthetic-bootstrap-secret',
});

function assumeRoleXml() {
  return `<AssumeRoleResponse xmlns="https://sts.amazonaws.com/doc/2011-06-15/"><AssumeRoleResult><Credentials><AccessKeyId>ASIASESSIONEXAMPLE02</AccessKeyId><SecretAccessKey>syntheticsessionsecret</SecretAccessKey><SessionToken>syntheticsessiontoken</SessionToken><Expiration>2099-01-01T00:00:00Z</Expiration></Credentials></AssumeRoleResult></AssumeRoleResponse>`;
}

function envWithSecrets(values: Record<string, string>) {
  return {
    WORKER_ENV: 'production',
    STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
    STS: testSts(values),
  } as never;
}

function makeFetch(pair: { privateKey: KeyObject }, seen: Array<Record<string, unknown>>) {
  return async (request: Request): Promise<Response> => {
    if (request.url.startsWith('https://sts.')) {
      return new Response(assumeRoleXml(), { status: 200 });
    }
    const target = request.headers.get('x-amz-target');
    const body = JSON.parse(await request.text()) as Record<string, unknown>;
    seen.push(body);
    if (target === 'TrentService.Sign') {
      const message = Buffer.from(String(body.Message), 'base64');
      const signature = nodeSign(null, message, pair.privateKey);
      return Response.json({
        KeyId: KEY_ARN,
        Signature: Buffer.from(signature).toString('base64'),
        SigningAlgorithm: 'ED25519_SHA_512',
      });
    }
    return Response.json({ __type: 'InvalidAction' }, { status: 400 });
  };
}

const pair = generateKeyPairSync('ed25519');

function delay(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error('aborted'));
      return;
    }
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener(
      'abort',
      () => {
        clearTimeout(timer);
        reject(new Error('aborted'));
      },
      { once: true }
    );
  });
}

describe('git-token-service KMS signer configuration (simulated STS and KMS)', () => {
  it('assumes the signer role, signs the SSHSIG preimage, and returns valid armor', async () => {
    const spki = pair.publicKey.export({ type: 'spki', format: 'der' });
    const publicKey = await sshEd25519PublicKeyFromSpkiDer(new Uint8Array(spki));
    const seen: Array<Record<string, unknown>> = [];
    const signer = await createGitHubCommitSignerFromEnv(
      envWithSecrets({
        GITHUB_COMMIT_SIGNING_KMS_SIGNER_CREDENTIALS: CREDENTIALS,
        GITHUB_COMMIT_SIGNING_KMS_SIGNER_ROLE_ARN: ROLE_ARN,
      }),
      undefined,
      makeFetch(pair, seen)
    );
    const commit = new TextEncoder().encode(
      'tree 0123456789abcdef0123456789abcdef01234567\n\nbody\n'
    );
    const armor = await signer.signCommit({ keyArn: KEY_ARN, publicKey, commitBytes: commit });
    expect(armor).toContain('-----BEGIN SSH SIGNATURE-----');
    expect(seen).toHaveLength(1);
    expect(seen[0]).toEqual({
      KeyId: KEY_ARN,
      Message: Buffer.from(await buildGitCommitSshSigPreimage(commit)).toString('base64'),
      MessageType: 'RAW',
      SigningAlgorithm: 'ED25519_SHA_512',
    });
  });

  it('fails closed with signing_unavailable when the signer secrets are missing', async () => {
    const error = await createGitHubCommitSignerFromEnv(envWithSecrets({})).catch(value => value);
    expect(error).toBeInstanceOf(KmsCommitSigningError);
    expect((error as KmsCommitSigningError).reason).toBe('signing_unavailable');
  });

  it('maps revoked credentials to a fixed signing_unavailable error', async () => {
    const revokedCredentials = JSON.stringify({
      accessKeyId: 'TESTACCESSKEY000003',
      secretAccessKey: 'synthetic-bootstrap-secret',
    });
    const fetch = async (request: Request): Promise<Response> => {
      expect(request.url.startsWith('https://sts.')).toBe(true);
      return new Response(JSON.stringify({ __type: 'AccessDeniedException' }), {
        status: 403,
        headers: { 'content-type': 'application/x-amz-json-1.1' },
      });
    };
    const error = await createGitHubCommitSignerFromEnv(
      envWithSecrets({
        GITHUB_COMMIT_SIGNING_KMS_SIGNER_CREDENTIALS: revokedCredentials,
        GITHUB_COMMIT_SIGNING_KMS_SIGNER_ROLE_ARN: ROLE_ARN,
      }),
      undefined,
      fetch
    ).catch(value => value);
    expect(error).toBeInstanceOf(KmsCommitSigningError);
    expect((error as KmsCommitSigningError).reason).toBe('signing_unavailable');
    expect((error as Error).message).not.toContain('synthetic');
  });

  it('aborts a delayed STS response at the shared deadline with a typed error', async () => {
    const deadlineCredentials = JSON.stringify({
      accessKeyId: 'TESTACCESSKEY000004',
      secretAccessKey: 'synthetic-bootstrap-secret',
    });
    const fetch = async (request: Request): Promise<Response> => {
      await delay(500, request.signal);
      return new Response(assumeRoleXml(), { status: 200 });
    };
    const started = Date.now();
    const error = await createGitHubCommitSignerFromEnv(
      envWithSecrets({
        GITHUB_COMMIT_SIGNING_KMS_SIGNER_CREDENTIALS: deadlineCredentials,
        GITHUB_COMMIT_SIGNING_KMS_SIGNER_ROLE_ARN: ROLE_ARN,
      }),
      undefined,
      fetch,
      AbortSignal.timeout(40)
    ).catch(value => value);
    expect(error).toBeInstanceOf(KmsCommitSigningError);
    expect((error as KmsCommitSigningError).reason).toBe('signing_unavailable');
    expect((error as KmsCommitSigningError).errorCode).toBe('KmsDeadlineExceeded');
    expect(Date.now() - started).toBeLessThan(500);
  });

  it('bounds role assumption and KMS signing under one abort deadline', async () => {
    const spki = pair.publicKey.export({ type: 'spki', format: 'der' });
    const publicKey = await sshEd25519PublicKeyFromSpkiDer(new Uint8Array(spki));
    const deadlineCredentials = JSON.stringify({
      accessKeyId: 'TESTACCESSKEY000005',
      secretAccessKey: 'synthetic-bootstrap-secret',
    });
    const controller = new AbortController();
    let kmsRequestStarted = false;
    const fetch = async (request: Request): Promise<Response> => {
      if (request.url.startsWith('https://sts.')) {
        return new Response(assumeRoleXml(), { status: 200 });
      }
      kmsRequestStarted = true;
      expect(request.signal.aborted).toBe(false);
      controller.abort();
      throw request.signal.reason;
    };
    const signer = await createGitHubCommitSignerFromEnv(
      envWithSecrets({
        GITHUB_COMMIT_SIGNING_KMS_SIGNER_CREDENTIALS: deadlineCredentials,
        GITHUB_COMMIT_SIGNING_KMS_SIGNER_ROLE_ARN: ROLE_ARN,
      }),
      undefined,
      fetch,
      controller.signal
    );
    const error = await signer
      .signCommit(
        {
          keyArn: KEY_ARN,
          publicKey,
          commitBytes: new TextEncoder().encode(
            'tree 0123456789abcdef0123456789abcdef01234567\n\nbody\n'
          ),
        },
        { signal: controller.signal }
      )
      .catch(value => value);
    expect(error).toBeInstanceOf(KmsCommitSigningError);
    expect((error as KmsCommitSigningError).reason).toBe('signing_unavailable');
    expect(kmsRequestStarted).toBe(true);
    expect((error as KmsCommitSigningError).errorCode).toBe('KmsDeadlineExceeded');
  });
});
