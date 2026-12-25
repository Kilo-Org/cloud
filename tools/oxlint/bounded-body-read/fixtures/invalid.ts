declare const request: Request;
declare const response: Response;
declare const c: { req: { json: () => Promise<unknown>; raw: Request } };
declare const ctx: { req: Request };
declare const event: { request: Request };
declare const input: { request: Request };
declare const upstreamResponse: Response;

export async function unboundedReads() {
  await response.json(); // reported
  await response.text(); // reported
  await response.arrayBuffer(); // reported
  await response.bytes(); // reported
  await response.blob(); // reported
  await response.formData(); // reported
  await request.json(); // reported
  await request.text(); // reported
  await request.clone().text(); // reported
  await response.clone().json(); // reported
  await request['text'](); // reported
  await response['arrayBuffer'](); // reported
  await c.req.json(); // reported
  await ctx.req.text(); // reported
  await event.request.arrayBuffer(); // reported
  await input.request.bytes(); // reported
  await c.req.raw.blob(); // reported
  await upstreamResponse.formData(); // reported
  await fetch('https://example.com').then(res => res.json()); // reported
  await new Response('{}').json(); // reported
}
