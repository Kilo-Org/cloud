import { WorkerEntrypoint } from 'cloudflare:workers';
import { brokerProofFromEnv } from '@kilocode/sts-contracts';
import { callerOf } from '../callers';
import { readConfig, type Env } from '../env';
import { identityStoreBinding } from '../grants/binding';
import { stsOrgsDirectory, stsSsoAuthority } from '../sso-authority/sts';
import { type TicketRedeemResult, redeemTicket } from './routes';
import { ticketAccess } from './store';

/**
 * The named entrypoint a service that takes tickets binds, with its own deployed name as
 * `props.caller` (as the feed Worker binds `SignerKeys`). Only a deploy in the account can set
 * props, so the caller is the binding's Worker. The caller names the audience, the purpose and the
 * resource (null: none) it opens. `redeemTicket` refuses a caller outside `TICKET_REDEEMERS`, an
 * audience that is not the caller's own and a malformed purpose or resource before any statement
 * runs.
 * Placement does not apply to a named entrypoint, so the redemption runs beside the caller and
 * makes one round trip to the identity store's primary.
 */
export class TicketRedeemer extends WorkerEntrypoint<Env> {
  async redeem(
    ticket: unknown,
    audience: unknown,
    purpose: unknown,
    resource: unknown,
    includeSourceExpiry?: boolean
  ): Promise<TicketRedeemResult> {
    const config = readConfig(this.env);
    const binding = identityStoreBinding(this.env);
    if (binding.kind === 'unprovisioned') return { status: 'refused' };
    const caller = callerOf(this.ctx.props);
    return await redeemTicket(
      {
        config,
        tickets: ticketAccess(binding.connectionString, this.ctx, {
          orgs: stsOrgsDirectory(
            this.env.STS,
            config,
            this.ctx,
            brokerProofFromEnv(this.env, 'uts', config.environment)
          ),
          sso: stsSsoAuthority(
            this.env.STS,
            config,
            this.ctx,
            brokerProofFromEnv(this.env, 'uts', config.environment)
          ),
        }),
      },
      caller,
      ticket,
      audience,
      purpose,
      resource,
      includeSourceExpiry === true
    );
  }
}
