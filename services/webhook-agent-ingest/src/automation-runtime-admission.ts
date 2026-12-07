import { WorkerEntrypoint } from 'cloudflare:workers';
import { AutomationRuntimeAdmissionSchema } from '@kilocode/uts-contracts';
import { z } from 'zod';

const callerSchema = z.object({ caller: z.enum(['cloud-agent-next', 'uts']) });

export class WebhookRuntimeAdmission extends WorkerEntrypoint<Env> {
  async authorizeDispatch(input: unknown): Promise<boolean> {
    const caller = callerSchema.safeParse(this.ctx.props);
    if (!caller.success) return false;
    const request = AutomationRuntimeAdmissionSchema.safeParse(input);
    if (!request.success || !('requestId' in request.data.source)) return false;
    const { phase, source } = request.data;
    if ((caller.data.caller === 'uts') !== (phase === 'lease' || phase === 'renew')) return false;
    const stub = this.env.TRIGGER_DO.get(this.env.TRIGGER_DO.idFromName(source.target));
    return stub.authorizeAutomationDispatch(request.data);
  }
}
