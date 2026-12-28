import { createCipheriv, createHmac, randomBytes, randomUUID } from 'node:crypto';
import { afterEach, beforeEach, expect, jest, test } from '@jest/globals';
import { eq } from 'drizzle-orm';
import { web_browser_authorities } from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import {
  prepareBrowserSessionRetirement,
  reconcileBrowserSessionRetirements,
  storeBrowserSessionRetirement,
} from './web-browser-retirement';
import { readBrowserCohortKeyring } from './web-browser-cohort-key';
import type { BrowserSessionSetup } from './browser-session';

const ids: string[] = [];
const originalCohortKey = process.env.UTS_BROWSER_COHORT_KEY;

beforeEach(() => {
  process.env.UTS_BROWSER_COHORT_KEY = 'retirement-fixture-key';
});

afterEach(async () => {
  if (originalCohortKey === undefined) delete process.env.UTS_BROWSER_COHORT_KEY;
  else process.env.UTS_BROWSER_COHORT_KEY = originalCohortKey;
  for (const id of ids.splice(0)) {
    await db.delete(web_browser_authorities).where(eq(web_browser_authorities.binding_hash, id));
  }
});

test('a receipt never seals more handles than reconciliation can open', async () => {
  const handles = Array.from({ length: 9 }, (_, index) =>
    String.fromCharCode(65 + index).repeat(43)
  );
  await expect(
    prepareBrowserSessionRetirement('development', randomUUID(), handles)
  ).rejects.toThrow();
});

test('only the matching environment can lease a receipt, and an unconfirmed retirement keeps its lease', async () => {
  const generation = randomUUID();
  const id = `uts-session-retirement:${generation}`;
  ids.push(id);
  const handle = 'A'.repeat(43);
  const receipt = await prepareBrowserSessionRetirement('development', generation, [handle]);
  await db.transaction(tx => storeBrowserSessionRetirement(tx, receipt));
  const endSession = jest.fn<BrowserSessionSetup['client']['endSession']>(async () => ({
    kind: 'retryable',
    reason: 'unavailable',
    retryAfterSeconds: null,
  }));
  const setup = {
    environment: 'development',
    client: { endSession },
  } as unknown as BrowserSessionSetup;

  await reconcileBrowserSessionRetirements({ ...setup, environment: 'production' }, generation);
  expect(endSession).not.toHaveBeenCalled();

  await reconcileBrowserSessionRetirements(setup, generation);
  await reconcileBrowserSessionRetirements(setup, generation);
  expect(endSession).toHaveBeenCalledTimes(1);
  expect(endSession).toHaveBeenCalledWith(handle);
  await expect(
    db.select().from(web_browser_authorities).where(eq(web_browser_authorities.binding_hash, id))
  ).resolves.toEqual([expect.objectContaining({ state: 'ended' })]);
});

test('a malformed receipt is discarded instead of re-leased every run', async () => {
  const generation = randomUUID();
  const id = `uts-session-retirement:${generation}`;
  ids.push(id);
  const sealed = await prepareBrowserSessionRetirement('development', generation, ['A'.repeat(43)]);
  await db.transaction(tx =>
    storeBrowserSessionRetirement(tx, {
      ...sealed,
      sealed: { ...sealed.sealed, ciphertext: 'c'.repeat(2048) },
    })
  );
  const endSession = jest.fn(async () => ({ kind: 'ok' as const, value: null }));
  const setup = { environment: 'development', client: { endSession } } as never;

  await reconcileBrowserSessionRetirements(setup, generation);

  expect(endSession).not.toHaveBeenCalled();
  await expect(
    db.select().from(web_browser_authorities).where(eq(web_browser_authorities.binding_hash, id))
  ).resolves.toEqual([]);
});

test('an authentic receipt whose plaintext is not JSON is discarded instead of re-leased', async () => {
  const generation = randomUUID();
  const id = `uts-session-retirement:${generation}`;
  ids.push(id);
  // Sealed exactly as a receipt is, under the active key, so only the plaintext is wrong.
  const { active } = await readBrowserCohortKeyring();
  const key = createHmac('sha256', active)
    .update('kilo-web session retirement encryption v1')
    .digest();
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(Buffer.from(`development\0${id}`));
  const ciphertext = Buffer.concat([cipher.update('not json', 'utf8'), cipher.final()]);
  await db.transaction(tx =>
    storeBrowserSessionRetirement(tx, {
      environment: 'development',
      generation,
      sealed: {
        iv: iv.toString('base64url'),
        tag: cipher.getAuthTag().toString('base64url'),
        ciphertext: ciphertext.toString('base64url'),
      },
    })
  );
  const endSession = jest.fn(async () => ({ kind: 'ok' as const, value: null }));
  const setup = { environment: 'development', client: { endSession } } as never;

  await reconcileBrowserSessionRetirements(setup, generation);

  expect(endSession).not.toHaveBeenCalled();
  await expect(
    db.select().from(web_browser_authorities).where(eq(web_browser_authorities.binding_hash, id))
  ).resolves.toEqual([]);
});
