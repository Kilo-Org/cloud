import type { UtsEnvironment } from '@kilocode/uts-contracts';
import { describe, expect, it } from 'vitest';
import {
  REFUSAL_AUDIT_INTERVAL_MS,
  REFUSAL_AUDIT_WINDOWS_MAX,
  type TokenRefusal,
  type TokenRefusals,
  auditTokenRefusal,
} from '../../src/oauth/refusals';

const environment = 'development' as UtsEnvironment;

function refusalRecorder() {
  const rows: TokenRefusal[] = [];
  const windows = new Map<string, number>();
  const pending: Promise<unknown>[] = [];
  let now = 0;
  const refusals: TokenRefusals = {
    write: async (_environment, refusal) => {
      rows.push(refusal);
    },
    background: work => {
      pending.push(work);
    },
    windows,
    now: () => now,
  };
  return {
    rows,
    windows,
    refusals,
    settled: () => Promise.all(pending),
    advance: (ms: number) => {
      now += ms;
    },
  };
}

function thirdParty(clientId: string): TokenRefusal {
  return {
    grantType: 'authorization_code',
    clientKind: 'third_party',
    reason: 'invalid_grant',
    clientId,
  };
}

function firstParty(clientId: string): TokenRefusal {
  return {
    grantType: 'authorization_code',
    clientKind: 'first_party',
    reason: 'invalid_grant',
    clientId,
  };
}

describe('refusal audit suppression', () => {
  it('shares one third-party window regardless of the client URL', async () => {
    const recorder = refusalRecorder();
    for (const host of ['a', 'b', 'c']) {
      auditTokenRefusal(
        recorder.refusals,
        environment,
        thirdParty(`https://${host}.example.com/oauth/metadata.json`)
      );
    }
    await recorder.settled();
    expect(recorder.rows.map(row => row.clientId)).toEqual([
      'https://a.example.com/oauth/metadata.json',
    ]);

    recorder.advance(REFUSAL_AUDIT_INTERVAL_MS - 1);
    auditTokenRefusal(recorder.refusals, environment, thirdParty('https://d.example.com'));
    await recorder.settled();
    expect(recorder.rows).toHaveLength(1);

    recorder.advance(1);
    auditTokenRefusal(recorder.refusals, environment, thirdParty('https://e.example.com'));
    await recorder.settled();
    expect(recorder.rows).toHaveLength(2);
  });

  it('isolates first-party clients from each other and from third-party refusals', async () => {
    const recorder = refusalRecorder();
    auditTokenRefusal(recorder.refusals, environment, firstParty('kilo-cli'));
    auditTokenRefusal(recorder.refusals, environment, firstParty('kilo-mobile'));
    auditTokenRefusal(recorder.refusals, environment, thirdParty('https://a.example.com'));
    auditTokenRefusal(recorder.refusals, environment, firstParty('kilo-cli'));
    auditTokenRefusal(recorder.refusals, environment, thirdParty('https://b.example.com'));
    await recorder.settled();
    expect(recorder.rows.map(row => row.clientId)).toEqual([
      'kilo-cli',
      'kilo-mobile',
      'https://a.example.com',
    ]);
  });

  it('re-inserts refreshed keys so windows stay ordered from oldest to newest', async () => {
    const recorder = refusalRecorder();
    auditTokenRefusal(recorder.refusals, environment, firstParty('a'));
    recorder.advance(20_000);
    auditTokenRefusal(recorder.refusals, environment, firstParty('b'));
    recorder.advance(20_000);
    auditTokenRefusal(recorder.refusals, environment, firstParty('c'));
    recorder.advance(21_000);
    auditTokenRefusal(recorder.refusals, environment, firstParty('a'));
    await recorder.settled();
    expect([...recorder.windows.values()]).toEqual([20_000, 40_000, 61_000]);
  });

  it('suppresses new keys instead of evicting live windows when the map is full', async () => {
    const recorder = refusalRecorder();
    const lateKey = 'authorization_code first_party invalid_grant late';
    for (let index = 0; index < REFUSAL_AUDIT_WINDOWS_MAX; index += 1) {
      recorder.windows.set(`held-${index}`, 0);
    }
    auditTokenRefusal(recorder.refusals, environment, firstParty('late'));
    await recorder.settled();
    expect(recorder.rows).toEqual([]);
    expect(recorder.windows.size).toBe(REFUSAL_AUDIT_WINDOWS_MAX);
    expect(recorder.windows.has(lateKey)).toBe(false);

    recorder.advance(REFUSAL_AUDIT_INTERVAL_MS);
    auditTokenRefusal(recorder.refusals, environment, firstParty('late'));
    await recorder.settled();
    expect(recorder.rows).toHaveLength(1);
    expect(recorder.windows.size).toBe(1);
  });

  it('prunes expired head windows and stops at the first live window', async () => {
    const recorder = refusalRecorder();
    const lateKey = 'authorization_code first_party invalid_grant late';
    for (let index = 0; index < 10; index += 1) {
      recorder.windows.set(`expired-${index}`, 0);
    }
    for (let index = 0; index < REFUSAL_AUDIT_WINDOWS_MAX - 10; index += 1) {
      recorder.windows.set(`live-${index}`, REFUSAL_AUDIT_INTERVAL_MS);
    }
    recorder.advance(REFUSAL_AUDIT_INTERVAL_MS);
    auditTokenRefusal(recorder.refusals, environment, firstParty('late'));
    await recorder.settled();
    expect(recorder.rows).toHaveLength(1);
    expect(recorder.windows.has('expired-0')).toBe(false);
    expect(recorder.windows.has('live-0')).toBe(true);
    expect(recorder.windows.has(lateKey)).toBe(true);
  });
});
