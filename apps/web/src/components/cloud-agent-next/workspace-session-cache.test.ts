import { cachedWorkspaceCloudSessionId } from './workspace-session-cache';
import { workspaceSummaryFixture } from './hooks/workspace-summary-test-fixtures';

const USER_ID = 'synthetic-user-a';
const OTHER_USER_ID = 'synthetic-user-b';

function queryKey(organizationId: string | null, userId: string) {
  return [['cliSessionsV2', 'listWorkspaces'], { input: { organizationId }, userId }];
}

it('resolves only the navigation target paired with the cloud session ID', () => {
  const summary = workspaceSummaryFixture({
    latestSessionId: 'ses_closed',
    cloudAgentSessionId: 'workspace_11111111-1111-4111-8111-111111111111',
  });
  const key = queryKey(null, USER_ID);
  expect(
    cachedWorkspaceCloudSessionId('ses_root', null, USER_ID, [
      [key, { pages: [{ workspaces: [summary] }], pageParams: [null] }],
    ])
  ).toBe(summary.cloudAgentSessionId);
  expect(
    cachedWorkspaceCloudSessionId('ses_closed', null, USER_ID, [[key, { workspaces: [summary] }]])
  ).toBeNull();
});

it('does not resolve another organization or an unknown chat', () => {
  const summary = workspaceSummaryFixture();
  const key = queryKey('synthetic-other-scope', USER_ID);
  expect(
    cachedWorkspaceCloudSessionId(summary.rootSessionId, null, USER_ID, [
      [key, { workspaces: [summary] }],
    ])
  ).toBeNull();
  expect(
    cachedWorkspaceCloudSessionId('ses_missing', 'synthetic-other-scope', USER_ID, [
      [key, { workspaces: [summary] }],
    ])
  ).toBeNull();
});

it('does not resolve a workspace cached for another user in the same organization scope', () => {
  const summary = workspaceSummaryFixture({
    cloudAgentSessionId: 'workspace_22222222-2222-4222-8222-222222222222',
  });
  const foreignKey = queryKey(null, OTHER_USER_ID);
  expect(
    cachedWorkspaceCloudSessionId(summary.rootSessionId, null, USER_ID, [
      [foreignKey, { workspaces: [summary] }],
    ])
  ).toBeNull();
  expect(
    cachedWorkspaceCloudSessionId(summary.rootSessionId, null, OTHER_USER_ID, [
      [foreignKey, { workspaces: [summary] }],
    ])
  ).toBe(summary.cloudAgentSessionId);
});
