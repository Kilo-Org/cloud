import type { NextResponse } from 'next/server';
import { isFreeModel } from '@kilocode/web-shared/lib/ai-gateway/is-free-model';
import { freeAliasTargetMismatchResponse } from '@kilocode/web-shared/lib/ai-gateway/model-routing-responses';
import { resolveOpenRouterModelAlias } from '@kilocode/web-shared/lib/ai-gateway/providers/gateway-models-cache';

export type AdmissionModel = {
  requestedModel: string;
  resolvedModel: string;
  isFree: boolean;
  rejection: NextResponse | null;
};

/** Only the requested ID grants free access. Reject a known paid target; unresolved aliases pass through. */
export async function resolveAdmissionModel(requestedModel: string): Promise<AdmissionModel> {
  const [isFree, resolvedModel] = await Promise.all([
    isFreeModel(requestedModel),
    resolveOpenRouterModelAlias(requestedModel),
  ]);
  const mismatch =
    isFree && resolvedModel !== requestedModel && !(await isFreeModel(resolvedModel));
  return {
    requestedModel,
    resolvedModel,
    isFree,
    rejection: mismatch ? freeAliasTargetMismatchResponse() : null,
  };
}
