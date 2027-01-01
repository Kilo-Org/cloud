import { describe, expect, test } from '@jest/globals';
import { z } from 'zod';
import {
  KILO_API_MCP_CALL_SCOPE,
  KILO_API_MCP_ORG_PENDING_INTERACTIONS_SCOPE,
  KILO_API_MCP_READ_SCOPE,
  KILO_EXTENSION_CLIENT_ID,
  KILO_EXTENSION_TRPC_PROCEDURES,
  KILO_EXTENSION_TRPC_SCOPES,
  MCP_DELEGATED_READ_PATHS,
  UTS_SCOPE_REGISTRY,
  extensionTrpcProcedureMeta,
  isGuardedMcpTarget,
  utsScopeEntry,
} from '@kilocode/uts-contracts';
import {
  KILO_API_UTS_MIXED_SCOPES,
  KILO_API_UTS_SCOPES,
} from '@kilocode/web-shared/lib/user/kilo-api-bearer';
import type { ControlPlaneRequestInfo } from '@kilocode/web-shared/lib/trpc/control-plane-budget';
import { rootRouter } from '@/routers/root-router';
import { CATALOG_JSON_PATH, collectCatalogLeaves } from '@/scripts/mcp-catalog/catalog';
import { publicTrpcOpenApiProcedures } from '@/lib/openapi/trpc-registry';
import { readFileSync } from 'node:fs';
import {
  KILO_API_UTS_PROCEDURE_SCOPES,
  ORG_PENDING_INTERACTIONS_PROCEDURE,
  kiloApiUtsProcedurePolicy,
  kiloApiUtsRequestPolicy,
} from './kilo-api-uts-procedures';
import {
  FIRST_PARTY_UTS_PROCEDURES,
  UTS_SCOPE_SAMPLES,
} from './first-party-uts-procedures.fixture';
import { utsSignedOrganizationId } from './uts-signed-organization';

type Kind = 'query' | 'mutation';

const calls = (type: Kind, ...paths: string[]): ControlPlaneRequestInfo => ({
  type,
  method: type === 'query' ? 'GET' : 'POST',
  isBatchCall: paths.length > 1,
  methodOverride: null,
  calls: paths.map(path => ({ path })),
});

const single = (
  type: Kind,
  path: string,
  input?: unknown,
  overrides: Partial<ControlPlaneRequestInfo> = {}
): ControlPlaneRequestInfo => ({
  type,
  method: type === 'query' ? 'GET' : 'POST',
  isBatchCall: false,
  methodOverride: null,
  calls: [{ path, getRawInput: async () => input }],
  ...overrides,
});

describe('kiloApiUtsProcedurePolicy', () => {
  test('one approved procedure takes its scope', () => {
    expect(kiloApiUtsProcedurePolicy(calls('query', 'user.getMe'))).toEqual({
      scope: KILO_API_UTS_SCOPES.profileRead,
      allowedClients: ['kilo-cli', 'kilo-mobile', 'kilo-extension', 'kilo-pi'],
    });
  });

  test('mobile takes the auto-routing read scope for custom routers and blocked models', () => {
    const organizationId = 'abcdefab-0000-4000-8000-000000000001';
    expect(
      kiloApiUtsProcedurePolicy(
        calls('query', 'autoRouting.listCustomRouters', 'customRouterBenchmarks.blockedModels'),
        null,
        organizationId
      )
    ).toEqual({
      scope: KILO_API_UTS_SCOPES.autoRoutingRead,
      allowedClients: ['kilo-cli', 'kilo-web', 'kilo-mobile'],
      organizationId,
    });
    expect(KILO_API_UTS_PROCEDURE_SCOPES['customRouterBenchmarks.blockedModels']).toBe(
      KILO_API_UTS_SCOPES.autoRoutingRead
    );
    // Sibling benchmark procedures stay off the UTS transport: no policy is offered for them.
    expect(
      kiloApiUtsProcedurePolicy(calls('query', 'customRouterBenchmarks.quote'))
    ).toBeUndefined();
    expect(
      kiloApiUtsProcedurePolicy(calls('mutation', 'customRouterBenchmarks.start'))
    ).toBeUndefined();
  });

  test('mobile takes the session-bound auto-routing write scope for custom router edits', () => {
    expect(kiloApiUtsProcedurePolicy(calls('mutation', 'autoRouting.deleteCustomRouter'))).toEqual({
      scope: KILO_API_UTS_SCOPES.autoRoutingWrite,
      allowedClients: ['kilo-cli', 'kilo-web', 'kilo-mobile'],
      requiresSession: true,
    });
  });

  test.each([
    'autoRouting.customRouterDecide',
    'autoRouting.customRouterEvalPlan',
    'autoRouting.customRouterEvalCase',
    'autoRouting.customRouterEvalResult',
  ])('%s narrows the write scope to CLI and web, denying mobile', path => {
    expect(kiloApiUtsProcedurePolicy(calls('mutation', path))).toEqual({
      scope: KILO_API_UTS_SCOPES.autoRoutingWrite,
      allowedClients: ['kilo-cli', 'kilo-web'],
      requiresSession: true,
    });
  });

  test('a settings write batched with an execution proxy denies mobile for the whole request', () => {
    expect(
      kiloApiUtsProcedurePolicy(
        calls('mutation', 'autoRouting.createCustomRouter', 'autoRouting.customRouterDecide')
      )
    ).toEqual({
      scope: KILO_API_UTS_SCOPES.autoRoutingWrite,
      allowedClients: ['kilo-cli', 'kilo-web'],
      requiresSession: true,
    });
  });

  test('an approved batch under one scope takes that scope', () => {
    expect(kiloApiUtsProcedurePolicy(calls('query', 'user.getMe', 'user.getBalance'))).toEqual({
      scope: KILO_API_UTS_SCOPES.profileRead,
      allowedClients: ['kilo-cli', 'kilo-mobile', 'kilo-extension', 'kilo-pi'],
    });
  });

  test('a batch of the two global model reads takes the MCP read scope with a session', () => {
    expect(
      kiloApiUtsProcedurePolicy(
        calls('query', 'models.preferred', 'models.providerNames'),
        KILO_API_MCP_READ_SCOPE
      )
    ).toEqual({ scope: KILO_API_MCP_READ_SCOPE, requiresSession: true });
  });

  test.each([
    ['beside an unlisted read', calls('query', 'models.preferred', 'models.selectorList')],
    ['beside a first-party read', calls('query', 'models.providerNames', 'user.getMe')],
  ])('a global model read %s needs more than one scope', (_label, info) => {
    expect(kiloApiUtsProcedurePolicy(info)).toBe(KILO_API_UTS_MIXED_SCOPES);
  });

  test('a mutation request never takes the MCP read scope', () => {
    expect(kiloApiUtsProcedurePolicy(calls('mutation', 'models.preferred'))).toBeUndefined();
  });

  test('delivery retirement needs a live delivery grant but cannot read notification settings', () => {
    expect(kiloApiUtsProcedurePolicy(calls('query', 'user.lookupDeliveryRegistrations'))).toEqual({
      scope: KILO_API_UTS_SCOPES.deliveryManage,
      allowedClients: ['kilo-mobile'],
      requiresSession: true,
    });
    expect(
      kiloApiUtsProcedurePolicy(
        calls('mutation', 'user.unregisterActivityToken', 'user.unregisterPushToken')
      )
    ).toEqual({
      scope: KILO_API_UTS_SCOPES.deliveryManage,
      allowedClients: ['kilo-mobile'],
      requiresSession: true,
    });
    expect(
      kiloApiUtsProcedurePolicy(calls('query', 'user.getNotificationPreferences'))
    ).toMatchObject({ scope: KILO_API_UTS_SCOPES.profileRead });
  });

  test('one ordinary read takes the target-bound call scope', () => {
    expect(
      kiloApiUtsProcedurePolicy(single('query', 'models.list'), KILO_API_MCP_CALL_SCOPE)
    ).toMatchObject({
      scope: KILO_API_MCP_CALL_SCOPE,
      target: 'models.list',
      requiresSession: true,
    });
  });

  const reviewId = '00000000-0000-4000-8000-000000000001';

  test.each([
    ['mutation', 'codeReviews.retrigger', { reviewId }, true],
    ['query', 'user.listDeviceSessions', undefined, false],
  ] as const)('%s %s takes the target-bound call scope', async (kind, path, input, acceptsOrg) => {
    const policy = kiloApiUtsProcedurePolicy(single(kind, path, input), KILO_API_MCP_CALL_SCOPE);
    expect(policy).toMatchObject({ scope: KILO_API_MCP_CALL_SCOPE, target: path });
    if (policy === undefined || !('scope' in policy)) throw new Error('Expected invoke policy');
    await expect(policy.acceptsOrganization?.(null)).resolves.toBe(true);
    const org = 'abcdefab-0000-4000-8000-000000000001';
    await expect(policy.acceptsOrganization?.(org)).resolves.toBe(acceptsOrg);
  });

  test.each([
    'publicReports.getLeaderboardModelProviderUsage',
    'publicReports.getLeaderboardModelUsage',
    'publicReports.getLeaderboardProviderRace',
    'publicReports.listOssSponsors',
    'marketplace.listAgents',
    'marketplace.listMcps',
    'marketplace.listModes',
    'marketplace.listPlugins',
    'marketplace.listSkills',
  ])('a signed organization can call the global public report %s', async path => {
    const policy = kiloApiUtsProcedurePolicy(single('query', path, {}), KILO_API_MCP_CALL_SCOPE);
    if (policy === undefined || !('scope' in policy)) throw new Error('Expected invoke policy');
    await expect(policy.acceptsOrganization?.(null)).resolves.toBe(true);
    await expect(
      policy.acceptsOrganization?.('abcdefab-0000-4000-8000-000000000001')
    ).resolves.toBe(true);
  });

  test.each([
    ['mutation', 'agentProfiles.create'],
    ['query', 'agentProfiles.list'],
    ['query', 'user.getContextBalance'],
    ['query', 'organizations.usageStats'],
  ] as const)('%s %s requires the signed organization in its input', async (kind, path) => {
    const organizationId = 'abcdefab-0000-4000-8000-000000000001';
    const missing = kiloApiUtsProcedurePolicy(single(kind, path, {}), KILO_API_MCP_CALL_SCOPE);
    if (missing === undefined || !('scope' in missing)) throw new Error('Expected invoke policy');
    await expect(missing.acceptsOrganization?.(organizationId)).resolves.toBe(false);

    const info = single(kind, path, { organizationId: organizationId.toUpperCase() });
    const policy = kiloApiUtsProcedurePolicy(info, KILO_API_MCP_CALL_SCOPE);
    if (policy === undefined || !('scope' in policy)) throw new Error('Expected invoke policy');
    await expect(policy.acceptsOrganization?.(null)).resolves.toBe(false);
    await expect(policy.acceptsOrganization?.(organizationId)).resolves.toBe(true);
    await expect(
      policy.acceptsOrganization?.('abcdefab-0000-4000-8000-000000000002')
    ).resolves.toBe(false);
  });

  test.each([
    ['mutation', 'cliSessions.create', 'organization_id', null],
    ['query', 'usageAnalytics.resolveOrgUsers', 'organizationIds', []],
  ] as const)('%s %s enforces its organization selector', async (kind, path, selector, empty) => {
    const org = 'abcdefab-0000-4000-8000-000000000001';
    const otherOrg = 'abcdefab-0000-4000-8000-000000000002';
    const matching = selector === 'organizationIds' ? [org.toUpperCase()] : org.toUpperCase();
    const mismatched = selector === 'organizationIds' ? [org, otherOrg] : otherOrg;
    for (const [value, personalAllowed, orgAllowed] of [
      [empty, true, false],
      [matching, false, true],
      [mismatched, false, false],
    ] as const) {
      const info = single(kind, path, { [selector]: value });
      const policy = kiloApiUtsProcedurePolicy(info, KILO_API_MCP_CALL_SCOPE);
      if (policy === undefined || !('scope' in policy)) throw new Error('Expected invoke policy');
      await expect(policy.acceptsOrganization?.(null)).resolves.toBe(personalAllowed);
      await expect(policy.acceptsOrganization?.(org)).resolves.toBe(orgAllowed);
    }
  });

  test.each(['requestLogs.list', 'organizations.requestLogs.list'])(
    '%s accepts the POST query transport used by MCP',
    path => {
      const info = single('query', path, {}, { method: 'POST' });
      expect(kiloApiUtsProcedurePolicy(info, KILO_API_MCP_CALL_SCOPE)).toMatchObject({
        scope: KILO_API_MCP_CALL_SCOPE,
        target: path,
      });
    }
  );

  test.each([
    ['two first-party scopes', calls('query', 'user.getMe', 'organizations.list')],
    [
      'an unlisted procedure beside a listed one',
      calls('query', 'user.getMe', 'user.getPaidCreditPolicy'),
    ],
    ['a global model read beside a listed one', calls('query', 'models.preferred', 'user.getMe')],
  ])('%s is mixed', (_label, info) => {
    expect(kiloApiUtsProcedurePolicy(info)).toBe(KILO_API_UTS_MIXED_SCOPES);
  });

  test('an explicit one-entry batch never takes the call scope', () => {
    expect(
      kiloApiUtsProcedurePolicy(
        { ...single('query', 'models.list'), isBatchCall: true },
        KILO_API_MCP_CALL_SCOPE
      )
    ).toBeUndefined();
  });

  test.each([
    ['a method override', { methodOverride: 'GET' }],
    ['a raw method that is not the procedure kind', { method: 'POST' }],
    ['a kind the router leaf does not have', { type: 'mutation' as const }],
  ])('%s keeps the legacy bearer only', (_label, overrides) => {
    expect(
      kiloApiUtsProcedurePolicy(
        { ...single('query', 'models.list'), ...overrides },
        KILO_API_MCP_CALL_SCOPE
      )
    ).toBeUndefined();
  });

  test.each([
    ['unlisted procedures', calls('query', 'user.getPaidCreditPolicy', 'admin.users.list')],
    ['an undeclared model query', calls('query', 'models.selectorList')],
    ['no procedure', calls('query')],
    ['no request info', undefined],
  ])('%s keep the legacy bearer only', (_label, info) => {
    expect(kiloApiUtsProcedurePolicy(info)).toBeUndefined();
  });

  test.each([
    ['a debug procedure', single('query', 'debug.badInputError')],
    ['an internal procedure', single('query', 'admin.users.list')],
    ['a native-only procedure', single('mutation', 'cloudEnvironments.setupRuns.publish', {})],
    ['a staff-guarded non-admin path', single('query', 'organizations.seatPurchases')],
    [
      'a paid procedure withheld from the MCP catalog',
      single('mutation', 'autoRouting.customRouterDecide', {}),
    ],
    [
      'a billed grading procedure withheld from the MCP catalog',
      single('mutation', 'autoRouting.customRouterEvalResult', {}),
    ],
    [
      'unlisted procedures',
      {
        type: 'query' as const,
        method: 'GET' as const,
        isBatchCall: false,
        methodOverride: null,
        calls: [{ path: 'user.listDeviceSessions' }, { path: 'admin.users.list' }],
      },
    ],
    ['a non-query invocation of a global model read', calls('mutation', 'models.preferred')],
    ['unlisted procedures', calls('query', 'user.listDeviceSessions', 'admin.users.list')],
    ['an unknown procedure', single('query', 'models.newQuery')],
    ['no procedure', calls('query')],
    ['no request info', undefined],
  ])('a call token on %s keeps the legacy bearer only', (_label, info) => {
    expect(kiloApiUtsProcedurePolicy(info, KILO_API_MCP_CALL_SCOPE)).toBeUndefined();
  });

  test('a delegated MCP read token on an unlisted request is verified, then refused', () => {
    expect(
      kiloApiUtsProcedurePolicy(calls('query', 'models.selectorList'), KILO_API_MCP_READ_SCOPE)
    ).toEqual({
      scope: KILO_API_MCP_READ_SCOPE,
      requiresSession: true,
      refuseVerified: true,
    });
    expect(
      kiloApiUtsProcedurePolicy(
        calls('query', 'models.selectorList'),
        KILO_API_UTS_SCOPES.profileRead
      )
    ).toBeUndefined();
  });

  test('a path that only resembles an approved one is unlisted', () => {
    expect(kiloApiUtsProcedurePolicy(calls('query', 'toString'))).toBeUndefined();
    expect(kiloApiUtsProcedurePolicy(calls('query', 'user.getMe.extra'))).toBeUndefined();
  });

  test('the organization pending read is admitted only by its dedicated policy', () => {
    const path = ORG_PENDING_INTERACTIONS_PROCEDURE;
    expect(kiloApiUtsProcedurePolicy(calls('query', path))).toBeUndefined();
    expect(
      kiloApiUtsProcedurePolicy(
        calls('query', path),
        KILO_API_UTS_SCOPES.cloudAgentPendingInteractionsRead
      )
    ).toBeUndefined();
    expect(
      kiloApiUtsProcedurePolicy(calls('query', path), KILO_API_MCP_ORG_PENDING_INTERACTIONS_SCOPE)
    ).toBeUndefined();
    expect(kiloApiUtsProcedurePolicy(calls('query', path, 'user.getMe'))).toBe(
      KILO_API_UTS_MIXED_SCOPES
    );
  });

  test('a call token prefers its target even for a listed procedure', () => {
    expect(
      kiloApiUtsProcedurePolicy(single('query', 'user.getMe'), KILO_API_MCP_CALL_SCOPE)
    ).toMatchObject({
      scope: KILO_API_MCP_CALL_SCOPE,
      target: 'user.getMe',
      requiresSession: true,
    });
  });

  test('a legacy bearer keeps an unlisted procedure out of the call scope', () => {
    expect(kiloApiUtsProcedurePolicy(single('query', 'models.selectorList'), null)).toBeUndefined();
  });

  test('a legacy bearer keeps a listed procedure on its own scope', () => {
    expect(kiloApiUtsProcedurePolicy(single('query', 'user.getMe'), null)).toEqual({
      scope: KILO_API_UTS_SCOPES.profileRead,
      allowedClients: ['kilo-cli', 'kilo-mobile', 'kilo-extension', 'kilo-pi'],
    });
  });

  test.each([
    'activeSessions.list',
    'activeSessions.listInstances',
    'cliSessionsV2.list',
    'cliSessionsV2.search',
    'cliSessionsV2.get',
    'cliSessionsV2.getPreviewStatus',
    'cliSessionsV2.getShareIdentity',
    'cliSessionsV2.getWithRuntimeState',
    'cliSessionsV2.getSessionDiff',
    'cliSessionsV2.getSessionMessages',
    'cliSessionsV2.getSessionMessagesPage',
    'cloudAgentNext.getSession',
    'organizations.cloudAgentNext.getSession',
  ])('%s takes the Cloud Agent read scope', path => {
    expect(kiloApiUtsProcedurePolicy(calls('query', path))).toEqual({
      scope: KILO_API_UTS_SCOPES.cloudAgentSessionsRead,
      allowedClients: ['kilo-extension', 'kilo-mobile', 'kilo-cli'],
      requiresSession: true,
    });
  });

  test.each([
    'activeSessions.createWebTicket',
    'cliSessionsV2.deleteWorktree',
    'cloudAgentNext.prepareSession',
    'cloudAgentNext.initiateFromPreparedSession',
    'cloudAgentNext.sendMessage',
    'cloudAgentNext.answerQuestion',
    'cloudAgentNext.answerPermission',
    'cloudAgentNext.interruptSession',
    'cloudAgentNext.rejectQuestion',
    'organizations.cloudAgentNext.prepareSession',
    'organizations.cloudAgentNext.initiateFromPreparedSession',
    'organizations.cloudAgentNext.sendMessage',
    'organizations.cloudAgentNext.answerQuestion',
    'organizations.cloudAgentNext.answerPermission',
    'organizations.cloudAgentNext.interruptSession',
    'organizations.cloudAgentNext.rejectQuestion',
  ])('%s takes the Cloud Agent write scope', path => {
    expect(kiloApiUtsProcedurePolicy(calls('mutation', path))).toEqual({
      scope: KILO_API_UTS_SCOPES.cloudAgentSessionsWrite,
      allowedClients: ['kilo-extension', 'kilo-mobile'],
      requiresSession: true,
    });
  });

  test('the personal and organization history pages hydrate under their own scopes', () => {
    expect(
      kiloApiUtsProcedurePolicy(calls('query', 'cloudAgentNext.getSessionMessagesPage'))
    ).toEqual({
      scope: KILO_API_UTS_SCOPES.cloudAgentSessionHistoryHydrate,
      allowedClients: ['kilo-mobile', 'kilo-extension'],
      requiresSession: true,
    });
    expect(
      kiloApiUtsProcedurePolicy(
        calls('query', 'organizations.cloudAgentNext.getSessionMessagesPage')
      )
    ).toEqual({
      scope: KILO_API_UTS_SCOPES.cloudAgentOrgSessionHistoryHydrate,
      allowedClients: ['kilo-mobile', 'kilo-extension'],
      requiresSession: true,
    });
  });

  test('an organization history page binds a signed organization', () => {
    const organizationId = crypto.randomUUID();
    expect(
      kiloApiUtsProcedurePolicy(
        calls('query', 'organizations.cloudAgentNext.getSessionMessagesPage'),
        null,
        organizationId
      )
    ).toEqual({
      scope: KILO_API_UTS_SCOPES.cloudAgentOrgSessionHistoryHydrate,
      allowedClients: ['kilo-mobile', 'kilo-extension'],
      requiresSession: true,
      organizationId,
    });
  });

  test('two Cloud Agent reads share the read scope', () => {
    expect(
      kiloApiUtsProcedurePolicy(calls('query', 'activeSessions.list', 'cloudAgentNext.getSession'))
    ).toEqual({
      scope: KILO_API_UTS_SCOPES.cloudAgentSessionsRead,
      allowedClients: ['kilo-extension', 'kilo-mobile', 'kilo-cli'],
      requiresSession: true,
    });
  });

  test('a Cloud Agent read with a Cloud Agent write is mixed', () => {
    expect(
      kiloApiUtsProcedurePolicy(
        calls('query', 'cloudAgentNext.getSession', 'cloudAgentNext.sendMessage')
      )
    ).toBe(KILO_API_UTS_MIXED_SCOPES);
  });

  test('another Cloud Agent procedure keeps the legacy bearer only', () => {
    expect(
      kiloApiUtsProcedurePolicy(calls('mutation', 'cloudAgentNext.reportTerminalClientFailure'))
    ).toBeUndefined();
  });

  test('personal workspace artifact procedures take the Cloud Agent session scopes', () => {
    for (const path of [
      'cloudAgentNext.listWorkspaceArtifacts',
      'cloudAgentNext.getWorkspaceArtifactDownloadUrl',
    ] as const) {
      const scope = KILO_API_UTS_SCOPES.cloudAgentSessionsRead;
      expect(KILO_API_UTS_PROCEDURE_SCOPES[path]).toBe(scope);
      expect(kiloApiUtsProcedurePolicy(calls('query', path))).toEqual({
        scope,
        allowedClients: utsScopeEntry(scope)?.allowedClients,
        requiresSession: true,
      });
    }
    const writeScope = KILO_API_UTS_SCOPES.cloudAgentSessionsWrite;
    expect(KILO_API_UTS_PROCEDURE_SCOPES['cloudAgentNext.deleteWorkspaceArtifact']).toBe(
      writeScope
    );
    expect(
      kiloApiUtsProcedurePolicy(calls('mutation', 'cloudAgentNext.deleteWorkspaceArtifact'))
    ).toEqual({
      scope: writeScope,
      allowedClients: utsScopeEntry(writeScope)?.allowedClients,
      requiresSession: true,
    });
  });

  test('organization workspace artifact procedures bind the signed organization', () => {
    const organizationId = crypto.randomUUID();
    for (const path of [
      'organizations.cloudAgentNext.listWorkspaceArtifacts',
      'organizations.cloudAgentNext.getWorkspaceArtifactDownloadUrl',
    ] as const) {
      const scope = KILO_API_UTS_SCOPES.cloudAgentSessionsRead;
      expect(KILO_API_UTS_PROCEDURE_SCOPES[path]).toBe(scope);
      expect(kiloApiUtsProcedurePolicy(calls('query', path), null, organizationId)).toEqual({
        scope,
        allowedClients: utsScopeEntry(scope)?.allowedClients,
        requiresSession: true,
        organizationId,
      });
    }
    const writeScope = KILO_API_UTS_SCOPES.cloudAgentSessionsWrite;
    expect(
      KILO_API_UTS_PROCEDURE_SCOPES['organizations.cloudAgentNext.deleteWorkspaceArtifact']
    ).toBe(writeScope);
    expect(
      kiloApiUtsProcedurePolicy(
        calls('mutation', 'organizations.cloudAgentNext.deleteWorkspaceArtifact'),
        null,
        organizationId
      )
    ).toEqual({
      scope: writeScope,
      allowedClients: utsScopeEntry(writeScope)?.allowedClients,
      requiresSession: true,
      organizationId,
    });
  });

  test('a signed organization selects only a target-bound Cloud Agent procedure', () => {
    const organizationId = crypto.randomUUID();
    expect(
      kiloApiUtsProcedurePolicy(
        calls('query', 'organizations.cloudAgentNext.getSession'),
        null,
        organizationId
      )
    ).toEqual({
      scope: KILO_API_UTS_SCOPES.cloudAgentSessionsRead,
      allowedClients: ['kilo-extension', 'kilo-mobile', 'kilo-cli'],
      requiresSession: true,
      organizationId,
    });
    expect(
      kiloApiUtsProcedurePolicy(calls('query', 'organizations.list'), null, organizationId)
    ).toMatchObject({ scope: KILO_API_UTS_SCOPES.organizationsRead });
    expect(
      kiloApiUtsProcedurePolicy(
        calls('mutation', 'organizations.cloudAgentNext.sendMessage'),
        null,
        organizationId
      )
    ).toMatchObject({ scope: KILO_API_UTS_SCOPES.cloudAgentSessionsWrite, organizationId });
  });

  test('organization creation takes the account-only scope and never an organization', () => {
    expect(
      kiloApiUtsProcedurePolicy(
        calls('mutation', 'organizations.create'),
        null,
        crypto.randomUUID()
      )
    ).toEqual({
      scope: KILO_API_UTS_SCOPES.organizationsCreate,
      allowedClients: ['kilo-mobile'],
      requiresSession: true,
    });
  });

  test('an organization settings write binds the signed organization and keeps the CLI out', () => {
    const organizationId = crypto.randomUUID();
    expect(
      kiloApiUtsProcedurePolicy(calls('mutation', 'organizations.update'), null, organizationId)
    ).toEqual({
      scope: KILO_API_UTS_SCOPES.organizationsWrite,
      allowedClients: ['kilo-web', 'kilo-mobile'],
      requiresSession: true,
      organizationId,
    });
    expect(kiloApiUtsProcedurePolicy(calls('mutation', 'organizations.update'))).toEqual({
      scope: KILO_API_UTS_SCOPES.organizationsWrite,
      allowedClients: ['kilo-web', 'kilo-mobile'],
      requiresSession: true,
    });
  });

  test('an organization-bound declaration binds the verified tenant', () => {
    const path = 'organizations.cloudAgentNext.getSandboxStatus';
    const organizationId = crypto.randomUUID();
    const policy = kiloApiUtsProcedurePolicy(
      calls('query', path),
      KILO_API_UTS_SCOPES.cloudAgentSessionsRead,
      organizationId
    );
    expect(policy).toMatchObject({
      scope: KILO_API_UTS_SCOPES.cloudAgentSessionsRead,
      organizationId,
    });
  });

  test.each([
    ['query', 'autoRouting.listCustomRouters', KILO_API_UTS_SCOPES.autoRoutingRead],
    ['query', 'autoRouting.getCustomRouter', KILO_API_UTS_SCOPES.autoRoutingRead],
    ['query', 'autoRouting.getMode', KILO_API_UTS_SCOPES.autoRoutingRead],
    ['query', 'autoRouting.getPlatformMeasurements', KILO_API_UTS_SCOPES.autoRoutingRead],
    ['mutation', 'autoRouting.createCustomRouter', KILO_API_UTS_SCOPES.autoRoutingWrite],
    ['mutation', 'autoRouting.updateCustomRouter', KILO_API_UTS_SCOPES.autoRoutingWrite],
    ['mutation', 'autoRouting.deleteCustomRouter', KILO_API_UTS_SCOPES.autoRoutingWrite],
    ['mutation', 'autoRouting.registerClientEntry', KILO_API_UTS_SCOPES.autoRoutingWrite],
    ['mutation', 'autoRouting.removeClientEntry', KILO_API_UTS_SCOPES.autoRoutingWrite],
    ['mutation', 'autoRouting.setMode', KILO_API_UTS_SCOPES.autoRoutingWrite],
    ['mutation', 'autoRouting.customRouterDecide', KILO_API_UTS_SCOPES.autoRoutingWrite],
    ['mutation', 'autoRouting.customRouterEvalPlan', KILO_API_UTS_SCOPES.autoRoutingWrite],
    ['mutation', 'autoRouting.customRouterEvalCase', KILO_API_UTS_SCOPES.autoRoutingWrite],
    ['mutation', 'autoRouting.customRouterEvalResult', KILO_API_UTS_SCOPES.autoRoutingWrite],
  ] as const)('%s %s binds the verified tenant', (kind, path, scope) => {
    const organizationId = crypto.randomUUID();
    expect(kiloApiUtsProcedurePolicy(calls(kind, path), null, organizationId)).toMatchObject({
      scope,
      organizationId,
    });
  });

  test('a personal procedure keeps no organization, so the gate refuses a signed one', () => {
    expect(
      kiloApiUtsProcedurePolicy(
        calls('query', 'cloudAgentNext.getSession'),
        null,
        crypto.randomUUID()
      )
    ).toEqual({
      scope: KILO_API_UTS_SCOPES.cloudAgentSessionsRead,
      allowedClients: ['kilo-extension', 'kilo-mobile', 'kilo-cli'],
      requiresSession: true,
    });
    expect(
      kiloApiUtsProcedurePolicy(
        calls('query', 'organizations.cloudAgentNext.getSession', 'cloudAgentNext.getSession'),
        null,
        crypto.randomUUID()
      )
    ).toEqual({
      scope: KILO_API_UTS_SCOPES.cloudAgentSessionsRead,
      allowedClients: ['kilo-extension', 'kilo-mobile', 'kilo-cli'],
      requiresSession: true,
    });
  });

  test('a personal token selects no organization for an organization procedure', () => {
    expect(
      kiloApiUtsProcedurePolicy(calls('query', 'organizations.cloudAgentNext.getSession'))
    ).toEqual({
      scope: KILO_API_UTS_SCOPES.cloudAgentSessionsRead,
      allowedClients: ['kilo-extension', 'kilo-mobile', 'kilo-cli'],
      requiresSession: true,
    });
  });
});

describe('utsSignedOrganizationId', () => {
  const header = Buffer.from(JSON.stringify({ alg: 'EdDSA', typ: 'at+jwt' })).toString('base64url');
  const bearer = (claims: { scope?: string; org?: string }) =>
    `Bearer ${header}.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.signature`;

  test.each(['list', 'getPreviewStatus', 'getSessionMessages', 'getSessionDiff'])(
    'CLI session %s binds a signed organization and leaves a personal token unbound',
    async procedure => {
      const org = crypto.randomUUID();
      const scope = KILO_API_UTS_SCOPES.cloudAgentSessionsRead;
      const request = calls('query', `cliSessionsV2.${procedure}`);
      const personal = {
        scope,
        allowedClients: ['kilo-extension', 'kilo-mobile', 'kilo-cli'],
        requiresSession: true,
      };
      await expect(kiloApiUtsRequestPolicy(request, bearer({ scope, org }))).resolves.toEqual({
        ...personal,
        organizationId: org,
      });
      await expect(kiloApiUtsRequestPolicy(request, bearer({ scope }))).resolves.toEqual(personal);
    }
  );

  test('reads the canonical signed organization from a UTS bearer only', async () => {
    const organizationId = crypto.randomUUID();
    expect(await utsSignedOrganizationId(bearer({ org: organizationId.toUpperCase() }))).toBe(
      organizationId
    );
    expect(await utsSignedOrganizationId(bearer({}))).toBeUndefined();
    expect(await utsSignedOrganizationId('Bearer not-a-jwt')).toBeUndefined();
    expect(await utsSignedOrganizationId(null)).toBeUndefined();
  });

  test.each([
    ['modelPreferences.get', 'query', 'kilo-api:models.read'],
    ['modelPreferences.setLastSelected', 'mutation', 'kilo-api:model-preferences.write'],
    ['modelPreferences.clearLastSelected', 'mutation', 'kilo-api:model-preferences.write'],
    ['modelPreferences.addFavorite', 'mutation', 'kilo-api:model-preferences.write'],
    ['modelPreferences.removeFavorite', 'mutation', 'kilo-api:model-preferences.write'],
    ['modelPreferences.setFavorites', 'mutation', 'kilo-api:model-preferences.write'],
  ] as const)('%s takes %s', (path, type, scope) => {
    expect(KILO_API_UTS_PROCEDURE_SCOPES[path]).toBe(scope);
    expect(kiloApiUtsProcedurePolicy(calls(type, path))).toEqual({
      scope,
      allowedClients: ['kilo-extension', 'kilo-mobile'],
      requiresSession: true,
    });
  });

  test('the model preference writes share one scope in a batch', () => {
    expect(
      kiloApiUtsProcedurePolicy(
        calls('mutation', 'modelPreferences.setLastSelected', 'modelPreferences.addFavorite')
      )
    ).toEqual({
      scope: 'kilo-api:model-preferences.write',
      allowedClients: ['kilo-extension', 'kilo-mobile'],
      requiresSession: true,
    });
  });

  test('a model preference read beside a write needs two scopes', () => {
    expect(
      kiloApiUtsProcedurePolicy(
        calls('query', 'modelPreferences.get', 'modelPreferences.addFavorite')
      )
    ).toBe(KILO_API_UTS_MIXED_SCOPES);
  });
});

describe('repository inventory authorization', () => {
  test.each([
    'cloudAgentNext.listGitHubRepositories',
    'organizations.cloudAgentNext.listGitHubRepositories',
  ])('%s keeps accepting the Cloud Agent session grants issued before the split', path => {
    const info = calls('query', path);
    expect(kiloApiUtsProcedurePolicy(info)).toMatchObject({
      scope: KILO_API_UTS_SCOPES.hostedRepositoriesRead,
    });
    expect(
      kiloApiUtsProcedurePolicy(info, KILO_API_UTS_SCOPES.cloudAgentSessionsRead)
    ).toMatchObject({ scope: KILO_API_UTS_SCOPES.cloudAgentSessionsRead });
  });

  test('organization hosted workspace repository listing declares no UTS scope', () => {
    const path = 'organizations.cloudAgentNext.listHostedWorkspaceRepositories';
    // The handler forwards a control token to cloud-agent-next, whose kilo-api gate does not
    // admit hosted repository reads, so a UTS procedure scope would admit callers it rejects.
    expect(KILO_API_UTS_PROCEDURE_SCOPES[path]).toBeUndefined();
    expect(kiloApiUtsProcedurePolicy(calls('query', path))).toBeUndefined();
    expect(
      kiloApiUtsProcedurePolicy(calls('query', path), KILO_API_UTS_SCOPES.hostedRepositoriesRead)
    ).toBeUndefined();
  });
});

describe('published OpenAPI procedures', () => {
  test.each(publicTrpcOpenApiProcedures.map(procedure => procedure.procedurePath))(
    '%s declares a UTS procedure scope',
    path => {
      expect(KILO_API_UTS_PROCEDURE_SCOPES[path]).toBeDefined();
    }
  );

  test('organizations.members.listPublic requires organizations.read', () => {
    const scope = KILO_API_UTS_SCOPES.organizationsRead;
    expect(kiloApiUtsProcedurePolicy(calls('query', 'organizations.members.listPublic'))).toEqual({
      scope,
      allowedClients: utsScopeEntry(scope)?.allowedClients,
    });
  });
});

describe('mobile organization usage-details and Kilo Pass procedures', () => {
  const signedOrganizationId = '11111111-1111-4111-8111-111111111111';

  test.each([
    ['organizations.usageDetails.getFeatureAdoption', KILO_API_UTS_SCOPES.organizationsRead],
    ['organizations.usageDetails.getAIAdoptionTimeseries', KILO_API_UTS_SCOPES.organizationsRead],
  ] as const)('%s takes organizations.read bound to the signed organization', (path, scope) => {
    expect(utsScopeEntry(scope)?.allowedClients).toContain('kilo-mobile');
    expect(KILO_API_UTS_PROCEDURE_SCOPES[path]).toBe(scope);
    expect(kiloApiUtsProcedurePolicy(calls('query', path), null, signedOrganizationId)).toEqual({
      scope,
      allowedClients: utsScopeEntry(scope)?.allowedClients,
      organizationId: signedOrganizationId,
    });
    // A personal grant carries no signed organization and reaches the procedure's own
    // membership check without an organization claim in the policy.
    expect(kiloApiUtsProcedurePolicy(calls('query', path))).toEqual({
      scope,
      allowedClients: utsScopeEntry(scope)?.allowedClients,
    });
  });

  test('organizations.kiloPass.detail takes organizations.billing.read like summary', () => {
    const scope = KILO_API_UTS_SCOPES.organizationsBillingRead;
    expect(utsScopeEntry(scope)?.allowedClients).toContain('kilo-mobile');
    expect(KILO_API_UTS_PROCEDURE_SCOPES['organizations.kiloPass.detail']).toBe(scope);
    expect(KILO_API_UTS_PROCEDURE_SCOPES['organizations.kiloPass.summary']).toBe(scope);
    expect(kiloApiUtsProcedurePolicy(calls('query', 'organizations.kiloPass.detail'))).toEqual({
      scope,
      allowedClients: utsScopeEntry(scope)?.allowedClients,
      requiresSession: true,
    });
    // detail is not target-bound (matching summary), so a signed organization adds no
    // policy claim; the billing-role middleware still compares any signed target.
    expect(
      kiloApiUtsProcedurePolicy(
        calls('query', 'organizations.kiloPass.detail'),
        null,
        signedOrganizationId
      )
    ).toEqual({
      scope,
      allowedClients: utsScopeEntry(scope)?.allowedClients,
      requiresSession: true,
    });
  });

  test.each([
    'organizations.kiloPass.cancel',
    'organizations.kiloPass.resume',
    'organizations.kiloPass.retryRun',
  ] as const)('%s takes organizations.billing.write bound to the signed organization', path => {
    const scope = KILO_API_UTS_SCOPES.organizationsBillingWrite;
    expect(utsScopeEntry(scope)?.allowedClients).toContain('kilo-mobile');
    expect(KILO_API_UTS_PROCEDURE_SCOPES[path]).toBe(scope);
    expect(kiloApiUtsProcedurePolicy(calls('mutation', path), null, signedOrganizationId)).toEqual({
      scope,
      allowedClients: utsScopeEntry(scope)?.allowedClients,
      requiresSession: true,
      organizationId: signedOrganizationId,
    });
  });

  test('a Kilo Pass read batched with a write needs more than one scope', () => {
    expect(
      kiloApiUtsProcedurePolicy(
        calls('mutation', 'organizations.kiloPass.detail', 'organizations.kiloPass.cancel')
      )
    ).toBe(KILO_API_UTS_MIXED_SCOPES);
  });

  test('organizations.usageDetails.getRecommendations takes organizations.read bound to the signed organization', () => {
    const scope = KILO_API_UTS_SCOPES.organizationsRead;
    const path = 'organizations.usageDetails.getRecommendations';
    expect(utsScopeEntry(scope)?.allowedClients).toContain('kilo-mobile');
    expect(KILO_API_UTS_PROCEDURE_SCOPES[path]).toBe(scope);
    expect(kiloApiUtsProcedurePolicy(calls('query', path), null, signedOrganizationId)).toEqual({
      scope,
      allowedClients: utsScopeEntry(scope)?.allowedClients,
      organizationId: signedOrganizationId,
    });
    expect(kiloApiUtsProcedurePolicy(calls('query', path))).toEqual({
      scope,
      allowedClients: utsScopeEntry(scope)?.allowedClients,
    });
  });

  test.each([
    'organizations.usageDetails.dismissRecommendation',
    'organizations.usageDetails.restoreRecommendation',
  ] as const)('%s takes organizations.write bound to the signed organization', path => {
    const scope = KILO_API_UTS_SCOPES.organizationsWrite;
    expect(utsScopeEntry(scope)?.allowedClients).toContain('kilo-mobile');
    expect(KILO_API_UTS_PROCEDURE_SCOPES[path]).toBe(scope);
    expect(kiloApiUtsProcedurePolicy(calls('mutation', path), null, signedOrganizationId)).toEqual({
      scope,
      allowedClients: ['kilo-web', 'kilo-mobile'],
      requiresSession: true,
      organizationId: signedOrganizationId,
    });
  });

  test('usage-details procedures without a scope stay unlisted for UTS', () => {
    expect(KILO_API_UTS_PROCEDURE_SCOPES['organizations.kiloPass.createCheckout']).toBeUndefined();
    expect(
      kiloApiUtsProcedurePolicy(calls('query', 'organizations.kiloPass.createCheckout'))
    ).toBeUndefined();
  });
});

describe('policy table against the router', () => {
  const leaves = new Map(collectCatalogLeaves(rootRouter).map(leaf => [leaf.path, leaf]));
  test.each(Object.entries(FIRST_PARTY_UTS_PROCEDURES))(
    '%s has declarations and can obtain their scopes',
    (client, scopes) => {
      for (const [scope, paths] of Object.entries(scopes)) {
        expect(utsScopeEntry(scope)?.allowedClients).toContain(client);
        expect(paths.filter(path => KILO_API_UTS_PROCEDURE_SCOPES[path] !== scope)).toEqual([]);
      }
    }
  );

  test.each(UTS_SCOPE_SAMPLES)('%s is an ordinary first-party grant', (scope, path) => {
    expect(utsScopeEntry(scope)).toMatchObject({
      audience: 'kilo-api',
      issuance: 'grant',
      patEligible: false,
      thirdPartySafe: false,
    });
    expect(KILO_API_UTS_PROCEDURE_SCOPES[path]).toBe(scope);
  });

  test('agentBriefing.open is a write mutation withheld from the MCP catalog', () => {
    expect(leaves.get('agentBriefing.open')).toMatchObject({
      type: 'mutation',
      mcpExcluded: true,
    });
    expect(KILO_API_UTS_PROCEDURE_SCOPES['agentBriefing.open']).toBe(
      KILO_API_UTS_SCOPES.agentBriefingWrite
    );
    expect(leaves.get('agentBriefing.get')).toMatchObject({ type: 'query' });
    expect(leaves.get('agentBriefing.get')?.mcpExcluded).toBeUndefined();
    expect(KILO_API_UTS_PROCEDURE_SCOPES['agentBriefing.get']).toBe(
      KILO_API_UTS_SCOPES.agentBriefingRead
    );
    expect(leaves.get('agentBriefing.read')).toMatchObject({ type: 'mutation' });
    expect(KILO_API_UTS_PROCEDURE_SCOPES['agentBriefing.read']).toBe(
      KILO_API_UTS_SCOPES.agentBriefingWrite
    );
  });

  test('getPreviewStatus is a narrow query withheld from the MCP catalog', () => {
    expect(leaves.get('cliSessionsV2.getPreviewStatus')).toMatchObject({
      type: 'query',
      mcpExcluded: true,
    });
    expect(KILO_API_UTS_PROCEDURE_SCOPES['cliSessionsV2.getPreviewStatus']).toBe(
      KILO_API_UTS_SCOPES.cloudAgentSessionsRead
    );
  });

  test('getShareIdentity is a narrow query withheld from the MCP catalog', () => {
    expect(leaves.get('cliSessionsV2.getShareIdentity')).toMatchObject({
      type: 'query',
      mcpExcluded: true,
    });
    expect(KILO_API_UTS_PROCEDURE_SCOPES['cliSessionsV2.getShareIdentity']).toBe(
      KILO_API_UTS_SCOPES.cloudAgentSessionsRead
    );
  });

  test('agentBriefing.summaryStatus is a narrow query withheld from the MCP catalog', () => {
    expect(leaves.get('agentBriefing.summaryStatus')).toMatchObject({
      type: 'query',
      mcpExcluded: true,
    });
    expect(KILO_API_UTS_PROCEDURE_SCOPES['agentBriefing.summaryStatus']).toBe(
      KILO_API_UTS_SCOPES.agentBriefingRead
    );
  });

  test.each([
    'securityAgent.getAnalysisCapacity',
    'organizations.securityAgent.getAnalysisCapacity',
  ])('%s is a narrow query withheld from the MCP catalog', path => {
    expect(leaves.get(path)).toMatchObject({
      type: 'query',
      mcpExcluded: true,
    });
    expect(KILO_API_UTS_PROCEDURE_SCOPES[path]).toBe(KILO_API_UTS_SCOPES.securityAgentRead);
  });

  test('only the two consented global queries accept the delegated read scope', () => {
    const permitted = [...leaves.values()].filter(leaf => {
      if (leaf.type !== 'query') return false;
      const policy = kiloApiUtsProcedurePolicy(calls('query', leaf.path), KILO_API_MCP_READ_SCOPE);
      return (
        policy !== undefined &&
        'scope' in policy &&
        policy.scope === KILO_API_MCP_READ_SCOPE &&
        !policy.refuseVerified
      );
    });
    expect(permitted.map(leaf => leaf.path).sort()).toEqual(
      Object.keys(MCP_DELEGATED_READ_PATHS).sort()
    );
    expect(permitted.map(leaf => leaf.path).sort()).toEqual([
      'models.preferred',
      'models.providerNames',
    ]);
    for (const leaf of permitted) expect(leaf.inputs).toEqual([]);
    expect(KILO_API_UTS_PROCEDURE_SCOPES['models.providerNames']).toBe(
      KILO_API_UTS_SCOPES.modelsRead
    );
    // The mobile detail sheets read the same global catalog under the same
    // scope as `models.list`, but the whole-catalog payload stays out of the
    // delegated MCP reads above.
    expect(KILO_API_UTS_PROCEDURE_SCOPES['models.byProvider']).toBe(KILO_API_UTS_SCOPES.modelsRead);
    expect(kiloApiUtsProcedurePolicy(calls('query', 'models.byProvider'))).toEqual({
      scope: KILO_API_UTS_SCOPES.modelsRead,
      allowedClients: ['kilo-extension', 'kilo-mobile'],
      requiresSession: true,
    });
    // The delegated allowlist is the sole source of the MCP-read admission: the router metadata
    // must not declare `models.preferred` as a first-party procedure scope.
    expect(KILO_API_UTS_PROCEDURE_SCOPES['models.preferred']).toBeUndefined();
  });

  test('the issuer and Web refuse every guarded catalog row', () => {
    const catalog = z
      .record(
        z.string(),
        z.object({
          kind: z.enum(['query', 'mutation']),
          admin: z.boolean().optional(),
          debug: z.boolean().optional(),
        })
      )
      .parse(JSON.parse(readFileSync(CATALOG_JSON_PATH, 'utf8')));
    for (const [path, { kind, admin, debug }] of Object.entries(catalog)) {
      if (admin !== true && debug !== true) continue;
      expect(isGuardedMcpTarget(path)).toBe(true);
      const policy = kiloApiUtsProcedurePolicy(single(kind, path), KILO_API_MCP_CALL_SCOPE);
      expect(policy).toBeUndefined();
    }
  });
});

describe('extension procedure contract', () => {
  type ExtensionProcedure = {
    _def: {
      meta?: {
        uts?: string;
        utsAlternate?: string;
        utsOrganizationBound?: boolean;
      };
    };
  };
  const routerProcedures = rootRouter._def.procedures as unknown as Record<
    string,
    ExtensionProcedure | undefined
  >;
  const namespaces = [
    'activeSessions.',
    'cliSessionsV2.',
    'modelPreferences.',
    'cloudAgentNext.',
    'organizations.cloudAgentNext.',
  ];
  const extensionScopes = new Set<string>(KILO_EXTENSION_TRPC_SCOPES);

  test.each(Object.entries(KILO_EXTENSION_TRPC_PROCEDURES))(
    '%s matches the live router metadata',
    (path, expected) => {
      expect(Object.hasOwn(routerProcedures, path)).toBe(true);
      const meta = routerProcedures[path]?._def.meta;
      expect(meta).toBeDefined();
      expect(UTS_SCOPE_REGISTRY[expected.scope]?.allowedClients).toContain(
        KILO_EXTENSION_CLIENT_ID
      );
      expect([meta?.uts, meta?.utsAlternate]).toContain(expected.scope);
      expect(expected.organizationBound).toBe(meta?.utsOrganizationBound === true);
    }
  );

  test('lists every extension-admitted procedure in its namespaces', () => {
    const admitted = Object.entries(routerProcedures)
      .filter(([path, procedure]) => {
        if (!namespaces.some(namespace => path.startsWith(namespace))) return false;
        const meta = procedure?._def.meta;
        return [meta?.uts, meta?.utsAlternate].some(
          scope => scope !== undefined && extensionScopes.has(scope)
        );
      })
      .map(([path]) => path)
      .sort();
    expect(admitted).toEqual(Object.keys(KILO_EXTENSION_TRPC_PROCEDURES).sort());
  });

  test('resolves shared metadata by own property only', () => {
    expect(extensionTrpcProcedureMeta('toString')).toBeUndefined();
    expect(extensionTrpcProcedureMeta('cloudAgentNext.refreshWorktreeChanges')).toEqual({
      scope: KILO_API_UTS_SCOPES.cloudAgentSessionsWrite,
      organizationBound: false,
    });
  });
});
