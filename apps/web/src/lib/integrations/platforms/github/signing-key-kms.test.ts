import { generateKeyPairSync } from 'node:crypto';
import { sshEd25519PublicKeyFromSpkiDer } from '@kilocode/encryption/ssh-signing';
import { GitHubSigningKeyKmsError, createGitHubSigningKeyManager } from './signing-key-kms';

const ACCOUNT = '111122223333';
const REGION = 'us-east-1';
const KEY_ARN = `arn:aws:kms:${REGION}:${ACCOUNT}:key/11111111-2222-4333-8444-555555555555`;
const ROLE_ARN = `arn:aws:iam::${ACCOUNT}:role/kilo-test-signing-key-admin`;

const mockReadServerSecrets = jest.fn(async () => [
  JSON.stringify({
    accessKeyId: 'TESTACCESSKEY000001',
    secretAccessKey: 'synthetic-secret',
  }),
  ROLE_ARN,
]);
const mockGetEnvVariable = jest.fn((name: string) =>
  name === 'GITHUB_COMMIT_SIGNING_KMS_REGION' ? REGION : undefined
);

jest.mock('@kilocode/web-shared/lib/server-secret', () => ({
  readServerSecrets: () => mockReadServerSecrets(),
}));

jest.mock('@kilocode/web-shared/lib/dotenvx', () => ({
  getEnvVariable: (name: string) => mockGetEnvVariable(name),
}));

const pair = generateKeyPairSync('ed25519');
const publicDer = pair.publicKey.export({ type: 'spki', format: 'der' });

function assumeRoleXml() {
  return `<AssumeRoleResponse xmlns="https://sts.amazonaws.com/doc/2011-06-15/"><AssumeRoleResult><Credentials><AccessKeyId>ASIASESSIONEXAMPLE01</AccessKeyId><SecretAccessKey>syntheticsessionsecret</SecretAccessKey><SessionToken>syntheticsessiontoken</SessionToken><Expiration>2099-01-01T00:00:00Z</Expiration></Credentials></AssumeRoleResult></AssumeRoleResponse>`;
}

function makeFetch(
  handler: (target: string, body: Record<string, unknown>) => Response | Record<string, unknown>
) {
  const calls: Array<{ target: string; body: Record<string, unknown> }> = [];
  const fetch = jest.fn(async (request: Request) => {
    if (request.url.startsWith('https://sts.')) {
      calls.push({ target: 'sts', body: {} });
      return new Response(assumeRoleXml(), { status: 200 });
    }
    const target = request.headers.get('x-amz-target') ?? '';
    const body = JSON.parse(await request.text()) as Record<string, unknown>;
    calls.push({ target, body });
    const result = handler(target, body);
    return result instanceof Response ? result : Response.json(result);
  });
  return { calls, fetch: fetch as unknown as (request: Request) => Promise<Response> };
}

afterEach(() => {
  jest.clearAllMocks();
});

describe('Web KMS signing key manager (simulated STS and KMS)', () => {
  it('creates a tagged Ed25519 key and returns only the ARN and SSH public key', async () => {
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
    const manager = createGitHubSigningKeyManager({ fetch });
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
            KeySpec: 'ECC_NIST_EDWARDS25519',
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
  });
});
