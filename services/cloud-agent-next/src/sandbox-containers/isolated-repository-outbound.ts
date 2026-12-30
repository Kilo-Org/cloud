import { CLOUD_AGENT_SESSION_SYNC_ORIGIN } from '@kilocode/worker-utils/cloud-agent-session-sync';
import { runtimeProxyGatewayInferencePath } from '../kilo/runtime-credential-proxy-routes.js';
import { withRuntimeProxyOrigin } from '../runtime-credential-proxy-origin.js';
import { isUtsRuntimeHandle } from '../runtime-credential-proxy.js';
import { isolatedRepositoryWorkerOrigin } from '../sandbox-control/egress-policy.js';
import { runtimeArtifactHttpPathPattern } from '../sandbox-control/runtime-release.js';
import { handleManagedScmOutbound } from '../sandbox-outbound.js';
import { CLOUD_WAKEUP_HEADER, CLOUD_WAKEUP_STATE_HEADER } from '../shared/cloud-wakeup.js';
import {
  FRESH_ALLOCATION_HEADER,
  KILO_CLI_VERSION_HEADER,
  REVIEW_BASE_BRANCH_HEADER,
  REVIEW_EXPECTED_HEAD_HEADER,
  REVIEW_PUBLICATION_HEADER,
  RUNTIME_HARNESS_HEADER,
  RUNTIME_INSTRUCTIONS_HEADER,
  RUNTIME_WEB_SEARCH_HEADER,
  WORKSPACE_CONFIGURATION_HEADER,
  WORKTREE_RUNTIME_HEADER,
  WRAPPER_VERSION_HEADER,
} from '../shared/control-plane-runtime-contract.js';
import { isWebSocketUpgrade } from './containers-outbound-diagnostics.js';
import type { ContainersOutboundEnv } from './containers-outbound.js';
import { isolatedInferenceBody } from './isolated-repository-inference.js';
import {
  ISOLATED_REPOSITORY_INFERENCE_PREFIX,
  isolatedRepositoryInferenceOperation,
} from '../kilo/isolated-repository-gateway.js';
import {
  parseTraceContext,
  traceHeaders,
} from '../../../../packages/ai-gateway-secure-proxy-contracts/src/trace';

const runtimeArtifactPath = runtimeArtifactHttpPathPattern();
const modelCatalogPath =
  /^\/api\/(?:openrouter|gateway)\/(?:models|(?:api\/)?organizations\/[a-zA-Z0-9._-]+\/models)$/;
const runtimeBackendRead =
  /^\/api\/(?:user|profile(?:\/balance)?|defaults|users\/notifications|organizations\/[a-zA-Z0-9._-]+\/(?:models|defaults|modes|browser-policy))$/;
const sessionIngestWrite = /^\/api\/session(?:\/[a-zA-Z0-9_-]+\/(?:ingest|title))?$/;
const sessionSyncPut = /^\/v1\/sessions\/[a-zA-Z0-9_-]+(?:\/status|\/blobs\/[a-f0-9]{64})?$/;
const sessionSyncPost = /^\/v1\/sessions\/[a-zA-Z0-9_-]+\/batches$/;

/** Time to response headers for isolated-repository inference. */
export const ISOLATED_INFERENCE_TIMEOUT_MS = 120_000;
/** Time to response headers for Session Sync service-binding calls. */
export const ISOLATED_SESSION_SYNC_TIMEOUT_MS = 30_000;
/** Time to response headers for other isolated-repository outbound calls. */
export const ISOLATED_OUTBOUND_TIMEOUT_MS = 30_000;
/** Maximum rejected response body buffered before aborting an active upload. */
export const ISOLATED_REJECTED_RESPONSE_MAX_BYTES = 1024 * 1024;
/** Time limit for buffering a rejected response body before aborting an active upload. */
export const ISOLATED_REJECTED_RESPONSE_TIMEOUT_MS = 5_000;
const ISOLATED_OUTBOUND_TIMEOUT_TEXT = 'Egress upstream timeout';

function outboundTimeout(): Response {
  return new Response(ISOLATED_OUTBOUND_TIMEOUT_TEXT, {
    status: 504,
    headers: { 'Content-Type': 'text/plain; charset=utf-8' },
  });
}

function callerAbortReason(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException('The operation was aborted', 'AbortError');
}

function cancelUnreadBody(body: ReadableStream<Uint8Array> | null, bodyUsed: boolean): void {
  if (!body || bodyUsed || body.locked) return;
  void body.cancel().catch(() => {});
}

function cancelUnreadRequestBody(request: Request): void {
  cancelUnreadBody(request.body, request.bodyUsed);
}

async function bufferRejectedResponse(response: Response): Promise<Response> {
  const body: ReadableStream<Uint8Array> | null = response.body;
  if (!body) return response;
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<'timeout'>(resolve => {
    timer = setTimeout(() => resolve('timeout'), ISOLATED_REJECTED_RESPONSE_TIMEOUT_MS);
  });
  try {
    while (true) {
      const raced = await Promise.race([reader.read(), timeout]);
      if (raced === 'timeout') throw new Error('Rejected response body timed out');
      if (raced.done) break;
      const value = raced.value;
      bytes += value.byteLength;
      if (bytes > ISOLATED_REJECTED_RESPONSE_MAX_BYTES) {
        throw new Error('Rejected response body exceeded size limit');
      }
      chunks.push(value);
    }
    const buffered = new Uint8Array(bytes);
    let offset = 0;
    for (const chunk of chunks) {
      buffered.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return new Response(buffered, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    });
  } catch {
    void reader.cancel().catch(() => {});
    const headers = new Headers(response.headers);
    headers.delete('Content-Length');
    headers.delete('Content-Encoding');
    return new Response(null, {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
  } finally {
    clearTimeout(timer);
  }
}

async function cleanRejectedResponse(
  response: Response,
  forwardedRequest: Request,
  uploadController: AbortController
): Promise<Response> {
  const body = forwardedRequest.body;
  if (body?.locked) {
    try {
      if (response.status >= 400 && response.body) {
        return await bufferRejectedResponse(response);
      }
      return response;
    } finally {
      uploadController.abort();
    }
  }
  cancelUnreadBody(body, forwardedRequest.bodyUsed);
  return response;
}

async function forwardWithTimeout(
  request: Request,
  timeoutMs: number,
  dispatch: (request: Request) => Promise<Response>
): Promise<Response> {
  const callerSignal = request.signal;
  callerSignal.throwIfAborted();

  const timeoutController = new AbortController();
  const uploadController = new AbortController();
  const timeoutError = new DOMException('Isolated outbound timed out', 'TimeoutError');
  const combinedSignal = AbortSignal.any([
    callerSignal,
    timeoutController.signal,
    uploadController.signal,
  ]);
  const forwardedRequest = new Request(request, { signal: combinedSignal });
  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      timedOut = true;
      timeoutController.abort(timeoutError);
      reject(timeoutError);
    }, timeoutMs);
  });

  let onCallerAbort: (() => void) | undefined;
  const aborted = new Promise<never>((_, reject) => {
    onCallerAbort = () => reject(callerAbortReason(callerSignal));
    callerSignal.addEventListener('abort', onCallerAbort, { once: true });
  });

  let operation: Promise<Response>;
  try {
    operation = dispatch(forwardedRequest);
  } catch (error) {
    clearTimeout(timer);
    if (onCallerAbort) callerSignal.removeEventListener('abort', onCallerAbort);
    cancelUnreadBody(forwardedRequest.body, forwardedRequest.bodyUsed);
    throw error;
  }
  // A blackholed backend can still settle after we stop waiting for headers.
  void operation.catch(() => {});

  try {
    const response = await Promise.race([operation, timeout, aborted]);
    clearTimeout(timer);
    if (onCallerAbort) callerSignal.removeEventListener('abort', onCallerAbort);
    if (response.status >= 300)
      return await cleanRejectedResponse(response, forwardedRequest, uploadController);
    return response;
  } catch (error) {
    clearTimeout(timer);
    if (onCallerAbort) callerSignal.removeEventListener('abort', onCallerAbort);
    void operation.then(
      response => releaseLateResponse(response),
      () => {}
    );
    if (callerSignal.aborted) {
      cancelUnreadBody(forwardedRequest.body, forwardedRequest.bodyUsed);
      throw error === timeoutError ? callerAbortReason(callerSignal) : error;
    }
    if (timedOut || error === timeoutError) {
      cancelUnreadBody(forwardedRequest.body, forwardedRequest.bodyUsed);
      return outboundTimeout();
    }
    cancelUnreadBody(forwardedRequest.body, forwardedRequest.bodyUsed);
    throw error;
  }
}

function releaseLateResponse(response: Response): void {
  const socket = response.webSocket;
  if (socket) {
    try {
      socket.accept();
    } catch {
      // The peer may already have closed it.
    }
    try {
      socket.close(1000, 'Isolated outbound timed out');
    } catch {
      // Already closed by the peer.
    }
  }
  void response.body?.cancel().catch(() => {});
}

function requiredHeaders(source: Headers, names: readonly string[]): Headers {
  const headers = new Headers();
  for (const name of names) {
    const value = source.get(name);
    if (value !== null) headers.set(name, value);
  }
  return headers;
}

function destinationDenied(): Response {
  return new Response('Egress destination disallowed', { status: 403 });
}

export async function isolatedRepositoryOutbound(input: {
  request: Request;
  env: ContainersOutboundEnv;
  ctx: Pick<ExecutionContext, 'waitUntil'>;
  containerId: string;
  sandboxId: string;
  repository: string;
}): Promise<Response> {
  const { request, env, ctx, containerId, sandboxId, repository } = input;
  request.signal.throwIfAborted();
  const url = URL.parse(request.url);
  const host = request.headers.get('Host');
  const { method } = request;
  if (
    !url ||
    url.protocol !== 'https:' ||
    url.port ||
    url.href !== `${url.origin}${url.pathname}${url.search}` ||
    (host !== null && host !== url.host)
  ) {
    cancelUnreadRequestBody(request);
    return destinationDenied();
  }

  const path = url.pathname;
  const authorization = request.headers.get('Authorization');
  const upgrade = request.headers.has('Upgrade');
  const traceContext = parseTraceContext(request.headers);
  let response: Response;
  if (url.origin === 'https://github.com') {
    const segments = /^\/([A-Za-z0-9-]+\/[A-Za-z0-9_.-]+)\.git\/(info\/refs|git-upload-pack)$/.exec(
      path
    );
    if (
      segments?.[1].toLowerCase() !== repository.toLowerCase() ||
      upgrade ||
      request.headers.has('PRIVATE-TOKEN') ||
      !(
        (segments[2] === 'info/refs' &&
          method === 'GET' &&
          url.search === '?service=git-upload-pack') ||
        (segments[2] === 'git-upload-pack' &&
          method === 'POST' &&
          url.search === '' &&
          request.headers.get('Content-Type') === 'application/x-git-upload-pack-request')
      )
    ) {
      cancelUnreadRequestBody(request);
      return destinationDenied();
    }
    // Smart HTTP asks the credential helper only after a challenge; never probe GitHub anonymously.
    if (authorization === null) {
      cancelUnreadRequestBody(request);
      return new Response('Managed GitHub credentials required', {
        status: 401,
        headers: { 'WWW-Authenticate': 'Basic realm="GitHub"', 'Cache-Control': 'no-store' },
      });
    }
    const headers = requiredHeaders(request.headers, [
      'Authorization',
      'Content-Type',
      'Accept',
      'Git-Protocol',
      'User-Agent',
    ]);
    for (const [name, value] of Object.entries(traceHeaders(traceContext))) {
      headers.set(name, value);
    }
    const uploadController = new AbortController();
    const managedRequest = new Request(request, {
      headers,
      redirect: 'manual',
      signal: AbortSignal.any([request.signal, uploadController.signal]),
    });
    try {
      response = await handleManagedScmOutbound(managedRequest, env, {
        containerId,
        credentialTarget: 'sandbox',
        executionCtx: ctx,
        requireReadOnlyGitHub: true,
      });
    } catch (error) {
      uploadController.abort();
      cancelUnreadRequestBody(managedRequest);
      throw error;
    }
    if (response.status >= 300) {
      response = await cleanRejectedResponse(response, managedRequest, uploadController);
    }
  } else {
    const workerOrigin = isolatedRepositoryWorkerOrigin(env.WORKER_URL);
    const controlPath = `/sandbox-control/${encodeURIComponent(sandboxId)}`;
    const control =
      url.origin === workerOrigin &&
      path === controlPath &&
      method === 'GET' &&
      isWebSocketUpgrade(request);
    if (url.search !== '' || authorization === null || (upgrade && !control)) {
      cancelUnreadRequestBody(request);
      return destinationDenied();
    }

    const sessionSync =
      url.origin === CLOUD_AGENT_SESSION_SYNC_ORIGIN &&
      ((method === 'PUT' && sessionSyncPut.test(path)) ||
        (method === 'POST' && sessionSyncPost.test(path)));
    const startup =
      url.origin === workerOrigin &&
      ((method === 'GET' && runtimeArtifactPath.test(path)) ||
        (method === 'POST' && path === `${controlPath}/startup-failure`));
    const inferencePath =
      url.origin === workerOrigin && runtimeProxyGatewayInferencePath('provider', method, path);
    const inference = inferencePath ? isolatedRepositoryInferenceOperation(inferencePath) : null;
    const runtime =
      url.origin === workerOrigin &&
      (inference ||
        (method === 'GET' && (modelCatalogPath.test(path) || runtimeBackendRead.test(path))) ||
        (method === 'POST' && sessionIngestWrite.test(path)));
    if (!control && !startup && !runtime && !sessionSync) {
      cancelUnreadRequestBody(request);
      return destinationDenied();
    }
    const handle = /^Bearer ([A-Za-z0-9._-]+)$/.exec(authorization)?.[1];
    if ((runtime || sessionSync) && (!handle || !isUtsRuntimeHandle(handle))) {
      cancelUnreadRequestBody(request);
      return destinationDenied();
    }
    const sessionSyncBinding = env.SESSION_SYNC;
    if (sessionSync && !sessionSyncBinding) {
      cancelUnreadRequestBody(request);
      return new Response('Session Sync unavailable', { status: 503 });
    }

    const headers = requiredHeaders(request.headers, [
      'Authorization',
      'Content-Type',
      'Accept',
      ...(control
        ? [
            'Upgrade',
            'Connection',
            'Sec-WebSocket-Key',
            'Sec-WebSocket-Version',
            'Sec-WebSocket-Protocol',
            'Sec-WebSocket-Extensions',
            WORKTREE_RUNTIME_HEADER,
            WORKSPACE_CONFIGURATION_HEADER,
            FRESH_ALLOCATION_HEADER,
            RUNTIME_INSTRUCTIONS_HEADER,
            RUNTIME_WEB_SEARCH_HEADER,
            REVIEW_PUBLICATION_HEADER,
            REVIEW_EXPECTED_HEAD_HEADER,
            REVIEW_BASE_BRANCH_HEADER,
            CLOUD_WAKEUP_HEADER,
            CLOUD_WAKEUP_STATE_HEADER,
            RUNTIME_HARNESS_HEADER,
            KILO_CLI_VERSION_HEADER,
            WRAPPER_VERSION_HEADER,
          ]
        : []),
      ...(inference
        ? [
            'x-kilocode-taskid',
            'x-kilo-session',
            'x-session-id',
            'x-session-affinity',
            'x-claude-code-session-id',
          ]
        : []),
      ...(sessionSync ? ['Content-Length'] : []),
    ]);
    for (const [name, value] of Object.entries(traceHeaders(traceContext))) {
      headers.set(name, value);
    }
    let forwarded: Request;
    if (inference) {
      const body = await isolatedInferenceBody(request);
      if (body === null) {
        cancelUnreadRequestBody(request);
        return destinationDenied();
      }
      const target = new URL(`${ISOLATED_REPOSITORY_INFERENCE_PREFIX}/${inference}`, url.origin);
      forwarded = new Request(target, {
        method,
        headers,
        body,
        redirect: 'manual',
        signal: request.signal,
      });
    } else {
      forwarded = new Request(request, { headers, redirect: 'manual' });
    }
    if (runtime || sessionSync)
      forwarded = await withRuntimeProxyOrigin(forwarded, env, containerId, ctx);
    let dispatch: (candidate: Request) => Promise<Response>;
    if (sessionSync && sessionSyncBinding) {
      dispatch = candidate => sessionSyncBinding.fetch(candidate);
    } else {
      dispatch = candidate => fetch(candidate);
    }
    const timeoutMs = inference
      ? ISOLATED_INFERENCE_TIMEOUT_MS
      : sessionSync
        ? ISOLATED_SESSION_SYNC_TIMEOUT_MS
        : ISOLATED_OUTBOUND_TIMEOUT_MS;
    response = await forwardWithTimeout(forwarded, timeoutMs, dispatch);
  }
  if (response.status >= 300 && response.status < 400) {
    void response.body?.cancel().catch(() => {});
    return new Response('Egress redirect disallowed', { status: 403 });
  }
  return response;
}
