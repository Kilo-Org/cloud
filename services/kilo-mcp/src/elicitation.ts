export type ServerInfoLike = {
  readonly name: string;
  readonly version: string;
  readonly title?: string;
  readonly description?: string;
  readonly websiteUrl?: string;
  readonly icons?: readonly {
    readonly src: string;
    readonly mimeType?: string;
    readonly sizes?: readonly string[];
  }[];
};

/**
 * MCP URL-Mode Elicitation (SEP-1036) & Multi-Round-Trip Requests (SEP-2585).
 *
 * When a client advertises `elicitation.url` in its capabilities:
 * - On `2026-07-28` (`isModern`), `call_protected` returns an MRTR
 *   `resultType: "needsInput"` envelope with an `elicitation/create` (`mode: "url"`)
 *   sub-request plus a `continueWith` descriptor for `submit_otp`.
 * - On `2025-11-25`, `call_protected` (and unprivileged guarded `call`) returns
 *   JSON-RPC error `-32042` (`URLElicitationRequiredError`) with `data.elicitations`.
 * - Clients without `elicitation.url` keep the existing `otp_required` / `isError: true`
 *   tool-result flow with zero breaking changes.
 */

export const URL_ELICITATION_REQUIRED_ERROR_CODE = -32042;

export type UrlElicitationItem = {
  mode: 'url';
  elicitationId: string;
  url: string;
  message: string;
};

export type UrlElicitationErrorData = {
  elicitations: UrlElicitationItem[];
};

export type MrtrNeedsInputResult = {
  resultType: 'needsInput';
  serverInfo: ServerInfoLike;
  requests: Array<{
    id: string;
    method: 'elicitation/create';
    params: UrlElicitationItem;
  }>;
  continueWith: {
    tool: 'submit_otp';
    request_id: string;
    expires_at: string;
  };
};

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * True when client capabilities declare `elicitation.url` (SEP-1036).
 */
export function supportsUrlElicitation(clientCapabilities: unknown): boolean {
  if (!isPlainObject(clientCapabilities)) return false;
  const elicitation = clientCapabilities['elicitation'];
  if (!isPlainObject(elicitation)) return false;
  return isPlainObject(elicitation['url']);
}

/**
 * Build the approval URL for a pending protected request or MCP admin reconnect.
 */
export function protectedRequestApprovalUrl(webBaseUrl: string, requestId: string): string {
  const base = webBaseUrl.replace(/\/+$/, '');
  return `${base}/mcp/protected-requests/${encodeURIComponent(requestId)}`;
}

export function adminReconnectUrl(webBaseUrl: string): string {
  const base = webBaseUrl.replace(/\/+$/, '');
  return `${base}/settings/mcp`;
}

export function buildUrlElicitationErrorData(item: UrlElicitationItem): UrlElicitationErrorData {
  return { elicitations: [item] };
}

export function buildProtectedCallNeedsInputResult(options: {
  requestId: string;
  expiresAt: string;
  path: string;
  webBaseUrl: string;
  serverInfo: ServerInfoLike;
}): MrtrNeedsInputResult {
  const item: UrlElicitationItem = {
    mode: 'url',
    elicitationId: options.requestId,
    url: protectedRequestApprovalUrl(options.webBaseUrl, options.requestId),
    message: `Approve admin or debug call "${options.path}" in your browser, or call submit_otp with request_id "${options.requestId}" and your authenticator code before ${options.expiresAt}.`,
  };
  return {
    resultType: 'needsInput',
    serverInfo: options.serverInfo,
    requests: [
      {
        id: options.requestId,
        method: 'elicitation/create',
        params: item,
      },
    ],
    continueWith: {
      tool: 'submit_otp',
      request_id: options.requestId,
      expires_at: options.expiresAt,
    },
  };
}
