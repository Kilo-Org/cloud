import { after } from 'next/server';
import { captureMessage } from '@sentry/nextjs';
import { errorExceptInTest } from '@kilocode/web-shared/lib/utils.server';
import { isRecord } from '@kilocode/web-shared/lib/ai-gateway/providers/json-schema-traversal';
import { redactSecretValues } from '@kilocode/web-shared/lib/observability/sentry-secret-patterns';
import { parseJson } from '@kilocode/web-shared/lib/ai-gateway/processUsage.shared';

/**
 * Field names, never values, of the request as sent upstream, so rejections
 * such as "unknown field" can be attributed from logs alone.
 */
function describeRequestFields(request: unknown): Record<string, string> {
  if (!isRecord(request)) {
    return {};
  }
  const fields: Record<string, string> = {
    requestFields: Object.keys(request).sort().join(',').slice(0, 512),
  };
  if (Array.isArray(request.messages)) {
    const messageFields = new Set(
      request.messages.filter(isRecord).flatMap(message => Object.keys(message))
    );
    fields.messageFields = [...messageFields].sort().join(',').slice(0, 512);
  }
  if (Array.isArray(request.input)) {
    const itemFields = new Map<string, Set<string>>();
    const contentPartTypes = new Set<string>();
    for (const item of request.input) {
      const type =
        typeof item === 'string'
          ? 'string'
          : isRecord(item) && typeof item.type === 'string'
            ? item.type
            : isRecord(item) && 'role' in item
              ? 'message'
              : 'unknown';
      let keys = itemFields.get(type);
      if (!keys) {
        keys = new Set<string>();
        itemFields.set(type, keys);
      }
      if (!isRecord(item)) continue;
      for (const key of Object.keys(item)) keys.add(key);
      if (type === 'message' && Array.isArray(item.content)) {
        for (const part of item.content) {
          if (isRecord(part) && typeof part.type === 'string') {
            contentPartTypes.add(part.type);
          }
        }
      }
    }
    const itemTypes = [...itemFields.keys()].sort().slice(0, 12);
    fields.inputItemTypes = itemTypes.join(',').slice(0, 512);
    fields.inputItemFields = itemTypes
      .map(type => `${type}:${[...(itemFields.get(type) ?? [])].sort().join(',')}`)
      .join(';')
      .slice(0, 512);
    fields.inputContentPartTypes = [...contentPartTypes].sort().join(',').slice(0, 512);
  }
  return fields;
}

const ERROR_BODY_DIAGNOSTIC_LIMIT = 16 * 1024;
const UPSTREAM_ERROR_FIELD_LIMIT = 512;

// The error fields that the common provider error schemas (OpenAI, Anthropic,
// OpenRouter, Google) carry as short identifiers. Free-text fields such as the
// message are left out: an upstream can echo request input or a credential there.
const UPSTREAM_ERROR_FIELDS = {
  type: 'upstreamErrorType',
  code: 'upstreamErrorCode',
  param: 'upstreamErrorParam',
  status: 'upstreamErrorStatus',
} as const;

function describeUpstreamError(responseText: string): Record<string, string> {
  const parsed = parseJson(responseText);
  if (!('value' in parsed) || !isRecord(parsed.value) || !isRecord(parsed.value.error)) {
    return {};
  }
  const error = parsed.value.error;
  const fields: Record<string, string> = {};
  for (const [field, name] of Object.entries(UPSTREAM_ERROR_FIELDS)) {
    const value = error[field];
    if (typeof value === 'string' || typeof value === 'number') {
      fields[name] = String(value).slice(0, UPSTREAM_ERROR_FIELD_LIMIT);
    }
  }
  // OpenRouter names the provider that failed behind its router.
  const providerName = isRecord(error.metadata) ? error.metadata.provider_name : undefined;
  if (typeof providerName === 'string') {
    fields.upstreamProviderName = providerName.slice(0, UPSTREAM_ERROR_FIELD_LIMIT);
  }
  return fields;
}

// An upstream error body can be very large, so only the prefix the diagnostics
// use is read and the rest of the stream is cancelled.
async function readTextPrefix(response: Response, maxLength: number): Promise<string> {
  if (!response.body) return '';
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let text = '';
  try {
    while (text.length < maxLength) {
      const { done, value } = await reader.read();
      if (done) return text + decoder.decode();
      text += decoder.decode(value, { stream: true });
    }
    return text;
  } finally {
    // Not awaited: the cancel of one branch of a cloned body settles only when
    // the other branch, which the caller still owns, is consumed or cancelled.
    void reader.cancel().catch(() => undefined);
  }
}

export async function captureProxyError(params: {
  errorMessage: string;
  user: { id: string };
  request: unknown;
  response: Response;
  organizationId: string | undefined;
  model: string;
  gatewayModel?: string;
  byokProviderIds?: ReadonlyArray<string> | null;
  trackInSentry: boolean;
}) {
  const {
    errorMessage,
    user,
    request,
    response,
    organizationId,
    model,
    gatewayModel,
    byokProviderIds,
    trackInSentry,
  } = params;
  after(
    (async () => {
      const extraErrorData: Record<string, string | number> = {
        kiloUserId: user.id,
        model,
        ...(gatewayModel && gatewayModel !== model ? { gatewayModel } : {}),
        ...(byokProviderIds && byokProviderIds.length > 0
          ? { byokProviderIds: byokProviderIds.join(',') }
          : {}),
        status: response.status,
        statusText: response.statusText,
        responseContentType: response.headers.get('content-type') || '',
        ...(organizationId && { organizationId }),
        ...describeRequestFields(request),
      };

      // Only the length of the body and allowlisted error fields go to Sentry.
      // The server log also gets a redacted prefix of the body.
      let logOnlyFields: Record<string, string> = {};
      try {
        const responseText = await readTextPrefix(response.clone(), ERROR_BODY_DIAGNOSTIC_LIMIT);
        extraErrorData.responseBodyReadLength = responseText.length;
        Object.assign(
          extraErrorData,
          describeUpstreamError(responseText.slice(0, ERROR_BODY_DIAGNOSTIC_LIMIT))
        );
        logOnlyFields = { first4kOfResponse: redactSecretValues(responseText, 4096) };
      } catch {
        // ignore errors when already handling errors...
      }

      errorExceptInTest(errorMessage, { ...extraErrorData, ...logOnlyFields });
      if (trackInSentry) {
        captureMessage(errorMessage, {
          level: 'error',
          extra: extraErrorData,
          tags: { source: 'openrouter-proxy' },
          user: { id: user.id },
        });
      }
    })()
  );
}
