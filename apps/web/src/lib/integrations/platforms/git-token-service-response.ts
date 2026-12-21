import 'server-only';

import { readBoundedStream } from '@kilocode/worker-utils/bounded-stream-reader';

/**
 * Read a git-token-service JSON response with a hard byte cap. The
 * `Content-Length` guard only runs when the header is present, so a chunked
 * response — or one whose header understates its body — would otherwise
 * buffer the whole body before the size check, leaving the cap unenforced.
 * The body is streamed with the cap counted per chunk and the reader cancelled
 * on breach. A missing body, non-JSON content type, invalid or oversized
 * declared length, over-cap stream, malformed UTF-8, or malformed JSON all
 * reject, and each caller's catch maps that rejection to its own unavailable
 * or fallback result.
 */
export async function readBoundedGitTokenServiceJson(
  response: Response,
  maxBytes: number
): Promise<unknown> {
  if (!response.body) throw new Error('invalid_response');
  const contentType = response.headers.get('Content-Type')?.split(';', 1)[0].trim().toLowerCase();
  if (contentType !== 'application/json') throw new Error('invalid_response');
  const contentLength = response.headers.get('Content-Length');
  if (contentLength && (!/^[0-9]+$/.test(contentLength) || Number(contentLength) > maxBytes)) {
    throw new Error('invalid_response');
  }

  const read = await readBoundedStream(response.body, maxBytes);
  if (!read.ok) throw new Error('invalid_response');
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(read.bytes));
}
