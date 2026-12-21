import { NextResponse } from 'next/server';
import type { EnkryptGuardrailVerdict } from '@kilocode/web-shared/lib/ai-gateway/enkrypt-guardrail/detect';
import type { EnkryptUnavailableReason } from '@kilocode/web-shared/lib/ai-gateway/enkrypt-guardrail/report';
import type { GatewayChatApiKind } from '@kilocode/web-shared/lib/ai-gateway/providers/types';
import { APP_URL } from '@kilocode/web-shared/lib/constants';
import { ProxyErrorType } from '@kilocode/web-shared/lib/proxy-error-types';

const UNAVAILABLE_MESSAGES: Record<EnkryptUnavailableReason, string> = {
  transient:
    "Your organization's Enkrypt AI guardrail could not check this request, so it was not sent. Please retry.",
  timeout:
    "Your organization's Enkrypt AI guardrail did not finish checking this request in time, so it was not sent. Longer conversations take longer to check: compact or prune earlier conversation history, or start a new session, then retry.",
  failed:
    "Your organization's Enkrypt AI guardrail could not check this request, so it was not sent. Try again later.",
};

type GuardrailError = {
  message: string;
  openAiType: string;
  openAiCode: string;
  anthropicType: string;
  /** Google's canonical error status, such as `INVALID_ARGUMENT`. */
  googleStatus: string;
  errorType: ProxyErrorType;
};

/** A verdict that rejects: the request is not sent. */
type EnkryptRejectingVerdict = Extract<
  EnkryptGuardrailVerdict,
  { action: 'block' | 'unavailable' }
>;

type GuardrailRejection = {
  error: GuardrailError;
  status: number;
  headers: Record<string, string>;
};

const REVERT_GUIDANCE =
  ' To change it, use Revert to here under your message (or /undo in the TUI).';

/**
 * A block is final, so clients are told not to retry, and an unavailable guardrail is retried
 * automatically only after a transient failure. A blocked request stays in the conversation, so the
 * message points at the client's revert affordance, which is how the user edits it and sends a
 * different one.
 */
function guardrailRejection(verdict: EnkryptRejectingVerdict): GuardrailRejection {
  if (verdict.action === 'block') {
    return {
      error: {
        message: `${verdict.message}${REVERT_GUIDANCE}`,
        openAiType: 'invalid_request_error',
        openAiCode: ProxyErrorType.guardrail_blocked,
        anthropicType: 'invalid_request_error',
        googleStatus: 'INVALID_ARGUMENT',
        errorType: ProxyErrorType.guardrail_blocked,
      },
      status: 400,
      headers: { 'x-should-retry': 'false' },
    };
  }
  return {
    error: {
      message: UNAVAILABLE_MESSAGES[verdict.reason],
      openAiType: 'server_error',
      openAiCode: ProxyErrorType.guardrail_unavailable,
      anthropicType: 'api_error',
      googleStatus: 'UNAVAILABLE',
      errorType: ProxyErrorType.guardrail_unavailable,
    },
    status: 503,
    headers:
      verdict.reason === 'transient' ? { 'retry-after': '1' } : { 'x-should-retry': 'false' },
  };
}

/**
 * Error bodies in each API's native shape, so the OpenAI, OpenRouter, Anthropic, and Google SDKs
 * read `error.message` as the displayed reason.
 */
function apiErrorBody(kind: GatewayChatApiKind, error: GuardrailError, status: number) {
  if (kind === 'generate_content') {
    return {
      error: { code: status, message: error.message, status: error.googleStatus },
      error_type: error.errorType,
    };
  }
  if (kind === 'messages') {
    return {
      type: 'error',
      error: { type: error.anthropicType, message: error.message },
      error_type: error.errorType,
    };
  }
  return {
    error: {
      message: error.message,
      type: error.openAiType,
      code: error.openAiCode,
      param: null,
    },
    error_type: error.errorType,
  };
}

function rejectionJson(kind: GatewayChatApiKind, rejection: GuardrailRejection): NextResponse {
  return NextResponse.json(apiErrorBody(kind, rejection.error, rejection.status), {
    status: rejection.status,
    headers: rejection.headers,
  });
}

/**
 * Uses the body shape of `usageLimitExceededResponse`, which Kilo clients render as a low-credit
 * prompt, but without its advice to switch to a free model: free models are scanned too.
 */
export function enkryptOrganizationCreditsRequiredResponse(
  organizationId: string,
  balance: number
): NextResponse {
  return NextResponse.json(
    {
      error: {
        title: 'Organization Credits Required',
        message:
          'Your organization needs credits to run Enkrypt guardrails, including on free models and BYOK requests. Ask an organization owner to add credits.',
        balance,
        buyCreditsUrl: `${APP_URL}/organizations/${organizationId}`,
      },
      error_type: ProxyErrorType.usage_limit_exceeded,
    },
    { status: 402 }
  );
}

/** Maps an input guardrail verdict to the gateway's rejection, or null to send the request upstream. */
export function enkryptGuardrailRejectionResponse(
  kind: GatewayChatApiKind,
  verdict: EnkryptGuardrailVerdict
): NextResponse | null {
  if (verdict.action === 'skip' || verdict.action === 'allow' || verdict.action === 'fail_open') {
    return null;
  }
  return rejectionJson(kind, guardrailRejection(verdict));
}
