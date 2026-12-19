import { z } from 'zod';

/** Verified UTS session metadata carried from authentication through tickets to a socket. */
export const utsSessionMetadataSchema = z.object({
  sub: z.string().min(1).max(256),
  sid: z.uuid(),
  issuedAt: z.number().int().positive(),
  expiresAt: z.number().int().positive(),
  kid: z.string().min(1).max(255).optional(),
});

export type UtsSessionMetadata = z.infer<typeof utsSessionMetadataSchema>;

/** Internal headers carrying the consumed ticket's verified UTS metadata to UserSessionDO. */
export const UTS_SESSION_SID_HEADER = 'x-kilo-uts-sid';
export const UTS_SESSION_SUB_HEADER = 'x-kilo-uts-sub';
export const UTS_SESSION_ISSUED_AT_HEADER = 'x-kilo-uts-issued-at';
export const UTS_SESSION_EXPIRES_AT_HEADER = 'x-kilo-uts-expires-at';
export const UTS_SESSION_KID_HEADER = 'x-kilo-uts-kid';

const UTS_SESSION_HEADERS = [
  UTS_SESSION_SID_HEADER,
  UTS_SESSION_SUB_HEADER,
  UTS_SESSION_ISSUED_AT_HEADER,
  UTS_SESSION_EXPIRES_AT_HEADER,
  UTS_SESSION_KID_HEADER,
] as const;

/** Whether a request carries any internal UTS header at all. */
export function hasUtsSessionHeaders(headers: Headers): boolean {
  return UTS_SESSION_HEADERS.some(name => headers.has(name));
}

/** Replaces any internal UTS headers with `record` (or removes them when there is none). */
export function setUtsSessionHeaders(headers: Headers, record?: UtsSessionMetadata): void {
  for (const name of UTS_SESSION_HEADERS) headers.delete(name);
  if (!record) return;
  headers.set(UTS_SESSION_SUB_HEADER, record.sub);
  headers.set(UTS_SESSION_SID_HEADER, record.sid);
  headers.set(UTS_SESSION_ISSUED_AT_HEADER, String(record.issuedAt));
  headers.set(UTS_SESSION_EXPIRES_AT_HEADER, String(record.expiresAt));
  if (record.kid !== undefined) headers.set(UTS_SESSION_KID_HEADER, record.kid);
}

/** The UTS metadata an internal upgrade carries, or null when it is absent or malformed. */
export function utsSessionMetadataFromHeaders(headers: Headers): UtsSessionMetadata | null {
  const sub = headers.get(UTS_SESSION_SUB_HEADER);
  const sid = headers.get(UTS_SESSION_SID_HEADER);
  const issuedAtRaw = headers.get(UTS_SESSION_ISSUED_AT_HEADER);
  const expiresAtRaw = headers.get(UTS_SESSION_EXPIRES_AT_HEADER);
  const kid = headers.get(UTS_SESSION_KID_HEADER) ?? undefined;
  const parsed = utsSessionMetadataSchema.safeParse({
    sub,
    sid,
    issuedAt: issuedAtRaw === null ? NaN : Number(issuedAtRaw),
    expiresAt: expiresAtRaw === null ? NaN : Number(expiresAtRaw),
    ...(kid !== undefined ? { kid } : {}),
  });
  return parsed.success ? parsed.data : null;
}
