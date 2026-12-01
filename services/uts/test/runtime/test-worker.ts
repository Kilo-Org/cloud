import { DurableObject } from 'cloudflare:workers';
import type { Env } from '../../src/env';

export {
  default,
  FeedReads,
  PatLookup,
  SignerKeys,
  SubjectRevocation,
  TicketRedeemer,
  UtsAuditRelayDO,
  UtsFeedDO,
  UtsKeySetDO,
  UtsLoginRotationDO,
  UtsManagerAuthDO,
  UtsSignerDO,
} from '../../src/index';

/** The pre-continuation RPC surface, forwarding legacy signing to the real signer. */
export class LegacySignerDO extends DurableObject<Env> {
  async signMany(claims: unknown) {
    const name = this.ctx.id.name;
    if (name === undefined) throw new Error('expected a named signer');
    const reply = await this.env.UTS_SIGNER_DO.getByName(name).signMany(claims);
    try {
      return { ...reply };
    } finally {
      reply[Symbol.dispose]?.();
    }
  }
}
