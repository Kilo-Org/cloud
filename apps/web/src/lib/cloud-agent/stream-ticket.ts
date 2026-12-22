import jwt from 'jsonwebtoken';
import crypto from 'node:crypto';
import { CLOUD_AGENT_STREAM_TICKET_AUDIENCE } from '@kilocode/uts-contracts';
import { readDedicatedOrNextAuthSecret } from '@kilocode/web-shared/lib/tokens';

type StreamTicketCommon = {
  userId: string;
  kiloSessionId?: string;
  organizationId?: string;
  /** The verified UTS grant (`sid`) behind a mobile UTS bearer, when present. */
  utsGrantId?: string;
  utsGrantIssuedAt?: number;
  utsGrantExpiresAt?: number;
  utsGrantKid?: string;
};

export type StreamTicketPayload = StreamTicketCommon & {
  purpose?: 'stream';
  cloudAgentSessionId: string;
};

export async function signStreamTicket(
  payload: StreamTicketPayload,
  expiresInSeconds = 60
): Promise<{ ticket: string; expiresAt: number }> {
  // `jsonwebtoken` derives `exp` from a payload `iat`; one clock reading keeps
  // the returned `expiresAt` equal to the token `exp` across a second boundary.
  const issuedAt = Math.floor(Date.now() / 1000);
  const expiresAt = issuedAt + expiresInSeconds;

  const ticket = jwt.sign(
    {
      type: 'stream_ticket',
      ...payload,
      iat: issuedAt,
      nonce: crypto.randomUUID(),
    },
    await readDedicatedOrNextAuthSecret('CLOUD_AGENT_STREAM_TICKET_SECRET'),
    {
      algorithm: 'HS384',
      expiresIn: expiresInSeconds,
      audience: CLOUD_AGENT_STREAM_TICKET_AUDIENCE,
    }
  );

  return { ticket, expiresAt };
}
