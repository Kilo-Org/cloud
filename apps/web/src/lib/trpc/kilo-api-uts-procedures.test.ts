import { describe, expect, test } from '@jest/globals';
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

  test.each([
    ['two first-party scopes', calls('query', 'user.getMe', 'organizations.list')],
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
    ['models.list, which reads the caller country', calls('query', 'models.list')],
    ['the global model reads', calls('query', 'models.preferred', 'models.providerNames')],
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
    'activeSessions.list',
    'activeSessions.listInstances',
    'cliSessionsV2.list',
    'cliSessionsV2.search',
    'cliSessionsV2.get',
    'cliSessionsV2.getWithRuntimeState',
    'cliSessionsV2.getSessionMessages',
    'cliSessionsV2.getSessionMessagesPage',
    'cloudAgentNext.getSession',
    'cloudAgentNext.getSessionMessagesPage',
    'cloudAgentNext.getWorktreeChanges',
    'cloudAgentNext.refreshWorktreeChanges',
    'organizations.cloudAgentNext.getSession',
    'organizations.cloudAgentNext.getSessionMessagesPage',
    'organizations.cloudAgentNext.getWorktreeChanges',
    'organizations.cloudAgentNext.refreshWorktreeChanges',
  ])('%s takes the Cloud Agent read scope', path => {
    expect(kiloApiUtsProcedurePolicy(calls('query', path))).toEqual({
      scope: KILO_API_UTS_SCOPES.cloudAgentSessionsRead,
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

  test('two Cloud Agent reads share the read scope', () => {
    expect(
      kiloApiUtsProcedurePolicy(
        calls('query', 'activeSessions.list', 'cloudAgentNext.getWorktreeChanges')
      )
    ).toEqual({ scope: KILO_API_UTS_SCOPES.cloudAgentSessionsRead });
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
});

describe('policy table against the router', () => {
  const leaves = new Map(collectCatalogLeaves(rootRouter).map(leaf => [leaf.path, leaf]));

  test.each(Object.keys(KILO_API_UTS_PROCEDURE_SCOPES))('first-party %s exists', path => {
    expect(leaves.has(path)).toBe(true);
  });

  test('no listed procedure takes the delegated MCP scope', () => {
    expect(Object.values(KILO_API_UTS_PROCEDURE_SCOPES)).not.toContain('kilo-api:mcp.read');
  });
});
