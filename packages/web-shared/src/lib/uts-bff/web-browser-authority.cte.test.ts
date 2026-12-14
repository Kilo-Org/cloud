import { createHash, randomUUID } from 'node:crypto';
import { afterEach, describe, expect, test } from '@jest/globals';
import { eq, inArray } from 'drizzle-orm';
import { web_browser_authorities, web_browser_continuations } from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import {
  consumeBrowserContinuation,
  createBrowserBindingWithContinuation,
  readBrowserAuthority,
  readBrowserContinuation,
  storeBrowserContinuation,
  type BrowserAuthority,
} from './web-browser-authority';

const createdBindings: string[] = [];

afterEach(async () => {
  if (createdBindings.length === 0) return;
  const hashes = createdBindings.splice(0, createdBindings.length);
  await db
    .delete(web_browser_continuations)
    .where(inArray(web_browser_continuations.binding_hash, hashes));
  await db
    .delete(web_browser_authorities)
    .where(inArray(web_browser_authorities.binding_hash, hashes));
});

function hash(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function bindingHashFromCookie(cookie: string): string {
  const match = /^kilo-web-binding-([0-9a-f]{64})=/.exec(cookie);
  if (!match) throw new Error(`Unexpected binding cookie: ${cookie}`);
  return match[1];
}

async function seedLiveAuthority(
  overrides: Partial<typeof web_browser_authorities.$inferInsert> = {}
): Promise<BrowserAuthority> {
  const bindingHash = hash(`cte-binding-${randomUUID()}`);
  createdBindings.push(bindingHash);
  const future = new Date(Date.now() + 300_000).toISOString();
  const [inserted] = await db
    .insert(web_browser_authorities)
    .values({
      binding_hash: bindingHash,
      generation: randomUUID(),
      state: 'live',
      family: 'uts',
      credential_hash: hash(`cred-${randomUUID()}`),
      user_id: `cte-user-${randomUUID()}`,
      expires_at: future,
      binding_expires_at: future,
      ...overrides,
    })
    .returning();
  return inserted;
}

describe('single-statement browser authority CTEs against PostgreSQL', () => {
  test('createBrowserBindingWithContinuation atomically creates the binding and uts_start continuation', async () => {
    const state = `state-${randomUUID()}`;
    const { cookie } = await createBrowserBindingWithContinuation(false, state, 600);
    const bindingHash = bindingHashFromCookie(cookie);
    createdBindings.push(bindingHash);

    const authRead = await readBrowserAuthority(cookie.split(';')[0], false);
    expect(authRead.kind).toBe('initial');
    if (authRead.kind !== 'initial') return;

    const stored = await readBrowserContinuation(state, 'uts_start');
    expect(stored).toMatchObject({
      proof_hash: hash(state),
      binding_hash: bindingHash,
      generation: authRead.authority.generation,
      kind: 'uts_start',
      user_id: null,
    });
  });

  test('storeBrowserContinuation uts_start CTE locks live authority and refuses stale generation', async () => {
    const authority = await seedLiveAuthority({
      state: 'initial',
      family: null,
      credential_hash: null,
      user_id: null,
    });
    const state = `store-${randomUUID()}`;

    await expect(
      storeBrowserContinuation(state, authority, { kind: 'uts_start' }, 600)
    ).resolves.toBe(true);
    expect(await readBrowserContinuation(state, 'uts_start')).toMatchObject({
      binding_hash: authority.binding_hash,
      generation: authority.generation,
      kind: 'uts_start',
    });

    await expect(
      storeBrowserContinuation(
        `stale-${randomUUID()}`,
        { binding_hash: authority.binding_hash, generation: randomUUID() },
        { kind: 'uts_start' },
        600
      )
    ).rejects.toThrow('Browser continuation authority is no longer current');
  });

  test('consumeBrowserContinuation sign_out_facts claims idle reservation, rejects live reservation without deleting, protects rotated end_all, and serializes concurrent double consume', async () => {
    // 1. Claimable idle reservation (`end_all`) + concurrent double consume wins exactly once.
    const idleAuth = await seedLiveAuthority();
    const receiptA = `receipt-${randomUUID()}`;
    await db.insert(web_browser_continuations).values({
      proof_hash: hash(receiptA),
      binding_hash: idleAuth.binding_hash,
      generation: idleAuth.generation,
      kind: 'sign_out',
      user_id: idleAuth.user_id,
      facts: 'end_all',
      expires_at: new Date(Date.now() + 120_000).toISOString(),
    });

    const [first, second] = await Promise.all([
      consumeBrowserContinuation(
        receiptA,
        idleAuth,
        'sign_out',
        'sign_out_facts',
        receiptA,
        undefined,
        true
      ),
      consumeBrowserContinuation(
        receiptA,
        idleAuth,
        'sign_out',
        'sign_out_facts',
        receiptA,
        undefined,
        true
      ),
    ]);
    const winners = [first, second].filter(row => row !== undefined);
    expect(winners).toHaveLength(1);
    expect(winners[0]?.facts).toBe('end_all');
    expect(await readBrowserContinuation(receiptA, 'sign_out')).toBeUndefined();

    const [reserved] = await db
      .select()
      .from(web_browser_authorities)
      .where(eq(web_browser_authorities.binding_hash, idleAuth.binding_hash));
    expect(reserved?.reservation_hash).toBe(hash(receiptA));
    expect(reserved?.reservation_action).toBe('end_all');

    // 2. Non-claimable live reservation: fails claim and leaves the continuation row intact.
    const busyAuth = await seedLiveAuthority({
      reservation_hash: hash('other-op'),
      reservation_action: 'issue',
      reservation_expires_at: new Date(Date.now() + 120_000).toISOString(),
    });
    const receiptB = `receipt-${randomUUID()}`;
    await db.insert(web_browser_continuations).values({
      proof_hash: hash(receiptB),
      binding_hash: busyAuth.binding_hash,
      generation: busyAuth.generation,
      kind: 'sign_out',
      user_id: busyAuth.user_id,
      facts: 'end',
      expires_at: new Date(Date.now() + 120_000).toISOString(),
    });
    expect(
      await consumeBrowserContinuation(
        receiptB,
        busyAuth,
        'sign_out',
        'sign_out_facts',
        receiptB,
        undefined,
        true
      )
    ).toBeUndefined();
    expect(await readBrowserContinuation(receiptB, 'sign_out')).toBeDefined();

    // 3. Abandoned rotated `end_all` refuses plain `end` when `protectRotatedEndAll` is true,
    //    leaving the continuation untouched, while allowing another `end_all` to take over.
    const rotatedAuth = await seedLiveAuthority({
      reservation_hash: hash('prior-end-all'),
      reservation_action: 'end_all',
      reservation_rotated: true,
      reservation_expires_at: new Date(Date.now() - 10_000).toISOString(),
    });
    const plainEnd = `receipt-${randomUUID()}`;
    const takeoverEndAll = `receipt-${randomUUID()}`;
    await db.insert(web_browser_continuations).values([
      {
        proof_hash: hash(plainEnd),
        binding_hash: rotatedAuth.binding_hash,
        generation: rotatedAuth.generation,
        kind: 'sign_out',
        user_id: rotatedAuth.user_id,
        facts: 'end',
        expires_at: new Date(Date.now() + 120_000).toISOString(),
      },
      {
        proof_hash: hash(takeoverEndAll),
        binding_hash: rotatedAuth.binding_hash,
        generation: rotatedAuth.generation,
        kind: 'sign_out',
        user_id: rotatedAuth.user_id,
        facts: 'end_all',
        expires_at: new Date(Date.now() + 120_000).toISOString(),
      },
    ]);
    expect(
      await consumeBrowserContinuation(
        plainEnd,
        rotatedAuth,
        'sign_out',
        'sign_out_facts',
        plainEnd,
        undefined,
        true
      )
    ).toBeUndefined();
    expect(await readBrowserContinuation(plainEnd, 'sign_out')).toBeDefined();

    const claimedTakeover = await consumeBrowserContinuation(
      takeoverEndAll,
      rotatedAuth,
      'sign_out',
      'sign_out_facts',
      takeoverEndAll,
      undefined,
      true
    );
    expect(claimedTakeover?.facts).toBe('end_all');
    const [afterTakeover] = await db
      .select()
      .from(web_browser_authorities)
      .where(eq(web_browser_authorities.binding_hash, rotatedAuth.binding_hash));
    expect(afterTakeover?.reservation_hash).toBe(hash(takeoverEndAll));
    expect(afterTakeover?.reservation_rotated).toBe(true);
  });
});
