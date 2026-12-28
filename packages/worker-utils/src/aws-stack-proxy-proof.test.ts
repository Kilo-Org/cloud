import { AwsV4Signer } from 'aws4fetch';
import { describe, expect, it, vi } from 'vitest';
import {
  AwsStackProxyProofError,
  createAwsStackProxyProof,
  verifyAwsStackProxyProof,
} from './aws-stack-proxy-proof';
import {
  AWS_STACK_PROXY_MAX_GRAPHQL_BODY_BASE64_CHARS,
  awsStackProxyGrantSchema,
  awsStackProxyMessageSchema,
  awsStackProxyWorkerMessageSchema,
} from './aws-stack-proxy';

const credentials = {
  accessKeyId: 'ASIATEST000000000000',
  secretAccessKey: 'test-secret',
  sessionToken: 'dGVzdC1zZXNzaW9uLXRva2Vu',
};
const installationId = '00000000-0000-4000-8000-000000000000';
const accountId = '123456789012';
const nonce = 'n'.repeat(43);
const now = () => Date.UTC(2026, 0, 2, 3, 4, 5);
const proxyArn = `arn:aws:sts::${accountId}:assumed-role/kilo-proxy-${installationId}/i-0123456789abcdef0`;

/** Accepts only a request that matches what the proxy signed, as STS does. */
function fakeSts(arn = proxyArn) {
  return vi.fn(async (request: Request) => {
    expect(request.url).toBe('https://sts.us-east-1.amazonaws.com/');
    const body = await request.text();
    const expected = await new AwsV4Signer({
      method: request.method,
      url: request.url,
      headers: {
        'content-type': request.headers.get('content-type') ?? '',
        'x-kilo-proxy-nonce': request.headers.get('x-kilo-proxy-nonce') ?? '',
      },
      body,
      accessKeyId: credentials.accessKeyId,
      secretAccessKey: credentials.secretAccessKey,
      sessionToken: request.headers.get('x-amz-security-token') ?? '',
      service: 'sts',
      region: 'us-east-1',
      datetime: request.headers.get('x-amz-date') ?? '',
    }).sign();
    if (expected.headers.get('authorization') !== request.headers.get('authorization'))
      return new Response('<Error><Code>SignatureDoesNotMatch</Code></Error>', { status: 403 });
    return new Response(
      `<GetCallerIdentityResponse><GetCallerIdentityResult><Arn>${arn}</Arn><Account>${accountId}</Account></GetCallerIdentityResult></GetCallerIdentityResponse>`
    );
  });
}

async function verify(proof: unknown, fetch = fakeSts(), at = now) {
  return verifyAwsStackProxyProof({
    proof,
    nonce,
    region: 'us-east-1',
    accountId,
    installationId,
    fetch,
    now: at,
  });
}

async function failure(promise: Promise<unknown>) {
  const error = await promise.catch((caught: unknown) => caught);
  expect(error).toBeInstanceOf(AwsStackProxyProofError);
  return (error as AwsStackProxyProofError).code;
}

describe('AWS stack proxy proof', () => {
  it('accepts the stack proxy role session of an instance', async () => {
    const proof = await createAwsStackProxyProof({ credentials, region: 'us-east-1', nonce, now });
    const fetch = fakeSts();
    await expect(verify(proof, fetch)).resolves.toEqual({ instanceId: 'i-0123456789abcdef0' });
    expect(fetch).toHaveBeenCalledOnce();
  });

  it('rejects a tampered signature, another role and another account', async () => {
    const proof = await createAwsStackProxyProof({ credentials, region: 'us-east-1', nonce, now });
    const tampered = {
      ...proof,
      authorization: proof.authorization.replace(/.$/, c => (c === '0' ? '1' : '0')),
    };
    expect(await failure(verify(tampered))).toBe('rejected');
    const controller = `arn:aws:sts::${accountId}:assumed-role/kilo-controller-${installationId}/i-0123456789abcdef0`;
    expect(await failure(verify(proof, fakeSts(controller)))).toBe('unexpected_identity');
    const otherAccount = proxyArn.replace(accountId, '210987654321');
    expect(await failure(verify(proof, fakeSts(otherAccount)))).toBe('unexpected_identity');
  });

  it('preserves the proof failure when cancelling a rejected response body rejects', async () => {
    const proof = await createAwsStackProxyProof({ credentials, region: 'us-east-1', nonce, now });
    const failureCode = await failure(
      verifyAwsStackProxyProof({
        proof,
        nonce,
        region: 'us-east-1',
        accountId,
        installationId,
        now,
        fetch: async () =>
          new Response(
            new ReadableStream({
              cancel: async () => {
                throw new Error('cancel failed');
              },
            }),
            { status: 403 }
          ),
      })
    );
    expect(failureCode).toBe('rejected');
  });

  it('rejects another nonce, an old proof and missing signed headers without calling STS', async () => {
    const proof = await createAwsStackProxyProof({ credentials, region: 'us-east-1', nonce, now });
    const fetch = fakeSts();
    const other = await createAwsStackProxyProof({
      credentials,
      region: 'us-east-1',
      nonce: 'm'.repeat(43),
      now,
    });
    expect(await failure(verify(other, fetch))).toBe('nonce_mismatch');
    expect(await failure(verify(proof, fetch, () => now() + 10 * 60_000))).toBe('stale');
    const unsignedNonce = {
      ...proof,
      authorization: proof.authorization.replace(
        /SignedHeaders=[^,]+/,
        'SignedHeaders=host;x-amz-date;x-amz-security-token'
      ),
    };
    expect(await failure(verify(unsignedNonce, fetch))).toBe('malformed');
    expect(await failure(verify({ ...proof, url: 'https://attacker.example/' }, fetch))).toBe(
      'malformed'
    );
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe('AWS stack proxy link messages', () => {
  const grant = {
    address: '10.0.1.20',
    instanceId: 'i-0123456789abcdef0',
    sandboxId: 'sbx_test',
    allocationId: '11111111-1111-4111-8111-111111111111',
    allocationRef: 'allocation-1',
    audit: true,
    interceptedHosts: ['github.com'],
  };

  it('accepts a grant only for an IPv4 address and standard SCM interception', () => {
    expect(awsStackProxyGrantSchema.safeParse(grant).success).toBe(true);
    expect(
      awsStackProxyGrantSchema.safeParse({ ...grant, address: '::ffff:10.0.1.20' }).success
    ).toBe(false);
    expect(
      awsStackProxyGrantSchema.safeParse({ ...grant, interceptedHosts: ['example.com'] }).success
    ).toBe(false);
  });

  it('bounds the freshness a Worker message can grant', () => {
    const renew = { type: 'renew', freshForMs: 30_000 };
    expect(awsStackProxyWorkerMessageSchema.safeParse(renew).success).toBe(true);
    expect(
      awsStackProxyWorkerMessageSchema.safeParse({ ...renew, freshForMs: 60_000 }).success
    ).toBe(false);
  });

  it('sends only credential headers of an SCM request to the Worker', () => {
    const scm = {
      type: 'scm',
      id: crypto.randomUUID(),
      sandboxId: 'sbx_test',
      allocationId: grant.allocationId,
      method: 'POST',
      url: 'https://github.com/o/r.git/git-upload-pack',
      headers: [['authorization', 'Basic eDp5']],
    };
    expect(awsStackProxyMessageSchema.safeParse(scm).success).toBe(true);
    for (const headers of [[['cookie', 'a=b']], [['authorization', 'a\r\nb: c']]])
      expect(awsStackProxyMessageSchema.safeParse({ ...scm, headers }).success).toBe(false);
    expect(
      awsStackProxyMessageSchema.safeParse({ ...scm, url: 'http://github.com/o/r' }).success
    ).toBe(false);
  });

  it('carries a bounded GitHub GraphQL body and rejects a malformed or oversized one', () => {
    const scm = {
      type: 'scm',
      id: crypto.randomUUID(),
      sandboxId: 'sbx_test',
      allocationId: grant.allocationId,
      method: 'POST',
      url: 'https://api.github.com/graphql',
      headers: [['authorization', 'Bearer placeholder']],
      body: { contentType: 'application/json', base64: 'e30=' },
    };
    expect(awsStackProxyMessageSchema.safeParse(scm).success).toBe(true);
    expect(
      awsStackProxyMessageSchema.safeParse({
        ...scm,
        body: { ...scm.body, extra: 'field' },
      }).success
    ).toBe(false);
    expect(
      awsStackProxyMessageSchema.safeParse({
        ...scm,
        body: { ...scm.body, contentType: 'application/json\r\nx-kilo: value' },
      }).success
    ).toBe(false);
    expect(
      awsStackProxyMessageSchema.safeParse({
        ...scm,
        body: {
          ...scm.body,
          base64: 'a'.repeat(AWS_STACK_PROXY_MAX_GRAPHQL_BODY_BASE64_CHARS + 1),
        },
      }).success
    ).toBe(false);
  });
});
