import { fetch as expoFetch } from 'expo/fetch';

type RemoteMcpFetchInit = {
  readonly method?: string;
  readonly headers?: HeadersInit;
  readonly body?: BodyInit | null;
  readonly signal?: AbortSignal | null;
  readonly redirect?: RequestRedirect;
  readonly credentials?: RequestCredentials;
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

const bodyOf = async (
  request: Request | undefined,
  init: RemoteMcpFetchInit | undefined
): Promise<BodyInit | null | undefined> => {
  if (init?.body !== undefined) {
    return init.body;
  }
  if (request === undefined) {
    return undefined;
  }
  const method = (init?.method ?? request.method).toUpperCase();
  if (method === 'GET' || method === 'HEAD') {
    return undefined;
  }
  const body = await request.arrayBuffer();
  return body.byteLength > 0 ? body : undefined;
};

/**
 * The fetch every remote MCP request goes through.
 *
 * React Native's global fetch is backed by its XML request implementation,
 * which follows redirects in the native layer and ignores `redirect: 'manual'`
 * and `credentials: 'omit'`. Remote MCP relies on manual redirects and omitted
 * cookies to enforce its destination policy, so every request goes through the
 * Expo fetch client with those options forced regardless of the caller's init.
 */
export const remoteMcpFetch = async (
  input: RequestInfo | URL,
  init?: RemoteMcpFetchInit
): Promise<Response> => {
  const request = input instanceof Request ? input : undefined;
  const url = urlOf(input);
  const signal = init?.signal ?? request?.signal;
  const body = await bodyOf(request, init);
  return expoFetch(url, {
    method: init?.method ?? request?.method,
    headers: init?.headers ?? request?.headers,
    body,
    signal,
    redirect: 'manual',
    credentials: 'omit',
  });
};
