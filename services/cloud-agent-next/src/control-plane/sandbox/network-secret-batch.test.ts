import { createPublicKey } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { encryptWithPublicKey } from '@kilocode/encryption';
import { NETWORK_SECRET_LIMITS } from '@kilocode/worker-utils/network-secrets';
import { networkSecretFixture } from '../../../test/helpers/network-secrets.js';
import { createControlPlaneCredential } from '../../sandbox-control/managed-credential.js';
import type { NetworkSecretBatchResolution } from '../../network-secrets/contract.js';

vi.mock('cloudflare:workers', () => ({ DurableObject: class {} }));

const { SandboxControlV2 } = await import('./sandbox-do.js');

const CONTAINER_ID = 'synthetic-container';

function addSecondGrant(
  fixture: Awaited<ReturnType<typeof networkSecretFixture>>,
  overrides: { value?: string } = {}
) {
  const first = fixture.grant.networkSecrets?.[0];
  if (!first || !('envelope' in first)) throw new Error('Missing network secret fixture');
  const alias = createControlPlaneCredential(fixture.preparation.sandboxId, 'secret');
  const value = overrides.value ?? 'synthetic-second-network-value';
  const publicKeyPem = createPublicKey(fixture.privateKeyPem)
    .export({ type: 'spki', format: 'pem' })
    .toString();
  fixture.grant.networkSecrets?.push({
    key: 'SECOND_TOKEN',
    alias,
    envelope: encryptWithPublicKey(value, Buffer.from(publicKeyPem)),
    allowedHosts: first.allowedHosts,
    locations: first.locations,
  });
  return { alias, value };
}

function workspaceRpc(fixture: Awaited<ReturnType<typeof networkSecretFixture>>) {
  const enqueue = vi.fn(<T>(task: () => Promise<T>): Promise<T> => task());
  const envelopeKeys = vi.fn(() => fixture.keys);
  const workspaceNetworkSecretAuthority = vi.fn(() => ({
    workspaceId: fixture.preparation.sessionId,
    ownerId: fixture.preparation.source.userId,
    memberId: fixture.preparation.sessionId,
    grants: fixture.grant.networkSecrets ?? [],
  }));
  const instance = Object.assign(Object.create(SandboxControlV2.prototype), {
    initialized: Promise.resolve(),
    sandboxId: fixture.preparation.sandboxId,
    env: fixture.preparation.env,
    enqueue,
    envelopeKeys,
    workspaceNetworkSecretAuthority,
    owners: {
      provider: { kind: () => 'cloudflare-containers' },
      allocation: {
        read: async () => ({ kind: 'connected', allocationId: 'synthetic-allocation' }),
      },
      credentials: { outboundContainerId: () => CONTAINER_ID },
    },
  }) as {
    resolveNetworkSecrets(input: {
      credentials: readonly string[];
      outboundContainerId: string;
      url: string;
      method: string;
    }): Promise<NetworkSecretBatchResolution[]>;
  };
  return { instance, enqueue, envelopeKeys, workspaceNetworkSecretAuthority };
}

describe('SandboxControlV2.resolveNetworkSecrets workspace batch path', () => {
  it('resolves every workspace alias with one match and confirm pass', async () => {
    const fixture = await networkSecretFixture();
    const second = addSecondGrant(fixture);
    const { instance, envelopeKeys } = workspaceRpc(fixture);

    const outcomes = await instance.resolveNetworkSecrets({
      credentials: [fixture.alias, second.alias],
      outboundContainerId: CONTAINER_ID,
      url: 'https://api.example.com/',
      method: 'GET',
    });

    expect(outcomes).toEqual([
      {
        ok: true,
        result: expect.objectContaining({ type: 'network', key: 'SERVICE_TOKEN' }),
      },
      {
        ok: true,
        result: expect.objectContaining({ type: 'network', key: 'SECOND_TOKEN' }),
      },
    ]);
    expect(envelopeKeys).toHaveBeenCalledTimes(2);
  });

  it('deduplicates repeated aliases before opening an envelope', async () => {
    const fixture = await networkSecretFixture();
    const { instance, envelopeKeys } = workspaceRpc(fixture);

    const outcomes = await instance.resolveNetworkSecrets({
      credentials: [fixture.alias, fixture.alias],
      outboundContainerId: CONTAINER_ID,
      url: 'https://api.example.com/',
      method: 'GET',
    });

    expect(outcomes).toHaveLength(2);
    expect(outcomes[0]).toEqual(outcomes[1]);
    expect(outcomes[0]).toMatchObject({ ok: true });
    expect(envelopeKeys).toHaveBeenCalledTimes(1);
  });

  it('rejects batches over the distinct alias limit before workspace lookup', async () => {
    const fixture = await networkSecretFixture();
    const { instance, enqueue, envelopeKeys, workspaceNetworkSecretAuthority } =
      workspaceRpc(fixture);
    const credentials = Array.from({ length: NETWORK_SECRET_LIMITS.MAX_SECRETS + 1 }, () =>
      createControlPlaneCredential(fixture.preparation.sandboxId, 'secret')
    );

    const outcomes = await instance.resolveNetworkSecrets({
      credentials,
      outboundContainerId: CONTAINER_ID,
      url: 'https://api.example.com/',
      method: 'GET',
    });

    expect(outcomes).toHaveLength(credentials.length);
    expect(outcomes.every(outcome => !outcome.ok && !outcome.retryable)).toBe(true);
    expect(enqueue).not.toHaveBeenCalled();
    expect(envelopeKeys).not.toHaveBeenCalled();
    expect(workspaceNetworkSecretAuthority).not.toHaveBeenCalled();
  });

  it('keeps the deduplicated resolver off the DO RPC surface', () => {
    expect('resolveUniqueNetworkSecrets' in SandboxControlV2.prototype).toBe(false);
  });
});
