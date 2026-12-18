import { getOutputHeaders } from '@kilocode/web-shared/lib/ai-gateway/upstream-response-headers';
import { isModelRewriteExempt } from '@kilocode/web-shared/lib/ai-gateway/model-rewrite-exempt';
import {
  getGenerateContentTokens,
  type GenerateContentTokenCounts,
} from '@kilocode/web-shared/lib/ai-gateway/processUsage.generateContent';
import {
  rewriteJsonResponse,
  rewriteSseStream,
  rewriteResponseMetadata,
  rewriteUsageFromTokens,
  type ResponseIdRewrite,
  type ResponseMetadata,
  type ResponseUsage,
  type ResponseUsageContext,
  type RewriteResponseParams,
} from '@kilocode/web-shared/lib/ai-gateway/rewriteModelResponse.shared';

type GenerateContentBody = ResponseMetadata & {
  responseId?: unknown;
  modelVersion?: unknown;
  usageMetadata?: ResponseUsage & GenerateContentTokenCounts;
  error?: unknown;
};

function rewriteGenerateContentResponseId(body: GenerateContentBody, ids: ResponseIdRewrite) {
  if (typeof body.responseId !== 'string' || body.responseId === '') return;
  ids.onUpstreamId(body.responseId);
  body.responseId = ids.usageId;
}

function rewriteGenerateContentBody(
  body: GenerateContentBody,
  usageContext: ResponseUsageContext,
  responseIds: ResponseIdRewrite
) {
  if (body.usageMetadata) {
    rewriteUsageFromTokens({
      usage: body.usageMetadata,
      context: usageContext,
      providerMetadata: undefined,
      tokens: getGenerateContentTokens(body.usageMetadata),
      preferVercelCost: false,
    });
  }
  if (body.modelVersion !== undefined && !isModelRewriteExempt(usageContext.requested_model)) {
    body.modelVersion = usageContext.requested_model;
  }
  rewriteResponseMetadata(body, usageContext);
  rewriteGenerateContentResponseId(body, responseIds);
}

export async function rewriteModelResponse_GenerateContent(params: RewriteResponseParams) {
  const {
    response,
    usageContext,
    responseIds,
    capture,
    reasoningEffort,
    vercelRequestId,
    streamObserver,
  } = params;
  const headers = getOutputHeaders(response);

  if (headers.get('content-type')?.includes('application/json')) {
    return rewriteJsonResponse<GenerateContentBody>({
      response,
      headers,
      vercelRequestId,
      capture,
      reasoningEffort,
      mutate: json => {
        if (typeof json.responseId === 'string' && json.responseId) {
          capture?.setGenerationId(json.responseId);
        }
        rewriteGenerateContentBody(json, usageContext, responseIds);
      },
    });
  }

  return rewriteSseStream({
    responseParams: params,
    headers,
    kind: 'generate_content',
    // Gemini streams end at EOF or an error event; they have no [DONE] sentinel.
    acceptsDone: false,
    onEvent({ data }, { send, captureGenerationId }) {
      const json = JSON.parse(data) as GenerateContentBody;
      if (json.error != null) streamObserver?.onError(json.error);
      if (typeof json.responseId === 'string') captureGenerationId(json.responseId);
      rewriteGenerateContentBody(json, usageContext, responseIds);
      send(json);
      return json.error != null ? 'error' : undefined;
    },
    makeReadError: ({ message, errorType }) => ({
      error: { code: 503, message, status: 'UNAVAILABLE', error_type: errorType },
    }),
  });
}
