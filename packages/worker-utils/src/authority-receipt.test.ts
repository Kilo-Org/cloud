import { afterEach, describe, expect, it, vi } from 'vitest';
import { GIT_TOKEN_RPC_METHODS } from '@kilocode/sts-contracts';
import {
  GITHUB_INSTALLATION_LOGIN_REPAIR_INCOMPLETE,
  GITHUB_INSTALLATION_TOKEN_REJECTED,
  GITHUB_IP_ALLOW_LIST,
  githubRepositoryAuthorizationFailureReasonSchema,
} from './github-authorization';
import {
  AUTHORITY_RECEIPT_EVENT,
  authorityReceipt,
  logAuthorityReceipt,
  type AuthorityReceiptInput,
} from './authority-receipt';

afterEach(() => {
  vi.restoreAllMocks();
});

describe('authorityReceipt', () => {
  it('keeps the allowlisted fields and drops anything else the caller passes', async () => {
    const record = await authorityReceipt(
      Object.assign(
        {
          operation: 'getTokenForRepositoryId',
          outcome: 'allowed' as const,
          workload: 'git-token-service',
          caller: 'worker-binding',
          installationId: '12345678',
          repositoryId: 4242,
          permissionScope: 'repository',
          sessionId: 'ses-0f1e2d3c4b5a',
          sandboxId: 'sbx-0f1e2d3c4b5a',
          decision: 'grant_returned',
          durationMs: 12,
        },
        // A caller's mistake must not become a published field.
        {
          token: 'ghs_private_token_value',
          repositoryName: 'owner/private-repository',
          clientIp: '203.0.113.77',
        }
      )
    );
    const line = JSON.stringify(record);
    expect(record).toMatchObject({
      event: AUTHORITY_RECEIPT_EVENT,
      operation: 'getTokenForRepositoryId',
      outcome: 'allowed',
      workload: 'git-token-service',
      caller: 'worker-binding',
      repositoryId: 4242,
      permissionScope: 'repository',
      sessionId: 'ses-0f1e2d3c4b5a',
      sandboxId: 'sbx-0f1e2d3c4b5a',
      decision: 'grant_returned',
      durationMs: 12,
    });
    expect(record.installationIdHash).toMatch(/^[0-9a-f]{16}$/);
    expect(record.installationIdHash).not.toContain('12345678');
    expect(line).not.toContain('ghs_private_token_value');
    expect(line).not.toContain('private-repository');
    expect(line).not.toContain('203.0.113.77');
  });

  it('reports a stable hash for the same installation and different hashes across installations', async () => {
    const base = {
      operation: 'getToken',
      outcome: 'allowed' as const,
      workload: 'git-token-service',
      durationMs: 1,
    };
    const first = await authorityReceipt({ ...base, installationId: '123' });
    const again = await authorityReceipt({ ...base, installationId: '123' });
    const other = await authorityReceipt({ ...base, installationId: '124' });
    expect(first.installationIdHash).toBe(again.installationIdHash);
    expect(first.installationIdHash).not.toBe(other.installationIdHash);
  });

  it('drops values outside their shape instead of publishing them', async () => {
    const record = await authorityReceipt({
      operation: 'not a valid operation!',
      outcome: 'denied',
      workload: 'Git Token Service',
      caller: 'Worker Binding',
      permissionScope: 'repo/private',
      reason: 'provider said: bad token',
      repositoryId: 0,
      durationMs: -5,
    });
    expect(record.operation).toBe('unknown');
    expect(record.workload).toBe('unknown');
    expect(record).not.toHaveProperty('caller');
    expect(record).not.toHaveProperty('permissionScope');
    expect(record).not.toHaveProperty('reason');
    expect(record).not.toHaveProperty('repositoryId');
    expect(record.durationMs).toBe(0);
  });

  it('checks runtime primitive types before publishing, and never coerces an array', async () => {
    const record = await authorityReceipt({
      operation: ['getToken'],
      outcome: 'bogus',
      workload: 'git-token-service',
      sessionId: ['session-1'],
      decision: ['fence_returned'],
      durationMs: 1,
    } as unknown as AuthorityReceiptInput);
    expect(record.operation).toBe('unknown');
    expect(record.outcome).toBe('error');
    expect(record).not.toHaveProperty('sessionId');
    expect(record).not.toHaveProperty('decision');
  });

  it('drops a free-form workload, caller, scope or reason a regex would have accepted', async () => {
    const record = await authorityReceipt({
      operation: 'getToken',
      outcome: 'denied',
      workload: 'private-repo',
      caller: 'private-login',
      permissionScope: 'private-repo',
      reason: 'private-repo-owner',
      durationMs: 1,
    });
    expect(record.workload).toBe('unknown');
    expect(record).not.toHaveProperty('caller');
    expect(record).not.toHaveProperty('permissionScope');
    expect(record).not.toHaveProperty('reason');
  });

  it('accepts every canonical GitHub authorization failure reason and special reason', async () => {
    const reasons = [
      ...githubRepositoryAuthorizationFailureReasonSchema.options,
      GITHUB_INSTALLATION_LOGIN_REPAIR_INCOMPLETE,
      GITHUB_INSTALLATION_TOKEN_REJECTED,
      GITHUB_IP_ALLOW_LIST,
    ];
    for (const reason of reasons) {
      const record = await authorityReceipt({
        operation: 'getTokenForRepositoryId',
        outcome: 'denied',
        workload: 'git-token-service',
        reason,
        durationMs: 1,
      });
      expect(record.reason).toBe(reason);
    }
  });

  it('accepts every canonical Git token RPC method and runtime credential proxy operation', async () => {
    const operations = [
      ...Object.keys(GIT_TOKEN_RPC_METHODS),
      'resolveRuntimeCredentialProxyGrant',
      'getRuntimeCredentialProxyFence',
    ];
    for (const operation of operations) {
      const record = await authorityReceipt({
        operation,
        outcome: 'allowed',
        workload: 'git-token-service',
        durationMs: 1,
      });
      expect(record.operation).toBe(operation);
    }
  });

  it('drops an operation or decision outside its allowlist', async () => {
    const record = await authorityReceipt({
      operation: 'made_up_operation',
      outcome: 'denied',
      workload: 'git-token-service',
      decision: 'granted',
      durationMs: 1,
    });
    expect(record.operation).toBe('unknown');
    expect(record).not.toHaveProperty('decision');
  });

  it('clamps an oversized duration', async () => {
    const record = await authorityReceipt({
      operation: 'getToken',
      outcome: 'allowed',
      workload: 'git-token-service',
      durationMs: 1e12,
    });
    expect(record.durationMs).toBe(86_400_000);
  });
});

describe('logAuthorityReceipt', () => {
  it('writes one JSON line to console.log for an allowed decision', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    await logAuthorityReceipt({
      operation: 'getToken',
      outcome: 'allowed',
      workload: 'git-token-service',
      installationId: '123',
      durationMs: 1,
    });
    expect(log).toHaveBeenCalledTimes(1);
    const line = String(log.mock.calls[0]?.[0]);
    expect(line).toContain('"event":"authority_receipt"');
    expect(line).toContain('"outcome":"allowed"');
    expect(line).not.toContain('"123"');
  });

  it('writes an error receipt to console.error', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    await logAuthorityReceipt({
      operation: 'resolveRuntimeCredentialProxyGrant',
      outcome: 'error',
      workload: 'cloud-agent-next',
      reason: 'resolution_error',
      durationMs: 3,
    });
    expect(error).toHaveBeenCalledTimes(1);
    expect(String(error.mock.calls[0]?.[0])).toContain('"outcome":"error"');
  });
});
