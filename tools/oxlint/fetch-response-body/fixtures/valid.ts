declare const url: string;
declare const flag: boolean;
declare function cancelUnreadResponseBody(response: Response): void;
declare function readBoundedBody(body: ReadableStream, limit: number): Promise<Uint8Array>;
declare function readResponse(response: Response): Promise<string>;
const fetchWithTimeout = async (url: string, init: RequestInit) => {
  void url;
  void init;
  return { response: new Response('ok'), failure: true as const };
};

export async function tryFinallyHelper() {
  let response: Response;
  try {
    response = await fetch(url);
  } catch {
    return { ok: false };
  }
  try {
    if (response.status === 403) return { ok: false };
    return { ok: true };
  } finally {
    cancelUnreadResponseBody(response);
  }
}

export async function tryFinallyInline() {
  const response = await fetch(url);
  try {
    if (!response.ok) throw new Error('bad');
    return response;
  } finally {
    if (response.body) void response.body.cancel().catch(() => undefined);
  }
}

export async function inlineCancelBeforeThrow() {
  const response = await fetch(url);
  if (response.status === 404) {
    await response.body?.cancel();
    throw new Error('missing');
  }
  return response;
}

export async function inlineCancelCatchChain() {
  const response = await fetch(url);
  if (!response.ok) {
    void response.body?.cancel().catch(() => undefined);
    return { ok: false };
  }
  return { ok: true, body: await response.text() };
}

export async function noContentEarlyReturn() {
  const response = await fetch(url);
  if (response.status === 204) return { ok: true, body: null };
  if (204 === response.status) return { ok: true, body: null };
  switch (response.status) {
    case 204:
      return { ok: true, body: null };
    default:
      break;
  }
  return { ok: true, body: await response.json() };
}

export async function consumeBeforeEarlyReturns() {
  const response = await fetch(url);
  const body = await response.text();
  if (flag) return { ok: false };
  return { ok: true, body };
}

export async function jsonConsumeBeforeThrow() {
  const response = await fetch(url);
  const data = await response.json();
  if (flag) throw new Error('flagged');
  return data;
}

export async function cloneConsumeBeforeReturn() {
  const response = await fetch(url);
  const cloned = response.clone();
  if (flag) return { ok: false };
  return cloned;
}

export async function readerConsumeBeforeReturn() {
  const response = await fetch(url);
  if (!response.body) throw new Error('empty');
  void response.body.getReader();
  if (flag) return { ok: false };
  return { ok: true };
}

export async function readHelperBeforeThrow() {
  const response = await fetch(url);
  if (!response.body) return { ok: false };
  const bytes = await readBoundedBody(response.body, 1024);
  if (flag) throw new Error('flagged');
  return { ok: true, bytes };
}

export async function namedReadHelperBeforeReturn() {
  const response = await fetch(url);
  if (!response.ok) {
    void readResponse(response);
    return { ok: false };
  }
  return { ok: true, body: await response.text() };
}

export async function returnBodyDirectly() {
  const response = await fetch(url);
  if (flag) return response.body;
  return response;
}

export async function returnResponseDirectly() {
  const response = await fetch(url);
  if (flag) return response;
  return response;
}

export async function catchExitsAfterFetchFailure() {
  let response: Response;
  try {
    response = await fetch(url);
  } catch {
    throw new Error('network');
  }
  return response;
}

export async function catchChainExitsAfterFetchFailure() {
  const response = await fetch(url).catch(() => {
    if (flag) return Response.error();
    throw new Error('network');
  });
  return response;
}

export async function status500ExemptNotApplied() {
  const response = await fetch(url);
  if (response.status === 500) {
    await response.body?.cancel();
    throw new Error('server');
  }
  return response;
}

export async function locallyDefinedFetchWithTimeout() {
  const fetched = await fetchWithTimeout(url, {});
  if ('failure' in fetched && flag) throw new Error('failed');
  return fetched;
}
