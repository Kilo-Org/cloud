import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  OUTBOUND_CREDENTIAL_RPC_TIMEOUT_MS,
  readRecordedContainerTarget,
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

  it('treats a container namespace without recorded-target lookups as having no target', async () => {
    const credential = createControlPlaneCredential(SANDBOX_ID, 'secret');
    const env = {
      SANDBOX_CONTAINERS: {
        idFromName: (id: string) => ({ toString: () => `container:${id}` }),
      },
      SANDBOX_CONTROL: { getByName: vi.fn(() => ({ resolveCredential: vi.fn() })) },
    } as unknown as Cloudflare.Env;

    await expect(
      resolveOutboundCredentials(env, {
        credentials: [credential],
        outboundContainerId: `container:${SANDBOX_ID}`,
        url: 'https://api.example.com/resource',
        method: 'GET',
      })
    ).resolves.toEqual([{ ok: true, result: null }]);
  });

  it('returns null outcomes for invalid, kilo, wrong-container, and target-mismatched aliases', async () => {
    const f = fixture();
    const sandboxCredential = createControlPlaneCredential(SANDBOX_ID, 'secret');
    const builderCredential = createControlPlaneCredential(
      builderCredentialScope(ENVIRONMENT_ID),
      'secret'
    );
    const kiloCredential = createControlPlaneCredential(SANDBOX_ID, 'kilo');
    const physicalBuilderId = await builderSandboxId(ENVIRONMENT_ID);

    await expect(
      resolveOutboundCredentials(f.env, {
        credentials: ['not-a-control-credential', kiloCredential, sandboxCredential],
        outboundContainerId: `container:${SENDER_ID}`,
        url: 'https://api.example.com/resource',
        method: 'GET',
      })
    ).resolves.toEqual([
      { ok: true, result: null },
      { ok: true, result: null },
      { ok: true, result: null },
    ]);
    await expect(
      resolveOutboundCredentials(f.env, {
        credentials: [sandboxCredential],
        outboundContainerId: '',
        url: 'https://api.example.com/resource',
        method: 'GET',
      })
    ).resolves.toEqual([{ ok: true, result: null }]);
    await expect(
      resolveOutboundCredentials(f.env, {
        credentials: [sandboxCredential],
        outboundContainerId: `container:${SANDBOX_ID}`,
        url: 'https://api.example.com/resource',
        method: 'GET',
        credentialTarget: 'environment-build',
      })
    ).resolves.toEqual([{ ok: true, result: null }]);
    await expect(
      resolveOutboundCredentials(f.env, {
        credentials: [builderCredential],
        outboundContainerId: `container:${physicalBuilderId}`,
        url: 'https://api.example.com/resource',
        method: 'GET',
        credentialTarget: 'sandbox',
      })
    ).resolves.toEqual([{ ok: true, result: null }]);
    await expect(
      resolveOutboundCredentials(f.env, {
        credentials: [builderCredential],
        outboundContainerId: `container:${SENDER_ID}`,
        url: 'https://api.example.com/resource',
        method: 'GET',
        credentialTarget: 'environment-build',
      })
    ).resolves.toEqual([{ ok: true, result: null }]);
    expect(f.sandboxGetByName).not.toHaveBeenCalled();
    expect(f.buildGetByName).not.toHaveBeenCalled();
    expect(f.containers.outboundCredentialTarget).not.toHaveBeenCalled();
  });

  it('reports missing container namespaces and isolated match failures with retryable flags', async () => {
    const credential = createControlPlaneCredential(SANDBOX_ID, 'secret');
    const request = {
      credentials: [credential],
      outboundContainerId: `container:${SANDBOX_ID}`,
      url: 'https://api.example.com/resource',
      method: 'GET',
    };
    const env = {
      SANDBOX_CONTROL: { getByName: vi.fn() },
    } as unknown as Cloudflare.Env;

    await expect(resolveOutboundCredentials(env, request)).resolves.toEqual([
      { ok: false, retryable: false },
    ]);
    await expect(
      resolveOutboundCredentials(env, {
        ...request,
        credentials: [createControlPlaneCredential(SANDBOX_ID, 'kilo'), credential],
        outboundContainerId: '',
      })
    ).resolves.toEqual([
      { ok: true, result: null },
      { ok: true, result: null },
    ]);
    await expect(
      resolveOutboundCredentials(env, { ...request, credentialTarget: 'environment-build' })
    ).resolves.toEqual([{ ok: false, retryable: false }]);

    const retryable = fixture();
    retryable.containers.idFromName.mockImplementationOnce(() => {
      throw Object.assign(new Error('namespace unavailable'), { retryable: true });
    });
    await expect(resolveOutboundCredentials(retryable.env, request)).resolves.toEqual([
      { ok: false, retryable: true },
    ]);
    expect(retryable.sandboxGetByName).not.toHaveBeenCalled();

    const nonRetryable = fixture();
    nonRetryable.containers.idFromName.mockImplementationOnce(() => {
      throw new Error('namespace unavailable');
    });
    await expect(resolveOutboundCredentials(nonRetryable.env, request)).resolves.toEqual([
      { ok: false, retryable: false },
    ]);
    expect(nonRetryable.sandboxGetByName).not.toHaveBeenCalled();
  });

  it('reports recorded-target lookup failures per entry with retryable flags', async () => {
    const credential = createControlPlaneCredential(SANDBOX_ID, 'secret');
    const request = {
      credentials: [credential],
      outboundContainerId: `container:${SANDBOX_ID}`,
      url: 'https://api.example.com/resource',
      method: 'GET',
    };
    const retryable = fixture(undefined, 'sandbox');
    retryable.containers.outboundCredentialTarget.mockRejectedValueOnce(
      Object.assign(new Error('record unavailable'), { retryable: true })
    );
    await expect(resolveOutboundCredentials(retryable.env, request)).resolves.toEqual([
      { ok: false, retryable: true },
    ]);
    expect(retryable.sandboxGetByName).not.toHaveBeenCalled();

    const nonRetryable = fixture(undefined, 'sandbox');
    nonRetryable.containers.outboundCredentialTarget.mockRejectedValueOnce(
      new Error('record unavailable')
    );
    await expect(resolveOutboundCredentials(nonRetryable.env, request)).resolves.toEqual([
      { ok: false, retryable: false },
    ]);
    expect(nonRetryable.sandboxGetByName).not.toHaveBeenCalled();
  });

  it('treats a container stub without outboundCredentialTarget as having no target', async () => {
    const credential = createControlPlaneCredential(SANDBOX_ID, 'secret');
    const env = {
      SANDBOX_CONTAINERS: {
        idFromName: (id: string) => ({ toString: () => `container:${id}` }),
        idFromString: (id: string) => id,
        get: () => ({}),
      },
      SANDBOX_CONTROL: { getByName: vi.fn(() => ({ resolveCredential: vi.fn() })) },
    } as unknown as Cloudflare.Env;

    await expect(
      resolveOutboundCredentials(env, {
        credentials: [credential],
        outboundContainerId: `container:${SANDBOX_ID}`,
        url: 'https://api.example.com/resource',
        method: 'GET',
      })
    ).resolves.toEqual([{ ok: true, result: null }]);
  });

  it('fails closed to no target when the container id lookup throws', async () => {
    const credential = createControlPlaneCredential(SANDBOX_ID, 'secret');
    const env = {
      SANDBOX_CONTAINERS: {
        idFromName: (id: string) => ({ toString: () => `container:${id}` }),
        idFromString: () => {
          throw Object.assign(new Error('lookup failed'), { retryable: true });
        },
        get: vi.fn(),
      },
      SANDBOX_CONTROL: { getByName: vi.fn(() => ({ resolveCredential: vi.fn() })) },
    } as unknown as Cloudflare.Env;

    await expect(
      resolveOutboundCredentials(env, {
        credentials: [credential],
        outboundContainerId: `container:${SANDBOX_ID}`,
        url: 'https://api.example.com/resource',
        method: 'GET',
      })
    ).resolves.toEqual([{ ok: true, result: null }]);
  });

  it('reports missing target bindings and throwing group lookups per entry', async () => {
    const sandboxCredential = createControlPlaneCredential(SANDBOX_ID, 'secret');
    const sandboxRequest = {
      credentials: [sandboxCredential],
      outboundContainerId: `container:${SANDBOX_ID}`,
      url: 'https://api.example.com/resource',
      method: 'GET',
      credentialTarget: 'sandbox' as const,
    };
    const noSandboxControl = fixture();
    const envNoSandboxControl = {
      ...noSandboxControl.env,
      SANDBOX_CONTROL: undefined,
    } as unknown as Cloudflare.Env;
    await expect(resolveOutboundCredentials(envNoSandboxControl, sandboxRequest)).resolves.toEqual([
      { ok: false, retryable: false },
    ]);

    const builderCredential = createControlPlaneCredential(
      builderCredentialScope(ENVIRONMENT_ID),
      'secret'
    );
    const physicalBuilderId = await builderSandboxId(ENVIRONMENT_ID);
    const noEnvironmentBuild = fixture();
    const envNoEnvironmentBuild = {
      ...noEnvironmentBuild.env,
      ENVIRONMENT_BUILD: undefined,
    } as unknown as Cloudflare.Env;
    await expect(
      resolveOutboundCredentials(envNoEnvironmentBuild, {
        credentials: [builderCredential],
        outboundContainerId: `container:${physicalBuilderId}`,
        url: 'https://api.example.com/resource',
        method: 'GET',
        credentialTarget: 'environment-build',
      })
    ).resolves.toEqual([{ ok: false, retryable: false }]);

    const throwing = fixture();
    const getByName = vi.fn(() => {
      throw Object.assign(new Error('stub unavailable'), { retryable: true });
    });
    await expect(
      resolveOutboundCredentials(
        { ...throwing.env, SANDBOX_CONTROL: { getByName } } as unknown as Cloudflare.Env,
        sandboxRequest
      )
    ).resolves.toEqual([{ ok: false, retryable: true }]);
    expect(throwing.resolveCredential).not.toHaveBeenCalled();
  });

  it('does not fall back for unrelated RPC failures and preserves retryable errors', async () => {
    const f = fixture();
    const credential = createControlPlaneCredential(SANDBOX_ID, 'secret');
    const request = {
      credentials: [credential],
      outboundContainerId: `container:${SANDBOX_ID}`,
      url: 'https://api.example.com/resource',
      method: 'GET',
      credentialTarget: 'sandbox' as const,
    };
    const resolveCredential = vi.fn(async () => ({ credential: 'fallback' }));

    const wrongMethod = vi.fn(async () => {
      throw new Error('The RPC receiver does not implement the method "outboundCredentialTarget"');
    });
    await expect(
      resolveOutboundCredentials(
        {
          ...f.env,
          SANDBOX_CONTROL: {
            getByName: () => ({ resolveNetworkSecrets: wrongMethod, resolveCredential }),
          },
        } as unknown as Cloudflare.Env,
        request
      )
    ).resolves.toEqual([{ ok: false, retryable: false }]);
    expect(resolveCredential).not.toHaveBeenCalled();

    const retryableFailure = vi.fn(async () => {
      throw Object.assign(new Error('resolveNetworkSecrets transport failed'), {
        retryable: true,
      });
    });
    await expect(
      resolveOutboundCredentials(
        {
          ...f.env,
          SANDBOX_CONTROL: {
            getByName: () => ({
              resolveNetworkSecrets: retryableFailure,
              resolveCredential,
            }),
          },
        } as unknown as Cloudflare.Env,
        request
      )
    ).resolves.toEqual([{ ok: false, retryable: true }]);
    expect(resolveCredential).not.toHaveBeenCalled();
  });

  it('fails closed when a batch receiver has no credential fallback', async () => {
    const f = fixture();
    const credential = createControlPlaneCredential(SANDBOX_ID, 'secret');
    const env = {
      ...f.env,
      SANDBOX_CONTROL: { getByName: () => ({}) },
    } as unknown as Cloudflare.Env;

    await expect(
      resolveOutboundCredentials(env, {
        credentials: [credential],
        outboundContainerId: `container:${SANDBOX_ID}`,
        url: 'https://api.example.com/resource',
        method: 'GET',
        credentialTarget: 'sandbox',
      })
    ).resolves.toEqual([{ ok: false, retryable: false }]);
  });

  it('isolates per-alias fallback failures and preserves retryable flags', async () => {
    const f = fixture();
    const first = createControlPlaneCredential(SANDBOX_ID, 'secret');
    const second = createControlPlaneCredential(SANDBOX_ID, 'secret');
    const third = createControlPlaneCredential(SANDBOX_ID, 'secret');
    const resolveNetworkSecrets = vi.fn(async () => {
      throw new TypeError('The RPC receiver does not implement the method "resolveNetworkSecrets"');
    });
    const resolveCredential = vi.fn(async ({ credential }: { credential: string }) => {
      if (credential === first) {
        throw Object.assign(new Error('temporary failure'), { retryable: true });
      }
      if (credential === second) throw new Error('denied');
      return { credential };
    });
    const env = {
      ...f.env,
      SANDBOX_CONTROL: {
        getByName: () => ({ resolveNetworkSecrets, resolveCredential }),
      },
    } as unknown as Cloudflare.Env;

    const outcomes = await resolveOutboundCredentials(env, {
      credentials: [first, second, third],
      outboundContainerId: `container:${SANDBOX_ID}`,
      url: 'https://api.example.com/resource',
      method: 'GET',
      credentialTarget: 'sandbox',
    });

    expect(outcomes).toEqual([
      { ok: false, retryable: true },
      { ok: false, retryable: false },
      { ok: true, result: { credential: third } },
    ]);
    expect(resolveCredential).toHaveBeenCalledTimes(3);
  });

  it('isolates non-secret alias resolution failures', async () => {
    const f = fixture();
    const github = createControlPlaneCredential(SANDBOX_ID, 'github');
    const resolveCredential = vi.fn(async () => {
      throw Object.assign(new Error('temporary failure'), { retryable: true });
    });
    const env = {
      ...f.env,
      SANDBOX_CONTROL: { getByName: () => ({ resolveCredential }) },
    } as unknown as Cloudflare.Env;

    await expect(
      resolveOutboundCredentials(env, {
        credentials: [github],
        outboundContainerId: `container:${SANDBOX_ID}`,
        url: 'https://api.example.com/resource',
        method: 'GET',
        credentialTarget: 'sandbox',
      })
    ).resolves.toEqual([{ ok: false, retryable: true }]);
    expect(resolveCredential).toHaveBeenCalledOnce();
  });

  it('normalizes malformed batch responses to non-retryable failures', async () => {
    const f = fixture();
    const credentials = Array.from({ length: 7 }, () =>
      createControlPlaneCredential(SANDBOX_ID, 'secret')
    );
    const resolveNetworkSecrets = vi.fn(async () => [
      null,
      { ok: 'yes', retryable: true },
      { ok: true },
      { ok: false, retryable: 'yes' },
      { ok: false, retryable: true },
      { ok: true, result: null },
      { ok: true, result: { value: 1 } },
    ]);
    const env = {
      ...f.env,
      SANDBOX_CONTROL: { getByName: () => ({ resolveNetworkSecrets }) },
    } as unknown as Cloudflare.Env;

    const outcomes = await resolveOutboundCredentials(env, {
      credentials,
      outboundContainerId: `container:${SANDBOX_ID}`,
      url: 'https://api.example.com/resource',
      method: 'GET',
      credentialTarget: 'sandbox',
    });

    expect(outcomes).toEqual([
      { ok: false, retryable: false },
      { ok: false, retryable: false },
      { ok: false, retryable: false },
      { ok: false, retryable: false },
      { ok: false, retryable: true },
      { ok: true, result: null },
      { ok: true, result: { value: 1 } },
    ]);
  });

  it('fails closed when a DO returns a non-array batch response', async () => {
    const f = fixture();
    const credential = createControlPlaneCredential(SANDBOX_ID, 'secret');
    const resolveNetworkSecrets = vi.fn(async () => ({ length: 1 }));
    const env = {
      ...f.env,
      SANDBOX_CONTROL: { getByName: () => ({ resolveNetworkSecrets }) },
    } as unknown as Cloudflare.Env;

    await expect(
      resolveOutboundCredentials(env, {
        credentials: [credential],
        outboundContainerId: `container:${SANDBOX_ID}`,
        url: 'https://api.example.com/resource',
        method: 'GET',
        credentialTarget: 'sandbox',
      })
    ).resolves.toEqual([{ ok: false, retryable: false }]);
  });

  it('routes non-secret aliases through single-alias resolution while batching secrets', async () => {
    const f = fixture();
    const secret = createControlPlaneCredential(SANDBOX_ID, 'secret');
    const github = createControlPlaneCredential(SANDBOX_ID, 'github');
    const resolveNetworkSecrets = vi.fn(
      async ({ credentials }: { credentials: readonly string[] }) =>
        credentials.map(() => ({ ok: true as const, result: { batch: true } }))
    );
    const resolveCredential = vi.fn(async ({ credential }: { credential: string }) => ({
      single: credential,
    }));
    const env = {
      ...f.env,
      SANDBOX_CONTROL: { getByName: () => ({ resolveNetworkSecrets, resolveCredential }) },
    } as unknown as Cloudflare.Env;
    const request = {
      outboundContainerId: `container:${SANDBOX_ID}`,
      url: 'https://api.example.com/resource',
      method: 'GET',
      credentialTarget: 'sandbox' as const,
    };

    const outcomes = await resolveOutboundCredentials(env, {
      credentials: [secret, github],
      ...request,
    });

    expect(outcomes).toEqual([
      { ok: true, result: { batch: true } },
      { ok: true, result: { single: github } },
    ]);
    expect(resolveNetworkSecrets).toHaveBeenCalledExactlyOnceWith({
      credentials: [secret],
      outboundContainerId: request.outboundContainerId,
      url: request.url,
      method: request.method,
    });
    expect(resolveCredential).toHaveBeenCalledExactlyOnceWith({
      credential: github,
      outboundContainerId: request.outboundContainerId,
      url: request.url,
      method: request.method,
    });
    expect(f.containers.outboundCredentialTarget).not.toHaveBeenCalled();
  });

  it('isolates builder container-match failures', async () => {
    const f = fixture();
    const builderCredential = createControlPlaneCredential(
      builderCredentialScope(ENVIRONMENT_ID),
      'secret'
    );
    const physicalBuilderId = await builderSandboxId(ENVIRONMENT_ID);
    f.containers.idFromName.mockImplementationOnce(() => {
      throw Object.assign(new Error('match unavailable'), { retryable: true });
    });

    await expect(
      resolveOutboundCredentials(f.env, {
        credentials: [builderCredential],
        outboundContainerId: `container:${physicalBuilderId}`,
        url: 'https://api.example.com/resource',
        method: 'GET',
        credentialTarget: 'environment-build',
      })
    ).resolves.toEqual([{ ok: false, retryable: true }]);
    expect(f.buildGetByName).not.toHaveBeenCalled();
  });
});

describe('readRecordedContainerTarget', () => {
  it('returns null when the namespace is missing or lacks record lookup methods', async () => {
    const idFromName = vi.fn();
    await expect(readRecordedContainerTarget(undefined, 'container')).resolves.toBeNull();
    await expect(
      readRecordedContainerTarget(
        { idFromName } as unknown as Cloudflare.Env['SANDBOX_CONTAINERS'],
        'container'
      )
    ).resolves.toBeNull();
    await expect(
      readRecordedContainerTarget(
        {
          idFromName,
          idFromString: vi.fn(),
          get: undefined,
        } as unknown as Cloudflare.Env['SANDBOX_CONTAINERS'],
        'container'
      )
    ).resolves.toBeNull();
    expect(idFromName).not.toHaveBeenCalled();
  });

  it('returns null when container id resolution or lookup throws', async () => {
    const idFromName = vi.fn();
    const get = vi.fn();
    await expect(
      readRecordedContainerTarget(
        {
          idFromName,
          idFromString: () => {
            throw Object.assign(new Error('lookup failed'), { retryable: true });
          },
          get,
        } as unknown as Cloudflare.Env['SANDBOX_CONTAINERS'],
        'container'
      )
    ).resolves.toBeNull();
    await expect(
      readRecordedContainerTarget(
        {
          idFromName,
          idFromString: (id: string) => id,
          get: () => {
            throw new Error('stub unavailable');
          },
        } as unknown as Cloudflare.Env['SANDBOX_CONTAINERS'],
        'container'
      )
    ).resolves.toBeNull();
  });

  it('returns only recognized targets and fails closed when the stub lacks the lookup', async () => {
    const containersWith = (stub: object) =>
      ({
        idFromString: (id: string) => id,
        get: () => stub,
      }) as unknown as Cloudflare.Env['SANDBOX_CONTAINERS'];

    await expect(readRecordedContainerTarget(containersWith({}), 'container')).resolves.toBeNull();
    await expect(
      readRecordedContainerTarget(
        containersWith({ outboundCredentialTarget: async () => 'sandbox' }),
        'container'
      )
    ).resolves.toBe('sandbox');
    await expect(
      readRecordedContainerTarget(
        containersWith({ outboundCredentialTarget: async () => 'environment-build' }),
        'container'
      )
    ).resolves.toBe('environment-build');
    await expect(
      readRecordedContainerTarget(
        containersWith({ outboundCredentialTarget: async () => 'unexpected' }),
        'container'
      )
    ).resolves.toBeNull();
  });

  it('treats a missing RPC method as no target and propagates other lookup failures', async () => {
    const containersWith = (outboundCredentialTarget: () => Promise<unknown>) =>
      ({
        idFromString: (id: string) => id,
        get: () => ({ outboundCredentialTarget }),
      }) as unknown as Cloudflare.Env['SANDBOX_CONTAINERS'];

    await expect(
      readRecordedContainerTarget(
        containersWith(async () => {
          throw new TypeError(
            'The RPC receiver does not implement the method "outboundCredentialTarget"'
          );
        }),
        'container'
      )
    ).resolves.toBeNull();
    await expect(
      readRecordedContainerTarget(
        containersWith(async () => {
          throw Object.assign(new Error('record unavailable'), { retryable: true });
        }),
        'container'
      )
    ).rejects.toMatchObject({ message: 'record unavailable', retryable: true });
  });
});

describe('outbound credential RPC deadlines and abort propagation', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  function never<T>(): Promise<T> {
    return new Promise<T>(() => {});
  }

  it('bounds a never-resolving container target lookup with the retryable deadline', async () => {
    const f = fixture();
    f.containers.outboundCredentialTarget.mockReturnValueOnce(never());
    const credential = createControlPlaneCredential(SANDBOX_ID, 'secret');

    const pending = resolveOutboundCredential(
      f.env,
      requestFor(credential, `container:${SANDBOX_ID}`)
    );
    const rejection = expect(pending).rejects.toMatchObject({
      message: 'Control-plane authorization unavailable',
      retryable: true,
    });
    await vi.advanceTimersByTimeAsync(OUTBOUND_CREDENTIAL_RPC_TIMEOUT_MS);
    await rejection;
    expect(f.containers.get).toHaveBeenCalledExactlyOnceWith(expect.anything(), {
      retry: { timeoutMs: OUTBOUND_CREDENTIAL_RPC_TIMEOUT_MS },
    });
    expect(f.sandboxGetByName).not.toHaveBeenCalled();
  });

  it('bounds a never-resolving single resolveCredential RPC for sandbox and builder targets', async () => {
    const f = fixture();
    f.resolveCredential.mockReturnValueOnce(never());
    const credential = createControlPlaneCredential(SANDBOX_ID, 'secret');

    const sandboxPending = resolveOutboundCredential(f.env, {
      ...requestFor(credential, `container:${SANDBOX_ID}`),
      credentialTarget: 'sandbox',
    });
    const sandboxRejection = expect(sandboxPending).rejects.toMatchObject({
      message: 'Control-plane authorization unavailable',
      retryable: true,
    });
    await vi.advanceTimersByTimeAsync(OUTBOUND_CREDENTIAL_RPC_TIMEOUT_MS);
    await sandboxRejection;
    expect(f.sandboxGetByName).toHaveBeenCalledExactlyOnceWith(SANDBOX_ID);

    vi.spyOn(crypto.subtle, 'digest').mockResolvedValue(
      new Uint8Array(32).fill(7).buffer as ArrayBuffer
    );
    const physicalBuilderId = await builderSandboxId(ENVIRONMENT_ID);
    const builderCredential = createControlPlaneCredential(
      builderCredentialScope(ENVIRONMENT_ID),
      'github'
    );
    f.buildResolveCredential.mockReturnValueOnce(never());
    const builderPending = resolveOutboundCredential(f.env, {
      ...requestFor(builderCredential, `container:${physicalBuilderId}`),
      credentialTarget: 'environment-build',
    });
    const builderRejection = expect(builderPending).rejects.toMatchObject({
      message: 'Control-plane authorization unavailable',
      retryable: true,
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(f.buildGetByName).toHaveBeenCalledExactlyOnceWith(ENVIRONMENT_ID);
    await vi.advanceTimersByTimeAsync(OUTBOUND_CREDENTIAL_RPC_TIMEOUT_MS);
    await builderRejection;
  });

  it('bounds a never-resolving batch RPC without falling back to per-alias resolveCredential', async () => {
    const f = fixture();
    const credential = createControlPlaneCredential(SANDBOX_ID, 'secret');
    const resolveNetworkSecrets = vi.fn(() => never());
    const resolveCredential = vi.fn(async () => ({ credential: 'fallback' }));

    const pending = resolveOutboundCredentials(
      {
        ...f.env,
        SANDBOX_CONTROL: { getByName: () => ({ resolveNetworkSecrets, resolveCredential }) },
      } as unknown as Cloudflare.Env,
      {
        credentials: [credential],
        outboundContainerId: `container:${SANDBOX_ID}`,
        url: 'https://api.example.com/resource',
        method: 'GET',
        credentialTarget: 'sandbox',
      }
    );
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(OUTBOUND_CREDENTIAL_RPC_TIMEOUT_MS);

    await expect(pending).resolves.toEqual([{ ok: false, retryable: true }]);
    expect(resolveNetworkSecrets).toHaveBeenCalledOnce();
    expect(resolveCredential).not.toHaveBeenCalled();
  });

  it('bounds a never-resolving per-alias fallback resolveCredential RPC', async () => {
    const f = fixture();
    const credential = createControlPlaneCredential(SANDBOX_ID, 'secret');
    const resolveNetworkSecrets = vi.fn(async () => {
      throw new TypeError('The RPC receiver does not implement the method "resolveNetworkSecrets"');
    });
    const resolveCredential = vi.fn(() => never());

    const pending = resolveOutboundCredentials(
      {
        ...f.env,
        SANDBOX_CONTROL: { getByName: () => ({ resolveNetworkSecrets, resolveCredential }) },
      } as unknown as Cloudflare.Env,
      {
        credentials: [credential],
        outboundContainerId: `container:${SANDBOX_ID}`,
        url: 'https://api.example.com/resource',
        method: 'GET',
        credentialTarget: 'sandbox',
      }
    );
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(OUTBOUND_CREDENTIAL_RPC_TIMEOUT_MS);

    await expect(pending).resolves.toEqual([{ ok: false, retryable: true }]);
    expect(resolveCredential).toHaveBeenCalledOnce();
  });

  it('runs hanging non-secret aliases concurrently with healthy secret groups', async () => {
    const f = fixture();
    const secret = createControlPlaneCredential(SANDBOX_ID, 'secret');
    const github = createControlPlaneCredential(SANDBOX_ID, 'github');
    const resolveNetworkSecrets = vi.fn(async () => [
      { ok: true as const, result: { batch: true } },
    ]);
    const resolveCredential = vi.fn(() => never());

    const pending = resolveOutboundCredentials(
      {
        ...f.env,
        SANDBOX_CONTROL: { getByName: () => ({ resolveNetworkSecrets, resolveCredential }) },
      } as unknown as Cloudflare.Env,
      {
        credentials: [secret, github],
        outboundContainerId: `container:${SANDBOX_ID}`,
        url: 'https://api.example.com/resource',
        method: 'GET',
        credentialTarget: 'sandbox',
      }
    );
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(OUTBOUND_CREDENTIAL_RPC_TIMEOUT_MS);

    await expect(pending).resolves.toEqual([
      { ok: true, result: { batch: true } },
      { ok: false, retryable: true },
    ]);
    expect(resolveNetworkSecrets).toHaveBeenCalledOnce();
    expect(resolveCredential).toHaveBeenCalledOnce();
  });

  it('isolates a hanging target DO group from a healthy sibling group', async () => {
    const f = fixture(id =>
      id === SANDBOX_ID || id === SENDER_ID ? 'container:shared' : `container:${id}`
    );
    const hanging = createControlPlaneCredential(SANDBOX_ID, 'secret');
    const healthy = createControlPlaneCredential(SENDER_ID, 'secret');
    const hangingBatch = vi.fn(() => never());
    const hangingFallback = vi.fn(async () => ({ credential: 'fallback' }));
    const healthyBatch = vi.fn(async () => [{ ok: true as const, result: { healthy: true } }]);

    const pending = resolveOutboundCredentials(
      {
        ...f.env,
        SANDBOX_CONTROL: {
          getByName: (name: string) =>
            name === SANDBOX_ID
              ? { resolveNetworkSecrets: hangingBatch, resolveCredential: hangingFallback }
              : { resolveNetworkSecrets: healthyBatch },
        },
      } as unknown as Cloudflare.Env,
      {
        credentials: [hanging, healthy],
        outboundContainerId: 'container:shared',
        url: 'https://api.example.com/resource',
        method: 'GET',
        credentialTarget: 'sandbox',
      }
    );
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(OUTBOUND_CREDENTIAL_RPC_TIMEOUT_MS);

    await expect(pending).resolves.toEqual([
      { ok: false, retryable: true },
      { ok: true, result: { healthy: true } },
    ]);
    expect(healthyBatch).toHaveBeenCalledOnce();
    expect(hangingFallback).not.toHaveBeenCalled();
  });

  it('shares one deadline across the container target lookup and resolution RPC', async () => {
    const f = fixture();
    f.containers.outboundCredentialTarget.mockReturnValueOnce(
      new Promise<OutboundCredentialTarget | null>(resolve => {
        setTimeout(() => resolve('sandbox'), 4_000);
      })
    );
    const credential = createControlPlaneCredential(SANDBOX_ID, 'secret');
    const resolveNetworkSecrets = vi.fn(() => never());

    const pending = resolveOutboundCredentials(
      {
        ...f.env,
        SANDBOX_CONTROL: { getByName: () => ({ resolveNetworkSecrets }) },
      } as unknown as Cloudflare.Env,
      {
        credentials: [credential],
        outboundContainerId: `container:${SANDBOX_ID}`,
        url: 'https://api.example.com/resource',
        method: 'GET',
      }
    );
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(4_000);
    expect(resolveNetworkSecrets).toHaveBeenCalledOnce();

    await vi.advanceTimersByTimeAsync(OUTBOUND_CREDENTIAL_RPC_TIMEOUT_MS - 4_000);
    await expect(pending).resolves.toEqual([{ ok: false, retryable: true }]);
  });

  it('does not preempt a valid workspace refresh that finishes inside its 30s owner budget', async () => {
    const f = fixture();
    f.containers.outboundCredentialTarget.mockReturnValueOnce(
      new Promise<OutboundCredentialTarget | null>(resolve => {
        setTimeout(() => resolve('sandbox'), 3_000);
      })
    );
    f.resolveCredential.mockImplementationOnce(
      () =>
        new Promise(resolve => {
          setTimeout(() => resolve({ credential: 'workspace-refreshed' }), 29_000);
        })
    );
    const credential = createControlPlaneCredential(SANDBOX_ID, 'secret');

    const pending = resolveOutboundCredential(
      f.env,
      requestFor(credential, `container:${SANDBOX_ID}`)
    );
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(3_000);
    expect(f.resolveCredential).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(29_000);

    await expect(pending).resolves.toEqual({ credential: 'workspace-refreshed' });
  });

  it('does not preempt a valid builder admission that finishes inside its 15s owner budget', async () => {
    const f = fixture();
    vi.spyOn(crypto.subtle, 'digest').mockResolvedValue(
      new Uint8Array(32).fill(7).buffer as ArrayBuffer
    );
    const physicalBuilderId = await builderSandboxId(ENVIRONMENT_ID);
    const credential = createControlPlaneCredential(
      builderCredentialScope(ENVIRONMENT_ID),
      'github'
    );
    f.buildResolveCredential.mockImplementationOnce(
      () =>
        new Promise(resolve => {
          setTimeout(() => resolve({ credential: 'builder-refreshed' }), 15_000);
        })
    );

    const pending = resolveOutboundCredential(f.env, {
      ...requestFor(credential, `container:${physicalBuilderId}`),
      credentialTarget: 'environment-build',
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(f.buildResolveCredential).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(15_000);

    await expect(pending).resolves.toEqual({ credential: 'builder-refreshed' });
  });

  it('stops waiting immediately on caller abort and preserves non-retryable aborts', async () => {
    const f = fixture();
    const credential = createControlPlaneCredential(SANDBOX_ID, 'secret');
    const resolveNetworkSecrets = vi.fn(() => never());
    const controller = new AbortController();

    const pending = resolveOutboundCredentials(
      {
        ...f.env,
        SANDBOX_CONTROL: { getByName: () => ({ resolveNetworkSecrets }) },
      } as unknown as Cloudflare.Env,
      {
        credentials: [credential],
        outboundContainerId: `container:${SANDBOX_ID}`,
        url: 'https://api.example.com/resource',
        method: 'GET',
        credentialTarget: 'sandbox',
      },
      { deadlineAt: Date.now() + OUTBOUND_CREDENTIAL_RPC_TIMEOUT_MS, signal: controller.signal }
    );
    await vi.advanceTimersByTimeAsync(0);
    expect(resolveNetworkSecrets).toHaveBeenCalledOnce();
    controller.abort(new DOMException('cancelled', 'AbortError'));

    await expect(pending).resolves.toEqual([{ ok: false, retryable: false }]);
  });

  it('classifies a retryable caller abort reason as retryable', async () => {
    const f = fixture();
    f.containers.outboundCredentialTarget.mockReturnValueOnce(never());
    const credential = createControlPlaneCredential(SANDBOX_ID, 'secret');
    const controller = new AbortController();

    const pending = resolveOutboundCredential(
      f.env,
      requestFor(credential, `container:${SANDBOX_ID}`),
      { signal: controller.signal }
    );
    const rejection = expect(pending).rejects.toMatchObject({
      message: 'Control-plane authorization unavailable',
      retryable: true,
    });
    await vi.advanceTimersByTimeAsync(0);
    controller.abort(new DOMException('upstream timeout', 'TimeoutError'));
    await rejection;
  });

  it('short-circuits a pre-aborted signal without issuing any RPC', async () => {
    const f = fixture();
    const credential = createControlPlaneCredential(SANDBOX_ID, 'secret');
    const resolveNetworkSecrets = vi.fn(async () => []);
    const controller = new AbortController();
    controller.abort(new DOMException('cancelled', 'AbortError'));

    await expect(
      resolveOutboundCredentials(
        {
          ...f.env,
          SANDBOX_CONTROL: { getByName: () => ({ resolveNetworkSecrets }) },
        } as unknown as Cloudflare.Env,
        {
          credentials: [credential],
          outboundContainerId: `container:${SANDBOX_ID}`,
          url: 'https://api.example.com/resource',
          method: 'GET',
          credentialTarget: 'sandbox',
        },
        { signal: controller.signal }
      )
    ).resolves.toEqual([{ ok: false, retryable: false }]);
    expect(resolveNetworkSecrets).not.toHaveBeenCalled();
  });

  it('throws RangeError for non-finite deadlines instead of swallowing them', async () => {
    const f = fixture();
    const credential = createControlPlaneCredential(SANDBOX_ID, 'secret');
    const request = requestFor(credential, `container:${SANDBOX_ID}`);

    await expect(
      resolveOutboundCredential(f.env, request, { deadlineAt: Number.NaN })
    ).rejects.toBeInstanceOf(RangeError);
    await expect(
      resolveOutboundCredential(f.env, request, { deadlineAt: Number.POSITIVE_INFINITY })
    ).rejects.toBeInstanceOf(RangeError);
    await expect(
      resolveOutboundCredentials(
        f.env,
        { ...request, credentials: [credential] },
        { deadlineAt: Number.NaN }
      )
    ).rejects.toBeInstanceOf(RangeError);
    f.containers.get.mockImplementationOnce(() => {
      throw new Error('stub unavailable');
    });
    await expect(
      readRecordedContainerTarget(f.env.SANDBOX_CONTAINERS, `container:${SANDBOX_ID}`, {
        deadlineAt: Number.NaN,
      })
    ).rejects.toBeInstanceOf(RangeError);
  });
});
