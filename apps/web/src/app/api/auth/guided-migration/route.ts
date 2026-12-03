import { randomBytes } from 'node:crypto';
import { type NextRequest, NextResponse } from 'next/server';
import { isSameOrigin } from '@/lib/auth/same-origin';
import {
  guidedCompletionCookie,
  guidedCompletionToken,
  guidedFlowIdSchema,
  guidedMigrationEnvironment,
  guidedResumeUrl,
  MOVE_ACCOUNT_PATH,
} from '@/lib/auth/guided-migration-config';
import {
  guidedAction,
  handleGuidedMigrationAction,
  type GuidedResult,
} from '@/lib/auth/guided-migration';

export async function POST(request: NextRequest) {
  const headers = { 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' };
  const environment = guidedMigrationEnvironment();
  if (environment === null) return new Response(null, { status: 404, headers });
  if (!isSameOrigin(request)) return new Response(null, { status: 403, headers });
  const flowValues = request.nextUrl.searchParams.getAll('flow');
  const flowId = guidedFlowIdSchema.safeParse(flowValues[0]).data;
  if (flowValues.length > 0 && (!flowId || flowValues.length > 1))
    return new Response(null, { status: 400, headers });
  let result: GuidedResult = { kind: 'failed' };
  const { name, options } = guidedCompletionCookie(environment, flowId);
  let discardReceipt = false;
  try {
    const form = await request.formData();
    const actionName = form.get('action');
    const assertion = form.get('assertion');
    discardReceipt = actionName === 'claim' || actionName === 'retry';
    const action = guidedAction.safeParse({
      action: actionName,
      completionToken: discardReceipt
        ? (guidedCompletionToken(request.cookies.get(name)?.value) ?? undefined)
        : undefined,
      code: form.get('code'),
      selection: form.get('selection'),
      challengeId: form.get('challengeId'),
      assertion:
        actionName === 'passkey-verify' &&
        typeof assertion === 'string' &&
        assertion.length <= 16384
          ? JSON.parse(assertion)
          : undefined,
    });
    if (action.success) result = await handleGuidedMigrationAction(action.data, flowId);
  } catch {
    result = { kind: 'settling' };
  }
  if (result.kind === 'passkey-options')
    return NextResponse.json(
      { challengeId: result.challengeId, options: result.options },
      { headers }
    );
  if (result.kind === 'launch' || result.kind === 'resume') {
    const launch = new URL(result.kind === 'launch' ? result.url : guidedResumeUrl(environment));
    const fields =
      result.kind === 'launch'
        ? { launch_token: result.token, ...(flowId ? { flow_id: flowId } : {}) }
        : { intent_id: result.intentId, resume_token: result.token, flow_id: flowId };
    const inputs = Object.entries(fields)
      .map(([name, value]) => `<input type="hidden" name="${name}" value="${value}">`)
      .join('');
    const nonce = randomBytes(16).toString('base64');
    return new Response(
      `<!doctype html><html lang="en"><meta charset="utf-8"><title>Continue to sign-in</title>
      <form id="reconnect" method="post" action="${launch.href}">
        ${inputs}
        <button type="submit">Continue to sign-in</button>
      </form><script nonce="${nonce}">document.getElementById('reconnect').requestSubmit()</script></html>`,
      {
        headers: {
          ...headers,
          'Content-Type': 'text/html; charset=utf-8',
          'Referrer-Policy': 'origin',
          'Content-Security-Policy': `default-src 'none'; script-src 'nonce-${nonce}'; form-action ${launch.origin}; frame-ancestors 'none'; base-uri 'none'`,
        },
      }
    );
  }
  const params = new URLSearchParams();
  if (flowId) params.set('flow', flowId);
  if (result.kind !== 'view') params.set('result', result.kind);
  const location = params.size === 0 ? MOVE_ACCOUNT_PATH : `${MOVE_ACCOUNT_PATH}?${params}`;
  const response = new NextResponse(null, {
    status: 303,
    headers: { ...headers, Location: location },
  });
  if (discardReceipt && result.kind !== 'settling')
    response.cookies.set(name, '', { ...options, maxAge: 0 });
  return response;
}
