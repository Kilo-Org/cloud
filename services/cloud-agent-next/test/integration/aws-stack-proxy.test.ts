import { createHash, generateKeyPairSync } from 'node:crypto';
import { env, reset, runInDurableObject } from 'cloudflare:test';
import { encryptKeyedEnvelope, parseKeyedEnvelope } from '@kilocode/encryption';
import { awsEc2SetupEnvelope, type AwsEc2SetupIntent } from '@kilocode/worker-utils/aws-onboarding';
import {
  awsStackProxyWorkerMessageSchema,
  type AwsStackProxyGrant,
  type AwsStackProxyMessage,
  type AwsStackProxyWorkerMessage,
} from '@kilocode/worker-utils/aws-stack-proxy';
import { createAwsStackProxyProof } from '@kilocode/worker-utils/aws-stack-proxy-proof';
import { STANDARD_SCM_HOSTS } from '@kilocode/worker-utils/scm-capability-contract';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AwsStackProxy } from '../../src/aws-stack-proxy/aws-stack-proxy-do.js';
import { createAwsEc2SetupService } from '../../src/byoc/aws-ec2-setup.js';
import type { Env } from '../../src/types.js';
const namespace = (env as unknown as { AWS_STACK_PROXY: DurableObjectNamespace<AwsStackProxy> })
  .AWS_STACK_PROXY;
const stack = { region: 'us-east-1' as const, accountId: '123456789012' };
const credentials = {
  accessKeyId: 'ASIATEST000000000000',
  secretAccessKey: 'test-secret',
  sessionToken: 'dGVzdC1zZXNzaW9uLXRva2Vu',
};
const proxyInstanceId = 'i-0fedcba9876543210';

function grant(address = '10.84.1.20'): AwsStackProxyGrant {
  return {
    address,
    instanceId: 'i-0123456789abcdef0',
    sandboxId: 'sbx-stack-proxy-test',
    allocationId: crypto.randomUUID(),
    allocationRef: 'aws-ec2/test',
    audit: false,
    interceptedHosts: [...STANDARD_SCM_HOSTS],
  };
}

/** STS answers with the stack proxy's assumed role for the installation under test. */
function stubSts(installationId: string, status = 200) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () =>
      status === 200
        ? new Response(
            `<GetCallerIdentityResponse><GetCallerIdentityResult><Arn>arn:aws:sts::${stack.accountId}:assumed-role/kilo-proxy-${installationId}/${proxyInstanceId}</Arn></GetCallerIdentityResult></GetCallerIdentityResponse>`
          )
        : new Response('<Error/>', { status })
    )
  );
}

/** One proxy side of the link: it queues the Worker's messages and records the close code. */
async function connect(proxy: DurableObjectStub<AwsStackProxy>) {
  const response = await proxy.fetch('https://worker.test/link', {
    headers: { Upgrade: 'websocket' },
  });
  const socket = response.webSocket;
  if (!socket) throw new Error(`Expected a WebSocket, got ${response.status}`);
  socket.accept();
  const inbox: AwsStackProxyWorkerMessage[] = [];
  const waiters: Array<() => void> = [];
  let closed: number | undefined;
  const wake = () => waiters.splice(0).forEach(resolve => resolve());
  socket.addEventListener('message', event => {
    inbox.push(awsStackProxyWorkerMessageSchema.parse(JSON.parse(String(event.data))));
    wake();
  });
  socket.addEventListener('close', event => {
    closed = event.code;
    wake();
  });
  async function next<T extends AwsStackProxyWorkerMessage['type']>(type: T) {
    for (;;) {
      const message = inbox.shift();
      if (message) {
        if (message.type !== type) throw new Error(`Expected ${type}, got ${message.type}`);
        return message as Extract<AwsStackProxyWorkerMessage, { type: T }>;
      }
      if (closed !== undefined) throw new Error(`Link closed with ${closed}`);
      await new Promise<void>(resolve => waiters.push(resolve));
    }
  }
  async function closeCode() {
    while (closed === undefined) await new Promise<void>(resolve => waiters.push(resolve));
    return closed;
  }
  const send = (message: AwsStackProxyMessage) => socket.send(JSON.stringify(message));
  async function prove() {
    const { nonce } = await next('challenge');
    send({
      type: 'proof',
      protocolVersion: 1,
      proof: await createAwsStackProxyProof({ credentials, region: stack.region, nonce }),
    });
    return next('snapshot');
  }
  return { next, send, prove, closeCode };
}

describe('AWS stack proxy DO', () => {
  let installationId: string;
  let proxy: DurableObjectStub<AwsStackProxy>;
  beforeEach(() => {
    installationId = crypto.randomUUID();
    proxy = namespace.getByName(installationId);
    stubSts(installationId);
  });
  afterEach(async () => {
    vi.unstubAllGlobals();
    await reset();
  });

  it('refuses a link before setup records the stack', async () => {
    const response = await proxy.fetch('https://worker.test/link', {
      headers: { Upgrade: 'websocket' },
    });
    expect(response.status).toBe(503);
  });

  it('closes a link whose instance role proof STS rejects', async () => {
    await proxy.configure(stack);
    stubSts(installationId, 403);
    const link = await connect(proxy);
    await expect(link.prove()).rejects.toThrow('Link closed with 4401');
  });

  it('reports a revoke as done only after the proxy acknowledges it', async () => {
    const sandbox = grant();
    await proxy.configure(stack);
    const link = await connect(proxy);
    expect((await link.prove()).grants).toEqual([]);
    await proxy.grant(stack, sandbox);
    expect((await link.next('grant')).grant).toEqual(sandbox);

    expect(await proxy.revoke(sandbox.address, sandbox.allocationId)).toBe('pending');
    expect(await link.next('revoke')).toEqual({
      type: 'revoke',
      address: sandbox.address,
      allocationId: sandbox.allocationId,
    });
    // A repeated revoke resends the message in case the link lost it.
    expect(await proxy.revoke(sandbox.address, sandbox.allocationId)).toBe('pending');
    await link.next('revoke');

    link.send({ type: 'revoked', address: sandbox.address, allocationId: sandbox.allocationId });
    link.send({ type: 'heartbeat' });
    await link.next('renew');
    expect(await proxy.revoke(sandbox.address, sandbox.allocationId)).toBe('revoked');
  });

  it('removes the grant and records the revocation together', async () => {
    const sandbox = grant();
    await proxy.configure(stack);
    const link = await connect(proxy);
    await link.prove();
    await proxy.grant(stack, sandbox);

    expect(await proxy.revoke(sandbox.address, sandbox.allocationId)).toBe('pending');
    const stored = await runInDurableObject(proxy, async (_instance, state) => ({
      grant: await state.storage.get(`grant:${sandbox.address}`),
      revocation: await state.storage.get(`revocation:${sandbox.address}/${sandbox.allocationId}`),
    }));

    expect(stored.grant).toBeUndefined();
    expect(stored.revocation).toEqual({ requestedAt: expect.any(Number) });
  });

  it('rolls back a revoke when deleting the grant fails', async () => {
    const sandbox = grant();
    await proxy.configure(stack);
    const link = await connect(proxy);
    await link.prove();
    await proxy.grant(stack, sandbox);

    const error = await runInDurableObject(proxy, async instance => {
      const storage = (
        instance as unknown as {
          ctx: {
            storage: {
              transaction: (fn: (txn: unknown) => Promise<unknown>) => Promise<unknown>;
            };
          };
        }
      ).ctx.storage;
      const original = storage.transaction.bind(storage);
      storage.transaction = fn =>
        original(async txn => {
          (txn as { delete: () => Promise<void> }).delete = () =>
            Promise.reject(new Error('delete failed'));
          return fn(txn);
        });
      try {
        await instance.revoke(sandbox.address, sandbox.allocationId);
        return null;
      } catch (caught) {
        return caught instanceof Error ? caught.message : String(caught);
      } finally {
        storage.transaction = original;
      }
    });

    expect(error).toBe('delete failed');
    const stored = await runInDurableObject(proxy, async (_instance, state) => ({
      grant: await state.storage.get(`grant:${sandbox.address}`),
      revocation: await state.storage.get(`revocation:${sandbox.address}/${sandbox.allocationId}`),
    }));
    expect(stored.grant).toEqual(sandbox);
    expect(stored.revocation).toBeUndefined();
  });

  it('settles a pending revoke when a new link applies a snapshot without the grant', async () => {
    const sandbox = grant();
    const other = grant('10.84.1.21');
    await proxy.configure(stack);
    const first = await connect(proxy);
    await first.prove();
    await proxy.grant(stack, sandbox);
    await proxy.grant(stack, other);
    expect(await proxy.revoke(sandbox.address, sandbox.allocationId)).toBe('pending');

    const second = await connect(proxy);
    const snapshot = await second.prove();
    expect(await first.closeCode()).toBe(4409);
    expect(snapshot.grants).toEqual([other]);
    // Until the proxy shows it applied the snapshot, the old grant may still be live.
    expect(await proxy.revoke(sandbox.address, sandbox.allocationId)).toBe('pending');
    second.send({ type: 'heartbeat' });
    await second.next('revoke');
    await second.next('renew');
    expect(await proxy.revoke(sandbox.address, sandbox.allocationId)).toBe('revoked');
  });

  it('treats a revoke as done when no proxy has held fresh grants', async () => {
    const sandbox = grant();
    await proxy.configure(stack);
    await proxy.grant(stack, sandbox);
    expect(await proxy.revoke(sandbox.address, sandbox.allocationId)).toBe('revoked');
  });

  it('keeps a newer allocation on the address when an older one is revoked late', async () => {
    const older = grant();
    const newer = { ...grant(), address: older.address };
    await proxy.configure(stack);
    const link = await connect(proxy);
    await link.prove();
    await proxy.grant(stack, older);
    await proxy.grant(stack, newer);
    expect(await proxy.revoke(older.address, older.allocationId)).toBe('revoked');
    const reconnect = await connect(proxy);
    expect((await reconnect.prove()).grants).toEqual([newer]);
  });

  it('reports live proxy status with proxyVersion, fences slower older proofs, and revokes on disconnect', async () => {
    await proxy.configure(stack);
    expect(await proxy.status()).toEqual({ connected: false });

    // Connect socket 1 (seq 1) and socket 2 (seq 2) concurrently before proving either.
    const older = await connect(proxy);
    const newer = await connect(proxy);
    const olderChallenge = await older.next('challenge');
    const newerChallenge = await newer.next('challenge');

    // Prove newer (seq 2) first with protocol v2 + proxyVersion.
    const newerProof = await createAwsStackProxyProof({
      credentials,
      region: stack.region,
      nonce: newerChallenge.nonce,
    });
    newer.send({
      type: 'proof',
      protocolVersion: 2,
      proof: newerProof,
      proxyVersion: '2026.12.08-1',
      generation: crypto.randomUUID(),
    });
    await newer.next('snapshot');
    expect(await proxy.status()).toMatchObject({
      connected: true,
      instanceId: proxyInstanceId,
      protocolVersion: 2,
      proxyVersion: '2026.12.08-1',
    });

    // Now older (seq 1) finishes proving late: monotonic seq fence must close it with 4409 without displacing newer.
    const olderProof = await createAwsStackProxyProof({
      credentials,
      region: stack.region,
      nonce: olderChallenge.nonce,
    });
    older.send({ type: 'proof', protocolVersion: 1, proof: olderProof });
    expect(await older.closeCode()).toBe(4409);
    expect(await proxy.status()).toMatchObject({
      connected: true,
      proxyVersion: '2026.12.08-1',
    });

    // Disconnect revokes stack authority and closes active proxy socket.
    await proxy.disconnect();
    expect(await newer.closeCode()).toBe(4401);
    expect(await proxy.status()).toEqual({ connected: false });
  });

  it('refuses a late allocation grant after disconnect and only setup re-authorizes the stack', async () => {
    const sandbox = grant();
    await proxy.configure(stack);
    const link = await connect(proxy);
    await link.prove();
    await proxy.disconnect();

    await expect(
      runInDurableObject(proxy, instance => instance.grant(stack, sandbox))
    ).rejects.toThrow('AWS stack proxy is not configured');
    const reconnect = await proxy.fetch('https://worker.test/link', {
      headers: { Upgrade: 'websocket' },
    });
    expect(reconnect.status).toBe(503);
    expect(await proxy.status()).toEqual({ connected: false });
    const stored = await runInDurableObject(proxy, async (_instance, state) => ({
      stack: await state.storage.get('stack'),
      grant: await state.storage.get(`grant:${sandbox.address}`),
      disconnected: await state.storage.get('disconnected'),
    }));
    expect(stored.stack).toBeUndefined();
    expect(stored.grant).toBeUndefined();
    expect(stored.disconnected).toEqual({ at: expect.any(Number) });

    // A new setup for the same installation records authority again.
    await proxy.configure(stack);
    const authorized = await connect(proxy);
    expect((await authorized.prove()).grants).toEqual([]);
  });

  it('unblocks fresh v2 stack ProxyInstance handshake during CREATE_IN_PROGRESS and cleans up on rollback', async () => {
    const { publicKey, privateKey } = generateKeyPairSync('rsa', {
      modulusLength: 2048,
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    });
    const templateBody = JSON.stringify({ AWSTemplateFormatVersion: '2010-09-09' });
    const sha256 = createHash('sha256').update(templateBody).digest('hex');
    const credentialId = crypto.randomUUID();
    const owner = { userId: 'fresh-v2-owner' };
    const binding = { owner, credentialId, generation: installationId };
    const kiloRoleArn = 'arn:aws:iam::999999999999:role/kilo';
    const intent: AwsEc2SetupIntent = {
      format: 1,
      provider: 'aws-ec2',
      accountId: stack.accountId,
      stackName: `kilo-${credentialId.replaceAll('-', '').toLowerCase()}`,
      externalId: 'b'.repeat(64),
      kiloRoleArn,
      installation: installationId,
      release: {
        format: 1,
        templateVersion: 2,
        imageId: 'ami-0123456789abcdef0',
        template: { bucket: 'kilo-releases', key: `${sha256}/template.json`, sha256 },
        customerAccounts: [stack.accountId],
      },
    };
    const purpose = awsEc2SetupEnvelope(binding);
    const envelope = parseKeyedEnvelope(
      encryptKeyedEnvelope(
        JSON.stringify(intent),
        purpose.scheme,
        { keyId: purpose.keyId, publicKeyPem: publicKey },
        purpose.aad
      ),
      purpose.scheme
    );

    let cfnStatus: 'CREATE_IN_PROGRESS' | 'ROLLBACK_COMPLETE' = 'CREATE_IN_PROGRESS';
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = input instanceof Request ? input.url : String(input);
        if (url.includes('kilo-releases.s3.us-east-1.amazonaws.com')) {
          return new Response(templateBody, { status: 200 });
        }
        if (url.includes('sts.us-east-1.amazonaws.com')) {
          const bodyText =
            typeof init?.body === 'string'
              ? init.body
              : input instanceof Request
                ? await input.clone().text()
                : '';
          if (bodyText.includes('Action=AssumeRole')) {
            if (
              bodyText.includes('kilo-controller-') &&
              !bodyText.includes(`ExternalId=${intent.externalId}`)
            ) {
              return new Response(
                '<ErrorResponse><Error><Code>AccessDenied</Code></Error></ErrorResponse>',
                { status: 403 }
              );
            }
            return new Response(
              `<AssumeRoleResponse xmlns="https://sts.amazonaws.com/doc/2011-06-15/"><AssumeRoleResult><Credentials><AccessKeyId>ASIA0000000000000000</AccessKeyId><SecretAccessKey>secret</SecretAccessKey><SessionToken>token</SessionToken><Expiration>2099-01-01T00:00:00Z</Expiration></Credentials></AssumeRoleResult></AssumeRoleResponse>`,
              { status: 200 }
            );
          }
          return new Response(
            `<GetCallerIdentityResponse><GetCallerIdentityResult><Arn>arn:aws:sts::${stack.accountId}:assumed-role/kilo-proxy-${installationId}/${proxyInstanceId}</Arn></GetCallerIdentityResult></GetCallerIdentityResponse>`,
            { status: 200 }
          );
        }
        if (url.includes('cloudformation.us-east-1.amazonaws.com')) {
          return new Response(
            `<DescribeStacksResponse xmlns="http://cloudformation.amazonaws.com/doc/2010-05-15/"><DescribeStacksResult><Stacks><member><StackId>arn:aws:cloudformation:us-east-1:${stack.accountId}:stack/${intent.stackName}/1234</StackId><StackName>${intent.stackName}</StackName><StackStatus>${cfnStatus}</StackStatus></member></Stacks></DescribeStacksResult></DescribeStacksResponse>`,
            { status: 200 }
          );
        }
        throw new Error(`Unexpected fetch URL: ${url}`);
      })
    );

    // Before setup instructions/validate, a fresh proxy link gets 503.
    const beforeSetup = await proxy.fetch('https://worker.test/link', {
      headers: { Upgrade: 'websocket' },
    });
    expect(beforeSetup.status).toBe(503);

    const setupEnv = {
      BYOC_AWS_IDS: owner.userId,
      WORKER_URL: 'https://worker.example.com',
      AWS_BYOC_KILO_ROLE_ARN: kiloRoleArn,
      AWS_BYOC_CREDENTIALS: JSON.stringify({
        accessKeyId: 'TESTBOOTSTRAP00001',
        secretAccessKey: 'bootstrap-secret',
      }),
      AWS_EC2_HOST_AMI_IDS: 'ami-0123456789abcdef0',
      AGENT_ENV_VARS_PRIVATE_KEY: privateKey,
      AWS_STACK_PROXY: namespace,
    } as unknown as Env;
    const setup = createAwsEc2SetupService(setupEnv);

    // Issuing launch instructions pre-configures the real DO so ProxyInstance can authenticate during CREATE_IN_PROGRESS.
    await setup.instructions(binding, envelope);
    await expect(setup.validate(binding, envelope)).resolves.toEqual({
      state: 'waiting',
      reason: 'stack_in_progress',
    });

    // Fresh v2 ProxyInstance completes WebSocket proof + snapshot while CloudFormation is still CREATE_IN_PROGRESS.
    const link = await connect(proxy);
    const challenge = await link.next('challenge');
    const proof = await createAwsStackProxyProof({
      credentials,
      region: stack.region,
      nonce: challenge.nonce,
    });
    link.send({
      type: 'proof',
      protocolVersion: 2,
      proof,
      proxyVersion: 'baked',
      generation: crypto.randomUUID(),
    });
    const snapshot = await link.next('snapshot');
    expect(snapshot.grants).toEqual([]);
    expect(await proxy.status()).toMatchObject({
      connected: true,
      instanceId: proxyInstanceId,
      protocolVersion: 2,
      proxyVersion: 'baked',
    });

    // If the draft stack fails/rolls back, validate revokes the pre-configured DO back to 503.
    cfnStatus = 'ROLLBACK_COMPLETE';
    await expect(setup.validate(binding, envelope)).rejects.toMatchObject({
      code: 'byoc_aws_stack_failed',
    });
    expect(await link.closeCode()).toBe(4401);
    const afterRollback = await proxy.fetch('https://worker.test/link', {
      headers: { Upgrade: 'websocket' },
    });
    expect(afterRollback.status).toBe(503);
  });
});
