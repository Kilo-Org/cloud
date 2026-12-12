import { z } from 'zod';
import type { Env } from '../env';

const LegacyFloorOverridesSchema = z.record(
  z.string().min(1),
  z.number().int().min(0).max(Number.MAX_SAFE_INTEGER)
);

/**
 * A one-time pre-cutover boundary per stream: sequences at or below it were never archived by the
 * legacy writer, so hole checks and Axiom ack watermarks must not treat them as holes or as
 * unacked. The floor only ever rises; a malformed override is ignored so holes keep reporting
 * rather than disappearing.
 */
export function legacyFloorOverride(env: Env, stream: string): number {
  const raw = env.AUDIT_LEGACY_FLOOR_OVERRIDES;
  if (raw === undefined || raw.length === 0) return 0;
  try {
    const value: unknown = JSON.parse(raw);
    const parsed = LegacyFloorOverridesSchema.safeParse(value);
    return parsed.success ? (parsed.data[stream] ?? 0) : 0;
  } catch {
    return 0;
  }
}
