import { fetchWithTimeout } from '@kilocode/worker-utils';

declare const url: string;
declare const flag: boolean;
declare const otherStream: ReadableStream;
declare const otherResponse: Response;
declare function risky(): Promise<void>;

export async function returnsBeforeUsingResponse() {
  const response = await fetch(url);
  if (flag) return; // reported
  return response;
}

export async function throwsBeforeUsingResponse() {
  const response = await fetch(url);
  if (response.status >= 300 && response.status < 400) throw new Error('redirect'); // reported
  return response;
}

export async function throwsBeforeReturningStatus() {
  const response = await fetch(url);
  if (!response.ok) return { ok: false }; // reported
  return response;
}

export async function fetchWithTimeoutEarlyThrow() {
  let response: Response;
  try {
    response = await fetchWithTimeout(fetch, new URL(url), {}, 1000);
  } catch {
    return { ok: false };
  }
  if (response.status === 404) throw new Error('missing'); // reported
  return response;
}

export async function catchChainEarlyThrow() {
  const response = await fetch(url).catch(() => {
    throw new Error('network');
  });
  if (flag) throw new Error('unexpected'); // reported
  return response;
}

export async function returnAfterPartialCancelOnly() {
  const response = await fetch(url);
  if (flag) {
    console.log(response.status);
  } else {
    void response.body?.cancel();
  }
  if (flag) return { ok: false }; // reported
  return response;
}

export async function switchEarlyExit() {
  const response = await fetch(url);
  switch (response.status) {
    case 500:
      throw new Error('server'); // reported
    default:
      return response;
  }
}

export async function cloneConsumeBeforeReturn() {
  const response = await fetch(url);
  response.clone();
  if (flag) return { ok: false }; // reported
  return response;
}

export async function readerConsumeBeforeReturn() {
  const response = await fetch(url);
  if (!response.body) throw new Error('empty');
  void response.body.getReader();
  if (flag) return { ok: false }; // reported
  return response;
}

export async function streamValuesBeforeReturn() {
  const response = await fetch(url);
  if (!response.body) throw new Error('empty');
  void response.body.values();
  if (flag) return { ok: false }; // reported
  return response;
}

export async function streamPipeThroughBeforeReturn() {
  const response = await fetch(url);
  if (!response.body) throw new Error('empty');
  void response.body.pipeThrough(new TransformStream());
  if (flag) return { ok: false }; // reported
  return response;
}

export async function swallowTryConsumeBeforeReturn() {
  const response = await fetch(url);
  try {
    await risky();
    await response.body?.cancel();
  } catch {}
  if (flag) return { ok: false }; // reported
  return response;
}

export async function catchExitAfterRiskyInTry() {
  let response: Response;
  try {
    response = await fetch(url);
    risky();
  } catch {
    return { ok: false }; // reported
  }
  return response;
}

export async function thenResponseIdentityEarlyThrow() {
  const response = await fetch(url).then(result => result);
  if (flag) throw new Error('flagged'); // reported
  return response;
}

export async function injectedFetcherEarlyThrow(fetcher: typeof fetch) {
  const response = await fetcher(url);
  if (flag) throw new Error('flagged'); // reported
  return response;
}

export async function injectedFetchImplEarlyReturn(fetchImpl: typeof fetch) {
  const response = await fetchImpl(url);
  if (flag) return { ok: false }; // reported
  return response;
}

declare const binding: {
  fetch(input: string, init?: RequestInit): Promise<Response>;
};

export async function responseTypedBindingFetchEarlyThrow() {
  let response: Response;
  response = await binding.fetch(url, {});
  if (response.status >= 300 && response.status < 400) throw new Error('redirect'); // reported
  return response;
}

export async function retryContinueWithoutCancel(fetcher: typeof fetch) {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const response = await fetcher(url);
    if (response.status === 429) continue; // reported
    return response;
  }
  return new Response('unavailable', { status: 503 });
}

export async function unconsumedBodyAliasEarlyReturn() {
  const response = await fetch(url);
  const stream = response.body;
  if (!stream) return { ok: true };
  if (flag) return { ok: false }; // reported
  return response;
}

export async function shadowedBodyAliasCancelDoesNotProtectResponse() {
  const response = await fetch(url);
  const stream = response.body;
  if (flag) {
    const stream = otherStream;
    await stream.cancel();
    return { ok: false }; // reported
  }
  return response;
}

export async function blockScopedBodyAliasDoesNotProtectLaterCancel() {
  const response = await fetch(url);
  {
    const stream = response.body;
    if (stream) console.log(stream);
  }
  {
    const stream = otherStream;
    await stream.cancel();
  }
  if (flag) return { ok: false }; // reported
  return response;
}

export async function shadowedResponseOwnerDoesNotAliasOuterResponse() {
  const response = await fetch(url);
  {
    const response = otherResponse;
    const stream = response.body;
    await stream?.cancel();
  }
  if (flag) return { ok: false }; // reported
  return response;
}

type GitHubEgressFetch = typeof fetch;

declare const githubFetch: GitHubEgressFetch | null;
declare const repository: { githubFetch: typeof fetch };
declare const env: { CLOUD_AGENT_NEXT: { fetch: typeof fetch } };
declare const c: { env: { KILOCLAW: { fetch: typeof fetch } } };
declare const params: { env: { CLOUD_AGENT_NEXT: { fetch: typeof fetch } } };

export async function nullishFallbackFetchEarlyThrow() {
  const response = await (githubFetch ?? fetch)(url);
  if (flag) throw new Error('flagged'); // reported
  return response;
}

export async function memberNullishFallbackFetchEarlyReturn() {
  const response = await (repository.githubFetch ?? fetch)(url);
  if (flag) return { ok: false }; // reported
  return response;
}

export async function conditionalFetchEarlyThrow() {
  const response = await (flag ? githubFetch : fetch)(url);
  if (flag) throw new Error('flagged'); // reported
  return response;
}

export async function envServiceBindingFetchEarlyReturn() {
  const response = await env.CLOUD_AGENT_NEXT.fetch(url);
  if (flag) return { ok: false }; // reported
  return response;
}

export async function contextEnvServiceBindingFetchEarlyThrow() {
  const response = await c.env.KILOCLAW.fetch(url);
  if (flag) throw new Error('flagged'); // reported
  return response;
}

export async function paramsEnvServiceBindingFetchEarlyReturn() {
  const response = await params.env.CLOUD_AGENT_NEXT.fetch(url);
  if (flag) return { ok: false }; // reported
  return response;
}

export async function injectedGitHubEgressFetchEarlyThrow(githubFetch: GitHubEgressFetch) {
  const response = await githubFetch(url);
  if (flag) throw new Error('flagged'); // reported
  return response;
}

export async function injectedFetchImplementationEarlyReturn(fetchImplementation: typeof fetch) {
  const response = await fetchImplementation(url);
  if (flag) return { ok: false }; // reported
  return response;
}

function nonConsumingHelper(response: Response): boolean {
  return response.ok;
}

export async function nonConsumingHelperEarlyThrow() {
  const response = await fetch(url);
  if (nonConsumingHelper(response)) throw new Error('status'); // reported
  return response;
}

function cloneReadsResponse(response: Response): Promise<string> {
  if (flag) return Promise.resolve('');
  return response.clone().text();
}

export async function cloneReadsHelperEarlyThrow() {
  const response = await fetch(url);
  if (await cloneReadsResponse(response)) throw new Error('body'); // reported
  return response;
}

export async function typedFetchAliasEarlyThrow(egress: GitHubEgressFetch) {
  const requestFetch = egress;
  const response = await requestFetch(url);
  if (flag) throw new Error('flagged'); // reported
  return response;
}

function cancelFirstResponse(a: Response, b: Response): void {
  void a.body?.cancel();
  void b;
}

export async function definedHelperWrongParameterEarlyReturn() {
  const response = await fetch(url);
  if (flag) {
    cancelFirstResponse(otherResponse, response);
    return { ok: false }; // reported
  }
  return response;
}

function cancelStatus(response: Response): boolean {
  return response.ok;
}

export async function definedCancelNamedNonConsumingEarlyThrow() {
  const response = await fetch(url);
  if (cancelStatus(response)) throw new Error('status'); // reported
  return response;
}

function maybeWrapResponse(response: Response, shouldWrap: boolean): Response | undefined {
  if (shouldWrap) return new Response(response.body);
}

export async function fallthroughWrappingHelperEarlyReturn() {
  const response = await fetch(url);
  if (flag) return maybeWrapResponse(response, flag); // reported
  return response;
}

function wrapOrThrowResponse(response: Response, shouldThrow: boolean): Response {
  if (shouldThrow) throw new Error('failed');
  return new Response(response.body);
}

export async function throwingWrappingHelperEarlyReturn() {
  const response = await fetch(url);
  if (flag) return wrapOrThrowResponse(response, flag); // reported
  return response;
}

function maybeCancelResponse(response: Response, shouldCancel: boolean): void {
  if (shouldCancel) return;
  void response.body?.cancel();
}

export async function partiallyConsumingHelperEarlyReturn() {
  const response = await fetch(url);
  if (flag) {
    maybeCancelResponse(response, flag);
    return { ok: false }; // reported
  }
  return response;
}

function readStatus(response: Response): boolean {
  return response.ok;
}

function readStatusWrapper(response: Response): boolean {
  return readStatus(response);
}

export async function helperCallingNonConsumingReadHelperEarlyThrow() {
  const response = await fetch(url);
  if (readStatusWrapper(response)) throw new Error('status'); // reported
  return response;
}

export const readOnlyResponseStatus = async (response: Response) => response.ok;

export async function exportedConstNonConsumingHelperEarlyThrow() {
  const response = await fetch(url);
  if (await readOnlyResponseStatus(response)) throw new Error('status'); // reported
  return response;
}

function cancelUnlessFlag(response: Response): void {
  const body = response.body;
  if (body === null || flag) return;
  try {
    void body.cancel();
  } catch {}
}

export async function unrelatedGuardHelperEarlyReturn() {
  const response = await fetch(url);
  if (!response.ok) {
    cancelUnlessFlag(response);
    return { ok: false }; // reported
  }
  return response;
}

function tryCancelCatchReturnHelper(response: Response): void {
  try {
    void risky();
    void response.body?.cancel();
  } catch {
    return;
  }
}

export async function helperTryCatchReturnLeakEarlyReturn() {
  const response = await fetch(url);
  if (!response.ok) {
    tryCancelCatchReturnHelper(response);
    return { ok: false }; // reported
  }
  return response;
}

function tryCancelCatchThrowHelper(response: Response): void {
  try {
    void risky();
    void response.body?.cancel();
  } catch (error) {
    throw error;
  }
}

export async function helperTryCatchThrowLeakEarlyReturn() {
  const response = await fetch(url);
  if (!response.ok) {
    tryCancelCatchThrowHelper(response);
    return { ok: false }; // reported
  }
  return response;
}

function cancelLabelledResponse(a: Response, { label }: { label: string }, b: Response): void {
  void a.body?.cancel();
  void label;
  void b;
}

export async function nonIdentifierParameterHelperWrongArgumentEarlyReturn() {
  const response = await fetch(url);
  if (flag) {
    cancelLabelledResponse(otherResponse, { label: 'failed' }, response);
    return { ok: false }; // reported
  }
  return response;
}

function cleanupBySwitchMode(response: Response, mode: string): void {
  switch (mode) {
    case 'return':
      return;
    default:
      break;
  }
  void response.body?.cancel();
}

export async function switchHelperLeakEarlyReturn() {
  const response = await fetch(url);
  if (!response.ok) {
    cleanupBySwitchMode(response, flag ? 'return' : 'other');
    return { ok: false }; // reported
  }
  return response;
}

interface NamedFetchClient {
  fetch: typeof fetch;
}

declare const namedFetchClient: NamedFetchClient;

export async function namedInterfaceFetchEarlyThrow() {
  const response = await namedFetchClient.fetch(url);
  if (flag) throw new Error('flagged'); // reported
  return response;
}

type NamedFetchRepo = { githubFetch: GitHubEgressFetch | null };

declare const namedFetchRepo: NamedFetchRepo;

export async function namedAliasFetchEarlyReturn() {
  const response = await namedFetchRepo.githubFetch!(url);
  if (flag) return { ok: false }; // reported
  return response;
}

declare const services: { egress: { githubFetch: typeof fetch } };

export async function nestedMemberFetchEarlyThrow() {
  const response = await services.egress.githubFetch(url);
  if (flag) throw new Error('flagged'); // reported
  return response;
}

class ThisFetchClient {
  githubFetch: typeof fetch = fetch;

  async request() {
    const response = await this.githubFetch(url);
    if (flag) return { ok: false }; // reported
    return response;
  }
}

export async function lockedBodyNotConsumedEarlyReturn() {
  const response = await fetch(url);
  void response.body?.getReader();
  if (response.body?.locked) return { ok: false }; // reported
  return response;
}

function recurseWithoutCanceling(response: Response, retries: number): void {
  if (retries === 0) return;
  recurseWithoutCanceling(response, retries - 1);
  void response;
}

export async function recursiveNonConsumingHelperEarlyReturn() {
  const response = await fetch(url);
  if (!response.ok) {
    recurseWithoutCanceling(response, 2);
    return { ok: false }; // reported
  }
  return response;
}

export async function webClientRetryAndNonOkEarlyReturn() {
  let response: Response;
  try {
    response = await fetch(url);
  } catch {
    return { ok: false };
  }
  if (response.status === 429 || response.status >= 500) return { ok: false }; // reported
  if (!response.ok) return { ok: false }; // reported
  return response;
}

export async function injectedFetchImplEarlyThrow(fetchImpl: typeof fetch) {
  const response = await fetchImpl(url);
  if (!response.ok) throw new Error('request failed'); // reported
  return response;
}

function wrapUnlessBreakSkips(response: Response, mode: string): Response | undefined {
  switch (mode) {
    case 'skip':
      if (flag) break;
      return new Response(response.body);
    default:
      return new Response(response.body);
  }
}

export async function conditionalBreakWrappingHelperEarlyReturn() {
  const response = await fetch(url);
  if (flag) return wrapUnlessBreakSkips(response, mode); // reported
  return response;
}

function wrapUnlessFinallyBreaks(response: Response, mode: string): Response | undefined {
  switch (mode) {
    case 'skip':
      try {
        return new Response(response.body);
      } finally {
        if (flag) break;
      }
    default:
      return new Response(response.body);
  }
}

export async function finallyBreakWrappingHelperEarlyReturn() {
  const response = await fetch(url);
  if (flag) return wrapUnlessFinallyBreaks(response, mode); // reported
  return response;
}

class LocalFetchClient {
  githubFetch: typeof fetch = fetch;
}

export async function localClassFetchEarlyReturn(client: LocalFetchClient) {
  const response = await client.githubFetch(url);
  if (flag) return { ok: false }; // reported
  return response;
}

class ConstructorFetchClient {
  constructor(private readonly githubFetch: typeof fetch) {}

  async request() {
    const response = await this.githubFetch(url);
    if (flag) return { ok: false }; // reported
    return response;
  }
}

interface BaseNamedFetchClient {
  githubFetch: GitHubEgressFetch | null;
}

interface ExtendedNamedFetchClient extends BaseNamedFetchClient {
  id: string;
}

declare const extendedNamedFetchClient: ExtendedNamedFetchClient;

export async function interfaceExtendsFetchEarlyReturn() {
  const response = await extendedNamedFetchClient.githubFetch!(url);
  if (flag) return { ok: false }; // reported
  return response;
}

function maybeWrapLabeledBreak(response: Response, mode: string): Response | undefined {
  outer: {
    switch (mode) {
      case 'skip':
        break outer;
      default:
        return new Response(response.body);
    }
    return new Response(response.body);
  }
}

export async function labeledBreakWrappingHelperEarlyReturn() {
  const response = await fetch(url);
  if (flag) return maybeWrapLabeledBreak(response, mode); // reported
  return response;
}

class BaseFetchClient {
  githubFetch: typeof fetch = fetch;
}

class ExtendedFetchClient extends BaseFetchClient {}

export async function classExtendsFetchEarlyReturn(client: ExtendedFetchClient) {
  const response = await client.githubFetch(url);
  if (flag) return { ok: false }; // reported
  return response;
}

class ExtendedThisFetchClient extends BaseFetchClient {
  async request() {
    const response = await this.githubFetch(url);
    if (flag) return { ok: false }; // reported
    return response;
  }
}

class DefaultConstructorFetchClient {
  constructor(private readonly githubFetch: typeof fetch = fetch) {}

  async request() {
    const response = await this.githubFetch(url);
    if (flag) return { ok: false }; // reported
    return response;
  }
}

export async function defaultConstructorFetchEarlyReturn(client: DefaultConstructorFetchClient) {
  const response = await client.githubFetch(url);
  if (flag) return { ok: false }; // reported
  return response;
}

function acquireStreamReader(response: Response): void {
  const reader = response.body?.getReader();
  if (!reader) return;
  reader.releaseLock();
}

export async function acquiredReaderWithoutCancelEarlyReturn() {
  const response = await fetch(url);
  if (flag) {
    acquireStreamReader(response);
    return { ok: false }; // reported
  }
  return response;
}
