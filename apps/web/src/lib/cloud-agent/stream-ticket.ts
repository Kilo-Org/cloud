import jwt from 'jsonwebtoken';
import crypto from 'node:crypto';
import { CLOUD_AGENT_STREAM_TICKET_AUDIENCE } from '@kilocode/uts-contracts';
import { readDedicatedOrNextAuthSecret } from '@kilocode/web-shared/lib/tokens';
import {
  streamTicketPayloadSchema,
  type StreamTicketPayload as SharedStreamTicketPayload,
} from '@cloud-agent-shared/stream-ticket';

export type StreamTicketPayload = Pick<
  SharedStreamTicketPayload,
  | 'kiloSessionId'
  | 'organizationId'
  | 'utsGrantId'
  | 'utsGrantIssuedAt'
  | 'utsGrantExpiresAt'
  | 'utsGrantKid'
> &
  Required<Pick<SharedStreamTicketPayload, 'userId' | 'cloudAgentSessionId'>> & {
    purpose?: 'stream';
  };

export async function signStreamTicket(
  payload: StreamTicketPayload,
  expiresInSeconds = 60
): Promise<{ ticket: string; expiresAt: number }> {
  // One clock reading keeps the returned `expiresAt` equal to the token `exp`
  // across a second boundary.
  const issuedAt = Math.floor(Date.now() / 1000);
  const expiresAt = issuedAt + expiresInSeconds;

  const claims = streamTicketPayloadSchema.parse({
    type: 'stream_ticket',
    ...payload,
    iat: issuedAt,
    exp: expiresAt,
    nonce: crypto.randomUUID(),
  });
  const ticket = jwt.sign(
    claims,
    await readDedicatedOrNextAuthSecret('CLOUD_AGENT_STREAM_TICKET_SECRET'),
    {
      algorithm: 'HS384',
      audience: CLOUD_AGENT_STREAM_TICKET_AUDIENCE,
    }
  );

  return { ticket, expiresAt };
}
