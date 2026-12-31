import { describe, expect, it } from 'vitest';
import { pinFromInput } from './provider-pin.js';
import type { Env } from '../../types.js';
import type { NetworkSecretGrant } from '../../network-secrets/grants.js';

const snapshotOrigin = 'https://sealed-snapshots.example.com';
const env = {
  WORKER_URL: 'https://agent.example.com',
  CODE_REVIEW_EVAL_SNAPSHOT_ORIGIN: snapshotOrigin,
} as Env;
const sandboxId = `sbx-${'a'.repeat(48)}`;
const snapshotUrl = 'https://sealed-snapshots.example.com/s/capability/repo.git';

function replayInput(overrides: Record<string, unknown> = {}) {
  return {
    provider: 'cloudflare-containers' as const,
    sandboxKind: 'code-review' as const,
    egressMode: 'allowlist' as const,
    egressAudit: true,
    includeStandardGitDomains: false,
    ...overrides,
  };
}

describe('pinFromInput code-review-replay egress', () => {
  it('derives the replay allowlist server-side without caller, profile or MCP hosts', () => {
    const profileSecrets = [
      { key: 'TOKEN', allowedHosts: ['profile.example.com'], locations: ['header'] },
    ] as unknown as NetworkSecretGrant[];
    const pin = pinFromInput(
      { sandboxId, env },
      replayInput({ egressAllowlist: ['caller.example.com'] }),
      snapshotUrl,
      profileSecrets,
      true
    );

    expect(pin.includeStandardGitDomains).toBe(false);
    expect(pin.egressAudit).toBe(true);
    expect(pin.egressAllowlist).toEqual([
      'agent.example.com',
      'sealed-snapshots.example.com',
      'session-sync.kiloapps.io',
    ]);
    for (const host of [
      'caller.example.com',
      'profile.example.com',
      'mcp.kiloapps.io',
      'github.com',
      'gitlab.com',
      'bitbucket.org',
    ]) {
      expect(pin.egressAllowlist).not.toContain(host);
    }
  });

  it('rejects replay pin creation when allowlist mode or audit is missing', () => {
    expect(() =>
      pinFromInput(
        { sandboxId, env },
        replayInput({ egressMode: undefined, egressAllowlist: undefined }),
        snapshotUrl
      )
    ).toThrow('Sandbox configuration is invalid or unsupported');
    expect(() =>
      pinFromInput({ sandboxId, env }, replayInput({ egressAudit: undefined }), snapshotUrl)
    ).toThrow('Sandbox configuration is invalid or unsupported');
    expect(() =>
      pinFromInput({ sandboxId, env }, replayInput({ egressAudit: false }), snapshotUrl)
    ).toThrow('Sandbox configuration is invalid or unsupported');
  });

  it('rejects a replay repository URL whose host or path is not a sealed snapshot', () => {
    for (const repositoryUrl of [
      'https://github.com/Kilo-Org/kilocode.git',
      'https://github.com/s/capability/repo.git',
      'https://sealed-snapshots.example.com/repo.git',
      'https://sealed-snapshots.example.com/s/capability/repo.git?token=1',
      'https://other-snapshots.example.com/s/capability/repo.git',
      undefined,
    ]) {
      expect(() => pinFromInput({ sandboxId, env }, replayInput(), repositoryUrl)).toThrow(
        'Sandbox configuration is invalid or unsupported'
      );
    }
  });

  it.each([undefined, '', 'http://sealed-snapshots.example.com', snapshotOrigin + '/path'])(
    'rejects replay pin creation when the configured eval snapshot origin is invalid: %s',
    configuredOrigin => {
      expect(() =>
        pinFromInput(
          {
            sandboxId,
            env: {
              WORKER_URL: 'https://agent.example.com',
              ...(configuredOrigin === undefined
                ? {}
                : { CODE_REVIEW_EVAL_SNAPSHOT_ORIGIN: configuredOrigin }),
            } as Env,
          },
          replayInput(),
          snapshotUrl
        )
      ).toThrow('Sandbox configuration is invalid or unsupported');
    }
  );

  it('keeps the code-review kind egress policy gated to replay without standard git domains', () => {
    expect(() =>
      pinFromInput(
        { sandboxId, env },
        {
          provider: 'cloudflare-containers',
          sandboxKind: 'code-review',
          egressMode: 'allowlist',
          egressAllowlist: [],
        },
        snapshotUrl
      )
    ).toThrow('Sandbox configuration is invalid or unsupported');
    expect(() =>
      pinFromInput(
        { sandboxId, env },
        {
          provider: 'cloudflare-containers',
          sandboxKind: 'code-review',
          egressMode: 'allowlist',
          egressAllowlist: [],
          includeStandardGitDomains: true,
        },
        snapshotUrl
      )
    ).toThrow('Sandbox configuration is invalid or unsupported');
    expect(() =>
      pinFromInput({ sandboxId, env }, replayInput({ sandboxKind: 'isolated' }), snapshotUrl)
    ).toThrow('Sandbox configuration is invalid or unsupported');
  });
});
