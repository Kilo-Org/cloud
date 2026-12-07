import { runInDurableObject } from 'cloudflare:test';
import { expect, it } from 'vitest';
import { CredentialIssuanceFixtureOutbox } from '../../src/dev-issuance-receipts';
import { env } from './test-env';

it.each([
  { description: 'keeps the first label in one isolate', sameEpoch: true, labels: ['initial'] },
  { description: 'does not guess across isolates', sameEpoch: false, labels: [] },
])(
  '$description when equal-time observations arrive in reverse order',
  async ({ sameEpoch, labels }) => {
    // Borrow an otherwise unused local SQLite object's state so the deployed entry never exports
    // the fixture outbox class, even under the runtime test configuration.
    const namespace = env.UTS_LOGIN_ROTATION_DO;
    const stub = namespace.get(namespace.newUniqueId());
    await runInDurableObject(stub, (_instance, state) => {
      const outbox = new CredentialIssuanceFixtureOutbox(state, env);
      const key = crypto.randomUUID();
      const version = crypto.randomUUID();
      const epoch = crypto.randomUUID();
      const time = '2026-11-30T12:00:00.000Z';
      // The retry sorts first by attempt ID as well as arriving first. Neither storage order
      // nor the equal millisecond timestamp can establish which response was prepared first.
      const retryId = '00000000-0000-4000-8000-000000000001';
      const initialId = '00000000-0000-4000-8000-000000000002';
      const history = [initialId, retryId];
      function append(
        retry: 'initial' | 'code_retry',
        attemptId: string,
        sequence: number,
        preparationEpoch: string
      ) {
        return outbox.append({
          events: [],
          code: {
            key,
            attemptId,
            history,
            refresh: {
              epoch: preparationEpoch,
              sequence,
              receipt: {
                specversion: '1.0',
                id: attemptId,
                source: 'kilo:credential-issuance:development',
                type: 'ai.kilo.user_credential.issued',
                time,
                datacontenttype: 'application/json',
                data: {
                  classUid: 6003,
                  activityId: 1,
                  outcome: 'success',
                  actor: { kind: 'system', id: 'uts' },
                  attributes: {
                    producer: 'uts',
                    route: 'oauth_token',
                    version,
                    family: 'uts',
                    flow: 'authorization_code',
                    retry,
                    kind: 'refresh',
                    change: 'created',
                  },
                },
              },
            },
          },
        });
      }

      const retryEpoch = sameEpoch ? epoch : crypto.randomUUID();
      expect(append('code_retry', retryId, 2, retryEpoch)).toBe('pending');
      expect(outbox.read()).toEqual([]);
      expect(append('code_retry', retryId, 2, retryEpoch)).toBe('pending');
      expect(append('initial', initialId, 1, epoch)).toBe(sameEpoch ? 'settled' : 'pending');
      expect(append('initial', initialId, 1, epoch)).toBe(sameEpoch ? 'settled' : 'pending');
      // The marked reads answer a replay the same way and add no row.
      const rows = state.storage.sql.exec('SELECT 1 FROM events').toArray().length;
      const receipts = outbox.read();
      expect(receipts.map(receipt => receipt.data.attributes.retry)).toEqual(labels);
      expect(outbox.read()).toEqual(receipts);
      expect(state.storage.sql.exec('SELECT 1 FROM events').toArray().length).toBe(rows);
      expect([outbox.hasCountedRefresh(key), outbox.hasCountedRefresh(key)]).toEqual([
        sameEpoch,
        sameEpoch,
      ]);
    });
  }
);
