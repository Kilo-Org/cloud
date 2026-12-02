import { describe, expect, test } from '@jest/globals';
import { KILO_API_MCP_CALL_SCOPE, KILO_API_MCP_READ_SCOPE } from '@kilocode/uts-contracts';
import {
  KILO_API_UTS_MIXED_SCOPES,
  KILO_API_UTS_SCOPES,
} from '@kilocode/web-shared/lib/user/kilo-api-bearer';
import type { ControlPlaneRequestInfo } from '@kilocode/web-shared/lib/trpc/control-plane-budget';
import { rootRouter } from '@/routers/root-router';
import { collectCatalogLeaves } from '@/scripts/mcp-catalog/catalog';
import { isDenylistedPath } from '@/lib/trpc/mcp-catalog-policy';
import {
  KILO_API_INVOKE_PROCEDURES,
  KILO_API_UTS_PROCEDURE_SCOPES,
  kiloApiUtsProcedurePolicy,
} from './kilo-api-uts-procedures';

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
    });
  });

  test('an approved batch under one scope takes that scope', () => {
    expect(kiloApiUtsProcedurePolicy(calls('query', 'user.getMe', 'user.getBalance'))).toEqual({
      scope: KILO_API_UTS_SCOPES.profileRead,
    });
  });

  test('an approved MCP batch requires the exchange scope and a live session', () => {
    expect(
      kiloApiUtsProcedurePolicy(calls('query', 'models.preferred', 'models.providerNames'))
    ).toEqual({ scope: KILO_API_MCP_READ_SCOPE, requiresSession: true });
  });

  test('one ordinary read takes the target-bound call scope', () => {
    expect(kiloApiUtsProcedurePolicy(single('query', 'models.list'))).toEqual({
      scope: KILO_API_MCP_CALL_SCOPE,
      target: 'models.list',
      requiresSession: true,
    });
  });

  test('one ordinary mutation takes the target-bound call scope', () => {
    expect(kiloApiUtsProcedurePolicy(single('mutation', 'agentProfiles.create'))).toEqual({
      scope: KILO_API_MCP_CALL_SCOPE,
      target: 'agentProfiles.create',
      requiresSession: true,
    });
  });

  test.each([
    ['two first-party scopes', calls('query', 'user.getMe', 'organizations.list')],
    [
      'an unlisted procedure beside a listed one',
      calls('query', 'user.getMe', 'user.listDeviceSessions'),
    ],
    ['a global model read beside a listed one', calls('query', 'models.preferred', 'user.getMe')],
    [
      'a global model read beside an unlisted read',
      calls('query', 'models.preferred', 'models.list'),
    ],
  ])('%s is mixed', (_label, info) => {
    expect(kiloApiUtsProcedurePolicy(info)).toBe(KILO_API_UTS_MIXED_SCOPES);
  });

  test('an explicit one-entry batch never takes the call scope', () => {
    expect(
      kiloApiUtsProcedurePolicy({ ...single('query', 'models.list'), isBatchCall: true })
    ).toBeUndefined();
  });

  test.each([
    ['a method override', { methodOverride: 'GET' }],
    ['a raw method that is not the procedure kind', { method: 'POST' }],
    ['a kind the router leaf does not have', { type: 'mutation' as const }],
  ])('%s keeps the legacy bearer only', (_label, overrides) => {
    expect(kiloApiUtsProcedurePolicy({ ...single('query', 'models.list'), ...overrides })).toBe(
      undefined
    );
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
    ['no procedure', calls('query')],
    ['no request info', undefined],
  ])('%s keep the legacy bearer only', (_label, info) => {
    expect(kiloApiUtsProcedurePolicy(info)).toBeUndefined();
  });

  test('a path that only resembles an approved one is unlisted', () => {
    expect(kiloApiUtsProcedurePolicy(single('query', 'toString'))).toBeUndefined();
    expect(kiloApiUtsProcedurePolicy(single('query', 'user.getMe.extra'))).toBeUndefined();
  });

  test('a call token prefers its target even for a listed procedure', () => {
    expect(
      kiloApiUtsProcedurePolicy(
        single('query', 'user.getMe'),
        KILO_API_INVOKE_PROCEDURES,
        KILO_API_MCP_CALL_SCOPE
      )
    ).toEqual({ scope: KILO_API_MCP_CALL_SCOPE, target: 'user.getMe', requiresSession: true });
  });

  test('a legacy bearer keeps an unlisted procedure out of the call scope', () => {
    expect(
      kiloApiUtsProcedurePolicy(single('query', 'models.list'), KILO_API_INVOKE_PROCEDURES, null)
    ).toBeUndefined();
  });

  test('a legacy bearer keeps a listed procedure on its own scope', () => {
    expect(
      kiloApiUtsProcedurePolicy(single('query', 'user.getMe'), KILO_API_INVOKE_PROCEDURES, null)
    ).toEqual({ scope: KILO_API_UTS_SCOPES.profileRead });
  });

  test('the procedure input organization is the policy tenant', async () => {
    const policy = kiloApiUtsProcedurePolicy(
      single('mutation', 'agentProfiles.create', { organizationId: 'org-1', name: 'x' })
    );
    if (policy === undefined || 'refusal' in policy) throw new Error('call policy not admitted');
    await expect(policy.readRequestOrganizationId?.()).resolves.toBe('org-1');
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

  test('a model preference read beside a write needs two scopes', () => {
    expect(
      kiloApiUtsProcedurePolicy(
        calls('query', 'modelPreferences.get', 'modelPreferences.addFavorite')
      )
    ).toBe(KILO_API_UTS_MIXED_SCOPES);
  });
});

describe('policy table against the router', () => {
  const leaves = new Map(collectCatalogLeaves(rootRouter).map(leaf => [leaf.path, leaf]));

  test.each(Object.keys(KILO_API_UTS_PROCEDURE_SCOPES))('%s exists', path => {
    expect(leaves.has(path)).toBe(true);
  });

  test('only the two consented global queries accept the delegated read scope', () => {
    const paths = Object.entries(KILO_API_UTS_PROCEDURE_SCOPES)
      .filter(([, scope]) => scope === KILO_API_MCP_READ_SCOPE)
      .map(([path]) => path);
    expect(paths.sort()).toEqual(['models.preferred', 'models.providerNames']);
    for (const path of paths) expect(leaves.get(path)).toMatchObject({ type: 'query', inputs: [] });
  });

  test('the invokable set is every router leaf except debug and internal paths', () => {
    for (const [path, leaf] of leaves) {
      const expected =
        (leaf.type === 'query' || leaf.type === 'mutation') &&
        path.split('.')[0] !== 'debug' &&
        !isDenylistedPath(path);
      expect(KILO_API_INVOKE_PROCEDURES.has(path)).toBe(expected);
    }
  });
});
