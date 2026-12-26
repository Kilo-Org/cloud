declare const url: string;
declare function readBoundedJsonBody(
  stream: ReadableStream<unknown>,
  maxBytes: number
): Promise<unknown>;
declare function readBoundedBytes(
  stream: ReadableStream<unknown>,
  maxBytes: number
): Promise<Uint8Array>;
declare function readBoundedStream(
  stream: ReadableStream<unknown>,
  maxBytes: number
): Promise<Uint8Array>;

async function bounded(response: Response): Promise<unknown> {
  if (!response.body) return response.body;
  const first = await readBoundedJsonBody(response.body, 64 * 1024);
  const second = await readBoundedBytes(response.body, 64 * 1024);
  const third = await readBoundedStream(response.body, 64 * 1024);
  return [first, second, third];
}

async function nonBodyMembers(response: Response): Promise<unknown> {
  const headers = response.headers;
  const ok = response.ok;
  const status = response.status;
  await response.body?.cancel();
  const cloneHeaders = response.clone().headers;
  const reader = response.clone().body?.getReader();
  if (!headers || !ok) return cloneHeaders ?? reader;
  return status;
}

function responseFactory(): Promise<unknown> {
  const response = Response.json({ ok: true });
  return response.json();
}

function unrelatedObject(): string {
  const record = { text: () => 'value' };
  return record.text();
}

function requestBody(request: Request): Promise<unknown> {
  return request.json();
}

async function directFetchBounded(): Promise<unknown> {
  const response = await fetch(url);
  if (!response.body) return response.body;
  return readBoundedJsonBody(response.body, 1024);
}

export {
  bounded,
  directFetchBounded,
  nonBodyMembers,
  requestBody,
  responseFactory,
  unrelatedObject,
};
