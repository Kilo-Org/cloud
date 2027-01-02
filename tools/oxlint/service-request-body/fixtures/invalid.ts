import type {
  Context,
  Context as AliasedContext,
  HonoRequest,
  HonoRequest as AliasedHonoRequest,
} from 'hono';
import { NextRequest, NextRequest as AliasedNextRequest } from 'next/server';

declare const app: {
  post(path: string, handler: (c: Context) => Promise<unknown>): void;
};

export async function directRequestReads(request: Request): Promise<unknown> {
  await request.json(); // reported
  await request.text(); // reported
  await request.arrayBuffer(); // reported
  await request.blob(); // reported
  await request.formData(); // reported
  await request.bytes(); // reported
  return request.headers.get('content-type');
}

export async function honoRequestParameter(req: HonoRequest): Promise<unknown> {
  return req.json(); // reported
}

export async function untypedRequestParameter(request): Promise<unknown> {
  return request.text(); // reported
}

export async function contextRequestReads(c: Context): Promise<unknown> {
  const body = await c.req.json(); // reported
  return c.json(body);
}

export async function aliasedContextParameter(ctx: Context): Promise<unknown> {
  return ctx.req.text(); // reported
}

export async function namedContextParameter(context: Context): Promise<unknown> {
  return context.req.formData(); // reported
}

export async function rawAndCloneChains(request: Request): Promise<unknown> {
  await request.clone().text(); // reported
  await request.raw.text(); // reported
  await request.clone().clone().bytes(); // reported
  const cloned = request.clone();
  return cloned.arrayBuffer(); // reported
}

export async function contextRawAndCloneChains(c: Context): Promise<unknown> {
  await c.req.raw.text(); // reported
  await c.req.clone().json(); // reported
  await c.req.raw.clone().blob(); // reported
  return c.req.raw.headers.get('content-type');
}

export async function aliasedRequest(request: Request): Promise<unknown> {
  const alias = request;
  const nested = alias;
  return nested.json(); // reported
}

export async function reassignedRequestAliases(
  request: Request,
  fallback: Request
): Promise<unknown> {
  let target: Request;
  if (request.method === 'GET') {
    target = fallback;
  } else {
    target = request;
  }
  return target.text(); // reported
}

export async function aliasedContextRequest(c: Context): Promise<unknown> {
  const req = c.req;
  const alias = req;
  return alias.json(); // reported
}

export async function aliasedContext(ctx: Context): Promise<unknown> {
  const handlerContext = ctx;
  return handlerContext.req.text(); // reported
}

export async function reassignedContextRequest(c: Context, ctx: Context): Promise<unknown> {
  let target = c.req;
  target = ctx.req;
  return target.arrayBuffer(); // reported
}

export async function staticComputedAccess(request: Request): Promise<unknown> {
  await request['arrayBuffer'](); // reported
  await request[`blob`](); // reported
  return request.clone()['text'](); // reported
}

export async function transparentWrappers(request: Request): Promise<unknown> {
  await (request as Request).formData(); // reported
  await request?.bytes(); // reported
  return (request satisfies Request).json(); // reported
}

export async function locallyConstructedRequest(): Promise<unknown> {
  const local = new Request('https://example.invalid/', { method: 'POST', body: '{}' });
  return local.text(); // reported
}

export function inlineRoutes(): void {
  app.post('/bounded-check', async c => {
    const body = await c.req.json(); // reported
    return body;
  });
  app.post('/alias-check', async function (c) {
    const req = c.req;
    return req.text(); // reported
  });
}

export async function honoParseBodyParameter(req: HonoRequest): Promise<unknown> {
  return req.parseBody(); // reported
}

export async function broadAnyAnnotation(request: any): Promise<unknown> {
  return request.text(); // reported
}

export async function genericRequestAnnotation<T extends Request>(request: T): Promise<unknown> {
  return request.json(); // reported
}

export async function unknownAliasAnnotation(request: Request): Promise<unknown> {
  const alias: unknown = request;
  return alias.json(); // reported
}

export async function utilityRequestAnnotation(request: Request): Promise<unknown> {
  const alias: Readonly<Request> = request;
  return alias.text(); // reported
}

export async function awaitedPromiseRequestAnnotation(
  request: Awaited<Promise<Request>>
): Promise<unknown> {
  return request.text(); // reported
}

export async function awaitedPromiseLikeRequestAnnotation(
  request: Awaited<PromiseLike<Request>>
): Promise<unknown> {
  return request.json(); // reported
}

export async function awaitedUnionRequestAnnotation(
  request: Awaited<Promise<Request> | undefined>
): Promise<unknown> {
  return request.text(); // reported
}

export async function awaitedWrappedUnionRequestAnnotation(
  request: Awaited<NonNullable<Promise<Request> | null>>
): Promise<unknown> {
  return request.json(); // reported
}

export async function returnTypeRequestAnnotation(request: Request): Promise<unknown> {
  const alias: ReturnType<() => Request> = request;
  return alias.arrayBuffer(); // reported
}

export async function destructuredContextAnnotation(c: Context): Promise<unknown> {
  const { req }: Context = c;
  return req.json(); // reported
}

export async function destructuredContextParameter({ req: target }: Context): Promise<unknown> {
  return target.json(); // reported
}

export async function nestedDestructuredRawParameter({
  req: { raw: target },
}: Context): Promise<unknown> {
  return target.text(); // reported
}

export async function destructuredHonoRequestRaw({ raw: target }: HonoRequest): Promise<unknown> {
  return target.text(); // reported
}

export async function destructuredRequestTypeAnnotation(input: {
  request: Request;
}): Promise<unknown> {
  const { request }: { request: Request } = input;
  return request.text(); // reported
}

export async function destructuredPropertyAlias(c: Context): Promise<unknown> {
  const { req: target } = c;
  return target.json(); // reported
}

export async function logicalAssignmentAliases(c: Context): Promise<unknown> {
  let target: unknown;
  target ??= c.req.raw;
  const first = await (target as Request).text(); // reported
  target ||= c.req.raw;
  const second = await (target as Request).json(); // reported
  target &&= c.req.raw;
  const third = await (target as Request).arrayBuffer(); // reported
  return { first, second, third };
}

export async function destructuringAssignmentAlias(c: Context): Promise<unknown> {
  let target: unknown;
  ({ req: target } = c);
  return (target as Request).text(); // reported
}

export async function transparentComputedAccess(request: Request): Promise<unknown> {
  await request['json' as const](); // reported
  return request[`text` as const](); // reported
}

export async function nextRequestParameterRead(request: NextRequest): Promise<unknown> {
  return request.json(); // reported
}

export async function nonCanonicalNextRequestParameter(incoming: NextRequest): Promise<unknown> {
  return incoming.text(); // reported
}

export async function nextRequestCloneChain(request: NextRequest): Promise<unknown> {
  const cloned = request.clone();
  return cloned.arrayBuffer(); // reported
}

export async function locallyConstructedNextRequest(): Promise<unknown> {
  const local = new NextRequest('https://example.invalid/');
  return local.formData(); // reported
}

export async function awaitedNextRequestAnnotation(
  request: Awaited<Promise<NextRequest>>
): Promise<unknown> {
  return request.bytes(); // reported
}

export async function destructuredNextRequestParameter({
  req: incoming,
}: {
  req: NextRequest;
}): Promise<unknown> {
  return incoming.json(); // reported
}

export async function aliasedNextRequestParameter(incoming: AliasedNextRequest): Promise<unknown> {
  return incoming.text(); // reported
}

export async function aliasedHonoRequestParameter(
  bodyRequest: AliasedHonoRequest
): Promise<unknown> {
  return bodyRequest.json(); // reported
}

export async function aliasedContextParameter(handler: AliasedContext): Promise<unknown> {
  return handler.req.formData(); // reported
}

export async function destructuredAliasedContextParameter({
  req: target,
}: AliasedContext): Promise<unknown> {
  return target.json(); // reported
}
