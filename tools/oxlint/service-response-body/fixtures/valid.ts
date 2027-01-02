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

const fetchWithTimeout = async (_url: string) => ({
  json: async () => ({ local: true }),
});

async function locallyDefinedFetchWithTimeout(): Promise<unknown> {
  const fetched = await fetchWithTimeout('https://example.invalid/');
  return fetched.json();
}

const options = {
  fetch: async (_key: string) => ({ json: async () => ({ local: true }) }),
};

async function unrelatedFetchHelper(): Promise<unknown> {
  return options.fetch('key').then(value => value.json());
}

async function passthroughProvidedResponse(response: Response): Promise<Response> {
  return response;
}

async function readProvidedThroughHelper(response: Response): Promise<unknown> {
  const returned = await passthroughProvidedResponse(response);
  return returned.json();
}

function locallyCreatedResponseHelper(): Response {
  return Response.json({ ok: true });
}

async function readsLocallyCreatedHelper(): Promise<unknown> {
  return (await locallyCreatedResponseHelper()).json();
}

async function postWeb(_binding: unknown) {
  return { status: 'sent' as const, response: Response.json({ ok: true }) };
}

async function locallyDefinedPostWeb(): Promise<unknown> {
  const posted = await postWeb(undefined);
  return posted.response.json();
}

const localStubFetch = (async (_url: string) => ({
  json: async () => ({ local: true }),
})) as unknown as typeof fetch;

async function parameterDefaultedToLocalStub(
  url: string,
  fetchImpl: typeof fetch = localStubFetch
): Promise<unknown> {
  const response = await fetchImpl(url);
  return response.json();
}

async function destructuredDefaultToLocalStub(options: {
  fetchImpl?: typeof fetch;
}): Promise<unknown> {
  const { fetchImpl = localStubFetch } = options;
  const response = await fetchImpl('https://example.invalid/');
  return response.json();
}

async function injectedNonFetchCallback(
  fetchSomething: (url: string) => Promise<{ json(): Promise<unknown> }>,
  url: string
): Promise<unknown> {
  const response = await fetchSomething(url);
  return response.json();
}

async function unDefaultedFetcherParameter(url: string, fetcher: typeof fetch): Promise<unknown> {
  const response = await fetcher(url);
  return response.json();
}

async function callWorkspaceUtsGrant(_env: unknown, _ctx: unknown, _path: string, _body: unknown) {
  return { json: async () => ({ local: true }) };
}

async function locallyDefinedCallWorkspaceUtsGrant(): Promise<unknown> {
  const response = await callWorkspaceUtsGrant(undefined, undefined, '/local', {});
  return response.json();
}

async function withTimeoutSignal(
  _timeoutMs: number,
  callback: (signal: AbortSignal) => Promise<unknown>
): Promise<unknown> {
  return callback(new AbortController().signal);
}

async function locallyDefinedWithTimeoutSignal(): Promise<unknown> {
  const value = await withTimeoutSignal(1_000, async () => ({
    json: async () => ({ local: true }),
  }));
  return value.json();
}

async function locallyWrappedResponse(): Promise<{ response: Response }> {
  const response = Response.json({ ok: true });
  return { response };
}

async function readsLocallyWrappedResponse(): Promise<unknown> {
  const fetched = await locallyWrappedResponse();
  return fetched.response.json();
}

async function locallyDefinedFetchWithTimeoutWrapper(url: string): Promise<{ response: Response }> {
  void url;
  const response = Response.json({ ok: true });
  return { response };
}

async function readsLocallyDefinedFetchWithTimeoutWrapper(url: string): Promise<unknown> {
  const fetched = await locallyDefinedFetchWithTimeoutWrapper(url);
  return fetched.response.text();
}

async function boundedWrapperRead(response: Response): Promise<unknown> {
  const bounded = await readBoundedJsonBody(response.body!, 64 * 1024);
  return { bounded };
}

function makeLocalResponseWrapper(): { response: Response } {
  return { response: Response.json({ ok: true }) };
}

async function conciseArrowLocalWrapperRead(): Promise<unknown> {
  const wrap = () => makeLocalResponseWrapper();
  const fetched = await wrap();
  return fetched.response.json();
}

async function awaitedConciseArrowLocalWrapperRead(): Promise<unknown> {
  const wrap = async () => await makeLocalResponseWrapper();
  const fetched = await wrap();
  return fetched.response.text();
}

export {
  boundedReads,
  cancellationAndStreams,
  locallyConstructedResponse,
  locallyDefinedFetchWithTimeout,
  locallyDefinedPostWeb,
  nonFetchObjects,
  providedResponse,
  readProvidedThroughHelper,
  readsLocallyCreatedHelper,
  staticResponse,
  parameterDefaultedToLocalStub,
  destructuredDefaultToLocalStub,
  injectedNonFetchCallback,
  unDefaultedFetcherParameter,
  thenCallbackOfNonFetchPromise,
  thenNullAndCatchOfNonFetchPromise,
  thenPassThroughOfNonFetchPromise,
  unrelatedFetchHelper,
  locallyDefinedCallWorkspaceUtsGrant,
  locallyDefinedWithTimeoutSignal,
  readsLocallyWrappedResponse,
  readsLocallyDefinedFetchWithTimeoutWrapper,
  boundedWrapperRead,
  conciseArrowLocalWrapperRead,
  awaitedConciseArrowLocalWrapperRead,
};
