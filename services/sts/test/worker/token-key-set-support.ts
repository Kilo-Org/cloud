import { runInDurableObject } from 'cloudflare:test';
import { bytesToBase64url } from '@kilocode/worker-utils/base64url';
import { TOKEN_SIGNER_SHARDS } from '../../src/constants';
import { getTokenKeySetStub, getTokenSignerStub } from '../../src/dos/stubs';
import { DOCUMENT_PREFIX } from '../../src/dos/TokenKeySetDO';
import { stubOfflineNetwork } from './manager';
import { resetTokenKeySetObject, resetTokenSignerObject } from './reset';
import { config, env } from './test-env';

export const keySet = () => getTokenKeySetStub(env, config);

export async function resetTokenKeySetState(): Promise<void> {
  stubOfflineNetwork();
  for (let shard = 0; shard < TOKEN_SIGNER_SHARDS; shard += 1) {
    await resetTokenSignerObject(getTokenSignerStub(env, config, shard));
  }
  await resetTokenKeySetObject(keySet());
}

export async function deleteKeySetAlarm(): Promise<void> {
  await runInDurableObject(keySet(), (_instance, state) => state.storage.deleteAlarm());
}

/** A well-formed kid no ring holds: each test's list differs, so no isolate copy answers it. */
export function unusedKid(): string {
  return bytesToBase64url(crypto.getRandomValues(new Uint8Array(32)));
}

export function storedLists(options?: { sort?: boolean }): Promise<string[]> {
  return runInDurableObject(keySet(), async (_instance, state) => {
    const lists = [
      ...(await state.storage.list<{ revokedKids: string }>({ prefix: DOCUMENT_PREFIX })).values(),
    ].map(document => document.revokedKids);
    return options?.sort ? lists.sort() : lists;
  });
}

export function storedAlarm(): Promise<number | null> {
  return runInDurableObject(keySet(), (_instance, state) => state.storage.getAlarm());
}
