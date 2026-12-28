import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import {
  USER_AUTH_KINDS,
  USER_AUTH_OBSERVATION_EVENT,
  observeUserAuth,
  resetUserAuthObservation,
} from './user-auth-observation';

const START = new Date('2026-11-27T12:00:05.000Z');
const START_MINUTE = Math.floor(START.getTime() / 60_000) * 60;

let info: MockInstance<typeof console.info>;

function lines(): Record<string, unknown>[] {
  return info.mock.calls.map(([line]) => JSON.parse(String(line)) as Record<string, unknown>);
}

function totalCount(): number {
  return lines().reduce((sum, line) => sum + Number(line.count), 0);
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(START);
  resetUserAuthObservation();
  delete process.env.INTERNAL_AUTH_OBSERVATION_ENABLED;
  info = vi.spyOn(console, 'info').mockImplementation(() => {});
});

afterEach(() => {
  info.mockRestore();
  vi.useRealTimers();
  resetUserAuthObservation();
  delete process.env.INTERNAL_AUTH_OBSERVATION_ENABLED;
});

describe('user auth observation', () => {
  it('exports the two verified bearer kinds', () => {
    expect(USER_AUTH_KINDS).toEqual(['legacy', 'uts']);
  });

  it('writes one immediate line with count 1 for the first verified bearer', () => {
    observeUserAuth('cloud-agent-next', 'session_start', 'legacy');

    expect(lines()).toEqual([
      {
        event: USER_AUTH_OBSERVATION_EVENT,
        v: 1,
        receiver: 'cloud-agent-next',
        route: 'session_start',
        kind: 'legacy',
        minute: START_MINUTE,
        count: 1,
      },
    ]);
  });

  it('aggregates within the same minute and flushes the remainder on minute rollover', () => {
    observeUserAuth('session-ingest', 'session_open', 'uts');
    observeUserAuth('session-ingest', 'session_open', 'uts');
    observeUserAuth('session-ingest', 'session_open', 'uts');

    expect(lines().map(line => line.count)).toEqual([1]);

    vi.setSystemTime(new Date(START.getTime() + 60_000));
    observeUserAuth('session-ingest', 'session_open', 'uts');

    expect(lines().map(line => [line.minute, line.count])).toEqual([
      [START_MINUTE, 1],
      [START_MINUTE, 2],
      [START_MINUTE + 60, 1],
    ]);
    expect(totalCount()).toBe(4);
  });

  it('keeps legacy and uts bearers in separate buckets', () => {
    observeUserAuth('event-service', 'publish', 'legacy');
    observeUserAuth('event-service', 'publish', 'uts');
    observeUserAuth('event-service', 'publish', 'uts');
    observeUserAuth('event-service', 'publish', 'legacy');

    vi.setSystemTime(new Date(START.getTime() + 60_000));
    observeUserAuth('event-service', 'publish', 'uts');

    const flushed = lines().slice(2, 4);
    expect(flushed.map(line => [line.kind, line.minute, line.count]).sort()).toEqual([
      ['legacy', START_MINUTE, 1],
      ['uts', START_MINUTE, 1],
    ]);
    expect(lines().map(line => [line.kind, line.minute, line.count])).toEqual([
      ['legacy', START_MINUTE, 1],
      ['uts', START_MINUTE, 1],
      ['legacy', START_MINUTE, 1],
      ['uts', START_MINUTE, 1],
      ['uts', START_MINUTE + 60, 1],
    ]);
  });

  it('emits nothing when INTERNAL_AUTH_OBSERVATION_ENABLED is false', () => {
    process.env.INTERNAL_AUTH_OBSERVATION_ENABLED = 'false';
    observeUserAuth('kilo-chat', 'chat_message', 'uts');
    observeUserAuth('kilo-chat', 'chat_message', 'legacy');
    vi.setSystemTime(new Date(START.getTime() + 60_000));
    observeUserAuth('kilo-chat', 'chat_message', 'uts');

    expect(lines()).toHaveLength(0);
  });

  it('flushes at the 512-bucket cap without losing a count', () => {
    for (let route = 0; route < 512; route++) {
      for (let i = 0; i < 3; i++) {
        observeUserAuth('kiloclaw', `route_${route}`, 'uts');
      }
    }
    // The 513th bucket forces the cap flush: every held bucket writes its two unsent requests.
    observeUserAuth('kiloclaw', 'route_512', 'uts');

    expect(totalCount()).toBe(512 * 3 + 1);
    expect(lines()).toHaveLength(513 + 512);
  });

  it('handles a backwards clock without losing a count', () => {
    observeUserAuth('session-sync', 'sync', 'legacy');
    vi.setSystemTime(new Date(START.getTime() + 60_000));
    observeUserAuth('session-sync', 'sync', 'legacy');
    observeUserAuth('session-sync', 'sync', 'legacy');

    vi.setSystemTime(START);
    observeUserAuth('session-sync', 'sync', 'legacy');

    expect(lines().map(line => [line.minute, line.count])).toEqual([
      [START_MINUTE, 1],
      [START_MINUTE + 60, 1],
      [START_MINUTE + 60, 1],
      [START_MINUTE, 1],
    ]);
    expect(totalCount()).toBe(4);
  });

  it('supplements console.info with sink and swallows sink errors', () => {
    const received: unknown[] = [];
    observeUserAuth('cloud-agent-next', 'session_start', 'uts', line => {
      received.push(line);
    });
    expect(lines()).toHaveLength(1);
    expect(received).toEqual(lines());

    const throwingSink = () => {
      throw new Error('sink down');
    };

    expect(() =>
      observeUserAuth('cloud-agent-next', 'session_start', 'legacy', throwingSink)
    ).not.toThrow();
    expect(lines()).toHaveLength(2);
  });
});
