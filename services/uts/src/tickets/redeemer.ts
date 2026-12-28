import { WorkerEntrypoint } from 'cloudflare:workers';
import { brokerProofFromEnv, STS_UTS_TICKETS_REDEEM } from '@kilocode/sts-contracts';
import { createInternalRpcReceiver } from '@kilocode/worker-utils/internal-service-receiver';
import { callerOf } from '../callers';
import { readConfig, type Env } from '../env';
import { identityStoreBinding } from '../grants/binding';
import { stsOrgsDirectory, stsSsoAuthority } from '../sso-authority/sts';
import {
  TICKET_REDEEMERS,
  type TicketRedeemResult,
  redeemTicket,
  ticketRedeemLimiter,
} from './routes';
import { ticketAccess } from './store';

const ticketRedeemerRpcReceiver = createInternalRpcReceiver({
  receiver: 'uts',
  audience: STS_UTS_TICKETS_REDEEM.audience,
});

/** One isolate's ticket redemption bulkhead, shared by every call this entrypoint serves. */
const ticketRedeemLimiterForIsolate = ticketRedeemLimiter();

const ticketRedeemRoute = {
  label: 'TicketRedeemer.redeem',
  scope: STS_UTS_TICKETS_REDEEM.scope,
  workloads: Object.keys(TICKET_REDEEMERS.production),
  localWorkloads: Object.keys(TICKET_REDEEMERS.development),
};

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
    includeSourceExpiry?: boolean,
    auth?: unknown
  ): Promise<TicketRedeemResult> {
    const caller = callerOf(this.ctx.props);
    if (caller === null) return { status: 'refused' };
    const config = readConfig(this.env);
    const admission = await ticketRedeemerRpcReceiver.admit(
      auth,
      {
        STS_ENVIRONMENT: config.environment,
        STS_ISSUER: this.env.STS_ISSUER ?? this.env.STS_URL,
      },
      ticketRedeemRoute,
      {
        waitUntil: p => this.ctx.waitUntil(p),
        mode: 'enforce',
        expectedCaller: caller,
      }
    );
    if (admission.status !== 'admitted') return { status: admission.status };

    const binding = identityStoreBinding(this.env);
    if (binding.kind === 'unprovisioned') return { status: 'refused' };
    return await redeemTicket(
      {
        config,
        tickets: ticketAccess(binding.connectionString, this.ctx, {
          orgs: stsOrgsDirectory(this.env.STS, config, this.ctx, () =>
            brokerProofFromEnv(this.env, 'uts', config.environment)
          ),
          sso: stsSsoAuthority(this.env.STS, config, this.ctx, () =>
            brokerProofFromEnv(this.env, 'uts', config.environment)
          ),
        }),
      },
      caller,
      ticket,
      audience,
      purpose,
      resource,
      includeSourceExpiry === true,
      ticketRedeemLimiterForIsolate
    );
  }
}
