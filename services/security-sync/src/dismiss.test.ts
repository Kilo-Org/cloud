import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
// Node's URL: `readFileSync` does not accept the Workers runtime's global `URL`.
import { URL } from 'node:url';
import { parse as parseJsonc, type ParseError } from 'jsonc-parser';
import { z } from 'zod';
import { processSecurityFindingDismissal } from './dismiss.js';
import { gitHubEgressFetchForOrganization } from './github-egress.js';
import type { SecurityDismissMessage } from './index.js';

const finding = {
  id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
  source: 'dependabot',
  source_id: '42',
  repo_full_name: 'kilo/repo',
  title: 'lodash vulnerable to prototype pollution',
  severity: 'high',
  status: 'open',
  package_name: 'lodash',
  package_ecosystem: 'npm',
  manifest_path: 'package.json',
  patched_version: '4.17.21',
  ghsa_id: 'GHSA-xxxx-yyyy-zzzz',
  cve_id: 'CVE-2026-1234',
  cwe_ids: ['CWE-1321'],
  cvss_score: '7.5',
  dependabot_html_url: 'https://github.com/kilo/repo/security/dependabot/42',
  first_detected_at: '2026-05-17 08:30:00.000+00',
  fixed_at: null,
  sla_due_at: '2026-05-24 08:30:00.000+00',
  session_id: null,
  owned_by_organization_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  owned_by_user_id: null,
  platform_integration_id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
};

function createDb(
  selectedFinding: Omit<typeof finding, 'platform_integration_id'> & {
    platform_integration_id: string | null;
    provider_repository_id?: string | null;
  } = finding,
  options: {
    failAuditInsert?: boolean;
    actor?: { id: string; email: string; name: string; isAdmin: boolean };
    integrations?: {
      id: string;
      installationId: string;
      githubAppType: 'standard' | 'lite';
      hasRepositoryAccess: boolean;
      hasWritePermission: boolean;
    }[];
  } = {}
) {
  const updates: unknown[] = [];
  const auditRows: unknown[] = [];
  const selectProjections: string[] = [];
  let selectCount = 0;
  const actor = options.actor ?? {
    id: 'user-123',
    email: 'owner@example.com',
    name: 'Owner Example',
    isAdmin: false,
  };
  function createOperations(targetUpdates: unknown[], targetAuditRows: unknown[]) {
    return {
      update: () => ({
        set: (values: unknown) => ({
          where: async () => {
            targetUpdates.push(values);
          },
        }),
      }),
      insert: () => ({
        values: (values: unknown) => ({
          onConflictDoNothing: () => ({
            returning: async () => {
              if (options.failAuditInsert) {
                throw new Error('audit insert failed');
              }
              targetAuditRows.push(values);
              return [{ id: 'audit-row-1' }];
            },
          }),
        }),
      }),
    };
  }
  const db = {
    select: (selection: Record<string, unknown>) => {
      selectProjections.push(sqlToText(selection.hasWritePermission));
      return {
        from: () => ({
          leftJoin: () => ({
            where: () => ({
              orderBy: async () => {
                selectCount++;
                return (
                  options.integrations ?? [
                    {
                      id: finding.platform_integration_id,
                      installationId: 'installation-123',
                      githubAppType: 'standard',
                      hasRepositoryAccess: true,
                      hasWritePermission: true,
                    },
                  ]
                );
              },
            }),
          }),
          where: () => ({
            limit: async () => {
              const currentSelect = selectCount++;
              return [currentSelect === 0 ? selectedFinding : actor];
            },
          }),
        }),
      };
    },
    ...createOperations(updates, auditRows),
    transaction: async <T>(callback: (tx: unknown) => Promise<T>) => {
      const stagedUpdates: unknown[] = [];
      const stagedAuditRows: unknown[] = [];
      const result = await callback(createOperations(stagedUpdates, stagedAuditRows));
      updates.push(...stagedUpdates);
      auditRows.push(...stagedAuditRows);
      return result;
    },
  };

  return { db: db as never, updates, auditRows, selectProjections };
}

/** Flattens a Drizzle SQL object into text, including bound parameter values. */
function sqlToText(node: unknown): string {
  const parts: string[] = [];
  collectSqlParts(node, parts);
  return parts.join('');
}

function collectSqlParts(node: unknown, parts: string[]): void {
  if (node == null) return;
  if (typeof node === 'string' || typeof node === 'number' || typeof node === 'boolean') {
    parts.push(String(node));
    return;
  }
  if (Array.isArray(node)) {
    for (const item of node) collectSqlParts(item, parts);
    return;
  }
  if (typeof node === 'object') {
    const record = node as { queryChunks?: unknown; value?: unknown; name?: unknown };
    if (Array.isArray(record.queryChunks)) {
      collectSqlParts(record.queryChunks, parts);
      return;
    }
    if (Array.isArray(record.value)) {
      collectSqlParts(record.value, parts);
      return;
    }
    if ('value' in record && (record.value == null || typeof record.value !== 'object')) {
      parts.push(String(record.value));
      return;
    }
    if (typeof record.name === 'string') {
      parts.push(record.name);
    }
  }
}

function createMessage(): SecurityDismissMessage {
  return {
    schemaVersion: 1,
    kind: 'dismiss',
    commandId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
    runId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
    messageId: 'dismiss-message-123',
    dispatchedAt: '2026-05-18T08:30:00.000Z',
    owner: { organizationId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' },
    actor: { id: 'user-123' },
    findingId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
    installationId: 'installation-123',
    reason: 'not_used',
    comment: 'No production usage',
  };
}

function githubResponse(
  status: number,
  options: { headers?: Record<string, string>; body?: string } = {}
): Response {
  return new Response(options.body ?? null, { status, headers: options.headers });
}

describe('processSecurityFindingDismissal', () => {
  it.each(['../wrangler.jsonc', '../../git-token-service/wrangler.jsonc'])(
    'preserves custom RPC error names with the compatibility flags in %s',
    path => {
      const errors: ParseError[] = [];
      const config: unknown = parseJsonc(
        readFileSync(new URL(path, import.meta.url), 'utf8'),
        errors,
        { allowTrailingComma: true }
      );
      expect(errors).toEqual([]);
      const flags = z.object({ compatibility_flags: z.array(z.string()) }).parse(config);
      expect(flags.compatibility_flags).toContain('enhanced_error_serialization');
      expect(flags.compatibility_flags).not.toContain('legacy_error_serialization');
    }
  );

  beforeEach(() => {
    vi.restoreAllMocks();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('updates local finding state and audit only after upstream Dependabot dismissal succeeds', async () => {
    const { db, updates, auditRows, selectProjections } = createDb();
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(githubResponse(200)));

    await expect(
      processSecurityFindingDismissal({
        db,
        gitTokenService: { getToken: async () => 'github-token' } as unknown as DismissTokenService,
        message: createMessage(),
      })
    ).resolves.toEqual({
      dismissed: true,
      findingSource: 'dependabot',
      commandStatus: 'succeeded',
      resultCode: 'FINDING_DISMISSED',
    });

    expect(
      selectProjections.some(text => text.includes("->>'vulnerability_alerts' = 'write'"))
    ).toBe(true);
    expect(updates[0]).toMatchObject({
      status: 'ignored',
      ignored_reason: 'not_used',
      ignored_by: 'owner@example.com',
    });
    expect(auditRows[0]).toMatchObject({
      actor_id: 'user-123',
      actor_type: 'customer_user',
      action: 'security.finding.dismissed',
      resource_id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      finding_id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      event_key:
        'security_finding_audit:v1:organization%3Aaaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa:bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb:security.finding.dismissed:dddddddd-dddd-4ddd-8ddd-dddddddddddd',
      schema_version: 1,
      source_context: 'security_sync',
      after_state: { status: 'ignored', reason_code: 'not_used' },
      metadata: {
        source: 'dependabot',
        reason_code: 'not_used',
        source_writeback_outcome: 'dismissed',
      },
      finding_snapshot: {
        status: 'ignored',
        first_detected_at: '2026-05-17T08:30:00.000Z',
      },
    });
  });

  it('dismisses a finding with a repository ID by that ID with a token restricted to it', async () => {
    const { db } = createDb({
      ...finding,
      repo_full_name: 'kilo/old-name',
      provider_repository_id: '4242',
    });
    const fetchSpy = vi.fn().mockResolvedValue(githubResponse(200));
    vi.stubGlobal('fetch', fetchSpy);
    const getToken = vi.fn().mockResolvedValue('installation-token');
    const getRepositoryToken = vi.fn().mockResolvedValue('repository-token');

    await expect(
      processSecurityFindingDismissal({
        db,
        gitTokenService: { getToken, getRepositoryToken } as unknown as DismissTokenService,
        message: createMessage(),
      })
    ).resolves.toMatchObject({ dismissed: true, commandStatus: 'succeeded' });

    expect(getRepositoryToken).toHaveBeenCalledWith(
      'installation-123',
      'standard',
      finding.platform_integration_id,
      4242
    );
    expect(getToken).not.toHaveBeenCalled();
    expect(fetchSpy).toHaveBeenCalledWith(
      'https://api.github.com/repositories/4242/dependabot/alerts/42',
      expect.objectContaining({
        method: 'PATCH',
        headers: expect.objectContaining({ Authorization: 'Bearer repository-token' }),
      })
    );
  });

  it('classifies the actor from authoritative user state at event-write time', async () => {
    const { db, auditRows } = createDb(finding, {
      actor: {
        id: 'user-123',
        email: 'customer-domain@example.com',
        name: 'Kilo Operator',
        isAdmin: true,
      },
    });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(githubResponse(200)));

    await processSecurityFindingDismissal({
      db,
      gitTokenService: { getToken: async () => 'github-token' } as unknown as DismissTokenService,
      message: createMessage(),
    });

    expect(auditRows[0]).toMatchObject({
      actor_id: 'user-123',
      actor_email: 'customer-domain@example.com',
      actor_type: 'kilo_admin',
    });
  });

  it.each([null, 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'])(
    'resolves the current integration instead of the stored link %s or queued installation',
    async storedIntegrationId => {
      const integration = {
        id: 'ffffffff-ffff-4fff-8fff-ffffffffffff',
        installationId: 'replacement-installation',
        githubAppType: 'standard' as const,
        hasRepositoryAccess: true,
        hasWritePermission: true,
      };
      const { db, updates } = createDb(
        { ...finding, platform_integration_id: storedIntegrationId },
        { integrations: [integration] }
      );
      const getToken = vi.fn().mockResolvedValue('github-token');
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue(githubResponse(200)));

      await expect(
        processSecurityFindingDismissal({
          db,
          gitTokenService: { getToken } as unknown as DismissTokenService,
          message: createMessage(),
        })
      ).resolves.toMatchObject({ commandStatus: 'succeeded' });

      expect(getToken).toHaveBeenCalledWith(integration.installationId, 'standard', integration.id);
      expect(updates[0]).toMatchObject({
        platform_integration_id: integration.id,
        status: 'ignored',
      });
    }
  );

  it('fails immediately without local changes when no active integration is available', async () => {
    const { db, updates, auditRows } = createDb(finding, { integrations: [] });
    const getToken = vi.fn();
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);

    await expect(
      processSecurityFindingDismissal({
        db,
        gitTokenService: { getToken } as unknown as DismissTokenService,
        message: createMessage(),
      })
    ).resolves.toMatchObject({ commandStatus: 'failed', resultCode: 'GITHUB_TOKEN_UNAVAILABLE' });

    expect(getToken).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(updates).toHaveLength(0);
    expect(auditRows).toHaveLength(0);
  });

  it('preserves the token-service lifecycle fence after resolving the integration', async () => {
    const { db, updates, auditRows } = createDb();
    const error = new Error('installation disconnected');
    error.name = 'GitHubInstallationAccessDeniedError';
    const getToken = vi.fn().mockRejectedValue(error);
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);

    await expect(
      processSecurityFindingDismissal({
        db,
        gitTokenService: { getToken } as unknown as DismissTokenService,
        message: createMessage(),
      })
    ).resolves.toMatchObject({ commandStatus: 'failed', resultCode: 'GITHUB_TOKEN_UNAVAILABLE' });

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(updates).toHaveLength(0);
    expect(auditRows).toHaveLength(0);
  });

  it('keeps token-service infrastructure failures retryable', async () => {
    const { db, updates, auditRows } = createDb();
    const getToken = vi.fn().mockRejectedValue(new Error('token service unavailable'));
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);

    await expect(
      processSecurityFindingDismissal({
        db,
        gitTokenService: { getToken } as unknown as DismissTokenService,
        message: createMessage(),
      })
    ).rejects.toThrow('token service unavailable');

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(updates).toHaveLength(0);
    expect(auditRows).toHaveLength(0);
  });

  it('preserves local state when upstream Dependabot dismissal fails transiently', async () => {
    const { db, updates, auditRows } = createDb();
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(githubResponse(503)));

    await expect(
      processSecurityFindingDismissal({
        db,
        gitTokenService: { getToken: async () => 'github-token' } as unknown as DismissTokenService,
        message: createMessage(),
      })
    ).rejects.toThrow('GitHub Dependabot dismissal failed with 503');

    expect(updates).toHaveLength(0);
    expect(auditRows).toHaveLength(0);
  });

  it('dismisses locally and records alert_withdrawn when GitHub returns 410 Gone', async () => {
    const { db, updates, auditRows } = createDb();
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        githubResponse(410, {
          body: JSON.stringify({ message: 'Alert number 42 has been withdrawn' }),
        })
      )
    );

    await expect(
      processSecurityFindingDismissal({
        db,
        gitTokenService: { getToken: async () => 'github-token' } as unknown as DismissTokenService,
        message: createMessage(),
      })
    ).resolves.toEqual({
      dismissed: true,
      findingSource: 'dependabot',
      commandStatus: 'succeeded',
      resultCode: 'FINDING_DISMISSED',
    });

    expect(updates[0]).toMatchObject({
      status: 'ignored',
      ignored_reason: 'not_used',
      ignored_by: 'owner@example.com',
      platform_integration_id: finding.platform_integration_id,
    });
    expect(auditRows[0]).toMatchObject({
      action: 'security.finding.dismissed',
      after_state: { status: 'ignored', reason_code: 'not_used' },
      metadata: {
        source: 'dependabot',
        reason_code: 'not_used',
        source_writeback_outcome: 'alert_withdrawn',
      },
    });
  });

  it.each([
    ['401', 401, 'GITHUB_AUTH_INVALID'],
    ['404', 404, 'GITHUB_ALERT_UNAVAILABLE'],
    ['non-rate-limit 403', 403, 'GITHUB_DISMISSAL_PERMISSION_DENIED'],
    ['400', 400, 'GITHUB_DISMISSAL_REQUEST_REJECTED'],
  ] as const)(
    'classifies GitHub %s as a terminal dismissal failure without local changes',
    async (_name, status, resultCode) => {
      const { db, updates, auditRows } = createDb();
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue(githubResponse(status)));

      await expect(
        processSecurityFindingDismissal({
          db,
          gitTokenService: {
            getToken: async () => 'github-token',
          } as unknown as DismissTokenService,
          message: createMessage(),
        })
      ).resolves.toMatchObject({
        dismissed: false,
        findingSource: 'dependabot',
        commandStatus: 'failed',
        resultCode,
        lastErrorRedacted: expect.any(String),
      });

      expect(updates).toHaveLength(0);
      expect(auditRows).toHaveLength(0);
    }
  );

  it('explains that an unavailable alert may require restoring repository access', async () => {
    const { db } = createDb();
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(githubResponse(404)));

    const result = await processSecurityFindingDismissal({
      db,
      gitTokenService: { getToken: async () => 'github-token' } as unknown as DismissTokenService,
      message: createMessage(),
    });

    expect(result.lastErrorRedacted).toContain('or the GitHub App cannot access it');
    expect(result.lastErrorRedacted).toContain('not dismissed locally');
  });

  it('does not expose the GitHub response message in a terminal failure', async () => {
    const { db } = createDb();
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        githubResponse(403, {
          body: JSON.stringify({ message: 'body-secret-marker' }),
        })
      )
    );

    const result = await processSecurityFindingDismissal({
      db,
      gitTokenService: { getToken: async () => 'github-token' } as unknown as DismissTokenService,
      message: createMessage(),
    });

    expect(result).toMatchObject({
      commandStatus: 'failed',
      resultCode: 'GITHUB_DISMISSAL_PERMISSION_DENIED',
    });
    expect(result.lastErrorRedacted).not.toContain('body-secret-marker');
  });

  it.each([
    ['429', 429, {}],
    ['500', 500, {}],
    ['503', 503, {}],
    ['409', 409, {}],
    ['422', 422, { body: JSON.stringify({ message: 'Validation Failed' }) }],
    ['403 with retry-after', 403, { headers: { 'retry-after': '60' } }],
    ['403 with exhausted primary limit', 403, { headers: { 'x-ratelimit-remaining': '0' } }],
    [
      '403 with a primary rate limit message',
      403,
      { body: JSON.stringify({ message: 'API rate limit exceeded for installation.' }) },
    ],
    [
      '403 with a secondary rate limit message',
      403,
      { body: JSON.stringify({ message: 'You have exceeded a secondary rate limit.' }) },
    ],
    [
      '403 with an abuse detection message',
      403,
      {
        body: JSON.stringify({
          message:
            'You have triggered an abuse detection mechanism. Please wait a few minutes before you try again.',
        }),
      },
    ],
  ] as const)('retries GitHub %s', async (_name, status, options) => {
    const { db, updates, auditRows } = createDb();
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(githubResponse(status, options)));

    await expect(
      processSecurityFindingDismissal({
        db,
        gitTokenService: { getToken: async () => 'github-token' } as unknown as DismissTokenService,
        message: createMessage(),
      })
    ).rejects.toThrow(`GitHub Dependabot dismissal failed with ${status}`);

    expect(updates).toHaveLength(0);
    expect(auditRows).toHaveLength(0);
  });

  it('retries a network failure without local changes', async () => {
    const { db, updates, auditRows } = createDb();
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('fetch failed')));

    await expect(
      processSecurityFindingDismissal({
        db,
        gitTokenService: { getToken: async () => 'github-token' } as unknown as DismissTokenService,
        message: createMessage(),
      })
    ).rejects.toThrow('fetch failed');

    expect(updates).toHaveLength(0);
    expect(auditRows).toHaveLength(0);
  });

  it('logs safe GitHub diagnostics without response bodies, tokens, comments, or headers', async () => {
    const { db, updates, auditRows } = createDb();
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const message = { ...createMessage(), comment: 'customer-confidential-comment' };
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        githubResponse(403, {
          headers: {
            'x-github-request-id': 'request-correlation-id',
            'x-private-header': 'header-secret-marker',
          },
          body: JSON.stringify({
            message: 'You have exceeded a secondary rate limit. body-secret-marker',
            documentation_url: 'https://docs.github.com/body-secret-marker',
          }),
        })
      )
    );

    await expect(
      processSecurityFindingDismissal({
        db,
        gitTokenService: {
          getToken: async () => 'github-token-secret',
        } as unknown as DismissTokenService,
        message,
      })
    ).rejects.toThrow('GitHub Dependabot dismissal failed with 403');

    const logged = JSON.stringify([...info.mock.calls, ...warn.mock.calls, ...error.mock.calls]);
    expect(logged).toContain('403');
    expect(logged).toContain('request-correlation-id');
    expect(logged).toContain('rate_limited');
    expect(logged).not.toContain('github-token-secret');
    expect(logged).not.toContain('customer-confidential-comment');
    expect(logged).not.toContain('body-secret-marker');
    expect(logged).not.toContain('header-secret-marker');
    expect(logged).not.toContain('secondary rate limit');
    expect(updates).toHaveLength(0);
    expect(auditRows).toHaveLength(0);
  });

  it('rolls back the local finding update when audit insert fails', async () => {
    const { db, updates, auditRows } = createDb(finding, { failAuditInsert: true });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(githubResponse(200)));

    await expect(
      processSecurityFindingDismissal({
        db,
        gitTokenService: { getToken: async () => 'github-token' } as unknown as DismissTokenService,
        message: createMessage(),
      })
    ).rejects.toThrow('audit insert failed');

    expect(updates).toHaveLength(0);
    expect(auditRows).toHaveLength(0);
  });

  it('does not mutate local state when Dependabot source metadata is malformed', async () => {
    const { db, updates, auditRows } = createDb({ ...finding, source_id: '42junk' });
    const getToken = vi.fn().mockResolvedValue('github-token');
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);

    await expect(
      processSecurityFindingDismissal({
        db,
        gitTokenService: { getToken } as unknown as DismissTokenService,
        message: createMessage(),
      })
    ).resolves.toEqual({
      dismissed: false,
      findingSource: 'dependabot',
      commandStatus: 'failed',
      resultCode: 'INVALID_DISMISS_TARGET',
    });

    expect(getToken).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(updates).toHaveLength(0);
    expect(auditRows).toHaveLength(0);
  });

  it('dismisses non-Dependabot findings locally without upstream writeback or egress resolution', async () => {
    const { db, updates, auditRows } = createDb({ ...finding, source: 'pnpm_audit' });
    const getToken = vi.fn().mockResolvedValue('github-token');
    const fetchSpy = vi.fn();
    const githubEgress = vi.fn(() => {
      throw new Error('egress must not resolve for a local-only dismissal');
    });
    vi.stubGlobal('fetch', fetchSpy);

    await expect(
      processSecurityFindingDismissal({
        db,
        gitTokenService: { getToken } as unknown as DismissTokenService,
        message: createMessage(),
        githubEgress,
      })
    ).resolves.toEqual({
      dismissed: true,
      findingSource: 'pnpm_audit',
      commandStatus: 'succeeded',
      resultCode: 'FINDING_DISMISSED',
    });

    expect(getToken).not.toHaveBeenCalled();
    expect(githubEgress).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(updates[0]).toMatchObject({
      status: 'ignored',
      ignored_reason: 'not_used',
      ignored_by: 'owner@example.com',
    });
    expect(auditRows[0]).toMatchObject({
      action: 'security.finding.dismissed',
      metadata: { source: 'pnpm_audit' },
    });
  });

  it('leaves already ignored findings untouched without resolving the egress', async () => {
    const { db, updates, auditRows } = createDb({ ...finding, status: 'ignored' });
    const getToken = vi.fn().mockResolvedValue('github-token');
    const fetchSpy = vi.fn();
    const githubEgress = vi.fn(() => {
      throw new Error('egress must not resolve for an already-dismissed finding');
    });
    vi.stubGlobal('fetch', fetchSpy);

    await expect(
      processSecurityFindingDismissal({
        db,
        gitTokenService: { getToken } as unknown as DismissTokenService,
        message: createMessage(),
        githubEgress,
      })
    ).resolves.toEqual({
      dismissed: false,
      findingSource: 'dependabot',
      commandStatus: 'no_op',
      resultCode: 'ALREADY_IGNORED',
    });

    expect(getToken).not.toHaveBeenCalled();
    expect(githubEgress).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(updates).toHaveLength(0);
    expect(auditRows).toHaveLength(0);
  });

  it('fails closed at the GitHub writeback when an enrolled organization has no egress configuration', async () => {
    const { db, updates, auditRows } = createDb(finding);
    const getToken = vi.fn().mockResolvedValue('github-token');
    const fetchSpy = vi.fn();
    const organizationId = finding.owned_by_organization_id;
    vi.stubGlobal('fetch', fetchSpy);

    await expect(
      processSecurityFindingDismissal({
        db,
        gitTokenService: { getToken } as unknown as DismissTokenService,
        message: createMessage(),
        githubEgress: () =>
          gitHubEgressFetchForOrganization(
            {},
            {
              select: () => ({
                from: () => ({
                  where: () => ({ limit: async () => [{ enabled: true }] }),
                }),
              }),
            } as unknown as Parameters<typeof gitHubEgressFetchForOrganization>[1],
            organizationId
          ),
      })
    ).rejects.toThrow('STS');

    expect(getToken).toHaveBeenCalledOnce();
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(updates).toHaveLength(0);
    expect(auditRows).toHaveLength(0);
  });

  it('ignores dismissal commands for findings owned by another tenant', async () => {
    const { db, updates, auditRows } = createDb({
      ...finding,
      owned_by_organization_id: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
    });
    const getToken = vi.fn().mockResolvedValue('github-token');
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);

    await expect(
      processSecurityFindingDismissal({
        db,
        gitTokenService: { getToken } as unknown as DismissTokenService,
        message: createMessage(),
      })
    ).resolves.toEqual({
      dismissed: false,
      findingSource: null,
      commandStatus: 'failed',
      resultCode: 'FINDING_UNAVAILABLE',
    });

    expect(getToken).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(updates).toHaveLength(0);
    expect(auditRows).toHaveLength(0);
  });
});

describe('dismissal trace context propagation', () => {
  const TRACEPARENT = '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01';
  const TRACE_ID = '4bf92f3577b34da6a3ce929d0e0e4736';
  const TRACESTATE = 'kilo=security-sync';

  it('attaches validated W3C trace headers to the GitHub dismissal request and correlates logs', async () => {
    const { db } = createDb();
    const fetchSpy = vi.fn<typeof fetch>().mockResolvedValue(githubResponse(200));
    vi.stubGlobal('fetch', fetchSpy);
    const info = vi.spyOn(console, 'info').mockImplementation(() => undefined);

    await expect(
      processSecurityFindingDismissal({
        db,
        gitTokenService: { getToken: async () => 'github-token' } as unknown as DismissTokenService,
        message: {
          ...createMessage(),
          trace_context: { traceparent: TRACEPARENT, tracestate: TRACESTATE },
        },
      })
    ).resolves.toMatchObject({ dismissed: true, commandStatus: 'succeeded' });

    const requestInit = fetchSpy.mock.calls[0]?.[1] as RequestInit;
    expect(requestInit.headers).toMatchObject({ traceparent: TRACEPARENT, tracestate: TRACESTATE });
    expect(JSON.stringify(info.mock.calls)).toContain(TRACE_ID);
  });

  const traceCases: Array<[string, Record<string, unknown> | undefined, string | undefined]> = [
    ['malformed traceparent', { traceparent: '00-malformed', tracestate: TRACESTATE }, undefined],
    [
      'oversized tracestate',
      { traceparent: TRACEPARENT, tracestate: 'k'.repeat(513) },
      TRACEPARENT,
    ],
    ['absent context', undefined, undefined],
  ];
  it.each(traceCases)(
    'drops invalid trace headers for %s without failing the dismissal',
    async (_label, traceContext, expectedTraceparent) => {
      const { db } = createDb();
      const fetchSpy = vi.fn<typeof fetch>().mockResolvedValue(githubResponse(200));
      vi.stubGlobal('fetch', fetchSpy);

      await expect(
        processSecurityFindingDismissal({
          db,
          gitTokenService: {
            getToken: async () => 'github-token',
          } as unknown as DismissTokenService,
          message: {
            ...createMessage(),
            ...(traceContext === undefined ? {} : { trace_context: traceContext }),
          },
        })
      ).resolves.toMatchObject({ dismissed: true, commandStatus: 'succeeded' });

      const headers = (fetchSpy.mock.calls[0]?.[1] as RequestInit | undefined)?.headers as Record<
        string,
        string
      >;
      if (expectedTraceparent === undefined) {
        expect(headers).not.toHaveProperty('traceparent');
      } else {
        expect(headers).toMatchObject({ traceparent: expectedTraceparent });
      }
      expect(headers).not.toHaveProperty('tracestate');
    }
  );
});
