import { createTimeoutSignal, withTimeoutSignal } from '@kilocode/worker-utils';
import { readBoundedBody } from '@kilocode/worker-utils/bounded-stream-reader';
import { canonicalizeApnsDeviceToken, isValidApnsDeviceToken } from './apns-device-token';
import { signApnsJwt, type ApnsCredentials } from './apns-live-activity';

const WIDGET_APNS_TIMEOUT_MS = 10_000;
const WIDGET_APNS_CONCURRENCY = 6;
const WIDGET_APNS_ERROR_BODY_MAX_BYTES = 4096;

function isPermanentTokenRejection(reason: unknown): boolean {
  return reason === 'BadDeviceToken' || reason === 'DeviceTokenNotForTopic';
}

async function bodyReportsPermanentTokenRejection(
  body: ReadableStream<unknown> | null,
  signal: AbortSignal
): Promise<boolean> {
  if (body === null) return false;
  const read = await readBoundedBody(body, WIDGET_APNS_ERROR_BODY_MAX_BYTES, { signal });
  if (!read.ok) return false;
  try {
    const parsed: unknown = JSON.parse(new TextDecoder().decode(read.bytes));
    if (parsed === null || typeof parsed !== 'object') return false;
    return isPermanentTokenRejection((parsed as { reason?: unknown }).reason);
  } catch {
    return false;
  }
}

/** WidgetKit pushes contain no product data: they only request an authenticated reload. */
export function buildWidgetApnsRequest(params: {
  token: string;
  credentials: ApnsCredentials;
  authorizationJwt: string;
}) {
  if (!isValidApnsDeviceToken(params.token)) {
    throw new Error('Invalid APNs device token');
  }
  return {
    url: `https://api.push.apple.com/3/device/${params.token}`,
    headers: {
      authorization: `bearer ${params.authorizationJwt}`,
      'apns-topic': `${params.credentials.topic}.push-type.widgets`,
      'apns-push-type': 'widgets',
      'apns-priority': '5',
      'apns-expiration': '0',
      'content-type': 'application/json',
    },
    body: JSON.stringify({ aps: { 'content-changed': true } }),
  };
}

export async function sendWidgetApns(params: {
  credentials: ApnsCredentials;
  tokens: readonly string[];
  isCurrent?: () => Promise<boolean>;
  onGone: (token: string) => Promise<void>;
  fetchFn?: typeof fetch;
}): Promise<void> {
  if (params.tokens.length === 0) return;
  const authorizationJwt = await signApnsJwt(params.credentials, Math.floor(Date.now() / 1000));
  const fetchImpl = params.fetchFn ?? fetch;
  let nextIndex = 0;
  let stopped = false;
  // One deadline for the whole batch, so serialized waves through the worker pool
  // cannot outlive the caller's refresh budget.
  const deadline = createTimeoutSignal(WIDGET_APNS_TIMEOUT_MS);
  try {
    const workers = Array.from(
      { length: Math.min(WIDGET_APNS_CONCURRENCY, params.tokens.length) },
      async () => {
        while (!stopped && !deadline.signal.aborted) {
          const index = nextIndex++;
          if (index >= params.tokens.length) return;
          const storedToken = params.tokens[index];
          if (storedToken === undefined) return;
          const token = canonicalizeApnsDeviceToken(storedToken);
          if (!isValidApnsDeviceToken(token)) {
            console.warn('Widget APNs hint skipped: malformed device token');
            try {
              await params.onGone(token);
            } catch {
              console.warn('Widget APNs hint failed');
            }
            continue;
          }
          if (params.isCurrent && !(await params.isCurrent())) {
            stopped = true;
            return;
          }
          if (stopped || deadline.signal.aborted) return;
          const request = buildWidgetApnsRequest({
            token,
            credentials: params.credentials,
            authorizationJwt,
          });
          try {
            const outcome = await withTimeoutSignal(
              WIDGET_APNS_TIMEOUT_MS,
              async signal => {
                const response = await fetchImpl(request.url, {
                  method: 'POST',
                  headers: request.headers,
                  body: request.body,
                  signal,
                });
                if (response.status === 400) {
                  const gone = await bodyReportsPermanentTokenRejection(response.body, signal);
                  return { status: response.status, gone };
                }
                // The status is all this path needs: cancel any answer body so its stream
                // cannot outlive the bounded request or keep the timeout timer pending.
                void response.body?.cancel().catch(() => undefined);
                return { status: response.status, gone: response.status === 410 };
              },
              deadline.signal
            );
            if (outcome.gone) await params.onGone(token);
            if (outcome.status < 200 || outcome.status >= 300) {
              console.warn('Widget APNs hint rejected', { status: outcome.status });
            }
          } catch {
            // A lost hint must not prevent delivery to other surfaces; timelines remain the fallback.
            console.warn('Widget APNs hint failed');
          }
        }
      }
    );
    await Promise.all(workers);
  } finally {
    deadline.clear();
  }
}
