/**
 * The C5 sandbox grant through the real Session DO in workerd against the development UTS mint
 * Worker on http://localhost:8800 (`services/uts`: `wrangler dev -c wrangler.dev.jsonc
 * --var UTS_SANDBOX_GRANT_ROUTES:on`) and its local identity store. The store must hold the
 * synthetic accounts below: `GRANT_OWNER` active and a member of `GRANT_ORG`, and `BLOCKED_OWNER`
 * blocked. STS is a stand-in binding for the development stand-in tokens that Worker accepts.
 * Run with `pnpm exec vitest run --config vitest.uts-sandbox-grant.config.ts`.
 */
import { env, runDurableObjectAlarm, runInDurableObject } from 'cloudflare:test';
import type { MintRequest, MintResult } from '@kilocode/sts-contracts';
import { UTS_ENDPOINTS } from '@kilocode/uts-contracts';
import {
  sealRuntimeAuthorization,
  type RuntimeAuthorization,
} from '@kilocode/worker-utils/runtime-authorization';
import { decodeJwt } from 'jose';
import { describe, expect, it } from 'vitest';
import type { SandboxSessionV2 } from '../../src/control-plane/session/session-do.js';
import { parseSessionMetadata } from '../../src/persistence/session-metadata.js';
import { generateSandboxId } from '../../src/sandbox-id.js';
import { UTS_SANDBOX_GRANT_KEY } from '../../src/uts-sandbox-grant.js';
import { FakeSandboxPeer } from '../integration/helpers/fake-sandbox-peer.js';

export const GRANT_OWNER = 'e2e-c5-do-owner';
export const BLOCKED_OWNER = 'e2e-c5-do-blocked';
export const GRANT_ORG = '7c5d0e2e-0000-4000-8000-000000000001';

const sessions = Reflect.get(env, 'SANDBOX_SESSION') as DurableObjectNamespace<SandboxSessionV2>;
const SECRET = 'test-nextauth-secret';
const GATEWAY_SCOPE = 'kilo-gateway:inference';

function b64url(value: string): string {
  return btoa(value).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');
}

const fence = (allocationId: string) =>
  ({
    plane: 'control',
    allocationId,
    providerInstanceId: 'provider_1',
    connectionId: 'connection_1',
    wrapperInstanceId: 'wrapper_1',
  }) as const;

/** The stand-in STS binding of the Cloud Agent workload. */
const sts = {
  async mintTokens(request: MintRequest): Promise<MintResult> {
    return {
      status: 'ok',
      tokens: request.tokens.map(entry => ({
        status: 'issued' as const,
        audience: entry.audience,
        scope: entry.scope,
        token: `uts-dev-sts:cloud-agent-next:${entry.scope}`,
        jti: crypto.randomUUID(),
        expiresAt: Math.floor(Date.now() / 1000) + 300,
      })),
    };
  },
};

/** Asks UTS directly whether a grant still mints, as the broker would. */
async function utsMints(grantId: string): Promise<number> {
  const response = await fetch(`${UTS_ENDPOINTS.development.issuer}/internal/sandbox-tokens`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: 'Bearer uts-dev-sts:cloud-agent-next:uts:sandbox-token.mint',
    },
    body: JSON.stringify({ grant_id: grantId, scope: GATEWAY_SCOPE }),
  });
  await response.body?.cancel();
  return response.status;
}

/**
 * Makes UTS unreachable for one Session DO, as an outage would: an environment with no issuer
 * answers every UTS call `unavailable` before any request leaves.
 */
async function utsReachable(stub: DurableObjectStub<SandboxSessionV2>, reachable: boolean) {
  await runInDurableObject(stub, instance => {
    Object.assign(instance.env, { ENVIRONMENT: reachable ? 'development' : 'unreachable' });
  });
}

type GrantState = {
  current: { grantId: string; allocationId: string } | null;
  retiring: { grantId: string }[];
  retryAt: number | null;
};

async function launch(owner = GRANT_OWNER) {
  const sessionId = `workspace_${crypto.randomUUID()}`;
  const sandboxId = await generateSandboxId(sessionId);
  const kiloSessionId = `ses_${crypto.randomUUID().replaceAll('-', '').slice(0, 26)}`;
  const authorizationId = crypto.randomUUID();
  const now = Date.now();
  const authorization: RuntimeAuthorization = {
    version: 1,
    id: authorizationId,
    resourceKind: 'cloud-agent-next',
    resourceId: sessionId,
    userId: owner,
    authorizationUserId: owner,
    organizationId: GRANT_ORG,
    issuedAt: new Date(now).toISOString(),
    delegationExpiresAt: new Date(now + 60 * 60_000).toISOString(),
    state: 'active',
    bindings: { userPepperDigest: 'null', authorizationPepperDigest: 'null' },
    source: { admissionSource: 'user' },
  };
  const kiloToken = `${b64url(JSON.stringify({ alg: 'none', typ: 'JWT' }))}.${b64url(
    JSON.stringify({
      runtimeAuthorization: { id: authorizationId },
      aud: ['kilo-api', 'kilo-gateway', 'session-ingest'],
      exp: Math.floor(now / 1000) + 30 * 60,
    })
  )}.sig`;
  const stub = sessions.getByName(sessionId);
  const peer = new FakeSandboxPeer();
  await runInDurableObject(stub, instance => {
    Object.assign(instance.env, {
      NEXTAUTH_SECRET: SECRET,
      ENVIRONMENT: 'development',
      SANDBOX_GRANT_ISSUER: 'uts',
      STS: sts,
    });
    instance.sandboxPeerFor = () => peer;
    Reflect.set(instance, 'sandboxPeer', () => peer);
  });
  await expect(
    stub.registerSessionFromMetadata({
      metadata: parseSessionMetadata({
        metadataSchemaVersion: 2,
        identity: {
          sessionId,
          userId: owner,
          orgId: GRANT_ORG,
          createdOnPlatform: 'cloud-agent-web',
        },
        auth: { kiloSessionId, kilocodeToken: kiloToken },
        agent: { mode: 'code', model: 'test/model' },
        repository: { type: 'github', repo: 'acme/widgets', upstreamBranch: 'main' },
        workspace: {
          branchName: 'kilo/test-branch',
          sandboxId,
          sandboxProvider: 'cloudflare-containers',
        },
        lifecycle: { version: 1, timestamp: 1 },
      }),
      sandboxSelection: { provider: 'cloudflare-containers' },
      runtimeAuthorizationSeal: await sealRuntimeAuthorization(authorization, SECRET),
    })
  ).resolves.toEqual({ success: true });
  const state = () =>
    runInDurableObject(stub, (_instance, storage) =>
      storage.storage.get<GrantState>(UTS_SANDBOX_GRANT_KEY)
    );
  return { stub, peer, state };
}

describe('C5 sandbox grant through the Session DO', () => {
  it('issues at allocation, serves only the gateway from the grant, supersedes, and ends on stop with retry', async () => {
    const { stub, peer, state } = await launch();

    // Allocation admission writes the grant before the handle exists.
    const handle = await stub.issueRuntimeCredentialProxyGrant(fence('alloc_1'));
    expect(typeof handle).toBe('string');
    if (typeof handle !== 'string') return;
    const first = (await state())?.current;
    expect(first).toMatchObject({ allocationId: 'alloc_1' });
    if (!first) return;

    // A replay of the same allocation keeps the grant.
    await stub.issueRuntimeCredentialProxyGrant(fence('alloc_1'));
    expect((await state())?.current?.grantId).toBe(first.grantId);

    // The broker's gateway credential is a UTS token minted from that grant.
    peer.runtimeCredentialProxyFence = fence('alloc_1');
    const served = await stub.resolveRuntimeCredentialProxyGrant(handle, undefined, 'kilo-gateway');
    expect(served && 'token' in served).toBe(true);
    if (!served || !('token' in served)) return;
    const claims = decodeJwt(served.token);
    expect(claims).toMatchObject({
      sub: GRANT_OWNER,
      sid: first.grantId,
      org: GRANT_ORG,
      aud: 'kilo-gateway',
      scope: GATEWAY_SCOPE,
      act: { sub: 'cloud-agent-next' },
      sandbox_grant: true,
    });
    expect((claims.exp ?? 0) - (claims.iat ?? 0)).toBeLessThanOrEqual(300);

    // A handle presented under another allocation's fence is denied.
    peer.runtimeCredentialProxyFence = fence('alloc_other');
    await expect(
      stub.resolveRuntimeCredentialProxyGrant(handle, undefined, 'kilo-gateway')
    ).resolves.toBeNull();

    // A new allocation supersedes the grant; the old one ends at UTS.
    const second = await stub.issueRuntimeCredentialProxyGrant(fence('alloc_2'));
    expect(typeof second).toBe('string');
    const superseded = await state();
    expect(superseded?.current?.grantId).not.toBe(first.grantId);
    expect(superseded?.retiring).toEqual([]);
    expect(await utsMints(first.grantId)).toBe(403);
    const secondGrant = superseded?.current?.grantId;
    if (!secondGrant || typeof second !== 'string') return;
    expect(await utsMints(secondGrant)).toBe(200);

    // Workspace stop ends the grant; with UTS unreachable the end stays recorded and the alarm
    // retries it.
    await utsReachable(stub, false);
    await runInDurableObject(stub, async instance => {
      await Reflect.apply(Reflect.get(instance, 'settleWorkspaceStop'), instance, [1, Date.now()]);
    });
    const pending = await state();
    expect(pending?.current).toBeNull();
    expect(pending?.retiring.map(entry => entry.grantId)).toEqual([secondGrant]);
    expect(await utsMints(secondGrant)).toBe(200);
    const alarmAt = await runInDurableObject(stub, (_instance, storage) =>
      storage.storage.getAlarm()
    );
    expect(alarmAt).not.toBeNull();

    await utsReachable(stub, true);
    await runInDurableObject(stub, async (_instance, storage) => {
      await storage.storage.put(UTS_SANDBOX_GRANT_KEY, { ...pending, retryAt: Date.now() });
    });
    await runDurableObjectAlarm(stub);
    const ended = await state();
    expect(ended?.retiring).toEqual([]);
    expect(ended?.retryAt).toBeNull();
    expect(await utsMints(secondGrant)).toBe(403);

    // After the end the gateway credential is denied, never served from the backing token.
    peer.runtimeCredentialProxyFence = fence('alloc_2');
    await expect(
      stub.resolveRuntimeCredentialProxyGrant(second, undefined, 'kilo-gateway')
    ).resolves.toBeNull();
  });

  it('gives a blocked owner no handle', async () => {
    const { stub, state } = await launch(BLOCKED_OWNER);
    await expect(stub.issueRuntimeCredentialProxyGrant(fence('alloc_1'))).resolves.toBeNull();
    expect((await state())?.current ?? null).toBeNull();
  });

  it('ends the grant before deleting the session, and refuses the delete while UTS is unreachable', async () => {
    const { stub, state } = await launch();
    await stub.issueRuntimeCredentialProxyGrant(fence('alloc_1'));
    const grantId = (await state())?.current?.grantId;
    expect(grantId).toBeDefined();
    if (!grantId) return;

    await utsReachable(stub, false);
    // Inside the DO, so the refused delete's rejection is handled where it is raised.
    await runInDurableObject(stub, async instance => {
      await expect(instance.deleteSession()).rejects.toThrow('Sandbox grant end unavailable');
    });
    expect(await utsMints(grantId)).toBe(200);

    await utsReachable(stub, true);
    await stub.deleteSession();
    expect(await utsMints(grantId)).toBe(403);
  });
});
