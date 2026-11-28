import { timedFetch } from './timed-fetch';

/**
 * One page gives up after this long. Pages are sent inside a StreamDO's lock on the relay's
 * single consumer, so a hung webhook would otherwise hold back every stream's archive writes.
 */
export const SLACK_PAGE_TIMEOUT_MS = 3_000;

/**
 * Posts to the paging webhook. House rule: a message an automation posts starts with `bot: `.
 * The message never carries a secret or an event payload. A timeout, like any failure, returns
 * false.
 */
export async function pageSlack(
  webhookUrl: string,
  message: string,
  http: typeof fetch
): Promise<boolean> {
  try {
    const response = await timedFetch(
      http,
      webhookUrl,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text: `bot: ${message}` }),
      },
      SLACK_PAGE_TIMEOUT_MS,
      'Slack page'
    );
    await response.body?.cancel();
    return response.ok;
  } catch {
    return false;
  }
}
