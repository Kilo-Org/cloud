import { afterEach, describe, expect, it, vi } from 'vitest';
import { pageOperator } from '../src/page';
import { SLACK_PAGE_TIMEOUT_MS, pageSlack } from '../src/relay/slack';
import { SLACK_WEBHOOK, axiomOk, env, recordingFetch } from './helpers';

describe('pageSlack', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('clears its timeout timer once the webhook answers', async () => {
    vi.useFakeTimers();
    const http = recordingFetch(axiomOk);
    expect(await pageSlack(SLACK_WEBHOOK, 'test page', http.impl)).toBe(true);
    expect(http.requests).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('pageOperator', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it(
    'gives up on a hung webhook after the timeout and logs it instead of throwing',
    async () => {
      const urls: string[] = [];
      // Never answers: only the page's own timeout ends the call.
      vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) => {
        urls.push(input instanceof Request ? input.url : String(input));
        const { promise, reject } = Promise.withResolvers<Response>();
        init?.signal?.addEventListener('abort', () => reject(init.signal?.reason));
        return promise;
      });
      const errors = vi.spyOn(console, 'error').mockImplementation(() => {});

      const started = Date.now();
      await expect(pageOperator(env, 'test page')).resolves.toBeUndefined();
      const elapsed = Date.now() - started;

      expect(urls).toEqual([SLACK_WEBHOOK]);
      expect(elapsed).toBeGreaterThanOrEqual(SLACK_PAGE_TIMEOUT_MS);
      expect(elapsed).toBeLessThan(SLACK_PAGE_TIMEOUT_MS + 2_000);
      expect(errors).toHaveBeenCalledWith(
        JSON.stringify({ event: 'audit_relay.page_undelivered' })
      );
    },
    SLACK_PAGE_TIMEOUT_MS + 10_000
  );
});
