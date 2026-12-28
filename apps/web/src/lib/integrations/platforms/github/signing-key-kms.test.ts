import { db } from '@kilocode/web-shared/lib/drizzle';
import { github_signing_key_cleanups } from '@kilocode/db/schema';
import { eq } from 'drizzle-orm';
import { GET } from '@/app/api/cron/cleanup-github-signing-keys/route';
import { generateKeyPairSync } from 'node:crypto';
import {
  parseOpenSshP384PublicKey,
  sshEd25519PublicKeyFromSpkiDer,
} from '@kilocode/encryption/ssh-signing';
import {
  GitHubSigningKeyKmsError,
  clearGitHubSigningKeySessionCache,
  createGitHubSigningKeyManager,
} from './signing-key-kms';

const ACCOUNT = '111122223333';
const REGION = 'us-east-1';
const KEY_ARN = `arn:aws:kms:${REGION}:${ACCOUNT}:key/11111111-2222-4333-8444-555555555555`;
const ROLE_ARN = `arn:aws:iam::${ACCOUNT}:role/kilo-test-signing-key-admin`;

const mockToken = jest.fn(async () => 'invocation-identity');
jest.mock('@vercel/oidc', () => ({ getVercelOidcToken: () => mockToken() }));

beforeEach(() => {
  clearGitHubSigningKeySessionCache();
  jest.replaceProperty(process, 'env', {
    ...process.env,
    GITHUB_COMMIT_SIGNING_KMS_REGION: REGION,
    GITHUB_COMMIT_SIGNING_KMS_WEB_ROLE_ARN: ROLE_ARN,
    CRON_SECRET: 'cron-test',
  });
});

const pair = generateKeyPairSync('ed25519');
const publicDer = pair.publicKey.export({ type: 'spki', format: 'der' });

function assumeRoleXml() {
  return `<AssumeRoleWithWebIdentityResponse xmlns="https://sts.amazonaws.com/doc/2011-06-15/"><AssumeRoleWithWebIdentityResult><Credentials><AccessKeyId>ASIASESSIONEXAMPLE01</AccessKeyId><SecretAccessKey>syntheticsessionsecret</SecretAccessKey><SessionToken>syntheticsessiontoken</SessionToken><Expiration>2099-01-01T00:00:00Z</Expiration></Credentials></AssumeRoleWithWebIdentityResult></AssumeRoleWithWebIdentityResponse>`;
}

function makeFetch(
  handler: (target: string, body: Record<string, unknown>) => Response | Record<string, unknown>
) {
  const calls: Array<{ target: string; body: Record<string, unknown> }> = [];
  const fetch = jest.fn(async (request: Request) => {
    if (request.url.startsWith('https://sts.')) {
      expect(request.url).toBe('https://sts.us-east-1.amazonaws.com/');
      expect(request.method).toBe('POST');
      expect(request.redirect).toBe('error');
      expect(request.headers.has('authorization')).toBe(false);
      const body = Object.fromEntries(new URLSearchParams(await request.text()));
      expect(body).toMatchObject({
        Action: 'AssumeRoleWithWebIdentity',
        RoleArn: ROLE_ARN,
        WebIdentityToken: 'invocation-identity',
        DurationSeconds: '900',
      });
      calls.push({ target: 'sts', body });
      return new Response(
        assumeRoleXml().replace(
          '2099-01-01T00:00:00Z',
          new Date(Date.now() + 900_000).toISOString()
        ),
        { status: 200 }
      );
    }
    expect(request.headers.get('x-amz-security-token')).toBe('syntheticsessiontoken');
    expect(request.headers.get('authorization')).toContain('AWS4-HMAC-SHA256');
    const target = request.headers.get('x-amz-target') ?? '';
    const body = JSON.parse(await request.text()) as Record<string, unknown>;
    calls.push({ target, body });
    const result = handler(target, body);
    return result instanceof Response ? result : Response.json(result);
  });
  return { calls, fetch };
}

afterEach(() => {
  jest.restoreAllMocks();
  jest.clearAllMocks();
});

describe('Web KMS signing key manager (simulated STS and KMS)', () => {
  it('rejects missing roles and unavailable invocation identities before STS', async () => {
    delete process.env.GITHUB_COMMIT_SIGNING_KMS_WEB_ROLE_ARN;
    expect(() => createGitHubSigningKeyManager()).toThrow('InvalidKeyAdminRole');
    process.env.GITHUB_COMMIT_SIGNING_KMS_WEB_ROLE_ARN = `arn:aws:iam::${ACCOUNT}:user/admin`;
    expect(() => createGitHubSigningKeyManager()).toThrow('InvalidKeyAdminRole');
    process.env.GITHUB_COMMIT_SIGNING_KMS_WEB_ROLE_ARN = `arn:aws:iam::${ACCOUNT}:role/`;
    expect(() => createGitHubSigningKeyManager()).toThrow('InvalidKeyAdminRole');
    process.env.GITHUB_COMMIT_SIGNING_KMS_WEB_ROLE_ARN = `arn:aws:iam::${ACCOUNT}:role/team/admin`;
    expect(() => createGitHubSigningKeyManager()).not.toThrow();
    process.env.GITHUB_COMMIT_SIGNING_KMS_WEB_ROLE_ARN = ROLE_ARN;
    mockToken.mockRejectedValueOnce(new Error('private claims'));
    const fetch = jest.fn();
    await expect(createGitHubSigningKeyManager({ fetch }).createKey()).rejects.toMatchObject({
      code: 'OidcTokenUnavailable',
    });
    expect(fetch).not.toHaveBeenCalled();
  });

  it('keeps cleanup retryable on STS denial or malformed and expired credentials', async () => {
    const fetch = jest
      .fn()
      .mockResolvedValueOnce(new Response('private claims', { status: 403 }))
      .mockResolvedValueOnce(new Response('invalid'))
      .mockResolvedValueOnce(new Response(assumeRoleXml().replace('2099', '2000')));
    const manager = createGitHubSigningKeyManager({ fetch });
    for (const code of [
      'WebIdentityRejected',
      'WebIdentityExchangeFailed',
      'InvalidCredentialsResponse',
    ]) {
      await expect(manager.scheduleKeyDeletion(KEY_ARN)).rejects.toMatchObject({ code });
    }
    expect(mockToken).toHaveBeenCalledTimes(3);
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it('shares a session within a cleanup batch and renews before expiration', async () => {
    const { calls, fetch } = makeFetch(() => ({}));
    const manager = createGitHubSigningKeyManager({ fetch });
    await manager.scheduleKeyDeletion(KEY_ARN);
    await manager.scheduleKeyDeletion(KEY_ARN);
    const now = jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 850_000);
    try {
      await manager.scheduleKeyDeletion(KEY_ARN);
    } finally {
      now.mockRestore();
    }
    expect(mockToken).toHaveBeenCalledTimes(2);
    expect(calls.map(c => c.target)).toEqual([
      'sts',
      'TrentService.ScheduleKeyDeletion',
      'TrentService.ScheduleKeyDeletion',
      'sts',
      'TrentService.ScheduleKeyDeletion',
    ]);
  });

  it('reuses a cached STS session across manager instances with custom fetch binding', async () => {
    const first = makeFetch(() => ({}));
    const second = makeFetch(() => ({}));
    await createGitHubSigningKeyManager({ fetch: first.fetch }).scheduleKeyDeletion(KEY_ARN);
    await createGitHubSigningKeyManager({ fetch: second.fetch }).scheduleKeyDeletion(KEY_ARN);
    expect(mockToken).toHaveBeenCalledTimes(1);
    expect(first.calls.map(call => call.target)).toEqual([
      'sts',
      'TrentService.ScheduleKeyDeletion',
    ]);
    expect(second.calls.map(call => call.target)).toEqual(['TrentService.ScheduleKeyDeletion']);
  });

  it('deduplicates concurrent STS exchanges for the same role', async () => {
    const { calls, fetch } = makeFetch(() => ({}));
    await Promise.all([
      createGitHubSigningKeyManager({ fetch }).scheduleKeyDeletion(KEY_ARN),
      createGitHubSigningKeyManager({ fetch }).scheduleKeyDeletion(KEY_ARN),
    ]);
    expect(mockToken).toHaveBeenCalledTimes(1);
    expect(calls.map(call => call.target)).toEqual([
      'sts',
      'TrentService.ScheduleKeyDeletion',
      'TrentService.ScheduleKeyDeletion',
    ]);
  });

  it('invalidates cached sessions on explicit cache clear', async () => {
    const first = makeFetch(() => ({}));
    await createGitHubSigningKeyManager({ fetch: first.fetch }).scheduleKeyDeletion(KEY_ARN);
    clearGitHubSigningKeySessionCache();
    const second = makeFetch(() => ({}));
    await createGitHubSigningKeyManager({ fetch: second.fetch }).scheduleKeyDeletion(KEY_ARN);
    expect(mockToken).toHaveBeenCalledTimes(2);
    expect(second.calls.map(call => call.target)).toEqual([
      'sts',
      'TrentService.ScheduleKeyDeletion',
    ]);
  });

  it('evicts a cached session after KMS rejects its STS token', async () => {
    const expired = makeFetch(() =>
      Response.json({ __type: 'ExpiredTokenException' }, { status: 400 })
    );
    await expect(
      createGitHubSigningKeyManager({ fetch: expired.fetch }).scheduleKeyDeletion(KEY_ARN)
    ).rejects.toMatchObject({ code: 'ExpiredTokenException' });
    const fresh = makeFetch(() => ({}));
    await createGitHubSigningKeyManager({ fetch: fresh.fetch }).scheduleKeyDeletion(KEY_ARN);
    expect(mockToken).toHaveBeenCalledTimes(2);
    expect(fresh.calls.map(call => call.target)).toEqual([
      'sts',
      'TrentService.ScheduleKeyDeletion',
    ]);
  });

  it('retries an unconfigured cleanup through the scheduled handler with a fresh identity', async () => {
    const request = new Request('https://example.com/', {
      headers: { authorization: 'Bearer cron-test' },
    });
    const { calls, fetch } = makeFetch(() => ({}));
    const transport = jest.spyOn(globalThis, 'fetch').mockImplementation(async input => {
      if (!(input instanceof Request)) throw new Error('expected Request');
      return fetch(input);
    });
    const key = eq(github_signing_key_cleanups.kms_key_arn, KEY_ARN);
    const due = new Date(0).toISOString();
    try {
      await db
        .insert(github_signing_key_cleanups)
        .values({ kms_key_arn: KEY_ARN, reason: 'removed', next_attempt_at: due });
      delete process.env.GITHUB_COMMIT_SIGNING_KMS_WEB_ROLE_ARN;
      await expect((await GET(request)).json()).resolves.toMatchObject({ summary: { failed: 1 } });
      const [row] = await db.select().from(github_signing_key_cleanups).where(key);
      expect(row.attempts).toBe(1);
      expect(Date.parse(row.next_attempt_at)).toBeGreaterThan(Date.now());
      expect(mockToken).not.toHaveBeenCalled();
      process.env.GITHUB_COMMIT_SIGNING_KMS_WEB_ROLE_ARN = ROLE_ARN;
      await db.update(github_signing_key_cleanups).set({ next_attempt_at: due }).where(key);
      await expect((await GET(request)).json()).resolves.toMatchObject({
        summary: { scheduled: 1 },
      });
      expect(calls.map(call => call.target)).toEqual(['sts', 'TrentService.ScheduleKeyDeletion']);
      expect(calls[1].body).toEqual({ KeyId: KEY_ARN, PendingWindowInDays: 7 });
      await expect(db.select().from(github_signing_key_cleanups).where(key)).resolves.toEqual([]);
    } finally {
      transport.mockRestore();
      await db.delete(github_signing_key_cleanups).where(key);
    }
  });

  it('creates a tagged Ed25519 key when explicitly requested and returns only the ARN and SSH public key', async () => {
    const { calls, fetch } = makeFetch((target, body) => {
      if (target === 'TrentService.CreateKey') {
        expect(body).toMatchObject({
          KeySpec: 'ECC_NIST_EDWARDS25519',
          KeyUsage: 'SIGN_VERIFY',
          Origin: 'AWS_KMS',
          Tags: [
            { TagKey: 'kilo:service', TagValue: 'git-token-service' },
            { TagKey: 'kilo:purpose', TagValue: 'github-commit-signing' },
          ],
        });
        return {
          KeyMetadata: {
            KeyId: KEY_ARN.slice(-36),
            Arn: KEY_ARN,
            KeySpec: 'ECC_NIST_EDWARDS25519',
            KeyUsage: 'SIGN_VERIFY',
            Enabled: true,
          },
        };
      }
      if (target === 'TrentService.GetPublicKey') {
        return {
          KeyId: KEY_ARN,
          PublicKey: publicDer.toString('base64'),
          KeySpec: 'ECC_NIST_EDWARDS25519',
          KeyUsage: 'SIGN_VERIFY',
          SigningAlgorithms: ['ED25519_SHA_512'],
        };
      }
      throw new Error(`unexpected target ${target}`);
    });
    const manager = createGitHubSigningKeyManager({ fetch, keySpec: 'ECC_NIST_EDWARDS25519' });
    const created = await manager.createKey();
    expect(created).toEqual({
      keyArn: KEY_ARN,
      publicKey: await sshEd25519PublicKeyFromSpkiDer(new Uint8Array(publicDer)),
    });
    expect(JSON.stringify(created)).not.toContain('synthetic');
    expect(calls.map(call => call.target)).toEqual([
      'sts',
      'TrentService.CreateKey',
      'TrentService.GetPublicKey',
    ]);
  });

  it('creates a P-384 key by default and rejects a different SPKI curve', async () => {
    const ec = generateKeyPairSync('ec', { namedCurve: 'secp384r1' });
    let der = ec.publicKey.export({ type: 'spki', format: 'der' });
    const { calls, fetch } = makeFetch(target => {
      if (target === 'TrentService.CreateKey') {
        return {
          KeyMetadata: {
            KeyId: KEY_ARN.slice(-36),
            Arn: KEY_ARN,
            KeySpec: 'ECC_NIST_P384',
            KeyUsage: 'SIGN_VERIFY',
            Enabled: true,
          },
        };
      }
      if (target === 'TrentService.GetPublicKey') {
        return {
          KeyId: KEY_ARN,
          PublicKey: der.toString('base64'),
          KeySpec: 'ECC_NIST_P384',
          KeyUsage: 'SIGN_VERIFY',
          SigningAlgorithms: ['ECDSA_SHA_384'],
        };
      }
      throw new Error(`unexpected target ${target}`);
    });
    const manager = createGitHubSigningKeyManager({ fetch });
    const created = await manager.createKey();
    expect(calls[1].body).toMatchObject({
      KeySpec: 'ECC_NIST_P384',
      KeyUsage: 'SIGN_VERIFY',
      Origin: 'AWS_KMS',
    });
    expect(created.keyArn).toBe(KEY_ARN);
    const parsed = await parseOpenSshP384PublicKey(created.publicKey);
    expect(Buffer.from(parsed.point)).toEqual(der.subarray(-97));
    der = generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).publicKey.export({
      type: 'spki',
      format: 'der',
    });
    await expect(manager.createKey()).rejects.toMatchObject({
      code: 'KmsRequestFailed',
      unregisteredKeyArn: KEY_ARN,
    });
  });

  it('treats only confirmed missing keys as terminal', async () => {
    const notFound = makeFetch(
      () =>
        new Response(JSON.stringify({ __type: 'NotFoundException' }), {
          status: 400,
          headers: { 'content-type': 'application/x-amz-json-1.1' },
        })
    );
    const notFoundManager = createGitHubSigningKeyManager({ fetch: notFound.fetch });
    await expect(notFoundManager.scheduleKeyDeletion(KEY_ARN)).resolves.toBe('already_unavailable');

    const denied = makeFetch(
      () =>
        new Response(JSON.stringify({ __type: 'AccessDeniedException' }), {
          status: 400,
          headers: { 'content-type': 'application/x-amz-json-1.1' },
        })
    );
    const deniedManager = createGitHubSigningKeyManager({ fetch: denied.fetch });
    const error = await deniedManager.scheduleKeyDeletion(KEY_ARN).catch(value => value);
    expect(error).toBeInstanceOf(GitHubSigningKeyKmsError);
    expect((error as GitHubSigningKeyKmsError).code).toBe('AccessDeniedException');
    const invalidState = makeFetch(() =>
      Response.json({ __type: 'KMSInvalidStateException' }, { status: 400 })
    );
    const invalidStateManager = createGitHubSigningKeyManager({ fetch: invalidState.fetch });
    await expect(invalidStateManager.scheduleKeyDeletion(KEY_ARN)).rejects.toMatchObject({
      code: 'KMSInvalidStateException',
    });
  });

  it('returns the unused key reference to the caller if public-key retrieval fails', async () => {
    const { calls, fetch } = makeFetch(target => {
      if (target === 'TrentService.CreateKey') {
        return {
          KeyMetadata: {
            KeyId: KEY_ARN.slice(-36),
            Arn: KEY_ARN,
            KeySpec: 'ECC_NIST_P384',
            KeyUsage: 'SIGN_VERIFY',
            Enabled: true,
          },
        };
      }
      return Response.json({ __type: 'AccessDeniedException' }, { status: 400 });
    });
    const manager = createGitHubSigningKeyManager({ fetch });
    await expect(manager.createKey()).rejects.toMatchObject({
      code: 'AccessDeniedException',
      unregisteredKeyArn: KEY_ARN,
    });
    expect(calls.map(call => call.target)).toEqual([
      'sts',
      'TrentService.CreateKey',
      'TrentService.GetPublicKey',
    ]);
  });

  it('rejects a KMS key ARN outside the configured account and region', async () => {
    const { fetch } = makeFetch(() => {
      throw new Error('KMS must not be called');
    });
    const manager = createGitHubSigningKeyManager({ fetch });
    await expect(
      manager.scheduleKeyDeletion(
        'arn:aws:kms:us-east-1:999988887777:key/11111111-2222-4333-8444-555555555555'
      )
    ).rejects.toMatchObject({ code: 'KmsKeyNotAllowed' });
    await expect(
      manager.scheduleKeyDeletion(KEY_ARN.replace(REGION, 'eu-west-1'))
    ).rejects.toMatchObject({ code: 'KmsKeyNotAllowed' });
    expect(fetch).not.toHaveBeenCalled();
  });
});
