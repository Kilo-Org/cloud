import type {
  Context,
  Context as ExternalContext,
  HonoContext as ExternalHonoContext,
  HonoRequest as ExternalHonoRequest,
} from 'hono';
import {
  NextRequest,
  NextRequest as ExternalNextRequest,
  NextRequest as WebRequest,
  NextResponse,
} from 'next/server';
import { NextRequest as ForeignNextRequest } from './other-request.js';
import { readBoundedFormData, readBoundedJson, readBoundedRequestBytes } from './bounded-json.js';
import { readBoundedStream } from '@kilocode/worker-utils/bounded-stream-reader';
import {
  consumeBoundedRequestBodyBytes,
  readBoundedRequestBodyBytes,
} from './bounded-request-body.js';
import { readBoundedBody } from './read-bounded-body.js';
import { readBoundedBytes } from './read-bounded-bytes.js';

async function boundedRequestReaders(request: Request, c: Context): Promise<unknown> {
  await consumeBoundedRequestBodyBytes(request, 64 * 1024);
  const bytes = await readBoundedRequestBodyBytes(request, 64 * 1024);
  const body = await readBoundedBody(c.req.raw, 64 * 1024);
  const raw = await readBoundedBytes(request, 64 * 1024);
  const streamed = await readBoundedStream(c.req.raw.body, 64 * 1024);
  return { body, bytes, raw, streamed };
}

async function metadataAndStreamReaders(request: Request, c: Context): Promise<unknown> {
  const reader = request.body?.getReader();
  const contextReader = c.req.raw.body?.getReader();
  const contentType = request.headers.get('content-type');
  const method = request.method;
  const url = request.url;
  const clone = request.clone();
  const contextClone = c.req.clone();
  const contextRaw = c.req.raw;
  return {
    clone,
    contentType,
    contextClone,
    contextRaw,
    contextReader,
    method,
    reader,
    url,
  };
}

async function nonCallPropertyReferences(request: Request, c: Context): Promise<unknown> {
  const readJson = request.json;
  const readText = request.text;
  const contextRead = c.req.arrayBuffer;
  return { contextRead, readJson, readText };
}

async function responseBuilders(c: Context): Promise<unknown> {
  const json = c.json({ ok: true });
  const text = c.text('ok');
  const responseJson = Response.json({ ok: true });
  return { json, responseJson, text };
}

async function outboundFetchResponses(url: string): Promise<unknown> {
  const response = await fetch(url);
  const parsed = await response.json();
  const cloned = await response.clone().text();
  const res = Response.json({ ok: true });
  const local = await res.json();
  return { cloned, local, parsed };
}

async function nonRequestTypedObjects(
  req: { json(): Promise<unknown> },
  request: { text(): Promise<string> }
): Promise<unknown> {
  const parsed = await req.json();
  const text = await request.text();
  return { parsed, text };
}

async function nonContextTypedObjects(c: {
  req: { json(): Promise<unknown> };
  json(body: unknown): unknown;
}): Promise<unknown> {
  const parsed = await c.req.json();
  return c.json(parsed);
}

async function localRequestMocks(): Promise<unknown> {
  const request = { json: async () => ({ local: true }) };
  const req = { text: async () => 'local' };
  const c = { req: { json: async () => ({ local: true }) } };
  const local = await request.json();
  const localText = await req.text();
  const localContext = await c.req.json();
  return { local, localContext, localText };
}

async function shadowedRequestInsideFunction(flag: boolean): Promise<unknown> {
  if (flag) {
    const request = { bytes: async () => new Uint8Array() };
    return request.bytes();
  }
  return null;
}

async function defaultMockParameter(
  request = { json: async () => ({ local: true }) },
  c = { req: { text: async () => 'local' } }
): Promise<unknown> {
  const parsed = await request.json();
  const text = await c.req.text();
  return { parsed, text };
}

async function nonRequestObjects(
  body: { json(): Promise<unknown>; text(): Promise<string> },
  fake: { req: { json(): Promise<unknown> } }
): Promise<unknown> {
  const parsed = await body.json();
  const text = await body.text();
  const fakeRead = await fake.req.json();
  return { fakeRead, parsed, text };
}

async function locallyConstructedNonRequest(): Promise<unknown> {
  class LocalBody {
    async json() {
      return { local: true };
    }
  }
  const local = new LocalBody();
  return local.json();
}

async function destructuredNonRequestAnnotations(
  input: { request: { text(): Promise<string> } },
  c: { req: { json(): Promise<unknown> } }
): Promise<unknown> {
  const { request }: { request: { text(): Promise<string> } } = input;
  const { req }: { req: { json(): Promise<unknown> } } = c;
  const text = await request.text();
  const parsed = await req.json();
  return { parsed, text };
}

async function destructuredNonRequestRenamedParameter({
  req: fake,
}: {
  req: { json(): Promise<unknown> };
}): Promise<unknown> {
  return fake.json();
}

async function awaitedNonRequestAnnotation(
  value: Awaited<Promise<{ json(): Promise<unknown> }>>
): Promise<unknown> {
  return value.json();
}

async function awaitedUnionNonRequestAnnotation(
  value: Awaited<Promise<{ json(): Promise<unknown> }> | undefined>
): Promise<unknown> {
  return value.json();
}

async function awaitedWrappedUnionNonRequestAnnotation(
  value: Awaited<NonNullable<Promise<{ json(): Promise<unknown> }> | null>>
): Promise<unknown> {
  return value.json();
}

async function nestedDestructuredNonRequestRaw({
  req: { raw: fake },
}: {
  req: { raw: { text(): Promise<string> } };
}): Promise<unknown> {
  return fake.text();
}

async function unknownAnnotationNonRequest(source: { json(): Promise<unknown> }): Promise<unknown> {
  const alias: unknown = source;
  return (alias as { json(): Promise<unknown> }).json();
}

async function broadAnnotationNonRequest(value: any): Promise<unknown> {
  return value.json();
}

async function webBoundedRequestReaders(request: NextRequest): Promise<unknown> {
  const json = await readBoundedJson(request);
  const form = await readBoundedFormData(request);
  const bytes = await readBoundedRequestBytes(request);
  return { bytes, form, json };
}

async function nextRequestMetadataAndStream(request: NextRequest): Promise<unknown> {
  const reader = request.body?.getReader();
  const url = request.nextUrl;
  const contentType = request.headers.get('content-type');
  const clone = request.clone();
  const clonedUrl = clone.nextUrl;
  return { clone, clonedUrl, contentType, reader, url };
}

async function nextResponseBuilders(): Promise<unknown> {
  const response = NextResponse.json({ ok: true });
  const parsed = await response.json();
  return parsed;
}

async function foreignNextRequest(foreign: ForeignNextRequest): Promise<unknown> {
  return foreign.json();
}

async function locallyConstructedForeignNextRequest(): Promise<unknown> {
  const foreign = new ForeignNextRequest('https://example.invalid/');
  return foreign.json();
}

async function locallyConstructedShadowedNextRequest(): Promise<unknown> {
  class NextRequest {
    async json() {
      return { local: true };
    }
  }
  const local = new NextRequest();
  return local.json();
}

async function aliasedNextRequestBoundedReaders(incoming: ExternalNextRequest): Promise<unknown> {
  const json = await readBoundedJson(incoming);
  const form = await readBoundedFormData(incoming);
  const bytes = await readBoundedRequestBytes(incoming);
  const contentType = incoming.headers.get('content-type');
  const url = incoming.nextUrl;
  const clone = incoming.clone();
  return { bytes, clone, contentType, form, json, url };
}

async function aliasedHonoRequestMetadata(
  request: ExternalHonoRequest,
  context: ExternalContext
): Promise<unknown> {
  const headers = request.headers;
  const rawHeaders = request.raw.headers.get('content-type');
  const contextRaw = context.req.raw;
  const contextClone = context.req.clone();
  return { contextClone, contextRaw, headers, rawHeaders };
}

async function aliasedHonoContextMetadata(context: ExternalHonoContext): Promise<unknown> {
  return context.req.raw.headers.get('content-type');
}

async function genericShadowedNext<WebRequest extends { json(): Promise<unknown> }>(
  incoming: WebRequest
): Promise<unknown> {
  return incoming.json();
}

async function genericShadowedHono<ExternalHonoRequest extends { text(): Promise<string> }>(
  incoming: ExternalHonoRequest
): Promise<unknown> {
  return incoming.text();
}

export {
  aliasedHonoContextMetadata,
  aliasedHonoRequestMetadata,
  aliasedNextRequestBoundedReaders,
  awaitedNonRequestAnnotation,
  boundedRequestReaders,
  genericShadowedHono,
  genericShadowedNext,
  foreignNextRequest,
  locallyConstructedForeignNextRequest,
  locallyConstructedShadowedNextRequest,
  nextRequestMetadataAndStream,
  nextResponseBuilders,
  webBoundedRequestReaders,
  broadAnnotationNonRequest,
  defaultMockParameter,
  destructuredNonRequestAnnotations,
  destructuredNonRequestRenamedParameter,
  locallyConstructedNonRequest,
  localRequestMocks,
  metadataAndStreamReaders,
  nonCallPropertyReferences,
  nonContextTypedObjects,
  nonRequestObjects,
  nonRequestTypedObjects,
  outboundFetchResponses,
  responseBuilders,
  shadowedRequestInsideFunction,
  unknownAnnotationNonRequest,
};
