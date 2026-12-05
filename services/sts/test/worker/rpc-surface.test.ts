import { DurableObject, WorkerEntrypoint } from 'cloudflare:workers';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SecretsBroker } from '../../src/broker';
import { BundleDO } from '../../src/dos/BundleDO';
import { DbMigrationLeaseDO } from '../../src/dos/DbMigrationLeaseDO';
import { DenialDO } from '../../src/dos/DenialDO';
import { DeployTokenDO } from '../../src/dos/DeployTokenDO';
import { GithubAppTokenDO } from '../../src/dos/GithubAppTokenDO';
import { LeaseDO } from '../../src/dos/LeaseDO';
import { RefresherDO } from '../../src/dos/RefresherDO';
import { SignerDO } from '../../src/dos/SignerDO';
import { TokenKeySetDO } from '../../src/dos/TokenKeySetDO';
import { TokenSignerDO } from '../../src/dos/TokenSignerDO';
import {
  getBundleId,
  getBundleStub,
  getDbMigrationLeaseStub,
  getDenialStub,
  getDeployTokenStub,
  getGithubAppTokenStub,
  getLeaseStub,
  getRefresherStub,
  getSignerStub,
  getTokenKeySetId,
  getTokenKeySetStub,
  getTokenSignerId,
  getTokenSignerStub,
} from '../../src/dos/stubs';
import { stubOfflineNetwork } from './manager';
import { config, env } from './test-env';

type RpcTarget = Record<string, (...args: unknown[]) => Promise<unknown>>;

type Surface = {
  /** The class's own prototype; every prototype up to the runtime base class counts. */
  prototype: object;
  /** Every method a caller holding a stub or binding may call. */
  rpc: string[];
  stub: (() => unknown) | null;
  /** Internal methods, with arguments, that a stub must refuse; most once handed out a key. */
  internal: Array<[method: string, args: unknown[]]>;
};

const surfaces: Record<string, Surface> = {
  BundleDO: {
    prototype: BundleDO.prototype,
    rpc: ['alarm', 'getBundle', 'putBundle', 'putBundleV2'],
    stub: () => getBundleStub(env, config, 'o11y'),
    internal: [['bundleKeys', []]],
  },
  RefresherDO: {
    prototype: RefresherDO.prototype,
    rpc: [
      'alarm',
      'buildBundle',
      'buildBundleV2',
      'ensureStarted',
      'refreshAll',
      'requestWebhookRefresh',
      'webhookSecret',
    ],
    stub: () => getRefresherStub(env, config),
    internal: [
      ['snapshotKey', []],
      ['readManager', []],
      ['storedView', []],
    ],
  },
  SignerDO: {
    prototype: SignerDO.prototype,
    rpc: ['getJwks', 'signManagerAssertion', 'signManagerToken'],
    stub: () => getSignerStub(env, config),
    internal: [
      ['requireSigning', []],
      ['loadOrCreateKey', []],
    ],
  },
  DenialDO: {
    prototype: DenialDO.prototype,
    rpc: ['alarm', 'record'],
    stub: () => getDenialStub(env, config),
    internal: [['increment', ['2026-11-26T00:00', 'forged', 1_000_000]]],
  },
  LeaseDO: {
    prototype: LeaseDO.prototype,
    rpc: ['alarm', 'create', 'ensureSweeping', 'revoke'],
    stub: () => getLeaseStub(env, config),
    internal: [['revokeOnce', ['another-workloads-lease']]],
  },
  DeployTokenDO: {
    prototype: DeployTokenDO.prototype,
    rpc: ['alarm', 'mint', 'revoke'],
    stub: () => getDeployTokenStub(env, config),
    internal: [['mintingCredential', []]],
  },
  GithubAppTokenDO: {
    prototype: GithubAppTokenDO.prototype,
    rpc: ['alarm', 'mint'],
    stub: () => getGithubAppTokenStub(env, config),
    internal: [['privateKeyForMint', []]],
  },
  DbMigrationLeaseDO: {
    prototype: DbMigrationLeaseDO.prototype,
    rpc: ['alarm', 'issue', 'revoke'],
    stub: () => getDbMigrationLeaseStub(env, config),
    internal: [['resolveConnection', ['app']]],
  },
  TokenSignerDO: {
    prototype: TokenSignerDO.prototype,
    rpc: ['alarm', 'getJwks', 'mint'],
    stub: () => getTokenSignerStub(env, config, 0),
    internal: [['currentKey', []]],
  },
  TokenKeySetDO: {
    prototype: TokenKeySetDO.prototype,
    rpc: ['alarm', 'invalidate', 'read', 'signSnapshot'],
    stub: () => getTokenKeySetStub(env, config),
    internal: [
      ['build', ['']],
      ['loadSnapshotKey', ['snapshot-v1']],
      ['rebuildOnce', ['']],
    ],
  },
  // No binding to it in this pool; test/runtime calls its former `mintAuthority` over one.
  SecretsBroker: {
    prototype: SecretsBroker.prototype,
    rpc: ['attestGithubRun', 'getBundle', 'lease', 'mintTokens', 'revokeLease'],
    stub: null,
    internal: [],
  },
};

/** What came back, as a shape only: a test must not print key material. */
function shapeOf(value: unknown): string {
  if (typeof value === 'string') return `string(${value.length})`;
  if (value !== null && typeof value === 'object') {
    return `object{${Object.keys(value).sort().join(',')}}`;
  }
  return typeof value;
}

/**
 * Every property name on the chain from `prototype` up to, not including, the runtime base class
 * (`WorkerEntrypoint` for an entrypoint, else `DurableObject`): a stub can call a method of any
 * class in between, so a base class of ours must not add a public method unnoticed.
 */
function callableNames(prototype: object): string[] {
  const names = new Set<string>();
  let current: object | null = prototype;
  while (current !== DurableObject.prototype && current !== WorkerEntrypoint.prototype) {
    if (current === null) throw new Error('the class extends neither runtime base class');
    for (const name of Object.getOwnPropertyNames(current)) names.add(name);
    current = Object.getPrototypeOf(current) as object | null;
  }
  return [...names].sort();
}

describe('named Durable Object routing', () => {
  it('preserves every existing ID and the three local identity checks', () => {
    const name = config.environment;
    const bundle = env.STS_BUNDLE_DO.idFromName(`${name}:o11y`);
    const tokenSigner = env.STS_TOKEN_SIGNER_DO.idFromName(`${name}:2`);
    const tokenKeySet = env.STS_TOKEN_KEY_SET_DO.idFromName(name);
    expect(getBundleStub(env, config, 'o11y').id.equals(bundle)).toBe(true);
    expect(getBundleId(env, config, 'o11y').equals(bundle)).toBe(true);
    expect(getRefresherStub(env, config).id.equals(env.STS_REFRESHER_DO.idFromName(name))).toBe(
      true
    );
    expect(getSignerStub(env, config).id.equals(env.STS_SIGNER_DO.idFromName(name))).toBe(true);
    expect(getDenialStub(env, config).id.equals(env.STS_DENIAL_DO.idFromName(name))).toBe(true);
    expect(getLeaseStub(env, config).id.equals(env.STS_LEASE_DO.idFromName(name))).toBe(true);
    expect(
      getDeployTokenStub(env, config).id.equals(env.STS_DEPLOY_TOKEN_DO.idFromName(name))
    ).toBe(true);
    expect(getTokenSignerStub(env, config, 2).id.equals(tokenSigner)).toBe(true);
    expect(getTokenSignerId(env, config, 2).equals(tokenSigner)).toBe(true);
    expect(getTokenKeySetStub(env, config).id.equals(tokenKeySet)).toBe(true);
    expect(getTokenKeySetId(env, config).equals(tokenKeySet)).toBe(true);
  });

  it('scopes the namespace before creating a signer stub or computing its ID', () => {
    const namespace = env.STS_TOKEN_SIGNER_DO;
    const jurisdiction = vi.fn(() => namespace);
    const binding = new Proxy(namespace, {
      get(_target, property) {
        if (property !== 'jurisdiction') throw new Error(`unscoped call: ${String(property)}`);
        return jurisdiction;
      },
    });
    const scopedEnv = { ...env, STS_TOKEN_SIGNER_DO: binding };
    const scopedConfig = { ...config, jurisdiction: 'eu' as const };
    expect(
      getTokenSignerStub(scopedEnv, scopedConfig, 0).id.equals(
        getTokenSignerId(scopedEnv, scopedConfig, 0)
      )
    ).toBe(true);
    expect(jurisdiction.mock.calls).toEqual([['eu'], ['eu']]);
  });
});

/** Awaited directly: handing the RPC promise to `expect(...).rejects` left an unhandled rejection. */
async function callOverRpc(
  target: RpcTarget,
  method: string,
  args: unknown[]
): Promise<{ refused: string } | { answered: string }> {
  try {
    return { answered: shapeOf(await target[method](...args)) };
  } catch (error) {
    return { refused: error instanceof Error ? error.message : String(error) };
  }
}

beforeEach(() => {
  stubOfflineNetwork();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('RPC surface', () => {
  it.each(Object.entries(surfaces))(
    '%s exposes only its RPC methods; everything else is ECMAScript-private',
    async (_name, surface) => {
      expect(callableNames(surface.prototype)).toEqual(['constructor', ...surface.rpc].sort());
      if (surface.stub === null) return;
      const target = surface.stub() as RpcTarget;
      for (const [method, args] of surface.internal) {
        expect({ method, outcome: await callOverRpc(target, method, args) }).toEqual({
          method,
          outcome: { refused: expect.stringContaining(`does not implement "${method}"`) },
        });
      }
    }
  );
});
