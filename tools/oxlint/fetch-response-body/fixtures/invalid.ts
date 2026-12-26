import { fetchWithTimeout } from '@kilocode/worker-utils';

declare const url: string;
declare const flag: boolean;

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
