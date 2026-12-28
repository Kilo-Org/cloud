import { WorkerEntrypoint } from 'cloudflare:workers';
import {
  STS_SCOPE_WORKLOADS,
  STS_WEBHOOK_AGENT_INGEST_RUNTIME_ADMISSION,
} from '@kilocode/sts-contracts';
import { AutomationRuntimeAdmissionSchema } from '@kilocode/uts-contracts';
import { createInternalRpcReceiver } from '@kilocode/worker-utils/internal-service-receiver';
import { z } from 'zod';
import { getTriggerDOStub } from './util/trigger-do';

const workloads = STS_SCOPE_WORKLOADS[STS_WEBHOOK_AGENT_INGEST_RUNTIME_ADMISSION.scope];
const callerSchema = z.object({ caller: z.enum(workloads) });
const route = {
  label: 'runtime_admission',
  scope: STS_WEBHOOK_AGENT_INGEST_RUNTIME_ADMISSION.scope,
  workloads,
};
const webhookAdmissionRpcReceiver = createInternalRpcReceiver({
  receiver: 'webhook-agent-ingest',
  audience: STS_WEBHOOK_AGENT_INGEST_RUNTIME_ADMISSION.audience,
});

export class WebhookRuntimeAdmission extends WorkerEntrypoint<Env> {
  async authorizeDispatch(input: unknown, auth?: unknown): Promise<boolean> {
    const caller = callerSchema.safeParse(this.ctx.props);
    if (!caller.success) return false;
    const request = AutomationRuntimeAdmissionSchema.safeParse(input);
    if (!request.success || !('requestId' in request.data.source)) return false;
    const { phase, source } = request.data;
    if ((caller.data.caller === 'uts') !== (phase === 'lease' || phase === 'renew')) return false;

    const admission = await webhookAdmissionRpcReceiver.admit(auth, this.env, route, {
      waitUntil: p => this.ctx.waitUntil(p),
      mode: 'enforce',
      expectedCaller: caller.data.caller,
    });
    if (admission.status === 'unavailable') {
      throw new Error('Webhook runtime admission authentication unavailable');
    }
    if (admission.status !== 'admitted') return false;

    const stub = getTriggerDOStub(this.env, source.target);
    return stub.authorizeAutomationDispatch(request.data);
  }
}
