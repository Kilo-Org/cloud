import { describe, expect, it } from 'vitest';

import {
  getSecurityCommandFailureCategory,
  getSecurityCommandFailureMessage,
  getSecurityCommandInvalidationScopes,
  isActiveSecurityCommand,
  isActiveSecurityCommandStatus,
  isTerminalSecurityCommandStatus,
  mergeTrackedCommandIds,
  SECURITY_COMMAND_ACTIVE_STATUSES,
  SECURITY_COMMAND_ACTIVE_STATUS_SQL,
  SECURITY_COMMAND_FAILURE_RESULT_CODE,
  SECURITY_COMMAND_FAILURE_RESULT_CODES,
  SECURITY_COMMAND_STATUS_BATCH_LIMIT,
  SECURITY_COMMAND_STATUS_SQL,
  SECURITY_COMMAND_STATUSES,
  SECURITY_COMMAND_TERMINAL_STATUSES,
  SECURITY_COMMAND_TERMINAL_STATUS_SQL,
  SECURITY_COMMAND_TYPES,
  type SecurityCommand,
} from './commands';

function command(overrides: Partial<SecurityCommand> = {}): SecurityCommand {
  return {
    status: 'accepted',
    resultCode: null,
    lastErrorRedacted: null,
    ...overrides,
  };
}

describe('security agent command helpers', () => {
  it('bounds command-status batches at 100 ids', () => {
    expect(SECURITY_COMMAND_STATUS_BATCH_LIMIT).toBe(100);
  });

  it('treats accepted and running commands as active', () => {
    expect(isActiveSecurityCommand(command({ status: 'accepted' }))).toBe(true);
    expect(isActiveSecurityCommand(command({ status: 'running' }))).toBe(true);
    expect(isActiveSecurityCommand(command({ status: 'succeeded' }))).toBe(false);
  });

  it('publishes canonical command status sets and derived SQL literals', () => {
    expect(SECURITY_COMMAND_STATUSES).toEqual([
      'accepted',
      'running',
      'succeeded',
      'failed',
      'no_op',
    ]);
    expect(SECURITY_COMMAND_ACTIVE_STATUSES).toEqual(['accepted', 'running']);
    expect(SECURITY_COMMAND_TERMINAL_STATUSES).toEqual(['succeeded', 'failed', 'no_op']);
    expect(SECURITY_COMMAND_STATUS_SQL).toBe(
      "'accepted', 'running', 'succeeded', 'failed', 'no_op'"
    );
    expect(SECURITY_COMMAND_ACTIVE_STATUS_SQL).toBe("'accepted', 'running'");
    expect(SECURITY_COMMAND_TERMINAL_STATUS_SQL).toBe("'succeeded', 'failed', 'no_op'");
  });

  it('classifies active and terminal statuses without overlap', () => {
    for (const status of SECURITY_COMMAND_STATUSES) {
      expect(isActiveSecurityCommandStatus(status)).toBe(
        SECURITY_COMMAND_ACTIVE_STATUSES.includes(
          status as (typeof SECURITY_COMMAND_ACTIVE_STATUSES)[number]
        )
      );
      expect(isTerminalSecurityCommandStatus(status)).toBe(
        SECURITY_COMMAND_TERMINAL_STATUSES.includes(
          status as (typeof SECURITY_COMMAND_TERMINAL_STATUSES)[number]
        )
      );
    }
    expect(isActiveSecurityCommandStatus('unknown')).toBe(false);
    expect(isTerminalSecurityCommandStatus('unknown')).toBe(false);
  });

  it('maps every curated failure result code to itself', () => {
    expect(Object.keys(SECURITY_COMMAND_FAILURE_RESULT_CODE)).toEqual([
      ...SECURITY_COMMAND_FAILURE_RESULT_CODES,
    ]);
    for (const resultCode of SECURITY_COMMAND_FAILURE_RESULT_CODES) {
      expect(SECURITY_COMMAND_FAILURE_RESULT_CODE[resultCode]).toBe(resultCode);
    }
  });

  it('invalidates sync data across the full web scope superset', () => {
    expect(getSecurityCommandInvalidationScopes('sync')).toEqual([
      'findings',
      'findingDetails',
      'analysis',
      'stats',
      'dashboardStats',
      'lastSyncTime',
      'repositories',
      'orphanedRepositories',
      'autoDismissEligible',
      'permissionStatus',
    ]);
  });

  it('maps every command type to a non-empty invalidation scope list', () => {
    for (const commandType of SECURITY_COMMAND_TYPES) {
      expect(getSecurityCommandInvalidationScopes(commandType).length).toBeGreaterThan(0);
    }
  });

  it('deduplicates recovered and locally tracked command ids', () => {
    expect(mergeTrackedCommandIds(['a', 'b'], ['b', 'c'])).toEqual(['a', 'b', 'c']);
  });

  it('uses actionable GitHub authorization copy when a token is unavailable', () => {
    expect(
      getSecurityCommandFailureMessage(command({ resultCode: 'GITHUB_TOKEN_UNAVAILABLE' }))
    ).toBe('GitHub authorization needs attention. Re-authorize GitHub App, then retry.');
  });

  it('uses neutral copy when the token service denies the association', () => {
    expect(getSecurityCommandFailureMessage(command({ resultCode: 'GITHUB_TOKEN_DENIED' }))).toBe(
      'Queued action failed. Retry action.'
    );
  });

  it('uses authored queue-admission copy instead of the backend detail', () => {
    expect(
      getSecurityCommandFailureMessage(
        command({
          resultCode: 'QUEUE_ADMISSION_FAILED',
          lastErrorRedacted: '…maximum delivery attempts',
        })
      )
    ).toBe('Queued action could not be admitted. Retry action.');
  });

  it('does not show the backend detail for an unknown result code', () => {
    expect(
      getSecurityCommandFailureMessage(
        command({ resultCode: 'SOME_FUTURE_CODE', lastErrorRedacted: 'raw backend text' })
      )
    ).toBe('Queued action failed. Retry action.');
    expect(
      getSecurityCommandFailureMessage(
        command({ resultCode: null, lastErrorRedacted: 'raw backend text' })
      )
    ).toBe('Queued action failed. Retry action.');
  });

  it.each(['constructor', 'toString', 'hasOwnProperty', '__proto__'])(
    'uses fallback copy for inherited prototype key %j',
    resultCode => {
      expect(getSecurityCommandFailureMessage(command({ resultCode }))).toBe(
        'Queued action failed. Retry action.'
      );
    }
  );

  it('curates the codes the workers emit with their own recovery steps', () => {
    expect(
      getSecurityCommandFailureMessage(
        command({
          resultCode: 'GITHUB_DISMISSAL_PERMISSION_REQUIRED',
          lastErrorRedacted: 'unused worker copy',
        })
      )
    ).toBe(
      'GitHub App needs write access to Dependabot alerts to dismiss this finding. Update its permissions, then retry.'
    );
    expect(getSecurityCommandFailureMessage(command({ resultCode: 'INSUFFICIENT_CREDITS' }))).toBe(
      'Not enough credits for this action. Add credits, then retry.'
    );
  });

  it('assigns every curated failure result code a category', () => {
    for (const resultCode of SECURITY_COMMAND_FAILURE_RESULT_CODES) {
      expect(getSecurityCommandFailureCategory(command({ resultCode }))).toBeTypeOf('string');
    }
    expect(getSecurityCommandFailureCategory(command({ resultCode: 'GITHUB_AUTH_INVALID' }))).toBe(
      'github_auth_invalid'
    );
    expect(getSecurityCommandFailureCategory(command({ resultCode: 'INSUFFICIENT_CREDITS' }))).toBe(
      'insufficient_credits'
    );
  });

  it.each(['SOME_FUTURE_CODE', null, 'constructor', 'toString', '__proto__'])(
    'has no category for unknown or inherited result code %j',
    resultCode => {
      expect(getSecurityCommandFailureCategory(command({ resultCode }))).toBeUndefined();
    }
  );

  it('publishes every curated failure result code once with authored copy', () => {
    expect(new Set(SECURITY_COMMAND_FAILURE_RESULT_CODES).size).toBe(
      SECURITY_COMMAND_FAILURE_RESULT_CODES.length
    );
    for (const resultCode of SECURITY_COMMAND_FAILURE_RESULT_CODES) {
      expect(getSecurityCommandFailureMessage(command({ resultCode }))).not.toBe(
        'Queued action failed. Retry action.'
      );
    }
  });
});
