import { connection, type NextRequest } from 'next/server';
import { zipSync, strToU8 } from 'fflate';
import { readDb } from '@kilocode/web-shared/lib/drizzle';
import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import {
  adminActionContextFromHeaders,
  auditedAdminRoute,
  organizationActionTarget,
  recordAdminAction,
  setAdminAuditActor,
} from '@kilocode/web-shared/lib/admin/admin-action-audit';
import { canCurrentUserExportOrgUsage } from '@/lib/admin/admin-permissions';
import { jsonError, zipDownloadResponse } from '@/lib/admin/log-export';
import {
  buildOrgUsageCsvs,
  loadOrgUsageExport,
  OrgUsageExportTooLargeError,
  orgUsageExportFilename,
  parseOrgUsageExportParams,
} from '@/lib/admin/org-usage-export';

// Reads up to 24 months of rollups for a whole organization tree.
export const maxDuration = 300;

// A GET that writes: the export records its own audit row.
export const GET = auditedAdminRoute(
  { kind: 'handler', actions: ['org_usage.export'] },
  async (request: NextRequest) => {
    await connection();

    const { user, authFailedResponse } = await getUserFromAuth({ adminOnly: true });
    if (authFailedResponse) {
      return authFailedResponse;
    }
    setAdminAuditActor(user);
    if (!(await canCurrentUserExportOrgUsage(user.id))) {
      return jsonError('Organization usage export permission required', 403);
    }

    const parsed = parseOrgUsageExportParams(request.nextUrl.searchParams);
    if (!parsed.ok) {
      return jsonError(parsed.error, 400);
    }
    const { params } = parsed;

    let data;
    try {
      data = await loadOrgUsageExport(readDb, params);
    } catch (error) {
      if (error instanceof OrgUsageExportTooLargeError) {
        return jsonError(error.message, 400);
      }
      throw error;
    }
    if (!data) {
      return jsonError('Organization not found', 404);
    }

    const files = Object.fromEntries(
      Object.entries(buildOrgUsageCsvs(data)).map(([name, content]) => [name, strToU8(content)])
    );
    const zip = zipSync(files);

    await recordAdminAction(
      {
        ...adminActionContextFromHeaders(user, request.headers),
        trpcPath: '/admin/api/org-usage-export',
      },
      {
        action: 'org_usage.export',
        target: organizationActionTarget(params.organizationId),
        message: 'Exported organization usage',
        metadata: {
          organizationId: params.organizationId,
          from: params.from,
          to: params.to,
          organizationCount: data.organizations.length,
        },
      }
    );

    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(zip);
        controller.close();
      },
    });
    return zipDownloadResponse(stream, orgUsageExportFilename(params));
  }
);
