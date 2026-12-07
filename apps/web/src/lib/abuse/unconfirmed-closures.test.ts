import {
  addUnconfirmedClosures,
  describeUnconfirmedClosures,
  unconfirmedClosureAttemptsWarning,
  unconfirmedClosureWarning,
} from './unconfirmed-closures';

it('returns no warning when every receiver confirmed all closures', () => {
  expect(describeUnconfirmedClosures({ 'session-ingest': 0, 'event-service': 0 })).toBeNull();
  expect(unconfirmedClosureWarning({ 'session-ingest': 0, 'event-service': 0 })).toBeNull();
});

it('names only the receivers with unconfirmed closures', () => {
  expect(describeUnconfirmedClosures({ 'session-ingest': 7, 'event-service': 0 })).toBe(
    'session-ingest (7)'
  );
  expect(describeUnconfirmedClosures({ 'session-ingest': 0, 'event-service': 11 })).toBe(
    'event-service (11)'
  );
  expect(describeUnconfirmedClosures({ 'session-ingest': 7, 'event-service': 11 })).toBe(
    'session-ingest (7), event-service (11)'
  );
});

it('states that the counts are accounts and that sockets may still be open', () => {
  expect(unconfirmedClosureWarning({ 'session-ingest': 7, 'event-service': 11 })).toBe(
    'Accounts with unconfirmed closures, by service: session-ingest (7), event-service (11). A timeout can also mean a service closed the sockets without confirming it, so some sessions may still be open.'
  );
});

it('labels a running backfill total as closure attempts', () => {
  expect(unconfirmedClosureAttemptsWarning({ 'session-ingest': 0, 'event-service': 0 })).toBeNull();
  expect(unconfirmedClosureAttemptsWarning({ 'session-ingest': 2, 'event-service': 1 })).toBe(
    'Unconfirmed account closure attempts this page visit, by service: session-ingest (2), event-service (1). A timeout can also mean a service closed the sockets without confirming it, so some sessions may still be open.'
  );
});

it('adds the totals of each receiver across batches', () => {
  expect(
    addUnconfirmedClosures(
      { 'session-ingest': 7, 'event-service': 11 },
      { 'session-ingest': 2, 'event-service': 0 }
    )
  ).toEqual({ 'session-ingest': 9, 'event-service': 11 });
});
