declare const request: Request;
declare const response: Response;
declare const readBoundedBody: (request: Request, maximumBytes: number) => Promise<string | null>;
declare const readBoundedRequestBodyBytes: (
  request: Request,
  maximumBytes: number
) => Promise<Uint8Array | undefined>;
declare const consumeBoundedRequestBodyBytes: (
  request: Request,
  maximumBytes: number
) => Promise<Uint8Array | undefined>;
declare const readBoundedStream: (
  stream: ReadableStream<Uint8Array>,
  maximumBytes: number
) => Promise<Uint8Array | null>;
declare const readJson: (c: unknown) => Promise<unknown>;
declare const body: ReadableStream<Uint8Array>;
declare const z: { json: () => Promise<unknown> };
declare const bucket: { get: (key: string) => Promise<{ text: () => Promise<string> } | null> };
declare const file: { text: () => Promise<string> };

export async function boundedReads(c: unknown) {
  return [
    await readBoundedBody(request, 1024),
    await readBoundedRequestBodyBytes(request, 1024),
    await consumeBoundedRequestBodyBytes(request, 1024),
    await readBoundedStream(body, 1024),
    await readJson(c),
    await body.getReader().read(),
    body.cancel(),
    await request.body?.getReader().read(),
    await response.body?.cancel(),
    await z.json(),
    await bucket.get('key')?.text(),
    await file.text(),
    await request.clone(),
    await response.headers.get('content-type'),
  ];
}
