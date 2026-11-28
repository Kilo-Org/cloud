import { WorkerEntrypoint } from 'cloudflare:workers';
import { z } from 'zod';
import { serviceBindingCallerSchema } from '@kilocode/worker-utils/service-binding-caller';
import {
  SecurityCallbackAttemptSchema,
  type SecurityCallbackBinding,
} from '@kilocode/worker-utils/security-callback-binding';
import { analysisAttemptState, remediationAttemptState } from './callback-attempt.js';
import { securityCallbackAcceptMode } from './callback-credential.js';
import { SecurityAnalysisCallbackPayloadSchema } from './callbacks.js';
import { SecurityRemediationCallbackPayloadSchema } from './remediation.js';

const CloudAgentCallerSchema = serviceBindingCallerSchema(['cloud-agent-next']);
const DeliverySchema = z.strictObject({ target: SecurityCallbackAttemptSchema, payload: z.unknown() });

export class SecurityCallbackEntrypoint
  extends WorkerEntrypoint<CloudflareEnv>
  implements SecurityCallbackBinding
{
  async deliver(input: Parameters<SecurityCallbackBinding['deliver']>[0]) {
    const mode = securityCallbackAcceptMode(this.env);
    if (mode === null) return 500;
    if (
      (mode !== 'legacy-and-binding' && mode !== 'binding-only') ||
      !CloudAgentCallerSchema.safeParse(this.ctx.props).success
    ) {
      return 401;
    }
    if (this.env.SECURITY_ANALYSIS_CALLBACK_WORKER_INGRESS_ENABLED === 'false') return 503;

    const delivery = DeliverySchema.safeParse(input);
    if (!delivery.success) return 400;
    const { kind, resourceId, attemptProof } = delivery.data.target;

    if (kind === 'analysis') {
      const payload = SecurityAnalysisCallbackPayloadSchema.safeParse(delivery.data.payload);
      if (!payload.success) return 400;
      const state = await analysisAttemptState(this.env, resourceId, attemptProof);
      if (state === 'not-yet-running') return 503;
      if (state !== 'running') return 409;
      await this.env.CALLBACK_QUEUE.sendBatch([
        {
          body: { findingId: resourceId, attemptToken: attemptProof, payload: payload.data, requireRunning: true },
          contentType: 'json',
        },
      ]);
    } else {
      const payload = SecurityRemediationCallbackPayloadSchema.safeParse(delivery.data.payload);
      if (!payload.success) return 400;
      if ((await remediationAttemptState(this.env, resourceId, attemptProof)) !== 'running') {
        return 409;
      }
      await this.env.REMEDIATION_CALLBACK_QUEUE.sendBatch([
        {
          body: { attemptId: resourceId, attemptToken: attemptProof, payload: payload.data, requireRunning: true },
          contentType: 'json',
        },
      ]);
    }
    return 202;
  }
}
