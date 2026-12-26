import { fetchWithTimeout, fetchWithTimeout as timedFetch } from '@kilocode/worker-utils';
import * as workerUtils from '@kilocode/worker-utils';

async function earlyReturn(url: string): Promise<unknown> {
  const response = await fetchWithTimeout(fetch, url, {}, 1_000);
  if (!response.ok) {
    return null; // reported
  }
  return response.json();
}

async function earlyThrow(url: string): Promise<unknown> {
  const response = await timedFetch(fetch, url, {}, 1_000);
  if (response.status >= 400) {
    throw new Error(`status ${response.status}`); // reported
  }
  return response.text();
}

async function namespaceEarlyExit(url: string): Promise<unknown> {
  const response = await workerUtils.fetchWithTimeout(fetch, url, {}, 1_000);
  if (response.status === 200) {
    return response.status; // reported
  }
  return response.arrayBuffer();
}

async function assignedInsideTry(url: string): Promise<unknown> {
  let response: Response;
  try {
    response = await fetchWithTimeout(fetch, url, {}, 1_000);
  } catch {
    return { fallback: true };
  }
  if (response.status === 404) {
    return { missing: true }; // reported
  }
  return response.blob();
}

async function throwAfterStatus(url: string): Promise<unknown> {
  const response = await fetchWithTimeout(fetch, url, {}, 1_000);
  if (response.status === 500) {
    throw new Error('server error'); // reported
  }
  return response.formData();
}

async function aliasStatusEarlyExit(url: string): Promise<unknown> {
  const response = await fetchWithTimeout(fetch, url, {}, 1_000);
  const status = response.status;
  if (status === 503) {
    return { unavailable: true }; // reported
  }
  return response.bytes();
}

async function conditionalOwnership(url: string, ok: boolean): Promise<Response | null> {
  const response = await fetchWithTimeout(fetch, url, {}, 1_000);
  return ok ? response : null; // reported
}

async function logicalOwnership(url: string, cached: Response | null): Promise<Response> {
  const response = await fetchWithTimeout(fetch, url, {}, 1_000);
  return cached || response; // reported
}

async function unrelatedDestructuring(url: string, other: { status?: number }): Promise<unknown> {
  const response = await fetchWithTimeout(fetch, url, {}, 1_000);
  const { status } = other;
  if (status === 204) {
    return null; // reported
  }
  return response.json();
}

async function tryConditionalHandle(url: string, shouldHandle: boolean): Promise<unknown> {
  const response = await fetchWithTimeout(fetch, url, {}, 1_000);
  try {
    if (shouldHandle) await response.body?.cancel();
    await fetch(url);
  } catch {
    return null; // reported
  }
  return response.json();
}

async function tryHandleAfterThrow(url: string): Promise<unknown> {
  const response = await fetchWithTimeout(fetch, url, {}, 1_000);
  try {
    await Promise.reject(new Error('upstream failed'));
    await response.body?.cancel();
  } catch {
    return null; // reported
  }
  return response.json();
}
