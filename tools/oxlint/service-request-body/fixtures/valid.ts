declare function readBoundedBody(request: Request, maximumBytes: number): Promise<string | null>;
declare function readBoundedRequestBodyBytes(
  request: Request,
  maximumBytes: number
): Promise<Uint8Array | undefined>;
declare function readBoundedBytes(stream: ReadableStream<Uint8Array>): Promise<Uint8Array>;
declare function readBoundedStream(stream: ReadableStream<Uint8Array>): Promise<string>;

declare const request: Request;
declare const response: Response;
declare const payload: { json(): Promise<unknown>; text(): Promise<string> };
declare const c: {
  req: {
    header(name: string): string | undefined;
    raw: Request;
  };
};

async function boundedHelper(request: Request, response: Response): Promise<unknown> {
  await readBoundedBody(request, 1024);
  await readBoundedBody(request.clone(), 1024);
  await readBoundedRequestBodyBytes(request, 1024);
  if (request.body) {
    await readBoundedBytes(request.body);
    await readBoundedStream(request.body);
  }
  return undefined;
}

async function nonBodyMembers() {
  const authorization = request.headers.get('Authorization');
  const reader = request.body?.getReader();
  const rawReader = c.req.raw.body?.getReader();
  const clonedHeaders = request.clone().headers;
  const clonedBody = request.clone().body;
  const header = c.req.header('Authorization');
  return { authorization, reader, rawReader, clonedHeaders, clonedBody, header };
}

async function nonRequestReads() {
  await response.json();
  await response.text();
  await response.arrayBuffer();
  await response.clone().blob();
  await payload.json();
  await payload.text();
}

export { boundedHelper, nonBodyMembers, nonRequestReads };
