import { readBoundedText } from '../request-body';

const TRACE_MAX_BYTES = 4 * 1024;

/**
 * The Cloudflare data center this object runs in, from the edge trace of an outbound request, or
 * null when the trace does not answer within 2 seconds. A Durable Object never moves, so an object
 * asks once: a signer when it creates its first keys, a key-set shard when it first answers.
 */
export async function dataCenter(): Promise<string | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 2000);
  let response: Response | undefined;
  try {
    response = await fetch('https://www.cloudflare.com/cdn-cgi/trace', {
      signal: controller.signal,
    });
    if (response.status !== 200) {
      await cancelBody(response);
      return null;
    }
    const text = await readBoundedText(response.body, TRACE_MAX_BYTES);
    if (text === null) return null;
    return /^colo=([A-Z]{3})$/m.exec(text)?.[1] ?? null;
  } catch {
    if (response !== undefined) await cancelBody(response);
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/** Releases an unread trace body so its connection does not linger after a refusal or failure. */
async function cancelBody(response: Response): Promise<void> {
  try {
    await response.body?.cancel();
  } catch {
    // An already-aborted or disturbed body needs no release; the answer is null either way.
  }
}
