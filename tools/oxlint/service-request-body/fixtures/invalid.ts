declare const request: Request;
declare const req: Request;
declare const worker: { req: Request };
declare const c: {
  req: {
    json(): Promise<unknown>;
    text(): Promise<string>;
    raw: Request;
  };
};

export async function invalidRequestReads() {
  await request.json(); // reported
  await request.text(); // reported
  await request.arrayBuffer(); // reported
  await request.blob(); // reported
  await request.formData(); // reported
  await request.bytes(); // reported
  await req.json(); // reported
  await request['text'](); // reported
  await request.clone().text(); // reported
  await request.clone()?.json(); // reported
  await request?.clone()?.arrayBuffer(); // reported
  await (request.clone() as Request).blob(); // reported
  await (<Request>request).formData(); // reported
  await request!.bytes(); // reported
  await (request satisfies Request).json(); // reported
  await worker.req.json(); // reported
  await c.req.json(); // reported
  await c.req?.text(); // reported
  await c.req.raw.json(); // reported
  await c.req.raw.text(); // reported
  await c.req.raw.clone().arrayBuffer(); // reported
  await c.req['raw']['blob'](); // reported
  await (c.req.raw as Request).formData(); // reported
  await c.req.raw!.bytes(); // reported
  await request // reported
    .clone()
    .json();
}
