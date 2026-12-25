/**
 * Client module for communicating with the AI Attribution Worker service
 */

import crypto from 'crypto';
import {
  STS_AI_ATTRIBUTION_ADMIN_READ,
  STS_AI_ATTRIBUTION_ADMIN_WRITE,
} from '@kilocode/sts-contracts';
import {
  AdminDebugDataCursor,
  AttributionEventResponse,
  AttributionTrackResponse,
  type AdminTrackAttributionRequest,
  type AttributionTrackResult,
} from '@kilocode/worker-utils/ai-attribution-contracts';
import { readServerSecret } from '@kilocode/web-shared/lib/server-secret';
import {
  resolveServiceSenderAuth,
  serviceSenderHeaders,
} from '@kilocode/web-shared/lib/service-sender-auth';
import 'server-only';
import { z } from 'zod';

const AI_ATTRIBUTION_PRODUCTION_ORIGIN = 'https://ai-attribution.kiloapps.io';
const AI_ATTRIBUTION_SERVICE_URL = AI_ATTRIBUTION_PRODUCTION_ORIGIN;

/** The STS contract of one admin route: read for the GETs, write for the DELETE and POST. */
type AttributionAdminScope =
  | typeof STS_AI_ATTRIBUTION_ADMIN_READ
  | typeof STS_AI_ATTRIBUTION_ADMIN_WRITE;

/** The `legacy` arm's credential; never read under `sts`. */
async function readLegacyAttributionAdminHeaders(): Promise<Record<string, string>> {
  const secret = await readServerSecret('AI_ATTRIBUTION_ADMIN_SECRET');
  if (!secret) throw new Error('AI_ATTRIBUTION_ADMIN_SECRET is not configured');
  try {
    // Constructing a `Headers` validates the bytes; an invalid value would make `fetch` throw.
    new Headers({ 'X-Admin-Secret': secret });
  } catch {
    throw new Error('AI Attribution authorization header is invalid');
  }
  return { 'X-Admin-Secret': secret };
}

/**
 * The init of every `/admin/*` request: the route's exact STS contract selects the token scope, so
 * the GETs send `ai-attribution:admin.read` and the DELETE and POST send
 * `ai-attribution:admin.write`. `legacy` sends the secret as before; a refused switch or a failed
 * mint throws before `fetch`, and `sts` never falls back to the secret.
 */
async function attributionAdminRequestInit(
  scope: AttributionAdminScope,
  method: 'GET' | 'DELETE' | 'POST',
  body?: unknown
): Promise<RequestInit> {
  const sender = resolveServiceSenderAuth({
    url: AI_ATTRIBUTION_SERVICE_URL,
    productionOrigin: AI_ATTRIBUTION_PRODUCTION_ORIGIN,
    runtime: process.env,
  });
  const headers = await serviceSenderHeaders({
    sender,
    variable: 'AI_ATTRIBUTION_SERVICE_URL',
    label: 'ai attribution admin',
    request: scope,
    // Evaluated only in the `legacy` arm.
    legacyHeaders: readLegacyAttributionAdminHeaders,
  });
  // The token is for this origin only; a redirect never carries it on.
  return {
    method,
    headers: body === undefined ? headers : { ...headers, 'Content-Type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    redirect: 'error',
  };
}

// Schema for debug data response from the worker
const LineRecord = z.object({
  id: z.number(),
  attributions_metadata_id: z.number(),
  line_number: z.number(),
  line_hash: z.string(),
});

const AttributionRecord = z.object({
  id: z.number(),
  user_id: z.string(),
  organization_id: z.string().nullable(),
  project_id: z.string(),
  branch: z.string(),
  file_path: z.string(),
  status: z.string(),
  task_id: z.string().nullable(),
  created_at: z.string(),
  lines_added: z.array(LineRecord),
  lines_removed: z.array(LineRecord),
  lines_added_count: z.number().optional(),
  lines_removed_count: z.number().optional(),
});

const DebugDataSummary = z.object({
  total_attributions: z.number(),
  total_lines_added: z.number(),
  total_lines_removed: z.number(),
  by_status: z.record(z.string(), z.number()),
  by_branch: z.record(z.string(), z.number()),
});

const DebugDataResponse = z.discriminatedUnion('success', [
  z.object({
    success: z.literal(true),
    data: z.object({
      doKey: z.string(),
      attributions: z.array(AttributionRecord),
      summary: DebugDataSummary,
      // Optional because a Worker deploy that fails or runs late leaves the
      // previous worker answering this route without it.
      instance_summary: DebugDataSummary.optional(),
      nextCursor: AdminDebugDataCursor.nullable().optional(),
    }),
  }),
  z.object({
    success: z.literal(false),
    error: z.string(),
  }),
]);

export type AIAttributionDebugData = z.infer<typeof DebugDataResponse>;

/** Discards an upstream response body without reading it. */
async function cancelResponseBody(response: Response): Promise<void> {
  if (response.body === null) return;
  await response.body.cancel().catch(() => undefined);
}

/** Turns a non-OK upstream reply into a caller-safe error without reading its body. */
async function upstreamStatusError(response: Response): Promise<AIAttributionServiceError> {
  await cancelResponseBody(response);
  return new AIAttributionServiceError(
    'upstream_error',
    response.status,
    `AI Attribution service error (${response.status})`
  );
}

/** Parses a JSON response with a fixed error message so parser details never escape. */
async function parseAttributionResponse<T>(
  response: Response,
  schema: { parse(input: unknown): T }
): Promise<T> {
  try {
    return schema.parse(await response.json());
  } catch {
    throw new AIAttributionServiceError(
      'upstream_error',
      response.status,
      'AI Attribution service returned an invalid response'
    );
  }
}

const DeleteAttributionResponse = z.discriminatedUnion('success', [
  z.object({
    success: z.literal(true),
    data: z.object({
      deleted: z.literal(true),
      attribution_id: z.number(),
    }),
  }),
  z.object({
    success: z.literal(false),
    error: z.string(),
  }),
]);

export type DeleteAttributionResult = z.infer<typeof DeleteAttributionResponse>;

/**
 * Compute a SHA-1 hash of a line's content for AI attribution matching.
 * Normalizes the content by:
 * 1. Removing line endings for consistent hashing across platforms
 * 2. Trimming all leading/trailing whitespace to handle indentation changes
 *
 * IMPORTANT: This must match the hashing algorithm in the VS Code extension!
 */
function computeLineHash(lineContent: string): string {
  // 1. Remove line endings for consistent hashing across platforms
  // 2. Trim all leading/trailing whitespace to handle indentation changes
  const normalized = lineContent.replace(/\r?\n$/, '').trim();
  return crypto.createHash('sha1').update(normalized, 'utf8').digest('hex');
}

type GetFileAIAttributionsParams = {
  organization_id: string;
  project_id: string;
  file_path: string;
  branch?: string;
};

const GetAttributionEventsResponse = z.discriminatedUnion('success', [
  z.object({
    success: z.literal(true),
    data: z.object({
      events: z.array(AttributionEventResponse),
    }),
  }),
  z.object({
    success: z.literal(false),
    error: z.string(),
  }),
]);

type AIAttributionTrackerParams = {
  organization_id: string;
  project_id: string;
  file_path: string;
  branch?: string;
};

/**
 * Fetches AI attribution events for a specific file from the AI Attribution Worker.
 * Returns an array of attribution events, each containing ordered line hashes.
 * This is the preferred method for flexible retention calculation using ordered line hashes.
 *
 * @param params - The file identification parameters
 * @returns Array of attribution events with ordered line hashes
 * @throws Error if the request fails or returns an error response
 */
export async function getFileAttributionEvents(
  params: GetFileAIAttributionsParams
): Promise<AttributionEventResponse[]> {
  const url = new URL('/admin/attribution-events', AI_ATTRIBUTION_SERVICE_URL);
  url.searchParams.set('organization_id', params.organization_id);
  url.searchParams.set('project_id', params.project_id);
  url.searchParams.set('file_path', params.file_path);
  if (params.branch) {
    url.searchParams.set('branch', params.branch);
  }

  const response = await fetch(
    url.toString(),
    await attributionAdminRequestInit(STS_AI_ATTRIBUTION_ADMIN_READ, 'GET')
  );

  if (!response.ok) {
    throw await upstreamStatusError(response);
  }

  const json = await parseAttributionResponse(response, GetAttributionEventsResponse);

  if (!json.success) {
    throw new AIAttributionServiceError(
      'upstream_error',
      response.status,
      'AI Attribution service returned an error response'
    );
  }

  return json.data.events;
}

/**
 * Returns the specific indices in the file that match the AI history using a greedy
 * in-order line-hash matcher with a bounded forward lookahead.
 * This is used by the Attribution Bitmap approach to "paint" which file lines
 * are AI-attributed.
 *
 * @param aiHashes - Ordered hashes from an AI attribution event
 * @param fileHashes - Ordered hashes from the current file
 * @param options - Configuration options
 * @returns Array of file indices that match the AI hashes (in order)
 */
function getAttributedIndices(
  aiHashes: string[],
  fileHashes: string[],
  options: {
    /** Maximum lines to look ahead when searching for a match (default: 50) */
    lookaheadLimit?: number;
  } = {}
): number[] {
  const { lookaheadLimit = 50 } = options;

  let aiIndex = 0;
  let fileIndex = 0;
  const matchedIndices: number[] = [];

  while (aiIndex < aiHashes.length && fileIndex < fileHashes.length) {
    const currentAiHash = aiHashes[aiIndex];

    if (currentAiHash === fileHashes[fileIndex]) {
      // MATCH: Record the file index
      matchedIndices.push(fileIndex);
      aiIndex++;
      fileIndex++;
    } else {
      // MISMATCH: User might have inserted lines.
      // Scan ahead in file to see if the current AI line appears later.
      let foundAhead = false;

      for (let k = 1; k <= lookaheadLimit && fileIndex + k < fileHashes.length; k++) {
        if (fileHashes[fileIndex + k] === currentAiHash) {
          // Found it! Skip to that position
          fileIndex += k;
          foundAhead = true;
          break;
        }
      }

      if (foundAhead) {
        continue;
      } else {
        // The AI line is genuinely missing (deleted).
        aiIndex++;
      }
    }
  }

  return matchedIndices;
}

/**
 * Creates a flexible AI attribution tracker using the Attribution Bitmap approach.
 * This tracker tolerates line insertions, deletions, and shifts, but does not handle
 * AI lines reordered out of sequence.
 *
 * The key insight is to track which **file indices** are AI-attributed rather than
 * counting matches. Each attribution event "paints" indices on a bitmap (Set).
 * This guarantees the count never exceeds the file's total lines.
 *
 * Benefits:
 * - Idempotent: If two events match the same line, it's only counted once
 * - Insertion/deletion tolerant: Inserted user lines are skipped within the lookahead window
 *   and deleted AI lines are skipped; reordered AI lines are not re-matched
 * - Accurate coverage: Answers "Is this line backed by any AI history?"
 */
export function createFlexibleAIAttributionTracker(params: AIAttributionTrackerParams) {
  // Use a Set to track which line numbers we've already processed (for deduplication)
  const processedLines = new Set<number>();
  // Collect hashes in order as we encounter them
  const fileHashes: string[] = [];
  let attributionFetchFailed = false;

  // Start the fetch immediately so it overlaps with chunk streaming, and catch here (not in
  // getStats) so a failure while streaming never becomes an unhandled rejection.
  const attributionEventsPromise = getFileAttributionEvents(params).catch(error => {
    // Log but don't fail - AI attribution tracking is optional. Never log file paths, branch
    // names, project identifiers, raw error messages, stacks or the error object itself.
    attributionFetchFailed = true;
    const status = error instanceof AIAttributionServiceError ? error.status : undefined;
    console.warn('Failed to fetch AI attribution events, skipping AI line counting', {
      organization_id: params.organization_id,
      errorName: error instanceof Error ? error.name : typeof error,
      ...(status === undefined ? {} : { status }),
    });
    return null;
  });

  return {
    /**
     * Process a chunk and collect file hashes.
     * We collect all hashes first and calculate attribution at the end.
     *
     * Note: Chunks may overlap (for embedding context), so we deduplicate by line number.
     * We use a Set to track processed lines and push hashes to a dense array in order.
     */
    processChunk(chunk: { codeChunk: string; startLine: number }) {
      if (attributionFetchFailed) return;

      const chunkLines = chunk.codeChunk.split('\n');

      for (let i = 0; i < chunkLines.length; i++) {
        const lineNumber = chunk.startLine + i;

        // Skip lines we've already processed (handles overlapping chunks)
        if (processedLines.has(lineNumber)) {
          continue;
        }
        processedLines.add(lineNumber);

        // Add hash to the dense array (in order of first encounter)
        fileHashes.push(computeLineHash(chunkLines[i]));
      }
    },

    /**
     * Get the final stats using the Attribution Bitmap approach.
     * Returns null values if no attribution events were found.
     *
     * Instead of counting matches per event and summing, we:
     * 1. Create a Set (bitmap) of file indices
     * 2. For each attribution event, find which file indices match via greedy lookahead
     * 3. "Paint" those indices onto the bitmap
     * 4. The bitmap size is the total AI lines (guaranteed ≤ file size)
     */
    async getStats() {
      const attributionEvents = await attributionEventsPromise;
      if (!attributionEvents) {
        return {
          totalLines: null,
          totalAiLines: null,
          retentionScore: null,
        };
      }
      if (attributionEvents.length === 0) {
        return {
          totalLines: fileHashes.length || null,
          totalAiLines: null,
          retentionScore: null,
        };
      }

      const totalLines = fileHashes.length;

      if (totalLines === 0) {
        return {
          totalLines: null,
          totalAiLines: null,
          retentionScore: null,
        };
      }

      // Create the Attribution Bitmap - tracks which file indices are AI-attributed
      const attributedLineIndices = new Set<number>();

      // Process each attribution event and "paint" the bitmap
      for (const event of attributionEvents) {
        const matchedIndices = getAttributedIndices(event.lineHashes, fileHashes);

        // Paint the bitmap with matched indices
        for (const index of matchedIndices) {
          attributedLineIndices.add(index);
        }
      }

      // The bitmap size is the total AI lines
      // This is mathematically guaranteed to never exceed totalLines
      const aiLinesInFile = attributedLineIndices.size;

      return {
        totalLines,
        totalAiLines: aiLinesInFile,
        // Retention score: percentage of file that is AI-attributed
        retentionScore: aiLinesInFile / totalLines,
      };
    },
  };
}

/**
 * Fetches debug data for a specific file's Durable Object from the AI Attribution Worker.
 * This is used by the admin panel to display attribution debugging information.
 *
 * @param params - The file identification parameters
 * @returns The debug data including all attributions and summary statistics
 * @throws Error if the request fails or returns an error response
 */
export async function getAIAttributionDebugData(
  params: GetFileAIAttributionsParams & {
    limit?: number;
    cursor?: AdminDebugDataCursor | null;
  }
): Promise<AIAttributionDebugData> {
  const url = new URL('/admin/debug-data', AI_ATTRIBUTION_SERVICE_URL);
  url.searchParams.set('organization_id', params.organization_id);
  url.searchParams.set('project_id', params.project_id);
  url.searchParams.set('file_path', params.file_path);
  if (params.branch) {
    url.searchParams.set('branch', params.branch);
  }
  if (params.limit !== undefined) {
    url.searchParams.set('limit', String(params.limit));
  }
  if (params.cursor) {
    url.searchParams.set('cursor', JSON.stringify(params.cursor));
  }

  const response = await fetch(
    url.toString(),
    await attributionAdminRequestInit(STS_AI_ATTRIBUTION_ADMIN_READ, 'GET')
  );

  if (!response.ok) {
    throw await upstreamStatusError(response);
  }

  return parseAttributionResponse(response, DebugDataResponse);
}

type DeleteAttributionParams = {
  organization_id: string;
  project_id: string;
  file_path: string;
  attribution_id: number;
};

/** The failure classes of one `POST /admin/attributions/track` request that callers translate. */
export type AIAttributionTrackFailure =
  | 'bad_request'
  | 'payload_too_large'
  | 'too_many_requests'
  | 'upstream_error';

/**
 * A tracking refusal with a stable failure class and a caller-safe message. The Worker's raw
 * response body (and malformed success payloads) never reach this error's message.
 */
export class AIAttributionServiceError extends Error {
  constructor(
    readonly failure: AIAttributionTrackFailure,
    readonly status: number,
    message: string
  ) {
    super(message);
    this.name = 'AIAttributionServiceError';
  }
}

const TRACK_STATUS_FAILURES = new Map<
  number,
  { failure: AIAttributionTrackFailure; message: string }
>([
  [400, { failure: 'bad_request', message: 'Invalid attribution tracking request' }],
  [
    413,
    { failure: 'payload_too_large', message: 'Attribution tracking request body is too large' },
  ],
  [
    429,
    { failure: 'too_many_requests', message: 'Too many attribution requests; try again later' },
  ],
]);

function trackResponseFailure(status: number): AIAttributionServiceError {
  const known = TRACK_STATUS_FAILURES.get(status);
  if (known !== undefined)
    return new AIAttributionServiceError(known.failure, status, known.message);
  return new AIAttributionServiceError(
    'upstream_error',
    status,
    'AI Attribution service request failed'
  );
}

/**
 * Records an organization-scoped line attribution through the Worker's internal admin write route.
 * The caller's user and organization are verified by the web tRPC router before this call.
 */
export async function trackAIAttribution(
  params: AdminTrackAttributionRequest
): Promise<AttributionTrackResult> {
  const url = new URL('/admin/attributions/track', AI_ATTRIBUTION_SERVICE_URL);

  const response = await fetch(
    url.toString(),
    await attributionAdminRequestInit(STS_AI_ATTRIBUTION_ADMIN_WRITE, 'POST', params)
  );

  if (!response.ok) {
    // Cancel the body rather than reading it: upstream error text must never surface to callers.
    await cancelResponseBody(response);
    throw trackResponseFailure(response.status);
  }

  const json = await parseAttributionResponse(response, AttributionTrackResponse);
  if (!json.success) {
    throw new AIAttributionServiceError(
      'upstream_error',
      response.status,
      'AI Attribution service rejected the tracking request'
    );
  }

  return json.data;
}

/**
 * Deletes a single attribution and its associated lines added/removed records.
 * This is used by the admin panel to clean up attribution data.
 *
 * @param params - The attribution identification parameters
 * @returns The result indicating whether the attribution was deleted
 * @throws Error if the request fails
 */
export async function deleteAIAttribution(
  params: DeleteAttributionParams
): Promise<DeleteAttributionResult> {
  const url = new URL(`/admin/attribution/${params.attribution_id}`, AI_ATTRIBUTION_SERVICE_URL);
  url.searchParams.set('organization_id', params.organization_id);
  url.searchParams.set('project_id', params.project_id);
  url.searchParams.set('file_path', params.file_path);

  const response = await fetch(
    url.toString(),
    await attributionAdminRequestInit(STS_AI_ATTRIBUTION_ADMIN_WRITE, 'DELETE')
  );

  if (!response.ok) {
    throw await upstreamStatusError(response);
  }

  return parseAttributionResponse(response, DeleteAttributionResponse);
}
