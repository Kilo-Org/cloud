/**
 * MCP Elicitation (SEP-1036) & Multi-Round-Trip Requests (SEP-2585).
 *
 * When a `2026-07-28` client advertises form-mode elicitation (`elicitation: {}`
 * or `elicitation: { form: {} }`) in `params._meta['io.modelcontextprotocol/clientCapabilities']`,
 * `call_protected` returns an MRTR `resultType: "needsInput"` envelope with an
 * `elicitation/create` (`mode: "form"`) sub-request collecting the 6-digit
 * authenticator code plus a `continueWith` descriptor naming `submit_otp` and
 * the recorded `request_id`.
 *
 * Clients on legacy protocol versions or without form-mode elicitation keep the
 * existing `otp_required` tool-result flow with zero breaking changes.
 */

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

export type FormElicitationParams = {
  mode: 'form';
  message: string;
  requestedSchema: {
    type: 'object';
    properties: {
      code: {
        type: 'string';
        title: string;
        description: string;
        minLength: number;
        maxLength: number;
        pattern: string;
      };
    };
    required: ['code'];
  };
};

export type MrtrNeedsInputResult = {
  resultType: 'needsInput';
  serverInfo: ServerInfoLike;
  requests: Array<{
    id: string;
    method: 'elicitation/create';
    params: FormElicitationParams;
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
 * True when client capabilities declare form-mode elicitation.
 * Per MCP 2025-11-25 / 2026-07-28, an empty `elicitation: {}` object implies
 * form-mode support, while `{ url: {} }` alone (without `form`) disables form mode.
 */
export function supportsFormElicitation(clientCapabilities: unknown): boolean {
  if (!isPlainObject(clientCapabilities)) return false;
  const elicitation = clientCapabilities['elicitation'];
  if (!isPlainObject(elicitation)) return false;
  if (isPlainObject(elicitation['form'])) return true;
  return Object.keys(elicitation).length === 0;
}

export function buildProtectedCallNeedsInputResult(options: {
  requestId: string;
  expiresAt: string;
  path: string;
  serverInfo: ServerInfoLike;
}): MrtrNeedsInputResult {
  return {
    resultType: 'needsInput',
    serverInfo: options.serverInfo,
    requests: [
      {
        id: options.requestId,
        method: 'elicitation/create',
        params: {
          mode: 'form',
          message: `Approval required for admin or debug call "${options.path}". Enter the 6-digit code from your authenticator app before ${options.expiresAt}.`,
          requestedSchema: {
            type: 'object',
            properties: {
              code: {
                type: 'string',
                title: 'Authenticator code',
                description: 'Current 6-digit code from your authenticator app.',
                minLength: 6,
                maxLength: 6,
                pattern: '^[0-9]{6}$',
              },
            },
            required: ['code'],
          },
        },
      },
    ],
    continueWith: {
      tool: 'submit_otp',
      request_id: options.requestId,
      expires_at: options.expiresAt,
    },
  };
}
