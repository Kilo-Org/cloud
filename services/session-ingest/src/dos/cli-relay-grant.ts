import { z } from 'zod';
import { sessionGrantSchema } from '../types/session-grant';

export const CLI_RELAY_GRANT_HEADER = 'x-session-ingest-cli-grant';

const cliRelayGrantFields = {
  sid: sessionGrantSchema.shape.sid,
  issuedAt: sessionGrantSchema.shape.issuedAt,
  expiresAt: sessionGrantSchema.shape.expiresAt,
  kid: z.string().min(1),
  personal: z.boolean(),
};

/** Canonical in-memory CLI relay grant. Timestamps are UTC seconds like every session grant. */
export const cliRelayGrantSchema = z.object(cliRelayGrantFields);
export type CliRelayGrant = z.infer<typeof cliRelayGrantSchema>;

/**
 * The relay header and hibernated socket attachment keep their existing wire shape, where
 * `expiresAt` is Unix milliseconds. Every other field uses the shared session-grant contract.
 */
export const cliRelayGrantWireSchema = z.object(cliRelayGrantFields);
export type CliRelayGrantWire = z.infer<typeof cliRelayGrantWireSchema>;

export function normalizeCliRelayGrantWire(wire: CliRelayGrantWire): CliRelayGrant {
  return cliRelayGrantSchema.parse({
    ...wire,
    expiresAt: Math.floor(wire.expiresAt / 1000),
  });
}

export function parseCliRelayGrantHeader(raw: string): CliRelayGrant {
  return normalizeCliRelayGrantWire(cliRelayGrantWireSchema.parse(JSON.parse(raw)));
}

export function serializeCliRelayGrantWire(grant: CliRelayGrant): CliRelayGrantWire {
  return { ...grant, expiresAt: grant.expiresAt * 1000 };
}
