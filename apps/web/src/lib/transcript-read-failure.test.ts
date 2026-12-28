import { ServiceFetchTimeoutError } from '@kilocode/web-shared/lib/service-fetch-timeout';
import { describeTranscriptFailure } from './transcript-read-failure';

const sentinel = 'SENTINEL_UPSTREAM_BODY_7be1';

it('never echoes a legacy Session Ingest response body', () => {
  // The exact shape session-ingest-client builds on its legacy arm.
  const error = new Error(`Session ingest export failed: 500 Internal Server Error - ${sentinel}`);

  const reason = describeTranscriptFailure(error);

  expect(reason).toBe('Session Ingest export failed: 500');
  expect(reason).not.toContain(sentinel);
});

it('never echoes an upstream reason phrase', () => {
  const error = new Error(`Session ingest export failed: 500 ${sentinel}`);

  const reason = describeTranscriptFailure(error);

  expect(reason).toBe('Session Ingest export failed: 500');
  expect(reason).not.toContain(sentinel);
});

it('keeps the numeric status when the reason phrase is empty', () => {
  // `statusText` is empty on some responses, producing a double space.
  const error = new Error(`Session ingest export failed: 500  - ${sentinel}`);

  const reason = describeTranscriptFailure(error);

  expect(reason).toBe('Session Ingest export failed: 500');
  expect(reason).not.toContain(sentinel);
});

it('keeps only the numeric status of a legacy messages-page failure', () => {
  const error = new Error(
    `Session ingest messages page failed: 503 Service Unavailable - ${sentinel}`
  );

  const reason = describeTranscriptFailure(error);

  expect(reason).toBe('Session Ingest messages page failed: 503');
  expect(reason).not.toContain(sentinel);
});

it('keeps our own terminal read outcomes', () => {
  expect(
    describeTranscriptFailure(new Error('Cloud Agent session history exceeds the admin read cap'))
  ).toBe('Cloud Agent session history exceeds the admin read cap');
  expect(
    describeTranscriptFailure(new Error('Session Ingest history read failed: too_large'))
  ).toBe('Session Ingest history read failed: too_large');
});

it('rejects an unknown typed kind instead of passing it through', () => {
  expect(
    describeTranscriptFailure(new Error(`Session Ingest history read failed: ${sentinel}`))
  ).toBe('the transcript source did not answer');
});

it('names a typed unavailable Session Ingest read', () => {
  const error = new Error(sentinel);
  error.name = 'SessionIngestUnavailableError';

  const reason = describeTranscriptFailure(error);

  expect(reason).toBe('Session Ingest is temporarily unavailable');
  expect(reason).not.toContain(sentinel);
});

it('names a timed-out read', () => {
  expect(describeTranscriptFailure(new ServiceFetchTimeoutError(8_000))).toBe(
    'the transcript read timed out'
  );
});

it.each([
  ['FORBIDDEN', 'the Cloud Agent session read was denied'],
  ['UNAUTHORIZED', 'the Cloud Agent session read was denied'],
  ['NOT_FOUND', 'the Cloud Agent session was not found'],
  ['SERVICE_UNAVAILABLE', 'the Cloud Agent session is temporarily unavailable'],
  ['TIMEOUT', 'the Cloud Agent session is temporarily unavailable'],
  [undefined, 'the Cloud Agent session read failed'],
])('maps a Cloud Agent client code %s', (code, expected) => {
  const envelopes = code === undefined ? [{}] : [{ data: { code } }, { shape: { data: { code } } }];
  for (const envelope of envelopes) {
    const error = new Error(`${sentinel}`);
    error.name = 'TRPCClientError';
    Object.assign(error, envelope);

    const reason = describeTranscriptFailure(error);

    expect(reason).toBe(expected);
    expect(reason).not.toContain(sentinel);
  }
});
