import { captureException } from '@sentry/nextjs';

type FetchWithBackoffOptions = {
  baseDelayMs?: number;
  maxDelayMs?: number;
  retryResponse?: (r: Response) => boolean;
  requestErrorMessage?: string;
  /** The transport under the retry loop; `globalThis.fetch` by default. */
  fetch?: typeof fetch;
};

export async function fetchWithBackoff(
  input: Parameters<typeof fetch>[0],
  init?: Parameters<typeof fetch>[1],
  options?: FetchWithBackoffOptions
): Promise<Response> {
  const transport = options?.fetch ?? fetch;
  const baseDelayMs = options?.baseDelayMs ?? 200;
  const maxDelayMs = options?.maxDelayMs ?? 20000;
  const delayFactor = 1.5;
  const startedAt = performance.now();
  const hasElapsed = () => performance.now() - startedAt > maxDelayMs - nextDelay;
  const retryResponse = options?.retryResponse ?? (r => r.status >= 500);
  const requestErrorMessage = options?.requestErrorMessage;

  let nextDelay = baseDelayMs * (1 + (Math.random() - 0.5) / 10);
  while (true) {
    try {
      const response = await transport(input, init);
      if (!retryResponse(response)) {
        return response;
      }
      if (hasElapsed()) {
        if (requestErrorMessage !== undefined) {
          console.warn(`${requestErrorMessage}: HTTP ${response.status}`);
          return response;
        }

        let status = -1;
        let statusText = 'failed to even get headers';
        try {
          status = response.status;
          statusText = response.statusText;
        } catch (statusError) {
          //no point in breaking error-handling
          captureException(statusError, {
            tags: { source: 'fetch_with_backoff_status' },
            extra: {
              input: typeof input === 'string' ? input : 'Request object',
              responseAvailable: !!response,
            },
            level: 'info',
          });
        }

        const target =
          typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        console.warn(
          `Fetch failed after ${performance.now() - startedAt}ms: ${target}\n${status} ${statusText}`
        );
        return response;
      }
      // The retry replaces this response: release its body now so a streamed egress response frees
      // its shared caller slot instead of holding it until GC.
      void response.body?.cancel().catch(() => {});
    } catch (err) {
      if (hasElapsed()) {
        if (requestErrorMessage !== undefined) {
          const error = new Error(requestErrorMessage);
          captureException(error, { tags: { source: 'fetch_with_backoff' } });
          throw error;
        }
        captureException(err, {
          tags: { source: 'fetch_with_backoff' },
          extra: {
            input: typeof input === 'string' ? input : 'Request object',
            elapsedMs: performance.now() - startedAt,
          },
        });
        throw err;
      }
    }
    await new Promise(res => setTimeout(res, nextDelay));
    nextDelay = nextDelay * delayFactor;
  }
}
