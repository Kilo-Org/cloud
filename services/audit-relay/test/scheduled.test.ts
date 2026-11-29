import { createScheduledController } from 'cloudflare:test';
import { afterEach, describe, expect, it, vi } from 'vitest';
import worker from '../src';
import type { Env } from '../src/env';
import { PAGE_RETRY_MS } from '../src/page';
import { CRONS } from '../src/schedule';
import { axiomOk, env, freezeClock, pageTexts, recordingFetch } from './helpers';

const HOUR = (h: number) => Date.UTC(2026, 10, 25, h, 0, 0);
const KEY = (h: number) => `checkpoints/2026-11-25T${String(h).padStart(2, '0')}:00:00.000Z.json`;

/** An archive whose immutable checkpoint write throws, so every hourly run fails. */
function failingEnv(): Env {
  return {
    ...env,
    AUDIT_ARCHIVE: {
      ...env.AUDIT_ARCHIVE,
      put: async () => {
        throw new Error('r2 unavailable');
      },
      head: async () => null,
    },
  } as unknown as Env;
}

describe('scheduled handler', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('lets a newer success win over a page in flight, then a stale retry stays quiet', async () => {
    const held: Array<{ resolve: (response: Response) => void }> = [];
    const posts: string[] = [];
    const http = recordingFetch(request => {
      if (request.url !== 'https://hooks.slack.test/audit-relay') return axiomOk();
      // The raw body is the JSON page; the assertions match on its text.
      posts.push(request.body ?? '');
      const { promise, resolve } = Promise.withResolvers<Response>();
      held.push({ resolve });
      return promise;
    });
    vi.stubGlobal('fetch', http.impl);
    const run = (hour: number, target: Env = failingEnv()) =>
      worker.scheduled?.(
        createScheduledController({
          scheduledTime: HOUR(hour),
          cron: CRONS.hourlyCheckpoint,
        }),
        target
      );

    // The first failure of the run claims and posts; the post is held open.
    const failing = run(8);
    await vi.waitFor(() => expect(held).toHaveLength(1));
    expect(posts[0]).toContain(KEY(8));
    expect(posts[0]).toContain('the next routine hourly run signs its own hour, not this one');
    expect(posts[0]).not.toContain('not backfilled');

    // A newer checkpoint succeeds while the post is still in flight: it owns the state now.
    await expect(run(9, env)).resolves.toBeUndefined();

    // The old post returns; its token no longer owns the state, so it cannot overwrite the success.
    held[0].resolve(axiomOk());
    await expect(failing).rejects.toThrow('r2 unavailable');
    expect(posts).toHaveLength(1);

    // A stale failure (older hour) is ignored: no reopen, no page.
    await expect(run(8)).rejects.toThrow('r2 unavailable');
    expect(posts).toHaveLength(1);

    // The next new failure is its own episode and pages with its own hour.
    const next = run(10);
    await vi.waitFor(() => expect(held).toHaveLength(2));
    expect(posts[1]).toContain(KEY(10));
    held[1].resolve(axiomOk());
    await expect(next).rejects.toThrow('r2 unavailable');
    expect(posts).toHaveLength(2);
  });

  it('keeps a rejected checkpoint page quiet for five minutes, even on the same hour', async () => {
    freezeClock();
    let slackDown = true;
    const http = recordingFetch(request => {
      if (request.url !== 'https://hooks.slack.test/audit-relay') return axiomOk();
      return slackDown ? new Response('unavailable', { status: 503 }) : axiomOk();
    });
    vi.stubGlobal('fetch', http.impl);
    const run = (hour: number, target: Env = failingEnv()) =>
      worker.scheduled?.(
        createScheduledController({
          scheduledTime: HOUR(hour),
          cron: CRONS.hourlyCheckpoint,
        }),
        target
      );

    // A successful checkpoint closes the previous test's failure run: this is a fresh episode.
    await expect(run(19, env)).resolves.toBeUndefined();

    // The run's page is rejected: the failure is logged and the run still rejects.
    await expect(run(20)).rejects.toThrow('r2 unavailable');
    expect(pageTexts(http.requests)).toHaveLength(1);

    // A rejection releases the token, not the five-minute cooldown for the same scheduled hour.
    slackDown = false;
    await expect(run(20)).rejects.toThrow('r2 unavailable');
    expect(pageTexts(http.requests)).toHaveLength(1);
    vi.setSystemTime(Date.now() + PAGE_RETRY_MS);

    // Retry the same first-miss text once the cooldown expires.
    await expect(run(20)).rejects.toThrow('r2 unavailable');
    const pages = pageTexts(http.requests);
    expect(pages).toHaveLength(2);
    expect(pages[1]).toBe(pages[0]);

    // Delivered once: the next failure of the run is quiet.
    await expect(run(21)).rejects.toThrow('r2 unavailable');
    expect(pageTexts(http.requests)).toHaveLength(2);
  });
});
