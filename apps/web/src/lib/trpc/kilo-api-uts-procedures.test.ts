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
  kiloApiUtsProcedurePolicy,
} from './kilo-api-uts-procedures';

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

  test('an approved MCP batch requires the exchange scope and a live session', () => {
    expect(
      kiloApiUtsProcedurePolicy(calls('query', 'models.preferred', 'models.providerNames'))
    ).toEqual({ scope: KILO_API_MCP_READ_SCOPE, requiresSession: true });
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

  test.each([
    ['unlisted procedures', calls('query', 'user.listDeviceSessions', 'admin.users.list')],
    ['models.list, which reads the caller country', calls('query', 'models.list')],
    ['a non-query invocation of a global model read', calls('mutation', 'models.preferred')],
    ['no procedure', calls('query')],
    ['no request info', undefined],
  ])('%s keep the legacy bearer only', (_label, info) => {
    expect(kiloApiUtsProcedurePolicy(info)).toBeUndefined();
  });

  test('a path that only resembles an approved one is unlisted', () => {
    expect(kiloApiUtsProcedurePolicy(calls('query', 'toString'))).toBeUndefined();
    expect(kiloApiUtsProcedurePolicy(calls('query', 'user.getMe.extra'))).toBeUndefined();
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

  test('only the two consented global queries accept the delegated MCP scope', () => {
    const paths = Object.entries(KILO_API_UTS_PROCEDURE_SCOPES)
      .filter(([, scope]) => scope === KILO_API_MCP_READ_SCOPE)
      .map(([path]) => path);
    expect(paths.sort()).toEqual(['models.preferred', 'models.providerNames']);
    for (const path of paths) expect(leaves.get(path)).toMatchObject({ type: 'query', inputs: [] });
  });
});
