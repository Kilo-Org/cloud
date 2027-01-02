import { readBoundedBody, readBoundedStream } from '@kilocode/worker-utils/bounded-stream-reader';
import {
  readJsonWithinBudget,
  readTextWithinBudget,
} from '../../../../apps/web/src/lib/bounded-service-fetch';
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

const fetchWithinBudget = async (_url: string) => ({
  json: async () => ({ local: true }),
});

async function locallyDefinedFetchWithinBudget(): Promise<unknown> {
  const fetched = await fetchWithinBudget('https://example.invalid/');
  return fetched.json();
}

async function fetchWithinBudgetBoundedReads(response: Response): Promise<unknown> {
  const bounded = await readBoundedBody(response.body!, 64 * 1024);
  const parsed = await readJsonWithinBudget(response, 5_000, 64 * 1024);
  const text = await readTextWithinBudget(response, 5_000, 64 * 1024);
  return { bounded, parsed, text };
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

async function promiseAllNonFetchObjects(): Promise<unknown> {
  const [first, second] = await Promise.all([
    Promise.resolve({ json: () => ({ local: true }) }),
    { text: () => 'local' },
  ]);
  return { first: first.json(), second: second.text() };
}

async function promiseAllSettledNonFetchObjects(): Promise<unknown> {
  const [first, second] = await Promise.allSettled([
    { json: async () => ({ local: true }) },
    Promise.resolve({ text: async () => 'local' }),
  ]);
  return {
    first: first.status === 'fulfilled' ? first.value.json() : null,
    second: second.status === 'fulfilled' ? second.value.text() : null,
  };
}

async function promiseAllLocallyCreatedResponses(): Promise<unknown> {
  const [first, second] = await Promise.all([Response.json({ ok: true }), new Response('ok')]);
  return { first: await first.json(), second: await second.text() };
}

async function promiseAllSettledLocallyCreatedResponse(): Promise<unknown> {
  const [first] = await Promise.allSettled([Response.json({ ok: true })]);
  return first.status === 'fulfilled' ? first.value.json() : null;
}

async function promiseAllIndexMapping(url: string): Promise<unknown> {
  const [fetched, local] = await Promise.all([fetch(url), { json: async () => ({ local: true }) }]);
  return { status: fetched.status, local: local.json() };
}

async function promiseAllSettledIndexMapping(url: string): Promise<unknown> {
  const results = await Promise.allSettled([fetch(url), { json: async () => ({ local: true }) }]);
  const localResult = results[1];
  return localResult.status === 'fulfilled' ? localResult.value.json() : null;
}

async function promiseAllSettledIndexMappingReversed(url: string): Promise<unknown> {
  const results = await Promise.allSettled([{ json: async () => ({ local: true }) }, fetch(url)]);
  const first = results[0];
  return first.status === 'fulfilled' ? first.value.json() : null;
}

async function locallyShadowedPromise(url: string): Promise<unknown> {
  const Promise = {
    all: async (_values: readonly unknown[]) => [{ json: async () => ({ local: true }) }],
  };
  const [response] = await Promise.all([fetch(url)]);
  return response.json();
}

export {
  boundedReads,
  cancellationAndStreams,
  fetchWithinBudgetBoundedReads,
  locallyConstructedResponse,
  locallyDefinedFetchWithTimeout,
  locallyDefinedFetchWithinBudget,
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
  promiseAllNonFetchObjects,
  promiseAllSettledNonFetchObjects,
  promiseAllLocallyCreatedResponses,
  promiseAllSettledLocallyCreatedResponse,
  promiseAllIndexMapping,
  promiseAllSettledIndexMapping,
  promiseAllSettledIndexMappingReversed,
  locallyShadowedPromise,
};
