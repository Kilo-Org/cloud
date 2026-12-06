import { describe, expect, test } from '@jest/globals';
import {
  KILO_API_MCP_CALL_SCOPE,
  KILO_API_MCP_ORG_PENDING_INTERACTIONS_SCOPE,
  KILO_API_MCP_READ_SCOPE,
  MCP_INVOKE_PROCEDURES_V1,
  utsScopeEntry,
} from '@kilocode/uts-contracts';
import {
  KILO_API_UTS_MIXED_SCOPES,
  KILO_API_UTS_SCOPES,
} from '@kilocode/web-shared/lib/user/kilo-api-bearer';
import type { ControlPlaneRequestInfo } from '@kilocode/web-shared/lib/trpc/control-plane-budget';
import { rootRouter } from '@/routers/root-router';
import { CATALOG_JSON_PATH, collectCatalogLeaves } from '@/scripts/mcp-catalog/catalog';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  KILO_API_UTS_PROCEDURE_SCOPES,
  ORG_PENDING_INTERACTIONS_PROCEDURE,
  kiloApiUtsProcedurePolicy,
} from './kilo-api-uts-procedures';
import jwt from 'jsonwebtoken';
import {
  FIRST_PARTY_UTS_PROCEDURES,
  UTS_SCOPE_SAMPLES,
} from './first-party-uts-procedures.fixture';
import { utsSignedOrganizationId } from './uts-signed-organization';

jest.mock('@kilocode/web-shared/lib/user/kilo-api-bearer-family', () => ({
  kiloApiBearerFamily: () => 'uts',
}));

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
  calls: [{ path, ...(input === undefined ? {} : { getRawInput: async () => input }) }],
  ...overrides,
});

describe('kiloApiUtsProcedurePolicy', () => {
  test('one approved procedure takes its scope', () => {
    expect(kiloApiUtsProcedurePolicy(calls('query', 'user.getMe'))).toEqual({
      scope: KILO_API_UTS_SCOPES.profileRead,
      allowedClients: ['kilo-cli', 'kilo-mobile', 'kilo-extension', 'kilo-pi'],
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

  test('one ordinary mutation takes the target-bound call scope', () => {
    expect(
      kiloApiUtsProcedurePolicy(single('mutation', 'agentProfiles.create'), KILO_API_MCP_CALL_SCOPE)
    ).toMatchObject({
      scope: KILO_API_MCP_CALL_SCOPE,
      target: 'agentProfiles.create',
      requiresSession: true,
    });
  });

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
    ['user.listDeviceSessions, which no consent names', calls('query', 'user.listDeviceSessions')],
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
    'cliSessionsV2.getWithRuntimeState',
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

  test('the personal history page hydrates under its own scope and the organization page reads passively', () => {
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
      scope: KILO_API_UTS_SCOPES.cloudAgentSessionsRead,
      allowedClients: ['kilo-extension', 'kilo-mobile', 'kilo-cli'],
      requiresSession: true,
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
      kiloApiUtsProcedurePolicy(calls('mutation', 'cloudAgentNext.deleteWorkspaceArtifact'))
    ).toBeUndefined();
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
  const secret = 'test-only-non-secret';

  test('reads the canonical signed organization from a UTS bearer only', async () => {
    const organizationId = crypto.randomUUID();
    const signed = jwt.sign({ org: organizationId.toUpperCase() }, secret);
    expect(await utsSignedOrganizationId(`Bearer ${signed}`)).toBe(organizationId);
    expect(await utsSignedOrganizationId(`Bearer ${jwt.sign({}, secret)}`)).toBeUndefined();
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

  test('every procedure the mobile app calls declares a UTS scope', () => {
    const ratchet: string[] = JSON.parse(
      readFileSync(
        join(
          __dirname,
          '..',
          '..',
          '..',
          '..',
          '..',
          'apps',
          'mobile',
          'src',
          'lib',
          'auth',
          'uts-procedure-gaps.json'
        ),
        'utf8'
      )
    );
    // The ratchet stores one namespace alias (`organizations.securityAgent`) beside its leaves;
    // a path with no declaration of its own is a namespace exactly when a call extends it.
    // Legacy-only paths have no UTS declaration on purpose:
    // * `activeSessions.widgetCredential` is replaced by the UTS widget grant exchange, and
    // * `kiloChat.getToken` is replaced by the Chat-audience grant-bound mint.
    // The rest are still served to the legacy bearer only: the Web receiver cannot route them for
    // a UTS grant yet (passkey management and current session retirement need the issuer's device
    // inventory; the personal pending read needs its own worker-forwarded scope). Session
    // deletion declares the sessions-write scope: the UTS-only mobile app has no legacy bearer
    // left to call it with, and its hosted-workspace branch keeps its own scoped-session check.
    const LEGACY_ONLY: Readonly<Record<string, true>> = Object.fromEntries(
      [
        'activeSessions.widgetCredential',
        'cloudAgentNext.getPendingInteractions',
        'kiloChat.getToken',
        'user.deletePasskey',
        'user.renamePasskey',
        'user.revokeCurrentDeviceSession',
      ].map(path => [path, true] as const)
    );
    const missing = ratchet.filter(
      path =>
        LEGACY_ONLY[path] !== true &&
        !Object.hasOwn(KILO_API_UTS_PROCEDURE_SCOPES, path) &&
        !ratchet.some(other => other.startsWith(`${path}.`))
    );
    expect(missing).toEqual([]);
    // The mobile link routes every call path now, so the ratchet is empty.
    expect(ratchet).toEqual([]);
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
    expect(permitted.map(leaf => leaf.path).sort()).toEqual([
      'models.preferred',
      'models.providerNames',
    ]);
    for (const leaf of permitted) expect(leaf.inputs).toEqual([]);
  });

  test('every consented invoke target is a published ordinary procedure with the same kind', () => {
    const catalog: unknown = JSON.parse(readFileSync(CATALOG_JSON_PATH, 'utf8'));
    for (const [path, { kind }] of Object.entries(MCP_INVOKE_PROCEDURES_V1)) {
      expect(leaves.get(path)).toMatchObject({ type: kind });
      expect(catalog).toHaveProperty([path], expect.objectContaining({ kind }));
      expect(catalog).not.toHaveProperty([path, 'admin']);
      expect(catalog).not.toHaveProperty([path, 'debug']);
    }
  });
});
