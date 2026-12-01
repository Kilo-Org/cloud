import { NextResponse } from 'next/server';
import { UTS_ENDPOINTS } from '@kilocode/uts-contracts';
import { readBoundedStream } from '@kilocode/worker-utils/bounded-stream-reader';
import {
  GUIDED_FINISH_PATH,
  MOVE_ACCOUNT_PATH,
  guidedCompletionCookie,
  guidedCompletionToken,
  guidedFlowIdSchema,
  guidedPagePath,
  guidedMigrationEnvironment,
} from '@/lib/auth/guided-migration-config';

const headers = { 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' };

export function GET() {
  if (guidedMigrationEnvironment() === null) return new Response(null, { status: 404, headers });
  return new Response(null, {
    status: 303,
    headers: { ...headers, Location: `${MOVE_ACCOUNT_PATH}?result=failed` },
  });
}

export async function POST(request: Request) {
  const environment = guidedMigrationEnvironment();
  if (environment === null) return new Response(null, { status: 404, headers });
  if (request.headers.get('origin') !== UTS_ENDPOINTS[environment].issuer)
    return new Response(null, { status: 403, headers });
  if (
    !request.body ||
    request.headers.get('content-type')?.split(';')[0]?.trim() !==
      'application/x-www-form-urlencoded'
  )
    return new Response(null, { status: 400, headers });

  const body = await readBoundedStream(request.body, 128).catch(() => null);
  if (!body?.ok) return new Response(null, { status: 400, headers });
  const fields = new URLSearchParams(new TextDecoder().decode(body.bytes));
  const receipt = guidedCompletionToken(fields.get('completion_token'));
  const flow = fields.get('flow_id');
  const flowId = guidedFlowIdSchema.safeParse(flow).data;
  if (receipt === null || (flow !== null && !flowId) || fields.size !== (flowId ? 2 : 1))
    return new Response(null, { status: 400, headers });

  // This cross-site POST does not carry the Web session's Lax cookie. It only
  // delivers the receipt; the same-origin finish action authenticates the session.
  const response = new NextResponse(null, {
    status: 303,
    headers: { ...headers, Location: guidedPagePath(GUIDED_FINISH_PATH, flowId) },
  });
  const { name, options } = guidedCompletionCookie(environment, flowId);
  response.cookies.set(name, receipt, { ...options, maxAge: 120 });
  return response;
}
