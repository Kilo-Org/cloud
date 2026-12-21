const ERROR_BODY_READ_TIMEOUT_MS = 1_000;
const MAX_ERROR_BODY_CHARS = 16 * 1024;

/**
 * Reads an upstream error body as JSON, giving up (null) on a slow, oversized, aborted or
 * unparseable one. Consumes the response; pass a clone to keep the original readable.
 */
export async function readBoundedErrorBody(response: Response): Promise<unknown> {
  const reader = response.body?.getReader();
  if (!reader) return null;
  const timeout = setTimeout(
    () => void reader.cancel().catch(() => {}),
    ERROR_BODY_READ_TIMEOUT_MS
  );
  const decoder = new TextDecoder();
  let text = '';
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      text += decoder.decode(value, { stream: true });
      if (text.length > MAX_ERROR_BODY_CHARS) return null;
    }
    return JSON.parse(text + decoder.decode());
  } catch {
    return null;
  } finally {
    clearTimeout(timeout);
    void reader.cancel().catch(() => {});
  }
}
