import { fetch as expoFetch } from 'expo/fetch';

type RemoteMcpFetchInit = {
  readonly method?: string;
  readonly headers?: unknown;
  readonly body?: unknown;
  readonly signal?: unknown;
  readonly redirect?: unknown;
  readonly credentials?: unknown;
};

function urlOf(input: RequestInfo | URL): string {
  if (input instanceof Request) {
    return input.url;
  }
  if (input instanceof URL) {
    return input.href;
  }
  return input;
}

/**
 * The fetch every remote MCP request goes through.
 *
 * React Native's global fetch is backed by its XML request implementation,
 * which follows redirects in the native layer and ignores `redirect: 'manual'`
 * and `credentials: 'omit'`. Remote MCP relies on manual redirects and omitted
 * cookies to enforce its destination policy, so every request goes through the
 * Expo fetch client with those options forced regardless of the caller's init.
 */
export const remoteMcpFetch = (
  input: RequestInfo | URL,
  init?: RemoteMcpFetchInit
): Promise<Response> => {
  const request = input instanceof Request ? input : undefined;
  const url = urlOf(input);
  const signal = init?.signal ?? request?.signal ?? null;
  return expoFetch(url, {
    method: init?.method ?? request?.method,
    headers: (init?.headers ?? request?.headers) as HeadersInit | undefined,
    body: init?.body as string | undefined,
    signal: signal as AbortSignal | null,
    redirect: 'manual',
    credentials: 'omit',
  });
};
