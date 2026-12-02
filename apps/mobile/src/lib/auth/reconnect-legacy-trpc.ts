import { type Operation } from '@trpc/client';
import { z } from 'zod';

import { isCurrentAuthEpoch } from './auth-epoch';
import { hasReconnectLegacyOwner } from './token-owner';
import { MobileUtsError } from './uts-error';

const authEpochSchema = z.number().int();

export function reconnectLegacyHeaders(readHeaders: () => Promise<Record<string, string>>) {
  async function forEpoch(epoch: number) {
    if (!isCurrentAuthEpoch(epoch)) {
      throw new MobileUtsError('superseded');
    }
    const headers = await readHeaders();
    if (!isCurrentAuthEpoch(epoch) || !hasReconnectLegacyOwner()) {
      throw new MobileUtsError('superseded');
    }
    return headers;
  }

  return {
    async single(this: void, { op }: { op: Operation }) {
      const headers = await forEpoch(authEpochSchema.parse(op.context.mobileAuthEpoch));
      return headers;
    },
    async batch(this: void, { opList }: { opList: readonly [Operation, ...Operation[]] }) {
      const epoch = authEpochSchema.parse(opList[0].context.mobileAuthEpoch);
      if (opList.some(op => op.context.mobileAuthEpoch !== epoch)) {
        throw new MobileUtsError('superseded');
      }
      const headers = await forEpoch(epoch);
      return headers;
    },
  };
}
