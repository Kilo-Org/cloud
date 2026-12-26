declare function readBoundedJsonBody(response: Response): Promise<unknown>;
declare function readBoundedBytes(response: Response): Promise<Uint8Array>;
declare function readBoundedStream(response: Response): Promise<unknown>;
declare function readBoundedResponse(response: Response): Promise<Response>;

async function boundedReads(): Promise<void> {
  const response = await fetch('https://upstream.example/api');
  await readBoundedJsonBody(response);
  await readBoundedBytes(response);
  await readBoundedStream(response);
  await readBoundedResponse(response);
  await response.body?.cancel();
  await response.clone().body?.cancel();
}

async function incomingRequestReads(request: Request, c: { req: Request }): Promise<void> {
  await request.json();
  await request.text();
  await request.arrayBuffer();
  await request.formData();
  await c.req.json();
  await c.req.text();
}

async function unrelatedObjects(): Promise<void> {
  const local = {
    json: async () => ({}),
    text: async () => '',
    formData: async () => new FormData(),
  };
  await local.json();
  await local.text();
  await local.formData();
  const req = new Request('https://request.example');
  await req.json();
  await Response.json({ ok: true });
  const constructed = new Response('{}');
  await constructed.json();
}

declare const castToUnrelated: unknown;

async function castToUnrelatedType(): Promise<void> {
  await (castToUnrelated as { text(): Promise<string> }).text();
}

async function nonBodyMethods(): Promise<void> {
  const response = await fetch('https://upstream.example/api');
  await response.json({ headers: { accept: 'application/json' } });
  await response.headers.get('content-type');
  const value = await fetch('https://upstream.example/api').then(response => response.status);
  void value;
}

async function rejectionHandlerReads(): Promise<void> {
  await fetch('https://upstream.example/api').then(
    response => response.status,
    reason => reason.json()
  );
  await fetch('https://upstream.example/api').then(
    response => response.ok,
    reason => reason.arrayBuffer()
  );
}
