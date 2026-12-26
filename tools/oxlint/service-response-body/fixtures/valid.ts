import { readBoundedStream } from '@kilocode/worker-utils/bounded-stream-reader';
import {
  readBoundedBytes,
  readBoundedJsonBody,
} from '../../../../services/git-token-service/src/lib/bounded-read.js';

async function boundedReads(response: Response): Promise<unknown> {
  const json = await readBoundedJsonBody(response.body!, 64 * 1024);
  const bytes = await readBoundedBytes(response.body!, 64 * 1024);
  const streamed = await readBoundedStream(response.body!, 64 * 1024);
  return { bytes, json, streamed };
}

async function cancellationAndStreams(response: Response): Promise<unknown> {
  await response.body?.cancel();
  const clone = response.clone();
  const reader = response.body?.getReader();
  const headers = response.headers.get('content-type');
  return { clone, headers, reader };
}

function staticResponse(): Response {
  return Response.json({ ok: true });
}

async function locallyConstructedResponse(): Promise<unknown> {
  const response = Response.json({ ok: true });
  return response.json();
}

type LocalBody = {
  json(): Promise<unknown>;
  text(): Promise<string>;
  bytes(): Promise<Uint8Array>;
};

async function nonFetchObjects(body: LocalBody, request: Request): Promise<unknown> {
  const parsed = await body.json();
  const text = await body.text();
  const bytes = await body.bytes();
  const requestBody = await request.json();
  const local = { json: () => ({ local: true }) };
  const localResult = local.json();
  return { bytes, localResult, parsed, requestBody, text };
}

async function providedResponse(response: Response): Promise<unknown> {
  return response.json();
}

async function thenCallbackOfNonFetchPromise(): Promise<unknown> {
  return Promise.resolve({ json: () => ({ local: true }) }).then(value => value.json());
}

async function thenPassThroughOfNonFetchPromise(): Promise<unknown> {
  const value = await Promise.resolve({ json: () => ({ local: true }) }).then(result => result);
  return value.json();
}

async function thenNullAndCatchOfNonFetchPromise(): Promise<unknown> {
  const first = await Promise.resolve({ json: () => ({ local: true }) }).then(null, () => null);
  const second = await Promise.resolve({ json: () => ({ local: true }) }).catch(() => null);
  return { first: first?.json(), second: second?.json() };
}

export {
  boundedReads,
  cancellationAndStreams,
  locallyConstructedResponse,
  nonFetchObjects,
  providedResponse,
  staticResponse,
  thenCallbackOfNonFetchPromise,
  thenNullAndCatchOfNonFetchPromise,
  thenPassThroughOfNonFetchPromise,
};
