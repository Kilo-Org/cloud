import { describe, expect, test } from '@jest/globals';
import { KILO_API_MCP_READ_SCOPE } from '@kilocode/uts-contracts';
import {
  KILO_API_UTS_MIXED_SCOPES,
  KILO_API_UTS_SCOPES,
} from '@kilocode/web-shared/lib/user/kilo-api-bearer';
import { rootRouter } from '@/routers/root-router';
import { collectCatalogLeaves } from '@/scripts/mcp-catalog/catalog';
import {
  KILO_API_UTS_PROCEDURE_SCOPES,
  hostedRepositoryUtsPolicy,
  kiloApiUtsProcedurePolicy,
  utsSignedOrganizationId,
} from './kilo-api-uts-procedures';
import jwt from 'jsonwebtoken';

jest.mock('@kilocode/web-shared/lib/user/kilo-api-bearer-family', () => ({
  kiloApiBearerFamily: () => 'uts',
}));

const calls = (type: 'query' | 'mutation', ...paths: string[]) => ({
  type,
  calls: paths.map(path => ({ path })),
});

describe('kiloApiUtsProcedurePolicy', () => {
  test('one approved procedure takes its scope', () => {
    expect(kiloApiUtsProcedurePolicy(calls('query', 'user.getMe'))).toEqual({
      scope: KILO_API_UTS_SCOPES.profileRead,
    });
  });

  test('an approved batch under one scope takes that scope', () => {
    expect(kiloApiUtsProcedurePolicy(calls('query', 'user.getMe', 'user.getBalance'))).toEqual({
      scope: KILO_API_UTS_SCOPES.profileRead,
    });
  });

  test('a batch of the two global model reads takes the MCP read scope with a session', () => {
    expect(
      kiloApiUtsProcedurePolicy(calls('query', 'models.preferred', 'models.providerNames'))
    ).toEqual({ scope: KILO_API_MCP_READ_SCOPE, requiresSession: true });
  });

  test('a global model read beside a listed mobile read needs two scopes', () => {
    // `models.preferred` is not a path the mobile app calls, so its schema-only scope stays.
    expect(kiloApiUtsProcedurePolicy(calls('query', 'models.preferred', 'models.list'))).toBe(
      KILO_API_UTS_MIXED_SCOPES
    );
  });

  test('a global model read beside a first-party read takes the mobile session scope', () => {
    expect(kiloApiUtsProcedurePolicy(calls('query', 'models.providerNames', 'user.getMe'))).toEqual(
      {
        scope: KILO_API_UTS_SCOPES.mobileSession,
        allowedClients: ['kilo-mobile'],
      }
    );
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
    expect(kiloApiUtsProcedurePolicy(calls('query', 'user.getNotificationPreferences'))).toEqual({
      scope: KILO_API_UTS_SCOPES.mobileSession,
      allowedClients: ['kilo-mobile'],
    });
  });

  test('two procedures the mobile app calls share the mobile session scope', () => {
    expect(kiloApiUtsProcedurePolicy(calls('query', 'user.getMe', 'organizations.list'))).toEqual({
      scope: KILO_API_UTS_SCOPES.mobileSession,
      allowedClients: ['kilo-mobile'],
    });
  });

  test.each([
    [
      'an unlisted procedure beside a listed one',
      calls('query', 'user.getMe', 'user.listDeviceSessions'),
    ],
    ['a global model read beside a listed one', calls('query', 'models.preferred', 'user.getMe')],
  ])('%s is mixed', (_label, info) => {
    expect(kiloApiUtsProcedurePolicy(info)).toBe(KILO_API_UTS_MIXED_SCOPES);
  });

  test.each([
    ['unlisted procedures', calls('query', 'user.listDeviceSessions', 'admin.users.list')],
    ['a procedure outside the mobile router', calls('query', 'factory.uiAccess')],
    ['no procedure', calls('query')],
    ['no request info', undefined],
  ])('%s keep the legacy bearer only', (_label, info) => {
    expect(kiloApiUtsProcedurePolicy(info)).toBeUndefined();
  });

  test('a delegated MCP read token on an unlisted request is verified, then refused', () => {
    expect(
      kiloApiUtsProcedurePolicy(calls('query', 'factory.uiAccess'), 'kilo-api:mcp.read')
    ).toEqual({
      scope: KILO_API_MCP_READ_SCOPE,
      requiresSession: true,
      refuseVerified: true,
    });
    expect(
      kiloApiUtsProcedurePolicy(calls('query', 'factory.uiAccess'), KILO_API_UTS_SCOPES.profileRead)
    ).toBeUndefined();
  });

  test('a path that only resembles an approved one is unlisted', () => {
    expect(kiloApiUtsProcedurePolicy(calls('query', 'toString'))).toBeUndefined();
    expect(kiloApiUtsProcedurePolicy(calls('query', 'user.getMe.extra'))).toBeUndefined();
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
    'cloudAgentNext.listGitHubRepositories',
    'organizations.cloudAgentNext.listGitHubRepositories',
  ])('%s takes the Cloud Agent read scope', path => {
    expect(kiloApiUtsProcedurePolicy(calls('query', path))).toEqual({
      scope: KILO_API_UTS_SCOPES.cloudAgentSessionsRead,
      allowedClients: ['kilo-extension', 'kilo-mobile'],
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
    });
  });

  test('the personal hydrator keeps its own scope and the organization route takes the session scope', () => {
    expect(
      kiloApiUtsProcedurePolicy(calls('query', 'cloudAgentNext.getSessionMessagesPage'))
    ).toEqual({
      scope: KILO_API_UTS_SCOPES.cloudAgentSessionHistoryHydrate,
      allowedClients: ['kilo-mobile'],
    });
    expect(
      kiloApiUtsProcedurePolicy(
        calls('query', 'organizations.cloudAgentNext.getSessionMessagesPage')
      )
    ).toEqual({ scope: KILO_API_UTS_SCOPES.mobileSession, allowedClients: ['kilo-mobile'] });
  });

  test.each(['cloudAgentNext', 'organizations.cloudAgentNext'])(
    '%s worktree reads and refreshes take the mobile session scope',
    prefix => {
      for (const info of [
        calls('query', `${prefix}.getWorktreeChanges`),
        calls('mutation', `${prefix}.refreshWorktreeChanges`),
      ]) {
        expect(kiloApiUtsProcedurePolicy(info)).toEqual({
          scope: KILO_API_UTS_SCOPES.mobileSession,
          allowedClients: ['kilo-mobile'],
        });
      }
    }
  );

  test('two Cloud Agent reads share the read scope', () => {
    expect(
      kiloApiUtsProcedurePolicy(calls('query', 'activeSessions.list', 'cloudAgentNext.getSession'))
    ).toEqual({
      scope: KILO_API_UTS_SCOPES.cloudAgentSessionsRead,
      allowedClients: ['kilo-extension', 'kilo-mobile'],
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
      allowedClients: ['kilo-extension', 'kilo-mobile'],
      organizationId,
    });
    expect(
      kiloApiUtsProcedurePolicy(calls('query', 'organizations.list'), null, organizationId)
    ).toEqual({ scope: KILO_API_UTS_SCOPES.organizationsRead });
    expect(
      kiloApiUtsProcedurePolicy(
        calls('mutation', 'organizations.cloudAgentNext.sendMessage'),
        null,
        organizationId
      )
    ).toEqual({ scope: KILO_API_UTS_SCOPES.cloudAgentSessionsWrite, organizationId });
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
      allowedClients: ['kilo-extension', 'kilo-mobile'],
    });
    expect(
      kiloApiUtsProcedurePolicy(
        calls('query', 'organizations.cloudAgentNext.getSession', 'cloudAgentNext.getSession'),
        null,
        crypto.randomUUID()
      )
    ).toEqual({
      scope: KILO_API_UTS_SCOPES.cloudAgentSessionsRead,
      allowedClients: ['kilo-extension', 'kilo-mobile'],
    });
  });

  test('a personal token selects no organization for an organization procedure', () => {
    expect(
      kiloApiUtsProcedurePolicy(calls('query', 'organizations.cloudAgentNext.getSession'))
    ).toEqual({
      scope: KILO_API_UTS_SCOPES.cloudAgentSessionsRead,
      allowedClients: ['kilo-extension', 'kilo-mobile'],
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
    ['modelPreferences.get', 'query', 'kilo-api:model-preferences.read'],
    ['modelPreferences.setLastSelected', 'mutation', 'kilo-api:model-preferences.write'],
    ['modelPreferences.clearLastSelected', 'mutation', 'kilo-api:model-preferences.write'],
    ['modelPreferences.addFavorite', 'mutation', 'kilo-api:model-preferences.write'],
    ['modelPreferences.removeFavorite', 'mutation', 'kilo-api:model-preferences.write'],
    ['modelPreferences.setFavorites', 'mutation', 'kilo-api:model-preferences.write'],
  ] as const)('%s takes %s', (path, type, scope) => {
    expect(KILO_API_UTS_PROCEDURE_SCOPES[path]).toBe(scope);
    expect(kiloApiUtsProcedurePolicy(calls(type, path))).toEqual({
      scope,
      allowedClients: ['kilo-extension'],
    });
  });

  test('the model preference writes share one scope in a batch', () => {
    expect(
      kiloApiUtsProcedurePolicy(
        calls('mutation', 'modelPreferences.setLastSelected', 'modelPreferences.addFavorite')
      )
    ).toEqual({ scope: 'kilo-api:model-preferences.write', allowedClients: ['kilo-extension'] });
  });

  test('a model preference read beside a write takes the mobile session scope', () => {
    // Both procedures are called by the mobile app and in its allow-list, so the one scope covers
    // the pair; an extension token still holds only one of the two per-procedure scopes.
    expect(
      kiloApiUtsProcedurePolicy(
        calls('query', 'modelPreferences.get', 'modelPreferences.addFavorite')
      )
    ).toEqual({ scope: KILO_API_UTS_SCOPES.mobileSession, allowedClients: ['kilo-mobile'] });
  });
});

describe('managed personal Agent history over UTS', () => {
  const personalHistoryReads = [
    'activeSessions.list',
    'activeSessions.listInstances',
    'cliSessionsV2.list',
    'cliSessionsV2.search',
    'cliSessionsV2.get',
    'cliSessionsV2.getWithRuntimeState',
    'cliSessionsV2.getSessionMessagesPage',
    'cloudAgentNext.getSession',
  ] as const;
  const hydrateRead = 'cloudAgentNext.getSessionMessagesPage';

  test('every personal history read takes the Cloud Agent read scope', () => {
    for (const path of personalHistoryReads) {
      expect(kiloApiUtsProcedurePolicy(calls('query', path))).toEqual({
        scope: KILO_API_UTS_SCOPES.cloudAgentSessionsRead,
        allowedClients: ['kilo-extension', 'kilo-mobile'],
      });
    }
    expect(KILO_API_UTS_PROCEDURE_SCOPES[hydrateRead]).toBe(
      'kilo-api:cloud-agent.session-history.hydrate'
    );
    expect(kiloApiUtsProcedurePolicy(calls('query', hydrateRead))).toEqual({
      scope: KILO_API_UTS_SCOPES.cloudAgentSessionHistoryHydrate,
      allowedClients: ['kilo-mobile'],
    });
    // The passive read scope never admits the effectful hydrator.
    expect(KILO_API_UTS_PROCEDURE_SCOPES[hydrateRead]).not.toBe(
      KILO_API_UTS_SCOPES.cloudAgentSessionsRead
    );
  });

  test('the organization transcript read stays unlisted', () => {
    expect(
      KILO_API_UTS_PROCEDURE_SCOPES['organizations.cloudAgentNext.getSessionMessagesPage']
    ).toBeUndefined();
  });
});

describe('hosted CLI GitHub inventory authorization', () => {
  test.each([
    'cloudAgentNext.listGitHubRepositories',
    'organizations.cloudAgentNext.listGitHubRepositories',
  ])('opts in only a single GET of %s', path => {
    const url = new URL(`https://fixture.test/api/trpc/${path}?input=%7B%7D`);
    const info = { ...calls('query', path), url };
    expect(hostedRepositoryUtsPolicy('GET', info)).toEqual({
      scope: KILO_API_UTS_SCOPES.hostedRepositoriesRead,
      requiresSession: true,
      allowedClients: ['kilo-cli'],
    });
    expect(hostedRepositoryUtsPolicy('POST', info)).toBeUndefined();
    expect(
      hostedRepositoryUtsPolicy('GET', { ...info, calls: [...info.calls, { path }] })
    ).toBeUndefined();
    url.searchParams.set('batch', '1');
    expect(hostedRepositoryUtsPolicy('GET', info)).toBeUndefined();
    expect(
      hostedRepositoryUtsPolicy('GET', {
        ...calls('query', 'cloudAgentNext.listGitLabRepositories'),
        url,
      })
    ).toBeUndefined();
  });
});

describe('policy table against the router', () => {
  const leaves = new Map(collectCatalogLeaves(rootRouter).map(leaf => [leaf.path, leaf]));
  test.each(Object.keys(KILO_API_UTS_PROCEDURE_SCOPES))('%s exists', path => {
    expect(leaves.has(path)).toBe(true);
  });

  test.each(Object.entries(KILO_API_UTS_PROCEDURE_SCOPES))(
    '%s maps to a scope its real method shape allows',
    (path, scope) => {
      const expected =
        scope === KILO_API_UTS_SCOPES.cloudAgentSessionsRead
          ? 'query'
          : scope === KILO_API_UTS_SCOPES.cloudAgentSessionsWrite
            ? 'mutation'
            : undefined;
      if (expected !== undefined) expect(leaves.get(path)?.type).toBe(expected);
    }
  );

  test('only the two global model queries take the delegated MCP read scope', () => {
    const paths = Object.entries(KILO_API_UTS_PROCEDURE_SCOPES)
      .filter(([, scope]) => scope === KILO_API_MCP_READ_SCOPE)
      .map(([path]) => path);
    expect(paths).toEqual(['models.preferred', 'models.providerNames']);
    for (const path of paths) expect(leaves.get(path)?.type).toBe('query');
  });
});
