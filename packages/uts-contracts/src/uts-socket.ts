import { z } from 'zod';

/** Verified source records accompany UTS-backed socket upgrades on internal headers. */
export const UTS_SOCKET_SID_HEADER = 'x-kilo-uts-sid';
export const UTS_SOCKET_SUB_HEADER = 'x-kilo-uts-sub';
export const UTS_SOCKET_ISSUED_AT_HEADER = 'x-kilo-uts-issued-at';
export const UTS_SOCKET_EXPIRES_AT_HEADER = 'x-kilo-uts-expires-at';
export const UTS_SOCKET_KID_HEADER = 'x-kilo-uts-kid';

/** How often an open UTS socket rechecks its grant against the feed. */
export const UTS_SOCKET_RECHECK_INTERVAL_MS = 30_000;

/**
 * Retryable close for a socket whose revocation check could not run. It is
 * deliberately not an auth-failure code (1008/4001): clients reconnect with
 * a fresh ticket and replay fills any gap.
 */
export const UTS_SOCKET_RETRY_CLOSE_CODE = 1013;

/** A socket that goes longer than this without a confirmed revocation check is closed. */
export const UTS_SOCKET_MAX_UNCHECKED_MS = 5 * 60 * 1000;

/** Even a live source cannot authorize one socket past this cap. */
export const UTS_SOCKET_AUTHORIZATION_DEADLINE_MS = 12 * 60 * 60_000;

export const UTS_SOCKET_SID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type UtsSocketRecord = {
  sub: string;
  sid: string;
  issuedAt: number;
  expiresAt?: number;
  kid?: string;
};

/** A UTS access token's verified session metadata, with its required token expiry. */
export type UtsSession = UtsSocketRecord & { expiresAt: number };

export const utsSessionSchema = z.object({
  sub: z.string().min(1).max(256),
  sid: z.string().regex(UTS_SOCKET_SID_PATTERN),
  issuedAt: z.number().int().positive(),
  expiresAt: z.number().int().positive(),
  kid: z.string().min(1).max(255).optional(),
});

/** The persisted liveness fields one UTS socket attachment carries. */
export const utsSocketLivenessSchema = z.object({
  utsSid: z.string().regex(UTS_SOCKET_SID_PATTERN).optional(),
  utsSub: z.string().min(1).max(256).optional(),
  utsIssuedAt: z.number().int().positive().optional(),
  utsExpiresAt: z.number().int().positive().optional(),
  utsKid: z.string().min(1).optional(),
  utsAuthorizedAt: z.number().int().nonnegative().optional(),
  utsRevocationCheckedAt: z.number().int().nonnegative().optional(),
});

export type UtsSocketLivenessState = z.infer<typeof utsSocketLivenessSchema>;
