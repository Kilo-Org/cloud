import { RoutingUsageMetadataSchema } from '@kilocode/usage-contracts';
import type { NextRequest } from 'next/server';
import { NextResponse } from 'next/server';
import { createUsageId } from '@kilocode/worker-utils/usage-id';

import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import { findUserById } from '@kilocode/web-shared/lib/user/find-user-by-id';
import { forceImmediateExpirationRecomputation } from '@kilocode/web-shared/lib/balanceCache';
import { insertUsageRecord } from '@kilocode/web-shared/lib/ai-gateway/processUsage';
import type {
  CoreUsage,
  UsageMetaData,
} from '@kilocode/web-shared/lib/ai-gateway/processUsage.types';
import {
  addAdminAuditMetadata,
  auditedAdminRoute,
  inputFieldTarget,
  setAdminAuditActor,
} from '@kilocode/web-shared/lib/admin/admin-action-audit';

export const POST = auditedAdminRoute(
  {
    kind: 'declarative',
    action: 'user.dev_usage_record.insert',
    target: inputFieldTarget('user', 'id'),
  },
  async (
    request: NextRequest,
    { params }: { params: Promise<{ id: string }> }
  ): Promise<
    NextResponse<{ success: true; inserted: { id: string; cost_mUsd: number } } | { error: string }>
  > => {
    if (process.env.NODE_ENV !== 'development') {
      return NextResponse.json(
        { error: 'This endpoint is only available in development mode' },
        { status: 403 }
      );
    }

    const { user: admin, authFailedResponse } = await getUserFromAuth({ adminOnly: true });
    if (authFailedResponse) return authFailedResponse;
    setAdminAuditActor(admin);

    const userId = decodeURIComponent((await params).id);
    const user = await findUserById(userId);
    if (!user) {
      return NextResponse.json({ error: `User not found: ${userId}` }, { status: 404 });
    }

    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
    }
    const dollarAmount =
      typeof body === 'object' && body !== null
        ? (body as { dollarAmount?: unknown }).dollarAmount
        : undefined;
    if (typeof dollarAmount !== 'number' || !Number.isFinite(dollarAmount) || dollarAmount <= 0) {
      return NextResponse.json({ error: 'Invalid dollarAmount' }, { status: 400 });
    }

    addAdminAuditMetadata({ dollarAmount });

    const cost_mUsd = Math.ceil(dollarAmount * 1_000_000);
    const id = createUsageId();
    const created_at = new Date().toISOString();

    const coreUsageFields: CoreUsage = {
      id,
      kilo_user_id: userId,
      organization_id: null,
      provider: 'dev-tools',
      cost: cost_mUsd,
      input_tokens: 0,
      output_tokens: 0,
      cache_write_tokens: 0,
      cache_hit_tokens: 0,
      created_at,
      model: 'admin-dev-insert-usage',
      requested_model: 'admin-dev-insert-usage',
      has_error: false,
      inference_provider: 'dev-tools',
      project_id: null,
    };

    const metadataFields: UsageMetaData = {
      ...RoutingUsageMetadataSchema.parse({}),
      id,
      created_at,
      http_x_forwarded_for: null,
      http_x_vercel_ip_city: null,
      http_x_vercel_ip_country: null,
      http_x_vercel_ja4_digest: null,
      http_user_agent: 'admin-dev-tools',
      status_code: 200,
      finish_reason: null,
      latency: null,
      generation_time: null,
      is_byok: false,
      is_user_byok: false,
      streamed: false,
      cancelled: false,
      editor_name: null,
      api_kind: null,
      has_tools: false,
      machine_id: null,
      feature: null,
      session_id: null,
      client_request_id: null,
      mode: null,
      auto_model: null,
      reasoning_setting: null,
      inference_region: null,
      market_cost: cost_mUsd,
      non_inference_cost: null,
      is_free: false,
      system_prompt_kind: null,
    };

    await insertUsageRecord(coreUsageFields, metadataFields);
    await forceImmediateExpirationRecomputation(userId);

    return NextResponse.json({ success: true, inserted: { id, cost_mUsd } });
  }
);
