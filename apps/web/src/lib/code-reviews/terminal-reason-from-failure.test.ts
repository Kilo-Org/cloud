import {
  CLOUD_AGENT_ASSISTANT_FAILURE_REASONS,
  CLOUD_AGENT_FAILURE_CODES,
  WORKSPACE_FAILURE_SUBTYPES,
} from '@kilocode/worker-utils/cloud-agent-failure';
import { GITHUB_IP_ALLOW_LIST_WORKSPACE_MESSAGE } from '@kilocode/app-shared/code-review';
import { CODE_REVIEW_TERMINAL_REASONS } from '@kilocode/db/schema-types';
import { terminalReasonFromCloudAgentFailure } from './terminal-reason-from-failure';

describe('terminalReasonFromCloudAgentFailure', () => {
  it('returns undefined without a structured failure', () => {
    expect(terminalReasonFromCloudAgentFailure(undefined)).toBeUndefined();
    expect(terminalReasonFromCloudAgentFailure({})).toBeUndefined();
  });

  it('prefers the workspace subtype over the generic code', () => {
    expect(
      terminalReasonFromCloudAgentFailure({
        code: 'workspace_setup_failed',
        subtype: 'sandbox_storage_full',
      })
    ).toBe('workspace_capacity');

    expect(
      terminalReasonFromCloudAgentFailure({
        code: 'workspace_setup_failed',
        subtype: 'git_authentication_failed',
      })
    ).toBe('repository_auth_failed');

    expect(
      terminalReasonFromCloudAgentFailure({
        code: 'workspace_setup_failed',
        subtype: 'git_ip_allow_list_blocked',
      })
    ).toBe('github_ip_allow_list');
  });

  it('recovers an IP allow-list block from the legacy public subtype and projected message', () => {
    expect(
      terminalReasonFromCloudAgentFailure({
        code: 'workspace_setup_failed',
        subtype: 'git_authentication_failed',
        message: GITHUB_IP_ALLOW_LIST_WORKSPACE_MESSAGE,
      })
    ).toBe('github_ip_allow_list');
    expect(
      terminalReasonFromCloudAgentFailure({
        code: 'workspace_setup_failed',
        subtype: 'git_authentication_failed',
        message: 'Repository authentication failed',
      })
    ).toBe('repository_auth_failed');
  });

  it('maps an environment snapshot start block to workspace setup, not a setup command', () => {
    expect(
      terminalReasonFromCloudAgentFailure({
        code: 'workspace_setup_failed',
        subtype: 'environment_snapshot_required',
      })
    ).toBe('workspace_setup_failed');
    expect(
      terminalReasonFromCloudAgentFailure({
        code: 'workspace_setup_failed',
        subtype: 'setup_command_timeout',
      })
    ).toBe('setup_command_failed');
    expect(
      terminalReasonFromCloudAgentFailure({
        code: 'workspace_setup_failed',
        subtype: 'setup_command_failed',
      })
    ).toBe('setup_command_failed');
  });

  it('falls back to the generic workspace reason without a subtype', () => {
    expect(terminalReasonFromCloudAgentFailure({ code: 'workspace_setup_failed' })).toBe(
      'workspace_setup_failed'
    );
  });

  it('groups a commit-read timeout with the workspace failure reason exactly', () => {
    // The live public callback carries the legacy subtype with the specific
    // sentence, so this new subtype is unreachable from the wire; it stays
    // exhaustive and maps to the same terminal reason as the other unknown
    // workspace setup causes.
    expect(
      terminalReasonFromCloudAgentFailure({
        code: 'workspace_setup_failed',
        subtype: 'commit_read_timeout',
      })
    ).toBe('workspace_setup_failed');
    expect(
      terminalReasonFromCloudAgentFailure({
        code: 'workspace_setup_failed',
        subtype: 'workspace_setup_unknown',
      })
    ).toBe('workspace_setup_failed');
  });

  it.each(['base_branch_changed', 'base_branch_missing', 'base_branch_stale'] as const)(
    'classifies %s as a repository checkout failure',
    subtype => {
      expect(terminalReasonFromCloudAgentFailure({ code: 'workspace_setup_failed', subtype })).toBe(
        'repository_checkout_failed'
      );
    }
  );

  it('maps the codes behind the largest uncategorized buckets', () => {
    expect(terminalReasonFromCloudAgentFailure({ code: 'assistant_error' })).toBe(
      'assistant_failed'
    );
    expect(terminalReasonFromCloudAgentFailure({ code: 'wrapper_error_after_activity' })).toBe(
      'wrapper_failed'
    );
  });

  it('does not treat a billing admission outage as a user payment failure', () => {
    expect(terminalReasonFromCloudAgentFailure({ code: 'admission_billing_unavailable' })).toBe(
      'sandbox_connection'
    );
  });

  it('does not treat container concurrency denial as a wrapper or model provider failure', () => {
    expect(terminalReasonFromCloudAgentFailure({ code: 'container_limit_reached' })).toBe(
      'delivery_failed'
    );
  });

  it('separates a compute account limit from the Kilo container limit', () => {
    expect(terminalReasonFromCloudAgentFailure({ code: 'compute_account_limit_reached' })).toBe(
      'compute_account_limit_reached'
    );
  });

  it('degrades an unknown failure code to message-based inference without throwing', () => {
    expect(
      terminalReasonFromCloudAgentFailure({ code: 'future_failure_code' } as never)
    ).toBeUndefined();
    expect(terminalReasonFromCloudAgentFailure({ code: 'constructor' } as never)).toBeUndefined();
  });

  it('does not report a blocked account as insufficient credit', () => {
    expect(terminalReasonFromCloudAgentFailure({ code: 'account_blocked' })).toBe(
      'account_blocked'
    );
  });

  it('splits rate limiting by whose key was throttled', () => {
    const rateLimited = { code: 'assistant_error', assistantReason: 'rate_limited' } as const;

    expect(terminalReasonFromCloudAgentFailure({ ...rateLimited, providerOwnership: 'byok' })).toBe(
      'assistant_rate_limited_byok'
    );
    expect(
      terminalReasonFromCloudAgentFailure({ ...rateLimited, providerOwnership: 'managed' })
    ).toBe('assistant_rate_limited_managed');
    expect(
      terminalReasonFromCloudAgentFailure({ ...rateLimited, providerOwnership: 'unknown' })
    ).toBe('assistant_rate_limited');
    expect(terminalReasonFromCloudAgentFailure(rateLimited)).toBe('assistant_rate_limited');
  });

  it('splits provider authentication by whose key was rejected', () => {
    const unauthenticated = {
      code: 'assistant_error',
      assistantReason: 'provider_authentication',
    } as const;

    // The projected callback message drops the raw '[BYOK]' sentence, so
    // ownership is the only signal left that routes this onto the actionable
    // (disable + email) path instead of generic unauthorized.
    expect(
      terminalReasonFromCloudAgentFailure({ ...unauthenticated, providerOwnership: 'byok' })
    ).toBe('byok_invalid_key');
    expect(
      terminalReasonFromCloudAgentFailure({ ...unauthenticated, providerOwnership: 'managed' })
    ).toBe('assistant_unauthorized');
    expect(
      terminalReasonFromCloudAgentFailure({ ...unauthenticated, providerOwnership: 'unknown' })
    ).toBe('assistant_unauthorized');
    expect(terminalReasonFromCloudAgentFailure(unauthenticated)).toBe('assistant_unauthorized');
  });

  it('keeps a BYOK timeout in the existing timeout category rather than invalid-request rejection', () => {
    expect(
      terminalReasonFromCloudAgentFailure({
        code: 'assistant_error',
        assistantReason: 'timeout',
        providerOwnership: 'byok',
        message: 'Assistant request timed out',
      })
    ).toBe('assistant_timeout');
  });

  it('prefers the structured assistant reason over the safe message', () => {
    // A message that would map elsewhere via the legacy text path must not win.
    expect(
      terminalReasonFromCloudAgentFailure({
        code: 'assistant_error',
        assistantReason: 'provider_unavailable',
        message: 'Assistant request was rate limited',
      })
    ).toBe('assistant_unavailable');
  });

  it.each([
    ['byok', 'assistant_invalid_request_byok'],
    ['managed', 'assistant_invalid_request'],
    ['unknown', 'assistant_invalid_request'],
    [undefined, 'assistant_invalid_request'],
  ] as const)(
    'splits invalid requests with %s ownership into %s',
    (providerOwnership, expected) => {
      expect(
        terminalReasonFromCloudAgentFailure({
          code: 'assistant_error',
          assistantReason: 'invalid_request',
          providerOwnership,
          message: 'Assistant request was rate limited',
        })
      ).toBe(expected);
    }
  );

  it.each(CLOUD_AGENT_ASSISTANT_FAILURE_REASONS)(
    'resolves assistant reason %s to a defined, valid terminal reason',
    assistantReason => {
      const reason = terminalReasonFromCloudAgentFailure({
        code: 'assistant_error',
        assistantReason,
      });

      expect(reason).toBeDefined();
      expect(CODE_REVIEW_TERMINAL_REASONS).toContain(reason);
    }
  );

  it.each([
    ['context_limit', 'assistant_context_limit'],
    ['output_limit', 'assistant_output_limit'],
    ['content_filter', 'assistant_content_filter'],
    ['structured_output', 'assistant_structured_output'],
    ['timeout', 'assistant_timeout'],
    ['invalid_request', 'assistant_invalid_request'],
    ['provider_disconnect', 'assistant_provider_disconnect'],
    ['gateway_unavailable', 'assistant_gateway_unavailable'],
  ] as const)('maps assistant reason %s to %s', (assistantReason, expected) => {
    expect(
      terminalReasonFromCloudAgentFailure({
        code: 'assistant_error',
        assistantReason,
        message: 'Assistant request was rate limited',
      })
    ).toBe(expected);
  });

  it.each([
    ['chatgpt_usage_limit', 'assistant_chatgpt_usage_limit'],
    ['account_quota_exceeded', 'assistant_account_quota_exceeded'],
    ['organization_unavailable', 'organization_unavailable'],
    ['model_catalog_unavailable', 'model_catalog_unavailable'],
    ['variant_unsupported', 'model_variant_unsupported'],
  ] as const)('maps assistant reason %s to %s for every ownership', (assistantReason, expected) => {
    for (const providerOwnership of ['byok', 'managed', 'unknown', undefined] as const) {
      expect(
        terminalReasonFromCloudAgentFailure({
          code: 'assistant_error',
          assistantReason,
          providerOwnership,
          message: 'Assistant request was rate limited',
        })
      ).toBe(expected);
    }
  });

  it('splits assistant failures by their safe message', () => {
    expect(
      terminalReasonFromCloudAgentFailure({
        code: 'assistant_error',
        message: 'Assistant request was rate limited',
      })
    ).toBe('assistant_rate_limited');

    expect(
      terminalReasonFromCloudAgentFailure({
        code: 'assistant_error',
        message: 'Assistant service is unavailable',
      })
    ).toBe('assistant_unavailable');

    expect(
      terminalReasonFromCloudAgentFailure({
        code: 'assistant_error',
        message: 'The Kilo model catalog could not be loaded',
      })
    ).toBe('model_catalog_unavailable');
  });

  it('reads the assistant message from the callback errorMessage when absent on the failure', () => {
    expect(
      terminalReasonFromCloudAgentFailure(
        { code: 'assistant_error' },
        'Assistant request was rate limited'
      )
    ).toBe('assistant_rate_limited');
  });

  it('degrades to the generic assistant reason on an unrecognized message', () => {
    expect(
      terminalReasonFromCloudAgentFailure({
        code: 'assistant_error',
        message: 'Assistant request failed in some new way',
      })
    ).toBe('assistant_failed');
  });

  it('leaves unclassified failures to the callers message-based inference', () => {
    expect(terminalReasonFromCloudAgentFailure({ code: 'unclassified' })).toBeUndefined();
  });

  it.each(['constructor', '__proto__', 'toString', 'valueOf'])(
    'does not resolve inherited object members for message %p',
    message => {
      // A plain object lookup would return a truthy Object.prototype member and
      // write a function reference into the terminal_reason column.
      expect(terminalReasonFromCloudAgentFailure({ code: 'assistant_error', message })).toBe(
        'assistant_failed'
      );
    }
  );

  it('resolves every failure code to a valid terminal reason', () => {
    const valid = new Set<string>(CODE_REVIEW_TERMINAL_REASONS);
    const resolved = CLOUD_AGENT_FAILURE_CODES.map(code => [
      code,
      terminalReasonFromCloudAgentFailure({ code }),
    ]);

    // Reported as a table so a future code addition names itself in the failure.
    expect(
      resolved.filter(([code, reason]) =>
        code === 'unclassified' ? reason !== undefined : !valid.has(reason as string)
      )
    ).toEqual([]);
  });

  it('resolves every workspace subtype to a valid terminal reason', () => {
    const valid = new Set<string>(CODE_REVIEW_TERMINAL_REASONS);
    const resolved = WORKSPACE_FAILURE_SUBTYPES.map(subtype => [
      subtype,
      terminalReasonFromCloudAgentFailure({ code: 'workspace_setup_failed', subtype }),
    ]);

    expect(resolved.filter(([, reason]) => !valid.has(reason as string))).toEqual([]);
  });
});
