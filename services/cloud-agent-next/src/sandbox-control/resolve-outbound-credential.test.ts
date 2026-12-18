import { describe, expect, it, vi } from 'vitest';
import { resolveOutboundCredential } from './resolve-outbound-credential.js';
import { createControlPlaneCredential } from './managed-credential.js';
import { builderCredentialScope } from '../network-secrets/builder-scope.js';
import { builderSandboxId } from '../environment-build/builder-identity.js';

const ENVIRONMENT_ID = '11111111-1111-4111-8111-111111111111';
const SANDBOX_ID = 'sbx-victim';
const SENDER_ID = 'sbx-sender';

function containersNamespace(containerIdFor: (logicalId: string) => string) {
  const idFromName = vi.fn((logicalId: string) => ({
    toString: () => containerIdFor(logicalId),
  }));
  return { idFromName };
}

function fixture(containerIdFor: (logicalId: string) => string = id => `container:${id}`) {
  const resolveCredential = vi.fn(async () => ({ credential: 'resolved' }));
  const sandboxGetByName = vi.fn(() => ({ resolveCredential }));
  const buildResolveCredential = vi.fn(async () => ({ credential: 'resolved' }));
  const buildGetByName = vi.fn(() => ({ resolveCredential: buildResolveCredential }));
  const containers = containersNamespace(containerIdFor);
  const env = {
    SANDBOX_CONTAINERS: containers,
    SANDBOX_CONTROL: { getByName: sandboxGetByName },
    ENVIRONMENT_BUILD: { getByName: buildGetByName },
  } as unknown as Cloudflare.Env;
  return {
    env,
    containers,
    resolveCredential,
    sandboxGetByName,
    buildResolveCredential,
    buildGetByName,
  };
}

function requestFor(credential: string, outboundContainerId: string) {
  return {
    credential,
    outboundContainerId,
    url: 'https://api.example.com/resource',
    method: 'GET',
  };
}

describe('resolveOutboundCredential routing authentication', () => {
  it('rejects a forged sandbox alias without looking up the target DO', async () => {
    const f = fixture();
    const credential = createControlPlaneCredential(SANDBOX_ID, 'secret');
    const senderContainerId = `container:${SENDER_ID}`;

    await expect(
      resolveOutboundCredential(f.env, requestFor(credential, senderContainerId))
    ).resolves.toBeNull();
    expect(f.sandboxGetByName).not.toHaveBeenCalled();
    expect(f.resolveCredential).not.toHaveBeenCalled();
  });

  it('rejects a forged builder alias without looking up the target DO', async () => {
    const f = fixture();
    const credential = createControlPlaneCredential(
      builderCredentialScope(ENVIRONMENT_ID),
      'github'
    );

    await expect(
      resolveOutboundCredential(f.env, requestFor(credential, 'container:another-builder'))
    ).resolves.toBeNull();
    expect(f.buildGetByName).not.toHaveBeenCalled();
    expect(f.buildResolveCredential).not.toHaveBeenCalled();
  });

  it('rejects a builder using its own physical container ID to target sandbox control', async () => {
    const f = fixture();
    const physicalBuilderId = await builderSandboxId(ENVIRONMENT_ID);
    // The alias names the builder's own physical ID, so only the namespace guard rejects it.
    const credential = createControlPlaneCredential(physicalBuilderId, 'secret');

    await expect(
      resolveOutboundCredential(f.env, {
        ...requestFor(credential, `container:${physicalBuilderId}`),
        credentialTarget: 'environment-build',
      })
    ).resolves.toBeNull();
    expect(f.sandboxGetByName).not.toHaveBeenCalled();
  });

  it('rejects a sandbox targeting environment build', async () => {
    const f = fixture();
    const physicalBuilderId = await builderSandboxId(ENVIRONMENT_ID);
    const credential = createControlPlaneCredential(
      builderCredentialScope(ENVIRONMENT_ID),
      'github'
    );

    await expect(
      resolveOutboundCredential(f.env, {
        ...requestFor(credential, `container:${physicalBuilderId}`),
        credentialTarget: 'sandbox',
      })
    ).resolves.toBeNull();
    expect(f.buildGetByName).not.toHaveBeenCalled();
  });

  it('resolves a legitimate sandbox alias and forwards only the DO RPC contract fields', async () => {
    const f = fixture();
    const credential = createControlPlaneCredential(SANDBOX_ID, 'secret');
    const request = {
      ...requestFor(credential, `container:${SANDBOX_ID}`),
      credentialTarget: 'sandbox' as const,
    };

    await expect(resolveOutboundCredential(f.env, request)).resolves.toEqual({
      credential: 'resolved',
    });
    expect(f.sandboxGetByName).toHaveBeenCalledExactlyOnceWith(SANDBOX_ID);
    expect(f.resolveCredential).toHaveBeenCalledExactlyOnceWith({
      credential,
      outboundContainerId: request.outboundContainerId,
      url: request.url,
      method: request.method,
    });
  });

  it('resolves a legitimate builder alias using the builder physical container ID', async () => {
    const f = fixture();
    const physicalBuilderId = await builderSandboxId(ENVIRONMENT_ID);
    const credential = createControlPlaneCredential(
      builderCredentialScope(ENVIRONMENT_ID),
      'github'
    );
    const request = {
      ...requestFor(credential, `container:${physicalBuilderId}`),
      credentialTarget: 'environment-build' as const,
    };

    await expect(resolveOutboundCredential(f.env, request)).resolves.toEqual({
      credential: 'resolved',
    });
    expect(f.buildGetByName).toHaveBeenCalledExactlyOnceWith(ENVIRONMENT_ID);
    expect(f.buildResolveCredential).toHaveBeenCalledExactlyOnceWith({
      credential,
      outboundContainerId: request.outboundContainerId,
      url: request.url,
      method: request.method,
    });
  });

  it('fails closed for missing bindings, empty container IDs, and kilo aliases', async () => {
    const f = fixture(id => `container:${id}`);
    const sandboxCredential = createControlPlaneCredential(SANDBOX_ID, 'secret');
    const validContainerId = `container:${SANDBOX_ID}`;

    await expect(
      resolveOutboundCredential(f.env, requestFor(sandboxCredential, ''))
    ).resolves.toBeNull();
    await expect(
      resolveOutboundCredential(
        { ...f.env, SANDBOX_CONTAINERS: undefined } as unknown as Cloudflare.Env,
        requestFor(sandboxCredential, validContainerId)
      )
    ).resolves.toBeNull();
    await expect(
      resolveOutboundCredential(
        { ...f.env, SANDBOX_CONTROL: undefined } as unknown as Cloudflare.Env,
        requestFor(sandboxCredential, validContainerId)
      )
    ).resolves.toBeNull();

    const physicalBuilderId = await builderSandboxId(ENVIRONMENT_ID);
    const builderCredential = createControlPlaneCredential(
      builderCredentialScope(ENVIRONMENT_ID),
      'github'
    );
    await expect(
      resolveOutboundCredential(
        { ...f.env, ENVIRONMENT_BUILD: undefined } as unknown as Cloudflare.Env,
        requestFor(builderCredential, `container:${physicalBuilderId}`)
      )
    ).resolves.toBeNull();

    const kilo = createControlPlaneCredential(SANDBOX_ID, 'kilo');
    await expect(
      resolveOutboundCredential(f.env, requestFor(kilo, validContainerId))
    ).resolves.toBeNull();
    expect(f.sandboxGetByName).not.toHaveBeenCalled();
    expect(f.buildGetByName).not.toHaveBeenCalled();
  });
});
