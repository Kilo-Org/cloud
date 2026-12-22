/**
 * MCP `2026-07-28` stateless core helpers (SEP-2575, SEP-2243, SEP-2549):
 * - Per-request `_meta` parsing (`io.modelcontextprotocol/protocolVersion`,
 *   `io.modelcontextprotocol/clientInfo`, `io.modelcontextprotocol/clientCapabilities`).
 * - Streamable HTTP standard request headers (`MCP-Protocol-Version`, `Mcp-Method`,
 *   `Mcp-Name`) and custom `x-mcp-header` parameter headers (`Mcp-Param-Path`) with
 *   RFC 9110 safe-ASCII / `=?base64?...?=` decoding and strict header-vs-body checks.
 * - Protocol-defined error codes (`-32020` HeaderMismatch, `-32022` UnsupportedProtocolVersion).
 */

import { JSON_RPC_ERROR_CODES } from './json-rpc-error-codes';

export const MODERN_PROTOCOL_VERSION = '2026-07-28';
export const HEADER_MISMATCH_ERROR_CODE = JSON_RPC_ERROR_CODES.HEADER_MISMATCH_ERROR_CODE;
export const UNSUPPORTED_PROTOCOL_VERSION_ERROR_CODE =
  JSON_RPC_ERROR_CODES.UNSUPPORTED_PROTOCOL_VERSION_ERROR_CODE;

/** Default cache TTL (ms) for private, per-principal discovery & list responses (SEP-2549). */
export const PRIVATE_DISCOVERY_TTL_MS = 300_000;

export const META_PROTOCOL_VERSION = 'io.modelcontextprotocol/protocolVersion';
export const META_CLIENT_INFO = 'io.modelcontextprotocol/clientInfo';
export const META_CLIENT_CAPABILITIES = 'io.modelcontextprotocol/clientCapabilities';
export const META_SERVER_INFO = 'io.modelcontextprotocol/serverInfo';

/** Visible ASCII (0x21-0x7E), space (0x20), and horizontal tab (0x09) per RFC 9110. */
const VALID_HEADER_CHARS = /^[\t\x20-\x7e]*$/;
const BASE64_SENTINEL_PREFIX = '=?base64?';
const BASE64_SENTINEL_SUFFIX = '?=';

export type ModernRequestMeta = {
  protocolVersion?: string;
  clientName?: string;
  clientCapabilities?: Record<string, unknown>;
};

export type ModernValidationFailure =
  | { kind: 'invalid_meta'; message: string }
  | { kind: 'header_mismatch'; message: string };

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Extract modern `2026-07-28` request metadata from `params._meta`. */
export function extractModernMeta(params: unknown): ModernRequestMeta {
  if (!isPlainObject(params)) return {};
  const meta = params['_meta'];
  if (!isPlainObject(meta)) return {};
  const protocolVersion =
    typeof meta[META_PROTOCOL_VERSION] === 'string' ? meta[META_PROTOCOL_VERSION] : undefined;
  const rawClientInfo = meta[META_CLIENT_INFO];
  const clientName =
    isPlainObject(rawClientInfo) && typeof rawClientInfo['name'] === 'string'
      ? rawClientInfo['name']
      : undefined;
  const rawCapabilities = meta[META_CLIENT_CAPABILITIES];
  const clientCapabilities = isPlainObject(rawCapabilities) ? rawCapabilities : undefined;
  return {
    ...(protocolVersion !== undefined ? { protocolVersion } : {}),
    ...(clientName !== undefined ? { clientName } : {}),
    ...(clientCapabilities !== undefined ? { clientCapabilities } : {}),
  };
}

/**
 * Decode an `Mcp-Name` or `Mcp-Param-*` header value per SEP-2243.
 * Returns `null` when the header contains invalid characters or malformed Base64.
 */
export function decodeMcpHeaderValue(raw: string): string | null {
  if (!VALID_HEADER_CHARS.test(raw)) return null;
  if (raw.startsWith(BASE64_SENTINEL_PREFIX) && raw.endsWith(BASE64_SENTINEL_SUFFIX)) {
    if (raw.length < BASE64_SENTINEL_PREFIX.length + BASE64_SENTINEL_SUFFIX.length) {
      return null;
    }
    const encoded = raw.slice(BASE64_SENTINEL_PREFIX.length, -BASE64_SENTINEL_SUFFIX.length);
    if (!/^[A-Za-z0-9+/]*={0,2}$/.test(encoded) || encoded.length % 4 !== 0) {
      return null;
    }
    try {
      const binary = atob(encoded);
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i += 1) {
        bytes[i] = binary.charCodeAt(i);
      }
      return new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(bytes);
    } catch {
      return null;
    }
  }
  return raw;
}

/**
 * Validate SEP-2243 standard and custom HTTP headers for a `2026-07-28` request.
 * Returns `null` when all headers match the JSON-RPC body, or a `HeaderValidationFailure`.
 */
export function validateModernHeaders(options: {
  request: Request;
  method: string;
  params: unknown;
  meta: ModernRequestMeta;
  toolsWithPathHeader: Readonly<Record<string, true>>;
}): ModernValidationFailure | null {
  const { request, method, params, meta, toolsWithPathHeader } = options;

  if (!isPlainObject(params) || !isPlainObject(params['_meta'])) {
    return { kind: 'invalid_meta', message: 'Missing required params._meta object.' };
  }
  if (!meta.protocolVersion) {
    return {
      kind: 'invalid_meta',
      message: `Missing required params._meta["${META_PROTOCOL_VERSION}"] field.`,
    };
  }
  if (!meta.clientCapabilities) {
    return {
      kind: 'invalid_meta',
      message: `Missing required params._meta["${META_CLIENT_CAPABILITIES}"] field.`,
    };
  }

  const versionHeader = request.headers.get('MCP-Protocol-Version')?.trim();
  if (!versionHeader) {
    return { kind: 'header_mismatch', message: 'Missing required MCP-Protocol-Version header.' };
  }
  if (versionHeader !== meta.protocolVersion) {
    return {
      kind: 'header_mismatch',
      message: `Header mismatch: MCP-Protocol-Version "${versionHeader}" does not match params._meta "${meta.protocolVersion}".`,
    };
  }

  const methodHeader = request.headers.get('Mcp-Method')?.trim();
  if (!methodHeader) {
    return { kind: 'header_mismatch', message: 'Missing required Mcp-Method header.' };
  }
  if (methodHeader !== method) {
    return {
      kind: 'header_mismatch',
      message: `Header mismatch: Mcp-Method "${methodHeader}" does not match body method "${method}".`,
    };
  }

  return (
    validateMcpNameHeader({ request, method, params, required: true }) ??
    validateMcpParamPathHeader({ request, method, params, toolsWithPathHeader, required: true })
  );
}

/**
 * Validate whichever SEP-2243 `Mcp-Method`, `Mcp-Name`, and `Mcp-Param-Path`
 * headers are present on a legacy or version-omitted request. Absent headers
 * remain valid for compatibility with clients that do not send them.
 */
export function validatePresentMcpHeaders(options: {
  request: Request;
  method: string;
  params: unknown;
  toolsWithPathHeader: Readonly<Record<string, true>>;
}): ModernValidationFailure | null {
  const { request, method, params, toolsWithPathHeader } = options;

  const methodHeader = request.headers.get('Mcp-Method');
  if (methodHeader !== null && methodHeader.trim() !== method) {
    return {
      kind: 'header_mismatch',
      message: `Header mismatch: Mcp-Method "${methodHeader.trim()}" does not match body method "${method}".`,
    };
  }

  return (
    validateMcpNameHeader({ request, method, params, required: false }) ??
    validateMcpParamPathHeader({ request, method, params, toolsWithPathHeader, required: false })
  );
}

function validateMcpNameHeader(options: {
  request: Request;
  method: string;
  params: unknown;
  required: boolean;
}): ModernValidationFailure | null {
  const { request, method, params, required } = options;
  const rawNameHeader = request.headers.get('Mcp-Name');
  const expectedName = expectedMcpName(method, params, required);

  if (rawNameHeader === null) {
    if (required && expectedName !== undefined) {
      return {
        kind: 'header_mismatch',
        message: `Missing required Mcp-Name header for "${method}".`,
      };
    }
    return null;
  }
  if (expectedName === undefined) {
    return {
      kind: 'header_mismatch',
      message: `Header mismatch: Mcp-Name must be omitted for "${method}" when the body has no corresponding name.`,
    };
  }
  const decodedName = decodeMcpHeaderValue(rawNameHeader);
  if (decodedName === null || decodedName !== expectedName) {
    return {
      kind: 'header_mismatch',
      message: `Header mismatch: Mcp-Name does not match body value "${expectedName}".`,
    };
  }
  return null;
}

function validateMcpParamPathHeader(options: {
  request: Request;
  method: string;
  params: unknown;
  toolsWithPathHeader: Readonly<Record<string, true>>;
  required: boolean;
}): ModernValidationFailure | null {
  const { request, method, params, toolsWithPathHeader, required } = options;
  const rawParamHeader = request.headers.get('Mcp-Param-Path');
  const expectedName = expectedMcpName(method, params, required);
  const annotated =
    method === 'tools/call' &&
    expectedName !== undefined &&
    Object.prototype.hasOwnProperty.call(toolsWithPathHeader, expectedName);
  const pathArg =
    annotated && isPlainObject(params) && isPlainObject(params['arguments'])
      ? params['arguments']['path']
      : undefined;

  if (typeof pathArg === 'string') {
    if (rawParamHeader === null) {
      if (required) {
        return {
          kind: 'header_mismatch',
          message: 'Missing required Mcp-Param-Path header for annotated "path" argument.',
        };
      }
      return null;
    }
    const decodedPath = decodeMcpHeaderValue(rawParamHeader);
    if (decodedPath === null || decodedPath !== pathArg) {
      return {
        kind: 'header_mismatch',
        message: 'Header mismatch: Mcp-Param-Path does not match body arguments.path.',
      };
    }
    return null;
  }

  if (rawParamHeader !== null) {
    return {
      kind: 'header_mismatch',
      message:
        'Header mismatch: Mcp-Param-Path must be omitted when the request has no annotated string "path" argument.',
    };
  }
  return null;
}

function expectedMcpName(method: string, params: unknown, isModern: boolean): string | undefined {
  if (!isPlainObject(params)) return undefined;
  if (method === 'tools/call' || method === 'prompts/get') {
    return typeof params['name'] === 'string' ? params['name'] : undefined;
  }
  if (method === 'resources/read') {
    return typeof params['uri'] === 'string' ? params['uri'] : undefined;
  }
  if (
    method === 'tasks/get' ||
    (!isModern && method === 'tasks/result') ||
    method === 'tasks/update' ||
    method === 'tasks/cancel'
  ) {
    return typeof params['taskId'] === 'string' ? params['taskId'] : undefined;
  }
  return undefined;
}

function isLocalhostHostname(hostname: string): boolean {
  const normalized = hostname.toLowerCase();
  return (
    normalized === 'localhost' ||
    normalized === '127.0.0.1' ||
    normalized === '[::1]' ||
    normalized === '::1'
  );
}

function extractHostHeaderHostname(hostHeader: string): string | null {
  const trimmed = hostHeader.trim();
  // RFC 9110 §7.2: Host is `uri-host [ ":" port ]` only — reject userinfo,
  // path, query, fragment, backslash, or whitespace.
  if (!trimmed || /[\s@/?#\\]/.test(trimmed)) return null;
  try {
    const parsed = new URL(`http://${trimmed}`);
    if (
      parsed.username !== '' ||
      parsed.password !== '' ||
      parsed.pathname !== '/' ||
      parsed.search !== '' ||
      parsed.hash !== ''
    ) {
      return null;
    }
    return parsed.hostname.toLowerCase();
  } catch {
    return null;
  }
}

/**
 * Validate `Host` and `Origin` headers to prevent DNS rebinding attacks per
 * MCP Streamable HTTP Transport § Security & Endpoint.
 *
 * `expectedHostname` (from deployment config, e.g. `'mcp.kiloapps.io'` in prod
 * or `'localhost'` in dev) avoids trusting a `request.url` synthesized from the
 * attacker's `Host` header. When omitted, any cleartext `http:` request is also
 * treated as a localhost server so a rebound `http://attacker.example:8815/mcp`
 * request with `Host: attacker.example` is rejected with HTTP 403.
 */
export function validateOriginAndHost(request: Request, expectedHostname?: string): string | null {
  const url = new URL(request.url);
  const normalizedExpected = expectedHostname?.trim().toLowerCase();
  const servingLocalhost =
    normalizedExpected !== undefined
      ? isLocalhostHostname(normalizedExpected)
      : url.protocol === 'http:' || isLocalhostHostname(url.hostname);

  const effectiveHost =
    request.headers.get('Host') !== null
      ? extractHostHeaderHostname(request.headers.get('Host') ?? '')
      : url.hostname.toLowerCase();
  if (effectiveHost === null) {
    return 'Invalid Host header.';
  }
  const rawOrigin = request.headers.get('Origin');
  if (servingLocalhost) {
    // Browsers always attach Origin on POST requests, so DNS rebinding is
    // enforced whenever Origin is present (both Host and Origin must be
    // localhost). Non-browser dev callers (Docker host.docker.internal, LAN
    // mobile devices, cloudflared tunnels) omit Origin and pass when Host
    // matches the request URL.
    const allowedDevHost =
      isLocalhostHostname(effectiveHost) ||
      (rawOrigin === null && effectiveHost === url.hostname.toLowerCase());
    if (!allowedDevHost) {
      return 'Forbidden Host header for localhost MCP server.';
    }
  } else {
    const allowedHostname = normalizedExpected ?? url.hostname.toLowerCase();
    if (effectiveHost !== allowedHostname) {
      return 'Host header does not match target MCP server.';
    }
  }

  if (rawOrigin !== null) {
    const trimmedOrigin = rawOrigin.trim();
    if (!trimmedOrigin || trimmedOrigin.toLowerCase() === 'null') {
      return 'Forbidden Origin header.';
    }
    let parsedOrigin: URL;
    try {
      parsedOrigin = new URL(trimmedOrigin);
    } catch {
      return 'Invalid Origin header.';
    }
    const originIsLocalhost = isLocalhostHostname(parsedOrigin.hostname);
    if (servingLocalhost) {
      if (
        (parsedOrigin.protocol !== 'http:' && parsedOrigin.protocol !== 'https:') ||
        !originIsLocalhost
      ) {
        return 'Forbidden cross-origin request to localhost MCP server.';
      }
    } else if (
      url.protocol === 'https:' &&
      parsedOrigin.protocol === 'http:' &&
      !originIsLocalhost
    ) {
      // Reject remote cleartext HTTP origins while permitting HTTPS, localhost dev
      // tools, and browser-extension/desktop-webview schemes (e.g. chrome-extension:,
      // vscode-webview:, tauri:) on bearer-authenticated HTTPS Workers.
      return 'Forbidden insecure Origin for HTTPS MCP server.';
    }
  }

  return null;
}

/**
 * Wrap a successful result for `2026-07-28` with `resultType: "complete"` and
 * `_meta["io.modelcontextprotocol/serverInfo"]`. Legacy results pass through unchanged.
 */
export function wrapResultForVersion(
  result: Record<string, unknown>,
  isModern: boolean,
  serverInfo: Record<string, unknown>
): Record<string, unknown> {
  if (!isModern) return result;
  const existingMeta = isPlainObject(result['_meta']) ? result['_meta'] : {};
  return {
    resultType: 'complete',
    ...result,
    _meta: {
      ...existingMeta,
      [META_SERVER_INFO]: serverInfo,
    },
  };
}
