import { isBlockedAccount } from '@kilocode/app-shared/auth';
import { api_request_log_2, kilocode_users, type User } from '@kilocode/db/schema';
import { eq } from 'drizzle-orm';
import {
  createToolCallArgumentErrorAccumulator,
  detectToolCallArgumentErrors,
  type ToolCallArgumentErrorAccumulator,
} from '@kilocode/web-shared/lib/ai-gateway/api-request-log-errors';
import { redactApiRequestLogRequest } from '@kilocode/web-shared/lib/ai-gateway/api-request-log-redaction';
import type { GatewayRequest } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/types';
import { getReasoningEffort } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/request-helpers';
import type {
  ProviderType,
  ProviderResponseTransforms,
} from '@kilocode/web-shared/lib/ai-gateway/providers/types';
import { getDynamicRequestLoggingMode } from '@kilocode/web-shared/lib/ai-gateway/request-logging-opt-ins';
import { stripNulBytesInPlace } from '@kilocode/web-shared/lib/ai-gateway/processUsage';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { logExceptInTest } from '@kilocode/web-shared/lib/utils.server';
import { sanitizedErrorDiagnostics } from '@kilocode/web-shared/lib/r2/error-diagnostics';
import {
  apiRequestLogBlobKey,
  deleteApiRequestLogBlobs,
  uploadApiRequestLogBlob,
  type EnkryptRequestLog,
} from '@kilocode/web-shared/lib/r2/api-request-log';
import { after, type NextResponse } from 'next/server';
import {
  MAX_CAPTURED_RESPONSE_BYTES,
  type RequestLogCapture,
  type ResponseIdRewrite,
  type ResponseUsageContext,
  type StreamObserver,
} from '@kilocode/web-shared/lib/ai-gateway/rewriteModelResponse.shared';
import type { AiProviderMetadataCapture } from '@kilocode/web-shared/lib/r2/kilo-routing-decision';
import type { ChatGptSharingLimitCode } from '@kilocode/web-shared/lib/ai-gateway/openai-chatgpt/usage-limit';
import { rewriteModelResponse_ChatCompletions } from '@kilocode/web-shared/lib/ai-gateway/rewriteModelResponse.chatCompletions';
import { rewriteModelResponse_Messages } from '@kilocode/web-shared/lib/ai-gateway/rewriteModelResponse.messages';
import { rewriteModelResponse_Responses } from '@kilocode/web-shared/lib/ai-gateway/rewriteModelResponse.responses';
import { rewriteModelResponse_GenerateContent } from '@kilocode/web-shared/lib/ai-gateway/rewriteModelResponse.generateContent';

export type RequestLoggingParams = {
  /** The `microdollar_usage` id of the request, which is also the log row id. */
  usage_id: string;
  user: User | null;
  organization_id: string | null;
  session_id: string | null;
  vercel_request_id: string | null;
  request: GatewayRequest;
  enkrypt?: (captureResponse?: boolean) => Promise<EnkryptRequestLog[]>;
};

export type LogUnrewrittenResponseParams = {
  response: Response;
  model: string;
  logging: RequestLoggingParams;
  /** Merged into the logged `error`, e.g. to mark a response the gateway produced itself. */
  error: Record<string, string> | null;
};

export type RewriteModelResponseParams = {
  streamObserver?: StreamObserver;
  response: Response;
  model: string;
  providerId: ProviderType;
  kind: GatewayRequest['kind'];
  isFree: boolean;
  userByok: boolean;
  pricing: ResponseUsageContext['pricing'];
  logging: RequestLoggingParams;
  responseTransforms: ProviderResponseTransforms | null;
  providerMetadataCapture?: Pick<
    AiProviderMetadataCapture,
    'captureUpstreamId' | 'captureUpstreamErrorCode'
  >;
  onUsageLimit?: (code: ChatGptSharingLimitCode) => void;
  /** Only for the Cloud Agent runtime proxy caller; see `startFirstByteKeepAlive`. */
  keepAliveUntilFirstByte?: boolean;
};

type CapturedResponseBody =
  | { text: string; readError?: never }
  | { readError: string; text?: string };

async function isRequestLogAccountActive(userId: string): Promise<boolean> {
  const [account] = await db
    .select({
      blocked_at: kilocode_users.blocked_at,
      blocked_reason: kilocode_users.blocked_reason,
    })
    .from(kilocode_users)
    .where(eq(kilocode_users.id, userId))
    .limit(1);
  return account !== undefined && !isBlockedAccount(account);
}

async function createRequestLogCapture(
  response: Response,
  model: string,
  logging: RequestLoggingParams,
  extraError: Record<string, string> | null
): Promise<(RequestLogCapture & { setErrorCode(code: string): void }) | null> {
  const { usage_id, user, organization_id, session_id, request } = logging;
  const loggingMode = await getDynamicRequestLoggingMode({
    accountId: user?.id ?? null,
    organizationId: organization_id,
  });
  // Anonymous requests have neither an account nor an organization to opt in, so they never match.
  if (loggingMode === null || user === null) {
    if (logging.enkrypt) after(async () => void (await logging.enkrypt?.(false)));
    return null;
  }
  const status = response.status;
  let responseTruncated = false;
  let generationId: string | null = null;
  let responseFormat: 'unset' | 'sse' | 'json' = 'unset';
  let toolErrorAccumulator: ToolCallArgumentErrorAccumulator | null = null;

  let resolveCaptured: (result: CapturedResponseBody) => void = () => {};
  const captured = new Promise<CapturedResponseBody>(resolve => {
    resolveCaptured = resolve;
  });
  let isSettled = false;
  const settleOnce = (result: CapturedResponseBody) => {
    if (!isSettled) {
      isSettled = true;
      resolveCaptured(result);
    }
  };

  after(async () => {
    // Wait until the response pipeline has processed the response body. This
    // resolves when the response stream completes (or fails), which happens
    // before after() callbacks are awaited.
    const result = await captured;
    const responseText = 'text' in result ? result.text : undefined;
    const responseReadError = 'readError' in result ? result.readError : undefined;
    if (responseReadError !== undefined) {
      logExceptInTest(
        `[rewriteModelResponse] failed to read response body (user=${user?.id}, status=${status}, model=${model}): ${responseReadError}`
      );
    }
    try {
      const detectedErrors =
        responseText === undefined
          ? null
          : responseFormat === 'sse'
            ? (toolErrorAccumulator?.finalize() ?? null)
            : responseFormat === 'json' || responseTruncated
              ? null
              : detectToolCallArgumentErrors(responseText, request);
      const responseError =
        responseText !== undefined
          ? responseReadError !== undefined
            ? {
                ...(detectedErrors ?? {}),
                response_body_read_error: responseReadError,
              }
            : detectedErrors
          : { response_body_read_error: responseReadError };
      const detectedError =
        extraError === null ? responseError : { ...(responseError ?? {}), ...extraError };
      if (loggingMode === 'errors_only' && status < 400 && detectedError === null) {
        await logging.enkrypt?.(false);
        return;
      }
      // A request started before the account was blocked for deletion can finish
      // after the deletion handler's last sweep. Recheck the primary user row
      // before uploading so blocked/deleted accounts never regain a late log.
      if (!(await isRequestLogAccountActive(user.id))) {
        await logging.enkrypt?.(false);
        return;
      }
      const row = {
        id: usage_id,
        created_at: new Date().toISOString(),
        generation_id: generationId,
        kilo_user_id: user.id,
        organization_id,
        session_id,
        requested_model: model,
      };
      // The session ID comes from client headers and the generation ID from the upstream
      // response; Postgres text rejects NUL bytes. Stripping them, as microdollar_usage_metadata
      // does, keeps the session ID equal to the one stored there.
      stripNulBytesInPlace(row, []);
      const uploadError = await uploadApiRequestLogBlob(apiRequestLogBlobKey(row), {
        request: redactApiRequestLogRequest(request),
        response: responseText ?? null,
        response_truncated: responseTruncated,
        error: detectedError,
        enkrypt: await logging.enkrypt?.(),
      });
      if (uploadError !== null) {
        logExceptInTest(
          `[rewriteModelResponse] failed to upload api_request_log_2 blob to R2 (user=${user.id}, status=${status}, model=${model})`,
          uploadError
        );
        return;
      }
      // Recheck after the network upload so a block committed during the upload
      // cannot leave either a late row or its blob behind.
      if (!(await isRequestLogAccountActive(user.id))) {
        try {
          await deleteApiRequestLogBlobs([apiRequestLogBlobKey(row)]);
        } catch (deleteError) {
          logExceptInTest(
            '[rewriteModelResponse] failed to delete API request log blob after account status changed',
            sanitizedErrorDiagnostics(deleteError)
          );
        }
        return;
      }
      await db.insert(api_request_log_2).values(row);
      logExceptInTest('[rewriteModelResponse] Inserted into api_request_log_2', usage_id);
    } catch (e) {
      // A database error quotes the failed query with its parameters, so no error text is logged.
      logExceptInTest(
        `[rewriteModelResponse] failed to insert api_request_log_2 (user=${user.id}, status=${status}, model=${model})`,
        sanitizedErrorDiagnostics(e)
      );
    }
  });

  return {
    setErrorCode: code => {
      extraError = { ...extraError, error_code: code };
    },
    setGenerationId: id => {
      generationId ??= id;
    },
    setBody: text => settleOnce({ text }),
    onTruncated: () => {
      responseTruncated = true;
    },
    setReadError: (error, partialBody) =>
      settleOnce(
        partialBody !== undefined && partialBody.length > 0
          ? { text: partialBody, readError: String(error).substring(0, 4000) }
          : { readError: String(error).substring(0, 4000) }
      ),
    onSseStreamStart: () => {
      if (isSettled) return;
      if (responseFormat === 'unset') responseFormat = 'sse';
    },
    onSseEvent: event => {
      if (isSettled) return;
      if (responseFormat === 'unset') responseFormat = 'sse';
      (toolErrorAccumulator ??= createToolCallArgumentErrorAccumulator(request)).addEvent(event);
    },
    onSseParseError: () => {
      if (isSettled) return;
      if (responseFormat === 'unset') responseFormat = 'sse';
      (toolErrorAccumulator ??= createToolCallArgumentErrorAccumulator(request)).markParseError();
    },
    onJsonResponse: () => {
      if (isSettled) return;
      responseFormat = 'json';
    },
  };
}

async function readBoundedUnrewrittenText(
  response: Response,
  capture: RequestLogCapture
): Promise<string> {
  const body = response.body;
  if (!body) return '';
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let totalBytes = 0;
  let text = '';
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      const remaining = MAX_CAPTURED_RESPONSE_BYTES - totalBytes;
      if (value.byteLength > remaining) {
        // This branch is exclusively for logging. Never wait for its accounting peer.
        void reader.cancel().catch(() => undefined);
        capture.onTruncated?.();
        return text + decoder.decode(value.subarray(0, remaining), { stream: true });
      }
      totalBytes += value.byteLength;
      text += decoder.decode(value, { stream: true });
    }
    return text + decoder.decode();
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // The reader may already be released by cancellation.
    }
  }
}

/** For paths where the upstream response is not passed through rewriteModelResponse. */
export async function logUnrewrittenResponse({
  response,
  model,
  logging,
  error,
}: LogUnrewrittenResponseParams): Promise<void> {
  const capture = await createRequestLogCapture(response, model, logging, error);
  if (!capture) {
    // The replacement response is returned to the client; release the upstream body without
    // waiting, since cancelling a teed branch can remain pending until its sibling finishes.
    try {
      void response.body?.cancel().catch(() => undefined);
    } catch {
      // Cancellation only releases resources; a failure must not break the answer.
    }
    return;
  }
  try {
    capture.setBody(await readBoundedUnrewrittenText(response, capture));
  } catch (error) {
    capture.setReadError(error);
  }
}

export async function rewriteModelResponse({
  response,
  model,
  providerId,
  kind,
  isFree,
  userByok,
  pricing,
  logging,
  responseTransforms,
  providerMetadataCapture,
  onUsageLimit,
  streamObserver,
  keepAliveUntilFirstByte,
}: RewriteModelResponseParams): Promise<NextResponse> {
  const capture = await createRequestLogCapture(response, model, logging, null);
  const usageContext: ResponseUsageContext = {
    requested_model: model,
    provider: providerId,
    api_kind: kind,
    is_free: isFree,
    user_byok: userByok,
    pricing,
  };
  const responseIds: ResponseIdRewrite = {
    usageId: logging.usage_id,
    onUpstreamId: id => providerMetadataCapture?.captureUpstreamId(id),
  };

  console.debug('[rewriteModelResponse] rewriting response for %s', model);
  const { vercel_request_id: vercelRequestId } = logging;
  const reasoningEffort = getReasoningEffort(logging.request);
  if (kind === 'chat_completions') {
    return rewriteModelResponse_ChatCompletions({
      streamObserver,
      response,
      usageContext,
      responseIds,
      capture,
      reasoningEffort,
      vercelRequestId,
      responseTransforms,
      keepAliveUntilFirstByte,
    });
  }
  if (kind === 'responses') {
    return rewriteModelResponse_Responses({
      streamObserver,
      onUpstreamErrorCode: code => {
        onUsageLimit?.(code);
        providerMetadataCapture?.captureUpstreamErrorCode(code);
        capture?.setErrorCode(code);
      },
      response,
      usageContext,
      responseIds,
      capture,
      reasoningEffort,
      vercelRequestId,
      keepAliveUntilFirstByte,
    });
  }
  if (kind === 'generate_content') {
    return rewriteModelResponse_GenerateContent({
      streamObserver,
      response,
      usageContext,
      responseIds,
      capture,
      reasoningEffort,
      vercelRequestId,
      keepAliveUntilFirstByte,
    });
  }
  if (kind === 'messages') {
    return rewriteModelResponse_Messages({
      streamObserver,
      response,
      usageContext,
      responseIds,
      capture,
      reasoningEffort,
      vercelRequestId,
      keepAliveUntilFirstByte,
    });
  }

  const error = new Error(`implementation error: unrecognized API kind ${kind}`);
  capture?.setReadError(error);
  throw error;
}
