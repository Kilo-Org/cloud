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
