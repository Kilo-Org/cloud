import { DurableObject } from 'cloudflare:workers';
import {
  controlPlaneOutcomeSchema,
  type ControlPlaneOutcome,
} from '../../../src/shared/control-plane-protocol.js';

/**
 * A merge-base Session DO stand-in for the outcome RPC. It declares only the
 * first argument and parses it with the strict merge-base schema, so a subtype
 * inside the first argument fails; workerd still passes the optional second
 * diagnostic argument, which this method never reads.
 */
export class LegacyOutcomeSessionProbe extends DurableObject {
  async onOutcome(outcome: unknown): Promise<void> {
    const parsed = controlPlaneOutcomeSchema.parse(outcome);
    await this.ctx.storage.put('outcome', parsed);
  }

  async readOutcome(): Promise<ControlPlaneOutcome | null> {
    return (await this.ctx.storage.get<ControlPlaneOutcome>('outcome')) ?? null;
  }
}
