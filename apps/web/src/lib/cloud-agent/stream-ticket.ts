import jwt from 'jsonwebtoken';
import crypto from 'node:crypto';
import { CLOUD_AGENT_STREAM_TICKET_AUDIENCE } from '@kilocode/uts-contracts';
import {
  streamTicketPayloadSchema,
  type StreamTicketPayload as EntryTicketPayload,
} from '@cloud-agent-shared/entry-ticket';
import { readDedicatedOrNextAuthSecret } from '@kilocode/web-shared/lib/tokens';

export type StreamTicketPayload = Pick<
  EntryTicketPayload,
  | 'userId'
  | 'kiloSessionId'
  | 'organizationId'
  | 'utsGrantId'
  | 'utsGrantIssuedAt'
  | 'utsGrantExpiresAt'
  | 'utsGrantKid'
  | 'cloudAgentSessionId'
  | 'purpose'
> & {
  userId: string;
  cloudAgentSessionId: string;
  purpose?: 'stream';
};

export async function signStreamTicket(
  payload: StreamTicketPayload,
  expiresInSeconds = 60
): Promise<{ ticket: string; expiresAt: number }> {
  // `jsonwebtoken` derives `exp` from a payload `iat`; one clock reading keeps
  // the returned `expiresAt` equal to the token `exp` across a second boundary.
  const issuedAt = Math.floor(Date.now() / 1000);
  const expiresAt = issuedAt + expiresInSeconds;

  const claims = streamTicketPayloadSchema.parse({
    type: 'stream_ticket',
    ...payload,
    iat: issuedAt,
    exp: expiresAt,
    aud: CLOUD_AGENT_STREAM_TICKET_AUDIENCE,
    nonce: crypto.randomUUID(),
  } satisfies EntryTicketPayload);

  const ticket = jwt.sign(
    claims,
    await readDedicatedOrNextAuthSecret('CLOUD_AGENT_STREAM_TICKET_SECRET'),
    { algorithm: 'HS384' }
  );

  return { ticket, expiresAt };
}
