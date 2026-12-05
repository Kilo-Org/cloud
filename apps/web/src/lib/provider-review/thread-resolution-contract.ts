/**
 * Contract for the default-off "resolve fixed review threads" output.
 *
 * The model never calls a provider. It may only name prior Kilo review comment
 * ids from a bounded candidate list generated at dispatch, together with the
 * evidence the follow-up review used to conclude the reported problem is fixed.
 * The authenticated completion callback validates every reference against its
 * dispatch-time binding, rechecks live provider state and performs the write.
 */
import { z } from 'zod';

export const THREAD_RESOLUTION_MARKER_PREFIX = '<!-- kilo-review-thread-resolution:v1';
export const THREAD_RESOLUTION_MARKER_SUFFIX = '-->';
export const THREAD_RESOLUTION_MAX_CANDIDATES = 10;
export const THREAD_RESOLUTION_MAX_EVIDENCE_CHARS = 600;
export const THREAD_RESOLUTION_MAX_MANIFEST_BYTES = 16 * 1024;

const ThreadResolutionEvidenceSchema = z
  .object({
    /** Prior Kilo review comment id the thread root carries. */
    commentId: z.number().int().positive(),
    /** What made the original finding fail, in the reviewer's words. */
    rootCause: z.string().trim().min(1).max(THREAD_RESOLUTION_MAX_EVIDENCE_CHARS),
    /** The concrete code change at the reviewed head that prevents it. */
    change: z.string().trim().min(1).max(THREAD_RESOLUTION_MAX_EVIDENCE_CHARS),
  })
  .strict();

export const ThreadResolutionManifestSchema = z
  .object({
    resolved: z.array(ThreadResolutionEvidenceSchema).max(THREAD_RESOLUTION_MAX_CANDIDATES),
  })
  .strict();

export type ThreadResolutionEvidence = z.infer<typeof ThreadResolutionEvidenceSchema>;
export type ThreadResolutionManifest = z.infer<typeof ThreadResolutionManifestSchema>;

export type ThreadResolutionManifestParseResult =
  | { status: 'parsed'; manifest: ThreadResolutionManifest }
  | { status: 'absent' | 'invalid' };

/**
 * Parse the final marker in an assistant response. The marker may span lines so
 * a reviewer can write readable evidence; the last complete marker wins when a
 * response mentions the protocol more than once. The close is the first `-->`
 * after the marker's prefix, so a following analytics or Council marker is
 * never folded into the JSON. Output is capped before JSON parsing so a
 * malformed or hostile response cannot grow unbounded.
 */
export function parseThreadResolutionManifest(
  sourceText: string | null | undefined
): ThreadResolutionManifestParseResult {
  if (!sourceText) return { status: 'absent' };

  const start = sourceText.lastIndexOf(THREAD_RESOLUTION_MARKER_PREFIX);
  if (start < 0) return { status: 'absent' };

  const contentStart = start + THREAD_RESOLUTION_MARKER_PREFIX.length;
  const end = sourceText.indexOf(THREAD_RESOLUTION_MARKER_SUFFIX, contentStart);
  if (end < 0) return { status: 'invalid' };
  if (end - contentStart > THREAD_RESOLUTION_MAX_MANIFEST_BYTES) return { status: 'invalid' };

  let parsed: unknown;
  try {
    parsed = JSON.parse(sourceText.slice(contentStart, end).trim());
  } catch {
    return { status: 'invalid' };
  }

  const manifest = ThreadResolutionManifestSchema.safeParse(parsed);
  return manifest.success ? { status: 'parsed', manifest: manifest.data } : { status: 'invalid' };
}
