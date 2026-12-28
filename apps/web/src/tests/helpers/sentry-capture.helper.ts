import { jest } from '@jest/globals';
import type * as SentryNextjs from '@sentry/nextjs';
import type { Event, NodeOptions } from '@sentry/nextjs';

export type SentryTransport = ReturnType<NonNullable<NodeOptions['transport']>>;
export type SentryEnvelope = Parameters<SentryTransport['send']>[0];

export const FAKE_SENTRY_DSN = 'https://fakepublickey@o0.ingest.example.invalid/0';

const sentEnvelopes: SentryEnvelope[] = [];

export function memorySentryTransport(): SentryTransport {
  return {
    send: async envelope => {
      sentEnvelopes.push(envelope);
      return {};
    },
    flush: async () => true,
  };
}

// The real SDK keeps its middleware, capture path and beforeSend; only the
// network transport is replaced, so tests read exactly what would be sent.
export function mockSentryNextjsWithMemoryTransport(actual: typeof SentryNextjs) {
  return {
    ...actual,
    init: (options: NodeOptions) => actual.init({ ...options, transport: memorySentryTransport }),
  };
}

export function clearCapturedSentryEnvelopes(): void {
  sentEnvelopes.length = 0;
}

export async function getCapturedSentryEvents(
  flush: (timeout: number) => PromiseLike<boolean> | Promise<boolean>
): Promise<Event[]> {
  await flush(2000);
  return sentEnvelopes.flatMap(([, items]) =>
    items
      .filter(([header]) => String(header.type) === 'event')
      .map(([, payload]) => payload as Event)
  );
}

export function setupSentryCaptureHarness(
  close: (timeout: number) => PromiseLike<boolean> | Promise<boolean>
): { teardown: () => Promise<void> } {
  const previousDsn = process.env.NEXT_PUBLIC_SENTRY_DSN;
  process.env.NEXT_PUBLIC_SENTRY_DSN = FAKE_SENTRY_DSN;

  // Silence the sender and router logs before init, as the SDK pipeline test does.
  const silencedConsole = (['warn', 'error'] as const).map(level =>
    jest.spyOn(console, level).mockImplementation(() => undefined)
  );

  return {
    async teardown() {
      try {
        await close(2000);
      } finally {
        for (const spy of silencedConsole) spy.mockRestore();
        if (previousDsn === undefined) {
          delete process.env.NEXT_PUBLIC_SENTRY_DSN;
        } else {
          process.env.NEXT_PUBLIC_SENTRY_DSN = previousDsn;
        }
      }
    },
  };
}
