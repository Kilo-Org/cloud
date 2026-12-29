import { metrics } from '@sentry/nextjs';
import { createHmac } from 'node:crypto';
import {
  AUTO_ROUTING_CLASSIFY_PATH,
  ManualClassifyPayloadSchema,
  manualProofMessage,
  normalizeRoutingRequest,
  type ClassifierApiKind,
  type ClassifierPolicy,
} from '@kilocode/auto-routing-contracts';
import { AUTO_ROUTING_WORKER_URL } from '../config.server';
import { db, primaryDatabaseWriteHost } from '../drizzle';
import { isLoopbackHostname } from '../loopback-host';
import { parseInternalServiceUrl } from '../internal-service-url';
import type { FeatureValue } from '../feature-detection';
import { autoRoutingCredential } from './auto-routing-sender';
import { issueManualOrigin } from './manual-request-origin';
import { manualStep } from './manual-step';

const interactiveFeatures: ReadonlySet<FeatureValue> = new Set([
  'vscode-extension',
  'jetbrains-extension',
  'jetbrains-plugin',
  'cli',
  'desktop',
  'cloud-agent',
  'cloud-agent-web',
  'agent-manager',
  'parallel-agent',
]);

export function isManualClassificationFeature(feature: FeatureValue | null | undefined) {
  return feature != null && interactiveFeatures.has(feature);
}

type Candidate = {
  apiKind: ClassifierApiKind;
  body: unknown;
  bodyBytes: number | undefined;
  userId: string;
  organizationId: string | null;
  sessionId: string;
  clientRequestId: string | null;
  requestedModel: string;
  usageId: string;
  classifierPolicy: ClassifierPolicy;
};

export async function classifyManualRequest(candidate: Candidate): Promise<void> {
  if (process.env.USE_PRODUCTION_DB === 'true') return;
  const claimKey = process.env.MANUAL_REQUEST_CLAIM_SECRET;
  const proofKey = process.env.MANUAL_REQUEST_PROOF_SECRET;
  const worker = parseInternalServiceUrl(AUTO_ROUTING_WORKER_URL);
  if (
    !claimKey ||
    !proofKey ||
    claimKey === proofKey ||
    Buffer.byteLength(proofKey) < 32 ||
    !worker
  )
    return;
  if (!isLoopbackHostname(worker.hostname) || !isLoopbackHostname(await primaryDatabaseWriteHost()))
    return;

  const { apiKind, body, requestedModel, sessionId, clientRequestId } = candidate;
  const step = manualStep(apiKind, body, clientRequestId);
  if (!step) {
    metrics.count('manual_classification_skip', 1, {
      attributes: { reason: clientRequestId ? 'no_anchor' : 'no_step_identity' },
    });
    return;
  }
  const normalized = normalizeRoutingRequest(apiKind, body, {
    requestedModel,
    providerHints: { provider: null, providerOptions: null },
  });
  if (!normalized) return;

  const url = new URL(AUTO_ROUTING_CLASSIFY_PATH, worker);
  const signal = AbortSignal.timeout(2500);
  const credential = await autoRoutingCredential('classify', { url, signal });
  if (credential.kind !== 'sts') return;

  const { userId, organizationId, usageId } = candidate;
  const origin = await issueManualOrigin(db, claimKey, {
    userId,
    organizationId,
    sessionId,
    usageId,
    step,
  });
  if (!origin) return;

  const parsed = ManualClassifyPayloadSchema.safeParse({
    input: normalized.input,
    userId,
    organizationId,
    sessionId,
    clientRequestId,
    machineId: null,
    mode: null,
    userAgent: null,
    ...candidate.classifierPolicy,
    bodyBytes: candidate.bodyBytes ?? Buffer.byteLength(JSON.stringify(body)),
    manualRequest: { ...origin, requestedModel, proof: 'A'.repeat(43) },
  });
  if (!parsed.success) return;
  const payload = parsed.data;
  payload.manualRequest.proof = createHmac('sha256', proofKey)
    .update(manualProofMessage(payload))
    .digest('base64url');

  const response = await fetch(url.href, {
    method: 'POST',
    headers: { authorization: credential.authorization, 'content-type': 'application/json' },
    body: JSON.stringify(payload),
    redirect: 'error',
    signal,
  });
  await response.body?.cancel();
}
