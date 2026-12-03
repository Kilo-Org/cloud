import { z } from 'zod';

export const SOCKET_UPGRADE_URL = 'https://do/socket';
export const SOCKET_CREDENTIAL_HEADER = 'x-event-socket-credential';

export const utsSocketCredentialSchema = z.object({
  sub: z.string().min(1).max(255),
  sid: z.uuid(),
  issuedAt: z.number().int().positive(),
  expiresAt: z.number().int().positive(),
});

export type UtsSocketCredential = z.infer<typeof utsSocketCredentialSchema>;

export function readSocketCredential(header: string): UtsSocketCredential | null {
  try {
    const value: unknown = JSON.parse(decodeURIComponent(header));
    const parsed = utsSocketCredentialSchema.safeParse(value);
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}
