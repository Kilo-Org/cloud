import { describe, expect, it } from 'vitest';
import { pinFromInput } from './provider-pin.js';
import type { Env } from '../../types.js';

const env = { WORKER_URL: 'https://agent.example.com' } as Env;
const sandboxId = `sbx-${'a'.repeat(48)}`;

describe('pinFromInput code-review-replay egress', () => {
  it('compiles and stores a replay allowlist without standard forge hosts', () => {
    const pin = pinFromInput(
      { sandboxId, env },
      {
        provider: 'cloudflare-containers',
        sandboxKind: 'code-review',
        egressMode: 'allowlist',
        egressAllowlist: ['snapshot-capability.example.com'],
        egressAudit: true,
        includeStandardGitDomains: false,
      },
      'https://sealed-snapshots.example.com/s/capability/repo.git'
    );

    expect(pin.includeStandardGitDomains).toBe(false);
    expect(pin.egressAudit).toBe(true);
    expect(pin.egressAllowlist).toEqual([
      'agent.example.com',
      'sealed-snapshots.example.com',
      'session-sync.kiloapps.io',
      'snapshot-capability.example.com',
    ]);
    expect(pin.egressAllowlist).not.toContain('github.com');
    expect(pin.egressAllowlist).not.toContain('gitlab.com');
    expect(pin.egressAllowlist).not.toContain('bitbucket.org');
  });

  it('keeps the code-review kind egress policy gated to replay without standard git domains', () => {
    expect(() =>
      pinFromInput(
        { sandboxId, env },
        {
          provider: 'cloudflare-containers',
          sandboxKind: 'code-review',
          egressMode: 'allowlist',
          egressAllowlist: [],
        }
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
        }
      )
    ).toThrow('Sandbox configuration is invalid or unsupported');
  });
});
