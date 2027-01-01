import { describe, expect, it, vi } from 'vitest';
import {
  resolveOutboundCredential,
  resolveOutboundCredentials,
  type OutboundCredentialTarget,
} from './resolve-outbound-credential.js';
import { createControlPlaneCredential } from './managed-credential.js';
import { builderCredentialScope } from '../network-secrets/builder-scope.js';
import { builderSandboxId } from '../environment-build/builder-identity.js';

const ENVIRONMENT_ID = '11111111-1111-4111-8111-111111111111';
const OTHER_ENVIRONMENT_ID = '22222222-2222-4222-8222-222222222222';
const SANDBOX_ID = 'sbx-victim';
const SENDER_ID = 'sbx-sender';

function containersNamespace(
  containerIdFor: (logicalId: string) => string,
  containerTarget: OutboundCredentialTarget | null
) {
  const idFromName = vi.fn((logicalId: string) => ({
    toString: () => containerIdFor(logicalId),
  }));
  const outboundCredentialTarget = vi.fn(async () => containerTarget);
  const idFromString = vi.fn((id: string) => id);
  const get = vi.fn(() => ({ outboundCredentialTarget }));
  return { idFromName, idFromString, get, outboundCredentialTarget };
}

function fixture(
  containerIdFor: (logicalId: string) => string = id => `container:${id}`,
  containerTarget: OutboundCredentialTarget | null = null
) {
  const resolveCredential = vi.fn(async () => ({ credential: 'resolved' }));
  const sandboxGetByName = vi.fn(() => ({ resolveCredential }));
  const buildResolveCredential = vi.fn(async () => ({ credential: 'resolved' }));
  const buildGetByName = vi.fn(() => ({ resolveCredential: buildResolveCredential }));
  const containers = containersNamespace(containerIdFor, containerTarget);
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
      resolveOutboundCredential(f.env, {
        ...requestFor(credential, senderContainerId),
        credentialTarget: 'sandbox',
      })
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
    const otherBuilderContainerId = `container:${await builderSandboxId(OTHER_ENVIRONMENT_ID)}`;

    await expect(
      resolveOutboundCredential(f.env, {
        ...requestFor(credential, otherBuilderContainerId),
        credentialTarget: 'environment-build',
      })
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

  it('resolves a stale sandbox alias when the container record is sandbox', async () => {
    const f = fixture(undefined, 'sandbox');
    const credential = createControlPlaneCredential(SANDBOX_ID, 'secret');

    await expect(
      resolveOutboundCredential(f.env, requestFor(credential, `container:${SANDBOX_ID}`))
    ).resolves.toEqual({ credential: 'resolved' });
    expect(f.sandboxGetByName).toHaveBeenCalledExactlyOnceWith(SANDBOX_ID);
    expect(f.containers.outboundCredentialTarget).toHaveBeenCalledOnce();
  });

  it('rejects a sandbox-shaped alias on a legacy builder container', async () => {
    const f = fixture(undefined, 'environment-build');
    const physicalBuilderId = await builderSandboxId(ENVIRONMENT_ID);
    const credential = createControlPlaneCredential(physicalBuilderId, 'secret');

    await expect(
      resolveOutboundCredential(f.env, requestFor(credential, `container:${physicalBuilderId}`))
    ).resolves.toBeNull();
    expect(f.containers.outboundCredentialTarget).toHaveBeenCalledOnce();
    expect(f.sandboxGetByName).not.toHaveBeenCalled();
    expect(f.resolveCredential).not.toHaveBeenCalled();
  });

  it('rejects a legacy sandbox alias outside the container scope before looking up the record', async () => {
    const f = fixture(undefined, 'sandbox');
    const credential = createControlPlaneCredential(SENDER_ID, 'secret');

    await expect(
      resolveOutboundCredential(f.env, requestFor(credential, `container:${SANDBOX_ID}`))
    ).resolves.toBeNull();
    expect(f.containers.get).not.toHaveBeenCalled();
    expect(f.containers.outboundCredentialTarget).not.toHaveBeenCalled();
    expect(f.sandboxGetByName).not.toHaveBeenCalled();
    expect(f.resolveCredential).not.toHaveBeenCalled();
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

  it('rejects a stale sandbox alias when the container record has no target', async () => {
    const f = fixture(undefined, null);
    const credential = createControlPlaneCredential(SANDBOX_ID, 'secret');

    await expect(
      resolveOutboundCredential(f.env, requestFor(credential, `container:${SANDBOX_ID}`))
    ).resolves.toBeNull();
    expect(f.containers.outboundCredentialTarget).toHaveBeenCalledOnce();
    expect(f.sandboxGetByName).not.toHaveBeenCalled();
    expect(f.resolveCredential).not.toHaveBeenCalled();
  });

  it('rejects a stale sandbox alias when the recorded target is not recognized', async () => {
    const f = fixture();
    f.containers.outboundCredentialTarget.mockResolvedValueOnce(
      'unexpected' as unknown as OutboundCredentialTarget
    );
    const credential = createControlPlaneCredential(SANDBOX_ID, 'secret');

    await expect(
      resolveOutboundCredential(f.env, requestFor(credential, `container:${SANDBOX_ID}`))
    ).resolves.toBeNull();
    expect(f.containers.outboundCredentialTarget).toHaveBeenCalledOnce();
    expect(f.sandboxGetByName).not.toHaveBeenCalled();
    expect(f.resolveCredential).not.toHaveBeenCalled();
  });

  it('treats an older container receiver without outboundCredentialTarget as having no target', async () => {
    const f = fixture();
    f.containers.outboundCredentialTarget.mockRejectedValueOnce(
      new TypeError('The RPC receiver does not implement the method "outboundCredentialTarget"')
    );
    const credential = createControlPlaneCredential(SANDBOX_ID, 'secret');

    await expect(
      resolveOutboundCredential(f.env, requestFor(credential, `container:${SANDBOX_ID}`))
    ).resolves.toBeNull();
    expect(f.sandboxGetByName).not.toHaveBeenCalled();
  });

  it('sanitizes a container record lookup failure with its retryable flag', async () => {
    const f = fixture();
    f.containers.outboundCredentialTarget.mockRejectedValueOnce(
      Object.assign(new Error('record unavailable'), { retryable: true })
    );
    const credential = createControlPlaneCredential(SANDBOX_ID, 'secret');

    await expect(
      resolveOutboundCredential(f.env, requestFor(credential, `container:${SANDBOX_ID}`))
    ).rejects.toMatchObject({
      message: 'Control-plane authorization unavailable',
      retryable: true,
    });
    expect(f.sandboxGetByName).not.toHaveBeenCalled();
    expect(f.resolveCredential).not.toHaveBeenCalled();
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

  it('rejects empty container IDs and kilo aliases', async () => {
    const f = fixture(id => `container:${id}`);
    const sandboxCredential = createControlPlaneCredential(SANDBOX_ID, 'secret');
    const validContainerId = `container:${SANDBOX_ID}`;

    await expect(
      resolveOutboundCredential(f.env, requestFor(sandboxCredential, ''))
    ).resolves.toBeNull();

    const kilo = createControlPlaneCredential(SANDBOX_ID, 'kilo');
    await expect(
      resolveOutboundCredential(f.env, requestFor(kilo, validContainerId))
    ).resolves.toBeNull();
    expect(f.sandboxGetByName).not.toHaveBeenCalled();
    expect(f.buildGetByName).not.toHaveBeenCalled();
  });

  it('reports missing bindings as unavailable rather than an unknown alias', async () => {
    const f = fixture(id => `container:${id}`);
    const sandboxCredential = createControlPlaneCredential(SANDBOX_ID, 'secret');
    const validContainerId = `container:${SANDBOX_ID}`;

    await expect(
      resolveOutboundCredential(
        { ...f.env, SANDBOX_CONTAINERS: undefined } as unknown as Cloudflare.Env,
        requestFor(sandboxCredential, validContainerId)
      )
    ).rejects.toMatchObject({
      message: 'Control-plane authorization unavailable',
      retryable: false,
    });
    await expect(
      resolveOutboundCredential(
        { ...f.env, SANDBOX_CONTROL: undefined } as unknown as Cloudflare.Env,
        {
          ...requestFor(sandboxCredential, validContainerId),
          credentialTarget: 'sandbox',
        }
      )
    ).rejects.toMatchObject({
      message: 'Control-plane authorization unavailable',
      retryable: false,
    });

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
    ).rejects.toMatchObject({
      message: 'Control-plane authorization unavailable',
      retryable: false,
    });
  });
});

describe('resolveOutboundCredentials batch routing', () => {
  it('groups sandbox aliases into one resolveNetworkSecrets RPC per target DO', async () => {
    const f = fixture();
    const first = createControlPlaneCredential(SANDBOX_ID, 'secret');
    const second = createControlPlaneCredential(SANDBOX_ID, 'secret');
    const resolveNetworkSecrets = vi.fn(
      async ({ credentials }: { credentials: readonly string[] }) =>
        credentials.map((credential, index) => ({
          ok: true as const,
          result: { type: 'network', key: `KEY_${index}`, credential },
        }))
    );
    const getByName = vi.fn(() => ({ resolveNetworkSecrets }));
    const env = {
      ...f.env,
      SANDBOX_CONTROL: { getByName },
    } as unknown as Cloudflare.Env;

    const outcomes = await resolveOutboundCredentials(env, {
      credentials: [first, second],
      outboundContainerId: `container:${SANDBOX_ID}`,
      url: 'https://api.example.com/resource',
      method: 'GET',
      credentialTarget: 'sandbox',
    });

    expect(outcomes).toEqual([
      { ok: true, result: { type: 'network', key: 'KEY_0', credential: first } },
      { ok: true, result: { type: 'network', key: 'KEY_1', credential: second } },
    ]);
    expect(getByName).toHaveBeenCalledExactlyOnceWith(SANDBOX_ID);
    expect(resolveNetworkSecrets).toHaveBeenCalledExactlyOnceWith({
      credentials: [first, second],
      outboundContainerId: `container:${SANDBOX_ID}`,
      url: 'https://api.example.com/resource',
      method: 'GET',
    });
    expect(f.resolveCredential).not.toHaveBeenCalled();
  });

  it('falls back to resolveCredential for older stubs and memoizes target lookup', async () => {
    const f = fixture(undefined, 'sandbox');
    const first = createControlPlaneCredential(SANDBOX_ID, 'secret');
    const second = createControlPlaneCredential(SANDBOX_ID, 'secret');

    const outcomes = await resolveOutboundCredentials(f.env, {
      credentials: [first, second],
      outboundContainerId: `container:${SANDBOX_ID}`,
      url: 'https://api.example.com/resource',
      method: 'GET',
    });

    expect(outcomes).toEqual([
      { ok: true, result: { credential: 'resolved' } },
      { ok: true, result: { credential: 'resolved' } },
    ]);
    expect(f.containers.outboundCredentialTarget).toHaveBeenCalledOnce();
    expect(f.resolveCredential).toHaveBeenCalledTimes(2);
  });

  it('fails closed non-retryably when a DO returns the wrong batch length', async () => {
    const f = fixture();
    const first = createControlPlaneCredential(SANDBOX_ID, 'secret');
    const second = createControlPlaneCredential(SANDBOX_ID, 'secret');
    const resolveNetworkSecrets = vi.fn(async () => [{ ok: true as const, result: null }]);
    const env = {
      ...f.env,
      SANDBOX_CONTROL: { getByName: () => ({ resolveNetworkSecrets }) },
    } as unknown as Cloudflare.Env;

    const outcomes = await resolveOutboundCredentials(env, {
      credentials: [first, second],
      outboundContainerId: `container:${SANDBOX_ID}`,
      url: 'https://api.example.com/resource',
      method: 'GET',
      credentialTarget: 'sandbox',
    });

    expect(outcomes).toEqual([
      { ok: false, retryable: false },
      { ok: false, retryable: false },
    ]);
    expect(f.resolveCredential).not.toHaveBeenCalled();
  });

  it('preserves denial and retryable failure entries from the batched DO', async () => {
    const f = fixture();
    const first = createControlPlaneCredential(SANDBOX_ID, 'secret');
    const second = createControlPlaneCredential(SANDBOX_ID, 'secret');
    const resolveNetworkSecrets = vi.fn(async () => [
      {
        ok: true as const,
        result: { type: 'network-denied' as const, key: 'FIRST', reason: 'host_mismatch' as const },
      },
      { ok: false as const, retryable: true },
    ]);
    const env = {
      ...f.env,
      SANDBOX_CONTROL: { getByName: () => ({ resolveNetworkSecrets }) },
    } as unknown as Cloudflare.Env;

    const outcomes = await resolveOutboundCredentials(env, {
      credentials: [first, second],
      outboundContainerId: `container:${SANDBOX_ID}`,
      url: 'https://api.example.com/resource',
      method: 'GET',
      credentialTarget: 'sandbox',
    });

    expect(outcomes).toEqual([
      {
        ok: true,
        result: { type: 'network-denied', key: 'FIRST', reason: 'host_mismatch' },
      },
      { ok: false, retryable: true },
    ]);
  });

  it('groups builder aliases by environment and calls the build DO once', async () => {
    const f = fixture();
    const physicalBuilderId = await builderSandboxId(ENVIRONMENT_ID);
    const first = createControlPlaneCredential(builderCredentialScope(ENVIRONMENT_ID), 'secret');
    const second = createControlPlaneCredential(builderCredentialScope(ENVIRONMENT_ID), 'secret');
    const resolveNetworkSecrets = vi.fn(
      async ({ credentials }: { credentials: readonly string[] }) =>
        credentials.map(() => ({ ok: true as const, result: { type: 'network' } }))
    );
    const buildGetByName = vi.fn(() => ({ resolveNetworkSecrets }));
    const env = {
      ...f.env,
      ENVIRONMENT_BUILD: { getByName: buildGetByName },
    } as unknown as Cloudflare.Env;

    const outcomes = await resolveOutboundCredentials(env, {
      credentials: [first, second],
      outboundContainerId: `container:${physicalBuilderId}`,
      url: 'https://api.example.com/resource',
      method: 'GET',
      credentialTarget: 'environment-build',
    });

    expect(outcomes).toEqual([
      { ok: true, result: { type: 'network' } },
      { ok: true, result: { type: 'network' } },
    ]);
    expect(buildGetByName).toHaveBeenCalledExactlyOnceWith(ENVIRONMENT_ID);
    expect(resolveNetworkSecrets).toHaveBeenCalledOnce();
    expect(f.buildResolveCredential).not.toHaveBeenCalled();
  });

  it('calls batched RPC methods directly on the stub instead of a detached handle', async () => {
    const f = fixture();
    const credential = createControlPlaneCredential(SANDBOX_ID, 'secret');
    const resolveNetworkSecrets = vi.fn(
      async ({ credentials }: { credentials: readonly string[] }) =>
        credentials.map(() => ({ ok: true as const, result: null }))
    );
    const detachedTrap = new Proxy(resolveNetworkSecrets, {
      get(target, property, receiver) {
        if (property === 'call') throw new Error('detached RPC method handle');
        return Reflect.get(target, property, receiver);
      },
    });
    const env = {
      ...f.env,
      SANDBOX_CONTROL: { getByName: () => ({ resolveNetworkSecrets: detachedTrap }) },
    } as unknown as Cloudflare.Env;

    await expect(
      resolveOutboundCredentials(env, {
        credentials: [credential],
        outboundContainerId: `container:${SANDBOX_ID}`,
        url: 'https://api.example.com/resource',
        method: 'GET',
        credentialTarget: 'sandbox',
      })
    ).resolves.toEqual([{ ok: true, result: null }]);
    expect(resolveNetworkSecrets).toHaveBeenCalledOnce();
  });

  it('falls back to resolveCredential when the receiver lacks resolveNetworkSecrets', async () => {
    const f = fixture();
    const first = createControlPlaneCredential(SANDBOX_ID, 'secret');
    const second = createControlPlaneCredential(SANDBOX_ID, 'secret');
    const resolveNetworkSecrets = vi.fn(async () => {
      throw new TypeError('The RPC receiver does not implement the method "resolveNetworkSecrets"');
    });
    const resolveCredential = vi.fn(async (input: { credential: string }) => {
      return { credential: input.credential };
    });
    const env = {
      ...f.env,
      SANDBOX_CONTROL: {
        getByName: () => ({ resolveNetworkSecrets, resolveCredential }),
      },
    } as unknown as Cloudflare.Env;

    const outcomes = await resolveOutboundCredentials(env, {
      credentials: [first, second],
      outboundContainerId: `container:${SANDBOX_ID}`,
      url: 'https://api.example.com/resource',
      method: 'GET',
      credentialTarget: 'sandbox',
    });

    expect(outcomes).toEqual([
      { ok: true, result: { credential: first } },
      { ok: true, result: { credential: second } },
    ]);
    expect(resolveNetworkSecrets).toHaveBeenCalledOnce();
    expect(resolveCredential).toHaveBeenCalledTimes(2);
  });

  it('treats an older container receiver without outboundCredentialTarget as having no target', async () => {
    const f = fixture(undefined, 'sandbox');
    f.containers.outboundCredentialTarget.mockRejectedValueOnce(
      new TypeError('The RPC receiver does not implement the method "outboundCredentialTarget"')
    );
    const credential = createControlPlaneCredential(SANDBOX_ID, 'secret');

    await expect(
      resolveOutboundCredentials(f.env, {
        credentials: [credential],
        outboundContainerId: `container:${SANDBOX_ID}`,
        url: 'https://api.example.com/resource',
        method: 'GET',
      })
    ).resolves.toEqual([{ ok: true, result: null }]);
    expect(f.resolveCredential).not.toHaveBeenCalled();
  });
});
