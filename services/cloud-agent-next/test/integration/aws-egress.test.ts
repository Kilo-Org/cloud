import {
  awsEc2WorkspaceStorage,
  readAwsEc2EgressWorkspace,
} from '../../src/control-plane/sandbox/aws-ec2-storage.js';
import { awsEc2Ref } from '../../src/sandbox-control/aws-ec2-lifecycle.js';
import { env, reset, runInDurableObject } from 'cloudflare:test';
import type { AwsStackProxyGrant } from '@kilocode/worker-utils/aws-stack-proxy';
import { STANDARD_SCM_HOSTS } from '@kilocode/worker-utils/scm-capability-contract';
import { afterEach, describe, expect, it } from 'vitest';
import { answerStackProxyRequest } from '../../src/aws-stack-proxy/stack-proxy-requests.js';
import type { SandboxControlV2 } from '../../src/control-plane/sandbox/sandbox-do.js';
import type { AwsScmAdmission } from '../../src/egress/aws-scm-admission.js';
import type { Env } from '../../src/types.js';
import { awsEgressFixture } from '../fixtures/aws-egress.js';

const namespace = (env as unknown as { SANDBOX_CONTROL: DurableObjectNamespace<SandboxControlV2> })
  .SANDBOX_CONTROL;
const methodOverrideClearingHeaders: [string, string][] = [
  ['x-http-method-override', ''],
  ['x-http-method', ''],
  ['x-method-override', ''],
];
afterEach(async () => {
  await reset();
});

async function admittedSandbox() {
  const fixture = await awsEgressFixture();
  const sandboxId = fixture.context.sandboxId;
  const workspace = fixture.context.workspace;
  if (!workspace?.instanceId) throw new Error('Missing workspace');
  const stub = namespace.getByName(sandboxId);
  const admitted: AwsScmAdmission[] = [];
  await runInDurableObject(stub, async instance => {
    await instance.getAllocationState();
    Reflect.set(instance, 'awsEgressAdmission', {
      ...fixture.api,
      admitScm(proof: typeof fixture.proof, request: AwsScmAdmission) {
        admitted.push(request);
        expect(proof).toEqual(fixture.proof);
        return fixture.api.admitScm(proof, request);
      },
    });
  });
  const workerEnv = { ...env, GIT_TOKEN_SERVICE: fixture.env.GIT_TOKEN_SERVICE } as unknown as Env;
  const grant: AwsStackProxyGrant = {
    address: '10.84.1.20',
    instanceId: workspace.instanceId,
    sandboxId,
    allocationId: workspace.allocation.id,
    allocationRef: awsEc2Ref(workspace),
    audit: true,
    interceptedHosts: [...STANDARD_SCM_HOSTS],
  };
  const scm = {
    type: 'scm' as const,
    id: crypto.randomUUID(),
    sandboxId,
    allocationId: workspace.allocation.id,
    method: 'POST',
    url: 'https://github.com/acme/repo.git/git-receive-pack',
    headers: [['authorization', `Bearer ${fixture.scope.scm!.alias}`]] as [
      'authorization',
      string,
    ][],
  };
  return { fixture, admitted, grant, scm, workerEnv };
}

describe('AWS stack proxy requests through the sandbox DO', () => {
  it('reads the exact EC2 workspace from actual durable storage', async () => {
    const fixture = await awsEgressFixture();
    const workspace = fixture.context.workspace;
    if (!workspace) throw new Error('Missing workspace');
    const stub = namespace.getByName(workspace.sandboxId);
    await runInDurableObject(stub, async (instance, state) => {
      await instance.getAllocationState();
      const storage = awsEc2WorkspaceStorage(state.storage);
      await storage.put(workspace);
      expect(await readAwsEc2EgressWorkspace(state.storage, awsEc2Ref(workspace))).toEqual(
        workspace
      );
      expect(await readAwsEc2EgressWorkspace(state.storage, 'aws-ec2/other')).toBeNull();

      const replacement = { ...workspace, generation: crypto.randomUUID() };
      await storage.put(replacement);
      await storage.delete(awsEc2Ref(workspace));
      expect(await storage.get()).toEqual(replacement);
      await storage.delete(awsEc2Ref(replacement));
      expect(await storage.get()).toBeUndefined();
    });
  });

  it('initializes the actual sandbox and refuses absent allocation authority', async () => {
    const stub = namespace.getByName('sbx_aws_egress_absent');
    expect(
      await stub.admitAwsScm(
        { instanceId: 'i-0123456789abcdef0', allocationId: crypto.randomUUID() },
        { target: { url: 'https://github.com/test/repo.git', method: 'GET' }, authorization: {} }
      )
    ).toMatchObject({ ok: false, status: 403 });
  });

  it('admits through DO RPC and returns only the redeemed credential headers', async () => {
    const h = await admittedSandbox();
    expect(await answerStackProxyRequest(h.workerEnv, h.grant, h.scm)).toEqual({
      type: 'scm_result',
      id: h.scm.id,
      result: {
        kind: 'forward',
        headers: [['authorization', 'Bearer upstream-secret'], ...methodOverrideClearingHeaders],
      },
    });
    expect(h.admitted).toEqual([
      {
        target: { url: h.scm.url, method: 'POST' },
        authorization: { authorization: h.scm.headers[0][1] },
      },
    ]);
    expect(h.fixture.redeem).toHaveBeenCalledOnce();
    expect(h.fixture.recordEgressRequest).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ hostname: 'github.com', method: 'POST', decision: 'allowed' })
    );
  });

  it('returns only the redeemed headers for a managed capability and never fetches', async () => {
    const h = await admittedSandbox();
    h.fixture.redeem.mockResolvedValueOnce({
      success: true,
      authorization: 'Bearer upstream-secret',
      installationId: '123',
      source: 'installation',
      appType: 'standard',
    });
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);

    const reply = await answerStackProxyRequest(h.workerEnv, h.grant, h.scm);

    expect(reply).toEqual({
      type: 'scm_result',
      id: h.scm.id,
      result: {
        kind: 'forward',
        headers: [['authorization', 'Bearer upstream-secret'], ...methodOverrideClearingHeaders],
      },
    });
    expect(fetchSpy).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
  });

  it('passes a GitHub GraphQL body from the link to credential redemption', async () => {
    const h = await admittedSandbox();
    const payload = JSON.stringify({
      query: 'query { repository(owner: "acme", name: "repo") { id } }',
    });
    const reply = await answerStackProxyRequest(h.workerEnv, h.grant, {
      ...h.scm,
      url: 'https://api.github.com/graphql',
      body: {
        contentType: 'application/json',
        base64: Buffer.from(payload).toString('base64'),
      },
    });
    expect(reply).toEqual({
      type: 'scm_result',
      id: h.scm.id,
      result: {
        kind: 'forward',
        headers: [['authorization', 'Bearer upstream-secret'], ...methodOverrideClearingHeaders],
      },
    });
    expect(h.fixture.redeem).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        requestMethod: 'POST',
        requestUrl: 'https://api.github.com/graphql',
        requestContentType: 'application/json',
        requestBody: new TextEncoder().encode(payload),
      })
    );
  });

  it('denies a retired grant without redeeming', async () => {
    const h = await admittedSandbox();
    h.fixture.context.grants = [];
    const reply = await answerStackProxyRequest(h.workerEnv, h.grant, h.scm);
    expect(reply).toMatchObject({ type: 'scm_result', result: { kind: 'deny' } });
    expect(h.fixture.redeem).not.toHaveBeenCalled();
    expect(h.fixture.recordEgressRequest).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ hostname: 'github.com', method: 'POST', decision: 'denied' })
    );
  });

  it('denies a request that has no matching grant without asking the sandbox', async () => {
    const h = await admittedSandbox();
    expect(await answerStackProxyRequest(h.workerEnv, undefined, h.scm)).toEqual({
      type: 'scm_result',
      id: h.scm.id,
      result: { kind: 'deny', status: 403 },
    });
    expect(h.admitted).toHaveLength(0);
  });
});
