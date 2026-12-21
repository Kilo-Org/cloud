import {
  MANAGER_LOGIN_ALGORITHM,
  ManagerPrivateJwkSchema,
  ManagerPublicJwkSchema,
  toManagerJwk,
  type ManagerJwks,
} from '@kilocode/sts-contracts';
import { z } from 'zod';
import {
  MANAGER_KEY_CURRENT_MS,
  MANAGER_KEY_PUBLISH_AHEAD_MS,
  MANAGER_KEY_RETIRED_GRACE_MS,
} from '../constants';

/**
 * Alarm-driven ES256 key ring for `SignerDO` (Infisical manager login).
 *
 * Exactly one `current` key signs assertions. A `next` key is generated and published
 * `MANAGER_KEY_PUBLISH_AHEAD_MS` before activation so Infisical's JWKS cache holds it first.
 * Upon activation, the prior `current` key becomes `retired`, drops its private half at once,
 * and stays published for `MANAGER_KEY_RETIRED_GRACE_MS` so in-flight assertions still verify.
 */
export type ManagerKeyState = 'next' | 'current' | 'retired';

const ManagerRingKeyFieldsSchema = z.strictObject({
  kid: z.string().min(1),
  privateJwk: z.string().min(1).nullable(),
  publicJwk: z.string().min(1),
  state: z.enum(['next', 'current', 'retired']),
  createdAt: z.number().int().nonnegative(),
  activatesAt: z.number().int().nonnegative(),
  retiredAt: z.number().int().nonnegative().nullable(),
});

export const ManagerRingKeySchema = ManagerRingKeyFieldsSchema.refine(
  key => (key.privateJwk === null) === (key.state === 'retired'),
  { message: 'a retired manager key, and only a retired key, has no private key' }
);
export type ManagerRingKey = z.infer<typeof ManagerRingKeySchema>;

export const ManagerKeyRingSchema = z.strictObject({
  keys: z.array(ManagerRingKeySchema).max(8),
});
export type ManagerKeyRing = z.infer<typeof ManagerKeyRingSchema>;

export type GeneratedManagerKey = { kid: string; privateJwk: string; publicJwk: string };

export function adoptLegacyManagerKey(legacy: GeneratedManagerKey, now: number): ManagerKeyRing {
  return ManagerKeyRingSchema.parse({
    keys: [
      {
        ...legacy,
        state: 'current',
        createdAt: now,
        activatesAt: now,
        retiredAt: null,
      },
    ],
  });
}

function nextActivation(current: ManagerRingKey, now: number): number {
  return Math.max(
    current.activatesAt + MANAGER_KEY_CURRENT_MS,
    now + MANAGER_KEY_PUBLISH_AHEAD_MS
  );
}

function removalAt(key: ManagerRingKey): number {
  return (key.retiredAt ?? key.activatesAt) + MANAGER_KEY_RETIRED_GRACE_MS;
}

export async function advanceManagerKeyRing(
  ring: ManagerKeyRing,
  now: number,
  generate: () => Promise<GeneratedManagerKey>
): Promise<{ ring: ManagerKeyRing; changed: boolean }> {
  let keys = ring.keys.map(key => ({ ...key }));
  let changed = false;

  // Drop retired keys whose grace window has elapsed.
  const kept = keys.filter(key => key.state !== 'retired' || removalAt(key) > now);
  if (kept.length !== keys.length) {
    keys = kept;
    changed = true;
  }

  // Promote a due `next` key and wipe the retiring `current` key's private half immediately.
  const next = keys.find(key => key.state === 'next');
  if (next !== undefined && next.activatesAt <= now) {
    for (const key of keys) {
      if (key.state === 'current') {
        key.state = 'retired';
        key.privateJwk = null;
        key.retiredAt = now;
      }
    }
    next.state = 'current';
    changed = true;
  }

  // Bootstrap an empty ring with a current key immediately.
  let current = keys.find(key => key.state === 'current');
  if (current === undefined) {
    const generated = await generate();
    current = {
      ...generated,
      state: 'current',
      createdAt: now,
      activatesAt: now,
      retiredAt: null,
    };
    keys.push(current);
    changed = true;
  }

  // Publish the `next` key once inside the publish-ahead window.
  const hasNext = keys.some(key => key.state === 'next');
  const publishAt = current.activatesAt + MANAGER_KEY_CURRENT_MS - MANAGER_KEY_PUBLISH_AHEAD_MS;
  if (!hasNext && now >= publishAt) {
    const generated = await generate();
    keys.push({
      ...generated,
      state: 'next',
      createdAt: now,
      activatesAt: nextActivation(current, now),
      retiredAt: null,
    });
    changed = true;
  }

  return { ring: ManagerKeyRingSchema.parse({ keys }), changed };
}

/** Next time a ring transition is due (publish next, activate next, or prune retired). */
export function managerKeyRingDueAt(ring: ManagerKeyRing): number | null {
  const times: number[] = [];
  const current = ring.keys.find(key => key.state === 'current');
  const next = ring.keys.find(key => key.state === 'next');
  if (next !== undefined) {
    times.push(next.activatesAt);
  } else if (current !== undefined) {
    times.push(current.activatesAt + MANAGER_KEY_CURRENT_MS - MANAGER_KEY_PUBLISH_AHEAD_MS);
  }
  for (const key of ring.keys) {
    if (key.state === 'retired') times.push(removalAt(key));
  }
  return times.length === 0 ? null : Math.min(...times);
}

export function currentManagerKey(ring: ManagerKeyRing): ManagerRingKey {
  const current = ring.keys.find(key => key.state === 'current');
  if (current === undefined || current.privateJwk === null) {
    throw new Error('manager key ring has no active signing key');
  }
  return current;
}

export function publishedManagerJwks(ring: ManagerKeyRing): ManagerJwks {
  return {
    keys: ring.keys.map(key =>
      toManagerJwk(ManagerPublicJwkSchema.parse(JSON.parse(key.publicJwk)), key.kid)
    ),
  };
}

export function parseManagerPrivateJwk(raw: string) {
  return ManagerPrivateJwkSchema.parse(JSON.parse(raw));
}

export { MANAGER_LOGIN_ALGORITHM };
