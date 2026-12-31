import type { NextRequest } from 'next/server';
import { NextResponse } from 'next/server';
import { captureException, setTags } from '@sentry/nextjs';
import { TRPCError } from '@trpc/server';
import { getHTTPStatusCodeFromError } from '@trpc/server/http';
import * as z from 'zod';
import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import {
  organizationRestAccessContext,
  StaffRequestRefusal,
} from '@kilocode/web-shared/routers/organizations/utils';
import { BoundedJsonTooLargeError, readBoundedFormData } from '@/lib/auth/bounded-json';
import {
  MAX_UPLOAD_SIZE_BYTES,
  streamIndexedChunks,
  type ChunkMetadata,
} from '@/lib/managed-index-chunking';
import { getIndexStorage } from '@/lib/code-indexing/storage';
import { BoundedBatchPipeline } from '@/lib/code-indexing/batch-pipeline';
import type { PreparedMilvusBatch } from '@/lib/code-indexing/milvus-storage';
import {
  CodeIndexingOrganizationIdSchema,
  type ChunkWithMetadata,
} from '@/lib/code-indexing/types';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { code_indexing_manifest } from '@kilocode/db/schema';
import {
  getCodeIndexOrganizationId,
  isCodeIndexingEntitlementDenial,
} from '@/routers/code-indexing/code-indexing-router';
import { trackCodeIndexingUpsert } from '@/lib/code-indexing/posthog-tracking';
import { createFlexibleAIAttributionTracker } from '@/lib/ai-attribution-service';
import {
  codeIndexingGoneResponse,
  isCodeIndexingEnabled,
} from '@/lib/code-indexing/availability.server';
import { codeIndexingSsoContext, codeIndexingUtsRoute } from '@/lib/code-indexing/uts';

const BATCH_SIZE = 4;
/** One indexable file plus its metadata fields and multipart framing. */
const MAX_UPSERT_BODY_BYTES = MAX_UPLOAD_SIZE_BYTES + 64 * 1024;
const UPSERT_BODY_DEADLINE_MS = 60_000;

const FormDataSchema = z.object({
  file: z.instanceof(File, { message: 'file must be a File object' }),
  organizationId: z.preprocess(
    value => (value === '' || value === null ? undefined : value),
    CodeIndexingOrganizationIdSchema
  ),
  projectId: z.string().min(1, { message: 'projectId is required' }),
  filePath: z.string().min(1, { message: 'filePath is required' }),
  fileHash: z.string().min(1, { message: 'fileHash is required' }),
  gitBranch: z.string().default('main'),
  isBaseBranch: z
    .string()
    .transform(val => val === 'true')
    .default(true),
});

type ErrorResponse = { error: string; message?: string };
type SuccessResponse = { success: true; chunksProcessed: number };

function fileTooLargeResponse(): NextResponse<ErrorResponse> {
  return NextResponse.json(
    { error: 'File too large', message: 'File size exceeds maximum allowed size of 1MB' },
    { status: 413 }
  );
}

/**
 * PUT /api/code-indexing/upsert-by-file
 *
 * Handles multipart file upload for code indexing with server-side chunking.
 * This endpoint:
 * 1. Receives a file via multipart/form-data along with metadata
 * 2. Deletes existing chunks for the file/org/branch combination
 * 3. Streams the file content through the chunker
 * 4. Generates embeddings for each chunk with controlled concurrency
 * 5. Inserts chunks into the database
 *
 * Form fields:
 * - file: The file to index (required)
 * - organizationId: UUID of the organization (required)
 * - projectId: Project identifier (required)
 * - filePath: Relative file path from workspace root (required)
 * - fileHash: SHA-256 hash of the file content (required)
 * - gitBranch: Git branch name (default: 'main')
 * - isBaseBranch: Whether this is a base branch (default: true)
 */
export async function PUT(
  request: NextRequest
): Promise<NextResponse<ErrorResponse | SuccessResponse>> {
  if (!isCodeIndexingEnabled()) {
    return codeIndexingGoneResponse();
  }

  const uts = codeIndexingUtsRoute('upsert', request.nextUrl.searchParams.get('organizationId'));
  const auth = await getUserFromAuth({ adminOnly: false, ...(uts && { uts }) });
  if (auth.authFailedResponse) {
    return auth.authFailedResponse;
  }
  const ctx = codeIndexingSsoContext(
    organizationRestAccessContext(auth, {
      headers: request.headers,
      method: request.method,
    })
  );

  try {
    let formData: FormData | undefined;
    try {
      formData = await readBoundedFormData(request, MAX_UPSERT_BODY_BYTES, {
        deadlineMs: UPSERT_BODY_DEADLINE_MS,
      });
    } catch (e) {
      if (!(e instanceof BoundedJsonTooLargeError)) throw e;
      return fileTooLargeResponse();
    }
    if (formData === undefined) {
      return NextResponse.json(
        { error: 'Invalid form data', message: 'Unable to parse form data' },
        { status: 400 }
      );
    }

    const rawData = {
      file: formData.get('file'),
      organizationId: formData.get('organizationId'),
      projectId: formData.get('projectId'),
      filePath: formData.get('filePath'),
      fileHash: formData.get('fileHash'),
      gitBranch: formData.get('gitBranch') || 'main',
      isBaseBranch: formData.get('isBaseBranch') || 'true',
    };

    const validationResult = FormDataSchema.safeParse(rawData);

    if (!validationResult.success) {
      const errors = validationResult.error.issues.map(
        (err: z.core.$ZodIssue) => `${err.path.join('.')}: ${err.message}`
      );
      console.log('zod errors', errors);
      return NextResponse.json(
        { error: 'Validation failed', message: errors.join(', ') },
        { status: 400 }
      );
    }

    const { file, projectId, filePath, fileHash, gitBranch, isBaseBranch } = validationResult.data;
    // The file size bounds the chunk count, and it is checked before the existing chunks of this
    // file are deleted: a refused upload leaves the index as it was.
    if (file.size > MAX_UPLOAD_SIZE_BYTES) return fileTooLargeResponse();
    if (
      auth.userBearerFamily === 'uts' &&
      (validationResult.data.organizationId || '').toLowerCase() !==
        (auth.organizationId || '').toLowerCase()
    ) {
      return NextResponse.json({ error: 'org_mismatch' }, { status: 403 });
    }

    const organizationId = await getCodeIndexOrganizationId(
      ctx,
      { organizationId: validationResult.data.organizationId },
      { actionClass: 'platform_write' }
    );

    const storage = getIndexStorage();
    const upload = storage.createUploadSession();

    setTags({
      projectId,
      gitBranch,
      filePath,
    });

    let chunksProcessed = 0;

    try {
      await upload.deleteByFilePath({
        organizationId,
        projectId,
        gitBranch,
        filePath,
      });

      const metadata: ChunkMetadata = {
        filePath,
        organizationId,
        projectId,
        gitBranch,
        isBaseBranch,
      };

      // Create tracker for AI attribution stats. It starts fetching attributions immediately so
      // that fetch overlaps with chunk streaming, and is awaited in getStats() after streaming.
      // On base branch: don't filter by branch so we match AI lines from any branch (merged code)
      // On feature branch: filter by this specific branch only
      const aiAttributionTracker = createFlexibleAIAttributionTracker({
        organization_id: organizationId,
        project_id: projectId,
        file_path: filePath,
        branch: isBaseBranch ? undefined : gitBranch,
      });

      let batch: ChunkWithMetadata[] = [];

      const userId = validationResult.data.organizationId ? null : ctx.user.id;

      const pipeline = new BoundedBatchPipeline<ChunkWithMetadata[], PreparedMilvusBatch>({
        prepare: batchToProcess => upload.prepareBatch(batchToProcess),
        upsert: prepared => upload.upsertPrepared(prepared),
      });

      try {
        for await (const { chunk, text } of streamIndexedChunks(file.stream(), metadata)) {
          // Process AI attribution stats for this chunk
          aiAttributionTracker.processChunk(chunk);

          batch.push({
            text,
            startLine: chunk.startLine,
            endLine: chunk.endLine,
            organizationId,
            userId,
            projectId,
            filePath,
            fileHash,
            gitBranch,
            isBaseBranch,
          });

          if (batch.length >= BATCH_SIZE) {
            chunksProcessed += batch.length;
            const batchToProcess = batch;
            batch = [];
            await pipeline.submit(batchToProcess);
          }
        }

        if (batch.length > 0) {
          chunksProcessed += batch.length;
          await pipeline.submit(batch);
        }

        await pipeline.drain();
      } catch (error) {
        await pipeline.settle();
        throw error;
      }

      const { totalLines, totalAiLines } = await aiAttributionTracker.getStats();

      // we upsert because there could be a race between multiple uploads of the same file
      await db
        .insert(code_indexing_manifest)
        .values({
          organization_id: organizationId,
          kilo_user_id: userId,
          project_id: projectId,
          git_branch: gitBranch,
          file_hash: fileHash,
          file_path: filePath,
          chunk_count: chunksProcessed,
          total_lines: totalLines,
          total_ai_lines: totalAiLines,
        })
        .onConflictDoUpdate({
          target: [
            code_indexing_manifest.organization_id,
            code_indexing_manifest.kilo_user_id,
            code_indexing_manifest.project_id,
            code_indexing_manifest.file_path,
            code_indexing_manifest.git_branch,
          ],
          set: {
            chunk_count: chunksProcessed,
            file_hash: fileHash,
            total_lines: totalLines,
            total_ai_lines: totalAiLines,
          },
        });

      trackCodeIndexingUpsert({
        organizationId,
        userId: ctx.user.id,
        projectId,
        hasGitBranch: Boolean(gitBranch),
        isBaseBranch,
        chunksProcessed,
        fileSizeBytes: file.size,
        success: true,
      });

      return NextResponse.json({
        success: true,
        chunksProcessed,
      });
    } catch (error) {
      trackCodeIndexingUpsert({
        organizationId,
        userId: ctx.user.id,
        projectId,
        hasGitBranch: Boolean(gitBranch),
        isBaseBranch,
        chunksProcessed,
        fileSizeBytes: file.size,
        success: false,
      });

      throw error;
    }
  } catch (error) {
    // A refused staff admission keeps the adapter's status and step-up detail;
    // it happens before any index write.
    if (error instanceof TRPCError && error.cause instanceof StaffRequestRefusal) {
      return error.cause.response;
    }
    // The documented refusal for an account or organization the index is not
    // enabled for, also before any index write. It is not an internal error.
    if (isCodeIndexingEntitlementDenial(error)) {
      return NextResponse.json({ error: error.message, message: error.message }, { status: 403 });
    }
    // Other client refusals (such as a mismatched organization scope) keep their
    // status and message instead of being reported as an internal error.
    if (error instanceof TRPCError) {
      const status = getHTTPStatusCodeFromError(error);
      if (status < 500 || error.code === 'SERVICE_UNAVAILABLE') {
        return NextResponse.json({ error: error.message, message: error.message }, { status });
      }
    }
    const message = 'An error occurred while processing the file';
    console.error('[code-indexing-upsert-by-file]', message);
    captureException(new Error(message), {
      extra: {
        url: request.url,
        method: request.method,
      },
    });

    return NextResponse.json({ error: 'Internal Server Error', message }, { status: 500 });
  }
}
