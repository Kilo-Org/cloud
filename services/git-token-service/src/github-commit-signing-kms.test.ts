import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import {
  buildGitCommitSshSigPreimage,
  sshEd25519PublicKeyFromSpkiDer,
  sshP384PublicKeyFromSpkiDer,
  verifyGitCommitSshSig,
} from '@kilocode/encryption/ssh-signing';
import { createGitHubCommitSignerFromEnv } from './github-commit-signing-kms.js';

const ACCOUNT = '111122223333';
const KEY_ARN = `arn:aws:kms:us-east-1:${ACCOUNT}:key/11111111-2222-4333-8444-555555555555`;
const pair = generateKeyPairSync('ed25519');
const commitBytes = new TextEncoder().encode(
  'tree 0123456789abcdef0123456789abcdef01234567\n\nbody\n'
);
const publicKey = await sshEd25519PublicKeyFromSpkiDer(
  pair.publicKey.export({ type: 'spki', format: 'der' })
);
const input = { keyArn: KEY_ARN, publicKey, commitBytes };

function signer(fetch: AwsCredentialBinding['fetch']) {
  return createGitHubCommitSignerFromEnv({
    GITHUB_COMMIT_SIGNING_KMS: { fetch },
    GITHUB_COMMIT_SIGNING_KMS_ACCOUNT_ID: ACCOUNT,
    GITHUB_COMMIT_SIGNING_KMS_REGION: 'us-east-1',
  });
}

describe('Cloudflare AWS binding for commit signing', () => {
  it('sends only the hashed Sign request through the binding and verifies the result', async () => {
    const requests: Request[] = [];
    const service = signer(async request => {
      if (!(request instanceof Request)) throw new Error('expected a request');
      requests.push(request.clone());
      const { Message } = await request.json<{ Message: string }>();
      return Response.json({
        KeyId: KEY_ARN,
        Signature: sign(null, Buffer.from(Message, 'base64'), pair.privateKey).toString('base64'),
        SigningAlgorithm: 'ED25519_SHA_512',
      });
    });
    expect(await service.signCommit(input)).toContain('-----BEGIN SSH SIGNATURE-----');
    expect(requests).toHaveLength(1);
    const [request] = requests;
    expect(request.url).toBe('https://kms.us-east-1.amazonaws.com/');
    expect(request.method).toBe('POST');
    expect(request.redirect).toBe('manual');
    expect(request.headers.get('x-amz-target')).toBe('TrentService.Sign');
    expect(request.headers.has('authorization')).toBe(false);
    expect(request.headers.has('x-amz-security-token')).toBe(false);
    const body = await request.text();
    expect(request.headers.get('x-amz-content-sha256')).toBe(
      createHash('sha256').update(body).digest('hex')
    );
    expect(JSON.parse(body)).toEqual({
      KeyId: KEY_ARN,
      Message: Buffer.from(await buildGitCommitSshSigPreimage(commitBytes)).toString('base64'),
      MessageType: 'RAW',
      SigningAlgorithm: 'ED25519_SHA_512',
    });
  });

  it('routes a stored P-384 key to ECDSA_SHA_384 over the RAW preimage and verifies DER', async () => {
    const ec = generateKeyPairSync('ec', { namedCurve: 'secp384r1' });
    const ecKey = await sshP384PublicKeyFromSpkiDer(
      ec.publicKey.export({ type: 'spki', format: 'der' })
    );
    const requests: unknown[] = [];
    const service = signer(async request => {
      if (!(request instanceof Request)) throw new Error('expected a request');
      const body = await request.json<{ Message: string }>();
      requests.push(body);
      return Response.json({
        KeyId: KEY_ARN,
        Signature: sign('sha384', Buffer.from(body.Message, 'base64'), ec.privateKey).toString(
          'base64'
        ),
        SigningAlgorithm: 'ECDSA_SHA_384',
      });
    });
    const armor = await service.signCommit({ ...input, publicKey: ecKey });
    expect(await verifyGitCommitSshSig(ecKey, commitBytes, armor)).toBe(true);
    expect(requests).toEqual([
      {
        KeyId: KEY_ARN,
        Message: Buffer.from(await buildGitCommitSshSigPreimage(commitBytes)).toString('base64'),
        MessageType: 'RAW',
        SigningAlgorithm: 'ECDSA_SHA_384',
      },
    ]);
    const other = generateKeyPairSync('ec', { namedCurve: 'secp384r1' });
    const wrongKey = await sshP384PublicKeyFromSpkiDer(
      other.publicKey.export({ type: 'spki', format: 'der' })
    );
    await expect(service.signCommit({ ...input, publicKey: wrongKey })).rejects.toMatchObject({
      reason: 'key_mismatch',
      errorCode: 'KmsKeyMismatch',
    });
  });

  it.each([
    'ecdsa-sha2-nistp384 AAAA',
    publicKey.replace('ssh-ed25519', 'ecdsa-sha2-nistp384'),
    publicKey.replace('ssh-ed25519', 'ssh-rsa'),
  ])('refuses invalid key %s before federation', async invalid => {
    const fetch = vi.fn();
    await expect(signer(fetch).signCommit({ ...input, publicKey: invalid })).rejects.toMatchObject({
      reason: 'key_unavailable',
      errorCode: 'InvalidPublicKey',
    });
    expect(fetch).not.toHaveBeenCalled();
  });

  it('fails closed without a binding', () => {
    expect(() => createGitHubCommitSignerFromEnv({})).toThrow('signing_unavailable');
  });

  it.each(['', '   ', 'invalid-region'])('rejects invalid region %j at setup', region => {
    expect(() =>
      createGitHubCommitSignerFromEnv({
        GITHUB_COMMIT_SIGNING_KMS: { fetch: vi.fn() },
        GITHUB_COMMIT_SIGNING_KMS_ACCOUNT_ID: ACCOUNT,
        GITHUB_COMMIT_SIGNING_KMS_REGION: region,
      })
    ).toThrow(
      expect.objectContaining({
        reason: 'signing_unavailable',
        errorCode: 'KmsConfigurationUnavailable',
      })
    );
  });

  it('trims the configured account and region before checking key scope', async () => {
    const service = createGitHubCommitSignerFromEnv({
      GITHUB_COMMIT_SIGNING_KMS: {
        fetch: async () => Response.json({ __type: 'DisabledException' }, { status: 400 }),
      },
      GITHUB_COMMIT_SIGNING_KMS_ACCOUNT_ID: ` ${ACCOUNT} `,
      GITHUB_COMMIT_SIGNING_KMS_REGION: 'us-east-1\n',
    });
    await expect(service.signCommit(input)).rejects.toMatchObject({
      errorCode: 'DisabledException',
    });
  });

  it.each([
    KEY_ARN.replace(ACCOUNT, '999988887777'),
    KEY_ARN.replace('us-east-1', 'eu-west-1'),
    'alias/key',
  ])('refuses out-of-scope key %s before federation', async keyArn => {
    const fetch = vi.fn();
    await expect(signer(fetch).signCommit({ ...input, keyArn })).rejects.toMatchObject({
      reason: 'key_unavailable',
    });
    expect(fetch).not.toHaveBeenCalled();
  });

  it('discards claims in binding failures', async () => {
    const error = await signer(async () => {
      throw new Error('aws_assume_role_denied private-claims');
    })
      .signCommit(input)
      .catch((value: unknown) => value);
    expect(error).toMatchObject({
      reason: 'signing_unavailable',
      errorCode: 'FederatedFetchFailed',
    });
    expect(String(error)).not.toContain('private-claims');
    expect(JSON.stringify(error)).not.toContain('private-claims');
  });

  it.each([
    ['DisabledException', 'key_unavailable'],
    ['AccessDeniedException', 'signing_unavailable'],
  ])('maps %s without including provider messages', async (code, reason) => {
    const service = signer(async () =>
      Response.json({ __type: code, message: 'private' }, { status: 400 })
    );
    const error = await service.signCommit(input).catch((value: unknown) => value);
    expect(error).toMatchObject({ reason, errorCode: code });
    expect(String(error)).not.toContain('private');
    expect(JSON.stringify(error)).not.toContain('private');
  });
});
