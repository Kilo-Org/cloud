import { describe, expect, it, vi } from 'vitest';
import { AwsRequestError, type AwsCredentials } from './aws-client';
import { createAwsKmsClient, parseKmsKeyArn } from './aws-kms';

type AwsKmsResponse = Record<string, unknown>;

const REGION = 'us-east-1';
const ACCOUNT = '111122223333';
const KEY_ARN = `arn:aws:kms:${REGION}:${ACCOUNT}:key/11111111-2222-4333-8444-555555555555`;
const CREDENTIALS: AwsCredentials = {
  accessKeyId: 'TESTACCESSKEY000004',
  secretAccessKey: 'synthetic-secret-value',
};

function recordingFetch(
  respond: (operation: string, body: Record<string, unknown>) => AwsKmsResponse | Response
) {
  const calls: Array<{ operation: string; body: Record<string, unknown>; url: string }> = [];
  const fetch = async (request: Request): Promise<Response> => {
    const operation = (request.headers.get('x-amz-target') ?? '').replace('TrentService.', '');
    const text = await request.text();
    const body = JSON.parse(text) as Record<string, unknown>;
    calls.push({ operation, body, url: request.url });
    const result = respond(operation, body);
    return result instanceof Response ? result : Response.json(result);
  };
  return { calls, fetch };
}

describe('parseKmsKeyArn', () => {
  it('extracts region, account and key id and rejects aliases/foreign shapes', () => {
    expect(parseKmsKeyArn(KEY_ARN)).toEqual({
      region: REGION,
      accountId: ACCOUNT,
      keyId: '11111111-2222-4333-8444-555555555555',
    });
    expect(() => parseKmsKeyArn(`arn:aws:kms:${REGION}:${ACCOUNT}:alias/kilo`)).toThrow(
      AwsRequestError
    );
    expect(() => parseKmsKeyArn(`arn:aws:kms:${REGION}:${ACCOUNT}:key/not-a-uuid`)).toThrow(
      AwsRequestError
    );
    expect(() =>
      parseKmsKeyArn(`arn:aws-us-gov:kms:${REGION}:${ACCOUNT}:key/${KEY_ARN.slice(-36)}`)
    ).toThrow(AwsRequestError);
  });
});

describe('createAwsKmsClient (simulated KMS responses)', () => {
  it('discards identity claims when the federated binding throws', async () => {
    const client = createAwsKmsClient({
      federatedFetch: async () => {
        throw Object.assign(new Error('private-claims'), { claims: 'private-claims' });
      },
    });
    const error = await client
      .signEd25519(KEY_ARN, new Uint8Array([1]))
      .catch((value: unknown) => value);
    expect(error).toBeInstanceOf(AwsRequestError);
    expect(error).toMatchObject({ status: 0, code: 'FederatedFetchFailed' });
    expect(String(error)).not.toContain('private-claims');
    expect(JSON.stringify(error)).not.toContain('private-claims');
  });

  it('signs the raw SSHSIG preimage with ED25519_SHA_512 and RAW', async () => {
    const signature = new Uint8Array(64).fill(7);
    const { calls, fetch } = recordingFetch((operation, body) => {
      expect(operation).toBe('Sign');
      expect(body).toEqual({
        KeyId: KEY_ARN,
        Message: Buffer.from([1, 2, 3]).toString('base64'),
        MessageType: 'RAW',
        SigningAlgorithm: 'ED25519_SHA_512',
      });
      return {
        KeyId: KEY_ARN,
        Signature: Buffer.from(signature).toString('base64'),
        SigningAlgorithm: 'ED25519_SHA_512',
      };
    });
    const client = createAwsKmsClient({ credentials: CREDENTIALS, fetch });
    await expect(client.signEd25519(KEY_ARN, new Uint8Array([1, 2, 3]))).resolves.toEqual(
      signature
    );
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe(`https://kms.${REGION}.amazonaws.com/`);
  });

  it.each([
    [{ SigningAlgorithm: 'ED25519_SHA_512' }, 'KmsAlgorithmMismatch'],
    [{ KeyId: KEY_ARN.replace(ACCOUNT, '999988887777') }, 'KmsKeyMismatch'],
    [{ Signature: Buffer.alloc(105).toString('base64') }, 'InvalidKmsResponse'],
    [{ Signature: Buffer.alloc(7).toString('base64') }, 'InvalidKmsResponse'],
  ] as const)('rejects mismatched P-384 Sign responses: %j', async (override, code) => {
    const { fetch } = recordingFetch(() => ({
      KeyId: KEY_ARN,
      SigningAlgorithm: 'ECDSA_SHA_384',
      Signature: Buffer.from('3006020101020101', 'hex').toString('base64'),
      ...override,
    }));
    const client = createAwsKmsClient({ credentials: CREDENTIALS, fetch });
    await expect(client.signP384(KEY_ARN, new Uint8Array([1]))).rejects.toMatchObject({ code });
  });

  it.each([
    [{ KeySpec: 'ECC_NIST_EDWARDS25519' }, 'KmsKeySpecMismatch'],
    [{ KeyUsage: 'KEY_AGREEMENT' }, 'KmsKeyUsageMismatch'],
    [{ SigningAlgorithms: ['ECDSA_SHA_256'] }, 'KmsAlgorithmMismatch'],
    [{ SigningAlgorithms: undefined }, 'KmsAlgorithmMismatch'],
  ] as const)('requires P-384 signing metadata: %j', async (override, code) => {
    const { fetch } = recordingFetch(() => ({
      KeyId: KEY_ARN,
      KeySpec: 'ECC_NIST_P384',
      KeyUsage: 'SIGN_VERIFY',
      SigningAlgorithms: ['ECDSA_SHA_384'],
      PublicKey: 'AQ==',
      ...override,
    }));
    const client = createAwsKmsClient({ credentials: CREDENTIALS, fetch });
    await expect(client.getSigningPublicKey('ECC_NIST_P384', KEY_ARN)).rejects.toMatchObject({
      code,
    });
  });

  it('rejects a response for another key, algorithm, or signature size', async () => {
    const responses: AwsKmsResponse[] = [
      {
        KeyId: `arn:aws:kms:${REGION}:${ACCOUNT}:key/99999999-2222-4333-8444-555555555555`,
        Signature: Buffer.alloc(64).toString('base64'),
        SigningAlgorithm: 'ED25519_SHA_512',
      },
      {
        KeyId: KEY_ARN,
        Signature: Buffer.alloc(64).toString('base64'),
        SigningAlgorithm: 'ED25519_PH_SHA_512',
      },
      {
        KeyId: KEY_ARN,
        Signature: Buffer.alloc(63).toString('base64'),
        SigningAlgorithm: 'ED25519_SHA_512',
      },
    ];
    for (const response of responses) {
      const client = createAwsKmsClient({
        credentials: CREDENTIALS,
        fetch: recordingFetch(() => response).fetch,
      });
      await expect(client.signEd25519(KEY_ARN, new Uint8Array([1]))).rejects.toBeInstanceOf(
        AwsRequestError
      );
    }
  });

  it('creates tagged Ed25519 signing keys and reads the public key', async () => {
    const publicDer = Buffer.from('302a300506032b6570032100' + '11'.repeat(32), 'hex');
    const { calls, fetch } = recordingFetch((operation, body) => {
      if (operation === 'CreateKey') {
        expect(body).toEqual({
          KeySpec: 'ECC_NIST_EDWARDS25519',
          KeyUsage: 'SIGN_VERIFY',
          Origin: 'AWS_KMS',
          Description: 'test',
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
      expect(operation).toBe('GetPublicKey');
      expect(body).toEqual({ KeyId: KEY_ARN });
      return {
        KeyId: KEY_ARN,
        PublicKey: publicDer.toString('base64'),
        KeySpec: 'ECC_NIST_EDWARDS25519',
        KeyUsage: 'SIGN_VERIFY',
        SigningAlgorithms: ['ED25519_SHA_512', 'ED25519_PH_SHA_512'],
      };
    });
    const client = createAwsKmsClient({ credentials: CREDENTIALS, fetch });
    await expect(
      client.createEd25519SigningKey({
        region: REGION,
        description: 'test',
        tags: [
          { TagKey: 'kilo:service', TagValue: 'git-token-service' },
          { TagKey: 'kilo:purpose', TagValue: 'github-commit-signing' },
        ],
      })
    ).resolves.toEqual({ keyArn: KEY_ARN, keyId: KEY_ARN.slice(-36) });
    await expect(client.getEd25519PublicKey(KEY_ARN)).resolves.toMatchObject({
      keyArn: KEY_ARN,
      keySpec: 'ECC_NIST_EDWARDS25519',
      keyUsage: 'SIGN_VERIFY',
    });
    expect(calls.map(call => call.operation)).toEqual(['CreateKey', 'GetPublicKey']);
  });

  it('passes a caller signal into the KMS Sign request so a shared deadline can abort it', async () => {
    const controller = new AbortController();
    let requestSignal: AbortSignal | undefined;
    const fetch = async (request: Request): Promise<Response> => {
      requestSignal = request.signal;
      return await new Promise<Response>((_, reject) => {
        request.signal.addEventListener('abort', () => reject(new Error('aborted')), {
          once: true,
        });
        controller.abort();
      });
    };
    const client = createAwsKmsClient({ credentials: CREDENTIALS, fetch });
    const pending = client.signEd25519(KEY_ARN, new Uint8Array([1]), {
      signal: controller.signal,
    });
    await expect(pending).rejects.toBeInstanceOf(AwsRequestError);
    expect(requestSignal?.aborted).toBe(true);
  });

  it('uses only the caller signal as the KMS deadline when one is supplied', async () => {
    using timeout = vi.spyOn(globalThis, 'setTimeout');
    const controller = new AbortController();
    const started = Promise.withResolvers<void>();
    const client = createAwsKmsClient({
      federatedFetch: async request => {
        started.resolve();
        return await new Promise<Response>((_, reject) => {
          request.signal.addEventListener('abort', () => reject(new Error('aborted')), {
            once: true,
          });
        });
      },
    });
    const pending = client.signEd25519(KEY_ARN, new Uint8Array([1]), {
      signal: controller.signal,
    });
    await started.promise;
    expect(timeout).not.toHaveBeenCalled();
    controller.abort();
    await expect(pending).rejects.toBeInstanceOf(AwsRequestError);
  });

  it('bounds KMS calls without a caller signal with the 10 second timeout', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const started = Promise.withResolvers<void>();
      const client = createAwsKmsClient({
        federatedFetch: async request => {
          started.resolve();
          return await new Promise<Response>((_, reject) => {
            request.signal.addEventListener('abort', () => reject(request.signal.reason), {
              once: true,
            });
          });
        },
      });
      const pending = client.signEd25519(KEY_ARN, new Uint8Array([1]));
      await started.promise;
      await vi.advanceTimersByTimeAsync(10_000 - 1);
      let settled = false;
      void pending.then(
        () => {
          settled = true;
        },
        () => {
          settled = true;
        }
      );
      await Promise.resolve();
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await expect(pending).rejects.toBeInstanceOf(AwsRequestError);
    } finally {
      vi.useRealTimers();
    }
  });

  it('schedules deletion and reports only bounded AWS error codes', async () => {
    const { calls, fetch } = recordingFetch((operation, body) => {
      expect(operation).toBe('ScheduleKeyDeletion');
      expect(body).toEqual({ KeyId: KEY_ARN, PendingWindowInDays: 7 });
      return new Response(
        JSON.stringify({ __type: 'NotFoundException', message: 'sensitive text' }),
        {
          status: 400,
          headers: { 'content-type': 'application/x-amz-json-1.1' },
        }
      );
    });
    const client = createAwsKmsClient({ credentials: CREDENTIALS, fetch });
    const error = await client.scheduleKeyDeletion(KEY_ARN).catch(value => value);
    expect(error).toBeInstanceOf(AwsRequestError);
    expect((error as AwsRequestError).code).toBe('NotFoundException');
    expect((error as Error).message).not.toContain('sensitive text');
    expect(calls).toHaveLength(1);
  });
});
