import { afterEach, describe, expect, it, vi } from 'vitest';
import type { BundleBinding } from '@kilocode/secrets-client';
import type { BundleResult } from '@kilocode/sts-contracts';
import readme from '../README.md?raw';
import { PAGE_DEADLINE_MS, pageOperator, runbookUrl, type RunbookAnchor } from '../src/page';
import { SLACK_PAGE_TIMEOUT_MS, pageSlack } from '../src/relay/slack';
import type { SecretsEnv } from '../src/secrets';
import { SLACK_WEBHOOK, axiomOk, env, page, pageTexts, recordingFetch } from './helpers';

/** Every anchor a page can link to; the README must carry each one, explicitly. */
const ANCHORS: readonly RunbookAnchor[] = [
  'on-call-runbook',
  'on-call-runbook-gap',
  'on-call-runbook-custody',
  'on-call-runbook-hot-copy',
  'on-call-runbook-archive',
  'on-call-runbook-dead-letter',
  'dead-letter-backup-custody',
  'on-call-runbook-verification',
  'on-call-runbook-resolution',
];

describe('on-call runbook links', () => {
  it('keeps an explicit README anchor for every page link, under the published path', () => {
    for (const anchor of ANCHORS) {
      expect(runbookUrl(anchor)).toBe(
        `https://github.com/Kilo-Org/cloud/blob/main/services/audit-relay/README.md#${anchor}`
      );
      // An explicit `<a id>` keeps the link stable when a heading is reworded.
      expect(readme).toContain(`<a id="${anchor}"></a>`);
    }
  });
});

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

  /**
   * An STS whose first bundle waits for the test, so the secret read is a real pending await: the
   * only stretch in which the caller's claim can be superseded before the post.
   */
  function pendingSecrets(): { env: SecretsEnv; reached: Promise<void>; release: () => void } {
    const reached = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const binding: BundleBinding = {
      getBundle: () => {
        reached.resolve();
        return release.promise.then((): BundleResult => ({
          status: 'ok',
          workload: 'audit-relay',
          environment: 'production',
          etag: `"${'a'.repeat(20)}"`,
          stale: false,
          fetchedAt: new Date().toISOString(),
          secrets: { AUDIT_RELAY_SLACK_WEBHOOK_PAGE: { value: SLACK_WEBHOOK, version: 1 } },
          missing: [],
        }));
      },
    };
    return {
      env: { AUDIT_ENVIRONMENT: 'production', STS: binding },
      reached: reached.promise,
      release: () => release.resolve(),
    };
  }

  it('posts the issue with its next step and runbook link, and reports delivery', async () => {
    const http = recordingFetch(axiomOk);
    vi.stubGlobal('fetch', http.impl);

    await expect(
      pageOperator(env, 'test page', 'do the thing', { anchor: 'on-call-runbook-gap' })
    ).resolves.toBe(true);

    expect(pageTexts(http.requests)).toEqual([
      page('test page', 'do the thing', 'on-call-runbook-gap'),
    ]);
  });

  it('reports an undelivered page without throwing', async () => {
    const http = recordingFetch(() => new Response('unavailable', { status: 503 }));
    vi.stubGlobal('fetch', http.impl);
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});

    await expect(pageOperator(env, 'test page', 'do the thing')).resolves.toBe(false);

    expect(errors).toHaveBeenCalledWith(
      JSON.stringify({ event: 'audit_relay.page_undelivered', anchor: null, deadline: false })
    );
  });

  it('never posts through an already-aborted or expired page deadline', async () => {
    const http = recordingFetch(axiomOk);
    vi.stubGlobal('fetch', http.impl);
    const controller = new AbortController();
    controller.abort(new DOMException('page deadline', 'TimeoutError'));

    expect(
      await pageSlack(SLACK_WEBHOOK, 'test page', http.impl, { signal: controller.signal })
    ).toBe(false);
    expect(await pageSlack(SLACK_WEBHOOK, 'test page', http.impl, { timeoutMs: 0 })).toBe(false);
    expect(http.requests).toEqual([]);
  });

  it('gives a post only the time the page deadline has left', async () => {
    let settledAt: number | null = null;
    vi.stubGlobal('fetch', (_input: RequestInfo | URL, init?: RequestInit) => {
      const { promise, reject } = Promise.withResolvers<Response>();
      init?.signal?.addEventListener('abort', () => {
        settledAt = Date.now();
        reject(init.signal?.reason);
      });
      return promise;
    });

    const started = Date.now();
    // The caller's remaining budget is shorter than the webhook's own 3 s timeout.
    expect(await pageSlack(SLACK_WEBHOOK, 'test page', fetch, { timeoutMs: 50 })).toBe(false);
    expect(settledAt).not.toBeNull();
    expect((settledAt ?? started) - started).toBeLessThan(SLACK_PAGE_TIMEOUT_MS);
  });

  it('reports a failed secret read without throwing, so the caller keeps its own outcome', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const missingSecrets = { ...env, AUDIT_RELAY_LOCAL_SECRETS: '{"OTHER":"x"}' };

    await expect(pageOperator(missingSecrets, 'test page', 'do the thing')).resolves.toBe(false);

    expect(errors).toHaveBeenCalledWith(
      JSON.stringify({
        event: 'audit_relay.page_failed',
        anchor: null,
        error: 'SecretUnavailableError',
      })
    );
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
      await expect(pageOperator(env, 'test page', 'do the thing')).resolves.toBe(false);
      const elapsed = Date.now() - started;
      expect(elapsed).toBeLessThanOrEqual(PAGE_DEADLINE_MS);

      expect(urls).toEqual([SLACK_WEBHOOK]);
      expect(elapsed).toBeGreaterThanOrEqual(SLACK_PAGE_TIMEOUT_MS);
      expect(elapsed).toBeLessThan(SLACK_PAGE_TIMEOUT_MS + 2_000);
      expect(errors).toHaveBeenCalledWith(
        JSON.stringify({ event: 'audit_relay.page_undelivered', anchor: null, deadline: false })
      );
    },
    SLACK_PAGE_TIMEOUT_MS + 10_000
  );

  it('drops a page whose claim was superseded while its secret read was pending', async () => {
    const http = recordingFetch(axiomOk);
    vi.stubGlobal('fetch', http.impl);
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const secrets = pendingSecrets();
    let claimHolds = true;
    const pending = pageOperator(secrets.env, 'test page', 'do the thing', {
      beforePost: () => claimHolds,
    });

    // The read is pending: supersede the claim now, then release inside the page deadline.
    await secrets.reached;
    claimHolds = false;
    secrets.release();

    await expect(pending).resolves.toBe(false);
    expect(http.requests).toEqual([]);
    expect(errors).not.toHaveBeenCalled();
  });

  it('posts a page whose claim still holds once the secret read resolves', async () => {
    const http = recordingFetch(axiomOk);
    vi.stubGlobal('fetch', http.impl);
    const secrets = pendingSecrets();
    const pending = pageOperator(secrets.env, 'test page', 'do the thing', {
      beforePost: () => true,
    });

    await secrets.reached;
    secrets.release();

    await expect(pending).resolves.toBe(true);
    expect(pageTexts(http.requests)).toEqual([
      page('test page', 'do the thing', 'on-call-runbook'),
    ]);
  });
});
