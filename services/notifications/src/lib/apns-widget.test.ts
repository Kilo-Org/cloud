import { buildGlanceableSnapshot } from '@kilocode/app-shared/glanceable-agents-snapshot';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildWidgetApnsRequest, sendWidgetApns } from './apns-widget';
import { toGlanceableContentState } from './glanceable-delivery';
import type * as ApnsLiveActivityModule from './apns-live-activity';

afterEach(() => {
  vi.restoreAllMocks();
});

vi.mock('./apns-live-activity', async importOriginal => ({
  ...(await importOriginal<typeof ApnsLiveActivityModule>()),
  signApnsJwt: vi.fn(async () => 'test-provider-jwt'),
}));
const WIDGET_TOKEN = 'a1'.repeat(16);
const GONE_WIDGET_TOKEN = 'b2'.repeat(16);
const RETAINED_WIDGET_TOKEN = 'c3'.repeat(16);
const credentials = {
  teamId: 'test-team',
  keyId: 'test-key',
  topic: 'com.kilocode.kiloapp',
  privateKeyPem: '',
};

describe('WidgetKit reload hints', () => {
  it('uses the widgets topic and carries no authoritative data', () => {
    const request = buildWidgetApnsRequest({
      token: WIDGET_TOKEN,
      credentials,
      authorizationJwt: 'test-provider-jwt',
    });
    expect(request.headers['apns-push-type']).toBe('widgets');
    expect(request.headers['apns-topic']).toBe('com.kilocode.kiloapp.push-type.widgets');
    expect(JSON.parse(request.body)).toEqual({ aps: { 'content-changed': true } });
  });
  it('does not send after the durable scope fence changes', async () => {
    const fetchFn = vi.fn<typeof fetch>();
    await sendWidgetApns({
      credentials,
      tokens: [WIDGET_TOKEN],
      isCurrent: async () => false,
      onGone: vi.fn(),
      fetchFn,
    });
    expect(fetchFn).not.toHaveBeenCalled();
  });
  it('bounds a slow batch to one overall deadline and stops dispatching', async () => {
    vi.useFakeTimers();
    try {
      vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      let calls = 0;
      const fetchFn = vi.fn<typeof fetch>(async (_input, init) => {
        calls += 1;
        return await new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), {
            once: true,
          });
        });
      });
      const tokens = Array.from({ length: 12 }, (_, index) =>
        (index + 0x20).toString(16).padStart(2, '0').repeat(16)
      );
      const pending = sendWidgetApns({
        credentials,
        tokens,
        onGone: vi.fn(async () => undefined),
        fetchFn,
      });
      await vi.advanceTimersByTimeAsync(0);
      await vi.advanceTimersByTimeAsync(10_000);
      await pending;
      expect(calls).toBe(6);
    } finally {
      vi.useRealTimers();
    }
  });
  it('caps concurrent APNs requests at six in flight', async () => {
    let active = 0;
    let peak = 0;
    const fetchFn = vi.fn<typeof fetch>(async () => {
      active += 1;
      peak = Math.max(peak, active);
      await new Promise(resolve => setTimeout(resolve, 1));
      active -= 1;
      return new Response(null, { status: 200 });
    });
    const tokens = Array.from({ length: 12 }, (_, index) =>
      index.toString(16).padStart(2, '0').repeat(16)
    );
    await sendWidgetApns({
      credentials,
      tokens,
      onGone: vi.fn(async () => undefined),
      fetchFn,
    });
    expect(fetchFn).toHaveBeenCalledTimes(12);
    expect(peak).toBe(6);
  });

  it('retires tokens rejected with permanent 400 reasons and preserves other 400 tokens', async () => {
    const badDeviceToken = 'd4'.repeat(16);
    const wrongTopicToken = 'e5'.repeat(16);
    const badTopicToken = 'f6'.repeat(16);
    const malformedToken = 'a7'.repeat(16);
    const oversizedToken = 'b8'.repeat(16);
    const reasons: Record<string, string> = {
      [badDeviceToken]: JSON.stringify({ reason: 'BadDeviceToken' }),
      [wrongTopicToken]: JSON.stringify({ reason: 'DeviceTokenNotForTopic' }),
      [badTopicToken]: JSON.stringify({ reason: 'BadTopic' }),
      [malformedToken]: 'not json',
      [oversizedToken]: JSON.stringify({ reason: 'BadDeviceToken', pad: 'x'.repeat(5000) }),
    };
    const onGone = vi.fn(async () => undefined);
    const fetchFn = vi.fn<typeof fetch>(async input => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      const token = url.split('/').pop()!;
      return new Response(reasons[token], { status: 400 });
    });
    await sendWidgetApns({
      credentials,
      tokens: [badDeviceToken, wrongTopicToken, badTopicToken, malformedToken, oversizedToken],
      onGone,
      fetchFn,
    });
    expect(onGone).toHaveBeenCalledTimes(2);
    expect(onGone).toHaveBeenCalledWith(badDeviceToken);
    expect(onGone).toHaveBeenCalledWith(wrongTopicToken);
    expect(fetchFn).toHaveBeenCalledTimes(5);
  });

  it('stops dispatching remaining tokens once the scope fence changes', async () => {
    let calls = 0;
    const fetchFn = vi.fn<typeof fetch>(async () => new Response(null, { status: 200 }));
    const tokens = Array.from({ length: 10 }, (_, index) =>
      (index + 0x10).toString(16).padStart(2, '0').repeat(16)
    );
    await sendWidgetApns({
      credentials,
      tokens,
      isCurrent: async () => {
        calls += 1;
        return calls === 1;
      },
      onGone: vi.fn(async () => undefined),
      fetchFn,
    });
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it('retires only a confirmed gone token and preserves transient targets', async () => {
    const onGone = vi.fn(async () => undefined);
    const fetchFn = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(null, { status: 410 }))
      .mockResolvedValueOnce(new Response(null, { status: 503 }));
    await sendWidgetApns({
      credentials,
      tokens: [GONE_WIDGET_TOKEN, RETAINED_WIDGET_TOKEN],
      onGone,
      fetchFn,
    });
    expect(onGone).toHaveBeenCalledExactlyOnceWith(GONE_WIDGET_TOKEN);
    expect(fetchFn).toHaveBeenCalledTimes(2);
  });
  it('clears the deadline timer and cancels the body after the fetch settles', async () => {
    const timerIds: Array<ReturnType<typeof setTimeout>> = [];
    const realSetTimeout = globalThis.setTimeout;
    vi.spyOn(globalThis, 'setTimeout').mockImplementation((handler, ms, ...args) => {
      const id = realSetTimeout(handler, ms, ...args);
      if (ms === 10_000) timerIds.push(id);
      return id;
    });
    const clear = vi.spyOn(globalThis, 'clearTimeout');
    const cancelled: string[] = [];
    const fetchFn = vi.fn<typeof fetch>(
      async () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new TextEncoder().encode('accepted'));
            },
            cancel() {
              cancelled.push('widget');
            },
          }),
          { status: 200 }
        )
    );

    await sendWidgetApns({
      credentials,
      tokens: [WIDGET_TOKEN],
      onGone: vi.fn(),
      fetchFn,
    });

    expect(timerIds.length).toBeGreaterThan(0);
    for (const id of timerIds) {
      expect(clear).toHaveBeenCalledWith(id);
    }
    expect(cancelled).toEqual(['widget']);
  });
  it.each([
    ['path traversal', `../device/${WIDGET_TOKEN}`],
    ['query string', `${WIDGET_TOKEN}?x=1`],
    ['fragment', `${WIDGET_TOKEN}#x`],
    ['percent-encoded byte', `${WIDGET_TOKEN}%2e`],
    ['whitespace', ` ${WIDGET_TOKEN}`],
    ['uppercase hex', WIDGET_TOKEN.toUpperCase()],
  ])('rejects %s in buildWidgetApnsRequest', (_label, token) => {
    expect(() =>
      buildWidgetApnsRequest({ token, credentials, authorizationJwt: 'test-provider-jwt' })
    ).toThrow('Invalid APNs device token');
  });
  it('retires invalid tokens while delivering valid siblings', async () => {
    const onGone = vi.fn(async () => undefined);
    const fetchFn = vi.fn<typeof fetch>(async () => new Response(null, { status: 200 }));
    const invalid = `../device/${WIDGET_TOKEN}`;
    await sendWidgetApns({
      credentials,
      tokens: [invalid, WIDGET_TOKEN],
      onGone,
      fetchFn,
    });
    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(fetchFn.mock.calls[0]?.[0]).toBe(`https://api.push.apple.com/3/device/${WIDGET_TOKEN}`);
    expect(onGone).toHaveBeenCalledExactlyOnceWith(invalid);
  });
  it('sends a legacy uppercase token in its canonical lowercase form', async () => {
    const onGone = vi.fn(async () => undefined);
    const fetchFn = vi.fn<typeof fetch>(async () => new Response(null, { status: 200 }));
    await sendWidgetApns({
      credentials,
      tokens: [WIDGET_TOKEN.toUpperCase()],
      onGone,
      fetchFn,
    });
    expect(fetchFn.mock.calls[0]?.[0]).toBe(`https://api.push.apple.com/3/device/${WIDGET_TOKEN}`);
    expect(onGone).not.toHaveBeenCalled();
  });
  it('does not let Home titles enter Live Activity content state', () => {
    const snapshot = buildGlanceableSnapshot({
      userId: 'test-user',
      organizationId: null,
      sessions: [{ status: 'permission' }],
      now: 1_750_000_000_000,
    });
    const content = toGlanceableContentState({
      ...snapshot,
      type: 'active_agents_glanceable',
      homeWidgetDetails: {
        approvalKey: 'a'.repeat(64),
        primaryTitle: 'Private Home title',
        waitingAgents: [{ title: 'Private waiting title', kind: 'permission' }],
        scheduledAgents: [],
      },
    });
    expect(content.props).not.toContain('Private');
    expect(JSON.parse(content.props)).not.toHaveProperty('homeWidgetDetails');
    expect(content.props).not.toContain('a'.repeat(64));
  });
});
