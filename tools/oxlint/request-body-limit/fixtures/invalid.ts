declare const request: Request;
declare const req: Request;
declare const c: {
  req: {
    json(): Promise<unknown>;
    text(): Promise<string>;
    parseBody(): Promise<unknown>;
    raw: Request;
    clone(): { json(): Promise<unknown> };
  };
};
declare const ctx: {
  request: {
    json(): Promise<unknown>;
    text(): Promise<string>;
    clone(): { json(): Promise<unknown> };
  };
};

export async function unboundedRequestReads() {
  await request.json(); // reported
  await request.text(); // reported
  await request.arrayBuffer(); // reported
  await request.blob(); // reported
  await request.formData(); // reported
  await request.bytes(); // reported
  await req.json(); // reported
  await req.text(); // reported
  await c.req.json(); // reported
  await c.req.text(); // reported
  await c.req.parseBody(); // reported
  await c.req.raw.json(); // reported
  await c.req.raw.arrayBuffer(); // reported
  await request.clone().json(); // reported
  await request.clone().text(); // reported
  await c.req.raw.clone().bytes(); // reported
  await request?.json(); // reported
  await c.req?.raw?.text(); // reported
  await request['json'](); // reported
  await c.req['raw']['text'](); // reported
  await (request as Request).json(); // reported
  await (<Request>request).text(); // reported
  await request!.arrayBuffer(); // reported
  await (c.req.raw as Request).clone()['bytes'](); // reported
  await (c as { req: Request }).req.json(); // reported
  await req.clone()?.text(); // reported
  await request[`json`](); // reported
  await request['json' as const](); // reported
  await (request as Request)['text' as const](); // reported
  await request[`arrayBuffer` as const](); // reported
  await ctx.request.json(); // reported
  await ctx.request.text(); // reported
  await ctx.request.clone().json(); // reported
  await ctx.request['text'](); // reported
  await req.raw.text(); // reported
  await req.raw.clone().json(); // reported
  await request.raw['arrayBuffer'](); // reported
}
