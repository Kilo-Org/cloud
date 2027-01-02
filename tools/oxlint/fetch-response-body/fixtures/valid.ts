declare const url: string;
declare const flag: boolean;
declare function cancelUnreadResponseBody(response: Response): void;
declare function readBoundedBody(body: ReadableStream, limit: number): Promise<Uint8Array>;
declare function readBoundedJsonBody(body: ReadableStream, limit: number): Promise<unknown>;
declare function readResponse(response: Response): Promise<string>;
declare function risky(): Promise<void>;
const fetchWithTimeout = async (url: string, init: RequestInit) => {
  void url;
  void init;
  return { response: new Response('ok'), failure: true as const };
};

export async function tryFinallyHelper() {
  let response: Response;
  try {
    response = await fetch(url);
  } catch {
    return { ok: false };
  }
  try {
    if (response.status === 403) return { ok: false };
    return { ok: true };
  } finally {
    cancelUnreadResponseBody(response);
  }
}

export async function tryFinallyInline() {
  const response = await fetch(url);
  try {
    if (!response.ok) throw new Error('bad');
    return response;
  } finally {
    if (response.body) void response.body.cancel().catch(() => undefined);
  }
}

export async function inlineCancelBeforeThrow() {
  const response = await fetch(url);
  if (response.status === 404) {
    await response.body?.cancel();
    throw new Error('missing');
  }
  return response;
}

export async function inlineCancelCatchChain() {
  const response = await fetch(url);
  if (!response.ok) {
    void response.body?.cancel().catch(() => undefined);
    return { ok: false };
  }
  return { ok: true, body: await response.text() };
}

export async function noContentEarlyReturn() {
  const response = await fetch(url);
  if (response.status === 204) return { ok: true, body: null };
  if (204 === response.status) return { ok: true, body: null };
  switch (response.status) {
    case 204:
      return { ok: true, body: null };
    default:
      break;
  }
  return { ok: true, body: await response.json() };
}

export async function consumeBeforeEarlyReturns() {
  const response = await fetch(url);
  const body = await response.text();
  if (flag) return { ok: false };
  return { ok: true, body };
}

export async function jsonConsumeBeforeThrow() {
  const response = await fetch(url);
  const data = await response.json();
  if (flag) throw new Error('flagged');
  return data;
}

export async function readHelperBeforeThrow() {
  const response = await fetch(url);
  if (!response.body) return { ok: false };
  const bytes = await readBoundedBody(response.body, 1024);
  if (flag) throw new Error('flagged');
  return { ok: true, bytes };
}

export async function namedReadHelperBeforeReturn() {
  const response = await fetch(url);
  if (!response.ok) {
    void readResponse(response);
    return { ok: false };
  }
  return { ok: true, body: await response.text() };
}

export async function returnBodyDirectly() {
  const response = await fetch(url);
  if (flag) return response.body;
  return response;
}

export async function returnResponseDirectly() {
  const response = await fetch(url);
  if (flag) return response;
  return response;
}

export async function catchExitsAfterFetchFailure() {
  let response: Response;
  try {
    response = await fetch(url);
  } catch {
    throw new Error('network');
  }
  return response;
}

export async function catchChainExitsAfterFetchFailure() {
  const response = await fetch(url).catch(() => {
    if (flag) return Response.error();
    throw new Error('network');
  });
  return response;
}

export async function status500ExemptNotApplied() {
  const response = await fetch(url);
  if (response.status === 500) {
    await response.body?.cancel();
    throw new Error('server');
  }
  return response;
}

export async function locallyDefinedFetchWithTimeout() {
  const fetched = await fetchWithTimeout(url, {});
  if ('failure' in fetched && flag) throw new Error('failed');
  return fetched;
}

export async function thenConsumesBeforeReturn() {
  const data = await fetch(url).then(response => response.json());
  if (flag) return { ok: false };
  return { ok: true, data };
}

export async function returnWrappedResponse() {
  const response = await fetch(url);
  if (flag) return new Response(response.body, { status: response.status });
  return response;
}

export async function returnObjectWithBody() {
  const response = await fetch(url);
  if (flag) return { body: response.body };
  return response;
}

export async function tryRethrowConsumeBeforeReturn() {
  const response = await fetch(url);
  try {
    await risky();
    await response.body?.cancel();
  } catch (error) {
    await response.body?.cancel();
    throw error;
  }
  if (flag) return { ok: false };
  return response;
}

export async function tryCatchConsumeFallsThrough() {
  const response = await fetch(url);
  try {
    await risky();
    await response.body?.cancel();
  } catch {
    await response.body?.cancel();
  }
  if (flag) return { ok: false };
  return response;
}

declare const options: { fetch(key: string): Promise<{ ok: boolean }> };
declare const binding: { fetch(input: string, init?: RequestInit): Promise<Response> };

export async function nonResponseFetchHelperEarlyThrow() {
  const outcome = await options.fetch('key');
  if (flag) throw new Error('flagged');
  return outcome;
}

export async function untypedBindingFetchEarlyThrow() {
  const response = await binding.fetch(url);
  if (flag) throw new Error('flagged');
  return response;
}

export async function responseTypedBindingFetchCancel() {
  const response: Response = await binding.fetch(url);
  if (!response.ok) {
    void response.body?.cancel().catch(() => undefined);
    return { ok: false };
  }
  return response;
}

export async function retryContinueAfterCancel(fetcher: typeof fetch) {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const response = await fetcher(url);
    if (response.status === 429) {
      void response.body?.cancel().catch(() => undefined);
      continue;
    }
    return response;
  }
  return new Response('unavailable', { status: 503 });
}

export async function labeledInnerContinueKeepsOuterResponse(fetcher: typeof fetch) {
  for (let outerAttempt = 0; outerAttempt < 2; outerAttempt += 1) {
    const response = await fetcher(url);
    inner: for (let attempt = 0; attempt < 2; attempt += 1) {
      if (flag) continue inner;
    }
    return response;
  }
  return new Response('unavailable', { status: 503 });
}

export async function aliasedBodyGuardAndReadHelper() {
  let response: Response;
  try {
    response = await fetch(url);
  } catch {
    return { ok: false };
  }
  const stream = response.body;
  if (!stream) return { ok: false };
  let responseBody: unknown;
  try {
    responseBody = await readBoundedJsonBody(stream, 64 * 1024);
  } catch {
    return { ok: false };
  }
  if (!response.ok) return { ok: false };
  return { ok: true, responseBody };
}

export async function aliasedBodyCancelBeforeThrow() {
  const response = await fetch(url);
  const stream = response.body;
  if (flag) {
    await stream?.cancel();
    throw new Error('flagged');
  }
  return response;
}

export async function aliasedBodyCancelAcrossMutuallyExclusiveFetches() {
  let response: Response;
  if (flag) {
    response = await fetch(url);
  } else {
    response = await fetch(url);
  }
  const stream = response.body;
  if (flag) {
    await stream?.cancel();
    return { ok: false };
  }
  return response;
}

export async function tryCancelFirstStatementFallsThrough() {
  const response = await fetch(url);
  try {
    await response.body?.cancel();
  } catch {}
  if (flag) return { ok: false };
  return response;
}

type GitHubEgressFetch = typeof fetch;

declare const githubFetch: GitHubEgressFetch | null;
declare const repository: { githubFetch: typeof fetch };
declare const env: { CLOUD_AGENT_NEXT: { fetch: typeof fetch } };

async function rejectResponse(response: Response): Promise<never> {
  await response.body?.cancel().catch(() => undefined);
  throw new Error('rejected');
}

function wrapResponse(response: Response): Response {
  return new Response(response.body, { status: response.status });
}

export async function canceledFallbackFetch() {
  const response = await (githubFetch ?? fetch)(url);
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    return { ok: false };
  }
  return response;
}

export async function canceledConditionalFetch() {
  const response = await (flag ? githubFetch : fetch)(url);
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    return { ok: false };
  }
  return response;
}

export async function canceledServiceBindingFetch() {
  const response = await env.CLOUD_AGENT_NEXT.fetch(url);
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    return { ok: false };
  }
  return response;
}

export async function canceledInjectedGitHubFetch(githubFetch: GitHubEgressFetch) {
  const response = await githubFetch(url);
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    return { ok: false };
  }
  return response;
}

export async function cancelingHelperBeforeThrow() {
  const response = await fetch(url);
  if (!response.ok) return rejectResponse(response);
  return response;
}

export async function wrappingHelperReturnsResponse() {
  const response = await fetch(url);
  if (flag) return wrapResponse(response);
  return response;
}

declare const otherResponse: Response;

function cancelFirstResponse(a: Response, b: Response): void {
  void a.body?.cancel();
  void b;
}

export async function definedHelperCorrectParameterEarlyReturn() {
  const response = await fetch(url);
  if (flag) {
    cancelFirstResponse(response, otherResponse);
    return { ok: false };
  }
  return response;
}

const wrapConciseResponse = (response: Response) => new Response(response.body);

export async function conciseArrowWrappingHelperEarlyReturn() {
  const response = await fetch(url);
  if (flag) return wrapConciseResponse(response);
  return response;
}

export const rejectExportedResponse = async (response: Response): Promise<never> => {
  await response.body?.cancel().catch(() => undefined);
  throw new Error('rejected');
};

export async function exportedConstHelperBeforeReturn() {
  const response = await fetch(url);
  if (!response.ok) return rejectExportedResponse(response);
  return response;
}

function readAndClose(response: Response): Promise<void> | void {
  const stream = response.body;
  return stream?.cancel();
}

export async function aliasedHelperBodyEarlyThrow() {
  const response = await fetch(url);
  if (!response.ok) {
    await readAndClose(response);
    return { ok: false };
  }
  return response;
}

function cancelIfBodyPresent(response: Response): void {
  if (response.body) {
    void response.body.cancel();
  }
}

export async function bodyPresenceHelperEarlyThrow() {
  const response = await fetch(url);
  if (!response.ok) {
    cancelIfBodyPresent(response);
    return { ok: false };
  }
  return response;
}

function cancelOnEitherBranch(response: Response, shouldCancel: boolean): void {
  if (shouldCancel) {
    void response.body?.cancel();
    return;
  }
  void response.body?.cancel();
}

export async function allBranchesConsumingHelperEarlyReturn() {
  const response = await fetch(url);
  if (!response.ok) {
    cancelOnEitherBranch(response, flag);
    return { ok: false };
  }
  return response;
}

function wrapInnerResponse(response: Response): Response {
  return new Response(response.body, { status: response.status });
}

function wrapOuterResponse(response: Response): Response {
  return wrapInnerResponse(response);
}

export async function composedWrappingHelperEarlyReturn() {
  const response = await fetch(url);
  if (flag) return wrapOuterResponse(response);
  return response;
}

declare const optionsFetcher: { fetcher(key: string): Promise<{ ok: boolean }> };

export async function nonHttpFetcherMemberEarlyThrow() {
  const outcome = await optionsFetcher.fetcher('key');
  if (flag) throw new Error('flagged');
  return outcome;
}

function cancelBodyWithTry(response: Response): void {
  try {
    void response.body?.cancel();
  } catch {}
}

export async function tryCatchHelperEarlyReturn() {
  const response = await fetch(url);
  if (!response.ok) {
    cancelBodyWithTry(response);
    return { ok: false };
  }
  return response;
}

function cancelUnavailableBody(response: Response): void {
  const body = response.body;
  if (body === null || response.bodyUsed) return;
  try {
    void body.cancel();
  } catch {}
}

export async function unavailableBodyHelperEarlyReturn() {
  const response = await fetch(url);
  if (!response.ok) {
    cancelUnavailableBody(response);
    return { ok: false };
  }
  return response;
}

function handleError(response: Response, { code }: { code: string }): void {
  void response.body?.cancel();
  void code;
}

export async function nonIdentifierParameterHelperEarlyReturn() {
  const response = await fetch(url);
  if (!response.ok) {
    handleError(response, { code: 'failed' });
    return { ok: false };
  }
  return response;
}

function cleanupResponseBySwitch(response: Response, mode: string): void {
  switch (mode) {
    case 'cancel':
      void response.body?.cancel();
      return;
    default:
      void response.body?.cancel();
      return;
  }
}

export async function switchHelperAllPathsConsumeEarlyReturn() {
  const response = await fetch(url);
  if (!response.ok) {
    cleanupResponseBySwitch(response, flag ? 'cancel' : 'default');
    return { ok: false };
  }
  return response;
}

function cancelWhenBodyPresent(response: Response): void {
  if (response.body !== null) {
    void response.body.cancel();
  } else {
    console.warn('empty body');
  }
}

export async function bodyPresenceWithElseHelperEarlyReturn() {
  const response = await fetch(url);
  if (!response.ok) {
    cancelWhenBodyPresent(response);
    return { ok: false };
  }
  return response;
}

interface NamedClient {
  fetch: typeof fetch;
}

declare const namedClient: NamedClient;

export async function namedInterfaceFetchCancel() {
  const response = await namedClient.fetch(url);
  if (!response.ok) {
    void response.body?.cancel().catch(() => undefined);
    return { ok: false };
  }
  return response;
}

type NamedRepository = { githubFetch: GitHubEgressFetch | null };

declare const namedRepository: NamedRepository;

export async function namedAliasFetchCancel() {
  const response = await namedRepository.githubFetch!(url);
  if (!response.ok) {
    void response.body?.cancel().catch(() => undefined);
    return { ok: false };
  }
  return response;
}

function wrapByStatus(response: Response): Response {
  switch (response.status) {
    case 200:
      return new Response(response.body);
    default:
      return new Response(response.body);
  }
}

export async function switchWrappingHelperEarlyReturn() {
  const response = await fetch(url);
  if (flag) return wrapByStatus(response);
  return response;
}

function wrapRecovering(response: Response): Response {
  try {
    if (flag) throw new Error('retry');
  } catch {}
  return new Response(response.body);
}

export async function tryCatchWrappingHelperEarlyReturn() {
  const response = await fetch(url);
  if (flag) return wrapRecovering(response);
  return response;
}

function wrapBothBranches(response: Response): Response {
  try {
    if (flag) return new Response(response.body);
    throw new Error('retry');
  } catch {
    return new Response(response.body);
  }
}

export async function tryCatchBothBranchesWrappingHelperEarlyReturn() {
  const response = await fetch(url);
  if (flag) return wrapBothBranches(response);
  return response;
}

function consumeResponseRecursively(response: Response, retries: number): Promise<void> | void {
  if (retries === 0) return response.body?.cancel();
  return consumeResponseRecursively(response, retries - 1);
}

export async function recursiveConsumingHelperEarlyReturn() {
  const response = await fetch(url);
  if (!response.ok) {
    consumeResponseRecursively(response, 2);
    return { ok: false };
  }
  return response;
}

export async function webClientRetryAndNonOkEarlyReturnAfterCancel() {
  let response: Response;
  try {
    response = await fetch(url);
  } catch {
    return { ok: false };
  }
  if (response.status === 429 || response.status >= 500) {
    await response.body?.cancel().catch(() => undefined);
    return { ok: false };
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    return { ok: false };
  }
  return response;
}

export async function injectedFetchImplEarlyThrowAfterCancel(fetchImpl: typeof fetch) {
  const response = await fetchImpl(url);
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    throw new Error('request failed');
  }
  return response;
}

function wrapAfterConditionalBreak(response: Response, mode: string): Response {
  switch (mode) {
    case 'skip':
      if (flag) break;
      return new Response(response.body);
    default:
      return new Response(response.body);
  }
  return new Response(response.body);
}

export async function switchBreakWrappingHelperEarlyReturn() {
  const response = await fetch(url);
  if (flag) return wrapAfterConditionalBreak(response, mode);
  return response;
}

function wrapWithFinallyBreakFallback(response: Response, mode: string): Response {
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
  return new Response(response.body);
}

export async function finallyBreakWrappingHelperFallbackEarlyReturn() {
  const response = await fetch(url);
  if (flag) return wrapWithFinallyBreakFallback(response, mode);
  return response;
}

class CancelLocalFetchClient {
  githubFetch: typeof fetch = fetch;
}

export async function localClassFetchCancel(client: CancelLocalFetchClient) {
  const response = await client.githubFetch(url);
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    return { ok: false };
  }
  return response;
}

class CancelConstructorFetchClient {
  constructor(private readonly githubFetch: typeof fetch) {}

  async request() {
    const response = await this.githubFetch(url);
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      return { ok: false };
    }
    return response;
  }
}

interface BaseCancelClient {
  githubFetch: GitHubEgressFetch | null;
}

interface ExtendedCancelClient extends BaseCancelClient {
  id: string;
}

declare const extendedCancelClient: ExtendedCancelClient;

export async function interfaceExtendsFetchCancel() {
  const response = await extendedCancelClient.githubFetch!(url);
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    return { ok: false };
  }
  return response;
}

async function consumeStreamedBody(response: Response): Promise<void> {
  const reader = response.body?.getReader();
  if (!reader) return;
  try {
    while (true) {
      const { done } = await reader.read();
      if (done) break;
    }
  } finally {
    void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

export async function streamedReaderConsumeHelperEarlyReturn() {
  const response = await fetch(url);
  if (!response.ok) {
    await consumeStreamedBody(response);
    return { ok: false };
  }
  return response;
}

export async function inlineReaderCancelBeforeEarlyReturn() {
  const response = await fetch(url);
  if (!response.ok) {
    const reader = response.body?.getReader();
    if (reader) await reader.cancel();
    return { ok: false };
  }
  return response;
}

function wrapAfterLabeledBreak(response: Response, mode: string): Response {
  outer: {
    switch (mode) {
      case 'skip':
        break outer;
      default:
        return new Response(response.body);
    }
  }
  return new Response(response.body);
}

export async function labeledBreakFallbackWrappingHelperEarlyReturn() {
  const response = await fetch(url);
  if (flag) return wrapAfterLabeledBreak(response, mode);
  return response;
}

class BaseCancelFetchClient {
  githubFetch: typeof fetch = fetch;
}

class ExtendedCancelFetchClient extends BaseCancelFetchClient {}

export async function classExtendsFetchCancel(client: ExtendedCancelFetchClient) {
  const response = await client.githubFetch(url);
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    return { ok: false };
  }
  return response;
}

class DefaultConstructorCancelFetchClient {
  constructor(private readonly githubFetch: typeof fetch = fetch) {}

  async request() {
    const response = await this.githubFetch(url);
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      return { ok: false };
    }
    return response;
  }
}
