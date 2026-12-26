import { fetchWithTimeout } from '@kilocode/worker-utils';

declare const url: string;
declare const flag: boolean;
declare const fetcher: typeof fetch;
declare const fetchImpl: typeof fetch;
declare const auth: { binding: { fetch: typeof fetch } };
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

export async function continueOnRetryableResponse() {
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    const response = await fetch(url);
    if (response.status === 429 || response.status >= 500) continue; // reported
    return response;
  }
  throw new Error('unreachable');
}

export async function redirectThrowFromFetcher() {
  const response = await fetcher(url, { redirect: 'manual' });
  if (response.status >= 300 && response.status < 400) throw new Error('redirect'); // reported
  return response;
}

export async function fetchImplEarlyThrow() {
  const response = await fetchImpl(url);
  if (!response.ok) throw new Error('failed'); // reported
  return response;
}

export async function fetchImplRetryContinue() {
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    const response = await fetchImpl(url);
    if (response.status >= 500) continue; // reported
    return response;
  }
  throw new Error('unreachable');
}

export async function bindingFetchEarlyThrow() {
  const response = await auth.binding.fetch(url);
  if (!response.ok) throw new Error('failed'); // reported
  return response;
}

export async function bindingFetchRetryContinue() {
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    const response = await auth.binding.fetch(url);
    if (response.status >= 500) continue; // reported
    return response;
  }
  throw new Error('unreachable');
}
