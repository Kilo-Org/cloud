import { createHash, generateKeyPairSync } from 'node:crypto';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import worker from '../../src/server.js';
import { createExecutionContext, env, reset, runInDurableObject } from 'cloudflare:test';
import { encryptKeyedEnvelope, parseKeyedEnvelope } from '@kilocode/encryption';
import {
  awsEc2ConfigurationEnvelope,
  awsEc2SetupEnvelope,
  type AwsEc2SetupIntent,
} from '@kilocode/worker-utils/aws-onboarding';
import {
  awsStackProxyWorkerMessageSchema,
  type AwsStackProxyGrant,
  type AwsStackProxyMessage,
  type AwsStackProxyWorkerMessage,
} from '@kilocode/worker-utils/aws-stack-proxy';
import { createAwsStackProxyProof } from '@kilocode/worker-utils/aws-stack-proxy-proof';
import { STANDARD_SCM_HOSTS } from '@kilocode/worker-utils/scm-capability-contract';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AWS_STACK_PROXY_MAX_BODY_DECISIONS,
  type AwsStackProxy,
} from '../../src/aws-stack-proxy/aws-stack-proxy-do.js';
import { createAwsEc2SetupService } from '../../src/byoc/aws-ec2-setup.js';
import { doCapabilityArgs } from '../../src/do-capability.js';
import { logger } from '../../src/logger.js';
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
/** The sandbox-facing alias the Worker mints and AWS admission resolves to the capability. */
const githubAlias = `kcp1.${Buffer.from('sbx-stack-proxy-test').toString('base64url')}.github.${'a'.repeat(64)}`;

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
  async function prove(protocolVersion = 1) {
    const { nonce } = await next('challenge');
    send({
      type: 'proof',
      protocolVersion,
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

  it('refuses every operation that carries another object capability', async () => {
    const keyed = { CLOUD_AGENT_DO_CAPABILITY_KEY: 'k'.repeat(32) };
    await runInDurableObject(proxy, async instance => {
      Object.assign(instance, { env: { ...env, ...keyed } });
      const own = (method: string) =>
        doCapabilityArgs(keyed, 'AwsStackProxy', method, installationId);
      const [foreign] = doCapabilityArgs(keyed, 'AwsStackProxy', 'configure', crypto.randomUUID());
      const refused = 'Durable Object capability refused';
      const row = grant();

      await expect(instance.configure(stack, foreign)).rejects.toThrow(refused);
      expect(await instance.configure(stack, ...own('configure'))).toBe(true);

      await expect(instance.grant(stack, row, foreign)).rejects.toThrow(refused);
      await expect(instance.revoke(row.address, row.allocationId, foreign)).rejects.toThrow(
        refused
      );
      await expect(instance.status(foreign)).rejects.toThrow(refused);
      await expect(instance.releaseHealth(stack.accountId, stack.region, foreign)).rejects.toThrow(
        refused
      );
      await expect(instance.disconnect(foreign)).rejects.toThrow(refused);
      // A refused disconnect leaves the stack configured.
      expect(await instance.configure(stack, ...own('configure'))).toBe(true);
    });
  });

  it('authenticates promotion and recovery at the production release health route', async () => {
    await proxy.configure(stack);
    const link = await connect(proxy);
    const { nonce } = await link.next('challenge');
    link.send({
      type: 'proof',
      protocolVersion: 3,
      proxyVersion: 'fixture',
      proof: await createAwsStackProxyProof({ credentials, region: stack.region, nonce }),
    });
    await link.next('snapshot');
    link.send({ type: 'heartbeat' });
    await link.next('renew');
    const { publicKey, privateKey } = await generateKeyPair('RS256');
    const jwk = await exportJWK(publicKey);
    const issuer = 'https://token.actions.githubusercontent.com';
    vi.stubGlobal('fetch', async (url: string) => {
      expect(String(url)).toBe(issuer + '/.well-known/jwks');
      return Response.json({ keys: [{ ...jwk, kid: 'fixture' }] });
    });
    const repository = 'Kilo-Org/cloud';
    const ref = 'refs/heads/main';
    const workflow = repository + '/.github/workflows/byoc-proxy-release.yml@' + ref;
    const request = async (
      claims: Record<string, string>,
      body: Record<string, unknown> = {
        installation: installationId,
        account: stack.accountId,
        region: stack.region,
      }
    ) => {
      const token = await new SignJWT({
        iss: issuer,
        aud: 'byoc-proxy-health',
        repository,
        ref,
        environment: 'byoc-proxy-production',
        workflow_ref: workflow,
        ...claims,
      })
        .setProtectedHeader({ alg: 'RS256', kid: 'fixture' })
        .setExpirationTime('2m')
        .sign(privateKey);
      return worker.fetch(
        new Request('https://example.com/internal/aws-stack-proxy/health', {
          method: 'POST',
          headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        }),
        Object.assign({}, env, { ENVIRONMENT: 'production' }) as Env,
        createExecutionContext()
      );
    };
    for (const claims of [
      {
        workflow_ref: workflow.replace('byoc-proxy-release', 'deploy-production'),
        job_workflow_ref: workflow,
      },
      { workflow_ref: workflow },
    ]) {
      const response = await request(claims);
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({
        min: expect.any(Number),
        max: expect.any(Number),
        link: { protocol: 3, version: 'fixture', heartbeat: expect.any(Number) },
      });
    }
    for (const field of [
      'repository',
      'ref',
      'environment',
      'job_workflow_ref',
      'workflow_ref',
      'aud',
      'iss',
    ]) {
      expect((await request({ [field]: 'wrong' })).status).toBe(404);
    }
    for (const body of [
      { installation: installationId, account: stack.accountId, region: 'us-west-2' },
      { installation: installationId, account: '12345', region: stack.region },
      { installation: 'not-a-uuid', account: stack.accountId, region: stack.region },
      { installation: installationId, account: stack.accountId },
    ]) {
      expect((await request({}, body)).status).toBe(400);
    }
  });

  it('reports a heartbeat received in the same millisecond as the snapshot', async () => {
    await proxy.configure(stack);
    const link = await connect(proxy);
    const now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
    try {
      const { nonce } = await link.next('challenge');
      link.send({
        type: 'proof',
        protocolVersion: 3,
        proxyVersion: 'fixture',
        proof: await createAwsStackProxyProof({
          credentials,
          region: stack.region,
          nonce,
          now: () => now,
        }),
      });
      await link.next('snapshot');
      expect(await proxy.releaseHealth(stack.accountId, stack.region)).toBeNull();
      link.send({ type: 'heartbeat' });
      await link.next('renew');
      expect(await proxy.releaseHealth(stack.accountId, stack.region)).toMatchObject({
        protocol: 3,
        version: 'fixture',
        heartbeat: expect.any(Number),
      });
    } finally {
      clock.mockRestore();
    }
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

  it('logs replayed egress failure diagnostics with their interval end time', async () => {
    await proxy.configure(stack);
    const link = await connect(proxy);
    const fields = vi.spyOn(logger, 'withFields').mockReturnValue(logger);
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    try {
      await link.prove(4);
      link.send({
        type: 'egress_diagnostics',
        diagnostics: {
          intervalMs: 60_000,
          endedAt: '2026-01-01T00:01:00.000Z',
          counts: [
            {
              reason: 'upstream_connect_or_tls_failed',
              destinationBucket: 'kilo_worker',
              protocol: 'https',
              count: 3,
            },
          ],
        },
      });
      link.send({
        type: 'egress_diagnostics',
        diagnostics: {
          intervalMs: 60_000,
          endedAt: '2026-01-01T00:02:00.000Z',
          counts: [
            {
              reason: 'audit_failed',
              destinationBucket: 'models_dev',
              protocol: 'http',
              count: 5,
            },
          ],
        },
      });
      link.send({ type: 'heartbeat' });
      expect(await link.next('renew')).toMatchObject({ type: 'renew' });
      await vi.waitFor(() => {
        const logged = fields.mock.calls.map(([value]) => value);
        expect(logged).toContainEqual({
          logTag: 'aws_stack_proxy_egress_failures',
          reason: 'upstream_connect_or_tls_failed',
          destinationBucket: 'kilo_worker',
          protocol: 'https',
          count: 3,
          intervalMs: 60_000,
          endedAt: '2026-01-01T00:01:00.000Z',
        });
        expect(logged).toContainEqual({
          logTag: 'aws_stack_proxy_egress_failures',
          reason: 'audit_failed',
          destinationBucket: 'models_dev',
          protocol: 'http',
          count: 5,
          intervalMs: 60_000,
          endedAt: '2026-01-01T00:02:00.000Z',
        });
      });
      expect(warn).toHaveBeenCalledWith('AWS stack proxy egress failure diagnostics');
    } finally {
      fields.mockRestore();
      warn.mockRestore();
    }
  });

  it('logs protocol 5 listener capacity every interval and warns on sustained high utilization', async () => {
    await proxy.configure(stack);
    const link = await connect(proxy);
    const fields = vi.spyOn(logger, 'withFields').mockReturnValue(logger);
    const info = vi.spyOn(logger, 'info').mockImplementation(() => {});
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    try {
      await link.prove(5);
      link.send({
        type: 'egress_diagnostics',
        diagnostics: {
          intervalMs: 60_000,
          endedAt: '2026-01-01T00:03:00.000Z',
          counts: [],
          capacity: [
            {
              protocol: 'http',
              limit: 32,
              activeSockets: 0,
              peakSockets: 0,
              peakUtilization: 0,
              rejected: 0,
              sustainedHighUtilization: false,
            },
            {
              protocol: 'https',
              limit: 40,
              activeSockets: 2,
              peakSockets: 32,
              peakUtilization: 0.8,
              rejected: 1,
              sustainedHighUtilization: true,
            },
          ],
        },
      });
      link.send({ type: 'heartbeat' });
      expect(await link.next('renew')).toMatchObject({ type: 'renew' });
      await vi.waitFor(() => {
        const logged = fields.mock.calls.map(([value]) => value);
        expect(logged).toContainEqual({
          logTag: 'aws_stack_proxy_listener_capacity',
          protocol: 'http',
          limit: 32,
          activeSockets: 0,
          peakSockets: 0,
          peakUtilization: 0,
          rejected: 0,
          sustainedHighUtilization: false,
          intervalMs: 60_000,
          endedAt: '2026-01-01T00:03:00.000Z',
        });
        expect(logged).toContainEqual({
          logTag: 'aws_stack_proxy_listener_capacity',
          protocol: 'https',
          limit: 40,
          activeSockets: 2,
          peakSockets: 32,
          peakUtilization: 0.8,
          rejected: 1,
          sustainedHighUtilization: true,
          intervalMs: 60_000,
          endedAt: '2026-01-01T00:03:00.000Z',
        });
        expect(logged).toContainEqual({
          logTag: 'aws_stack_proxy_listener_capacity_warning',
          protocol: 'https',
          limit: 40,
          activeSockets: 2,
          peakSockets: 32,
          peakUtilization: 0.8,
          rejected: 1,
          intervalMs: 60_000,
          endedAt: '2026-01-01T00:03:00.000Z',
        });
      });
      expect(info).toHaveBeenCalledTimes(2);
      expect(info).toHaveBeenCalledWith('AWS stack proxy listener capacity');
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn).toHaveBeenCalledWith('AWS stack proxy listener capacity high');
    } finally {
      fields.mockRestore();
      info.mockRestore();
      warn.mockRestore();
    }
  });

  it('ignores capacity fields from protocol 4 diagnostics without closing the link', async () => {
    await proxy.configure(stack);
    const link = await connect(proxy);
    const fields = vi.spyOn(logger, 'withFields').mockReturnValue(logger);
    const info = vi.spyOn(logger, 'info').mockImplementation(() => {});
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    try {
      await link.prove(4);
      link.send({
        type: 'egress_diagnostics',
        diagnostics: {
          intervalMs: 60_000,
          endedAt: '2026-01-01T00:04:00.000Z',
          counts: [
            {
              reason: 'listener_max_connections',
              destinationBucket: 'unknown',
              protocol: 'https',
              count: 1,
            },
          ],
          capacity: [
            {
              protocol: 'https',
              limit: 40,
              activeSockets: 0,
              peakSockets: 0,
              peakUtilization: 0,
              rejected: 1,
              sustainedHighUtilization: false,
            },
          ],
        },
      });
      link.send({ type: 'heartbeat' });
      expect(await link.next('renew')).toMatchObject({ type: 'renew' });
      await vi.waitFor(() =>
        expect(fields.mock.calls.map(([value]) => value)).toContainEqual({
          logTag: 'aws_stack_proxy_egress_failures',
          reason: 'listener_max_connections',
          destinationBucket: 'unknown',
          protocol: 'https',
          count: 1,
          intervalMs: 60_000,
          endedAt: '2026-01-01T00:04:00.000Z',
        })
      );
      expect(
        fields.mock.calls
          .map(([value]) => value)
          .some(value => 'logTag' in value && value.logTag === 'aws_stack_proxy_listener_capacity')
      ).toBe(false);
      expect(info).not.toHaveBeenCalled();
      expect(warn).toHaveBeenCalledWith('AWS stack proxy egress failure diagnostics');
    } finally {
      fields.mockRestore();
      info.mockRestore();
      warn.mockRestore();
    }
  });

  it('ignores egress diagnostics below protocol 4 without closing the link', async () => {
    await proxy.configure(stack);
    const link = await connect(proxy);
    const fields = vi.spyOn(logger, 'withFields').mockReturnValue(logger);
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    try {
      await link.prove(3);
      link.send({
        type: 'egress_diagnostics',
        diagnostics: {
          intervalMs: 60_000,
          endedAt: '2026-01-01T00:00:00.000Z',
          counts: [
            {
              reason: 'listener_max_connections',
              destinationBucket: 'unknown',
              protocol: 'https',
              count: 1,
            },
          ],
        },
      });
      link.send({ type: 'heartbeat' });
      expect(await link.next('renew')).toMatchObject({ type: 'renew' });
      await vi.waitFor(() =>
        expect(fields.mock.calls.map(([value]) => value)).toContainEqual({
          reason: 'protocol_unsupported',
        })
      );
      expect(fields.mock.calls.map(([value]) => value)).not.toContainEqual(
        expect.objectContaining({ logTag: 'aws_stack_proxy_egress_failures' })
      );
      expect(warn).toHaveBeenCalledWith('AWS stack proxy egress diagnostics ignored');
    } finally {
      fields.mockRestore();
      warn.mockRestore();
    }
  });

  it('accepts a GitHub GraphQL SCM decision larger than the former small-message cap', async () => {
    await proxy.configure(stack);
    const link = await connect(proxy);
    await link.prove();
    link.send({
      type: 'scm',
      id: crypto.randomUUID(),
      sandboxId: 'sbx-stack-proxy-test',
      allocationId: crypto.randomUUID(),
      method: 'POST',
      url: 'https://api.github.com/graphql',
      headers: [['authorization', 'Bearer placeholder']],
      body: { contentType: 'application/json', base64: 'a'.repeat(1024 * 1024) },
    });
    expect(await link.next('scm_result')).toMatchObject({
      result: { kind: 'deny', status: 403 },
    });
  });

  it('refuses a body-carrying SCM decision over the in-flight limit and frees its slot', async () => {
    const sandbox = grant();
    await proxy.configure(stack);
    const link = await connect(proxy);
    await link.prove();
    const bodyDecisions = (value?: number) =>
      runInDurableObject(proxy, instance => {
        const field = instance as unknown as { bodyDecisions: number };
        if (value !== undefined) field.bodyDecisions = value;
        return field.bodyDecisions;
      });

    const scm = (): Extract<AwsStackProxyMessage, { type: 'scm' }> => ({
      type: 'scm',
      id: crypto.randomUUID(),
      sandboxId: sandbox.sandboxId,
      allocationId: sandbox.allocationId,
      method: 'POST',
      url: 'https://api.github.com/graphql',
      headers: [['authorization', `Bearer ${githubAlias}`]],
      body: { contentType: 'application/json', base64: 'e30=' },
    });

    await bodyDecisions(AWS_STACK_PROXY_MAX_BODY_DECISIONS);
    link.send(scm());
    expect(await link.next('scm_result')).toMatchObject({
      result: { kind: 'deny', status: 503 },
    });

    await bodyDecisions(AWS_STACK_PROXY_MAX_BODY_DECISIONS - 1);
    link.send(scm());
    expect(await link.next('scm_result')).toMatchObject({
      result: { kind: 'deny', status: 403 },
    });
    await vi.waitFor(async () =>
      expect(await bodyDecisions()).toBe(AWS_STACK_PROXY_MAX_BODY_DECISIONS - 1)
    );
  });

  it('refuses a signing request on a link below protocol 3 before the grant', async () => {
    const sandbox = grant();
    await proxy.configure(stack);
    const link = await connect(proxy);
    await link.prove(2);
    await proxy.grant(stack, sandbox);
    await link.next('grant');
    link.send({
      type: 'git_sign',
      id: crypto.randomUUID(),
      sandboxId: sandbox.sandboxId,
      allocationId: sandbox.allocationId,
      handle: 'handle-token',
      commit: { base64: Buffer.from('tree commit').toString('base64') },
    });
    expect(await link.next('git_sign_result')).toMatchObject({
      result: { kind: 'deny', status: 503 },
    });
  });

  it('refuses a signing request for a grant row it does not hold', async () => {
    const sandbox = grant();
    await proxy.configure(stack);
    const link = await connect(proxy);
    await link.prove(3);
    await proxy.grant(stack, sandbox);
    await link.next('grant');
    link.send({
      type: 'git_sign',
      id: crypto.randomUUID(),
      sandboxId: sandbox.sandboxId,
      allocationId: crypto.randomUUID(),
      handle: 'handle-token',
      commit: { base64: Buffer.from('tree commit').toString('base64') },
    });
    expect(await link.next('git_sign_result')).toMatchObject({
      result: { kind: 'deny', status: 403 },
    });
  });

  it('refuses a malformed commit without reaching the session or the signer', async () => {
    const sandbox = grant();
    await proxy.configure(stack);
    const link = await connect(proxy);
    await link.prove(3);
    await proxy.grant(stack, sandbox);
    await link.next('grant');
    link.send({
      type: 'git_sign',
      id: crypto.randomUUID(),
      sandboxId: sandbox.sandboxId,
      allocationId: sandbox.allocationId,
      handle: 'handle-token',
      commit: { base64: Buffer.from('not a commit object').toString('base64') },
    });
    expect(await link.next('git_sign_result')).toMatchObject({
      result: { kind: 'deny', status: 400 },
    });
  });

  it('refuses a signing request over the in-flight body limit and frees its slot', async () => {
    const sandbox = grant();
    await proxy.configure(stack);
    const link = await connect(proxy);
    await link.prove(3);
    await proxy.grant(stack, sandbox);
    await link.next('grant');
    const bodyDecisions = (value?: number) =>
      runInDurableObject(proxy, instance => {
        const field = instance as unknown as { bodyDecisions: number };
        if (value !== undefined) field.bodyDecisions = value;
        return field.bodyDecisions;
      });

    await bodyDecisions(AWS_STACK_PROXY_MAX_BODY_DECISIONS);
    link.send({
      type: 'git_sign',
      id: crypto.randomUUID(),
      sandboxId: sandbox.sandboxId,
      allocationId: sandbox.allocationId,
      handle: 'handle-token',
      commit: { base64: Buffer.from('not a commit object').toString('base64') },
    });
    expect(await link.next('git_sign_result')).toMatchObject({
      result: { kind: 'deny', status: 503 },
    });
    await bodyDecisions(AWS_STACK_PROXY_MAX_BODY_DECISIONS - 1);
    link.send({
      type: 'git_sign',
      id: crypto.randomUUID(),
      sandboxId: sandbox.sandboxId,
      allocationId: sandbox.allocationId,
      handle: 'handle-token',
      commit: { base64: Buffer.from('not a commit object').toString('base64') },
    });
    expect(await link.next('git_sign_result')).toMatchObject({
      result: { kind: 'deny', status: 400 },
    });
    await vi.waitFor(async () =>
      expect(await bodyDecisions()).toBe(AWS_STACK_PROXY_MAX_BODY_DECISIONS - 1)
    );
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

    expect(await proxy.releaseHealth(stack.accountId, stack.region)).toBeNull();
    newer.send({ type: 'heartbeat' });
    await newer.next('renew');
    expect(await proxy.releaseHealth(stack.accountId, stack.region)).toMatchObject({
      version: '2026.12.08-1',
      protocol: 2,
      heartbeat: expect.any(Number),
    });
    expect(await proxy.releaseHealth(stack.accountId, 'other')).toBeNull();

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

  it('refuses a late allocation grant after disconnect and only a new installation re-authorizes', async () => {
    const sandbox = grant();
    expect(await proxy.configure(stack)).toBe(true);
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

    // A late connection check that configures after the disconnect must not restore authority.
    expect(await proxy.configure(stack)).toBe(false);
    const afterLateCheck = await proxy.fetch('https://worker.test/link', {
      headers: { Upgrade: 'websocket' },
    });
    expect(afterLateCheck.status).toBe(503);

    // A new setup has a new installation, and that installation is authorized on its own.
    const freshInstallationId = crypto.randomUUID();
    stubSts(freshInstallationId);
    const freshInstallation = namespace.getByName(freshInstallationId);
    expect(await freshInstallation.configure(stack)).toBe(true);
    const authorized = await connect(freshInstallation);
    expect((await authorized.prove()).grants).toEqual([]);
  });

  it('disconnects more grants than one storage delete call accepts and closes the live link', async () => {
    expect(await proxy.configure(stack)).toBe(true);
    const link = await connect(proxy);
    await link.prove();
    for (let index = 0; index < 129; index += 1) {
      await proxy.grant(stack, grant(`10.84.0.${index + 10}`));
    }

    await expect(proxy.disconnect()).resolves.toBeUndefined();
    expect(await link.closeCode()).toBe(4401);
    expect(await proxy.status()).toEqual({ connected: false });
    const stored = await runInDurableObject(proxy, async (_instance, state) => ({
      grants: [...(await state.storage.list({ prefix: 'grant:' })).keys()],
      stack: await state.storage.get('stack'),
      disconnected: await state.storage.get('disconnected'),
    }));
    expect(stored).toEqual({
      grants: [],
      stack: undefined,
      disconnected: { at: expect.any(Number) },
    });
  });

  it('keeps a connection check that finishes after disconnect from restoring authority', async () => {
    const { publicKey, privateKey } = generateKeyPairSync('rsa', {
      modulusLength: 2048,
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    });
    const credentialId = crypto.randomUUID();
    const owner = { userId: 'late-check-owner' };
    const binding = { owner, credentialId, generation: installationId };
    const roleArn = `arn:aws:iam::${stack.accountId}:role/kilo-controller-${installationId}`;
    const stackName = `kilo-${credentialId.replaceAll('-', '').toLowerCase()}`;
    const stackId = `arn:aws:cloudformation:us-east-1:${stack.accountId}:stack/${stackName}/1234`;
    const liveAmi = 'ami-0123456789abcdef0';
    const config = {
      region: 'us-east-1' as const,
      roleArn,
      externalId: 'c'.repeat(64),
      stackId,
      bucket: `kilo-${stack.accountId}-artifacts`,
      templateVersion: 2,
      subnetId: 'subnet-0123456789abcdef0',
      securityGroupId: 'sg-0123456789abcdef0',
      imageId: liveAmi,
      launchTemplateId: 'lt-0123456789abcdef0',
      launchTemplateVersion: 1,
      installation: installationId,
      egressAllocationId: 'eipalloc-0123456789abcdef0',
      egressIp: '203.0.113.10',
    };
    const purpose = awsEc2ConfigurationEnvelope(owner, credentialId);
    const envelope = parseKeyedEnvelope(
      encryptKeyedEnvelope(
        JSON.stringify(config),
        purpose.scheme,
        { keyId: purpose.keyId, publicKeyPem: publicKey },
        purpose.aad
      ),
      purpose.scheme
    );
    const setupEnv = {
      BYOC_AWS_IDS: owner.userId,
      WORKER_URL: 'https://worker.example.com',
      AWS_BYOC_KILO_ROLE_ARN: 'arn:aws:iam::999999999999:role/kilo',
      AWS_BYOC_CREDENTIALS: JSON.stringify({
        accessKeyId: 'TESTBOOTSTRAP00001',
        secretAccessKey: 'bootstrap-secret',
      }),
      AWS_EC2_HOST_AMI_IDS: liveAmi,
      AGENT_ENV_VARS_PRIVATE_KEY: privateKey,
      AWS_STACK_PROXY: namespace,
    } as unknown as Env;
    const stackXml = `<DescribeStacksResponse xmlns="http://cloudformation.amazonaws.com/doc/2010-05-15/"><DescribeStacksResult><Stacks><member><StackId>${stackId}</StackId><StackName>${stackName}</StackName><StackStatus>CREATE_COMPLETE</StackStatus><Outputs><member><OutputKey>Provider</OutputKey><OutputValue>aws-ec2</OutputValue></member><member><OutputKey>TemplateVersion</OutputKey><OutputValue>2</OutputValue></member><member><OutputKey>ControllerRoleArn</OutputKey><OutputValue>${roleArn}</OutputValue></member><member><OutputKey>ArtifactBucket</OutputKey><OutputValue>${config.bucket}</OutputValue></member><member><OutputKey>PrivateSubnetId</OutputKey><OutputValue>${config.subnetId}</OutputValue></member><member><OutputKey>HostSecurityGroupId</OutputKey><OutputValue>${config.securityGroupId}</OutputValue></member><member><OutputKey>HostAmiId</OutputKey><OutputValue>${liveAmi}</OutputValue></member><member><OutputKey>LaunchTemplateId</OutputKey><OutputValue>${config.launchTemplateId}</OutputValue></member><member><OutputKey>LaunchTemplateVersion</OutputKey><OutputValue>1</OutputValue></member><member><OutputKey>InstallationId</OutputKey><OutputValue>${installationId}</OutputValue></member><member><OutputKey>EgressAllocationId</OutputKey><OutputValue>eipalloc-0123456789abcdef0</OutputValue></member></Outputs></member></Stacks></DescribeStacksResult></DescribeStacksResponse>`;
    const launchTemplateXml = `<DescribeLaunchTemplateVersionsResponse xmlns="http://ec2.amazonaws.com/doc/2016-11-15/"><launchTemplateVersionSet><item><launchTemplateId>${config.launchTemplateId}</launchTemplateId><versionNumber>1</versionNumber><launchTemplateData><imageId>${liveAmi}</imageId><instanceType>m7i.large</instanceType><instanceInitiatedShutdownBehavior>stop</instanceInitiatedShutdownBehavior><metadataOptions><httpEndpoint>disabled</httpEndpoint><httpProtocolIpv6>disabled</httpProtocolIpv6><instanceMetadataTags>disabled</instanceMetadataTags></metadataOptions><networkInterfaceSet><item><deviceIndex>0</deviceIndex><subnetId>${config.subnetId}</subnetId><associatePublicIpAddress>false</associatePublicIpAddress><deleteOnTermination>true</deleteOnTermination><groupSet><groupId>${config.securityGroupId}</groupId></groupSet></item></networkInterfaceSet><blockDeviceMappingSet><item><deviceName>/dev/xvda</deviceName><ebs><encrypted>true</encrypted><deleteOnTermination>true</deleteOnTermination><volumeType>gp3</volumeType><volumeSize>32</volumeSize></ebs></item></blockDeviceMappingSet></launchTemplateData></item></launchTemplateVersionSet></DescribeLaunchTemplateVersionsResponse>`;

    // The installation is authorized and its proxy is live before the check starts.
    expect(await proxy.configure(stack)).toBe(true);
    const link = await connect(proxy);
    await link.prove();

    let releaseStack!: () => void;
    const stackGate = new Promise<void>(resolve => {
      releaseStack = resolve;
    });
    let stackRequested!: () => void;
    const stackStarted = new Promise<void>(resolve => {
      stackRequested = resolve;
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = input instanceof Request ? input.url : String(input);
        if (url.includes('sts.us-east-1.amazonaws.com')) {
          const body = input instanceof Request ? await input.clone().text() : '';
          if (
            body.includes('Action=AssumeRole') &&
            body.includes('kilo-controller-') &&
            !body.includes(`ExternalId=${config.externalId}`)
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
        if (url.includes('cloudformation.us-east-1.amazonaws.com')) {
          stackRequested();
          await stackGate;
          return new Response(stackXml, { status: 200 });
        }
        if (url.includes('ec2.us-east-1.amazonaws.com')) {
          const body = input instanceof Request ? await input.clone().text() : '';
          if (body.includes('Action=DescribeLaunchTemplateVersions')) {
            return new Response(launchTemplateXml, { status: 200 });
          }
          return new Response(
            `<DescribeAddressesResponse xmlns="http://ec2.amazonaws.com/doc/2016-11-15/"><addressesSet><item><allocationId>${config.egressAllocationId}</allocationId><publicIp>${config.egressIp}</publicIp><associationId>eipassoc-0123456789abcdef0</associationId><instanceId>${proxyInstanceId}</instanceId></item></addressesSet></DescribeAddressesResponse>`,
            { status: 200 }
          );
        }
        throw new Error(`Unexpected fetch URL: ${url}`);
      })
    );

    const pending = createAwsEc2SetupService(setupEnv).revalidate(binding, envelope, roleArn);
    await stackStarted;
    await proxy.disconnect();
    releaseStack();

    await expect(pending).rejects.toMatchObject({ code: 'byoc_aws_setup_changed' });
    expect(await link.closeCode()).toBe(4401);
    const reconnect = await proxy.fetch('https://worker.test/link', {
      headers: { Upgrade: 'websocket' },
    });
    expect(reconnect.status).toBe(503);
    const stored = await runInDurableObject(proxy, async (_instance, state) => ({
      stack: await state.storage.get('stack'),
      disconnected: await state.storage.get('disconnected'),
    }));
    expect(stored.stack).toBeUndefined();
    expect(stored.disconnected).toEqual({ at: expect.any(Number) });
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
        proxyImageId: 'ami-00000000000000003',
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
