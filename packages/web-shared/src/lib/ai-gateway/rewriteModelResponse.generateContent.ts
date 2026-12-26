import { getOutputHeaders } from '@kilocode/web-shared/lib/ai-gateway/upstream-response-headers';
import { isJsonResponseBody } from '@kilocode/web-shared/lib/ai-gateway/processUsage.shared';
import { reportedModelId } from '@kilocode/web-shared/lib/ai-gateway/reported-model';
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
  modelVersion?: string;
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
  if (body.modelVersion !== undefined) {
    body.modelVersion = reportedModelId(usageContext.requested_model, body.modelVersion);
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

  if (isJsonResponseBody(headers.get('content-type'), usageContext.isStreaming)) {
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
    onEvent(_event, { send, captureGenerationId }, parsed) {
      const json = parsed as GenerateContentBody;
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
