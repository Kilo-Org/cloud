import { addUnconfirmedClosures, describeUnconfirmedClosures } from './unconfirmed-closures';

it('returns null when every receiver confirmed all closures', () => {
  expect(describeUnconfirmedClosures({ 'session-ingest': 0, 'event-service': 0 })).toBeNull();
});

it('names only the receivers with unconfirmed closures', () => {
  expect(describeUnconfirmedClosures({ 'session-ingest': 7, 'event-service': 0 })).toBe(
    'session-ingest: 7'
  );
  expect(describeUnconfirmedClosures({ 'session-ingest': 0, 'event-service': 11 })).toBe(
    'event-service: 11'
  );
  expect(describeUnconfirmedClosures({ 'session-ingest': 7, 'event-service': 11 })).toBe(
    'session-ingest: 7, event-service: 11'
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
