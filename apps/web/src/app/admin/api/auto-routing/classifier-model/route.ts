import { UpdateClassifierModelRequestSchema } from '@kilocode/auto-routing-contracts';
import { NextResponse } from 'next/server';
import {
  getAutoRoutingClassifierModel,
  updateAutoRoutingClassifierModel,
} from '@kilocode/web-shared/lib/ai-gateway/auto-routing-admin-client';
import { workerAdminResponseInit } from '@kilocode/web-shared/lib/ai-gateway/worker-admin-fetch';
import { addAdminAuditMetadata } from '@kilocode/web-shared/lib/admin/admin-action-audit';
import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import { createAutoRoutingAdminMutationRoute } from '../mutation-route';

export async function GET() {
  const { authFailedResponse } = await getUserFromAuth({ adminOnly: true });
  if (authFailedResponse) return authFailedResponse;

  const result = await getAutoRoutingClassifierModel();
  return NextResponse.json(result.body, workerAdminResponseInit(result));
}

export const PUT = createAutoRoutingAdminMutationRoute({
  action: 'auto_routing.classifier_model.set',
  schema: UpdateClassifierModelRequestSchema,
  invalidBodyError: 'Invalid classifier model',
  async run(parsed) {
    addAdminAuditMetadata(parsed);

    return updateAutoRoutingClassifierModel(parsed);
  },
});
