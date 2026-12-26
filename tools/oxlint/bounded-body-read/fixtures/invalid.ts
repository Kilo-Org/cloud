import { fetchWithTimeout } from '@kilocode/worker-utils';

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

export async function fetchWithTimeoutReads(url: string): Promise<unknown> {
  const response = await fetchWithTimeout(fetch, url, undefined, 1000);
  await response.json(); // reported
  return response.text(); // reported
}

export async function chainedFetchWithTimeoutRead(url: string): Promise<unknown> {
  await (await fetchWithTimeout(fetch, url, undefined, 1000)).arrayBuffer(); // reported
  return fetchWithTimeout(fetch, url, undefined, 1000).then(result => result.json()); // reported
}

export async function fetchedPassThroughs(url: string): Promise<unknown> {
  const caught = await fetch(url).catch(() => null);
  if (caught) await caught.formData(); // reported
  const finalized = await fetchWithTimeout(fetch, url, undefined, 1000).finally(() => undefined);
  await finalized.blob(); // reported
  return fetch(url)
    .then(null, () => null)
    .then(result => result.bytes()); // reported
}

export async function reassignedAndAliased(url: string): Promise<unknown> {
  let response: Response;
  try {
    response = await fetchWithTimeout(fetch, url, undefined, 1000);
  } catch {
    throw new Error('fetch failed');
  }
  const alias = response;
  await alias.json(); // reported
  return (response as Response).text(); // reported
}

export async function optionalAndCloned(url: string): Promise<unknown> {
  const response = await fetch(url);
  await response?.clone().json(); // reported
  const cloned = response.clone();
  return cloned.formData(); // reported
}

export async function newRequestReads(url: string): Promise<unknown> {
  const request = new Request(url, { method: 'POST' });
  await request.json(); // reported
  await request.clone().text(); // reported
  return new Request(url, { method: 'POST' }).arrayBuffer(); // reported
}

export async function typedRequestParameter(request: Request): Promise<unknown> {
  const text = await request.clone().text(); // reported
  const parsed = await request.json(); // reported
  return { parsed, text };
}

export async function typedRequestVariable(url: string): Promise<unknown> {
  let request: Request = new Request(url);
  const alias = request;
  await alias.blob(); // reported
  request = new Request(url);
  return request.bytes(); // reported
}

export async function declaredAndAssertedRequest(url: string): Promise<unknown> {
  const request = new Request(url) as Request;
  await (request as Request).formData(); // reported
  await request?.['arrayBuffer'](); // reported
  return request.json(); // reported
}

export async function thenPassThroughRequest(url: string): Promise<unknown> {
  return fetch(url)
    .then(() => new Request(url))
    .then(result => result.text()); // reported
}
