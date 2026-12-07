import { z } from 'zod';
import { serviceBindingCallerSchema } from '@kilocode/worker-utils/service-binding-caller';
import { SecurityCallbackAttemptSchema } from '@kilocode/worker-utils/security-callback-binding';
import { analysisAttemptState, remediationAttemptState } from './callback-attempt.js';
import { securityCallbackAcceptMode } from './callback-credential.js';
import { SecurityAnalysisCallbackPayloadSchema } from './callbacks.js';
import { SecurityRemediationCallbackPayloadSchema } from './remediation.js';

const CloudAgentCallerSchema = serviceBindingCallerSchema(['cloud-agent-next']);
const DeliverySchema = z.strictObject({
  target: SecurityCallbackAttemptSchema,
  payload: z.unknown(),
});

export async function receiveSecurityCallback(
  request: Request,
  env: CloudflareEnv,
  context: ExecutionContext | undefined
): Promise<Response> {
  const mode = securityCallbackAcceptMode(env);
  if (mode === null) return new Response(null, { status: 500 });
  if (
    mode !== 'legacy-and-binding' &&
    mode !== 'legacy-binding-and-sts' &&
    mode !== 'binding-only'
  ) {
    return new Response(null, { status: 404 });
  }
  const props = context && 'props' in context ? context.props : undefined;
  if (!CloudAgentCallerSchema.safeParse(props).success) {
    return new Response(null, { status: 401 });
  }
  if (env.SECURITY_ANALYSIS_CALLBACK_WORKER_INGRESS_ENABLED === 'false') {
    return new Response(null, { status: 503 });
  }

  let input: unknown;
  try {
    input = await request.json();
  } catch {
    return new Response(null, { status: 400 });
  }
  const delivery = DeliverySchema.safeParse(input);
  if (!delivery.success) return new Response(null, { status: 400 });
  const { kind, resourceId, attemptProof } = delivery.data.target;

  if (kind === 'analysis') {
    const payload = SecurityAnalysisCallbackPayloadSchema.safeParse(delivery.data.payload);
    if (!payload.success) return new Response(null, { status: 400 });
    const state = await analysisAttemptState(env, resourceId, attemptProof);
    if (state === 'not-yet-running') return new Response(null, { status: 503 });
    if (state !== 'running') return new Response(null, { status: 409 });
    await env.CALLBACK_QUEUE.sendBatch([
      {
        body: {
          findingId: resourceId,
          attemptToken: attemptProof,
          payload: payload.data,
          requireRunning: true,
        },
        contentType: 'json',
      },
    ]);
  } else {
    const payload = SecurityRemediationCallbackPayloadSchema.safeParse(delivery.data.payload);
    if (!payload.success) return new Response(null, { status: 400 });
    if ((await remediationAttemptState(env, resourceId, attemptProof)) !== 'running') {
      return new Response(null, { status: 409 });
    }
    await env.REMEDIATION_CALLBACK_QUEUE.sendBatch([
      {
        body: {
          attemptId: resourceId,
          attemptToken: attemptProof,
          payload: payload.data,
          requireRunning: true,
        },
        contentType: 'json',
      },
    ]);
  }
  return new Response(null, { status: 202 });
}
