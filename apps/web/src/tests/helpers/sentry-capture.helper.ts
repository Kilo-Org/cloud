// Delegate to the shared harness so apps/web and packages/web-shared tests
// capture and scrub Sentry events through a single implementation.
export {
  clearCapturedSentryEnvelopes,
  FAKE_SENTRY_DSN,
  getCapturedSentryEvents,
  memorySentryTransport,
  mockSentryNextjsWithMemoryTransport,
  setupSentryCaptureHarness,
} from '@kilocode/web-shared/tests/helpers/sentry-event.helper';
export type {
  SentryEnvelope,
  SentryTransport,
} from '@kilocode/web-shared/tests/helpers/sentry-event.helper';
