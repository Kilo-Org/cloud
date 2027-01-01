import { connection, type NextRequest } from 'next/server';
import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import { isAppOriginRequest } from '@kilocode/web-shared/lib/admin/admin-guard';
import { canCurrentUserExportApiRequestLogs } from '@/lib/admin/admin-permissions';
import {
  adminActionContextFromHeaders,
  auditedAdminRoute,
  recordAdminAction,
  setAdminAuditActor,
  type AdminActionEntry,
} from '@kilocode/web-shared/lib/admin/admin-action-audit';
import {
  jsonError,
  logExportAuditDetails,
  logExportFilename,
  parseLogExportFilters,
  streamBatchedZipExport,
  zipDownloadResponse,
  type LogExportFilters,
  type ZipEntryWriter,
} from '@/lib/admin/log-export';

type ExportRow = { id: string; created_at: string };
export type AdminLogExportPrepared<Row extends ExportRow> = {
  fetchBatch: (lastRow: Row | null) => Promise<Row[]>;
  remainingRows: (lastRow: Row) => Promise<number | 'some'>;
  writeRows: (rows: Row[], append: ZipEntryWriter, flush: () => Promise<void>) => Promise<void>;
  writeSummary?: (append: ZipEntryWriter) => void;
};
type PrepareResult<Row extends ExportRow> = AdminLogExportPrepared<Row> | Response;
type ExportRouteOptions<Params, Row extends ExportRow> = {
  auditAction: AdminActionEntry['action'];
  trpcPath: string;
  auditMessage: string;
  filenamePrefix: string;
  maxDurationSeconds: number;
  auditMetadata: (params: Params) => Record<string, unknown>;
  filenameSuffix: (params: Params) => string;
  parseParams: (searchParams: URLSearchParams) => Params | Response;
  prepare: (
    filters: LogExportFilters,
    params: Params
  ) => PrepareResult<Row> | Promise<PrepareResult<Row>>;
};

// A GET that writes: the export records its own row once it has matches.
export function createAdminLogExportRoute<Params, Row extends ExportRow>(
  options: ExportRouteOptions<Params, Row>
) {
  return auditedAdminRoute(
    { kind: 'handler', actions: [options.auditAction] },
    async (request: NextRequest): Promise<Response> => {
      if (!isAppOriginRequest(request.headers)) {
        return jsonError('Cross-origin request refused', 403);
      }
      const startedAt = Date.now();
      await connection();
      const { user, authFailedResponse, webSessionPepper } = await getUserFromAuth({
        adminOnly: true,
      });
      if (authFailedResponse) return authFailedResponse;
      setAdminAuditActor(user);
      const canExport = () => canCurrentUserExportApiRequestLogs(user.id, { webSessionPepper });
      if (!(await canExport())) return jsonError('API request log export access required', 403);

      const searchParams = request.nextUrl.searchParams;
      const params = options.parseParams(searchParams);
      if (params instanceof Response) return params;
      const parsedFilters = await parseLogExportFilters(searchParams);
      if (!parsedFilters.ok) return parsedFilters.response;
      const { filters } = parsedFilters;
      const prepared = await options.prepare(filters, params);
      if (prepared instanceof Response) return prepared;
      const firstBatch = await prepared.fetchBatch(null);
      if (firstBatch.length === 0) {
        return jsonError('No records found for the given criteria', 404);
      }
      const audit = logExportAuditDetails(filters);
      await recordAdminAction(
        { ...adminActionContextFromHeaders(user, request.headers), trpcPath: options.trpcPath },
        {
          action: options.auditAction,
          target: audit.target,
          message: options.auditMessage,
          metadata: { ...options.auditMetadata(params), ...audit.metadata },
        }
      );

      const stream = streamBatchedZipExport<Row>({
        startedAt,
        maxDurationSeconds: options.maxDurationSeconds,
        order: 'creation time',
        firstBatch,
        fetchBatch: prepared.fetchBatch,
        assertAuthorized: async () => {
          if (!(await canExport())) throw new Error('API request log export access required');
        },
        remainingRows: prepared.remainingRows,
        writeRows: prepared.writeRows,
        writeSummary: prepared.writeSummary,
      });
      return zipDownloadResponse(
        stream,
        logExportFilename(options.filenamePrefix, filters, options.filenameSuffix(params))
      );
    }
  );
}
