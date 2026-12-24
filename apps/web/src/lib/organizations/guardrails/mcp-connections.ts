import { MAX_ORGANIZATION_GUARDRAIL_NAME_LENGTH } from '@kilocode/db/schema-types';
import { and, count, eq, sql } from 'drizzle-orm';
import {
  organization_mcp_connect_events,
  type NewOrganizationMcpConnectEvent,
} from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import type { Organization } from '@kilocode/db/schema';
import {
  evaluateMcpConnect,
  listAllowedMcpServers,
  normalizeMcpConnectTarget,
  resolveGuardrailsSettings,
  type McpConnectTargetInput,
  type McpConnectVerdict,
} from './guardrails-policy';

export const MCP_CONNECT_CLIENTS = ['cli', 'cloud_agent', 'vscode', 'jetbrains', 'other'] as const;
export type McpConnectClient = (typeof MCP_CONNECT_CLIENTS)[number];

export type McpConnectionReport = {
  target: McpConnectTargetInput;
  serverName?: string | null;
  /** The resolved version the client is about to run, not a tag or a range. */
  version?: string | null;
};

export type McpConnectionResult = McpConnectVerdict & {
  identityKey: string | null;
  /** `block` only when the organization enforces its allow list and the connect is denied. */
  action: 'allow' | 'block';
  /** Whether the audit log holds this connect, from this report or a recent identical one. */
  recorded: boolean;
};

/** Audit rows one member can add to one organization in an hour. */
export const MCP_CONNECT_EVENTS_PER_HOUR = 600;

type ConnectEventIdentity = Pick<
  NewOrganizationMcpConnectEvent,
  'client' | 'decision' | 'identity_key'
>;

function connectEventKey({ client, decision, identity_key }: ConnectEventIdentity): string {
  return JSON.stringify([client, decision, identity_key]);
}

/**
 * Writes the connects that the audit log does not already hold from the last ten
 * minutes, up to the member's hourly limit. Returns the keys the log now holds.
 * Any member can report connects, so without the bound one client can fill the log.
 */
async function recordConnectEvents(
  organizationId: string,
  kiloUserId: string,
  events: readonly NewOrganizationMcpConnectEvent[]
): Promise<ReadonlySet<string>> {
  const unique = new Map<string, NewOrganizationMcpConnectEvent>();
  for (const event of events) {
    const key = connectEventKey(event);
    if (!unique.has(key)) unique.set(key, event);
  }
  if (unique.size === 0) return new Set();

  return db.transaction(async tx => {
    // Serializes one member's reports, so a burst cannot pass the limit together.
    await tx.execute(
      sql`SELECT pg_advisory_xact_lock(hashtextextended(${`mcp-connect-events:${organizationId}:${kiloUserId}`}, 0))`
    );
    const lastHour = await tx
      .select({
        client: organization_mcp_connect_events.client,
        decision: organization_mcp_connect_events.decision,
        identity_key: organization_mcp_connect_events.identity_key,
        total: count(),
        isRecent: sql<boolean>`bool_or(${organization_mcp_connect_events.created_at} > now() - interval '10 minutes')`,
      })
      .from(organization_mcp_connect_events)
      .where(
        and(
          eq(organization_mcp_connect_events.organization_id, organizationId),
          eq(organization_mcp_connect_events.kilo_user_id, kiloUserId),
          sql`${organization_mcp_connect_events.created_at} > now() - interval '1 hour'`
        )
      )
      .groupBy(
        organization_mcp_connect_events.client,
        organization_mcp_connect_events.decision,
        organization_mcp_connect_events.identity_key
      );
    const recorded = new Set(lastHour.filter(row => row.isRecent).map(connectEventKey));
    const used = lastHour.reduce((sum, row) => sum + row.total, 0);
    const added = [...unique]
      .filter(([key]) => !recorded.has(key))
      .slice(0, Math.max(0, MCP_CONNECT_EVENTS_PER_HOUR - used));
    if (added.length > 0) {
      await tx.insert(organization_mcp_connect_events).values(added.map(([, event]) => event));
      for (const [key] of added) recorded.add(key);
    }
    return recorded;
  });
}

function cleanServerName(name: string | null | undefined): string | null {
  return name?.trim().slice(0, MAX_ORGANIZATION_GUARDRAIL_NAME_LENGTH).trim() || null;
}

/**
 * Decides each reported connect against the organization's allow list and writes it to the audit
 * log. Nothing is recorded while MCP guardrails are off. A connect that can never be allowlisted
 * (plain http, credentials in the URL, an invalid package name) is denied but not recorded,
 * because the audit log and its approve action only know allowlistable servers and the target
 * could carry credentials.
 */
export async function evaluateAndRecordMcpConnections(params: {
  organization: Pick<Organization, 'id' | 'settings'>;
  kiloUserId: string;
  client: McpConnectClient;
  connections: readonly McpConnectionReport[];
}): Promise<{
  enforcement: 'off' | 'shadow' | 'enforce';
  results: McpConnectionResult[];
}> {
  const { organization, kiloUserId, client, connections } = params;
  const { mcpEnforcement } = resolveGuardrailsSettings(organization);
  if (mcpEnforcement === 'off') {
    return {
      enforcement: mcpEnforcement,
      results: connections.map(() => ({
        decision: 'allowed',
        identityKey: null,
        action: 'allow',
        recorded: false,
      })),
    };
  }

  const allowedServers = await listAllowedMcpServers(organization.id);
  const evaluated = connections.map(connection => {
    const target = normalizeMcpConnectTarget(connection.target);
    return {
      target,
      serverName: cleanServerName(connection.serverName),
      verdict: evaluateMcpConnect({
        allowedServers,
        target,
        version: connection.version,
        mcpEnforcement,
      }),
    };
  });

  const rows = evaluated.flatMap(({ target, serverName, verdict }) =>
    target
      ? [
          {
            organization_id: organization.id,
            kilo_user_id: kiloUserId,
            client,
            decision: verdict.decision,
            identity_key: target.identityKey,
            target: target.target,
            server_name: serverName,
          },
        ]
      : []
  );
  const recorded = await recordConnectEvents(organization.id, kiloUserId, rows);

  return {
    enforcement: mcpEnforcement,
    results: evaluated.map(({ target, verdict }) => ({
      ...verdict,
      identityKey: target?.identityKey ?? null,
      action: verdict.decision === 'denied' && mcpEnforcement === 'enforce' ? 'block' : 'allow',
      recorded:
        target !== null &&
        recorded.has(
          connectEventKey({
            client,
            decision: verdict.decision,
            identity_key: target.identityKey,
          })
        ),
    })),
  };
}
