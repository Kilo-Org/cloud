import { fetchWithTimeout, fetchWithTimeout as timedFetch } from '@kilocode/worker-utils';
import * as workerUtils from '@kilocode/worker-utils';

declare function readBoundedBody(
  stream: ReadableStream<unknown>,
  maxBytes: number
): Promise<unknown>;
declare function cancelUnreadResponseBody(response: Response): void;
declare function readBoundedText(
  stream: ReadableStream<unknown> | null,
  maxBytes: number
): Promise<string | null>;

async function consumedJson(url: string): Promise<unknown> {
  const response = await fetchWithTimeout(fetch, url, {}, 1_000);
  if (!response.ok) {
    await response.body?.cancel();
    return null;
  }
  return response.json();
}

async function consumedText(url: string): Promise<unknown> {
  const response = await timedFetch(fetch, url, {}, 1_000);
  return await response.text();
}

async function boundedReader(url: string): Promise<unknown> {
  const response = await workerUtils.fetchWithTimeout(fetch, url, {}, 1_000);
  if (!response.ok) {
    await response.body?.cancel();
    return null;
  }
  if (response.body === null) return null;
  return readBoundedBody(response.body, 1_024);
}

async function helperCancellation(url: string): Promise<unknown> {
  const response = await fetchWithTimeout(fetch, url, {}, 1_000);
  if (!response.ok) {
    cancelUnreadResponseBody(response);
    return null;
  }
  return response.json();
}

async function finallyCancellation(url: string): Promise<unknown> {
  const response = await fetchWithTimeout(fetch, url, {}, 1_000);
  try {
    if (response.status === 500) return null;
    return response.json();
  } finally {
    void response.body?.cancel().catch(() => undefined);
  }
}

async function immediateHelperOwnershipCatch(url: string): Promise<unknown> {
  const response = await fetchWithTimeout(fetch, url, {}, 1_000);
  try {
    const text = await readBoundedText(response.body, 1_024);
    return JSON.parse(text ?? 'null');
  } catch {
    return { error: true };
  }
}

async function returnedOwnership(url: string): Promise<Response> {
  let response: Response;
  try {
    response = await fetchWithTimeout(fetch, url, {}, 1_000);
  } catch {
    throw new Error('transport failed');
  }
  return response;
}

async function wrappedOwnership(url: string): Promise<{ response: Response }> {
  const response = await fetchWithTimeout(fetch, url, {}, 1_000);
  if (response.ok) return { response };
  await response.body?.cancel();
  return { response };
}

async function forwardedBody(url: string): Promise<Response> {
  const response = await fetchWithTimeout(fetch, url, {}, 1_000);
  return new Response(response.body, { status: response.status });
}

async function bodylessBranches(url: string): Promise<unknown> {
  const response = await fetchWithTimeout(fetch, url, {}, 1_000);
  if (response.status === 204 || response.status === 304) return null;
  if (response.status === 101) return null;
  if (response.status === 205) return null;
  if (response.body === null) return null;
  if (!response.body) return null;
  return readBoundedBody(response.body, 1_024);
}

async function destructuredResponseStatus(url: string): Promise<unknown> {
  const response = await fetchWithTimeout(fetch, url, {}, 1_000);
  const { status } = response;
  if (status === 204) return null;
  return response.json();
}

async function destructuredResponseBody(url: string): Promise<unknown> {
  const response = await fetchWithTimeout(fetch, url, {}, 1_000);
  const { body } = response;
  if (!body) return null;
  return readBoundedBody(body, 1_024);
}

async function switchBodyless(url: string): Promise<unknown> {
  const response = await fetchWithTimeout(fetch, url, {}, 1_000);
  switch (response.status) {
    case 204:
      return { empty: true };
    default:
      break;
  }
  return response.json();
}

async function catchBeforeAssignment(url: string): Promise<Response | null> {
  let response: Response;
  try {
    response = await fetchWithTimeout(fetch, url, {}, 1_000);
  } catch {
    return null;
  }
  return response;
}

async function directOwnershipReturn(url: string): Promise<Response> {
  return await fetchWithTimeout(fetch, url, {}, 1_000);
}

async function untrackedFetch(url: string): Promise<unknown> {
  const response = await fetch(url, { redirect: 'manual' });
  if (!response.ok) return null;
  return response.json();
}

async function shadowedBinding(
  fetchWithTimeout: (input: typeof fetch, url: string) => Promise<Response>,
  url: string
): Promise<unknown> {
  const response = await fetchWithTimeout(fetch, url);
  if (!response.ok) return null;
  return response.json();
}

function localFetchWithTimeout(url: string): Promise<Response> {
  return fetch(url);
}

async function localHelper(url: string): Promise<unknown> {
  const response = await localFetchWithTimeout(url);
  if (!response.ok) return null;
  return response.json();
}
