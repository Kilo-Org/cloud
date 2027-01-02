import { fetchWithTimeout, withTimeoutSignal } from '@kilocode/worker-utils';
import { postWeb } from '../../../../services/uts/src/web-internal';
import { callWorkspaceUtsGrant } from '../../../../services/cloud-agent-next/src/workspace-uts-grants';

declare const binding: { fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> };

declare const env: {
  API: { fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> };
};

export async function directFetchReads(url: string): Promise<unknown> {
  const response = await fetch(url);
  await response.json(); // reported
  await response.text(); // reported
  await response.arrayBuffer(); // reported
  await response.blob(); // reported
  await response.formData(); // reported
  await response.bytes(); // reported
  return response.status;
}

export async function globalThisFetchRead(url: string): Promise<unknown> {
  const response = await globalThis.fetch(url);
  return response.json(); // reported
}

export async function reassignedResponse(url: string): Promise<unknown> {
  let response: Response;
  try {
    response = await fetch(url);
  } catch {
    throw new Error('fetch failed');
  }
  return response.text(); // reported
}

export async function aliasedResponse(url: string): Promise<unknown> {
  const original = await fetch(url);
  const alias = original;
  return alias.arrayBuffer(); // reported
}

export async function assertedResponse(url: string): Promise<unknown> {
  const asserted = (await fetch(url)) as Response;
  await (asserted as Response).blob(); // reported
  return asserted.bytes(); // reported
}

export async function parenthesizedAndChained(url: string): Promise<unknown> {
  await (await fetch(url)).json(); // reported
  await (await fetch(url))?.text(); // reported
  const response = (await globalThis.fetch(url)) as Response;
  await response.clone().json(); // reported
  const cloned = response.clone();
  return cloned.formData(); // reported
}

export async function computedAndThen(url: string): Promise<unknown> {
  const response = await fetch(url);
  await response['arrayBuffer'](); // reported
  return fetch(url).then(result => result.json()); // reported
}

declare function logFailure(error: unknown): Response;

export async function catchPassThrough(url: string): Promise<unknown> {
  const response = await fetch(url).catch(() => null);
  if (response) {
    await response.json(); // reported
  }
  return fetch(url)
    .catch(logFailure)
    .then(result => result.json()); // reported
}

export async function thenNullPassThrough(url: string): Promise<unknown> {
  const response = await fetch(url).then(null, () => null);
  if (response) return response.json(); // reported
  return null;
}

export async function parameterlessThenCallback(a: string, b: string): Promise<unknown> {
  return fetch(a)
    .then(() => fetch(b))
    .then(result => result.json()); // reported
}

declare const fallbackResponse: Response;

export async function defaultValuedThenParameter(url: string): Promise<unknown> {
  return fetch(url).then((response = fallbackResponse) => response.json()); // reported
}

export async function fetchWithTimeoutRead(url: string): Promise<unknown> {
  const response = await fetchWithTimeout(fetch, url, {}, 1_000);
  return response.json(); // reported
}

export async function serviceBindingFetchReads(url: string): Promise<unknown> {
  const bound = await binding.fetch(url);
  await bound.text(); // reported
  const envBound = await env.API.fetch(url);
  return envBound.bytes(); // reported
}

async function fetchFromBinding(url: string): Promise<Response> {
  return binding.fetch(url);
}

export async function helperReturnedBindingResponse(url: string): Promise<unknown> {
  const response = await fetchFromBinding(url);
  return response.arrayBuffer(); // reported
}

export async function postWebResponseRead(): Promise<unknown> {
  const posted = await postWeb(binding);
  if (posted.status !== 'sent') return null;
  const response = posted.response;
  return response.json(); // reported
}

export async function postWebDirectResponseRead(): Promise<unknown> {
  const posted = await postWeb(binding);
  return posted.status === 'sent' ? posted.response.text() : null; // reported
}

async function requestWorkGrantLikeWeb(): Promise<Response | null> {
  const posted = await postWeb(binding);
  if (posted.status !== 'sent') return null;
  return posted.response;
}

export async function helperReturnedPostWebResponse(): Promise<unknown> {
  const response = await requestWorkGrantLikeWeb();
  if (response === null) return null;
  return response.formData(); // reported
}

async function fetchTimeoutHelper(url: string): Promise<Response> {
  const response = await fetchWithTimeout(fetch, url, {}, 1_000);
  return response;
}

export async function helperReturnedFetchWithTimeout(url: string): Promise<unknown> {
  const response = await fetchTimeoutHelper(url);
  return response.blob(); // reported
}

export async function defaultedInjectedFetchParameter(
  url: string,
  fetchImpl: typeof fetch = fetch
): Promise<unknown> {
  const response = await fetchImpl(url);
  return response.json(); // reported
}

export async function unDefaultedInjectedFetchParameter(
  url: string,
  fetchImpl: typeof fetch
): Promise<unknown> {
  const response = await fetchImpl(url);
  return response.text(); // reported
}

export async function destructuredDefaultInjectedFetch(
  options: { fetchImpl?: typeof fetch },
  url: string
): Promise<unknown> {
  const { fetchImpl = fetch } = options;
  const response = await fetchImpl(url);
  return response.arrayBuffer(); // reported
}

export async function fallbackAliasInjectedFetch(
  deps: { fetchImpl?: typeof fetch },
  url: string
): Promise<unknown> {
  const fetchImpl = deps.fetchImpl ?? fetch;
  const response = await fetchImpl(url);
  return response.bytes(); // reported
}

export async function inlineFallbackInjectedFetch(
  input: { fetchImpl?: typeof fetch },
  url: string
): Promise<unknown> {
  const response = await (input.fetchImpl ?? fetch)(url);
  return response.blob(); // reported
}

export async function withTimeoutSignalDirectCallbackReturn(url: string): Promise<unknown> {
  const response = await withTimeoutSignal(1_000, async () => fetch(url));
  return response.json(); // reported
}

export async function withTimeoutSignalAssignedCallbackReturn(url: string): Promise<unknown> {
  const response = await withTimeoutSignal(1_000, async signal => {
    const fetched = await fetch(url, { signal });
    return fetched;
  });
  return response.text(); // reported
}

async function fetchValidationResponseLike(url: string): Promise<{ response: Response }> {
  const response = await fetchWithTimeout(
    async (input, requestInit) => {
      const fetched = await fetch(input, requestInit);
      return fetched;
    },
    url,
    {},
    1_000
  );
  return { response };
}

export async function wrapperReturnedResponseRead(url: string): Promise<unknown> {
  const fetched = await fetchValidationResponseLike(url);
  return fetched.response.json(); // reported
}

export async function workspaceGrantResponseRead(): Promise<unknown> {
  const response = await callWorkspaceUtsGrant(
    undefined as never,
    undefined,
    '/internal/workspace-sidebar-grants' as never,
    {}
  );
  return response.json(); // reported
}

function makeResponseWrapper(url: string): { response: Response } {
  return { response: fetch(url) };
}

export async function conciseArrowWrapperRead(url: string): Promise<unknown> {
  const wrap = () => makeResponseWrapper(url);
  const fetched = await wrap();
  return fetched.response.json(); // reported
}

export async function awaitedConciseArrowWrapperRead(url: string): Promise<unknown> {
  const wrap = async () => await makeResponseWrapper(url);
  const fetched = await wrap();
  return fetched.response.text(); // reported
}
