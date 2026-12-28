// Dependency-free HTTP server that runs one decider-benchmark case through the
// stable `kilo` CLI per request. Intentionally dumb: it spawns the CLI, caps
// output, and returns raw stdout lines. All event parsing happens in the
// worker (src/kilo-events.ts), not here.
//
// The legacy debug CLI uses KILO_AUTH_CONTENT. Proxied runs give the CLI a placeholder;
// their credentials stay in the proxy. Captured child streams keep only whole lines.

import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { timingSafeEqual } from 'node:crypto';
import { chmod, chown, lstat, mkdir, mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { addAbortSignal, Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

const DEFAULT_PORT = 3000;
const PORT = parsePort();
const DEFAULT_TIMEOUT_MS = 180_000;
const STDOUT_CAP_BYTES = 2 * 1024 * 1024; // 2MB
const STDERR_CAP_BYTES = 4 * 1024; // 4KB tail
// The untrusted CLI runs as the image-configured unprivileged user, never as root (PID 1).
// The Dockerfile defines the uid/gid once and exports them as environment variables; the
// values are parsed once, removed from process.env, and missing/invalid configuration fails
// closed instead of falling back to a duplicated literal.
const { uid: BENCH_UID, gid: BENCH_GID } = parseBenchIdentity();

function parsePort() {
  const raw = process.env.PORT;
  delete process.env.PORT;
  if (raw === undefined || raw === '') return DEFAULT_PORT;
  if (typeof raw !== 'string' || !/^[1-9][0-9]*$/.test(raw)) {
    throw new Error('PORT must be an integer between 1 and 65535');
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 1 || value > 65535) {
    throw new Error('PORT must be an integer between 1 and 65535');
  }
  return value;
}

function parseBenchIdentity() {
  const uidRaw = process.env.KILO_BENCHMARK_CHILD_UID;
  const gidRaw = process.env.KILO_BENCHMARK_CHILD_GID;
  delete process.env.KILO_BENCHMARK_CHILD_UID;
  delete process.env.KILO_BENCHMARK_CHILD_GID;
  const parse = (raw, name) => {
    if (typeof raw !== 'string' || !/^[1-9][0-9]*$/.test(raw)) {
      throw new Error(`${name} must be a positive 32-bit integer`);
    }
    const value = Number(raw);
    if (!Number.isSafeInteger(value) || value > 0xffffffff) {
      throw new Error(`${name} must be a positive 32-bit integer`);
    }
    return value;
  };
  return {
    uid: parse(uidRaw, 'KILO_BENCHMARK_CHILD_UID'),
    gid: parse(gidRaw, 'KILO_BENCHMARK_CHILD_GID'),
  };
}
// Shared writable directories where an untrusted child could leave state between cases.
const SHARED_TEMP_DIRS = ['/tmp', '/var/tmp', '/dev/shm', '/run/lock', '/dev/mqueue'];
// The Worker derives this protocol snapshot from @kilocode/auto-routing-contracts and injects
// it. A missing snapshot is accepted only for rolling container compatibility and falls back
// to the last canonical values; a malformed injected snapshot fails closed.
const LEGACY_CASE_HEADERS = {
  admission: 'x-kilo-benchmark-admission',
  usageId: 'x-kilo-benchmark-usage-id',
  modelRequestId: 'x-kilo-benchmark-model-request-id',
  case: 'x-kilo-benchmark-case',
  caseResult: 'x-kilo-benchmark-case-result',
  controlToken: 'x-kilo-benchmark-control-token',
  deliveryState: 'x-kilo-benchmark-delivery-state',
  stop: 'x-kilo-benchmark-stop',
};
const LEGACY_STOP_REASONS = [
  'paused',
  'no_payer',
  'cancelled',
  'not_live',
  'case_limit_exceeded',
  'infra_unavailable',
  'server_misconfigured',
  'model_permanently_failed',
];
const LEGACY_RESULT_DELIVERY_RETRY_DELAYS_MS = [
  1_000, 2_000, 4_000, 8_000, 15_000, 30_000, 45_000, 60_000, 60_000,
];
const LEGACY_RESULT_DELIVERY_ATTEMPT_TIMEOUT_MS = 10_000;
// Transport, credential and identity headers the proxy controls. A protocol role mapped to
// one of these could collide with the capability or break the hop, so the snapshot is refused.
const RESERVED_PROTOCOL_HEADERS = new Set([
  'authorization',
  'proxy-authorization',
  'cookie',
  'x-api-key',
  'x-internal-api-key',
  'host',
  'connection',
  'keep-alive',
  'proxy-connection',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'content-length',
  'content-type',
  'accept',
  'accept-encoding',
  'expect',
  'forwarded',
]);
const PROTOCOL_RESULT = parseCaseProtocol();
const PROTOCOL = PROTOCOL_RESULT.config;
const PROXY_HEADERS = PROTOCOL?.headers ?? LEGACY_CASE_HEADERS;
const STOP_REASONS = new Set(PROTOCOL?.stopReasons ?? LEGACY_STOP_REASONS);
const CASE_CAPABILITY_WINDOW_MS = PROTOCOL_RESULT.invalid ? null : parseCaseCapabilityWindowMs();
const CONTROL_TOKEN_HEADER = PROXY_HEADERS.controlToken;
const CONTROL_TOKEN_ENV = 'KILO_BENCHMARK_CONTROL_TOKEN';

function parsePositiveInteger(value) {
  return Number.isSafeInteger(value) && value > 0 ? value : null;
}

function isHeaderName(value) {
  return typeof value === 'string' && /^[a-z0-9!#$%&'*+.^_`|~-]+$/.test(value);
}

function isSafeInferencePath(value) {
  if (typeof value !== 'string' || value.length < 2) return false;
  if (!value.startsWith('/') || value.startsWith('//') || value.endsWith('/')) return false;
  if (value.includes('\\') || value.includes('?') || value.includes('#') || value.includes('..')) {
    return false;
  }
  for (const character of value) {
    const code = character.charCodeAt(0);
    if (code < 0x20 || code === 0x7f || /\s/.test(character)) return false;
  }
  // Refuse percent-encoded dot segments or any spelling URL parsing would rewrite.
  try {
    const resolved = new URL(value, 'https://example.test');
    return resolved.origin === 'https://example.test' && resolved.pathname === value;
  } catch {
    return false;
  }
}

function parseCaseProtocol() {
  const raw = process.env.KILO_BENCHMARK_CASE_PROTOCOL;
  delete process.env.KILO_BENCHMARK_CASE_PROTOCOL;
  if (raw === undefined) {
    return {
      invalid: false,
      config: {
        version: 1,
        caseCapabilityTtlMs: parseLegacyCaseTtlMs() ?? 0,
        inferencePath: '/case-inference',
        bodyMaxBytes: 8 * 1024 * 1024,
        probeBodyMaxBytes: 8 * 1024 * 1024,
        probeResponseMaxBytes: 8 * 1024 * 1024,
        resultDelivery: {
          retryDelaysMs: [...LEGACY_RESULT_DELIVERY_RETRY_DELAYS_MS],
          attemptTimeoutMs: LEGACY_RESULT_DELIVERY_ATTEMPT_TIMEOUT_MS,
        },
        headers: LEGACY_CASE_HEADERS,
        stopReasons: LEGACY_STOP_REASONS,
      },
    };
  }
  if (typeof raw !== 'string' || raw.length === 0) return { invalid: true, config: null };
  let value;
  try {
    value = JSON.parse(raw);
  } catch {
    return { invalid: true, config: null };
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return { invalid: true, config: null };
  }
  if (value.version !== 1) return { invalid: true, config: null };
  if (parsePositiveInteger(value.caseCapabilityTtlMs) === null) {
    return { invalid: true, config: null };
  }
  const {
    caseCapabilityTtlMs,
    inferencePath,
    bodyMaxBytes,
    probeBodyMaxBytes,
    probeResponseMaxBytes,
  } = value;
  if (!isSafeInferencePath(inferencePath)) {
    return { invalid: true, config: null };
  }
  if (
    parsePositiveInteger(bodyMaxBytes) === null ||
    parsePositiveInteger(probeBodyMaxBytes) === null ||
    parsePositiveInteger(probeResponseMaxBytes) === null
  ) {
    return { invalid: true, config: null };
  }
  const { headers, stopReasons } = value;
  if (typeof headers !== 'object' || headers === null || Array.isArray(headers)) {
    return { invalid: true, config: null };
  }
  const headerNames = [
    'admission',
    'usageId',
    'modelRequestId',
    'case',
    'caseResult',
    'controlToken',
    'deliveryState',
    'stop',
  ];
  const normalizedHeaders = {};
  const seenHeaders = new Set();
  for (const name of headerNames) {
    const header = headers[name];
    if (
      !isHeaderName(header) ||
      RESERVED_PROTOCOL_HEADERS.has(header) ||
      header.startsWith('x-forwarded-') ||
      seenHeaders.has(header)
    ) {
      return { invalid: true, config: null };
    }
    seenHeaders.add(header);
    normalizedHeaders[name] = header;
  }
  if (!Array.isArray(stopReasons) || stopReasons.length === 0) {
    return { invalid: true, config: null };
  }
  if (stopReasons.some(reason => typeof reason !== 'string' || reason.length === 0)) {
    return { invalid: true, config: null };
  }
  if (new Set(stopReasons).size !== stopReasons.length) {
    return { invalid: true, config: null };
  }
  let resultDelivery = {
    retryDelaysMs: [...LEGACY_RESULT_DELIVERY_RETRY_DELAYS_MS],
    attemptTimeoutMs: LEGACY_RESULT_DELIVERY_ATTEMPT_TIMEOUT_MS,
  };
  if (value.resultDelivery !== undefined) {
    const candidate = value.resultDelivery;
    if (typeof candidate !== 'object' || candidate === null || Array.isArray(candidate)) {
      return { invalid: true, config: null };
    }
    const { retryDelaysMs, attemptTimeoutMs } = candidate;
    if (
      !Array.isArray(retryDelaysMs) ||
      retryDelaysMs.some(delay => !Number.isSafeInteger(delay) || delay < 0) ||
      parsePositiveInteger(attemptTimeoutMs) === null
    ) {
      return { invalid: true, config: null };
    }
    resultDelivery = {
      retryDelaysMs: [...retryDelaysMs],
      attemptTimeoutMs,
    };
  }
  return {
    invalid: false,
    config: {
      version: 1,
      caseCapabilityTtlMs,
      inferencePath,
      bodyMaxBytes,
      probeBodyMaxBytes,
      probeResponseMaxBytes,
      resultDelivery,
      headers: normalizedHeaders,
      stopReasons: [...stopReasons],
    },
  };
}

function parseLegacyCaseTtlMs() {
  const raw = process.env.KILO_BENCHMARK_CASE_TTL_MS;
  if (typeof raw !== 'string' || !/^[1-9][0-9]*$/.test(raw)) return null;
  const value = Number(raw);
  return Number.isSafeInteger(value) ? value : null;
}

function parseCaseCapabilityWindowMs() {
  if (PROTOCOL === null) return null;
  return parsePositiveInteger(PROTOCOL.caseCapabilityTtlMs);
}
// A per-boot token authenticates the worker's control-plane requests. It is read once and
// removed from process.env so neither the inherited environment nor a spawned child can
// observe it; every non-health route fails closed until it matches in constant time.
const CONTROL_TOKEN = (() => {
  const value = process.env[CONTROL_TOKEN_ENV];
  delete process.env[CONTROL_TOKEN_ENV];
  return typeof value === 'string' && value.length > 0 ? value : null;
})();

function headerValue(headers, name) {
  if (!headers) return undefined;
  if (typeof headers.get === 'function') return headers.get(name);
  const direct = headers[name];
  if (direct !== undefined) return direct;
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === name) return headers[key];
  }
  return undefined;
}

function authenticateControlRequest(req) {
  if (CONTROL_TOKEN === null) return { status: 503, error: 'control plane unconfigured' };
  const supplied = headerValue(req.headers, CONTROL_TOKEN_HEADER);
  if (typeof supplied !== 'string') return { status: 401, error: 'unauthorized' };
  const actual = Buffer.from(supplied);
  const expected = Buffer.from(CONTROL_TOKEN);
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
    return { status: 401, error: 'unauthorized' };
  }
  return null;
}
// The child gets a minimal allowlisted environment instead of inheriting PID 1's secrets.
const CHILD_ENV_ALLOWLIST = [
  'PATH',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'TZ',
  'TERM',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
  'NODE_EXTRA_CA_CERTS',
  'KILO_DISABLE_AUTOUPDATE',
  'PWD',
];

// The only paths the CLI sends for inference, mapped to the worker's case-inference api.
// The CLI's paths are fixed literals, so the proxy can hold an exact table instead of
// pattern-matching; anything not listed is refused locally.
const INFERENCE_GATEWAY_API = new Map([
  ['/api/gateway/v1/chat/completions', 'chat/completions'],
  ['/api/gateway/v1/responses', 'responses'],
  ['/api/gateway/v1/messages', 'messages'],
]);
// Exact catalog read routes established from the pinned CLI capture and the worker's
// catalog client: `GET /api/openrouter/models` (platform-models.ts) and the CLI's
// `/api/gateway/v1/models`. Nothing else is a setup call this runner needs.
const CATALOG_READ_PATHS = new Set(['/api/openrouter/models', '/api/gateway/v1/models']);
const CATALOG_READ_QUERY = new Set(['output_modalities']);
// One path segment in the organization catalog route: no slash, encoding or traversal.
const SAFE_ORGANIZATION_ID = /^[A-Za-z0-9._-]+$/;
const ORGANIZATION_CATALOG_ROUTE = /^\/api\/gateway\/v1\/organizations\/[^/]+\/models$/;
// Refusal logs never echo the request target: an absolute-form target can carry userinfo or
// credential-bearing path segments. Only a standard method and this fixed reason vocabulary
// leave the proxy.
const LOGGED_METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS']);

function refusalReason({ hasFragment, method, rawPathname, allowedCatalogQuery }) {
  if (hasFragment) return 'fragment';
  const catalogPath =
    CATALOG_READ_PATHS.has(rawPathname) || ORGANIZATION_CATALOG_ROUTE.test(rawPathname);
  if (catalogPath && !allowedCatalogQuery) return 'query';
  if (catalogPath && method !== 'GET') return 'method';
  if (ORGANIZATION_CATALOG_ROUTE.test(rawPathname)) return 'org_catalog_unconfigured';
  if (INFERENCE_GATEWAY_API.has(rawPathname) && method !== 'POST') return 'method';
  if (method !== 'GET' && method !== 'POST') return 'method';
  return 'route_not_allowed';
}

// The Worker-origin-only stop marker is trusted only on a refusal (never on an admitted
// upstream reply), never taken from provider text, and never forwarded to the CLI.
const MODEL_REQUEST_ID_HEADER = PROXY_HEADERS.modelRequestId;
const CASE_STOP_HEADER = PROXY_HEADERS.stop;
// The case-result capability header carries the claim signed by the Worker; it is sent on the
// callback, never logged, and verified by the Worker before it reads the callback body.
const CASE_RESULT_CLAIM_HEADER = PROXY_HEADERS.caseResult;
const PERMANENT_RESULT_REJECTION_STATUSES = new Set([400, 401, 403, 404, 413]);
// Distinguishes a synchronous `/run` response whose callback delivery already settled (or
// has no callback delivery pending) from one answered early while `deliverResult` retries in
// the background. The worker only arms its prompt idle shutdown on the former.
const RUN_DELIVERY_STATE_HEADER = PROXY_HEADERS.deliveryState;
const ADMISSION_HEADER = PROXY_HEADERS.admission;
const PROXY_DROPPED_HEADERS = new Set([
  // Proxy-owned protocol headers, including any contract rename outside the x-kilo- prefix.
  ...Object.values(PROXY_HEADERS),
  'authorization',
  'x-api-key',
  'cookie',
  'proxy-authorization',
  'forwarded',
  'x-internal-api-key',
  'host',
  'connection',
  'keep-alive',
  'proxy-connection',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'content-length',
  'accept-encoding',
  'expect',
]);
// Untrusted CLI headers in these families can carry tenant routing, forwarding or internal
// credentials; no legitimate CLI protocol header uses them.
const PROXY_DROPPED_HEADER_PREFIXES = ['x-kilocode-', 'x-kilo-', 'x-forwarded-'];
const PROXY_BODY_CAP_BYTES = PROTOCOL?.bodyMaxBytes ?? 8 * 1024 * 1024;
const DEBUG_ROUTER_LIST_PATH = '/api/auto-routing/custom-routers';
// The Worker injects DEFAULT_BENCHMARK_ORG_ID from @kilocode/auto-routing-contracts. Read it
// once and remove it from process.env before any CLI child can inherit it; unrelated runs keep
// starting without it, while split debug requests fail closed.
function parseDebugBenchmarkOrg() {
  const raw = process.env.KILO_BENCHMARK_DEFAULT_ORG_ID;
  delete process.env.KILO_BENCHMARK_DEFAULT_ORG_ID;
  if (typeof raw !== 'string' || !SAFE_ORGANIZATION_ID.test(raw) || raw === '.' || raw === '..') {
    return null;
  }
  return raw;
}
const DEBUG_BENCHMARK_ORG = parseDebugBenchmarkOrg();
const DEBUG_ORG_CATALOG_PATH =
  DEBUG_BENCHMARK_ORG === null
    ? null
    : `/api/gateway/v1/organizations/${DEBUG_BENCHMARK_ORG}/models`;
const PROXY_HEADER_NAME = /^[a-z0-9!#$%&'*+.^_`|~-]+$/;
const PROXY_FORWARDED_RESPONSE_HEADERS = new Set([
  'content-type',
  'cache-control',
  'x-request-id',
  'request-id',
  'retry-after',
]);

// The case currently owning the CLI lane. The container runs one case at a time, so the
// proxy always forwards for that case and its capability.
let caseProxy = null; // normalized CaseInferenceProxy
let proxyPort = null;
let proxyStart = null;
// Once post-case cleanup cannot be verified, this container slot must never run another case.
let slotRetired = null; // null or cleanup failure detail

function sendJson(res, status, body, headers) {
  const payload = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json', ...(headers ?? {}) });
  res.end(payload);
}

async function readBody(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  return Buffer.concat(chunks).toString('utf8');
}

// The container is the CLI's whole API origin (`KILO_API_URL`), so the CLI keeps its fixed
// gateway paths and never holds a payer credential. This proxy holds an exact route table:
// inference goes to the worker's case-inference api with the case capability, the pinned
// catalog reads go to the platform catalog transport, and everything else is refused
// locally without touching either credential.
function proxyHeaders(req, extra) {
  const headers = {};
  for (const [name, value] of Object.entries(req.headers)) {
    const lowered = name.toLowerCase();
    if (
      PROXY_DROPPED_HEADERS.has(lowered) ||
      PROXY_DROPPED_HEADER_PREFIXES.some(prefix => lowered.startsWith(prefix)) ||
      !PROXY_HEADER_NAME.test(lowered)
    ) {
      continue;
    }
    if (typeof value !== 'string') continue;
    headers[lowered] = value;
  }
  // `extra` is built by this proxy; it is the only source of the capability, the case
  // invocation, the model-request id and (for the catalog leg) the bot credential.
  return { ...headers, ...extra };
}

function forwardResponseHeaders(upstream) {
  const headers = {};
  for (const [name, value] of upstream.headers) {
    const lowered = name.toLowerCase();
    if (PROXY_FORWARDED_RESPONSE_HEADERS.has(lowered)) headers[lowered] = value;
  }
  if (headers['content-type'] === undefined) headers['content-type'] = 'application/json';
  return headers;
}

function proxyTargetPath(requestUrl, api) {
  return `${PROTOCOL?.inferencePath ?? '/case-inference'}/${api}`;
}

function revokeCaseProxy(proxy, reason) {
  // The Worker may already have admitted and billed this call; a CLI-triggered retry must
  // not open a second paid attempt for the same case. Only this generation is revoked, so a
  // later case on the same slot installs its own envelope.
  proxy.revoked = true;
  console.warn(JSON.stringify({ event: 'benchmark_case_proxy_revoked', reason }));
}

// A Worker refusal may name why it stopped the case. An admitted upstream reply never may,
// even if a provider echoes the header, so only a refusal's marker is trusted.
function trustedStop(response) {
  const admission = response.headers.get(ADMISSION_HEADER);
  if (admission !== null && admission !== 'refused') return null;
  const reason = response.headers.get(CASE_STOP_HEADER);
  return STOP_REASONS.has(reason) ? { reason, status: response.status } : null;
}

function recordTrustedStop(proxy, response) {
  const stop = trustedStop(response);
  if (stop === null) return;
  proxy.stop = stop;
  console.warn(
    JSON.stringify({ event: 'benchmark_case_stopped', reason: stop.reason, url: proxy.url })
  );
}

async function proxyRequest(req, res, proxy) {
  // Match the raw origin-form path before URL parsing can normalize it, so a spelling the
  // CLI did not send cannot borrow a catalog credential. A fragment is not part of an
  // origin-form target, so any request carrying one is refused as a whole.
  const requestTarget = req.url ?? '';
  const fragmentStart = requestTarget.indexOf('#');
  const hasFragment = fragmentStart !== -1;
  const requestPath = hasFragment ? requestTarget.slice(0, fragmentStart) : requestTarget;
  const queryStart = requestPath.indexOf('?');
  const rawPathname = queryStart === -1 ? requestPath : requestPath.slice(0, queryStart);
  const requestUrl = new URL(requestPath, `http://127.0.0.1:${proxyPort}`);
  const api =
    !hasFragment && req.method === 'POST' ? INFERENCE_GATEWAY_API.get(rawPathname) : undefined;
  const allowedCatalogQuery = [...requestUrl.searchParams.keys()].every(name =>
    CATALOG_READ_QUERY.has(name)
  );
  const gatewayCatalogRead =
    !hasFragment &&
    req.method === 'GET' &&
    CATALOG_READ_PATHS.has(rawPathname) &&
    allowedCatalogQuery;
  const organizationId = proxy.catalog?.organizationId;
  const organizationAuthorization = proxy.catalog?.organizationAuthorization;
  const organizationCatalogPath =
    organizationId && organizationAuthorization
      ? `/api/gateway/v1/organizations/${organizationId}/models`
      : null;
  const organizationCatalogRead =
    !hasFragment &&
    req.method === 'GET' &&
    organizationCatalogPath !== null &&
    rawPathname === organizationCatalogPath &&
    allowedCatalogQuery;
  if (api === undefined && !gatewayCatalogRead && !organizationCatalogRead) {
    // Unknown route or method: refuse locally. An alternate spelling of an inference path,
    // a setup call or a redirect target can never borrow a credential here.
    console.warn(
      JSON.stringify({
        event: 'benchmark_case_proxy_route_refused',
        method: LOGGED_METHODS.has(req.method) ? req.method : 'other',
        reason: refusalReason({
          hasFragment,
          method: req.method,
          rawPathname,
          allowedCatalogQuery,
        }),
      })
    );
    sendJson(res, 404, { error: 'benchmark proxy route not allowed' });
    return;
  }
  if (api !== undefined) {
    // A recognized inference route is only reached after catalog loading has succeeded.
    // Record it on the trusted case proxy so the worker never classifies a later failure
    // from untrusted provider text as a catalog load failure.
    proxy.inferenceAttempted = true;
  }
  if (api !== undefined && proxy.revoked === true) {
    sendJson(res, 503, { error: 'benchmark case grant revoked' });
    return;
  }
  // A downstream disconnect must abort the request body read, the upstream fetch and any
  // streamed response instead of leaving a proxy coroutine or upstream stream behind.
  const disconnected = new AbortController();
  const abort = () => {
    if (!res.writableFinished) disconnected.abort();
  };
  if (res.destroyed || res.closed) disconnected.abort();
  res.once('close', abort);
  const signal = disconnected.signal;
  try {
    const chunks = [];
    let received = 0;
    addAbortSignal(signal, req);
    for await (const chunk of req.iterator({ destroyOnReturn: false })) {
      received += chunk.length;
      if (received > PROXY_BODY_CAP_BYTES) {
        sendJson(res, 413, { error: 'request body too large' });
        req.resume();
        return;
      }
      chunks.push(chunk);
    }
    signal.throwIfAborted();
    const body = Buffer.concat(chunks);
    const upstream = api !== undefined ? proxy : proxy.catalog;
    if (!upstream) {
      sendJson(res, 503, { error: 'no benchmark upstream for this route' });
      return;
    }
    const target =
      api !== undefined
        ? new URL(proxyTargetPath(requestUrl, api), proxy.url)
        : new URL(`${rawPathname}${requestUrl.search}`, upstream.url);
    if (api !== undefined && target.origin !== new URL(proxy.url).origin) {
      // Protocol validation refuses such a path; keep the origin check as a fail-closed
      // backstop so the capability can never reach another host.
      revokeCaseProxy(proxy, 'invalid_inference_target');
      sendJson(res, 503, { error: 'benchmark case grant invalid' });
      return;
    }
    // One id per outbound model request, minted here and sent once: a CLI-supplied value is
    // stripped above, and the Worker requires a UUID for its one-time admission. Each route
    // class sends exactly its own credential: the capability for inference, the organization
    // bearer only for the organization catalog route, and the gateway bearer for the rest.
    const extra =
      api !== undefined
        ? {
            authorization: proxy.authorization,
            [proxy.invocationHeader]: proxy.invocation,
            [MODEL_REQUEST_ID_HEADER]: crypto.randomUUID(),
          }
        : organizationCatalogRead
          ? { authorization: upstream.organizationAuthorization }
          : { authorization: upstream.authorization };
    let response;
    try {
      response = await fetch(target, {
        method: req.method,
        headers: proxyHeaders(req, extra),
        body: req.method === 'GET' || req.method === 'HEAD' ? undefined : body,
        // A redirect could carry the bot credential or the capability to another host.
        redirect: 'manual',
        signal,
      });
    } catch {
      if (api !== undefined) revokeCaseProxy(proxy, 'ambiguous_transport');
      if (signal.aborted || res.headersSent || res.destroyed) res.destroy();
      else sendJson(res, 502, { error: 'benchmark upstream unreachable' });
      return;
    }
    if (signal.aborted) {
      // The upstream already answered, so the call may already be billed. Record a trusted
      // stop, revoke the case for inference, cancel the unused body and destroy the dead
      // downstream rather than throwing past this cleanup.
      if (api !== undefined) {
        recordTrustedStop(proxy, response);
        revokeCaseProxy(proxy, 'ambiguous_stream');
      }
      try {
        await response.body?.cancel();
      } catch {
        // The upstream body may already be closed or errored.
      }
      res.destroy();
      return;
    }
    if ((gatewayCatalogRead || organizationCatalogRead) && !response.ok) {
      // A failed catalog read is what a setup call reports as an unloadable catalog; keep the
      // route class and status only, never the request target, headers or body.
      console.warn(
        JSON.stringify({
          event: 'benchmark_case_proxy_catalog_error',
          route: organizationCatalogRead ? 'organization_catalog' : 'gateway_catalog',
          status: response.status,
        })
      );
    }
    res.writeHead(response.status, forwardResponseHeaders(response));
    // A Worker refusal may carry the trusted stop; an admitted upstream reply never does (and
    // is exempt even if the header appears), so provider text cannot pause a case.
    if (api !== undefined) recordTrustedStop(proxy, response);
    if (response.body === null) {
      res.end();
      return;
    }
    // Streaming, not buffering: the CLI parses an SSE reply as it arrives. A stream that
    // breaks after the headers may already be billed, so it revokes the generation too.
    try {
      await pipeline(Readable.fromWeb(response.body), res, { signal });
    } catch {
      if (api !== undefined) revokeCaseProxy(proxy, 'ambiguous_stream');
      res.destroy();
      return;
    }
  } catch (error) {
    if (!signal.aborted) throw error;
    res.destroy();
  } finally {
    res.off('close', abort);
  }
}

function proxyOrigin() {
  return `http://127.0.0.1:${proxyPort}`;
}

async function proxyDebugRequest(req, res, debug, runSignal) {
  // Match the raw origin-form path before URL parsing can normalize it. Only the
  // pinned CLI's inference, catalog and router-list routes receive a credential.
  const requestTarget = req.url ?? '';
  const queryStart = requestTarget.indexOf('?');
  const pathname = queryStart === -1 ? requestTarget : requestTarget.slice(0, queryStart);
  const routerList = req.method === 'GET' && pathname === DEBUG_ROUTER_LIST_PATH;
  let token = null;
  if (req.method === 'POST' && INFERENCE_GATEWAY_API.has(pathname)) token = debug.gatewayToken;
  if (req.method === 'GET') {
    if (DEBUG_ORG_CATALOG_PATH !== null && pathname === DEBUG_ORG_CATALOG_PATH) {
      token = debug.organizationCatalogToken;
    } else if (CATALOG_READ_PATHS.has(pathname)) token = debug.catalogToken;
    else if (routerList) token = debug.apiToken;
  }
  if (token === null || requestTarget.includes('#')) {
    sendJson(res, 404, { error: 'benchmark debug route not allowed' });
    return;
  }

  const disconnected = new AbortController();
  const abort = () => disconnected.abort();
  const signal = AbortSignal.any([runSignal, disconnected.signal]);
  res.once('close', abort);
  try {
    let body;
    if (req.method === 'POST') {
      const chunks = [];
      let received = 0;
      addAbortSignal(signal, req);
      for await (const chunk of req.iterator({ destroyOnReturn: false })) {
        received += chunk.length;
        if (received > PROXY_BODY_CAP_BYTES) {
          sendJson(res, 413, { error: 'request body too large' });
          req.resume();
          return;
        }
        chunks.push(chunk);
      }
      body = Buffer.concat(chunks, received);
    }
    signal.throwIfAborted();
    const target = new URL(debug.origin);
    target.pathname = pathname;
    if (queryStart !== -1) target.search = requestTarget.slice(queryStart);
    if (routerList && DEBUG_BENCHMARK_ORG !== null) {
      target.searchParams.set('organizationId', DEBUG_BENCHMARK_ORG);
    }
    const response = await fetch(target, {
      method: req.method,
      headers: proxyHeaders(req, { authorization: `Bearer ${token}` }),
      body,
      redirect: 'manual',
      signal,
    });
    res.writeHead(response.status, forwardResponseHeaders(response));
    if (response.body === null) res.end();
    else await pipeline(Readable.fromWeb(response.body), res, { signal });
  } catch {
    if (signal.aborted || res.headersSent) res.destroy();
    else sendJson(res, 502, { error: 'benchmark debug proxy failed' });
  } finally {
    res.off('close', abort);
  }
}

async function startDebugProxy(debug) {
  const controller = new AbortController();
  const server = createServer((req, res) => {
    void proxyDebugRequest(req, res, debug, controller.signal);
  });
  const ready = Promise.withResolvers();
  server.once('error', ready.reject);
  server.listen(0, '127.0.0.1', ready.resolve);
  await ready.promise;
  return {
    origin: `http://127.0.0.1:${server.address().port}`,
    close() {
      controller.abort();
      const done = Promise.withResolvers();
      server.close(done.resolve);
      server.closeAllConnections();
      return done.promise;
    },
  };
}

// The signed invocation carries the start of the paid generation; the capability window is
// a fixed 15 minutes from it, never an unsigned field the caller supplies.
function proxyGrantExpired(proxy) {
  const invocation = decodeCaseInvocation(proxy.invocation);
  if (invocation === null) return true;
  if (CASE_CAPABILITY_WINDOW_MS === null) return true;
  return Date.now() - invocation.startedAt >= CASE_CAPABILITY_WINDOW_MS;
}

// Started once per container process, before the first case, and reused by every case.
async function ensureProxy() {
  if (proxyStart) return proxyStart;
  proxyStart = new Promise((resolve, reject) => {
    const proxyServer = createServer((req, res) => {
      const active = caseProxy;
      if (active === null) {
        sendJson(res, 503, { error: 'no benchmark case is running' });
        return;
      }
      if (proxyGrantExpired(active)) {
        sendJson(res, 503, { error: 'benchmark case grant expired' });
        return;
      }
      proxyRequest(req, res, active).catch(() => {
        if (!res.headersSent) sendJson(res, 502, { error: 'benchmark proxy failed' });
        else res.destroy();
      });
    });
    proxyServer.once('error', reject);
    proxyServer.listen(0, '127.0.0.1', () => {
      proxyPort = proxyServer.address().port;
      resolve(proxyServer);
    });
  });
  return proxyStart;
}

function decodeCaseInvocation(value) {
  if (typeof value !== 'string' || value.length === 0) return null;
  try {
    const padded = value.replace(/-/g, '+').replace(/_/g, '/');
    const binary = Buffer.from(padded, 'base64').toString('utf8');
    const parsed = JSON.parse(binary);
    if (
      typeof parsed !== 'object' ||
      parsed === null ||
      !Number.isInteger(parsed.startedAt) ||
      parsed.startedAt <= 0
    ) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}
let runChain = Promise.resolve();
let activeCliJobs = 0;
let activeHttpRequests = 0;
let stopRequested = false;
let pendingDeliveries = 0;

function exitWhenIdle() {
  if (stopRequested && activeCliJobs === 0 && activeHttpRequests === 0 && pendingDeliveries === 0) {
    process.exit(0);
  }
}

// Stop accepting new work and exit once every in-flight response and result delivery has
// settled. The container runtime starts a fresh instance for the next request, so a
// retired slot is never reused.
function beginShutdown() {
  if (stopRequested) return;
  stopRequested = true;
  server.close();
  exitWhenIdle();
}

function serializeCli(run) {
  activeCliJobs += 1;
  const next = runChain.then(run).finally(() => {
    activeCliJobs -= 1;
    exitWhenIdle();
  });
  runChain = next.catch(() => {});
  return next;
}

class NotStartedError extends Error {
  constructor(message, category) {
    super(message);
    this.category = category;
  }
}

// A paid case is identified by its ledger generation, so a cancel of an older attempt
// can never touch a retry that replaced it on the same model/repetition slot. The claim
// token is deliberately not part of the identity: a chunk re-claim keeps the same paid
// call, and a pause must still stop it.
const CANCELLED_GENERATION_TTL_MS = 15 * 60_000;
const CANCELLED_GENERATIONS_MAX = 64;
// A generation whose cancel arrives before its /run request registers, or after it
// settled, is remembered briefly so a request that arrives later never starts it.
const cancelledGenerations = new Map(); // paid key -> expiresAt (insertion order)
const activeCases = new Map(); // paid key -> case run job

function paidExecutionKey(execution) {
  if (typeof execution !== 'object' || execution === null) return null;
  const { runId, model, variant, rep, caseId, attemptStartedAt } = execution;
  if (typeof runId !== 'string' || runId.length === 0) return null;
  if (typeof model !== 'string' || model.length === 0) return null;
  if (typeof variant !== 'string') return null;
  if (!Number.isInteger(rep)) return null;
  if (typeof caseId !== 'string' || caseId.length === 0) return null;
  if (!Number.isInteger(attemptStartedAt)) return null;
  return JSON.stringify([runId, model, variant, rep, caseId, attemptStartedAt]);
}

function markCancelledGeneration(key) {
  const now = Date.now();
  for (const [candidate, expiresAt] of cancelledGenerations) {
    if (expiresAt > now) break; // insertion order is expiry order
    cancelledGenerations.delete(candidate);
  }
  cancelledGenerations.delete(key);
  cancelledGenerations.set(key, now + CANCELLED_GENERATION_TTL_MS);
  while (cancelledGenerations.size > CANCELLED_GENERATIONS_MAX) {
    cancelledGenerations.delete(cancelledGenerations.keys().next().value);
  }
}

// One accepted case's cancellation state. Until a child exists, cancelling only marks the
// job, which the serialized start checks; once it exists, `stop` kills its process group.
// A generation gets at most one job: a second request for the same paid call is refused
// (`refused`, no result reported, so it can never clear the live call's ledger) rather
// than allowed to spend twice, and a tombstoned generation never starts.
function createCaseRunJob(execution) {
  const key = paidExecutionKey(execution);
  if (key === null) return null;
  if (activeCases.has(key)) {
    return { key, cancelled: true, refused: true, stop: null, attach() {}, release() {} };
  }
  if (cancelledGenerations.has(key)) {
    return { key, cancelled: true, refused: false, stop: null, attach() {}, release() {} };
  }
  const job = {
    key,
    cancelled: false,
    refused: false,
    stop: null,
    attach(stop) {
      this.stop = stop;
      if (this.cancelled) stop();
    },
    release() {
      if (activeCases.get(key) === this) activeCases.delete(key);
    },
  };
  activeCases.set(key, job);
  return job;
}

// Returns 'killed' for a stopped subprocess, 'dequeued' for an accepted case that never
// started, and 'not_running' when nothing of that generation is active (including a
// stale generation, which is remembered but never allowed to affect another one).
function cancelCase(execution) {
  const key = paidExecutionKey(execution);
  if (key === null) return null;
  const job = activeCases.get(key);
  if (job) {
    if (job.stop) return job.stop() ? 'killed' : 'not_running';
    job.cancelled = true;
    return 'dequeued';
  }
  markCancelledGeneration(key);
  return 'not_running';
}

// A case accepted before SIGTERM or a cancel, but not yet spawned, never reaches a provider.
// The case's proxy grant is installed only once this case owns the CLI lane, so a queued
// case can never swap the capability out from under the running one.
function runCaseSerialized(params, job, proxy, debug = null) {
  return serializeCli(async () => {
    if (stopRequested && slotRetired === null) {
      throw new NotStartedError('container is stopping', 'shutdown');
    }
    if (job?.cancelled) throw new NotStartedError('case cancelled', 'cancelled');
    assertSlotUsable();
    let result;
    let runError = null;
    try {
      if (debug !== null) {
        const listener = await startDebugProxy(debug);
        try {
          result = await runCase({ ...params, debugProxyOrigin: listener.origin }, job);
        } finally {
          await listener.close();
        }
      } else if (proxy === null) {
        result = await runCase(params, job);
      } else {
        await ensureProxy();
        caseProxy = proxy;
        result = await runCase(params, job);
      }
    } catch (error) {
      runError = error;
    }
    // Drop the inference capability before reaping any surviving child processes.
    if (caseProxy === proxy) caseProxy = null;
    try {
      await resetCaseState();
    } catch {
      // resetCaseState already retired the slot and started draining this container. A
      // cleanup failure must never replace the case result that already completed.
    }
    if (runError !== null) throw runError;
    return result;
  });
}

// The worker repeats a run that ends before its first event; a cancelled run must never be
// reported as never started once it spawned, so this only decides whether its output is
// worth carrying in the terminal cancellation marker.
function hasEmittedEvent(stdoutLines) {
  for (const line of stdoutLines) {
    try {
      const event = JSON.parse(line);
      if (typeof event === 'object' && event !== null && typeof event.type === 'string') {
        return true;
      }
    } catch {
      continue;
    }
  }
  return false;
}

// Result-delivery timing comes from the injected protocol snapshot; an older v1 snapshot
// falls back to the legacy values. The worker's BENCHMARK_CONTAINER_DELIVERY_WINDOW_MS
// derives from the same schedule and waits for it all.
const RESULT_DELIVERY = PROTOCOL?.resultDelivery ?? {
  retryDelaysMs: LEGACY_RESULT_DELIVERY_RETRY_DELAYS_MS,
  attemptTimeoutMs: LEGACY_RESULT_DELIVERY_ATTEMPT_TIMEOUT_MS,
};
const RESULT_DELIVERY_RETRY_DELAYS_MS = RESULT_DELIVERY.retryDelaysMs;
const RESULT_DELIVERY_ATTEMPT_TIMEOUT_MS = RESULT_DELIVERY.attemptTimeoutMs;
const RESULT_DELIVERY_ATTEMPTS = RESULT_DELIVERY_RETRY_DELAYS_MS.length + 1;
const RESPONSE_COMPLETION_TIMEOUT_MS = 10_000;

function logCaseEvent(event, context, details, level = 'log') {
  console[level](JSON.stringify({ event, ...context, ...details }));
}

// A successful HTTP write does not prove the worker persisted the result. Once the first
// attempt fails, `onRetrying` lets the caller answer while later attempts continue.
async function deliverResult(callback, outcome, context, onRetrying) {
  const body = JSON.stringify({ execution: callback.execution, outcome });
  const headers = { 'content-type': 'application/json' };
  if (typeof callback.authorization === 'string' && callback.authorization.length > 0) {
    headers.authorization = callback.authorization;
  }
  if (typeof callback.claim === 'string' && callback.claim.length > 0) {
    headers[CASE_RESULT_CLAIM_HEADER] = callback.claim;
  }
  let category = 'http_error';
  for (let attempt = 1; attempt <= RESULT_DELIVERY_ATTEMPTS; attempt++) {
    const details = { attempt, outcome: outcome.kind };
    logCaseEvent('benchmark_container_result_delivery_attempt', context, {
      ...details,
      category: 'pending',
    });
    try {
      const response = await fetch(callback.url, {
        method: 'POST',
        headers,
        body,
        redirect: 'manual',
        signal: AbortSignal.timeout(RESULT_DELIVERY_ATTEMPT_TIMEOUT_MS),
      });
      if (response.ok) {
        logCaseEvent('benchmark_container_result_delivered', context, {
          ...details,
          category: 'accepted',
        });
        return;
      }
      if (
        PERMANENT_RESULT_REJECTION_STATUSES.has(response.status) ||
        (response.status >= 300 && response.status < 400)
      ) {
        logCaseEvent(
          'benchmark_container_result_rejected',
          context,
          { ...details, category: response.status === 404 ? 'not_found' : 'rejected' },
          'warn'
        );
        return;
      }
      category = 'http_error';
    } catch (error) {
      category =
        error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')
          ? 'timeout'
          : 'network_error';
    }
    logCaseEvent('benchmark_container_result_delivery_failed', context, {
      ...details,
      category,
    });
    if (attempt < RESULT_DELIVERY_ATTEMPTS) {
      if (attempt === 1) onRetrying();
      await new Promise(resolve =>
        setTimeout(resolve, RESULT_DELIVERY_RETRY_DELAYS_MS[attempt - 1])
      );
    }
  }
  logCaseEvent(
    'benchmark_container_result_delivery_exhausted',
    context,
    {
      category,
      outcome: outcome.kind,
      attempt: RESULT_DELIVERY_ATTEMPTS,
      attempts: RESULT_DELIVERY_ATTEMPTS,
    },
    'error'
  );
}

function isResultCallback(value) {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof value.url === 'string' &&
    typeof value.execution === 'object' &&
    value.execution !== null
  );
}

function parseCaseProxy(value) {
  if (typeof value !== 'object' || value === null) return null;
  const { url, authorization, invocation, invocationHeader, catalog } = value;
  if (typeof url !== 'string' || !/^https?:\/\//.test(url)) return null;
  if (typeof authorization !== 'string' || !/^Bearer \S+$/.test(authorization)) return null;
  if (typeof invocation !== 'string' || invocation.length === 0) return null;
  const header = typeof invocationHeader === 'string' ? invocationHeader.toLowerCase() : '';
  if (!PROXY_HEADER_NAME.test(header)) return null;
  if (decodeCaseInvocation(invocation) === null) return null;
  let catalogTransport = null;
  if (catalog !== undefined && catalog !== null) {
    if (
      typeof catalog !== 'object' ||
      typeof catalog.url !== 'string' ||
      !/^https?:\/\//.test(catalog.url) ||
      typeof catalog.authorization !== 'string' ||
      catalog.authorization.length === 0
    ) {
      return null;
    }
    const { organizationId, organizationAuthorization } = catalog;
    if (organizationId !== undefined || organizationAuthorization !== undefined) {
      // The organization route is a second credential: a half-configured pair, a path
      // segment that could escape the route, or a non-bearer credential is refused whole.
      if (
        typeof organizationId !== 'string' ||
        !SAFE_ORGANIZATION_ID.test(organizationId) ||
        organizationId === '.' ||
        organizationId === '..' ||
        typeof organizationAuthorization !== 'string' ||
        !/^Bearer \S+$/.test(organizationAuthorization)
      ) {
        return null;
      }
      catalogTransport = {
        url: catalog.url,
        authorization: catalog.authorization,
        organizationId,
        organizationAuthorization,
      };
    } else {
      catalogTransport = {
        url: catalog.url,
        authorization: catalog.authorization,
        organizationId: null,
        organizationAuthorization: null,
      };
    }
  }
  return {
    url,
    authorization,
    invocation,
    invocationHeader: header,
    catalog: catalogTransport,
    revoked: false,
    stop: null,
  };
}

// `kiloApiToken` selects the split debug CLI. The upstream must be a plain http(s) origin the
// Worker chose, never a URL with credentials or a path the CLI could steer.
function parseDebugSplit({
  gatewayToken,
  upstream,
  apiToken,
  catalogToken,
  organizationCatalogToken,
  organizationId,
}) {
  if (typeof apiToken !== 'string' || apiToken.length === 0) return null;
  if (typeof catalogToken !== 'string' || catalogToken.length === 0) return null;
  if (typeof organizationCatalogToken !== 'string' || organizationCatalogToken.length === 0) {
    return null;
  }
  if (
    gatewayToken.length === 0 ||
    DEBUG_BENCHMARK_ORG === null ||
    organizationId !== DEBUG_BENCHMARK_ORG
  ) {
    return null;
  }
  let url;
  try {
    url = new URL(upstream);
  } catch {
    return null;
  }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return null;
  return { origin: url.origin, gatewayToken, apiToken, catalogToken, organizationCatalogToken };
}

function executionContext(callback, model, variant) {
  const execution = callback?.execution;
  return {
    runId: typeof execution?.runId === 'string' ? execution.runId : null,
    model: typeof execution?.model === 'string' ? execution.model : model,
    variant: typeof execution?.variant === 'string' ? execution.variant : (variant ?? ''),
    rep: Number.isInteger(execution?.rep) ? execution.rep : null,
    caseId: typeof execution?.caseId === 'string' ? execution.caseId : null,
    attemptStartedAt: Number.isInteger(execution?.attemptStartedAt)
      ? execution.attemptStartedAt
      : null,
    retried: execution?.retried === true,
  };
}

let warmup = null;
function warmUpOnce() {
  if (!warmup) {
    warmup = serializeCli(async () => {
      assertSlotUsable();
      try {
        return await withWorkspace(({ cwd, env: caseEnv }) => {
          const env = {
            ...sanitizedChildEnv(),
            ...caseEnv,
            KILO_DISABLE_SESSION_INGEST: '1',
            NO_COLOR: '1',
          };
          return runCli({ args: ['db', 'path'], cwd, env, timeoutMs: DEFAULT_TIMEOUT_MS });
        });
      } finally {
        await resetCaseState();
      }
    }).then(
      result => {
        if (result.exitCode !== 0) warmup = null;
        return result;
      },
      error => {
        warmup = null;
        throw error;
      }
    );
  }
  return warmup;
}

function sanitizedChildEnv() {
  const env = {};
  for (const key of CHILD_ENV_ALLOWLIST) {
    const value = process.env[key];
    if (typeof value === 'string') env[key] = value;
  }
  return env;
}

const activeCaseDirs = new Set();

function caseEnvironment(dirs) {
  return {
    HOME: dirs.home,
    XDG_CONFIG_HOME: dirs.config,
    XDG_DATA_HOME: dirs.data,
    XDG_CACHE_HOME: dirs.cache,
    XDG_STATE_HOME: dirs.state,
    TMPDIR: dirs.tmp,
  };
}

async function withWorkspace(run) {
  let dir;
  try {
    dir = await mkdtemp(join(tmpdir(), 'kilo-bench-'));
  } catch (error) {
    throw new NotStartedError(
      error instanceof Error ? error.message : 'case workspace failed',
      'workspace_error'
    );
  }
  activeCaseDirs.add(dir);
  const home = join(dir, 'home');
  const local = join(home, '.local');
  const dirs = {
    home,
    config: join(home, '.config'),
    data: join(local, 'share'),
    cache: join(home, '.cache'),
    state: join(local, 'state'),
    tmp: join(home, 'tmp'),
  };
  try {
    for (const path of [
      dir,
      home,
      local,
      dirs.config,
      dirs.data,
      dirs.cache,
      dirs.state,
      dirs.tmp,
    ]) {
      await mkdir(path, { recursive: true, mode: 0o700 });
      await chmod(path, 0o700);
      await chown(path, BENCH_UID, BENCH_GID);
    }
  } catch (error) {
    throw new NotStartedError(
      error instanceof Error ? error.message : 'case workspace failed',
      'workspace_error'
    );
  }
  return await run({ cwd: dir, env: caseEnvironment(dirs) });
}

function isMissingPathError(error) {
  return error instanceof Error && error.code === 'ENOENT';
}

function isGoneProcessError(error) {
  return error instanceof Error && (error.code === 'ESRCH' || error.code === 'ENOENT');
}

function cleanupFailure(message, error) {
  const detail = error instanceof Error ? error.message : String(error);
  const failure = new Error(`${message}: ${detail}`);
  if (error instanceof Error && typeof error.code === 'string') failure.code = error.code;
  return failure;
}

function assertSlotUsable() {
  if (slotRetired !== null) {
    throw new NotStartedError(`container slot retired: ${slotRetired}`, 'cleanup_failed');
  }
}

async function benchProcessIds() {
  let entries;
  try {
    entries = await readdir('/proc');
  } catch (error) {
    throw cleanupFailure('failed to scan /proc', error);
  }
  const pids = [];
  for (const rawEntry of entries) {
    const entry = typeof rawEntry === 'string' ? rawEntry : rawEntry?.name;
    if (typeof entry !== 'string' || !/^\d+$/.test(entry)) continue;
    let status;
    try {
      status = await readFile(`/proc/${entry}/status`, 'utf8');
    } catch (error) {
      if (isGoneProcessError(error)) continue;
      throw cleanupFailure(`failed to read /proc/${entry}/status`, error);
    }
    const match = /^Uid:\s*(\d+)\s+(\d+)\s+(\d+)\s+(\d+)/m.exec(status);
    if (!match) continue;
    if (!match.slice(1).some(uid => Number(uid) === BENCH_UID)) continue;
    // A zombie/dead child remains in /proc until reaped but is no longer running.
    const state = /^State:\s*(\S)/m.exec(status)?.[1]?.toUpperCase();
    if (state === 'Z' || state === 'X') continue;
    pids.push(Number(entry));
  }
  return pids;
}

async function killBenchProcesses() {
  // Stop every surviving child-user process first (including setsid-detached daemons),
  // then kill them, bounded so an unkillable entry cannot stall the next case.
  let signalFailure = null;
  for (let round = 0; round < 5; round += 1) {
    const pids = await benchProcessIds();
    if (pids.length === 0) {
      if (signalFailure !== null) throw signalFailure;
      return;
    }
    for (const pid of pids) {
      try {
        process.kill(pid, 'SIGSTOP');
      } catch (error) {
        if (!isGoneProcessError(error)) {
          signalFailure ??= cleanupFailure(`failed to stop process ${pid}`, error);
        }
      }
    }
    for (const pid of pids) {
      try {
        process.kill(pid, 'SIGKILL');
      } catch (error) {
        if (!isGoneProcessError(error)) {
          signalFailure ??= cleanupFailure(`failed to kill process ${pid}`, error);
        }
      }
    }
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  const remaining = await benchProcessIds();
  if (remaining.length > 0) {
    const detail = signalFailure === null ? '' : ` (${signalFailure.message})`;
    throw new Error(`child processes still alive after cleanup: ${remaining.join(', ')}${detail}`);
  }
  if (signalFailure !== null) throw signalFailure;
}

// Removes bench-owned entries under a shared temp directory without following symlinks or
// deleting entries owned by any other user. Returns whether anything still remains below it.
async function purgeSharedDirectory(dir, errors) {
  let entries;
  try {
    entries = await readdir(dir);
  } catch (error) {
    if (isMissingPathError(error)) return false;
    errors.push(cleanupFailure(`failed to scan shared temp directory ${dir}`, error));
    return true;
  }
  let remains = false;
  for (const rawEntry of entries) {
    const name = typeof rawEntry === 'string' ? rawEntry : rawEntry?.name;
    if (typeof name !== 'string' || name.length === 0 || name === '.' || name === '..') continue;
    const path = join(dir, name);
    let info;
    try {
      info = await lstat(path);
    } catch (error) {
      if (isMissingPathError(error)) continue;
      errors.push(cleanupFailure(`failed to inspect shared temp entry ${path}`, error));
      remains = true;
      continue;
    }
    const owned = info.uid === BENCH_UID;
    const isSymlink = typeof info.isSymbolicLink === 'function' && info.isSymbolicLink();
    const isDirectory =
      !isSymlink &&
      (typeof info.isDirectory === 'function' ? info.isDirectory() : info.isDirectory === true);
    if (isDirectory) {
      const childRemains = await purgeSharedDirectory(path, errors);
      if (!owned) {
        remains = true;
        continue;
      }
      if (childRemains) {
        remains = true;
        continue;
      }
      try {
        await rm(path, { recursive: true, force: true });
      } catch (error) {
        if (isMissingPathError(error)) continue;
        errors.push(cleanupFailure(`failed to remove shared temp entry ${path}`, error));
        remains = true;
      }
    } else if (owned) {
      try {
        await rm(path, { recursive: true, force: true });
      } catch (error) {
        if (isMissingPathError(error)) continue;
        errors.push(cleanupFailure(`failed to remove shared temp entry ${path}`, error));
        remains = true;
      }
    } else {
      remains = true;
    }
  }
  return remains;
}

async function purgeSharedTemp() {
  const errors = [];
  for (const dir of SHARED_TEMP_DIRS) {
    await purgeSharedDirectory(dir, errors);
  }
  if (errors.length > 0) {
    throw new Error(errors.map(error => error.message).join('; '));
  }
}

async function resetCaseState() {
  const errors = [];
  try {
    await killBenchProcesses();
  } catch (error) {
    errors.push(error);
  }
  for (const dir of [...activeCaseDirs]) {
    try {
      await rm(dir, { recursive: true, force: true });
      activeCaseDirs.delete(dir);
    } catch (error) {
      if (isMissingPathError(error)) activeCaseDirs.delete(dir);
      else errors.push(cleanupFailure(`failed to remove case workspace ${dir}`, error));
    }
  }
  try {
    await purgeSharedTemp();
  } catch (error) {
    errors.push(error);
  }
  if (errors.length > 0) {
    const detail = errors
      .map(error => (error instanceof Error ? error.message : String(error)))
      .join('; ');
    slotRetired = detail;
    beginShutdown();
    throw new Error(`container cleanup failed: ${detail}`);
  }
}

// The prompt goes to the CLI on stdin, never argv: Linux caps one argv string at
// 128 KiB (MAX_ARG_STRLEN), which a long-context case exceeds, and `kilo run` re-quotes
// argv messages that contain spaces. With no positional message it reads stdin to EOF
// and sends that text verbatim as the user message.
//
// The CLI takes its working directory from PWD before the process cwd, and the inherited
// PWD is the image's WORKDIR (/app), which every case of the instance shares. An isolated
// case runs in its own workspace instead; ordinary cases keep /app so their prompts and
// tool results stay identical to the results already measured.
//
function runCase(
  {
    model,
    prompt,
    isolated,
    kiloToken,
    kiloApiUrl,
    orgId,
    timeoutMs,
    variant,
    context,
    debugProxyOrigin,
  },
  job
) {
  const resolvedOrgId = typeof orgId === 'string' && orgId.length > 0 ? orgId : null;
  const args = ['run', '--format', 'json', '--auto', '-m', `kilo/${model}`];
  if (typeof variant === 'string' && variant.length > 0) args.push('--variant', variant);
  const proxyUrl = caseProxy ? proxyOrigin() : debugProxyOrigin;
  return withWorkspace(({ cwd, env: caseEnv }) => {
    const runEnv = {
      ...sanitizedChildEnv(),
      ...caseEnv,
      KILO_AUTH_CONTENT: JSON.stringify({
        kilo: {
          type: 'api',
          key: proxyUrl ? 'benchmark-proxy' : kiloToken,
          ...(resolvedOrgId ? { organizationId: resolvedOrgId } : {}),
        },
      }),
      KILO_API_URL: proxyUrl ?? kiloApiUrl,
      // The CLI has independent gateway and decision transports. Keep both on the
      // run listener; the decision route is deliberately not allowed there.
      ...(debugProxyOrigin && {
        KILO_AI_GATEWAY_URL: `${debugProxyOrigin}/api/gateway/v1`,
        KILO_AUTO_ROUTING_URL: debugProxyOrigin,
      }),
      KILO_DISABLE_SESSION_INGEST: '1',
      ...(resolvedOrgId ? { KILO_ORG_ID: resolvedOrgId } : {}),
      NO_COLOR: '1',
    };
    const env = isolated ? { ...runEnv, PWD: cwd } : runEnv;
    return runCli({ args, cwd, stdin: prompt, env, timeoutMs, kiloToken, context }, job);
  });
}

// Nothing the child writes reaches a caller unread: each captured stream is scrubbed
// with the one credential this server injects before it is returned or delivered.
function redactToken(text, kiloToken) {
  return typeof kiloToken === 'string' && kiloToken.length > 0
    ? text.split(kiloToken).join('[redacted]')
    : text;
}

// A cap ends inside a line, so a capped edge keeps whole lines only and drops the line
// the cap cut.
function dropCutLine(text, edge) {
  const cut = edge === 'end' ? text.lastIndexOf('\n') : text.indexOf('\n');
  if (cut === -1) return '';
  return edge === 'end' ? text.slice(0, cut + 1) : text.slice(cut + 1);
}

async function runCli({ args, cwd, stdin, env, timeoutMs, kiloToken, context }, job) {
  const startedAt = Date.now();
  const result = await new Promise(resolve => {
    let timedOut = false;
    let cancelled = false;
    let stdout = '';
    let stdoutTruncated = false;
    let stderrTail = '';
    // A case cancelled while it waited for the CLI lane must not spawn at all.
    if (job?.cancelled) {
      throw new NotStartedError('case cancelled', 'cancelled');
    }
    let stderrTruncated = false;
    // The kilo wrapper spawns a grandchild; a timeout or a cancel must kill its whole group.
    let child;
    try {
      child = spawn('kilo', args, {
        cwd,
        env,
        stdio: [stdin === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
        detached: true,
        uid: BENCH_UID,
        gid: BENCH_GID,
      });
    } catch (error) {
      throw new NotStartedError(
        error instanceof Error ? error.message : 'case process failed',
        'spawn_error'
      );
    }
    if (context && typeof child.pid === 'number') {
      logCaseEvent('benchmark_container_case_started', context, {
        outcome: 'running',
        category: 'spawned',
      });
    }
    if (stdin !== undefined) {
      // A CLI that exits before reading everything closes the pipe; its exit code reports it.
      child.stdin.on('error', () => {});
      child.stdin.end(stdin);
    }
    let finished = false;
    let finishTimer;
    const finish = exitCode => {
      if (finished) return;
      finished = true;
      clearTimeout(killTimer);
      clearTimeout(finishTimer);
      const retainedStdout = stdoutTruncated ? dropCutLine(stdout, 'end') : stdout;
      const retainedStderr = stderrTruncated ? dropCutLine(stderrTail, 'start') : stderrTail;
      resolve({
        exitCode,
        stdoutLines: retainedStdout
          .split('\n')
          .filter(line => line.length > 0)
          .map(line => redactToken(line, kiloToken)),
        stderrTail: redactToken(retainedStderr, kiloToken),
        timedOut,
        ...(cancelled ? { cancelled: true } : {}),
      });
    };
    // A surviving grandchild can keep the pipes open after the CLI exits.
    const finishAfterExit = exitCode => {
      if (finished || finishTimer) return;
      finishTimer = setTimeout(() => finish(exitCode), 5_000);
      finishTimer.unref();
    };
    const killGroup = () => {
      try {
        process.kill(-child.pid, 'SIGKILL');
      } catch {
        try {
          child.kill('SIGKILL');
        } catch {
          // Already gone.
        }
      }
    };
    const killTimer = setTimeout(() => {
      timedOut = true;
      finishAfterExit(-1);
      killGroup();
    }, timeoutMs);
    if (job) {
      job.attach(() => {
        if (finished) return false;
        cancelled = true;
        finishAfterExit(-1);
        killGroup();
        return true;
      });
    }

    child.stdout.on('data', chunk => {
      if (stdoutTruncated) return;
      const text = chunk.toString('utf8');
      if (stdout.length + text.length > STDOUT_CAP_BYTES) {
        stdout += text.slice(0, STDOUT_CAP_BYTES - stdout.length);
        stdoutTruncated = true;
      } else {
        stdout += text;
      }
    });
    child.stderr.on('data', chunk => {
      const text = chunk.toString('utf8');
      if (stderrTail.length + text.length > STDERR_CAP_BYTES) stderrTruncated = true;
      stderrTail = (stderrTail + text).slice(-STDERR_CAP_BYTES);
    });
    child.on('error', error => {
      const text = `\nspawn error: ${error.message}`;
      if (stderrTail.length + text.length > STDERR_CAP_BYTES) stderrTruncated = true;
      stderrTail = (stderrTail + text).slice(-STDERR_CAP_BYTES);
      finish(-1);
    });
    child.on('close', code => finish(code ?? -1));
    child.on('exit', code => finishAfterExit(code ?? -1));
  });
  result.durationMs = Date.now() - startedAt;
  return result;
}

const server = createServer(
  { requestTimeout: 30_000, headersTimeout: 10_000, connectionsCheckingInterval: 1_000 },
  (req, res) => {
    activeHttpRequests += 1;
    let responseSettled = false;
    let responseDeadline;
    const finishRequest = () => {
      if (responseSettled) return;
      responseSettled = true;
      clearTimeout(responseDeadline);
      activeHttpRequests -= 1;
      exitWhenIdle();
    };
    res.once('finish', finishRequest);
    res.once('close', finishRequest);
    res.once('error', finishRequest);
    const sendResponse = (status, body, headers) => {
      try {
        if (headers) sendJson(res, status, body, headers);
        else sendJson(res, status, body);
      } catch {
        finishRequest();
      }
    };
    void (async () => {
      const isHealth = req.method === 'GET' && req.url === '/health';
      if (!isHealth) {
        const authFailure = authenticateControlRequest(req);
        if (authFailure !== null) {
          sendResponse(authFailure.status, { error: authFailure.error });
          return;
        }
      }
      // Cancellation outlives shutdown: a paused payer must still stop a case that is
      // already running while the container is draining.
      if (req.method === 'POST' && req.url === '/cancel') {
        let parsed;
        try {
          parsed = JSON.parse(await readBody(req));
        } catch {
          sendResponse(400, { error: 'invalid JSON body' });
          return;
        }
        const execution = parsed?.execution;
        const state = cancelCase(execution);
        if (state === null) {
          sendResponse(400, {
            error:
              'execution with runId, model, variant, rep, caseId and attemptStartedAt is required',
          });
          return;
        }
        logCaseEvent(
          'benchmark_container_case_cancelled',
          {
            runId: typeof execution?.runId === 'string' ? execution.runId : null,
            model: typeof execution?.model === 'string' ? execution.model : null,
            variant: typeof execution?.variant === 'string' ? execution.variant : '',
            rep: Number.isInteger(execution?.rep) ? execution.rep : null,
            caseId: typeof execution?.caseId === 'string' ? execution.caseId : null,
            attemptStartedAt: Number.isInteger(execution?.attemptStartedAt)
              ? execution.attemptStartedAt
              : null,
            retried: execution?.retried === true,
          },
          { outcome: 'cancelled', category: state }
        );
        sendResponse(
          200,
          { cancelled: state !== 'not_running', state },
          { [RUN_DELIVERY_STATE_HEADER]: pendingDeliveries > 0 ? 'retrying' : 'settled' }
        );
        return;
      }
      if (stopRequested) {
        sendResponse(503, { error: 'container is stopping' });
        return;
      }
      if (isHealth) {
        sendResponse(200, { ok: true });
        return;
      }

      if (req.method === 'POST' && req.url === '/warmup') {
        req.resume();
        const result = await warmUpOnce();
        sendResponse(200, { exitCode: result.exitCode, durationMs: result.durationMs });
        return;
      }

      if (req.method === 'POST' && req.url === '/run') {
        let parsed;
        try {
          parsed = JSON.parse(await readBody(req));
        } catch {
          sendResponse(400, { error: 'invalid JSON body' });
          return;
        }

        const {
          model,
          prompt,
          kiloToken,
          kiloApiUrl,
          orgId,
          variant,
          resultCallback,
          isolated,
          inferenceProxy,
          kiloApiToken,
          debugCatalogToken,
          debugOrganizationCatalogToken,
        } = parsed ?? {};
        const timeoutMs =
          typeof parsed?.timeoutMs === 'number' && parsed.timeoutMs > 0
            ? parsed.timeoutMs
            : DEFAULT_TIMEOUT_MS;

        if (
          typeof model !== 'string' ||
          typeof prompt !== 'string' ||
          typeof kiloToken !== 'string' ||
          typeof kiloApiUrl !== 'string'
        ) {
          sendResponse(400, {
            error: 'model, prompt, kiloToken and kiloApiUrl are required strings',
          });
          return;
        }
        if (orgId !== undefined && orgId !== null && typeof orgId !== 'string') {
          sendResponse(400, { error: 'orgId must be a string when provided' });
          return;
        }

        if (variant !== undefined && variant !== null && typeof variant !== 'string') {
          sendResponse(400, { error: 'variant must be a string when provided' });
          return;
        }
        if (isolated !== undefined && isolated !== null && typeof isolated !== 'boolean') {
          sendResponse(400, { error: 'isolated must be a boolean when provided' });
          return;
        }
        const callback = isResultCallback(resultCallback) ? resultCallback : null;
        const context = executionContext(callback, model, variant);
        // Validate the case envelope BEFORE registering the job. `createCaseRunJob` inserts
        // this generation into `activeCases`, and rejecting after that point stranded the
        // entry with no release and no `not_started` delivery: the generation then looked
        // active forever, so every later cancel reported 'dequeued' and every retry of the
        // same case was refused as a duplicate. Nothing here touches state on failure.
        let proxy = null;
        if (inferenceProxy !== undefined && inferenceProxy !== null) {
          proxy = parseCaseProxy(inferenceProxy);
          if (proxy === null) {
            sendResponse(400, { error: 'inferenceProxy is malformed' });
            return;
          }
        }
        let debug = null;
        if (
          kiloApiToken !== undefined ||
          debugCatalogToken !== undefined ||
          debugOrganizationCatalogToken !== undefined
        ) {
          debug = parseDebugSplit({
            gatewayToken: kiloToken,
            upstream: kiloApiUrl,
            apiToken: kiloApiToken,
            catalogToken: debugCatalogToken,
            organizationCatalogToken: debugOrganizationCatalogToken,
            organizationId: orgId,
          });
          if (debug === null) {
            sendResponse(400, { error: 'split debug credentials are malformed' });
            return;
          }
          if (proxy !== null) {
            sendResponse(400, { error: 'kiloApiToken cannot be combined with inferenceProxy' });
            return;
          }
        }
        const job = createCaseRunJob(callback?.execution);
        logCaseEvent('benchmark_container_case_accepted', context, {
          outcome: 'pending',
          category: 'queued',
        });
        if (callback) pendingDeliveries += 1;
        try {
          let outcome;
          let failure = null;
          let cancelled = false;
          let stop = null;
          let category;
          try {
            if (stopRequested) throw new NotStartedError('container is stopping', 'shutdown');
            const response = await runCaseSerialized(
              {
                model,
                prompt,
                isolated: isolated === true,
                kiloToken,
                kiloApiUrl,
                orgId,
                timeoutMs,
                variant,
                context,
              },
              job,
              proxy,
              debug
            );
            // A trusted stop belongs to the result on both the live and callback deliveries.
            stop = proxy?.stop ?? null;
            const caseResponse = {
              ...response,
              ...(proxy?.inferenceAttempted === true ? { inferenceAttempted: true } : {}),
              ...(stop === null ? {} : { stop }),
            };
            if (response.cancelled) {
              cancelled = true;
              category = 'cancelled';
              // A spawned call may already have reached a provider, so it is reported as a
              // terminal cancellation, never as not_started (which would let the worker
              // reschedule it as a fresh paid attempt). Output it already produced rides
              // along for grading; a call without output is still marked as spawned.
              outcome = {
                kind: 'cancelled',
                spawned: true,
                ...(stop !== null || hasEmittedEvent(response.stdoutLines)
                  ? { response: caseResponse }
                  : {}),
              };
            } else {
              outcome = { kind: 'completed', response: caseResponse };
              category = response.timedOut
                ? 'timeout'
                : response.exitCode === 0
                  ? 'success'
                  : 'cli_error';
            }
          } catch (err) {
            // A case may only be reported as never started when no child was spawned.
            // `failure` holds a parent-side message about workspace or process setup, not text
            // captured from the child's streams, so the placeholder substitution does not apply.
            if (err instanceof NotStartedError) {
              outcome = { kind: 'not_started' };
              category = err.category;
              if (err.category === 'cancelled') cancelled = true;
              else if (!stopRequested) failure = err.message;
            } else {
              outcome = { kind: 'failed' };
              category = 'execution_error';
              failure = err instanceof Error ? err.message : 'run failed';
            }
          }
          logCaseEvent('benchmark_container_case_settled', context, {
            outcome: outcome.kind,
            category,
          });
          let responded = false;
          let deliveryState = 'settled';
          const respond = () => {
            if (responded) return;
            responded = true;
            // The trusted stop rides on the HTTP answer too, so the caller classifies the case
            // without parsing CLI stderr or provider text.
            // Any earlier `/run` whose callback delivery is still retrying in the
            // background keeps this response non-settled, so the worker does not shut the
            // container down while that delivery is still relying on it.
            const otherPendingDeliveries = pendingDeliveries - (callback ? 1 : 0);
            const responseHeaders = {
              ...(stop === null ? {} : { [CASE_STOP_HEADER]: stop.reason }),
              [RUN_DELIVERY_STATE_HEADER]:
                deliveryState === 'retrying' || otherPendingDeliveries > 0 ? 'retrying' : 'settled',
            };
            if (cancelled) {
              // The stopped case's outcome is already reported to the callback; the caller
              // gets a typed cancellation instead of a result, so the worker neither grades
              // it as a failure nor retries it as a paid attempt.
              sendResponse(
                409,
                {
                  error: job?.refused ? 'case already running' : 'case cancelled',
                  cancelled: true,
                  ...(stop === null ? {} : { stop }),
                },
                responseHeaders
              );
            } else if (outcome.kind === 'completed') {
              sendResponse(200, outcome.response, responseHeaders);
            } else if (failure) sendResponse(500, { error: failure }, responseHeaders);
            else sendResponse(503, { error: 'container is stopping' }, responseHeaders);
            if (callback && !responseSettled) {
              responseDeadline = setTimeout(() => {
                finishRequest();
                res.destroy();
              }, RESPONSE_COMPLETION_TIMEOUT_MS);
              responseDeadline.unref();
            }
          };
          if (
            callback &&
            job?.refused !== true &&
            (outcome.kind === 'completed' ||
              outcome.kind === 'not_started' ||
              outcome.kind === 'cancelled')
          ) {
            await deliverResult(callback, outcome, context, () => {
              deliveryState = 'retrying';
              respond();
            });
          }
          respond();
        } finally {
          if (proxy !== null && caseProxy === proxy) caseProxy = null;
          job?.release();
          if (callback) {
            pendingDeliveries -= 1;
            exitWhenIdle();
          }
        }
        return;
      }

      sendResponse(404, { error: 'not found' });
    })().catch(error => {
      sendResponse(500, { error: error instanceof Error ? error.message : 'run failed' });
    });
  }
);

server.listen(PORT, () => {
  console.log(`decider-benchmark runner listening on :${PORT}`);
});

// Node is PID 1, so SIGTERM needs an explicit handler.
process.on('SIGTERM', () => {
  beginShutdown();
});
