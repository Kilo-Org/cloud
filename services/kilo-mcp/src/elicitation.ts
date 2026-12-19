import { META_SERVER_INFO } from './protocol-2026';

/**
 * MCP 2026-07-28 Multi Round-Trip Requests (MRTR, SEP-2322) & Form Elicitation (SEP-1036).
 *
 * Round 1: When a `2026-07-28` client advertises form-mode elicitation (`elicitation: {}`
 * or `elicitation: { form: {} }`) in `params._meta['io.modelcontextprotocol/clientCapabilities']`,
 * `call_protected` records the pending request in `ProtectedRequestsStore` and returns an
 * `InputRequiredResult` (`resultType: "input_required"`) with `inputRequests.otp`
 * (`method: "elicitation/create"`, `mode: "form"`) and `requestState: <requestId>`.
 *
 * Round 2: The client prompts the user for their 6-digit authenticator code and retries
 * `tools/call` `call_protected` with `requestState` and `inputResponses.otp`. The server
 * runs the exact same live-admin check, `verifyOtpAndClaim`, and `executeProtectedCall`
 * pipeline as `submit_otp` and returns `resultType: "complete"`.
 *
 * Clients on legacy protocol versions or without form-mode elicitation keep the
 * existing `otp_required` + `submit_otp` flow with zero breaking changes.
 */

export const OTP_INPUT_REQUEST_KEY = 'otp';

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

export type InputRequiredResult = {
  resultType: 'input_required';
  inputRequests: {
    [OTP_INPUT_REQUEST_KEY]: {
      method: 'elicitation/create';
      params: FormElicitationParams;
    };
  };
  requestState: string;
  _meta: {
    [META_SERVER_INFO]: ServerInfoLike;
  };
};

export type ParsedOtpInputResponse =
  | { kind: 'accept'; code: string }
  | { kind: 'cancelled'; action: 'decline' | 'cancel' }
  | { kind: 'invalid'; message: string };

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

export function buildProtectedCallInputRequiredResult(options: {
  requestId: string;
  expiresAt: string;
  path: string;
  serverInfo: ServerInfoLike;
}): InputRequiredResult {
  return {
    resultType: 'input_required',
    inputRequests: {
      [OTP_INPUT_REQUEST_KEY]: {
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
    },
    requestState: options.requestId,
    _meta: {
      [META_SERVER_INFO]: options.serverInfo,
    },
  };
}

/** Parse `params.inputResponses.otp` from a 2026-07-28 MRTR continuation retry. */
export function parseOtpInputResponse(inputResponses: unknown): ParsedOtpInputResponse {
  if (!isPlainObject(inputResponses)) {
    return { kind: 'invalid', message: 'MRTR retry requires an inputResponses object.' };
  }
  const otp = inputResponses[OTP_INPUT_REQUEST_KEY];
  if (!isPlainObject(otp)) {
    return {
      kind: 'invalid',
      message: `MRTR retry is missing inputResponses.${OTP_INPUT_REQUEST_KEY}.`,
    };
  }
  const action = otp['action'];
  if (action === 'decline' || action === 'cancel') {
    return { kind: 'cancelled', action };
  }
  if (action !== 'accept') {
    return {
      kind: 'invalid',
      message: 'inputResponses.otp.action must be "accept", "decline", or "cancel".',
    };
  }
  const content = otp['content'];
  if (!isPlainObject(content) || typeof content['code'] !== 'string') {
    return {
      kind: 'invalid',
      message: 'inputResponses.otp.content.code must be a 6-digit authenticator code string.',
    };
  }
  return { kind: 'accept', code: content['code'] };
}
