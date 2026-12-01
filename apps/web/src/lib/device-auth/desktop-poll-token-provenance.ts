import 'server-only';
import { createHash } from 'node:crypto';
import {
  desktop_poll_token_provenance as provenance,
  type DeviceAuthRequest,
} from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { sql } from 'drizzle-orm';
import { decodeJwt } from 'jose';

type ClientConfirmation = Pick<
  DeviceAuthRequest,
  | 'client_confirmed_at'
  | 'requesting_client_id'
  | 'requesting_client_name'
  | 'requesting_redirect_origin'
  | 'pending_link_secret_hash'
>;

/** Only call from the poll mint, with its consumed, browser-approved row and just-signed token. */
export async function recordDesktopPollTokenProvenance(
  request: ClientConfirmation,
  token: string
): Promise<void> {
  if (
    request.client_confirmed_at === null ||
    request.requesting_client_id !== 'kilo-cli' ||
    request.requesting_client_name !== 'Kilo CLI' ||
    !/^http:\/\/127\.0\.0\.1(?::[1-9]\d{0,4})?$/.test(request.requesting_redirect_origin ?? '') ||
    request.pending_link_secret_hash !== null
  ) {
    return;
  }

  // This is the signer output, not a caller-provided credential. Keep exactly its signed lifetime.
  const { exp } = decodeJwt(token);
  if (exp === undefined) throw new Error('Desktop poll token is missing its expiry');
  await db
    .insert(provenance)
    .values({
      credential_hash: createHash('sha256').update(token).digest('base64url'),
      expires_at: new Date(exp * 1000),
    })
    .onConflictDoNothing({ target: provenance.credential_hash });
}

/** A record is not needed after the corresponding bearer expires, even when recording is off. */
export async function cleanupExpiredDesktopPollTokenProvenance(): Promise<void> {
  await db.delete(provenance).where(sql`${provenance.expires_at} <= now()`);
}
