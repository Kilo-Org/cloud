import type { NextRequest } from 'next/server';
import { NextResponse } from 'next/server';
import {
  workerAdminResponseInit,
  type WorkerAdminResult,
} from '@kilocode/web-shared/lib/ai-gateway/worker-admin-fetch';
import {
  auditedAdminRoute,
  setAdminAuditActor,
  type AdminAuditSpec,
} from '@kilocode/web-shared/lib/admin/admin-action-audit';
import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';

type AdminAuditActor = Parameters<typeof setAdminAuditActor>[0];

type BodySchema<TData> = {
  safeParse(input: unknown): { success: true; data: TData } | { success: false };
};

export function createAutoRoutingAdminMutationRoute<TData, TBody>(options: {
  action: Extract<AdminAuditSpec, { kind: 'declarative' }>['action'];
  schema: BodySchema<TData>;
  invalidBodyError: string;
  run: (data: TData, context: { user: AdminAuditActor }) => Promise<WorkerAdminResult<TBody>>;
}) {
  return auditedAdminRoute(
    { kind: 'declarative', action: options.action },
    async (request: NextRequest) => {
      const { authFailedResponse, user } = await getUserFromAuth({ adminOnly: true });
      if (authFailedResponse) return authFailedResponse;
      setAdminAuditActor(user);

      let rawBody: unknown;
      try {
        rawBody = await request.json();
      } catch {
        return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
      }

      const parsed = options.schema.safeParse(rawBody);
      if (!parsed.success) {
        return NextResponse.json({ error: options.invalidBodyError }, { status: 400 });
      }

      const result = await options.run(parsed.data, { user });
      return NextResponse.json(result.body, workerAdminResponseInit(result));
    }
  );
}
