import { captureException } from '@sentry/nextjs';

type FetchWithBackoffOptions = {
  baseDelayMs?: number;
  maxDelayMs?: number;
  retryResponse?: (r: Response) => boolean;
  requestErrorMessage: string;
  /** The transport under the retry loop; `globalThis.fetch` by default. */
  fetch?: typeof fetch;
};

export async function fetchWithBackoff(
  input: Parameters<typeof fetch>[0],
  init: Parameters<typeof fetch>[1],
  options: FetchWithBackoffOptions
): Promise<Response> {
  const transport = options.fetch ?? fetch;
  const baseDelayMs = options.baseDelayMs ?? 200;
  const maxDelayMs = options.maxDelayMs ?? 20000;
  const delayFactor = 1.5;
  const startedAt = performance.now();
  const hasElapsed = () => performance.now() - startedAt > maxDelayMs - nextDelay;
  const retryResponse = options.retryResponse ?? (r => r.status >= 500);
  const requestErrorMessage = options.requestErrorMessage;

  let nextDelay = baseDelayMs * (1 + (Math.random() - 0.5) / 10);
  while (true) {
    try {
      const response = await transport(input, init);
      if (!retryResponse(response)) {
        return response;
      }
      if (hasElapsed()) {
        console.warn(`${requestErrorMessage}: HTTP ${response.status}`);
        return response;
      }
      // The retry replaces this response: release its body now so a streamed egress response frees
      // its shared caller slot instead of holding it until GC.
      void response.body?.cancel().catch(() => {});
    } catch {
      if (hasElapsed()) {
        const error = new Error(requestErrorMessage);
        captureException(error, { tags: { source: 'fetch_with_backoff' } });
        throw error;
      }
    }
    await new Promise(res => setTimeout(res, nextDelay));
    nextDelay = nextDelay * delayFactor;
  }
}
