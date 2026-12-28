/* eslint-disable max-lines -- one suite covers the token field, readiness repairs, scope warning, failure copy, and the shared Bitbucket contract */
import { type TFunction } from 'i18next';
import { describe, expect, it, vi } from 'vitest';

import {
  BITBUCKET_INTEGRATION_MANAGEMENT_DENIED_MESSAGE,
  BITBUCKET_ORGANIZATION_ACCESS_DENIED_MESSAGE,
  BITBUCKET_REQUIRED_ROLE_DENIAL_MESSAGE,
  BITBUCKET_ROLE_REFUSAL_MESSAGES,
  BITBUCKET_TOKEN_MAX_LENGTH as SHARED_BITBUCKET_TOKEN_MAX_LENGTH,
} from '@kilocode/app-shared/integrations-errors';

import {
  BITBUCKET_TOKEN_MAX_LENGTH,
  bitbucketConnectionFailure,
  type BitbucketIntegrationStatus,
  type BitbucketReadiness,
  bitbucketRepair,
  bitbucketUnexpectedScopes,
  readBitbucketToken,
} from './code-reviewer-bitbucket';

/** The key plus its variables, so a case can see what interpolation it received. */
const translate = ((key: string, values?: Readonly<Record<string, unknown>>) =>
  values ? `${key} ${Object.values(values).join(' ')}` : key) as unknown as TFunction;

/** The name the role sentence interpolates when a call refuses the role. */
const ORGANIZATION = 'Acme';

/**
 * One readiness state, from the connected-and-ready shape plus the fields a
 * case changes. The server answers a discriminated union per connection state,
 * so the assembled object is named as one member at this test seam rather than
 * repeated in full by every case.
 */
function readiness(overrides: Partial<BitbucketReadiness> = {}): BitbucketReadiness {
  const assembled = {
    connected: true,
    ready: true,
    integrationId: 'integration-1',
    workspace: { uuid: 'workspace-1', slug: 'acme', displayName: 'Acme' },
    missingRequiredScopes: [],
    repositoryCache: {
      status: 'available',
      repositories: [],
      syncedAt: '2026-01-01T00:00:00.000Z',
    },
    canManage: true,
    canTriggerManualReview: false,
    ...overrides,
  };
  // The server answers one union member per connection state; this fixture
  // assembles the connected shape and each case names the fields it changes.
  return assembled as BitbucketReadiness;
}

describe('readBitbucketToken', () => {
  it('treats an empty or whitespace-only field as empty', () => {
    expect(readBitbucketToken('')).toEqual({ kind: 'empty' });
    expect(readBitbucketToken('   \n ')).toEqual({ kind: 'empty' });
  });

  it('trims the token the server would receive', () => {
    expect(readBitbucketToken('  token-value  ')).toEqual({
      kind: 'ready',
      token: 'token-value',
    });
  });

  it('accepts a token at the server limit and refuses a longer one', () => {
    expect(SHARED_BITBUCKET_TOKEN_MAX_LENGTH).toBe(8_192);
    expect(BITBUCKET_TOKEN_MAX_LENGTH).toBe(SHARED_BITBUCKET_TOKEN_MAX_LENGTH);
    const atLimit = 'a'.repeat(8_192);
    expect(readBitbucketToken(atLimit)).toEqual({ kind: 'ready', token: atLimit });
    expect(readBitbucketToken(`${atLimit}a`)).toEqual({ kind: 'too-long' });
  });
});

describe('bitbucketRepair', () => {
  it('connects a workspace with no integration', () => {
    expect(
      bitbucketRepair(
        readiness({
          connected: false,
          ready: false,
          integrationId: null,
          workspace: null,
          missingRequiredScopes: ['account', 'repository'],
          repositoryCache: { status: 'uninitialized', repositories: [], syncedAt: null },
        })
      )
    ).toEqual({ kind: 'connect' });
  });

  it('replaces the token of an integration Bitbucket refused', () => {
    expect(
      bitbucketRepair(
        readiness({
          connected: false,
          ready: false,
          workspace: null,
          missingRequiredScopes: ['account'],
          repositoryCache: { status: 'uninitialized', repositories: [], syncedAt: null },
        })
      )
    ).toEqual({ kind: 'replace-token' });
  });

  it('replaces a token that is missing a required scope', () => {
    expect(
      bitbucketRepair(readiness({ ready: false, missingRequiredScopes: ['webhook'] }))
    ).toEqual({ kind: 'replace-token' });
  });

  it('refreshes the cache of a workspace whose token still works', () => {
    expect(
      bitbucketRepair(
        readiness({
          ready: false,
          repositoryCache: { status: 'uninitialized', repositories: [], syncedAt: null },
        })
      )
    ).toEqual({ kind: 'refresh-repositories', integrationId: 'integration-1' });
  });

  it('names the web page for a workspace connected through Bitbucket OAuth', () => {
    // The readiness read describes workspace access tokens only, so an OAuth
    // organization reaches the repair looking like one with no integration.
    expect(
      bitbucketRepair(
        readiness({
          connected: false,
          ready: false,
          integrationId: null,
          workspace: null,
          missingRequiredScopes: ['account', 'repository'],
          repositoryCache: { status: 'uninitialized', repositories: [], syncedAt: null },
        }),
        { method: 'oauth' }
      )
    ).toEqual({ kind: 'manage-connection' });
  });

  it('connects when the status read names a token row the readiness read cannot name', () => {
    // Only an OAuth authorization makes the form refuse to connect; a token
    // row the readiness read did not report still needs the token form.
    expect(
      bitbucketRepair(
        readiness({
          connected: false,
          ready: false,
          integrationId: null,
          workspace: null,
          missingRequiredScopes: ['account'],
          repositoryCache: { status: 'uninitialized', repositories: [], syncedAt: null },
        }),
        { method: 'workspace_access_token' }
      )
    ).toEqual({ kind: 'connect' });
  });

  it('does not send a usable workspace to the web page for a stale OAuth answer', () => {
    // One integration per organization: a readiness answer that names a working
    // token integration outranks a status read that still calls it OAuth.
    expect(bitbucketRepair(readiness(), { method: 'oauth' })).toEqual({
      kind: 'refresh-repositories',
      integrationId: 'integration-1',
    });
  });
});

function integrationStatus(overrides: Record<string, unknown> = {}): BitbucketIntegrationStatus {
  return {
    status: 'connected',
    recoveryAction: null,
    method: 'workspace_access_token',
    integrationId: 'integration-1',
    integrationStatus: 'active',
    workspace: { uuid: 'workspace-1', slug: 'acme', displayName: 'Acme' },
    invalidatedAt: null,
    invalidationReason: null,
    lastValidatedAt: null,
    unexpectedScopes: ['pipeline:write', 'repository:admin'],
    repositoryCache: { status: 'available', repositories: [], syncedAt: null },
    ...overrides,
  } as unknown as BitbucketIntegrationStatus;
}

describe('bitbucketUnexpectedScopes', () => {
  it('returns unexpected scopes for a connected workspace access token', () => {
    expect(bitbucketUnexpectedScopes(integrationStatus())).toEqual([
      'pipeline:write',
      'repository:admin',
    ]);
  });

  it('keeps the warning for a workspace token that needs reconnection', () => {
    expect(bitbucketUnexpectedScopes(integrationStatus({ status: 'reconnect_required' }))).toEqual([
      'pipeline:write',
      'repository:admin',
    ]);
  });

  it('returns no scopes for OAuth, disconnected, absent and empty-scope statuses', () => {
    const oauthWithoutField = {
      method: 'oauth',
      status: 'connected',
      integrationId: 'oauth-1',
      workspace: null,
    } as unknown as BitbucketIntegrationStatus;
    expect(bitbucketUnexpectedScopes(oauthWithoutField)).toEqual([]);
    expect(
      bitbucketUnexpectedScopes(integrationStatus({ method: 'oauth', unexpectedScopes: ['admin'] }))
    ).toEqual([]);
    expect(bitbucketUnexpectedScopes(integrationStatus({ status: 'not_connected' }))).toEqual([]);
    expect(bitbucketUnexpectedScopes(undefined)).toEqual([]);
    expect(bitbucketUnexpectedScopes(integrationStatus({ unexpectedScopes: [] }))).toEqual([]);
    expect(
      bitbucketUnexpectedScopes(
        integrationStatus({ unexpectedScopes: undefined as unknown as string[] })
      )
    ).toEqual([]);
  });
});

describe('bitbucketConnectionFailure', () => {
  it('reads a refused first connect as a bad token, not an expired connection', () => {
    expect(
      bitbucketConnectionFailure(
        {
          data: { code: 'UNAUTHORIZED', message: 'Bitbucket rejected the Workspace Access Token' },
        },
        translate,
        'first-connect',
        ORGANIZATION
      )
    ).toEqual({
      kind: 'token-refused',
      message: 'codeReviewer.bitbucketConnect.tokenRefused',
    });
  });

  it('reads a refused stored-token call as the connection expiring', () => {
    expect(
      bitbucketConnectionFailure(
        { shape: { data: { code: 'UNAUTHORIZED', message: 'The saved token expired' } } },
        translate,
        'replace-token',
        ORGANIZATION
      )
    ).toEqual({
      kind: 'token-refused',
      message: 'prReview.reconnectNotice.bitbucketTitle',
    });
  });

  it('reads every role refusal sentence as a role problem on either surface', () => {
    const roleRefusalMessages = [
      BITBUCKET_REQUIRED_ROLE_DENIAL_MESSAGE,
      BITBUCKET_ORGANIZATION_ACCESS_DENIED_MESSAGE,
      BITBUCKET_INTEGRATION_MANAGEMENT_DENIED_MESSAGE,
    ];
    expect(BITBUCKET_REQUIRED_ROLE_DENIAL_MESSAGE).toBe(
      'You do not have the required organizational role to access this feature'
    );
    expect(BITBUCKET_ORGANIZATION_ACCESS_DENIED_MESSAGE).toBe(
      'You do not have access to this organization'
    );
    expect(BITBUCKET_INTEGRATION_MANAGEMENT_DENIED_MESSAGE).toBe(
      'The current user cannot manage this organization integration'
    );
    expect(BITBUCKET_ROLE_REFUSAL_MESSAGES).toEqual(roleRefusalMessages);
    for (const tokenRefusal of ['first-connect', 'replace-token'] as const) {
      for (const message of roleRefusalMessages) {
        // The sentence names the organization whose rule refused, so the role
        // problem reads as this one organization's rather than a rule in the
        // abstract.
        expect(
          bitbucketConnectionFailure(
            { data: { code: 'UNAUTHORIZED', message } },
            translate,
            tokenRefusal,
            ORGANIZATION
          )
        ).toEqual({
          kind: 'role-refused',
          message: `codeReviewer.bitbucketConnect.deniedConnectRole ${ORGANIZATION}`,
        });
      }
    }
  });

  it('reads an unprocessable token as a token problem on either surface', () => {
    for (const tokenRefusal of ['first-connect', 'replace-token'] as const) {
      for (const code of ['BAD_REQUEST', 'FORBIDDEN', 'UNPROCESSABLE_CONTENT']) {
        expect(
          bitbucketConnectionFailure({ data: { code } }, translate, tokenRefusal, ORGANIZATION).kind
        ).toBe('token-refused');
      }
    }
  });

  it('reads a changed connection as one the sheet must reopen on either surface', () => {
    for (const tokenRefusal of ['first-connect', 'replace-token'] as const) {
      for (const code of ['CONFLICT', 'NOT_FOUND']) {
        expect(
          bitbucketConnectionFailure({ data: { code } }, translate, tokenRefusal, ORGANIZATION).kind
        ).toBe('connection-changed');
      }
    }
  });

  it('reads transport failures as retryable on either surface', () => {
    // Rate limits, timeouts, an outage and a lost connection keep their one
    // truthful sentence; only the refusal axis picks between two sentences.
    for (const tokenRefusal of ['first-connect', 'replace-token'] as const) {
      for (const error of [
        { data: { code: 'TOO_MANY_REQUESTS' } },
        { data: { code: 'TIMEOUT' } },
        { data: { code: 'INTERNAL_SERVER_ERROR' } },
        new Error('Network request failed'),
      ]) {
        expect(bitbucketConnectionFailure(error, translate, tokenRefusal, ORGANIZATION)).toEqual({
          kind: 'retryable',
          message: 'prReview.connect.providerCheckFailedMessage',
        });
      }
    }
  });
});

describe('shared Bitbucket contract', () => {
  it('derives the mobile token limit and role refusals from the shared contract', async () => {
    vi.resetModules();
    vi.doMock('@kilocode/app-shared/integrations-errors', () => ({
      BITBUCKET_TOKEN_MAX_LENGTH: 5,
      BITBUCKET_ROLE_REFUSAL_MESSAGES: ['shared role denial'],
    }));
    try {
      const mobile = await import('./code-reviewer-bitbucket');
      expect(mobile.BITBUCKET_TOKEN_MAX_LENGTH).toBe(5);
      expect(mobile.readBitbucketToken('12345')).toEqual({ kind: 'ready', token: '12345' });
      expect(mobile.readBitbucketToken('123456')).toEqual({ kind: 'too-long' });
      expect(
        mobile.bitbucketConnectionFailure(
          { data: { code: 'UNAUTHORIZED', message: 'shared role denial' } },
          translate,
          'first-connect',
          ORGANIZATION
        )
      ).toEqual({
        kind: 'role-refused',
        message: `codeReviewer.bitbucketConnect.deniedConnectRole ${ORGANIZATION}`,
      });
    } finally {
      vi.doUnmock('@kilocode/app-shared/integrations-errors');
      vi.resetModules();
    }
  });
});
