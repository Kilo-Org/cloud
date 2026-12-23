import { describe, expect, it } from '@jest/globals';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  canViewSecurityAgentAuditReport,
  flattenSecurityAgentCommandStatusBatches,
  getSecurityAgentActiveCommandState,
  getSecurityAgentCommandGitHubError,
  getSecurityAgentCommandStatusBatches,
  getUnprocessedTerminalSecurityAgentCommands,
  mergeSecurityAgentActiveCommands,
  refetchConfigOnConflictError,
  shouldPollSecurityAgentCommandBatch,
  shouldRunSecurityAgentCommandSuccessCallback,
  type SecurityAgentCommand,
} from './SecurityAgentContext';
import { getSecurityAgentHelpContent, getSecurityAgentNavItems } from './SecurityAgentLayout';

function command(overrides: Partial<SecurityAgentCommand>): SecurityAgentCommand {
  return {
    id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    commandType: 'sync',
    findingId: null,
    status: 'accepted',
    resultCode: null,
    lastErrorRedacted: null,
    ...overrides,
  };
}

describe('Security Agent help content', () => {
  const personalBasePath = '/security-agent';
  const organizationBasePath = '/organizations/org-1/security-agent';

  it.each([
    [personalBasePath, 'Dashboard help', '#use-the-dashboard'],
    [`${personalBasePath}/findings`, 'Findings help', '#browse-findings'],
    [`${personalBasePath}/audit-report`, 'Audit report help', '#audit-reports'],
    [`${personalBasePath}/config`, 'Settings help', '#configure-security-agent'],
  ])('matches personal route %s to its page help', (pathname, title, docsAnchor) => {
    const content = getSecurityAgentHelpContent(pathname, personalBasePath);

    expect(content.title).toBe(title);
    expect(content.docsUrl).toContain(docsAnchor);
  });

  it.each([
    [organizationBasePath, 'Dashboard help'],
    [`${organizationBasePath}/findings`, 'Findings help'],
    [`${organizationBasePath}/audit-report`, 'Audit report help'],
    [`${organizationBasePath}/config`, 'Settings help'],
  ])('matches organization route %s to its page help', (pathname, title) => {
    expect(getSecurityAgentHelpContent(pathname, organizationBasePath).title).toBe(title);
  });

  it('uses overview help outside known Security Agent routes', () => {
    expect(getSecurityAgentHelpContent('/security-agent/unknown', personalBasePath).title).toBe(
      'Security Agent help'
    );
    expect(getSecurityAgentHelpContent('/another-page', personalBasePath).title).toBe(
      'Security Agent help'
    );
  });
});

describe('Security Agent navigation', () => {
  const basePath = '/security-agent';

  it('keeps historical reports available and annotated during setup', () => {
    const items = getSecurityAgentNavItems({ basePath, showSetupOnly: true, isEnabled: undefined });
    expect(items.map(item => item.label)).toEqual(['Audit report', 'Settings']);
    expect(items[0]).toEqual(
      expect.objectContaining({
        label: 'Audit report',
        href: '/security-agent/audit-report',
        annotation: 'Setup required',
      })
    );
  });

  it('annotates the organization Audit report tab during setup', () => {
    const items = getSecurityAgentNavItems({
      basePath: '/organizations/org-1/security-agent',
      showSetupOnly: true,
      isEnabled: undefined,
    });
    expect(items[0]).toEqual(
      expect.objectContaining({
        label: 'Audit report',
        href: '/organizations/org-1/security-agent/audit-report',
        annotation: 'Setup required',
      })
    );
  });

  it('keeps setup-only navigation without the annotation during query errors', () => {
    const enabledItems = getSecurityAgentNavItems({
      basePath,
      showSetupOnly: true,
      showSetupAnnotation: false,
      isEnabled: true,
    });
    expect(enabledItems.map(item => item.label)).toEqual(['Audit report', 'Settings']);
    expect(enabledItems.every(item => item.annotation === undefined)).toBe(true);

    const disabledItems = getSecurityAgentNavItems({
      basePath,
      showSetupOnly: true,
      showSetupAnnotation: false,
      isEnabled: false,
    });
    expect(disabledItems.map(item => item.label)).toEqual(['Audit report', 'Settings']);
    expect(disabledItems.every(item => item.annotation === undefined)).toBe(true);
  });

  it('preserves configured navigation without setup annotations', () => {
    const enabledItems = getSecurityAgentNavItems({
      basePath,
      showSetupOnly: false,
      isEnabled: true,
    });
    expect(enabledItems.map(item => item.label)).toEqual([
      'Dashboard',
      'Findings',
      'Audit report',
      'Settings',
    ]);
    expect(enabledItems.every(item => item.annotation === undefined)).toBe(true);

    const disabledItems = getSecurityAgentNavItems({
      basePath,
      showSetupOnly: false,
      isEnabled: false,
    });
    expect(disabledItems.map(item => item.label)).toEqual([
      'Dashboard',
      'Audit report',
      'Settings',
    ]);
    expect(disabledItems.every(item => item.annotation === undefined)).toBe(true);
  });

  it('hides the audit report from organization members without billing access', () => {
    expect(
      getSecurityAgentNavItems({
        basePath,
        showSetupOnly: false,
        isEnabled: true,
        canViewAuditReport: false,
      }).map(item => item.label)
    ).toEqual(['Dashboard', 'Findings', 'Settings']);
    expect(
      getSecurityAgentNavItems({
        basePath,
        showSetupOnly: true,
        isEnabled: true,
        canViewAuditReport: false,
      }).map(item => item.label)
    ).toEqual(['Settings']);
  });
});

describe('Security Agent audit report role gating', () => {
  it('allows owners, admins, and billing managers in organizations', () => {
    expect(canViewSecurityAgentAuditReport(true, 'owner')).toBe(true);
    expect(canViewSecurityAgentAuditReport(true, 'admin')).toBe(true);
    expect(canViewSecurityAgentAuditReport(true, 'billing_manager')).toBe(true);
  });

  it('denies ordinary organization members and unknown roles', () => {
    expect(canViewSecurityAgentAuditReport(true, 'member')).toBe(false);
    expect(canViewSecurityAgentAuditReport(true, undefined)).toBe(false);
  });

  it('allows personal Security Agent owners', () => {
    expect(canViewSecurityAgentAuditReport(false, undefined)).toBe(true);
  });
});

describe('SecurityAgentContext command status polling', () => {
  it('sorts, dedupes, and chunks command ids into batches of at most 100', () => {
    expect(getSecurityAgentCommandStatusBatches([])).toEqual([]);

    const ids = Array.from({ length: 250 }, (_, index) =>
      String(index + 1).padStart(4, '0')
    ).reverse();
    const batches = getSecurityAgentCommandStatusBatches([...ids, ids[0], ids[10]]);

    expect(batches).toHaveLength(3);
    expect(batches.map(batch => batch.length)).toEqual([100, 100, 50]);
    expect(batches.flat()).toEqual([...ids].sort());
  });

  it('keeps polling a batch only while any command is active', () => {
    expect(shouldPollSecurityAgentCommandBatch(undefined)).toBe(false);
    expect(shouldPollSecurityAgentCommandBatch([])).toBe(false);
    expect(
      shouldPollSecurityAgentCommandBatch([
        command({ status: 'succeeded' }),
        command({ status: 'failed' }),
      ])
    ).toBe(false);
    expect(
      shouldPollSecurityAgentCommandBatch([
        command({ status: 'succeeded' }),
        command({ status: 'accepted' }),
      ])
    ).toBe(true);
    expect(shouldPollSecurityAgentCommandBatch([command({ status: 'running' })])).toBe(true);
  });

  it('flattens batched command results in order', () => {
    const first = command({ id: 'first', status: 'running' });
    const second = command({ id: 'second', status: 'succeeded' });

    expect(flattenSecurityAgentCommandStatusBatches([undefined, [first], [second]])).toEqual([
      first,
      second,
    ]);
  });

  it('polls command statuses with the batched getCommandStatuses procedure', () => {
    const source = readFileSync(join(__dirname, 'SecurityAgentContext.tsx'), 'utf8');

    expect(source).toContain('getCommandStatuses.queryOptions');
    expect(source).not.toContain('getCommandStatus.queryOptions');
  });
});

describe('SecurityAgentContext command helpers', () => {
  it('recovers active commands after reload and dedupes polled state', () => {
    const recovered = command({
      id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      commandType: 'sync',
      status: 'accepted',
    });
    const refreshed = command({
      id: recovered.id,
      commandType: 'sync',
      status: 'running',
    });
    const terminal = command({
      id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
      commandType: 'dismiss_finding',
      status: 'succeeded',
    });

    expect(mergeSecurityAgentActiveCommands([recovered], [refreshed, terminal])).toEqual([
      refreshed,
    ]);
  });

  it('removes recovered commands after polling observes a terminal state', () => {
    const recovered = command({
      id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      commandType: 'start_analysis',
      findingId: 'finding-id',
      status: 'running',
    });
    const terminal = command({
      ...recovered,
      status: 'succeeded',
    });

    expect(mergeSecurityAgentActiveCommands([recovered], [terminal])).toEqual([]);
  });

  it('derives active-action disabling and optimistic analysis ids', () => {
    const state = getSecurityAgentActiveCommandState(
      [
        command({ id: 'sync-command', commandType: 'sync' }),
        command({ id: 'dismiss-command', commandType: 'dismiss_finding' }),
        command({
          id: 'analysis-command',
          commandType: 'start_analysis',
          findingId: 'finding-from-command',
        }),
      ],
      new Set(['optimistic-finding'])
    );

    expect(state.hasActiveSyncCommand).toBe(true);
    expect(state.hasActiveDismissCommand).toBe(true);
    expect([...state.startingAnalysisIds].sort()).toEqual([
      'finding-from-command',
      'optimistic-finding',
    ]);
  });

  it('settles each terminal command once', () => {
    const failed = command({
      id: 'failed-command',
      status: 'failed',
      resultCode: 'GITHUB_AUTH_INVALID',
    });
    const alreadyProcessed = command({
      id: 'processed-command',
      status: 'succeeded',
      resultCode: 'SYNC_COMPLETED',
    });
    const active = command({ id: 'active-command', status: 'running' });

    expect(
      getUnprocessedTerminalSecurityAgentCommands(
        [failed, alreadyProcessed, active, undefined],
        new Set([alreadyProcessed.id])
      )
    ).toEqual([failed]);
  });

  it('does not treat a failed sync as a successful freshness update', () => {
    expect(
      shouldRunSecurityAgentCommandSuccessCallback(
        command({ commandType: 'sync', status: 'failed', resultCode: 'GITHUB_TOKEN_UNAVAILABLE' })
      )
    ).toBe(false);
  });

  it('runs success callbacks only after successful terminal states', () => {
    expect(shouldRunSecurityAgentCommandSuccessCallback(command({ status: 'accepted' }))).toBe(
      false
    );
    expect(shouldRunSecurityAgentCommandSuccessCallback(command({ status: 'running' }))).toBe(
      false
    );
    expect(shouldRunSecurityAgentCommandSuccessCallback(command({ status: 'succeeded' }))).toBe(
      true
    );
    expect(shouldRunSecurityAgentCommandSuccessCallback(command({ status: 'no_op' }))).toBe(true);
  });

  it.each(['sync', 'dismiss_finding'] as const)(
    'surfaces GitHub token unavailability for failed %s commands',
    commandType => {
      expect(
        getSecurityAgentCommandGitHubError(
          command({ commandType, status: 'failed', resultCode: 'GITHUB_TOKEN_UNAVAILABLE' })
        )
      ).toBe('GitHub authorization needs attention. Re-authorize GitHub App, then retry.');
    }
  );

  it('does not surface an integration alert for unrelated failed commands', () => {
    expect(
      getSecurityAgentCommandGitHubError(
        command({ status: 'failed', resultCode: 'REPOSITORY_UNAVAILABLE' })
      )
    ).toBeUndefined();
  });

  it('does not prompt GitHub reauthorization for a denied token mint', () => {
    expect(
      getSecurityAgentCommandGitHubError(
        command({ status: 'failed', resultCode: 'GITHUB_TOKEN_DENIED' })
      )
    ).toBeUndefined();
  });
});

describe('refetchConfigOnConflictError', () => {
  it('refetches config on a stale-revision CONFLICT save error', () => {
    const refetch = jest.fn();
    const conflict = { data: { code: 'CONFLICT' } };

    expect(refetchConfigOnConflictError(conflict, refetch)).toBe(true);
    expect(refetch).toHaveBeenCalledTimes(1);
  });

  it('does not refetch on a non-CONFLICT save error', () => {
    const refetch = jest.fn();

    expect(refetchConfigOnConflictError(new Error('boom'), refetch)).toBe(false);
    expect(refetchConfigOnConflictError({ data: { code: 'BAD_REQUEST' } }, refetch)).toBe(false);
    expect(refetchConfigOnConflictError(undefined, refetch)).toBe(false);
    expect(refetch).not.toHaveBeenCalled();
  });
});
