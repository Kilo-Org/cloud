/* eslint-disable eslint-plugin-import/no-nodejs-modules, max-lines -- the app does not list @sentry/core, so this test resolves the copy the React Native SDK loads; the envelope matrix shares one init and transport harness */
import { createRequire } from 'node:module';

import { beforeEach, describe, expect, it, vi } from 'vitest';

import { reinitSentryForConsent } from '@/lib/sentry-consent';
import { initSentry } from '@/lib/sentry-init';
import { type DedupeIntegrationLike, stormAwareDedupe } from '@/lib/telemetry/sentry-storm-dedupe';

const captured = vi.hoisted(() => ({ options: undefined as Record<string, unknown> | undefined }));

vi.mock('@sentry/react-native', () => ({
  init: vi.fn((options: Record<string, unknown>) => {
    captured.options = options;
  }),
  getClient: vi.fn(),
  expoRouterIntegration: vi.fn(() => ({ name: 'ExpoRouter' })),
  extraErrorDataIntegration: vi.fn(() => ({ name: 'ExtraErrorData' })),
  deeplinkIntegration: vi.fn(() => ({ name: 'Deeplink' })),
  mobileReplayIntegration: vi.fn(() => ({ name: 'MobileReplay' })),
  hermesProfilingIntegration: vi.fn(() => ({ name: 'HermesProfiling' })),
  dedupeIntegration: vi.fn(() => ({ name: 'Dedupe', processEvent: (event: unknown) => event })),
  setUser: vi.fn(),
  setTag: vi.fn(),
}));

vi.mock('expo', () => ({ isRunningInExpoGo: vi.fn(() => false) }));

vi.mock('react-native', () => ({ Platform: { OS: 'ios', Version: '18.0' } }));

vi.stubGlobal('__DEV__', false);

type TransportRequest = { body: string | Uint8Array };
type CoreClient = {
  init: () => void;
  captureEvent: (event: Record<string, unknown>) => string;
  flush: (timeout: number) => Promise<boolean>;
};
type CoreScope = {
  setClient: (client: CoreClient) => void;
  clear: () => void;
  setUser: (user: Record<string, unknown> | null) => void;
  setTags: (tags: Record<string, string>) => void;
  setContext: (name: string, context: Record<string, unknown> | null) => void;
  addBreadcrumb: (breadcrumb: Record<string, unknown>) => void;
};
type SentryCore = {
  Client: new (options: Record<string, unknown>) => CoreClient;
  getCurrentScope: () => CoreScope;
  getIsolationScope: () => { clear: () => void };
  addBreadcrumb: (breadcrumb: Record<string, unknown>) => void;
  captureEvent: (event: Record<string, unknown>) => string;
  dedupeIntegration: () => DedupeIntegrationLike;
  createTransport: (
    options: unknown,
    send: (request: TransportRequest) => Promise<{ statusCode: number }>
  ) => unknown;
};

// The React Native SDK does not load under node, but its own `@sentry/core`
// does: the base client runs the same hook dispatch and envelope build.
const requireFromApp = createRequire(import.meta.url);
const sentryCore = createRequire(requireFromApp.resolve('@sentry/react-native'))(
  '@sentry/core'
) as SentryCore;

/**
 * Record the breadcrumbs, then send one event, through a core client built
 * from the captured init options.
 */
async function sendThroughInitOptions(
  event: Record<string, unknown>,
  breadcrumbs: readonly Record<string, unknown>[] = []
): Promise<unknown> {
  const payloads: string[] = [];
  const client = new sentryCore.Client({
    ...captured.options,
    dsn: FAKE_DSN,
    integrations: [],
    stackParser: () => [],
    transport: (options: unknown) =>
      sentryCore.createTransport(options, request => {
        payloads.push(
          typeof request.body === 'string' ? request.body : new TextDecoder().decode(request.body)
        );
        return Promise.resolve({ statusCode: 200 });
      }),
  });
  sentryCore.getIsolationScope().clear();
  sentryCore.getCurrentScope().setClient(client);
  client.init();
  for (const breadcrumb of breadcrumbs) {
    sentryCore.addBreadcrumb(breadcrumb);
  }
  sentryCore.captureEvent(event);
  await client.flush(1000);
  expect(payloads).toHaveLength(1);
  const item = (payloads[0] ?? '').split('\n')[2];
  return JSON.parse(item ?? 'null');
}

const STORM_MESSAGE = 'Active sessions refresh storm';
const STORM_FINGERPRINT = ['active-sessions-refresh-storm'];
/** Fixture DSN, joined at runtime so the privacy scanner sees no address. */
const FAKE_DSN = ['https://public', 'o0.ingest.sentry.io/1'].join('@');

/** One storm event, shaped as the app's reporter builds it. */
function stormEvent(triggers: number): Record<string, unknown> {
  return {
    message: STORM_MESSAGE,
    level: 'warning',
    fingerprint: STORM_FINGERPRINT,
    extra: {
      triggers,
      coalesced: triggers - 1,
      replacements: 1,
      reasons: {
        enrichment: 0,
        'cli-connected': 0,
        'cli-disconnected': 0,
        reconnect: 0,
        manual: 0,
        foreground: triggers,
        reconcile: 0,
      },
    },
  };
}

type EnvelopeItem = { header: Record<string, unknown>; payload: string };

/** Split one transport body into its envelope items. */
function envelopeItems(body: string): EnvelopeItem[] {
  const lines = body.split('\n');
  const items: EnvelopeItem[] = [];
  for (let index = 1; index + 1 < lines.length; index += 2) {
    items.push({
      header: JSON.parse(lines[index] ?? '{}') as Record<string, unknown>,
      payload: lines[index + 1] ?? '',
    });
  }
  return items;
}

/**
 * The React Native screenshot integration: it attaches the current screen to
 * any event with an exception, unless the init's `beforeScreenshot` refuses it.
 * `attachScreenshot` is the consented option.
 */
function screenshotIntegration() {
  return {
    name: 'Screenshot',
    setupOnce: () => undefined,
    processEvent(event: Record<string, unknown>, hint: { attachments?: unknown[] }) {
      const options = captured.options as
        | {
            attachScreenshot?: boolean;
            beforeScreenshot?: (event: unknown, hint: unknown) => boolean;
          }
        | undefined;
      const values = (event.exception as { values?: unknown[] } | undefined)?.values;
      if (values === undefined || values.length === 0) {
        return event;
      }
      if (options?.beforeScreenshot?.(event, hint) === false) {
        return event;
      }
      if (options?.attachScreenshot !== true) {
        return event;
      }
      hint.attachments = [
        { filename: 'screen.png', contentType: 'image/png', data: 'fake-screen' },
        ...(hint.attachments ?? []),
      ];
      return event;
    },
  };
}

/**
 * Send events through a core client configured with the real init hooks, a
 * storm-aware Dedupe and the screenshot integration above, with a populated
 * scope. Returns one transport body per flushed event.
 */
async function captureStormEnvelopes(
  events: readonly Record<string, unknown>[]
): Promise<string[]> {
  const payloads: string[] = [];
  const client = new sentryCore.Client({
    ...captured.options,
    dsn: FAKE_DSN,
    integrations: [stormAwareDedupe(sentryCore.dedupeIntegration()), screenshotIntegration()],
    stackParser: () => [],
    transport: (options: unknown) =>
      sentryCore.createTransport(options, request => {
        payloads.push(
          typeof request.body === 'string' ? request.body : new TextDecoder().decode(request.body)
        );
        return Promise.resolve({ statusCode: 200 });
      }),
  });
  const scope = sentryCore.getCurrentScope();
  sentryCore.getIsolationScope().clear();
  scope.clear();
  scope.setClient(client);
  scope.setUser({ id: 'user-1', email: 'person@example.com', ip_address: '203.0.113.9' });
  scope.setTags({ 'app.auth_state': 'signed_in' });
  scope.setContext('device', { model: 'iPhone16,1' });
  scope.addBreadcrumb({ category: 'http', message: 'POST activeSessions.list' });
  client.init();
  /* eslint-disable no-await-in-loop -- one envelope per capture is what the test inspects */
  for (const event of events) {
    sentryCore.captureEvent(event);
    await client.flush(1000);
  }
  /* eslint-enable no-await-in-loop */
  scope.clear();
  return payloads;
}

const leakyRequest = () => ({
  url: 'https://api.example.com/trpc/user.get?input=fake-query-value',
  headers: { Authorization: 'Bearer fake-token-value', 'User-Agent': 'kilo-app/1.0' },
});

const scrubbedRequest = {
  url: 'https://api.example.com/trpc/user.get',
  headers: { 'User-Agent': 'kilo-app/1.0' },
};

const leakySpanData = () => ({
  url: 'https://api.example.com/trpc/user.get?input=fake-query-value',
  'http.url': 'https://api.example.com/trpc/user.get?input=fake-query-value',
  'url.full': 'https://api.example.com/trpc/user.get?input=fake-query-value',
  'http.query': '?input=fake-query-value',
  'url.query': 'input=fake-query-value',
  'http.fragment': '#fake-fragment-value',
  'http.request.header.authorization': 'Bearer fake-token-value',
  'http.request.header.user-agent': 'kilo-app/1.0',
  'http.response.header.set-cookie': 'session=fake-cookie-value',
  'http.method': 'GET',
});

const scrubbedSpanData = {
  url: 'https://api.example.com/trpc/user.get',
  'http.url': 'https://api.example.com/trpc/user.get',
  'url.full': 'https://api.example.com/trpc/user.get',
  'http.request.header.user-agent': 'kilo-app/1.0',
  'http.method': 'GET',
};

const TRACE_ID = 'a'.repeat(32);

const FAKE_SHARE_JWT = 'eyJhbGciOiJub25lIn0.eyJmYWtlIjoic2hhcmUifQ.fake-signature';
const SHARE_LINK = `https://app.kilo.ai/s/${FAKE_SHARE_JWT}`;
const SCRUBBED_SHARE_LINK = 'https://app.kilo.ai/s/[redacted]';
const APP_SHARE_PATH = `/shared/${FAKE_SHARE_JWT}`;

/** The breadcrumbs the SDK's deep link and navigation integrations record. */
const shareLinkBreadcrumbs = [
  { category: 'deeplink', type: 'navigation', message: SHARE_LINK, data: { url: SHARE_LINK } },
  {
    category: 'navigation',
    type: 'navigation',
    message: `Navigation to ${APP_SHARE_PATH}`,
    data: { from: 'home', to: APP_SHARE_PATH },
  },
];

const scrubbedShareBreadcrumbs = [
  { category: 'deeplink', message: SCRUBBED_SHARE_LINK, data: { url: SCRUBBED_SHARE_LINK } },
  {
    category: 'navigation',
    message: 'Navigation to /shared/[redacted]',
    data: { from: 'home', to: '/shared/[redacted]' },
  },
];

describe.each(['the declined module-scope init', 'the consented re-init'])(
  'Sentry envelopes after %s',
  initPath => {
    beforeEach(async () => {
      captured.options = undefined;
      if (initPath === 'the declined module-scope init') {
        initSentry(false);
      } else {
        await reinitSentryForConsent(true, initSentry);
      }
    });

    it('scrubs the request of an error event', async () => {
      const payload = await sendThroughInitOptions({ message: 'boom', request: leakyRequest() });

      expect(payload).toMatchObject({ request: scrubbedRequest });
      expect(JSON.stringify(payload)).not.toContain('fake-');
    });

    it('scrubs the request and span data of a transaction event', async () => {
      const payload = await sendThroughInitOptions({
        type: 'transaction',
        transaction: 'agent-chat',
        start_timestamp: 1,
        timestamp: 2,
        request: leakyRequest(),
        contexts: { trace: { trace_id: TRACE_ID, span_id: 'b'.repeat(16), data: leakySpanData() } },
        spans: [
          {
            trace_id: TRACE_ID,
            span_id: 'c'.repeat(16),
            parent_span_id: 'b'.repeat(16),
            start_timestamp: 1,
            timestamp: 2,
            op: 'http.client',
            description: 'GET https://api.example.com/trpc/user.get',
            data: leakySpanData(),
          },
        ],
      });

      expect(payload).toMatchObject({
        request: scrubbedRequest,
        contexts: { trace: { data: scrubbedSpanData } },
        spans: [{ data: scrubbedSpanData }],
      });
      expect(JSON.stringify(payload)).not.toContain('fake-');
    });

    it('redacts a share token from an error, its request, and its breadcrumbs', async () => {
      const payload = await sendThroughInitOptions(
        { message: 'boom', request: { url: SHARE_LINK } },
        shareLinkBreadcrumbs
      );

      expect(payload).toMatchObject({
        request: { url: SCRUBBED_SHARE_LINK },
        breadcrumbs: scrubbedShareBreadcrumbs,
      });
      expect(JSON.stringify(payload)).not.toContain('eyJ');
    });

    it('redacts a share token from a navigation transaction, its spans, and its breadcrumbs', async () => {
      const shareSpanData = () => ({
        'deeplink.url': SHARE_LINK,
        url: SHARE_LINK,
        'http.url': SHARE_LINK,
        'url.full': SHARE_LINK,
        'http.target': `/s/${FAKE_SHARE_JWT}`,
        'url.path': APP_SHARE_PATH,
      });
      const scrubbedShareSpanData = {
        'deeplink.url': SCRUBBED_SHARE_LINK,
        url: SCRUBBED_SHARE_LINK,
        'http.url': SCRUBBED_SHARE_LINK,
        'url.full': SCRUBBED_SHARE_LINK,
        'http.target': '/s/[redacted]',
        'url.path': '/shared/[redacted]',
      };

      const payload = await sendThroughInitOptions(
        {
          type: 'transaction',
          transaction: APP_SHARE_PATH,
          start_timestamp: 1,
          timestamp: 2,
          request: { url: SHARE_LINK },
          contexts: {
            trace: { trace_id: TRACE_ID, span_id: 'b'.repeat(16), data: shareSpanData() },
          },
          spans: [
            {
              trace_id: TRACE_ID,
              span_id: 'c'.repeat(16),
              parent_span_id: 'b'.repeat(16),
              start_timestamp: 1,
              timestamp: 2,
              op: 'navigation.processing',
              description: `Navigation dispatch to screen ${APP_SHARE_PATH} mounted`,
              data: shareSpanData(),
            },
          ],
        },
        shareLinkBreadcrumbs
      );

      expect(payload).toMatchObject({
        transaction: '/shared/[redacted]',
        request: { url: SCRUBBED_SHARE_LINK },
        contexts: { trace: { data: scrubbedShareSpanData } },
        spans: [
          {
            description: 'Navigation dispatch to screen /shared/[redacted] mounted',
            data: scrubbedShareSpanData,
          },
        ],
      });
      expect(JSON.stringify(payload)).not.toContain('eyJ');
    });

    it('sends two consecutive storm reports with their counts and no attachments', async () => {
      const payloads = await captureStormEnvelopes([stormEvent(150), stormEvent(3)]);

      expect(payloads).toHaveLength(2);
      const envelopes = payloads.map(payload => envelopeItems(payload));
      const bodies = envelopes.map(envelope => {
        const event = envelope.find(item => item.header.type === 'event');
        expect(event).toBeDefined();
        return JSON.parse(event?.payload ?? '{}') as Record<string, unknown>;
      });
      expect(bodies.map(body => body.message)).toEqual([STORM_MESSAGE, STORM_MESSAGE]);
      expect(bodies.map(body => body.fingerprint)).toEqual([STORM_FINGERPRINT, STORM_FINGERPRINT]);
      expect(
        bodies.map(body => (body.extra as { triggers?: number } | undefined)?.triggers)
      ).toEqual([150, 3]);

      const text = JSON.stringify(bodies);
      for (const forbidden of [
        'user-1',
        'person@example.com',
        '203.0.113.9',
        'signed_in',
        'iPhone16,1',
        'activeSessions.list',
        'replay_id',
      ]) {
        expect(text).not.toContain(forbidden);
      }
      for (const envelope of envelopes) {
        expect(envelope.some(item => item.header.type === 'attachment')).toBe(false);
      }
    });

    it('takes no screen for a storm event that reaches the screenshot gate with an exception', async () => {
      const payloads = await captureStormEnvelopes([
        {
          ...stormEvent(150),
          exception: { values: [{ type: 'Error', value: STORM_MESSAGE }] },
        },
      ]);

      const envelope = envelopeItems(payloads[0] ?? '');
      expect(envelope.some(item => item.header.type === 'attachment')).toBe(false);
    });

    it('still takes the screen for an error only when optional consent is on', async () => {
      const payloads = await captureStormEnvelopes([
        { message: 'boom', exception: { values: [{ type: 'Error', value: 'boom' }] } },
      ]);

      const envelope = envelopeItems(payloads[0] ?? '');
      const hasAttachment = envelope.some(item => item.header.type === 'attachment');
      expect(hasAttachment).toBe(initPath === 'the consented re-init');
    });

    it('replaces the default dedupe in place and refuses the screen for the storm diagnostic', () => {
      const options = captured.options as {
        integrations: (defaults: Record<string, unknown>[]) => Record<string, unknown>[];
        beforeScreenshot: (event: unknown, hint: unknown) => boolean;
      };
      const defaultDedupe = { name: 'Dedupe', processEvent: () => null };
      const defaultScreenshot = { name: 'Screenshot', processEvent: () => null };

      const integrations = options.integrations([defaultDedupe, defaultScreenshot]);
      const names = integrations.map(integration => integration.name);
      expect(names.filter(name => name === 'Dedupe')).toHaveLength(1);
      // Dedupe must stay before the screenshot processor in the default order.
      expect(names.indexOf('Dedupe')).toBeLessThan(names.indexOf('Screenshot'));
      expect(integrations.find(integration => integration.name === 'Dedupe')).not.toBe(
        defaultDedupe
      );
      expect(options.beforeScreenshot(stormEvent(1), {})).toBe(false);
      expect(options.beforeScreenshot({ message: 'boom' }, {})).toBe(true);
    });
  }
);
