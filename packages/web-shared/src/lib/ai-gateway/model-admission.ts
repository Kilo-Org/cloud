import type { NextResponse } from 'next/server';
import { isFreeModel } from '@kilocode/web-shared/lib/ai-gateway/is-free-model';
import { isLatestAliasId } from '@kilocode/web-shared/lib/ai-gateway/latest-model-aliases';
import {
  freeAliasTargetMismatchResponse,
  unavailableModelResponse,
} from '@kilocode/web-shared/lib/ai-gateway/model-routing-responses';
import { resolveOpenRouterModelAlias } from '@kilocode/web-shared/lib/ai-gateway/providers/gateway-models-cache';

export type AdmissionModel = {
  requestedModel: string;
  resolvedModel: string;
  isFree: boolean;
  rejection: NextResponse | null;
};

/**
 * Only the requested ID grants free access. Reject a free alias with a paid target, and one whose
 * target the catalog does not name: the upstream could resolve it to a paid model at Kilo's cost.
 * An unresolved paid alias passes through, since its caller pays for whatever serves it.
 */
export async function resolveAdmissionModel(requestedModel: string): Promise<AdmissionModel> {
  const [isFree, resolvedModel] = await Promise.all([
    isFreeModel(requestedModel),
    resolveOpenRouterModelAlias(requestedModel),
  ]);
  let rejection: NextResponse | null = null;
  if (isFree && resolvedModel === requestedModel) {
    if (isLatestAliasId(requestedModel)) rejection = unavailableModelResponse();
  } else if (isFree && !(await isFreeModel(resolvedModel))) {
    rejection = freeAliasTargetMismatchResponse();
  }
  return { requestedModel, resolvedModel, isFree, rejection };
}
