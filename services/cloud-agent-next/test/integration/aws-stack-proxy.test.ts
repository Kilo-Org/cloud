import { env, reset, runInDurableObject } from 'cloudflare:test';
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

const namespace = (env as unknown as { AWS_STACK_PROXY: DurableObjectNamespace<AwsStackProxy> })
  .AWS_STACK_PROXY;
const stack = { region: 'us-east-1', accountId: '123456789012' };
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
          const proxyTxn = Object.create(txn as object) as {
            delete: () => Promise<void>;
          };
          proxyTxn.delete = () => Promise.reject(new Error('delete failed'));
          return fn(proxyTxn);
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
});
