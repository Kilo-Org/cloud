import { NextResponse } from 'next/server';
import type { NextRequest } from 'next/server';
import * as z from 'zod';
import { OrganizationMcpConnectTargetSchema } from '@kilocode/db/schema-types';
import { BoundedJsonTooLargeError, readBoundedJson } from '@/lib/auth/bounded-json';
import { isForgeableCookieSubmission } from '@/lib/auth/same-origin';
import { MAX_SEMVER_LENGTH } from '@/lib/organizations/guardrails/version-spec';
import { getAuthorizedOrgContext } from '@/lib/organizations/organization-auth';
import { KILO_API_UTS_SCOPES } from '@kilocode/web-shared/lib/user/kilo-api-bearer';
import {
  evaluateAndRecordMcpConnections,
  MCP_CONNECT_CLIENTS,
  type McpConnectionResult,
} from '@/lib/organizations/guardrails/mcp-connections';
import { ORGANIZATION_ROLES } from '@kilocode/app-shared/organizations';
import {
  addAdminAuditMetadata,
  adminActionContextFromHeaders,
  runElevatedOrganizationWrite,
} from '@kilocode/web-shared/lib/admin/admin-action-audit';

export const MAX_MCP_CONNECTIONS_PER_REQUEST = 50;
const MAX_REPORT_BODY_BYTES = 256 * 1024;

const ConnectionSchema = z.object({
  target: OrganizationMcpConnectTargetSchema,
  serverName: z.string().max(200).nullish(),
  version: z.string().trim().max(MAX_SEMVER_LENGTH).nullish(),
});

const BodySchema = z.object({
  client: z.enum(MCP_CONNECT_CLIENTS),
  connections: z.array(ConnectionSchema).min(1).max(MAX_MCP_CONNECTIONS_PER_REQUEST),
});

type ResponseBody = {
  enforcement: 'off' | 'shadow' | 'enforce';
  results: McpConnectionResult[];
};

/**
 * Reports the MCP servers a client is connecting to. The server decides each one against the
 * organization's allow list, writes it to the audit log, and answers with the decision and
 * whether the client must block it. `version` is the resolved version the client is about to
 * run, not a tag or range. `versionCheck` names who must check it against an allowed-versions
 * range: the server when the client reported a version, or the client when it did not in enforce
 * mode. `versionReason` distinguishes a version mismatch, an invalid client version, and an
 * invalid stored policy. `results` is in the order of `connections`.
 *
 * Clients report with a bearer. A session-cookie report must come from the app origin, so another
 * site cannot write rows to the audit log as the visitor.
 */
export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
): Promise<NextResponse<ResponseBody | { error: string }>> {
  if (isForgeableCookieSubmission(request)) {
    return NextResponse.json({ error: 'Cross-origin request refused' }, { status: 403 });
  }

  const organizationId = (await params).id;
  const { success, data, nextResponse } = await getAuthorizedOrgContext(organizationId, undefined, {
    requestMethod: request.method,
    uts: KILO_API_UTS_SCOPES.organizationsMcpGuardrailsWrite,
    utsAlternate: KILO_API_UTS_SCOPES.organizationsWrite,
  });
  if (!success) {
    return nextResponse;
  }

  const { organization, user } = data;
  return runElevatedOrganizationWrite(
    adminActionContextFromHeaders(user, request.headers),
    {
      organizationId,
      requiredRoles: ORGANIZATION_ROLES,
      action: 'organization.mcp_connections.report',
      message: 'Reported MCP connections',
    },
    async () => {
      let json: unknown;
      try {
        json = await readBoundedJson(request, MAX_REPORT_BODY_BYTES);
      } catch (error) {
        if (!(error instanceof BoundedJsonTooLargeError)) throw error;
        return NextResponse.json({ error: 'Request body too large' }, { status: 413 });
      }
      if (json === undefined) {
        return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
      }
      const body = BodySchema.safeParse(json);
      if (!body.success) {
        return NextResponse.json({ error: z.prettifyError(body.error) }, { status: 400 });
      }
      addAdminAuditMetadata({
        client: body.data.client,
        connectionCount: body.data.connections.length,
      });

      return NextResponse.json(
        await evaluateAndRecordMcpConnections({
          organization,
          kiloUserId: user.id,
          client: body.data.client,
          connections: body.data.connections,
        })
      );
    }
  );
}
