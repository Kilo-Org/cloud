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
