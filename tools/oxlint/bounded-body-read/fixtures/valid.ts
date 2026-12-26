import { readBoundedBody, readBoundedStream } from '@kilocode/worker-utils/bounded-stream-reader';
import {
  readBoundedBytes,
  readBoundedJsonBody,
} from '../../../../services/git-token-service/src/lib/bounded-read.js';
import {
  consumeBoundedRequestBodyBytes,
  readBoundedRequestBodyBytes,
} from '../../../../services/cloud-agent-next/src/bounded-request-body.js';

declare function readBoundedJson(response: Response, limit: number): Promise<unknown>;

async function boundedReads(response: Response, request: Request): Promise<unknown> {
  const body = await readBoundedBody(request.body!, 1024);
  const streamed = await readBoundedStream(response.body!, 1024);
  const bytes = await readBoundedBytes(response.body!, 1024);
  const json = await readBoundedJsonBody(response.body!, 1024);
  const boundedJson = await readBoundedJson(response, 1024);
  const requestBytes = await readBoundedRequestBodyBytes(request, 1024);
  const consumed = await consumeBoundedRequestBodyBytes(request.clone(), 1024);
  return { body, boundedJson, bytes, consumed, json, requestBytes, streamed };
}

async function cancellationAndStreams(response: Response, request: Request): Promise<unknown> {
  await response.body?.cancel();
  await request.body?.cancel();
  const reader = request.body?.getReader();
  const clone = request.clone();
  const headers = response.headers.get('content-type');
  return { clone, headers, reader, status: response.status, method: request.method };
}

async function fetchMetadata(url: string): Promise<unknown> {
  const response = await fetch(url);
  const reader = response.body?.getReader();
  const contentType = response.headers.get('content-type');
  return { contentType, ok: response.ok, reader, status: response.status };
}

function staticResponse(): Response {
  return Response.json({ ok: true });
}

async function locallyConstructedResponse(): Promise<unknown> {
  const response = Response.json({ ok: true });
  const constructed = new Response('{}');
  await constructed.json();
  return response.json();
}

async function providedResponse(response: Response): Promise<unknown> {
  return response.json();
}

type LocalBody = {
  json(): Promise<unknown>;
  text(): Promise<string>;
  bytes(): Promise<Uint8Array>;
};

async function nonHttpObjects(body: LocalBody): Promise<unknown> {
  const parsed = await body.json();
  const text = await body.text();
  const bytes = await body.bytes();
  const local = { json: () => ({ local: true }), text: () => 'ok' };
  const localResult = local.json();
  return { bytes, localResult, parsed, text };
}

type LocalContext = {
  req: { json(): Promise<unknown>; text(): Promise<string> };
  json(body: unknown): unknown;
  text(body: string): unknown;
};

async function honoContextHelpers(c: LocalContext): Promise<unknown> {
  const body = await c.req.json();
  const text = await c.req.text();
  return c.json({ body, text });
}

async function thenCallbacksOfNonFetchPromises(): Promise<unknown> {
  const first = await Promise.resolve({ json: () => ({ local: true }) })
    .then(value => value.json())
    .then(null, () => null)
    .catch(() => null);
  return first?.json();
}

async function typedRequestSafeUse(request: Request): Promise<unknown> {
  const header = request.headers.get('content-length');
  const clone = request.clone();
  const bytes = await readBoundedRequestBodyBytes(clone, 1024);
  return { bytes, header, signal: request.signal };
}

export {
  boundedReads,
  cancellationAndStreams,
  fetchMetadata,
  honoContextHelpers,
  locallyConstructedResponse,
  nonHttpObjects,
  providedResponse,
  staticResponse,
  thenCallbacksOfNonFetchPromises,
  typedRequestSafeUse,
};
