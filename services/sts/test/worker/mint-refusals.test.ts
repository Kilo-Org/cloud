import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { defaultMintAuthority } from '../../src/tokens/mint';
import {
  SENDERS,
  configureMintReset,
  drainPending,
  mintAsShipped,
  refusalReason,
} from './mint-support';

describe('phase 2 C1 production refusals under the shipped policies', () => {
  beforeAll(() => {
    configureMintReset({ resetSigners: false, resetDenials: false });
  });
  afterAll(() => {
    configureMintReset({ resetSigners: true, resetDenials: true });
  });
  const production = defaultMintAuthority.policies
    .forEnvironment('production')
    .map(policy => ({ workload: policy.workload }));

  it.each(production)(
    'refuses $workload in production every phase 2 C1 scope it is not granted, never as unknown_scope',
    async ({ workload }) => {
      const granted = new Set(
        SENDERS.filter(([, sender]) => sender === workload).map(([entry]) => entry.scope)
      );
      const refused = new Set(
        SENDERS.map(([entry]) => entry).filter(entry => !granted.has(entry.scope))
      );
      for (const entry of refused) {
        expect(await mintAsShipped('production', workload, entry, { drainPending: false })).toEqual(
          {
            status: 'ok',
            tokens: [
              {
                status: 'denied',
                ...entry,
                reason: refusalReason('production', workload, entry.audience),
              },
            ],
          }
        );
      }
      await drainPending();
    }
  );
});
