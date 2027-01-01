import { connection, type NextRequest } from 'next/server';
import * as z from 'zod';
import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { api_request_log_2 } from '@kilocode/db/schema';
import { and, eq, asc, count, inArray, like, type SQL } from 'drizzle-orm';
import {
  apiRequestLogBlobKey,
  apiRequestLogBlobSchema,
  getApiRequestLogBlob,
} from '@kilocode/web-shared/lib/r2/api-request-log';
import { canCurrentUserExportApiRequestLogs } from '@/lib/admin/admin-permissions';
import { isAppOriginRequest } from '@kilocode/web-shared/lib/admin/admin-guard';
import {
  adminActionContextFromHeaders,
  auditedAdminRoute,
  recordAdminAction,
  setAdminAuditActor,
} from '@kilocode/web-shared/lib/admin/admin-action-audit';
import {
  buildLogExportFilterConditions,
  formatExportPayload,
  formatTimestamp,
  jsonError,
  keysetAfterCondition,
  logExportAuditDetails,
  logExportFilename,
  parseLogExportFilters,
  streamBatchedZipExport,
  zipDownloadResponse,
  type LogExportFilters,
} from '@/lib/admin/log-export';
import { escapeLikePattern } from '@/lib/sql-like';
import { MAX_LOG_EXPORT_IDS, splitIdList } from '@/lib/admin/log-export-ids';

// Downloading all logs for a heavy user can take a while. Without a raised
// maxDuration the Vercel function was killed mid-stream, producing a ZIP
// without a central directory record. macOS Archive Utility then refused to
// extract it ("Error 79 - Inappropriate file type or format").
export const maxDuration = 1800;

const BATCH_SIZE = 100;
const BLOB_LOAD_CONCURRENCY = 8;
const FLUSH_ENTRY_INTERVAL = 20;
const FLUSH_BYTE_THRESHOLD = 2 * 1024 * 1024;

type Row = { id: string; created_at: string };

type LoadedBlob = { files: { kind: string; value: unknown }[] } | { loadError: string };

async function loadBlob(row: Row): Promise<LoadedBlob> {
  let key: string;
  try {
    key = apiRequestLogBlobKey(row);
  } catch (error) {
    return { loadError: `Failed to derive the R2 key of ${row.id}: ${String(error)}` };
  }
  let body: string | null;
  try {
    body = await getApiRequestLogBlob(key);
  } catch (error) {
    return { loadError: `Failed to load ${key} from R2: ${String(error)}` };
  }
  if (body === null) {
    return { loadError: `Failed to load ${key} from R2: Object not found` };
  }
  try {
    const blob = apiRequestLogBlobSchema.parse(JSON.parse(body));
    return {
      files: [
        { kind: 'request', value: blob.request },
        { kind: 'response', value: blob.response },
        ...(blob.response_truncated
          ? [{ kind: 'capture', value: { response_truncated: true } }]
          : []),
        ...(blob.enkrypt?.length ? [{ kind: 'enkrypt', value: blob.enkrypt }] : []),
        ...(blob.error ? [{ kind: 'error', value: blob.error }] : []),
      ],
    };
  } catch {
    return { loadError: `Failed to decode ${key} from R2: Invalid API request log envelope` };
  }
}

function buildFilter(
  { userId, organizationId, start, end, modelPrefix, sessionId }: LogExportFilters,
  ids: string[],
  generationIds: string[]
) {
  const conditions: SQL[] = buildLogExportFilterConditions(
    { userId, organizationId, start, end },
    {
      kiloUserId: api_request_log_2.kilo_user_id,
      organizationId: api_request_log_2.organization_id,
      createdAt: api_request_log_2.created_at,
    }
  );
  if (ids.length > 0) {
    conditions.push(inArray(api_request_log_2.id, ids));
  }
  if (generationIds.length > 0) {
    conditions.push(inArray(api_request_log_2.generation_id, generationIds));
  }
  if (modelPrefix) {
    conditions.push(like(api_request_log_2.requested_model, `${escapeLikePattern(modelPrefix)}%`));
  }
  if (sessionId) {
    conditions.push(eq(api_request_log_2.session_id, sessionId));
  }
  return and(...conditions);
}

const keysetColumns = {
  id: api_request_log_2.id,
  createdAt: api_request_log_2.created_at,
};

// A GET that writes: the export records its own row once it has matches.
export const GET = auditedAdminRoute(
  { kind: 'handler', actions: ['api_request_log.download'] },
  async (request: NextRequest) => {
    if (!isAppOriginRequest(request.headers)) {
      return jsonError('Cross-origin request refused', 403);
    }
    const startedAt = Date.now();
    await connection();

    const { user, authFailedResponse, webSessionPepper } = await getUserFromAuth({
      adminOnly: true,
    });
    if (authFailedResponse) {
      return authFailedResponse;
    }
    setAdminAuditActor(user);
    if (!(await canCurrentUserExportApiRequestLogs(user.id, { webSessionPepper }))) {
      return jsonError('API request log export access required', 403);
    }

    const searchParams = request.nextUrl.searchParams;
    const ids = splitIdList(...searchParams.getAll('id'));
    const generationIds = splitIdList(...searchParams.getAll('generationId'));
    if (ids.length > MAX_LOG_EXPORT_IDS || generationIds.length > MAX_LOG_EXPORT_IDS) {
      return jsonError(
        `Too many IDs. Use at most ${MAX_LOG_EXPORT_IDS} log IDs and ${MAX_LOG_EXPORT_IDS} generation IDs.`,
        400
      );
    }
    const invalidId = ids.find(id => !z.uuid().safeParse(id).success);
    if (invalidId !== undefined) {
      return jsonError(`Invalid log ID ${JSON.stringify(invalidId)}. Use the usage UUID.`, 400);
    }

    const parsedFilters = await parseLogExportFilters(searchParams);
    if (!parsedFilters.ok) {
      return parsedFilters.response;
    }
    const { filters } = parsedFilters;
    const filter = buildFilter(filters, ids, generationIds);
    const fetchBatch = (lastRow: Row | null): Promise<Row[]> =>
      db
        .select({ id: api_request_log_2.id, created_at: api_request_log_2.created_at })
        .from(api_request_log_2)
        .where(lastRow ? and(filter, keysetAfterCondition(keysetColumns, lastRow)) : filter)
        .orderBy(asc(api_request_log_2.created_at), asc(api_request_log_2.id))
        .limit(BATCH_SIZE);

    const firstBatch = await fetchBatch(null);
    if (firstBatch.length === 0) {
      return jsonError('No records found for the given criteria', 404);
    }

    const audit = logExportAuditDetails(filters);
    await recordAdminAction(
      {
        ...adminActionContextFromHeaders(user, request.headers),
        trpcPath: '/admin/api/api-request-log/download',
      },
      {
        action: 'api_request_log.download',
        target: audit.target,
        message: 'Started API request log ZIP export',
        metadata: {
          logIds: ids.length > 0 ? ids : null,
          generationIdCount: generationIds.length,
          ...audit.metadata,
        },
      }
    );

    const stream = streamBatchedZipExport<Row>({
      startedAt,
      maxDurationSeconds: maxDuration,
      order: 'creation time',
      firstBatch,
      fetchBatch,
      assertAuthorized: async () => {
        if (!(await canCurrentUserExportApiRequestLogs(user.id, { webSessionPepper }))) {
          throw new Error('API request log export access required');
        }
      },
      remainingRows: async lastRow => {
        const [remaining] = await db
          .select({ total: count() })
          .from(api_request_log_2)
          .where(and(filter, keysetAfterCondition(keysetColumns, lastRow)));
        return remaining.total;
      },
      writeRows: async (rows, append, flush) => {
        const pending = new Map<number, Promise<LoadedBlob>>();
        let nextIndex = 0;
        let bufferedEntries = 0;
        let bufferedBytes = 0;
        const appendAndMaybeFlush = async (content: string, name: string) => {
          append(content, name);
          bufferedEntries += 1;
          bufferedBytes += content.length;
          if (bufferedEntries >= FLUSH_ENTRY_INTERVAL || bufferedBytes >= FLUSH_BYTE_THRESHOLD) {
            bufferedEntries = 0;
            bufferedBytes = 0;
            await flush();
          }
        };
        const fill = () => {
          while (pending.size < BLOB_LOAD_CONCURRENCY && nextIndex < rows.length) {
            const index = nextIndex++;
            pending.set(index, loadBlob(rows[index]));
          }
        };
        fill();
        for (let index = 0; index < rows.length; index++) {
          const row = rows[index];
          const load = pending.get(index);
          pending.delete(index);
          if (!load) continue;
          const blob = await load;
          fill();
          const prefix = `${formatTimestamp(row.created_at)}_${row.id}`;
          if ('loadError' in blob) {
            await appendAndMaybeFlush(blob.loadError, `${prefix}_load-error.txt`);
            continue;
          }
          for (const { kind, value } of blob.files) {
            const { content, isJson } = formatExportPayload(value);
            if (content) {
              await appendAndMaybeFlush(content, `${prefix}_${kind}.${isJson ? 'json' : 'txt'}`);
            }
          }
        }
      },
    });

    const suffix = ids.length === 1 ? `_id-${ids[0]}` : ids.length > 1 ? `_${ids.length}-ids` : '';
    return zipDownloadResponse(stream, logExportFilename('api-request-log', filters, suffix));
  }
);
