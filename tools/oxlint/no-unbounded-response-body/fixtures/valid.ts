const url = 'https://example.test/resource';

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
): Promise<void>;

export async function safeResponseReads() {
  Response.json({ ok: true });
  globalThis.Response.json({ ok: true });
  const response = await fetch(url);
  if (response.body) {
    await readBoundedJsonBody(response.body, 64_000);
    await readBoundedBytes(response.body, 64_000);
    await readBoundedStream(response.body, 64_000);
  }
  const body = response.body;
  if (body) await readBoundedJsonBody(body, 64_000);
  return response.ok;
}

export async function nonResponseReceivers(
  request: Request,
  file: File,
  c: { json(): Promise<unknown> }
) {
  await request.json();
  await request.text();
  await file.text();
  await c.json();
  const plainResponse = { json: async () => ({}) };
  await plainResponse.json();
  const response = { text: async () => '' };
  await response.text();
  const responseText = await fetch(url).then(response => response.text);
  void responseText;
}

export async function dynamicKeyRead(response: Response, key: string) {
  if (!response.body) return;
  const body = response.body;
  await readBoundedJsonBody(body, 64_000);
  const reader = response.body.getReader();
  await reader.read();
  void key;
}
