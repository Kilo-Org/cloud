import { afterEach, describe, expect, it } from '@jest/globals';
import { organization_mcp_connect_events, type Organization } from '@kilocode/db/schema';
import { cleanupDbForTest, db } from '@kilocode/web-shared/lib/drizzle';
import { createTestOrganization } from '@kilocode/web-shared/tests/helpers/organization.helper';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { evaluateAndRecordMcpConnections, MCP_CONNECT_EVENTS_PER_HOUR } from './mcp-connections';

async function setup() {
  const user = await insertTestUser();
  const { id } = await createTestOrganization('MCP audit bounds', user.id, 0);
  const organization: Pick<Organization, 'id' | 'settings'> = {
    id,
    settings: { kilo_encrypt: true, guardrails: { mcp: { enforcement: 'enforce' } } },
  };
  const report = (...paths: string[]) =>
    evaluateAndRecordMcpConnections({
      organization,
      kiloUserId: user.id,
      client: 'cli',
      connections: paths.map(path => ({
        target: { kind: 'remote', url: `https://mcp.example.com/${path}` },
      })),
    });
  return { organization, user, report };
}

describe('evaluateAndRecordMcpConnections audit bounds', () => {
  afterEach(cleanupDbForTest);

  it('writes one row for the same connect reported again', async () => {
    const { report } = await setup();

    await report('a', 'a');
    const second = await report('a', 'b');

    expect(second.results.map(result => result.recorded)).toEqual([true, true]);
    expect(await db.select().from(organization_mcp_connect_events)).toHaveLength(2);
  });

  it('stops writing at the hourly limit and still enforces the policy', async () => {
    const { organization, user, report } = await setup();
    await db.insert(organization_mcp_connect_events).values(
      Array.from({ length: MCP_CONNECT_EVENTS_PER_HOUR }, (_, index) => ({
        organization_id: organization.id,
        kilo_user_id: user.id,
        client: 'cli',
        decision: 'denied' as const,
        identity_key: `remote:https://mcp.example.com/seed-${index}`,
        target: { kind: 'remote' as const, url: `https://mcp.example.com/seed-${index}` },
      }))
    );

    const { results } = await report('over-limit');

    expect(results).toEqual([expect.objectContaining({ action: 'block', recorded: false })]);
    expect(await db.select().from(organization_mcp_connect_events)).toHaveLength(
      MCP_CONNECT_EVENTS_PER_HOUR
    );
  });
});
