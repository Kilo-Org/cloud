import { timedFetch } from './timed-fetch';

/**
 * One page gives up after this long. Pages are sent inside a StreamDO's lock on the relay's
 * single consumer, so a hung webhook would otherwise hold back every stream's archive writes.
 */
export const SLACK_PAGE_TIMEOUT_MS = 3_000;

/** The caller's deadline and cancellation, and the remaining time it leaves for this post. */
export type PageSlackOptions = { signal?: AbortSignal; timeoutMs?: number };

/**
 * Posts to the paging webhook. House rule: a message an automation posts starts with `bot: `.
 * The message never carries a secret or an event payload.
 *
 * The post is bounded by the earlier of the caller's remaining deadline and
 * `SLACK_PAGE_TIMEOUT_MS`: the caller can only shorten the house timeout, never extend it. An
 * already-aborted signal, or a remaining time of zero or less, returns false without a request, so
 * a page abandoned while reading its secret can never reach Slack late. A timeout, like any
 * failure, returns false.
 */
export async function pageSlack(
  webhookUrl: string,
  message: string,
  http: typeof fetch,
  options: PageSlackOptions = {}
): Promise<boolean> {
  const timeoutMs = Math.min(SLACK_PAGE_TIMEOUT_MS, options.timeoutMs ?? SLACK_PAGE_TIMEOUT_MS);
  if (timeoutMs <= 0 || options.signal?.aborted) return false;
  try {
    const response = await timedFetch(
      http,
      webhookUrl,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text: `bot: ${message}` }),
        signal: options.signal,
      },
      timeoutMs,
      'Slack page'
    );
    await response.body?.cancel();
    return response.ok;
  } catch {
    return false;
  }
}
