declare const request: Request;
declare const req: Request;
declare const response: Response;
declare const res: Response;
declare const c: {
  json(data: unknown): Response;
  req: {
    header(name: string): string | undefined;
    parseBody(): Promise<unknown>;
    raw: Request;
  };
};

declare function readBoundedBody(request: Request, maxBytes: number): Promise<string | null>;
declare function readBoundedRequestBodyBytes(
  request: Request,
  maxBytes: number
): Promise<Uint8Array | undefined>;
declare function readBoundedStream(
  stream: ReadableStream<Uint8Array> | null,
  maxBytes: number
): Promise<Uint8Array[]>;

export async function boundedRequestReads() {
  const text = await readBoundedBody(request, 1024);
  await readBoundedBody(c.req.raw, 1024);
  await readBoundedRequestBodyBytes(request.clone(), 1024);
  await readBoundedStream(c.req.raw.body, 1024);
  const parsed = JSON.parse(text ?? '');
  const reqText = await readBoundedBody(req, 1024);
  const headers = request.headers.get('content-type');
  const method = request.method;
  const url = request.url;
  const reader = request.body?.getReader();
  const cloneHeaders = request.clone().headers;
  const rawHeaders = c.req.raw.headers;
  const contentType = c.req.header('content-type');
  const parseBody = c.req.parseBody;
  const responseJson = await response.json();
  const responseText = await res.text();
  const builtResponseJson = await new Response('{}', { status: 200 }).json();
  const honoResponse = c.json({ ok: true });
  const fetched = await fetch('https://example.test').then(result => result.text());
  const nonRequest = {
    raw: { text: () => '' },
    json: () => '',
  };
  const rawText = nonRequest.raw.text();
  const nonRequestJson = nonRequest.json();
  const requestHeaders = nonRequest.raw;
  return {
    rawText,
    nonRequestJson,
    requestHeaders,
    parsed,
    reqText,
    headers,
    method,
    url,
    reader,
    cloneHeaders,
    rawHeaders,
    contentType,
    parseBody,
    responseJson,
    responseText,
    builtResponseJson,
    honoResponse,
    fetched,
  };
}
