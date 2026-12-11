import type { KiloSessionId } from '@kilocode/cloud-agent-sdk';
import { toFetchedSessionData } from './fetched-session-data';

describe('toFetchedSessionData environment', () => {
  const session = {
    cloud_agent_session_id: 'workspace_12345678-1234-1234-1234-123456789abc',
    title: 'Workspace',
    organization_id: null,
    git_url: 'https://github.com/Kilo-Org/cloud.git',
    git_branch: 'kilo/workspace',
    cloud_agent_worktree_id: null,
    associatedPr: null,
    total_cost_microdollars: null,
  };
  const kiloSessionId = 'ses_workspace' as KiloSessionId;

  it('preserves the environment ID from runtime state', () => {
    const environmentId = '11111111-1111-4111-8111-111111111111';
    const result = toFetchedSessionData(kiloSessionId, {
      ...session,
      runtimeState: {
        sessionId: session.cloud_agent_session_id,
        userId: 'owner',
        environmentId,
        execution: null,
        timestamp: 1,
        version: 1,
      },
    });

    expect(result.environmentId).toBe(environmentId);
  });

  it('leaves the environment empty when runtime state is unavailable', () => {
    const result = toFetchedSessionData(kiloSessionId, { ...session, runtimeState: null });

    expect(result.environmentId).toBeNull();
  });

  it('uses the router-resolved total from the Session DO transcript', () => {
    const result = toFetchedSessionData(kiloSessionId, {
      ...session,
      total_cost_microdollars: 750_000,
      runtimeState: {
        sessionId: session.cloud_agent_session_id,
        userId: 'owner',
        environmentId: undefined,
        execution: null,
        timestamp: 1,
        version: 1,
        totalCostMicrodollars: 750_000,
      },
    });

    expect(result.totalCostMicrodollars).toBe(750_000);
  });

  it('keeps the router-resolved stored total when runtime state is unavailable', () => {
    const result = toFetchedSessionData(kiloSessionId, {
      ...session,
      total_cost_microdollars: 750_000,
      runtimeState: null,
    });

    expect(result.totalCostMicrodollars).toBe(750_000);
  });

  it('does not replace the router-resolved total with a smaller runtime total', () => {
    const result = toFetchedSessionData(kiloSessionId, {
      ...session,
      total_cost_microdollars: 900_000,
      runtimeState: {
        sessionId: session.cloud_agent_session_id,
        userId: 'owner',
        environmentId: undefined,
        execution: null,
        timestamp: 1,
        version: 1,
        totalCostMicrodollars: 250_000,
      },
    });

    expect(result.totalCostMicrodollars).toBe(900_000);
  });

  it('leaves the total empty when neither the runtime nor the row answered', () => {
    const result = toFetchedSessionData(kiloSessionId, { ...session, runtimeState: null });

    expect(result.totalCostMicrodollars).toBeNull();
  });
});
